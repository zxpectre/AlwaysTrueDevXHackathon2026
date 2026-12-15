// Pre-checks of the PROTOCOL.md rules, run before a transaction is built.
//
// The validator is the authority: these checks never replace it. They mirror
// its rules so the library refuses a transaction that would fail phase 2
// (wasting collateral and fees) with an error that names the anchor, and they
// implement the off-chain rules (R-OFF-*) that only parties can apply. Each
// function returns every violation it finds; `assertNone` throws the first.
import { isProtocolAddress, isSpendableMerchant, isWellFormed, sameAddress, sameCredential, sameInstrument, withLock } from "./address.js";
import { hasDepth } from "./chain.js";
import type { Violation } from "./errors.js";
import {
  DEPTH,
  FALLBACK_RELEASE_FEE,
  FALLBACK_SWEEP_FEE,
  MIN_CREDIT_WINDOW_MS,
  MIN_RELEASE_FEE,
  MIN_SWEEP_FEE,
  MIN_WINDOW_GAP_MS,
  MAX_UTXOS_PER_TX,
  NEAR_MAX_VALUE_SIZE,
} from "./protocol.js";
import type { AssetList, EscrowParams, FeeSettings, Hex, InstrumentParams, PlutusAddress } from "./types.js";
import { isWithin, lovelaceOf, nonAdaAssetCount } from "./value.js";

const v = (anchor: string, message: string): Violation => ({ anchor, message });

/** R-TIME-03: `0 ≤ cancelWindow < creditWindow`. */
export function checkWindows(p: Pick<InstrumentParams, "cancelWindow" | "creditWindow">): Violation[] {
  return p.cancelWindow >= 0n && p.cancelWindow < p.creditWindow
    ? []
    : [v("R-TIME-03", `windows must satisfy 0 ≤ cancelWindow < creditWindow (got ${p.cancelWindow} and ${p.creditWindow})`)];
}

/**
 * R-OFF-11: the owner never creates an instrument with `creditWindow` below 1
 * hour or with less than 30 minutes between the windows. `devWindows` lifts
 * this off-chain rule for demos and tests (the caller refuses it on mainnet);
 * R-TIME-03 always applies.
 */
export function checkOwnerWindows(
  p: Pick<InstrumentParams, "cancelWindow" | "creditWindow">,
  { devWindows = false }: { devWindows?: boolean } = {},
): Violation[] {
  const out = checkWindows(p);
  if (devWindows) return out;
  if (p.creditWindow < MIN_CREDIT_WINDOW_MS) out.push(v("R-OFF-11", "creditWindow must be at least 1 hour"));
  if (p.creditWindow - p.cancelWindow < MIN_WINDOW_GAP_MS) out.push(v("R-OFF-11", "creditWindow must exceed cancelWindow by at least 30 minutes"));
  return out;
}

/**
 * R-PAY-04 and R-PAY-05 for a fee source, and R-SET-05 (settings fees not
 * above the fallback values) when `fallback` is given. These are the rules
 * OP-PAY applies to the fee source; R-OFF-03 applies them to a deployment's
 * fallback values.
 */
export function checkFeeSource(fees: FeeSettings, scriptHash: Hex, fallback?: FeeSettings): Violation[] {
  const out: Violation[] = [];
  if (!isWellFormed(fees.treasury)) out.push(v("R-PAY-04", "treasury address is not well formed"));
  if (fees.releaseFee < MIN_RELEASE_FEE) out.push(v("R-PAY-04", `releaseFee must be ≥ ${MIN_RELEASE_FEE}`));
  if (fees.sweepFee < MIN_SWEEP_FEE) out.push(v("R-PAY-04", "sweepFee must be ≥ 0"));
  if (isProtocolAddress(fees.treasury, scriptHash)) out.push(v("R-PAY-05", "treasury must not be a protocol address"));
  if (fallback) {
    if (fees.releaseFee > fallback.releaseFee) out.push(v("R-SET-05", "settings releaseFee exceeds the fallback value"));
    if (fees.sweepFee > fallback.sweepFee) out.push(v("R-SET-05", "settings sweepFee exceeds the fallback value"));
  }
  return out;
}

/** R-OFF-14: fee values the operator configures (initial or proposed) pass OP-PAY's rules and stay within the fallback. */
export function checkOperatorFees(fees: FeeSettings, scriptHash: Hex, fallback: FeeSettings): Violation[] {
  return checkFeeSource(fees, scriptHash, fallback).map((x) => (x.anchor === "R-SET-05" ? v("R-OFF-14", x.message) : x));
}

/**
 * R-OFF-03: the fallback values of a deployment carry PARAM-FALLBACK-*-FEE and
 * pass the rules OP-PAY applies to the fee source.
 */
export function checkFallback(fallback: FeeSettings, scriptHash: Hex): Violation[] {
  const out = checkFeeSource(fallback, scriptHash).map((x) => v("R-OFF-03", x.message));
  if (fallback.releaseFee !== FALLBACK_RELEASE_FEE) out.push(v("R-OFF-03", `fallback releaseFee must be ${FALLBACK_RELEASE_FEE}`));
  if (fallback.sweepFee !== FALLBACK_SWEEP_FEE) out.push(v("R-OFF-03", `fallback sweepFee must be ${FALLBACK_SWEEP_FEE}`));
  return out;
}

export type PayCheck = {
  readonly scriptHash: Hex;
  readonly params: InstrumentParams;
  readonly link: Hex;
  readonly escrow: EscrowParams;
  /** DEF-BALANCE: sum of the spent instrument or successor inputs. */
  readonly balance: AssetList;
  /** The fee source the transaction will present (DEF-FEE-SOURCE). */
  readonly feeSource: FeeSettings;
  /** The validity upper bound `u`, as the script will see it. */
  readonly upper: bigint;
};

/** Every precondition of OP-PAY: the depth-1 link, R-TIME-03 and R-PAY-01 … R-PAY-08. */
export function checkPay(c: PayCheck): Violation[] {
  const { escrow: e, params: p } = c;
  const out: Violation[] = [];
  if (!hasDepth(c.link, p.lock, DEPTH.pay)) out.push(v("R-LINK-01", "the link is not of depth 1 relative to P.lock"));
  out.push(...checkWindows(p));
  if (!isWithin(e.amount, c.balance)) out.push(v("R-PAY-01", "E.amount must be canonical, non-negative and within the balance"));
  if (!isWellFormed(e.merchantAddr)) out.push(v("R-PAY-02", "merchantAddr is not well formed"));
  const recorded = { treasury: e.treasuryAddr, releaseFee: e.releaseFee, sweepFee: e.sweepFee };
  if (
    !sameAddress(recorded.treasury, c.feeSource.treasury) ||
    recorded.releaseFee !== c.feeSource.releaseFee ||
    recorded.sweepFee !== c.feeSource.sweepFee
  ) {
    out.push(v("R-PAY-03", "treasuryAddr, releaseFee and sweepFee must equal the fee source"));
  }
  out.push(...checkFeeSource(recorded, c.scriptHash));
  if (!isSpendableMerchant(e.merchantAddr, c.scriptHash)) out.push(v("R-PAY-05", "a merchantAddr at a protocol address must have a script stake credential"));
  if (sameCredential(e.merchantAddr.payment, e.treasuryAddr.payment)) out.push(v("R-PAY-06", "merchant and treasury must not share a payment credential"));
  const ada = lovelaceOf(e.amount);
  if (ada < e.releaseFee) out.push(v("R-PAY-07", "the ADA in E.amount must cover releaseFee"));
  else if (ada === e.releaseFee && nonAdaAssetCount(e.amount) === 0) out.push(v("R-PAY-07", "E.amount − releaseFee must not be empty"));
  const succ = withLock(p, c.link);
  if (!sameInstrument(e.succParams, succ)) out.push(v("R-PAY-08", "E.succParams must be P with lock replaced by the link"));
  if (e.cancelUntil !== c.upper + p.cancelWindow || e.creditUntil !== c.upper + p.creditWindow) {
    out.push(v("R-PAY-08", "cancelUntil and creditUntil must be the upper bound plus the windows"));
  }
  return out;
}

/**
 * The merchant's min-ADA estimate used by R-OFF-05 and INV-09: a key-hash
 * base address output carrying the marker inline datum. Its CBOR is below
 * 120 bytes; the ledger adds 160 bytes of overhead per output.
 */
export const merchantMinAda = (coinsPerUtxoByte: bigint): bigint => (160n + 120n) * coinsPerUtxoByte;

/**
 * R-OFF-05: a new instrument is funded with at least
 * PARAM-FALLBACK-RELEASE-FEE plus the merchant output's min-ADA, in a single
 * deposit.
 */
export function checkMinimumLoad(deposit: AssetList, coinsPerUtxoByte: bigint): Violation[] {
  const needed = FALLBACK_RELEASE_FEE + merchantMinAda(coinsPerUtxoByte);
  return lovelaceOf(deposit) >= needed ? [] : [v("R-OFF-05", `the first deposit must hold at least ${needed} lovelace`)];
}

/** The language of a script credential, as the party that controls it knows it. */
export type ScriptLanguage = "Native" | "PlutusV1" | "PlutusV2" | "PlutusV3";

/**
 * R-OFF-04: a treasury or merchant whose payment credential is a script is a
 * Plutus V2 or V3 script (Plutus V1 cannot spend outputs with inline datums).
 * A script hash does not reveal its language, so the caller states it.
 */
export function checkScriptPayee(role: "merchant" | "treasury", address: PlutusAddress, language?: ScriptLanguage): Violation[] {
  if (address.payment.type !== "script" || language === "PlutusV2" || language === "PlutusV3") return [];
  return [v("R-OFF-04", `a ${role} whose payment credential is a script must be a Plutus V2 or V3 script (${language ? `got ${language}` : "state its language"})`)];
}

export type TerminalPolicy = {
  /** Largest `creditWindow` the terminal accepts (ms). */
  readonly maxCreditWindow: bigint;
  /** Lowest balance the terminal accepts (lovelace). */
  readonly minLovelace: bigint;
};

/**
 * R-OFF-12: a terminal rejects instruments with insufficient ADA, with a
 * total value near `maxValueSize`, with UTxOs that do not fit in one `OP-PAY`
 * (`MAX_UTXOS_PER_TX`), or with a `creditWindow` above its policy.
 * `totalValueSize` is the serialized size of the sum of the UTxOs, which the
 * escrow output will hold.
 */
export function checkTerminalInstrument(
  p: InstrumentParams,
  holding: { readonly utxos: readonly { readonly value: AssetList }[]; readonly totalValueSize: number },
  policy: TerminalPolicy,
): Violation[] {
  const out: Violation[] = [];
  const { utxos } = holding;
  if (utxos.length === 0) out.push(v("R-OFF-12", "the instrument holds nothing"));
  if (utxos.length > MAX_UTXOS_PER_TX) out.push(v("R-OFF-12", `${utxos.length} UTxOs do not fit in one OP-PAY (at most ${MAX_UTXOS_PER_TX})`));
  const ada = utxos.reduce((sum, u) => sum + lovelaceOf(u.value), 0n);
  if (ada < policy.minLovelace) out.push(v("R-OFF-12", "insufficient ADA"));
  if (holding.totalValueSize >= NEAR_MAX_VALUE_SIZE) out.push(v("R-OFF-12", "the total value is near maxValueSize"));
  if (p.creditWindow > policy.maxCreditWindow) out.push(v("R-OFF-12", "creditWindow is above the terminal's policy"));
  return out;
}
