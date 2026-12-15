// Every action the app sends to GameChanger Wallet. Each one reads its
// protocol source from the chain (never from a cache), prepares the intent's
// arguments with the protocol library (`gc/plan.ts`) and returns the intent
// to launch, with what the app records when the wallet reports back.
//
// Owner side: fund a card, refund a Pay it does not recognize, move a card's
// balance forward (Quantum Leap, Rescue), send from a card to an address or
// another card (Send, Send all). Merchant side: charge a card, collect,
// refund. Every flow moves every UTxO and every asset of the address it
// spends (R-OFF-07); more UTxOs than one transaction spends are moved by
// several transactions revealing the same link, with one approval. Errors
// are mapped to one line for the user (`userError`).
import {
  type EscrowParams,
  escrowRefundLink,
  fromAssets,
  type HashChain,
  type Hex,
  instrumentAddress,
  type InstrumentParams,
  lovelace,
  lovelaceOf,
  type ObservedPay,
  outRefOf,
  type OutRef,
  PARAMS_VERSION,
  ProtocolError,
  recoveryLink,
  sameOutRef,
  slotToPosix,
  toBech32,
  withLock,
} from "gcql";

import { batchKey, connect, escrowRefundMerchantEarly, escrowRefundMerchantLate, escrowRefundOwnerEarly, escrowRefundOwnerLate, escrowRefundThird, fund, type Gcscript, pay, payAll, PREPARED_BY, prepareWallet, refundOwner, refundOwnerAll, release, releaseAll, type UserIntent } from "../gc/intents";
import { type EscrowRefundPlan, type PlanContext, planEscrowRefund, planFund, planOwnerRefund, planPay, planRefundOwner, planRelease, type Source, sourceGroups, type SourceUtxo } from "../gc/plan";
import type { ActivityEffect, RunEffect } from "../gc/returns";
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

/** Every spendable UTxO at a card's address (datum-hash UTxOs are skipped, R-OFF-13), read from the chain. */
async function cardUtxos(s: NetworkSession, params: InstrumentParams): Promise<SourceUtxo[]> {
  const utxos = await s.reader.instrumentUtxos(params);
  if (utxos.length === 0) throw new ProtocolError("R-INP-02", "no balance at this card");
  return utxos.map((u) => ({ ref: outRefOf(u), value: fromAssets(u.assets) }));
}

/** The escrow UTxO a Pay created, still unspent. */
async function escrowSource(s: NetworkSession, escrow: EscrowParams, ref: OutRef): Promise<Source> {
  const utxo = (await s.reader.escrowUtxos(escrow)).find((u) => sameOutRef(outRefOf(u), ref));
  if (!utxo) throw new ProtocolError("R-INP-02", "the escrow is no longer at its address (already settled?)");
  return { refs: [ref], value: fromAssets(utxo.assets) };
}

/** The earliest expiry of several plans (a batch is valid while all of them are). */
const earliest = (s: NetworkSession, untilSlots: readonly string[]): number => Math.min(...untilSlots.map((u) => untilMs(s, u)));

/** The arguments every item of a batch shares, taken from its first item. */
const batchCommon = (first: { preparedBy: string; runId: string; wallet: string; deployment: object }) => ({ preparedBy: first.preparedBy, runId: first.runId, wallet: first.wallet, deployment: first.deployment as never });

// ── Wallet ───────────────────────────────────────────────────────────────────

/** Link GameChanger Wallet as the external wallet (reads its Preprod address and payment key). */
export function connectWallet(runId: string, now: number): Prepared {
  return { intent: "connect", script: connect({ preparedBy: PREPARED_BY, runId }), effect: { kind: "connect" }, key: "connect", expiresAt: now + RUN_EXPIRY_MS };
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

/**
 * Add funds to a card in a single deposit (R-OFF-05, R-OFF-09: only the
 * active card is offered). The chain is read again first: a card whose
 * address already has any transaction (funded, or already spent) is never
 * offered as a destination, so a late or repeated deposit cannot split a
 * card or land on a spent address.
 */
export async function fundCard(s: NetworkSession, ctx: PlanContext, input: { params: InstrumentParams; amount: bigint; devWindows: boolean; walletId: string; card: number }): Promise<Prepared> {
  const address = toBech32(instrumentAddress(s.reader.scriptHash, input.params), Number(input.params.netId) as 0 | 1);
  const [utxos, txs] = await Promise.all([s.reader.instrumentUtxos(input.params), s.index.addressTxs(address)]);
  if (utxos.length > 0 || txs.length > 0) throw new ProtocolError("R-OFF-05", "this card already received funds");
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

/**
 * Quantum Leap and Rescue: move every UTxO and asset of `position` two cards
 * ahead with the depth-2 link (OP-REFUND-OWNER). More UTxOs than one
 * transaction spends are moved by several transactions revealing the same
 * link, approved once (R-OFF-07).
 */
export async function moveForward(s: NetworkSession, ctx: PlanContext, input: { chain: HashChain; base: InstrumentParams; position: number; walletId: string; card: number }): Promise<Prepared> {
  const params = positionParams(input.base, input.chain, input.position);
  const link = recoveryLink(input.chain, params);
  const groups = sourceGroups(await cardUtxos(s, params));
  const plans = groups.map((source) => planRefundOwner(ctx, params, link, source));
  const effects = groups.map((source): ActivityEffect => ({ kind: "activity", type: "recover", amount: lovelaceOf(source.value), walletId: input.walletId, card: input.card }));
  const key = `move:${params.lock}`;
  if (plans.length === 1) return { intent: "refundOwner", script: refundOwner(plans[0]!), effect: effects[0]!, key, expiresAt: untimed(ctx) };
  return {
    intent: "refundOwnerAll",
    script: refundOwnerAll({ ...batchCommon(plans[0]!), items: Object.fromEntries(plans.map((a, i) => [batchKey(i), a])) }),
    effect: { kind: "batch", items: effects },
    key,
    expiresAt: untimed(ctx),
  };
}

/** What a send moves: an ADA amount (tokens stay on the card), or everything the card holds. */
export type SendAmount = { readonly lovelace: bigint } | "all";

/**
 * Send from a card to an address or another card: a Pay whose payee is the
 * destination (OP-PAY), delivered by this app once the credit window ends
 * (OP-RELEASE). The owner can refund it until then. Send all moves every
 * UTxO and every asset; when they do not fit in one transaction, one Pay per
 * group, each revealing the same link, approved once (R-OFF-07).
 */
export async function sendFromCard(s: NetworkSession, ctx: PlanContext, input: { params: InstrumentParams; link: Hex; amount: SendAmount; to: string; walletId: string; card: number }): Promise<Prepared> {
  const groups = sourceGroups(await cardUtxos(s, input.params));
  const key = `send:${input.params.lock}`;
  if (input.amount !== "all" && groups.length > 1) throw new ProtocolError("R-OFF-07", "this card holds more deposits than one transaction spends: use Send all or Quantum Leap");
  const plans = groups.map((source) => planPay(ctx, { params: input.params, link: input.link, source, merchant: input.to, amount: input.amount === "all" ? "all" : lovelace(input.amount.lovelace), ttlSlots: PAY_TTL_SLOTS }));
  const effects = plans.map(
    (plan, i): ActivityEffect => ({
      kind: "activity",
      type: "payment",
      amount: lovelaceOf(plan.escrow.amount),
      walletId: input.walletId,
      card: input.card,
      payment: { readId: plans.length === 1 ? key : `${key}#${i}`, escrow: plan.escrow, walletId: input.walletId },
      approval: { lock: input.params.lock, merchant: plan.escrow.merchantAddr, maxAmount: plan.escrow.amount, ...(plans.length === 1 ? {} : { id: `${key}#${i}` }) },
    }),
  );
  const expiresAt = earliest(s, plans.map((p) => p.args.untilSlot));
  const title = "GC Card · Send from your card";
  if (plans.length === 1) return { intent: "pay", script: pay(plans[0]!.args, title), effect: effects[0]!, key, expiresAt };
  return { intent: "payAll", script: payAll({ ...batchCommon(plans[0]!.args), items: Object.fromEntries(plans.map((p, i) => [batchKey(i), p.args])) }, title), effect: { kind: "batch", items: effects }, key, expiresAt };
}

// ── Merchant ─────────────────────────────────────────────────────────────────

/** Charge a card (OP-PAY) after the terminal checks (R-OFF-12): every UTxO of the card in one Pay; the external wallet runs it and receives the payment. */
export async function chargeCard(s: NetworkSession, ctx: PlanContext, input: { params: InstrumentParams; link: Hex; amount: bigint; readId: string }): Promise<Prepared> {
  const groups = sourceGroups(await cardUtxos(s, input.params));
  if (groups.length > 1) throw new ProtocolError("R-OFF-12", "the card holds more deposits than one payment spends");
  const plan = planPay(ctx, { params: input.params, link: input.link, source: groups[0]!, merchant: ctx.wallet, amount: lovelace(input.amount), ttlSlots: PAY_TTL_SLOTS });
  return {
    intent: "pay",
    script: pay(plan.args),
    effect: { kind: "activity", type: "charge", amount: input.amount, payment: { readId: input.readId, escrow: plan.escrow } },
    key: `pay:${input.readId}`,
    expiresAt: untilMs(s, plan.args.untilSlot),
  };
}

/** Collect a payment after it is available (OP-RELEASE); for a send, deliver it to its destination. */
export async function collect(s: NetworkSession, ctx: PlanContext, p: MerchantPayment): Promise<Prepared> {
  const args = planRelease(ctx, p.escrow, await escrowSource(s, p.escrow, p.escrowRef));
  return {
    intent: "release",
    // A send from a card is delivered to its destination, not collected by this wallet.
    script: release(args, p.walletId ? "GC Card · Deliver your send" : undefined),
    effect: { kind: "activity", type: "collect", amount: BigInt(args.merchant.lovelace), closes: p.txHash, ...(p.walletId ? { walletId: p.walletId } : {}) },
    key: `close:${p.txHash}`,
    expiresAt: untilMs(s, args.untilSlot),
  };
}

/**
 * Collect every available payment with one approval: one release
 * transaction per payment, signed and submitted together. Each escrow is read
 * again from the chain first; a payment already closed is left out.
 */
export async function collectAll(s: NetworkSession, ctx: PlanContext, payments: readonly MerchantPayment[]): Promise<Prepared> {
  const sources = await Promise.all(payments.map((p) => escrowSource(s, p.escrow, p.escrowRef).then((src) => ({ p, src })).catch(() => undefined)));
  const ready = sources.filter((x): x is { p: MerchantPayment; src: Source } => x !== undefined);
  if (ready.length === 0) throw new ProtocolError("R-INP-02", "no payment is waiting to be collected");
  const items = ready.map(({ p, src }) => planRelease(ctx, p.escrow, src));
  return {
    intent: "releaseAll",
    script: releaseAll({ ...batchCommon(items[0]!), items: Object.fromEntries(items.map((a, i) => [batchKey(i), a])) }),
    effect: { kind: "batch", items: ready.map(({ p }, i): ActivityEffect => ({ kind: "activity", type: "collect", amount: BigInt(items[i]!.merchant.lovelace), closes: p.txHash })) },
    key: `collectAll:${ready.map(({ p }) => p.txHash).join(",")}`,
    expiresAt: earliest(s, items.map((a) => a.untilSlot)),
  };
}

/** Refund a payment as the merchant (OP-REFUND-ESCROW-EARLY/LATE, signed by the merchant key). */
export async function refundAsMerchant(s: NetworkSession, ctx: PlanContext, p: MerchantPayment): Promise<Prepared> {
  const source = await escrowSource(s, p.escrow, p.escrowRef);
  const plan = planEscrowRefund(ctx, "merchant", p.escrow, source);
  // The merchant gives back its charge; the rest of the escrow was never the merchant's.
  return { ...launchRefund(s, plan), effect: { kind: "activity", type: "refund", amount: lovelaceOf(p.escrow.amount), closes: p.txHash }, key: `close:${p.txHash}` };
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
  if (error instanceof ProtocolError) {
    if (error.anchor.startsWith("R-TIME")) return "error.expired";
    if (error.anchor === "R-INP-02") return "error.source";
    if (error.anchor === "R-OFF-05") return "fund.funded";
    if (error.anchor === "R-OFF-07") return "error.tooManyDeposits";
    if (error.anchor === "R-PAY-05" || error.anchor === "R-OFF-04") return "send.badAddress";
    return "error.generic";
  }
  // Wallet reports arrive as text only.
  const text = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (/insufficient|not enough|balance|coin selection|collateral|utxo.*select/.test(text)) return "error.insufficient";
  if (/refus|declin|reject|cancel/.test(text)) return "error.walletRefused";
  if (/expired|outside.*validity|interval/.test(text)) return "error.expired";
  return "error.generic";
}
