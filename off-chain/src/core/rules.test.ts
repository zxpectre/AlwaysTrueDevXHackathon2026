// Unit tests of the rule pre-checks (rules.ts) and the owner monitor
// (monitor.ts). Every rejection has a positive control.
import { describe, expect, it } from "vitest";

import { escrowAddress, instrumentAddress, withLock } from "./address.js";
import { assertNone, ProtocolError, type Violation } from "./errors.js";
import { balance20, escrow, fallback, fill, instrument, merchant, PAY_UPPER, SCRIPT, scriptMerchant, TOKEN_POLICY, treasury, x0, x1, x2 } from "./fixtures.test-kit.js";
import { isOwnersEscrow, matchesApproval, readPay, recognizedPays, reviewOwner, type InstrumentView, type ObservedTx, type TrackedPay } from "./monitor.js";
import { DEV_WINDOWS, FALLBACK_RELEASE_FEE, MAX_UTXOS_PER_TX, MIN_RELEASE_FEE } from "./protocol.js";
import {
  checkFallback,
  checkFeeSource,
  checkMinimumLoad,
  checkOwnerWindows,
  checkPay,
  checkScriptPayee,
  checkTerminalInstrument,
  checkWindows,
  merchantMinAda,
  type PayCheck,
} from "./rules.js";
import type { EscrowParams } from "./types.js";
import { add, lovelace, lovelaceOf as lovelaceOfAmount } from "./value.js";

const anchors = (violations: Violation[]) => violations.map((x) => x.anchor);

describe("R-TIME-03 and R-OFF-11 windows", () => {
  it("0 ≤ cancelWindow < creditWindow", () => {
    expect(checkWindows({ cancelWindow: 0n, creditWindow: 1n })).toEqual([]);
    expect(anchors(checkWindows({ cancelWindow: 1n, creditWindow: 1n }))).toEqual(["R-TIME-03"]);
    expect(anchors(checkWindows({ cancelWindow: -1n, creditWindow: 1n }))).toEqual(["R-TIME-03"]);
  });
  it("the owner needs creditWindow ≥ 1 h and a 30 min gap", () => {
    expect(checkOwnerWindows({ cancelWindow: 1_800_000n, creditWindow: 3_600_000n })).toEqual([]);
    expect(anchors(checkOwnerWindows({ cancelWindow: 1_800_000n, creditWindow: 3_599_999n }))).toContain("R-OFF-11");
    expect(anchors(checkOwnerWindows({ cancelWindow: 1_800_001n, creditWindow: 3_600_000n }))).toEqual(["R-OFF-11"]);
  });
  it("the dev override lifts R-OFF-11 but never R-TIME-03", () => {
    expect(checkOwnerWindows(DEV_WINDOWS, { devWindows: true })).toEqual([]);
    expect(anchors(checkOwnerWindows(DEV_WINDOWS))).toContain("R-OFF-11");
    expect(anchors(checkOwnerWindows({ cancelWindow: 5n, creditWindow: 5n }, { devWindows: true }))).toEqual(["R-TIME-03"]);
  });
});

describe("fee source (R-PAY-04, R-PAY-05, R-SET-05, R-OFF-03)", () => {
  it("accepts the fallback values and fees equal to them", () => {
    expect(checkFeeSource(fallback, SCRIPT)).toEqual([]);
    expect(checkFeeSource(fallback, SCRIPT, fallback)).toEqual([]);
    expect(checkFallback(fallback, SCRIPT)).toEqual([]);
  });
  it("rejects each R-PAY-04 / R-PAY-05 breach", () => {
    expect(anchors(checkFeeSource({ ...fallback, releaseFee: MIN_RELEASE_FEE - 1n }, SCRIPT))).toEqual(["R-PAY-04"]);
    expect(checkFeeSource({ ...fallback, releaseFee: MIN_RELEASE_FEE }, SCRIPT)).toEqual([]);
    expect(anchors(checkFeeSource({ ...fallback, sweepFee: -1n }, SCRIPT))).toEqual(["R-PAY-04"]);
    expect(checkFeeSource({ ...fallback, sweepFee: 0n }, SCRIPT)).toEqual([]);
    expect(anchors(checkFeeSource({ ...fallback, treasury: { payment: { type: "key", hash: "e5" } } }, SCRIPT))).toEqual(["R-PAY-04"]);
    expect(anchors(checkFeeSource({ ...fallback, treasury: instrumentAddress(SCRIPT, instrument) }, SCRIPT))).toEqual(["R-PAY-05"]);
  });
  it("R-SET-05: settings fees above the fallback fail", () => {
    expect(anchors(checkFeeSource({ ...fallback, releaseFee: fallback.releaseFee + 1n }, SCRIPT, fallback))).toEqual(["R-SET-05"]);
    expect(anchors(checkFeeSource({ ...fallback, sweepFee: fallback.sweepFee + 1n }, SCRIPT, fallback))).toEqual(["R-SET-05"]);
  });
  it("R-OFF-03: a deployment's fallback carries the PARAM-FALLBACK values", () => {
    expect(anchors(checkFallback({ ...fallback, releaseFee: 1_500_000n }, SCRIPT))).toEqual(["R-OFF-03"]);
    expect(anchors(checkFallback({ ...fallback, sweepFee: 1_000_000n }, SCRIPT))).toEqual(["R-OFF-03"]);
    expect(anchors(checkFallback({ ...fallback, treasury: instrumentAddress(SCRIPT, instrument) }, SCRIPT))).toEqual(["R-OFF-03"]);
  });
});

describe("OP-PAY preconditions (R-PAY-01 … R-PAY-08)", () => {
  const base: PayCheck = { scriptHash: SCRIPT, params: instrument, link: x1, escrow: escrow(), balance: balance20, feeSource: fallback, upper: PAY_UPPER };
  const pay = (e: Partial<EscrowParams>, extra: Partial<PayCheck> = {}) => anchors(checkPay({ ...base, escrow: escrow(undefined, e), ...extra }));

  it("control: the vector escrow passes", () => expect(checkPay(base)).toEqual([]));
  it("R-LINK-01: depth 1 only", () => {
    expect(anchors(checkPay({ ...base, link: x2 }))).toContain("R-LINK-01");
  });
  it("R-PAY-01: amount within the balance and canonical", () => {
    expect(pay({ amount: lovelace(20_000_001n) })).toContain("R-PAY-01");
    expect(pay({ amount: lovelace(20_000_000n) })).not.toContain("R-PAY-01");
    expect(pay({ amount: [[TOKEN_POLICY, [["746f6b", 1n]]], ["", [["", 3_000_000n]]]] })).toContain("R-PAY-01");
  });
  it("R-PAY-02: well formed merchant", () => {
    expect(pay({ merchantAddr: { payment: { type: "key", hash: "d3".repeat(29) } } })).toContain("R-PAY-02");
    expect(pay({ merchantAddr: scriptMerchant })).toEqual([]);
  });
  it("R-PAY-03: recorded fees equal the fee source", () => {
    expect(pay({ releaseFee: FALLBACK_RELEASE_FEE - 1n })).toContain("R-PAY-03");
    expect(pay({ treasuryAddr: { payment: { type: "key", hash: fill("e6") } } })).toContain("R-PAY-03");
  });
  it("R-PAY-05 and R-PAY-06", () => {
    // A card (a protocol address with a script stake credential) is a valid merchant.
    expect(pay({ merchantAddr: instrumentAddress(SCRIPT, withLock(instrument, x2)) })).toEqual([]);
    // A protocol address that could never be spent is not.
    expect(pay({ merchantAddr: { payment: { type: "script", hash: SCRIPT } } })).toContain("R-PAY-05");
    expect(pay({ merchantAddr: { payment: { type: "script", hash: SCRIPT }, stake: { type: "key", hash: fill("f7") } } })).toContain("R-PAY-05");
    // The treasury still cannot be a protocol address (it would also share the merchant's credential here).
    expect(checkFeeSource({ ...fallback, treasury: instrumentAddress(SCRIPT, instrument) }, SCRIPT).map((x) => x.anchor)).toEqual(["R-PAY-05"]);
    expect(pay({ merchantAddr: { payment: treasury.payment, stake: { type: "key", hash: fill("f7") } } })).toContain("R-PAY-06");
  });
  it("R-PAY-07: ADA covers releaseFee and the merchant gets something", () => {
    expect(pay({ amount: lovelace(FALLBACK_RELEASE_FEE - 1n) })).toContain("R-PAY-07");
    expect(pay({ amount: lovelace(FALLBACK_RELEASE_FEE) })).toContain("R-PAY-07");
    expect(pay({ amount: lovelace(FALLBACK_RELEASE_FEE + 1n) })).toEqual([]);
    expect(pay({ amount: add(lovelace(FALLBACK_RELEASE_FEE), [[TOKEN_POLICY, [["746f6b", 1n]]]]) })).toEqual([]);
  });
  it("R-PAY-08: successor and windows", () => {
    expect(pay({ succParams: withLock(instrument, x2) })).toContain("R-PAY-08");
    expect(pay({ cancelUntil: PAY_UPPER + instrument.cancelWindow + 1n })).toContain("R-PAY-08");
    expect(pay({}, { upper: PAY_UPPER + 1000n })).toContain("R-PAY-08");
  });
  it("assertNone throws the first violation with its anchor", () => {
    expect(() => assertNone(checkPay({ ...base, link: x2 }))).toThrow(ProtocolError);
    expect(() => assertNone(checkPay({ ...base, link: x2 }))).toThrow(/^R-LINK-01/);
    expect(() => assertNone([])).not.toThrow();
  });
});

describe("R-OFF-05 and R-OFF-12", () => {
  const coins = 4310n;
  it("minimum load: fallback releaseFee plus the merchant min-ADA", () => {
    const needed = FALLBACK_RELEASE_FEE + merchantMinAda(coins);
    expect(checkMinimumLoad(lovelace(needed), coins)).toEqual([]);
    expect(anchors(checkMinimumLoad(lovelace(needed - 1n), coins))).toEqual(["R-OFF-05"]);
  });
  it("terminal policy", () => {
    const policy = { maxCreditWindow: 7_200_000n, minLovelace: 5_000_000n };
    const utxo = { value: lovelace(10_000_000n) };
    const holding = (n: number, totalValueSize = 10) => ({ utxos: Array.from({ length: n }, () => utxo), totalValueSize });
    expect(checkTerminalInstrument(instrument, holding(1), policy)).toEqual([]);
    // Several UTxOs are accepted while they fit in one OP-PAY.
    expect(checkTerminalInstrument(instrument, holding(2), policy)).toEqual([]);
    expect(checkTerminalInstrument(instrument, holding(MAX_UTXOS_PER_TX), policy)).toEqual([]);
    expect(anchors(checkTerminalInstrument(instrument, holding(MAX_UTXOS_PER_TX + 1), policy))).toEqual(["R-OFF-12"]);
    expect(anchors(checkTerminalInstrument(instrument, holding(0), policy))).toContain("R-OFF-12");
    expect(anchors(checkTerminalInstrument(instrument, { utxos: [{ value: lovelace(1n) }], totalValueSize: 10 }, policy))).toEqual(["R-OFF-12"]);
    // The total value, which the escrow output holds, is what must stay below maxValueSize.
    expect(anchors(checkTerminalInstrument(instrument, holding(2, 4900), policy))).toEqual(["R-OFF-12"]);
    expect(anchors(checkTerminalInstrument({ ...instrument, creditWindow: 7_200_001n }, holding(1), policy))).toEqual(["R-OFF-12"]);
  });
});

describe("R-OFF-04: script merchants and treasuries", () => {
  it("a key credential needs no language", () => {
    expect(checkScriptPayee("merchant", merchant)).toEqual([]);
    expect(checkScriptPayee("treasury", treasury)).toEqual([]);
  });
  it("a script credential must be Plutus V2 or V3, and its language stated", () => {
    expect(checkScriptPayee("merchant", scriptMerchant, "PlutusV2")).toEqual([]);
    expect(checkScriptPayee("treasury", scriptMerchant, "PlutusV3")).toEqual([]);
    for (const language of [undefined, "PlutusV1", "Native"] as const) {
      expect(anchors(checkScriptPayee("merchant", scriptMerchant, language))).toEqual(["R-OFF-04"]);
      expect(anchors(checkScriptPayee("treasury", scriptMerchant, language))).toEqual(["R-OFF-04"]);
    }
  });
});

describe("owner monitor (R-INP-03, R-OFF-01, R-OFF-09, R-OFF-16, R-OFF-18)", () => {
  const e = escrow();
  const payTx = (inputs: ObservedTx["scriptInputs"], at = escrowAddress(SCRIPT, e)): ObservedTx => ({
    txHash: "77".repeat(32),
    scriptInputs: inputs,
    outputs: [{ index: 0, address: at, value: lovelace(20_000_000n) }],
  });
  const pay = { type: "Pay", params: instrument, link: x1, escrow: e } as const;
  const ref = (b: string, i = 0) => ({ txHash: b.repeat(32), outputIndex: i });

  it("reads E from the marker input's redeemer only", () => {
    const decoy = { ...pay, escrow: { ...e, merchantAddr: scriptMerchant } };
    const read = readPay(payTx([{ ref: ref("bb"), action: decoy }, { ref: ref("aa"), action: pay }]), SCRIPT);
    expect(read?.escrow).toEqual(e);
    expect(read?.escrowRef).toEqual({ txHash: "77".repeat(32), outputIndex: 0 });
    expect(readPay(payTx([{ ref: ref("aa"), action: decoy }, { ref: ref("bb"), action: pay }]), SCRIPT)).toBeUndefined();
  });
  it("is not a Pay without the escrow output, or with another operation", () => {
    expect(readPay(payTx([{ ref: ref("aa"), action: pay }], merchant), SCRIPT)).toBeUndefined();
    expect(readPay(payTx([{ ref: ref("aa"), action: { type: "RefundOwner", params: instrument, link: x2 } }]), SCRIPT)).toBeUndefined();
    expect(readPay(payTx([]), SCRIPT)).toBeUndefined();
  });
  it("R-OFF-01: genuine only when it spent one of the owner's addresses", () => {
    const read = readPay(payTx([{ ref: ref("aa"), action: pay }]), SCRIPT)!;
    expect(isOwnersEscrow(read, [instrument], SCRIPT)).toBe(true);
    expect(isOwnersEscrow(read, [withLock(instrument, x2)], SCRIPT)).toBe(false);
  });

  it("R-OFF-16: a Pay is recognized only against an approval for its address, merchant and amount", () => {
    const read = readPay(payTx([{ ref: ref("aa"), action: pay }]), SCRIPT)!;
    const ok = { lock: instrument.lock, merchant: read.escrow.merchantAddr, maxAmount: read.escrow.amount };
    expect(matchesApproval(read, ok)).toBe(true);
    // A higher ceiling still recognizes it; a lower one, another merchant or another address does not.
    expect(matchesApproval(read, { ...ok, maxAmount: add(read.escrow.amount, lovelace(1n)) })).toBe(true);
    expect(matchesApproval(read, { ...ok, maxAmount: lovelace(lovelaceOfAmount(read.escrow.amount) - 1n) })).toBe(false);
    expect(matchesApproval(read, { ...ok, merchant: treasury })).toBe(false);
    expect(matchesApproval(read, { ...ok, lock: x2 })).toBe(false);
    // One approval recognizes one Pay (§8.2: a second Pay from the same address is refunded).
    const second = { ...read, txHash: "bb".repeat(32) };
    expect([...recognizedPays([read, second], [ok])]).toEqual([read.txHash]);
    expect([...recognizedPays([read, second], [ok, ok])].sort()).toEqual([read.txHash, second.txHash].sort());
    expect(recognizedPays([read], []).size).toBe(0);
  });

  const tracked = (over: Partial<TrackedPay> = {}): TrackedPay => ({
    ...readPay(payTx([{ ref: ref("aa"), action: pay }]), SCRIPT)!,
    recognized: false,
    outcome: "open",
    ...over,
  });
  const view = (over: Partial<InstrumentView> = {}): InstrumentView => ({ params: instrument, utxos: [], burned: false, ...over });
  const review = (pays: TrackedPay[], instruments: InstrumentView[] = [], now = PAY_UPPER) =>
    reviewOwner({ scriptHash: SCRIPT, now, instruments, pays, knownPolicies: new Set([TOKEN_POLICY]) });

  it("R-OFF-16: refunds an unrecognized open Pay, not a recognized or finished one", () => {
    expect(review([tracked()]).actions.map((a) => a.kind)).toEqual(["refund-escrow"]);
    expect(review([tracked({ recognized: true })]).actions).toEqual([]);
    expect(review([tracked({ outcome: "released" })]).actions).toEqual([]);
    expect(review([tracked()], [], e.creditUntil + 1n).actions).toEqual([]);
  });
  it("R-OFF-16: ignores dust of unknown tokens", () => {
    const dust = tracked({ escrowValue: [[fill("99"), [["00", 1n]]]] });
    expect(review([dust]).actions).toEqual([]);
    expect(review([tracked({ escrowValue: [[TOKEN_POLICY, [["746f6b", 1n]]]] })]).actions).toHaveLength(1);
  });
  it("R-OFF-16: recovers left-out UTxOs with depth 2 only after the escrow ended", () => {
    const leftOut = view({ burned: true, utxos: [{ ref: ref("cc"), value: lovelace(5n), valueSize: 10 }] });
    const open = review([tracked({ recognized: true })], [leftOut]);
    expect(open.actions).toEqual([]);
    expect(anchors(open.warnings)).toEqual(["R-OFF-16", "R-OFF-09"]);
    const ended = review([tracked({ recognized: true, outcome: "refunded" })], [leftOut]);
    expect(ended.actions.map((a) => a.kind)).toEqual(["recover-left-out"]);
  });
  it("R-OFF-16: an escrow whose end is not visible blocks recovery, and so does any other open Pay from the address", () => {
    const leftOut = view({ burned: true, utxos: [{ ref: ref("cc"), value: lovelace(5n), valueSize: 10 }] });
    const unknown = review([tracked({ recognized: true, outcome: "unknown" })], [leftOut]);
    expect(unknown.actions).toEqual([]);
    expect(anchors(unknown.warnings)).toContain("R-OFF-16");
    // Two Pays from the same address (§8.2): the first ended, the second is still open.
    const second = review([tracked({ recognized: true, outcome: "released" }), tracked({ txHash: "ee".repeat(32), recognized: true })], [leftOut]);
    expect(second.actions).toEqual([]);
  });
  it("R-OFF-18: a burned destination is refunded while possible, whatever the owner approved", () => {
    const burned = tracked({ recognized: true, destinationBurned: true });
    const early = review([burned]);
    expect(early.actions.map((a) => (a.kind === "refund-escrow" ? a.reason : a.kind))).toEqual(["destination-burned"]);
    expect(anchors(early.warnings)).toEqual(["R-OFF-18"]);
    // Once payable, no refund is possible: the owner is only warned.
    const late = review([burned], [], e.creditUntil + 1n);
    expect(late.actions).toEqual([]);
    expect(anchors(late.warnings)).toEqual(["R-OFF-18"]);
    // A finished escrow, or a destination that is not burned, raises nothing.
    expect(review([tracked({ recognized: true, destinationBurned: true, outcome: "released" })])).toEqual({ actions: [], warnings: [] });
    expect(review([tracked({ recognized: true, destinationBurned: false })])).toEqual({ actions: [], warnings: [] });
  });
  it("R-OFF-16 warnings: near maxValueSize only; several UTxOs and tokens, priced or not, are not a warning", () => {
    const u = (valueSize: number, policy = TOKEN_POLICY) => ({ ref: ref("dd"), value: [[policy, [["00", 1n]]]] as const, valueSize });
    expect(review([], [view({ utxos: [u(10)] })]).warnings).toEqual([]);
    expect(review([], [view({ utxos: [u(10), u(10)] })]).warnings).toEqual([]);
    expect(anchors(review([], [view({ utxos: [u(4500)] })]).warnings)).toEqual(["R-OFF-16"]);
    expect(review([], [view({ utxos: [u(10, fill("99"))] })]).warnings).toEqual([]);
  });
});
