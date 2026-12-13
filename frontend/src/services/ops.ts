// Every action the app sends to GameChanger Wallet. Each one reads its
// protocol source from the chain (never from a cache), prepares the intent's
// arguments with the protocol library (`gc/plan.ts`) and returns the intent
// to launch, with what the app records when the wallet reports back.
//
// Owner side: fund a card, refund a Pay it does not recognize, recover value
// left at a used card, lock a card. Merchant side: charge a card, collect,
// refund. Errors are mapped to one line for the user (`userError`).
import {
  type EscrowParams,
  escrowRefundLink,
  fromAssets,
  type HashChain,
  type Hex,
  type InstrumentParams,
  lovelaceOf,
  type ObservedPay,
  outRefOf,
  type OutRef,
  PARAMS_VERSION,
  ProtocolError,
  recoveryLink,
  sameOutRef,
  slotToPosix,
  withLock,
} from "gcql";

import { connect, escrowRefundMerchantEarly, escrowRefundMerchantLate, escrowRefundOwnerEarly, escrowRefundOwnerLate, escrowRefundThird, fund, type Gcscript, pay, PREPARED_BY, prepareWallet, refundOwner, release, type UserIntent } from "../gc/intents";
import { type EscrowRefundPlan, type PlanContext, planEscrowRefund, planFund, planOwnerRefund, planPay, planRefundOwner, planRelease, type Source } from "../gc/plan";
import type { RunEffect, Role } from "../gc/returns";
import type { StringKey } from "../i18n/strings";
import type { MerchantPayment } from "../state/model";
import type { NetworkSession } from "./network";

/** An intent ready to launch. `key` identifies the action: one launched run per key. */
export type Prepared = { readonly intent: UserIntent; readonly script: Gcscript; readonly effect: RunEffect; readonly key: string; readonly expiresAt: number };

/** An unanswered run without a validity range is considered lost after this long (the chain then decides). */
export const RUN_EXPIRY_MS = 30 * 60_000;
/** Validity of a Pay, in slots: short, because the escrow's windows start at its upper bound. */
export const PAY_TTL_SLOTS = 180n;

/** The base parameters of a wallet's chain (the lock varies per position). */
export const baseParams = (w: { cancelWindow: bigint; creditWindow: bigint }, netId: 0 | 1, chain: HashChain): InstrumentParams => ({
  ver: PARAMS_VERSION,
  netId: BigInt(netId),
  lock: chain.lock0,
  cancelWindow: w.cancelWindow,
  creditWindow: w.creditWindow,
});

/** Parameters of `position` of a wallet's chain. */
export const positionParams = (base: InstrumentParams, chain: HashChain, position: number): InstrumentParams => withLock(base, chain.links[position]!);

const untilMs = (s: NetworkSession, untilSlot: string): number => Number(slotToPosix(BigInt(untilSlot), s.slotTiming));
const untimed = (ctx: PlanContext): number => Number(ctx.now) + RUN_EXPIRY_MS;

/** The one UTxO at a card's address (the wallet flows spend a single protocol input). */
async function cardSource(s: NetworkSession, params: InstrumentParams): Promise<Source> {
  const utxos = await s.reader.instrumentUtxos(params);
  if (utxos.length !== 1) throw new ProtocolError("R-INP-02", utxos.length === 0 ? "no balance at this card" : "this card holds several deposits; the wallet flow spends one");
  return { ref: outRefOf(utxos[0]!), value: fromAssets(utxos[0]!.assets) };
}

/** The escrow UTxO a Pay created, still unspent. */
async function escrowSource(s: NetworkSession, escrow: EscrowParams, ref: OutRef): Promise<Source> {
  const utxo = (await s.reader.escrowUtxos(escrow)).find((u) => sameOutRef(outRefOf(u), ref));
  if (!utxo) throw new ProtocolError("R-INP-02", "the escrow is no longer at its address (already settled?)");
  return { ref, value: fromAssets(utxo.assets) };
}

// ── Wallet ───────────────────────────────────────────────────────────────────

/** Link GameChanger Wallet to `roles` (reads its Preprod address and payment key). */
export function connectWallet(runId: string, roles: readonly Role[], now: number): Prepared {
  return { intent: "connect", script: connect({ preparedBy: PREPARED_BY, runId }), effect: { kind: "connect", roles }, key: `connect:${roles.join(",")}`, expiresAt: now + RUN_EXPIRY_MS };
}

/** Split own ADA into a collateral UTxO and a working UTxO (Plutus spends need a separate collateral input). */
export function prepareWalletUtxos(ctx: PlanContext, collateral = 10_000_000n, working = 20_000_000n): Prepared {
  return {
    intent: "prepareWallet",
    script: prepareWallet({ preparedBy: PREPARED_BY, runId: ctx.runId, collateralLovelace: collateral.toString(), workingLovelace: working.toString() }),
    effect: { kind: "prepare" },
    key: `prepare:${ctx.wallet}`,
    expiresAt: untimed(ctx),
  };
}

// ── Owner ────────────────────────────────────────────────────────────────────

/** Add funds to a card in a single deposit (R-OFF-05, R-OFF-09: only the active card is offered). */
export function fundCard(ctx: PlanContext, input: { params: InstrumentParams; amount: bigint; devWindows: boolean; walletId: string; card: number }): Prepared {
  const args = planFund(ctx, input.params, input.amount, input.devWindows);
  return { intent: "fund", script: fund(args), effect: { kind: "activity", type: "fund", amount: input.amount, walletId: input.walletId, card: input.card }, key: `fund:${input.params.lock}`, expiresAt: untimed(ctx) };
}

/** Refund a Pay the owner did not make: only the position the Pay spent is offered as the owner's (R-OFF-01). */
export async function refundPayment(s: NetworkSession, ctx: PlanContext, input: { chain: HashChain; base: InstrumentParams; pay: ObservedPay; walletId: string; card: number }): Promise<Prepared> {
  const { chain, base, pay: observed } = input;
  const position = chain.indexOf(observed.params.lock);
  const owned = position === undefined ? [] : [positionParams(base, chain, position)];
  const source = await escrowSource(s, observed.escrow, observed.escrowRef);
  const plan = planOwnerRefund(ctx, { pay: observed, owned, link: escrowRefundLink(chain, observed.escrow), source });
  return { ...launchRefund(s, plan), effect: { kind: "activity", type: "refund", amount: lovelaceOf(source.value), walletId: input.walletId, card: input.card }, key: `refund:${observed.txHash}` };
}

/** Move the balance of `position` two cards ahead with the depth-2 link (OP-REFUND-OWNER): Lock card and Recover. */
export async function moveForward(s: NetworkSession, ctx: PlanContext, input: { chain: HashChain; base: InstrumentParams; position: number; walletId: string; card: number }): Promise<Prepared> {
  const params = positionParams(input.base, input.chain, input.position);
  const source = await cardSource(s, params);
  const args = planRefundOwner(ctx, params, recoveryLink(input.chain, params), source);
  return {
    intent: "refundOwner",
    script: refundOwner(args),
    effect: { kind: "activity", type: "recover", amount: lovelaceOf(source.value), walletId: input.walletId, card: input.card },
    key: `move:${params.lock}`,
    expiresAt: untimed(ctx),
  };
}

// ── Merchant ─────────────────────────────────────────────────────────────────

/** Charge a card (OP-PAY) after the terminal checks (R-OFF-12); the payout wallet runs it and receives the payment. */
export async function chargeCard(s: NetworkSession, ctx: PlanContext, input: { params: InstrumentParams; link: Hex; amount: bigint; readId: string }): Promise<Prepared> {
  const source = await cardSource(s, input.params);
  const plan = planPay(ctx, { params: input.params, link: input.link, source, merchant: ctx.wallet, amount: input.amount, ttlSlots: PAY_TTL_SLOTS });
  return {
    intent: "pay",
    script: pay(plan.args),
    effect: { kind: "activity", type: "charge", amount: input.amount, payment: { readId: input.readId, escrow: plan.escrow } },
    key: `pay:${input.readId}`,
    expiresAt: untilMs(s, plan.args.untilSlot),
  };
}

/** Collect a payment after it is available (OP-RELEASE). */
export async function collect(s: NetworkSession, ctx: PlanContext, p: MerchantPayment): Promise<Prepared> {
  const args = planRelease(ctx, p.escrow, await escrowSource(s, p.escrow, p.escrowRef));
  return {
    intent: "release",
    script: release(args),
    effect: { kind: "activity", type: "collect", amount: BigInt(args.merchant.lovelace), closes: p.txHash },
    key: `close:${p.txHash}`,
    expiresAt: untilMs(s, args.untilSlot),
  };
}

/** Refund a payment as the merchant (OP-REFUND-ESCROW-EARLY/LATE, signed by the merchant key). */
export async function refundAsMerchant(s: NetworkSession, ctx: PlanContext, p: MerchantPayment): Promise<Prepared> {
  const source = await escrowSource(s, p.escrow, p.escrowRef);
  const plan = planEscrowRefund(ctx, "merchant", p.escrow, source);
  return { ...launchRefund(s, plan), effect: { kind: "activity", type: "refund", amount: lovelaceOf(source.value), closes: p.txHash }, key: `close:${p.txHash}` };
}

/** The intent of an escrow refund plan. */
function launchRefund(s: NetworkSession, plan: EscrowRefundPlan): Pick<Prepared, "intent" | "script" | "expiresAt"> {
  const expiresAt = untilMs(s, plan.args.untilSlot);
  switch (plan.intent) {
    case "escrowRefundOwnerEarly":
      return { intent: plan.intent, script: escrowRefundOwnerEarly(plan.args), expiresAt };
    case "escrowRefundOwnerLate":
      return { intent: plan.intent, script: escrowRefundOwnerLate(plan.args), expiresAt };
    case "escrowRefundMerchantEarly":
      return { intent: plan.intent, script: escrowRefundMerchantEarly(plan.args), expiresAt };
    case "escrowRefundMerchantLate":
      return { intent: plan.intent, script: escrowRefundMerchantLate(plan.args), expiresAt };
    case "escrowRefundThird":
      return { intent: plan.intent, script: escrowRefundThird(plan.args), expiresAt };
  }
}

// ── Errors ───────────────────────────────────────────────────────────────────

/** The one-line message for an action that could not be prepared, or that the wallet reported as failed. */
export function userError(error: unknown): StringKey {
  // Refund and validity windows are the protocol's R-TIME rules.
  if (error instanceof ProtocolError) return error.anchor.startsWith("R-TIME") ? "error.expired" : error.anchor === "R-INP-02" ? "error.source" : "error.generic";
  // Wallet reports arrive as text only.
  const text = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (/insufficient|not enough|balance|coin selection|collateral|utxo.*select/.test(text)) return "error.insufficient";
  if (/refus|declin|reject|cancel/.test(text)) return "error.walletRefused";
  if (/expired|outside.*validity|interval/.test(text)) return "error.expired";
  return "error.generic";
}
