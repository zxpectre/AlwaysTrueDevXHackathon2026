// Validity ranges and time windows (DEF-BEFORE, DEF-AFTER, R-TIME-01,
// R-TIME-02).
//
// The ledger states a validity range in slots and presents it to the script
// as POSIX milliseconds (`zeroTime + (slot − zeroSlot) · slotLength`). The
// validator compares the bounds exactly as presented. So every bound this
// library sets is a slot boundary: what the builder asks for is exactly what
// the script sees, and `E.cancelUntil = u + P.cancelWindow` (OP-PAY) holds
// for the `u` the script reads.
import type { EscrowParams } from "./types.js";

/** Slot timing of a network (Evolution's `SlotConfig`, with bigint times). */
export type SlotTiming = { readonly zeroTime: bigint; readonly zeroSlot: bigint; readonly slotLength: number };

export const slotToPosix = (slot: bigint, t: SlotTiming): bigint => t.zeroTime + (slot - t.zeroSlot) * BigInt(t.slotLength);

/** The last slot that starts at or before `ms`. */
export function slotAtOrBefore(ms: bigint, t: SlotTiming): bigint {
  const elapsed = ms - t.zeroTime;
  const len = BigInt(t.slotLength);
  // Floor division that also rounds towards −∞ for times before zeroTime.
  const q = elapsed >= 0n ? elapsed / len : -((-elapsed + len - 1n) / len);
  return t.zeroSlot + q;
}

/** POSIX time of the slot boundary at or before `ms`. */
export const floorToSlot = (ms: bigint, t: SlotTiming): bigint => slotToPosix(slotAtOrBefore(ms, t), t);

/**
 * DEF-BEFORE: the latest upper bound that keeps a transaction before `x`
 * (`upper ≤ x`).
 */
export const upperBoundBefore = (x: bigint, t: SlotTiming): bigint => floorToSlot(x, t);

/**
 * DEF-AFTER: the earliest lower bound that makes a transaction after `x`
 * (`lower > x`).
 */
export const lowerBoundAfter = (x: bigint, t: SlotTiming): bigint => slotToPosix(slotAtOrBefore(x, t) + 1n, t);

/** The windows an escrow records, as seen at time `now`. */
export type EscrowPhase =
  /** Before `cancelUntil`: owner and merchant refund free; third parties for `sweepFee`. */
  | "cancelable"
  /** Between `cancelUntil` and `creditUntil`: owner or merchant refund for `sweepFee`. */
  | "late"
  /** After `creditUntil`: any party can `Release`. */
  | "payable";

/**
 * The phase in which a transaction submitted at `now` can still land. A
 * transaction is "before X" only with an upper bound ≤ X, and its lower bound
 * cannot be in the future, so the boundary instants belong to the later
 * phase only once a slot has passed them.
 */
export function escrowPhase(e: Pick<EscrowParams, "cancelUntil" | "creditUntil">, now: bigint): EscrowPhase {
  if (now < e.cancelUntil) return "cancelable";
  if (now <= e.creditUntil) return "late";
  return "payable";
}

/** Milliseconds until the escrow leaves its current phase (0 once payable). */
export function msToNextPhase(e: Pick<EscrowParams, "cancelUntil" | "creditUntil">, now: bigint): bigint {
  const phase = escrowPhase(e, now);
  if (phase === "cancelable") return e.cancelUntil - now;
  if (phase === "late") return e.creditUntil - now + 1n;
  return 0n;
}
