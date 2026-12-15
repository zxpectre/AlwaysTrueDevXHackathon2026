// Owner-side monitoring (R-OFF-01, R-OFF-09, R-OFF-16, R-OFF-18) as pure decisions.
//
// The contract layer observes the chain and feeds these functions plain data;
// they decide which escrows are genuine, which the owner must refund, which
// left-out UTxOs it may recover with depth 2, and what to warn about. Nothing
// here touches a network, so every rule is unit-tested in isolation.
import { escrowAddress, instrumentAddress, sameAddress } from "./address.js";
import type { Violation } from "./errors.js";
import { marker, outRefKey } from "./inputs.js";
import { escrowPhase, type EscrowPhase } from "./time.js";
import { NEAR_MAX_VALUE_SIZE } from "./protocol.js";
import type { Action, AssetList, EscrowParams, Hex, InstrumentParams, OutRef, PlutusAddress } from "./types.js";
import { isWithin, lovelaceOf } from "./value.js";

/** A transaction as the owner reads it back from the chain. */
export type ObservedTx = {
  readonly txHash: Hex;
  /** Spend redeemers of the transaction decoded as gcql actions, by input. */
  readonly scriptInputs: readonly { readonly ref: OutRef; readonly action: Action }[];
  readonly outputs: readonly { readonly index: number; readonly address: PlutusAddress; readonly value: AssetList }[];
};

/** A confirmed OP-PAY as the owner reconstructs it (R-INP-03). */
export type ObservedPay = {
  readonly txHash: Hex;
  /** The instrument or successor parameters `P` the Pay spent from. */
  readonly params: InstrumentParams;
  /** The revealed depth-1 link. */
  readonly link: Hex;
  /** `E`, read from the marker input's redeemer. */
  readonly escrow: EscrowParams;
  /** The escrow UTxO the Pay created. */
  readonly escrowRef: OutRef;
  readonly escrowValue: AssetList;
};

/**
 * R-OFF-01 / R-INP-03: read the OP-PAY of `tx`, if it is one. `E` is taken
 * from the marker input's redeemer, and the escrow is genuine only when the
 * transaction created an output at the escrow address derived from that `E`.
 * Returns undefined for any other transaction.
 */
export function readPay(tx: ObservedTx, scriptHash: Hex): ObservedPay | undefined {
  if (tx.scriptInputs.length === 0) return undefined;
  const markerKey = outRefKey(marker(tx.scriptInputs.map((i) => i.ref)));
  const first = tx.scriptInputs.find((i) => outRefKey(i.ref) === markerKey);
  if (!first || first.action.type !== "Pay") return undefined;
  const { params, link, escrow } = first.action;
  const at = escrowAddress(scriptHash, escrow);
  const output = tx.outputs.find((o) => sameAddress(o.address, at));
  if (!output) return undefined;
  return { txHash: tx.txHash, params, link, escrow, escrowRef: { txHash: tx.txHash, outputIndex: output.index }, escrowValue: output.value };
}

/**
 * R-OFF-01: the owner reveals a link for an escrow only when it is the output
 * of a confirmed OP-PAY that spent UTxOs of one of the owner's instruments or
 * successors.
 */
export function isOwnersEscrow(pay: ObservedPay, ownedParams: readonly InstrumentParams[], scriptHash: Hex): boolean {
  const spent = instrumentAddress(scriptHash, pay.params);
  return ownedParams.some((p) => sameAddress(instrumentAddress(scriptHash, p), spent));
}

/**
 * What the owner approved when it revealed a depth-1 link to a terminal: the
 * address it may charge from, the merchant, and the most it may charge.
 */
export type Approval = { readonly lock: Hex; readonly merchant: PlutusAddress; readonly maxAmount: AssetList };

/** A Pay matches an approval when it spent that address, pays that merchant, and charges no more than allowed. */
export function matchesApproval(pay: Pick<ObservedPay, "params" | "escrow">, approval: Approval): boolean {
  return pay.params.lock === approval.lock && sameAddress(pay.escrow.merchantAddr, approval.merchant) && isWithin(pay.escrow.amount, approval.maxAmount);
}

/**
 * The Pays the owner recognizes (R-OFF-16): each approval recognizes at most
 * one Pay, the earliest that matches it, so a second Pay from the same
 * address (§8.2) or an overcharge stays unrecognized and is refunded.
 * `pays` are in chain order.
 */
export function recognizedPays(pays: readonly ObservedPay[], approvals: readonly Approval[]): Set<Hex> {
  const out = new Set<Hex>();
  for (const approval of approvals) {
    const pay = pays.find((p) => !out.has(p.txHash) && matchesApproval(p, approval));
    if (pay) out.add(pay.txHash);
  }
  return out;
}

/**
 * How an escrow ended, once it has. "unknown": the escrow UTxO is gone but
 * no spending transaction was found (indexer lag or a provider error); the
 * owner treats it as not ended.
 */
export type EscrowOutcome = "open" | "refunded" | "released" | "unknown";

const ended = (outcome: EscrowOutcome) => outcome === "refunded" || outcome === "released";

export type TrackedPay = ObservedPay & {
  /** The Pay matches one of the owner's approvals (`recognizedPays`). */
  readonly recognized: boolean;
  readonly outcome: EscrowOutcome;
  /**
   * R-OFF-18: `E.merchantAddr` is a protocol address that is burned
   * (DEF-BURNED). The caller observes it; absent means not burned or not a
   * protocol address.
   */
  readonly destinationBurned?: boolean;
};

export type InstrumentView = {
  readonly params: InstrumentParams;
  /** UTxOs currently at the instrument address, with their serialized value size. */
  readonly utxos: readonly { readonly ref: OutRef; readonly value: AssetList; readonly valueSize: number }[];
  /** A transaction has already spent from this address (DEF-BURNED). */
  readonly burned: boolean;
};

export type OwnerAction =
  /**
   * R-OFF-16: refund an escrow created by a Pay the owner does not recognize;
   * R-OFF-18: or one whose destination is burned (`reason`).
   */
  | { readonly kind: "refund-escrow"; readonly pay: TrackedPay; readonly phase: EscrowPhase; readonly reason: "unrecognized" | "destination-burned" }
  /** R-OFF-16: recover with depth 2 the UTxOs a Pay left out, once its escrow ended. */
  | { readonly kind: "recover-left-out"; readonly instrument: InstrumentView };

export type OwnerReview = { readonly actions: OwnerAction[]; readonly warnings: Violation[] };

export type ReviewInput = {
  readonly scriptHash: Hex;
  readonly now: bigint;
  readonly instruments: readonly InstrumentView[];
  readonly pays: readonly TrackedPay[];
  /** Policies whose tokens the owner prices; others are "unknown tokens" (R-OFF-16). */
  readonly knownPolicies: ReadonlySet<Hex>;
};

const holdsKnownValue = (value: AssetList, known: ReadonlySet<Hex>) =>
  lovelaceOf(value) > 0n || value.some(([policy]) => policy !== "" && known.has(policy));

/** R-OFF-16: what makes an instrument's UTxOs worth the owner's attention (tokens alone are not). */
export function instrumentWarnings(utxos: InstrumentView["utxos"]): Violation[] {
  const out: Violation[] = [];
  if (utxos.some((u) => u.valueSize >= NEAR_MAX_VALUE_SIZE)) out.push({ anchor: "R-OFF-16", message: "a UTxO holds a value near maxValueSize" });
  return out;
}

/** R-OFF-09, R-OFF-16 and R-OFF-18 for every instrument and Pay the owner follows. */
export function reviewOwner(input: ReviewInput): OwnerReview {
  const actions: OwnerAction[] = [];
  const warnings: Violation[] = [];
  const w = (anchor: string, message: string) => warnings.push({ anchor, message });

  for (const pay of input.pays) {
    if (pay.outcome === "unknown") w("R-OFF-16", `the outcome of Pay ${pay.txHash.slice(0, 8)} is not visible yet`);
    if (pay.outcome !== "open") continue;
    const phase = escrowPhase(pay.escrow, input.now);
    if (pay.destinationBurned) {
      // R-OFF-18: whatever the owner approved, a burned destination is
      // unprotected; refund while a refund is possible, otherwise only warn.
      w("R-OFF-18", `the destination of Pay ${pay.txHash.slice(0, 8)} is burned`);
      if (phase !== "payable") actions.push({ kind: "refund-escrow", pay, phase, reason: "destination-burned" });
      continue;
    }
    if (pay.recognized) continue;
    // Dust of unknown tokens is ignored; a payable escrow can no longer be refunded.
    if (phase !== "payable" && holdsKnownValue(pay.escrowValue, input.knownPolicies)) actions.push({ kind: "refund-escrow", pay, phase, reason: "unrecognized" });
  }

  for (const instrument of input.instruments) {
    const { utxos, burned } = instrument;
    if (utxos.length === 0) continue;
    if (burned) {
      // Left out by a Pay: recover with depth 2 only once every escrow of a Pay from this address ended.
      const pending = input.pays.some((p) => p.params.lock === instrument.params.lock && !ended(p.outcome));
      if (!pending) actions.push({ kind: "recover-left-out", instrument });
      else w("R-OFF-16", "UTxOs left out by a Pay wait until its escrow is refunded or released");
      w("R-OFF-09", "value arrived at a burned address");
    }
    warnings.push(...instrumentWarnings(utxos));
  }
  return { actions, warnings };
}
