// Arguments of each GameChanger intent, prepared from the app's own data with
// the protocol library: parameters, addresses (paramsHash as the stake script
// credential), redeemers, settlement markers, validity ranges in slots and
// every off-chain check (R-OFF-01, R-OFF-11, R-PAY-*, R-AUTH-*). Amounts and
// slots are bigint here and decimal strings in the arguments.
//
// Every flow spends every UTxO of the address (R-OFF-07) with every asset
// it holds; a group of at most `MAX_UTXOS_PER_TX` UTxOs is one transaction
// (`sourceGroups`). A payee is a key-hash address or a card (a spendable
// protocol address, R-PAY-05); other script addresses are refused because
// their Plutus version cannot be checked (R-OFF-04).
import {
  actionToData,
  ADA,
  balance as sumValues,
  canonical,
  checkOwnerWindows,
  checkPay,
  compareOutRef,
  isProtocolAddress,
  isSpendableMerchant,
  isWithin,
  marker,
  MAX_UTXOS_PER_TX,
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
  type AssetList,
  isEmpty,
  type PlutusAddress,
  fromBech32,
} from "gcql";

import { dataToJson } from "./data";
import {
  type AssetArgs,
  type DeploymentArgs,
  type EscrowRefundArgs,
  type EscrowRefundLateArgs,
  type FundArgs,
  type MerchantRefundArgs,
  type MerchantRefundLateArgs,
  type OutRefArgs,
  type PayArgs,
  type PayoutArgs,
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

/** One protocol UTxO: its reference and value. */
export type SourceUtxo = { readonly ref: OutRef; readonly value: AssetList };
/** The protocol UTxOs one transaction spends, and the sum of their values. */
export type Source = { readonly refs: readonly OutRef[]; readonly value: AssetList };

/** `utxos` as the source of one transaction. */
export const sourceOf = (utxos: readonly SourceUtxo[]): Source => ({ refs: utxos.map((u) => u.ref), value: sumValues(utxos.map((u) => u.value)) });

/**
 * R-OFF-07: every UTxO of an address, in groups that each fit in one
 * transaction (`MAX_UTXOS_PER_TX`), in out-ref order. More than one group
 * means several transactions revealing the same link, submitted together.
 */
export function sourceGroups(utxos: readonly SourceUtxo[]): Source[] {
  if (utxos.length === 0) throw new ProtocolError("R-OFF-07", "no balance at this card");
  const sorted = [...utxos].sort((a, b) => compareOutRef(a.ref, b.ref));
  const out: Source[] = [];
  for (let i = 0; i < sorted.length; i += MAX_UTXOS_PER_TX) out.push(sourceOf(sorted.slice(i, i + MAX_UTXOS_PER_TX)));
  return out;
}

/** A source that one transaction can spend: at least one UTxO, at most `MAX_UTXOS_PER_TX`. */
function checked(source: Source): Source {
  if (source.refs.length === 0) throw new ProtocolError("R-OFF-07", "no balance at this card");
  if (source.refs.length > MAX_UTXOS_PER_TX) throw new ProtocolError("R-OFF-07", `one transaction spends at most ${MAX_UTXOS_PER_TX} UTxOs`);
  return source;
}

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

/** A value as the wallet's asset list: ADA as "ada"/"ada", tokens by policy and hex name. */
export function assetArgs(value: AssetList): AssetArgs[] {
  return canonical(value).flatMap(([policy, tokens]) =>
    tokens.map(([name, quantity]): AssetArgs => (policy === ADA ? { policyId: "ada", assetName: "ada", quantity: str(quantity) } : { policyId: policy, assetNameHex: name, quantity: str(quantity) })),
  );
}

/** The stake credential, lovelace and assets of a protocol output. */
const stateOf = (params: Params, value: AssetList): StateArgs => ({ stakeHash: paramsHash(params), balance: str(lovelaceOf(value)), assets: assetArgs(value) });

/** A payment of `value` to `address`. */
const payout = (address: PlutusAddress, value: AssetList): PayoutArgs => ({ address: toBech32(address, 0), lovelace: str(lovelaceOf(value)), assets: assetArgs(value) });

/** The key hash that must sign for `address` (a merchant refund, R-AUTH-01). */
function keyPayee(address: PlutusAddress, role: string): Hex {
  if (address.payment.type !== "key") throw new ProtocolError("R-AUTH-01", `only a key-hash ${role} signs in this wallet flow`);
  return address.payment.hash;
}

const nowSlot = (ctx: PlanContext) => slotAtOrBefore(ctx.now, ctx.timing);
/** DEF-MARKER: the lowest spent protocol input. */
const markerData = (source: Source) => dataToJson(markerToData(marker(source.refs)));
const sourcesArgs = (source: Source): OutRefArgs[] => [...source.refs].sort(compareOutRef).map((ref) => ({ txHash: ref.txHash, index: ref.outputIndex }));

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
    state: { ...stateOf(p, lovelace(amount)), paramsData: dataToJson(data), paramsCbor: serialiseDataHex(data) },
    windows: { cancel: str(params.cancelWindow), credit: str(params.creditWindow) },
    devWindows,
  };
}

/** Quantum Leap / Rescue (OP-REFUND-OWNER): every UTxO and asset of `source` moves to the successor locked with the depth-2 link. */
export function planRefundOwner(ctx: PlanContext, params: InstrumentParams, link: Hex, source: Source): RefundOwnerArgs & { successor: StateArgs } {
  if (depthOf(link, params.lock) !== DEPTH.refundOwner) throw new ProtocolError("R-AUTH-03", "OP-REFUND-OWNER needs a link of depth 2");
  checked(source);
  const successor = withLock(params, link);
  return {
    ...common(ctx),
    sources: sourcesArgs(source),
    redeemerData: dataToJson(actionToData({ type: "RefundOwner", params, link })),
    markerData: markerData(source),
    successor: stateOf({ kind: "instrument", params: successor }, source.value),
  };
}

/** OP-REFUND-RESCUE with the depth-1 link; the submitter pays the fallback sweep fee (never the principal). */
export function planRefundRescue(ctx: PlanContext, params: InstrumentParams, link: Hex, source: Source): RefundRescueArgs {
  if (depthOf(link, params.lock) !== DEPTH.refundRescue) throw new ProtocolError("R-AUTH-03", "OP-REFUND-RESCUE needs a link of depth 1");
  checked(source);
  const fees = ctx.gc.deployment.gcql.config.fallback;
  return {
    ...common(ctx),
    sources: sourcesArgs(source),
    redeemerData: dataToJson(actionToData({ type: "RefundRescue", params, link })),
    markerData: markerData(source),
    successor: stateOf({ kind: "instrument", params: withLock(params, link) }, source.value),
    fee: payout(fees.treasury, lovelace(fees.sweepFee)),
  };
}

// ── Merchant ─────────────────────────────────────────────────────────────────

export type PayPlan = { readonly args: PayArgs; readonly escrow: EscrowParams; readonly upper: bigint };

/**
 * OP-PAY: the whole balance of `source` (every UTxO and asset) into a new
 * escrow with the fallback fee source (no settings reference input,
 * R-SET-02). `amount` is what the payee is owed: a value, or "all" of the
 * source. The payee is a key-hash address or a card (`checkDestination`).
 * `ttlSlots` bounds the upper validity (the escrow's windows start there).
 */
export function planPay(
  ctx: PlanContext,
  input: { params: InstrumentParams; link: Hex; source: Source; merchant: string; amount: AssetList | "all"; ttlSlots?: bigint },
): PayPlan {
  const { params: p, link } = input;
  const source = checked(input.source);
  const balance = source.value;
  const fees: FeeSettings = ctx.gc.deployment.gcql.config.fallback;
  const scriptHash = ctx.gc.deployment.gcql.scriptHash;
  const merchantAddr = checkDestination(input.merchant, scriptHash);
  const amount = input.amount === "all" ? canonical(balance) : canonical(input.amount);
  if (!isWithin(amount, balance)) throw new ProtocolError("R-PAY-01", "the payment exceeds the card balance");
  const remainder = subtract(balance, amount);
  if (!isEmpty(remainder) && lovelaceOf(remainder) < MIN_REMAINDER) throw new ProtocolError("R-PAY-01", "leave at least 2 ADA on the card, or charge its exact balance");
  const slot = nowSlot(ctx);
  const untilSlot = slot + (input.ttlSlots ?? PLAN_SLOTS);
  const upper = slotToPosix(untilSlot, ctx.timing);
  const escrow: EscrowParams = {
    merchantAddr,
    amount,
    treasuryAddr: fees.treasury,
    releaseFee: fees.releaseFee,
    sweepFee: fees.sweepFee,
    cancelUntil: upper + p.cancelWindow,
    creditUntil: upper + p.creditWindow,
    succParams: withLock(p, link),
  };
  const violations = checkPay({ scriptHash, params: p, link, escrow, balance, feeSource: fees, upper });
  if (violations.length > 0) throw new ProtocolError(violations[0]!.anchor, violations[0]!.message);
  // The lower bound only tolerates a wallet tip behind the local clock; OP-PAY constrains the upper bound.
  const fromSlot = slot - PLAN_SLOTS > ctx.timing.zeroSlot ? slot - PLAN_SLOTS : ctx.timing.zeroSlot;
  const args: PayArgs = {
    ...common(ctx),
    sources: sourcesArgs(source),
    redeemerData: dataToJson(actionToData({ type: "Pay", params: p, link, escrow })),
    markerData: markerData(source),
    successor: stateOf({ kind: "escrow", params: escrow }, balance),
    fromSlot: str(fromSlot),
    untilSlot: str(untilSlot),
  };
  return { args, escrow, upper };
}

/**
 * OP-RELEASE after `creditUntil`: `amount − releaseFee` (every asset) to the
 * merchant, which may be a card, `releaseFee` to the treasury, both with the
 * marker, and the remainder, if any, to the successor.
 */
export function planRelease(ctx: PlanContext, escrow: EscrowParams, source: Source): ReleaseArgs {
  if (checked(source).refs.length !== 1) throw new ProtocolError("R-INP-02", "an escrow spend has exactly one script input");
  if (!isWithin(escrow.amount, source.value)) throw new ProtocolError("INV-06", "the escrow balance is below its amount");
  const remainder = subtract(source.value, escrow.amount);
  const fromSlot = slotAtOrBefore(escrow.creditUntil, ctx.timing) + 1n;
  const slot = nowSlot(ctx);
  return {
    ...common(ctx),
    sources: sourcesArgs(source),
    redeemerData: dataToJson(actionToData({ type: "Release", escrow })),
    markerData: markerData(source),
    successor: stateOf({ kind: "instrument", params: escrow.succParams }, remainder),
    fromSlot: str(fromSlot),
    untilSlot: str((slot > fromSlot ? slot : fromSlot) + PLAN_SLOTS),
    merchant: payout(escrow.merchantAddr, subtract(escrow.amount, lovelace(escrow.releaseFee))),
    treasury: payout(escrow.treasuryAddr, lovelace(escrow.releaseFee)),
    emptySuccessor: isEmpty(remainder),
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
  const [ref, ...others] = input.source.refs;
  if (!ref || others.length > 0 || ref.txHash !== input.pay.escrowRef.txHash || ref.outputIndex !== input.pay.escrowRef.outputIndex) {
    throw new ProtocolError("R-OFF-01", "the escrow UTxO is not the Pay's own output");
  }
  const range = refundRange(ctx, e, "owner");
  const base = {
    ...common(ctx),
    sources: sourcesArgs(input.source),
    redeemerData: dataToJson(actionToData({ type: "EscrowRefundOwner", escrow: e, link: input.link })),
    markerData: markerData(input.source),
    successor: stateOf({ kind: "instrument", params: escrowSuccessorParams(e, input.link) }, input.source.value),
    fromSlot: str(range.fromSlot),
    untilSlot: str(range.untilSlot),
  };
  return range.late ? { intent: "escrowRefundOwnerLate", args: { ...base, fee: sweepFee(e) } } : { intent: "escrowRefundOwnerEarly", args: base };
}

/** The merchant's refund (signed by its payment key, R-AUTH-01), or a third party's before `cancelUntil`. */
export function planEscrowRefund(ctx: PlanContext, party: "merchant" | "third", escrow: EscrowParams, source: Source): EscrowRefundPlan {
  if (checked(source).refs.length !== 1) throw new ProtocolError("R-INP-02", "an escrow spend has exactly one script input");
  const range = refundRange(ctx, escrow, party);
  const base = {
    ...common(ctx),
    sources: sourcesArgs(source),
    redeemerData: dataToJson(actionToData({ type: party === "merchant" ? "EscrowRefundMerchant" : "EscrowRefundThird", escrow })),
    markerData: markerData(source),
    successor: stateOf({ kind: "instrument", params: escrow.succParams }, source.value),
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
const sweepFee = (e: EscrowParams): PayoutArgs => payout(e.treasuryAddr, lovelace(e.sweepFee));

/**
 * A destination a send can pay, or throws:
 * - a Preprod address with a key-hash payment credential;
 * - a card of this deployment (a protocol address whose stake part is a
 *   script credential, R-PAY-05), own or someone else's;
 * - never another script address: its Plutus version cannot be checked here
 *   (R-OFF-04), and a Plutus V1 script could never spend the payment.
 */
export function checkDestination(address: string, scriptHash: Hex): PlutusAddress {
  const parsed = fromBech32Checked(address);
  if (isProtocolAddress(parsed, scriptHash)) {
    if (!isSpendableMerchant(parsed, scriptHash)) throw new ProtocolError("R-PAY-05", "this card address could never be spent");
    return parsed;
  }
  if (parsed.payment.type !== "key") throw new ProtocolError("R-OFF-04", "a script address other than a GC Card cannot be checked");
  return parsed;
}

/** `checkDestination` as a yes or no, for checking an address while it is typed. */
export function isDestination(address: string, scriptHash: Hex): boolean {
  try {
    checkDestination(address, scriptHash);
    return true;
  } catch {
    return false;
  }
}

/** Is `address` a card of this deployment (a protocol address)? */
export function isCardAddress(address: string, scriptHash: Hex): boolean {
  try {
    return isProtocolAddress(fromBech32Checked(address), scriptHash);
  } catch {
    return false;
  }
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

