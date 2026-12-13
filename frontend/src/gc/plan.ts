// Arguments of each GameChanger intent, prepared from the app's own data with
// the protocol library: parameters, addresses (paramsHash as the stake script
// credential), redeemers, settlement markers, validity ranges in slots and
// every off-chain check (R-OFF-01, R-OFF-11, R-PAY-*, R-AUTH-*). Amounts and
// slots are bigint here and decimal strings in the arguments.
//
// Supported scope (what has been exercised against a real wallet): ADA only,
// key-hash merchant and treasury, one protocol input per transaction.
import {
  actionToData,
  checkOwnerWindows,
  checkPay,
  DEPTH,
  depthOf,
  type Deployment,
  escrowSuccessorParams,
  type EscrowParams,
  type FeeSettings,
  type Hex,
  type InstrumentParams,
  isOwnersEscrow,
  lovelace,
  lovelaceOf,
  markerToData,
  type ObservedPay,
  type OutRef,
  type Params,
  paramsHash,
  paramsToData,
  ProtocolError,
  serialiseDataHex,
  slotAtOrBefore,
  slotToPosix,
  type SlotTiming,
  subtract,
  toBech32,
  withLock,
  withoutLovelace,
  type AssetList,
  isEmpty,
  type PlutusAddress,
  fromBech32,
} from "gcql";

import { dataToJson } from "./data";
import {
  type DeploymentArgs,
  type EscrowRefundArgs,
  type EscrowRefundLateArgs,
  type FundArgs,
  type MerchantRefundArgs,
  type MerchantRefundLateArgs,
  type PayArgs,
  PREPARED_BY,
  type RefundOwnerArgs,
  type RefundRescueArgs,
  type ReleaseArgs,
  type StateArgs,
} from "./intents";

/** Validity length of a plan, in slots (one slot per second on Preprod). */
export const PLAN_SLOTS = 600n;
/** A plan needs at least this many slots left when the wallet runs it (the intents check it too). */
export const MIN_SLOTS_LEFT = 30n;
/** A partial payment must leave a usable successor (min-UTxO with margin). */
export const MIN_REMAINDER = 2_000_000n;

/** The deployment as the intents see it: the applied gcql validator and its reference script. */
export type GcDeployment = {
  readonly deployment: Deployment;
  /** Size in bytes of the reference script (the wallet needs it for the Plutus witness). */
  readonly scriptSize: number;
};

/** What every plan needs: where, when, and which wallet runs it. */
export type PlanContext = {
  readonly gc: GcDeployment;
  readonly timing: SlotTiming;
  /** Local time (ms). The wallet's tip may lag it; ranges allow for that. */
  readonly now: bigint;
  /** Bech32 address of the wallet that runs the intent (from its `connect`). */
  readonly wallet: string;
  readonly runId: string;
};

/** A protocol UTxO the plan spends: its reference and lovelace (ADA only). */
export type Source = { readonly ref: OutRef; readonly value: AssetList };

const str = (n: bigint | number): string => n.toString();

export function deploymentArgs(gc: GcDeployment): DeploymentArgs {
  const d = gc.deployment;
  if (d.network !== "preprod" || d.networkId !== 0) throw new ProtocolError("R-OFF-06", "GameChanger Wallet flows run on Preprod only");
  if (!Number.isSafeInteger(gc.scriptSize) || gc.scriptSize <= 0) throw new ProtocolError("R-OFF-06", "unknown reference script size");
  return {
    network: "preprod",
    gcqlHash: d.gcql.scriptHash,
    reference: { txHash: d.gcql.referenceScript.txHash, index: d.gcql.referenceScript.outputIndex, scriptSize: gc.scriptSize },
    treasury: toBech32(d.gcql.config.fallback.treasury, 0),
  };
}

const common = (ctx: PlanContext) => ({ preparedBy: PREPARED_BY, runId: ctx.runId, wallet: ctx.wallet, deployment: deploymentArgs(ctx.gc) });

/** The stake credential and serialized parameters of a protocol output. */
const stateOf = (params: Params, balance: bigint): StateArgs => ({ stakeHash: paramsHash(params), balance: str(balance) });

/** The single-input, ADA-only scope: the lovelace of `source`. */
function adaOnly(source: Source): bigint {
  if (!isEmpty(withoutLovelace(source.value))) throw new ProtocolError("R-OFF-07", "this wallet flow moves ADA only; the UTxO holds tokens");
  return lovelaceOf(source.value);
}

function keyPayee(address: PlutusAddress, role: string): Hex {
  if (address.payment.type !== "key") throw new ProtocolError("R-OFF-04", `this wallet flow settles to a key-hash ${role} only`);
  return address.payment.hash;
}

const nowSlot = (ctx: PlanContext) => slotAtOrBefore(ctx.now, ctx.timing);
const markerData = (ref: OutRef) => dataToJson(markerToData(ref));
const outRefArgs = (ref: OutRef) => ({ txHash: ref.txHash, index: ref.outputIndex });

// ── Owner ────────────────────────────────────────────────────────────────────

/** Fund the card of `params` with one deposit of `amount` lovelace (R-OFF-05, R-OFF-11). */
export function planFund(ctx: PlanContext, params: InstrumentParams, amount: bigint, devWindows: boolean): FundArgs {
  if (params.netId !== 0n) throw new ProtocolError("R-ADDR-01", "params.netId differs from Preprod");
  const violations = checkOwnerWindows(params, { devWindows });
  if (violations.length > 0) throw new ProtocolError(violations[0]!.anchor, violations[0]!.message);
  if (amount < MIN_REMAINDER) throw new ProtocolError("R-OFF-05", "deposit below the minimum load");
  const p: Params = { kind: "instrument", params };
  const data = paramsToData(p);
  return {
    ...common(ctx),
    state: { ...stateOf(p, amount), paramsData: dataToJson(data), paramsCbor: serialiseDataHex(data) },
    windows: { cancel: str(params.cancelWindow), credit: str(params.creditWindow) },
    devWindows,
  };
}

/** Lock card / Recover (OP-REFUND-OWNER): the whole balance moves to the successor locked with the depth-2 link. */
export function planRefundOwner(ctx: PlanContext, params: InstrumentParams, link: Hex, source: Source): RefundOwnerArgs & { successor: StateArgs } {
  if (depthOf(link, params.lock) !== DEPTH.refundOwner) throw new ProtocolError("R-AUTH-03", "OP-REFUND-OWNER needs a link of depth 2");
  const balance = adaOnly(source);
  const successor = withLock(params, link);
  return {
    ...common(ctx),
    source: outRefArgs(source.ref),
    redeemerData: dataToJson(actionToData({ type: "RefundOwner", params, link })),
    markerData: markerData(source.ref),
    successor: stateOf({ kind: "instrument", params: successor }, balance),
  };
}

/** OP-REFUND-RESCUE with the depth-1 link; the submitter pays the fallback sweep fee (never the principal). */
export function planRefundRescue(ctx: PlanContext, params: InstrumentParams, link: Hex, source: Source): RefundRescueArgs {
  if (depthOf(link, params.lock) !== DEPTH.refundRescue) throw new ProtocolError("R-AUTH-03", "OP-REFUND-RESCUE needs a link of depth 1");
  const balance = adaOnly(source);
  const fees = ctx.gc.deployment.gcql.config.fallback;
  keyPayee(fees.treasury, "treasury");
  return {
    ...common(ctx),
    source: outRefArgs(source.ref),
    redeemerData: dataToJson(actionToData({ type: "RefundRescue", params, link })),
    markerData: markerData(source.ref),
    successor: stateOf({ kind: "instrument", params: withLock(params, link) }, balance),
    fee: { address: toBech32(fees.treasury, 0), lovelace: str(fees.sweepFee) },
  };
}

// ── Merchant ─────────────────────────────────────────────────────────────────

export type PayPlan = { readonly args: PayArgs; readonly escrow: EscrowParams; readonly upper: bigint };

/**
 * OP-PAY from a terminal: the whole card balance into a new escrow with the
 * fallback fee source (no settings reference input, R-SET-02). `ttlSlots`
 * bounds the upper validity (the escrow's windows start there).
 */
export function planPay(
  ctx: PlanContext,
  input: { params: InstrumentParams; link: Hex; source: Source; merchant: string; amount: bigint; ttlSlots?: bigint },
): PayPlan {
  const { params: p, link } = input;
  const balance = adaOnly(input.source);
  const fees: FeeSettings = ctx.gc.deployment.gcql.config.fallback;
  const merchantAddr = fromBech32Checked(input.merchant);
  const merchantKey = keyPayee(merchantAddr, "merchant");
  if (merchantKey === keyPayee(fees.treasury, "treasury")) throw new ProtocolError("R-PAY-05", "merchant and treasury must have different payment credentials");
  if (input.amount > balance) throw new ProtocolError("R-PAY-02", "the payment exceeds the card balance");
  const remainder = balance - input.amount;
  if (remainder !== 0n && remainder < MIN_REMAINDER) throw new ProtocolError("R-PAY-02", "leave at least 2 ADA on the card, or charge its exact balance");
  const slot = nowSlot(ctx);
  const untilSlot = slot + (input.ttlSlots ?? PLAN_SLOTS);
  const upper = slotToPosix(untilSlot, ctx.timing);
  const escrow: EscrowParams = {
    merchantAddr,
    amount: lovelace(input.amount),
    treasuryAddr: fees.treasury,
    releaseFee: fees.releaseFee,
    sweepFee: fees.sweepFee,
    cancelUntil: upper + p.cancelWindow,
    creditUntil: upper + p.creditWindow,
    succParams: withLock(p, link),
  };
  const violations = checkPay({ scriptHash: ctx.gc.deployment.gcql.scriptHash, params: p, link, escrow, balance: lovelace(balance), feeSource: fees, upper });
  if (violations.length > 0) throw new ProtocolError(violations[0]!.anchor, violations[0]!.message);
  // The lower bound only tolerates a wallet tip behind the local clock; OP-PAY constrains the upper bound.
  const fromSlot = slot - PLAN_SLOTS > ctx.timing.zeroSlot ? slot - PLAN_SLOTS : ctx.timing.zeroSlot;
  const args: PayArgs = {
    ...common(ctx),
    source: outRefArgs(input.source.ref),
    redeemerData: dataToJson(actionToData({ type: "Pay", params: p, link, escrow })),
    markerData: markerData(input.source.ref),
    successor: stateOf({ kind: "escrow", params: escrow }, balance),
    fromSlot: str(fromSlot),
    untilSlot: str(untilSlot),
  };
  return { args, escrow, upper };
}

/** OP-RELEASE after `creditUntil`: merchant and treasury with the escrow's recorded fees, remainder to the successor. */
export function planRelease(ctx: PlanContext, escrow: EscrowParams, source: Source): ReleaseArgs {
  const balance = adaOnly(source);
  if (!isEmpty(withoutLovelace(escrow.amount))) throw new ProtocolError("R-OFF-07", "this wallet flow settles ADA only");
  const amount = lovelaceOf(escrow.amount);
  if (amount > balance) throw new ProtocolError("INV-06", "the escrow balance is below its amount");
  keyPayee(escrow.merchantAddr, "merchant");
  keyPayee(escrow.treasuryAddr, "treasury");
  const remainder = lovelaceOf(subtract(lovelace(balance), escrow.amount));
  const fromSlot = slotAtOrBefore(escrow.creditUntil, ctx.timing) + 1n;
  const slot = nowSlot(ctx);
  return {
    ...common(ctx),
    source: outRefArgs(source.ref),
    redeemerData: dataToJson(actionToData({ type: "Release", escrow })),
    markerData: markerData(source.ref),
    successor: stateOf({ kind: "instrument", params: escrow.succParams }, remainder),
    fromSlot: str(fromSlot),
    untilSlot: str((slot > fromSlot ? slot : fromSlot) + PLAN_SLOTS),
    merchant: { address: toBech32(escrow.merchantAddr, 0), lovelace: str(amount - escrow.releaseFee) },
    treasury: { address: toBech32(escrow.treasuryAddr, 0), lovelace: str(escrow.releaseFee) },
    emptySuccessor: remainder === 0n,
  };
}

// ── Escrow refunds ───────────────────────────────────────────────────────────

export type RefundParty = "owner" | "merchant" | "third";

export type EscrowRefundPlan =
  | { readonly intent: "escrowRefundOwnerEarly"; readonly args: EscrowRefundArgs }
  | { readonly intent: "escrowRefundOwnerLate"; readonly args: EscrowRefundLateArgs }
  | { readonly intent: "escrowRefundMerchantEarly"; readonly args: MerchantRefundArgs }
  | { readonly intent: "escrowRefundMerchantLate"; readonly args: MerchantRefundLateArgs }
  | { readonly intent: "escrowRefundThird"; readonly args: EscrowRefundLateArgs };

/**
 * The validity range of an escrow refund. EARLY ends at `cancelUntil` and may
 * start a planning window back (a wallet tip behind the local clock); LATE
 * starts one slot after `cancelUntil` and ends at `creditUntil`.
 */
function refundRange(ctx: PlanContext, escrow: EscrowParams, party: RefundParty): { late: boolean; fromSlot: bigint; untilSlot: bigint } {
  const t = ctx.timing;
  const slot = nowSlot(ctx);
  const cancelSlot = slotAtOrBefore(escrow.cancelUntil, t);
  const creditSlot = slotAtOrBefore(escrow.creditUntil, t);
  const late = cancelSlot - slot <= MIN_SLOTS_LEFT;
  if (late && party === "third") throw new ProtocolError("OP-REFUND-ESCROW-THIRD", "third parties refund only before cancelUntil");
  const fromSlot = late ? cancelSlot + 1n : slot - PLAN_SLOTS > t.zeroSlot ? slot - PLAN_SLOTS : t.zeroSlot;
  const start = slot > fromSlot ? slot : fromSlot;
  const end = start + PLAN_SLOTS;
  const untilSlot = end < (late ? creditSlot : cancelSlot) ? end : late ? creditSlot : cancelSlot;
  if (fromSlot > slot) throw new ProtocolError("R-TIME-01", "the free refund window just closed; retry in a minute");
  if (untilSlot - start <= MIN_SLOTS_LEFT) throw new ProtocolError("R-TIME-01", "the escrow is past creditUntil; only Release applies");
  return { late, fromSlot, untilSlot };
}

/** The owner's refund of a Pay it did not make: only for the confirmed Pay that spent one of its cards (R-OFF-01). */
export function planOwnerRefund(ctx: PlanContext, input: { pay: ObservedPay; owned: readonly InstrumentParams[]; link: Hex; source: Source }): EscrowRefundPlan {
  const e = input.pay.escrow;
  if (!isOwnersEscrow(input.pay, input.owned, ctx.gc.deployment.gcql.scriptHash)) throw new ProtocolError("R-OFF-01", "the escrow was not created by a Pay from one of the owner's cards");
  if (depthOf(input.link, e.succParams.lock) !== DEPTH.escrowRefundOwner) throw new ProtocolError("R-AUTH-02", "the owner's escrow refund needs a link of depth 1 relative to E.succParams.lock");
  if (input.source.ref.txHash !== input.pay.escrowRef.txHash || input.source.ref.outputIndex !== input.pay.escrowRef.outputIndex) {
    throw new ProtocolError("R-OFF-01", "the escrow UTxO is not the Pay's own output");
  }
  const balance = adaOnly(input.source);
  const range = refundRange(ctx, e, "owner");
  const base = {
    ...common(ctx),
    source: outRefArgs(input.source.ref),
    redeemerData: dataToJson(actionToData({ type: "EscrowRefundOwner", escrow: e, link: input.link })),
    markerData: markerData(input.source.ref),
    successor: stateOf({ kind: "instrument", params: escrowSuccessorParams(e, input.link) }, balance),
    fromSlot: str(range.fromSlot),
    untilSlot: str(range.untilSlot),
  };
  return range.late ? { intent: "escrowRefundOwnerLate", args: { ...base, fee: sweepFee(e) } } : { intent: "escrowRefundOwnerEarly", args: base };
}

/** The merchant's refund (signed by its payment key, R-AUTH-01), or a third party's before `cancelUntil`. */
export function planEscrowRefund(ctx: PlanContext, party: "merchant" | "third", escrow: EscrowParams, source: Source): EscrowRefundPlan {
  const balance = adaOnly(source);
  const range = refundRange(ctx, escrow, party);
  const base = {
    ...common(ctx),
    source: outRefArgs(source.ref),
    redeemerData: dataToJson(actionToData({ type: party === "merchant" ? "EscrowRefundMerchant" : "EscrowRefundThird", escrow })),
    markerData: markerData(source.ref),
    successor: stateOf({ kind: "instrument", params: escrow.succParams }, balance),
    fromSlot: str(range.fromSlot),
    untilSlot: str(range.untilSlot),
  };
  if (party === "third") return { intent: "escrowRefundThird", args: { ...base, fee: sweepFee(escrow) } };
  const merchantKeyHash = keyPayee(escrow.merchantAddr, "merchant");
  return range.late
    ? { intent: "escrowRefundMerchantLate", args: { ...base, merchantKeyHash, fee: sweepFee(escrow) } }
    : { intent: "escrowRefundMerchantEarly", args: { ...base, merchantKeyHash } };
}

/** The recorded sweep fee of an escrow, paid by the submitter to the escrow's treasury. */
function sweepFee(e: EscrowParams) {
  keyPayee(e.treasuryAddr, "treasury");
  return { address: toBech32(e.treasuryAddr, 0), lovelace: str(e.sweepFee) };
}

function fromBech32Checked(address: string): PlutusAddress {
  let parsed: PlutusAddress;
  try {
    parsed = fromBech32(address);
  } catch {
    throw new ProtocolError("R-OFF-04", "not a Cardano address");
  }
  if (!address.startsWith("addr_test1")) throw new ProtocolError("R-OFF-04", "not a Preprod address");
  return parsed;
}

