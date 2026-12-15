// GameChanger Wallet integration: intents, arguments and results.
//
// The vectors are the arguments of Preprod transactions confirmed through
// GameChanger Wallet; the plans must reproduce them byte for byte (Plutus
// Data, CBOR, stake credentials, settlement markers, accounting).
import { preprod } from "@evolution-sdk/evolution";
import {
  actionToData,
  canonical,
  type Deployment,
  escrowRefundLink,
  type EscrowParams,
  fromBech32,
  HashChain,
  type InstrumentParams,
  lovelace,
  type ObservedPay,
  paramsHash,
  ProtocolError,
  slotToPosix,
  toBech32,
  escrowAddress,
  instrumentAddress,
  MAX_UTXOS_PER_TX,
  marker,
  markerToData,
  withLock,
} from "gcql";
import { describe, expect, it } from "vitest";

import { dataToJson } from "./data";
import * as intents from "./intents";
import { type Gcscript, PREPARED_BY, USER_INTENTS } from "./intents";
import { checkDestination, deploymentArgs, isDestination, type PlanContext, planEscrowRefund, planFund, planOwnerRefund, planPay, planRefundOwner, planRefundRescue, planRelease, type Source, sourceGroups } from "./plan";
import { checkResult, type GcRun, pendingRun } from "./returns";
import V from "./vectors.json";

// ── Fixtures ─────────────────────────────────────────────────────────────────

type RawParams = { ver: string; netId: string; lock: string; cancelWindow: string; creditWindow: string };
type RawEscrow = { merchant: string; amount: string; treasury: string; releaseFee: string; sweepFee: string; cancelUntil: string; creditUntil: string; succParams: RawParams };

const instrumentOf = (p: RawParams): InstrumentParams => ({ ver: BigInt(p.ver), netId: BigInt(p.netId), lock: p.lock, cancelWindow: BigInt(p.cancelWindow), creditWindow: BigInt(p.creditWindow) });
const escrowOf = (e: RawEscrow): EscrowParams => ({
  merchantAddr: fromBech32(e.merchant),
  amount: lovelace(BigInt(e.amount)),
  treasuryAddr: fromBech32(e.treasury),
  releaseFee: BigInt(e.releaseFee),
  sweepFee: BigInt(e.sweepFee),
  cancelUntil: BigInt(e.cancelUntil),
  creditUntil: BigInt(e.creditUntil),
  succParams: instrumentOf(e.succParams),
});
const sourceOf = (ref: { txHash: string; index: number }, balance: string): Source => ({ refs: [{ txHash: ref.txHash, outputIndex: ref.index }], value: lovelace(BigInt(balance)) });
/** The wallet's asset list of `amount` lovelace. */
const adaAssets = (amount: string) => [{ policyId: "ada", assetName: "ada", quantity: amount }];
const TOKEN_POLICY = "aa".repeat(28);
/** `ada` lovelace and one token. */
const withToken = (ada: bigint, quantity = 1n) => canonical([...lovelace(ada), [TOKEN_POLICY, [["746f6b", quantity]]]]);
/** The link a redeemer reveals (field 1 of Pay / RefundOwner / RefundRescue). */
const linkOf = (redeemer: unknown): string => (redeemer as { fields: { bytes: string }[] }).fields[1]!.bytes;

const fallback = { treasury: fromBech32(V.treasury), releaseFee: 2_000_000n, sweepFee: 2_000_000n };
const deployment = {
  network: "preprod",
  networkId: 0,
  gcql: { scriptHash: V.gcqlHash, config: { fallback }, referenceScript: { txHash: "b5a04d008aed710376836183910d1cf8b24788e4f5eddfc9428fcd830247e5bf", outputIndex: 0 } },
} as unknown as Deployment;
const timing = preprod.slotConfig;
const WALLET = "addr_test1qre7jzgz32k942kyf74ru8pa5aag0pesd27hg3p08wa9gd4dqwj2u3djrag0mene2cm9elu5mdqmcz9zc2rzgq7c5g6qnkwzkt";
const ctxAt = (slot: bigint, wallet = WALLET): PlanContext => ({ gc: { deployment, scriptSize: 7104 }, timing, now: slotToPosix(slot, timing), wallet, runId: "run-1" });

/** Every node of a script, depth first. */
function* nodes(value: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(value)) for (const v of value) yield* nodes(v);
  else if (typeof value === "object" && value !== null) {
    yield value as Record<string, unknown>;
    for (const v of Object.values(value)) yield* nodes(v);
  }
}

// ── Plutus Data JSON ─────────────────────────────────────────────────────────

describe("Plutus Data in the wallet's JSON form", () => {
  it("encodes constructors, integers, bytes, lists and maps", () => {
    expect(dataToJson(actionToData({ type: "Release", escrow: escrowOf(V.release.sourceState.params as RawEscrow) }))).toEqual(V.release.redeemerData);
  });
  it("refuses integers JSON cannot carry exactly", () => {
    expect(() => dataToJson(2n ** 60n)).toThrow(RangeError);
  });
});

// ── Plans against confirmed transactions ─────────────────────────────────────

describe("plans reproduce confirmed transactions", () => {
  it("fund: parameters, their CBOR and the stake credential", () => {
    const params = instrumentOf(V.fund.state.params);
    const args = planFund(ctxAt(141_000_000n), params, BigInt(V.fund.state.balance), true);
    expect(args.state.paramsData).toEqual(V.fund.state.paramsData);
    expect(args.state.paramsCbor).toBe(V.fund.state.paramsCbor);
    expect(args.state.stakeHash).toBe(V.fund.state.stakeHash);
    expect(args.state.balance).toBe(V.fund.state.balance);
    expect(args.devWindows).toBe(true);
  });

  it("fund: owner windows are enforced unless the quick test windows are asked for", () => {
    const params = instrumentOf(V.fund.state.params);
    expect(() => planFund(ctxAt(141_000_000n), params, 20_000_000n, false)).toThrow(ProtocolError);
    expect(() => planFund(ctxAt(141_000_000n), { ...params, cancelWindow: 1_800_000n, creditWindow: 3_600_000n }, 20_000_000n, false)).not.toThrow();
  });

  it("pay: escrow parameters from the upper bound, fallback fees, redeemer and escrow address", () => {
    const s = V.pay;
    const params = instrumentOf(s.sourceState.params);
    const untilSlot = BigInt(s.untilSlot);
    const plan = planPay(ctxAt(untilSlot - 120n), { params, link: linkOf(s.redeemerData), source: sourceOf(s.source, s.sourceState.balance), merchant: (s.state.params as RawEscrow).merchant, amount: lovelace(BigInt((s.state.params as RawEscrow).amount)), ttlSlots: 120n });
    expect(plan.args.untilSlot).toBe(s.untilSlot);
    expect(plan.upper).toBe(slotToPosix(untilSlot, timing));
    expect(plan.escrow).toEqual(escrowOf(s.state.params as RawEscrow));
    expect(plan.args.redeemerData).toEqual(s.redeemerData);
    expect(plan.args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: s.state.balance, assets: adaAssets(s.state.balance) });
    expect(plan.args.sources).toEqual([s.source]);
    expect(toBech32(escrowAddress(V.gcqlHash, plan.escrow), 0)).toBe(s.state.address);
    // The lower bound tolerates a wallet tip behind the local clock.
    expect(BigInt(plan.args.fromSlot)).toBeLessThan(untilSlot - 120n);
  });

  it("pay: refuses a wrong-depth link, an overdraft, a dust remainder and a merchant equal to the treasury (R-PAY-06)", () => {
    const s = V.pay;
    const params = instrumentOf(s.sourceState.params);
    const base = { params, link: linkOf(s.redeemerData), source: sourceOf(s.source, "20000000"), merchant: (s.state.params as RawEscrow).merchant, amount: lovelace(5_000_000n) };
    const ctx = ctxAt(141_494_866n);
    expect(() => planPay(ctx, { ...base, link: "00".repeat(32) })).toThrow(ProtocolError);
    expect(() => planPay(ctx, { ...base, amount: lovelace(21_000_000n) })).toThrow(ProtocolError);
    expect(() => planPay(ctx, { ...base, amount: lovelace(19_000_000n) })).toThrow(/2 ADA/);
    expect(() => planPay(ctx, { ...base, amount: lovelace(20_000_000n) })).not.toThrow();
    expect(() => planPay(ctx, { ...base, merchant: V.treasury })).toThrow(expect.objectContaining({ anchor: "R-PAY-06" }));
  });

  it("pay: every UTxO of the card is an input, the marker is the lowest one, and tokens move into the escrow", () => {
    const s = V.pay;
    const params = instrumentOf(s.sourceState.params);
    const refs = [
      { txHash: "cc".repeat(32), outputIndex: 1 },
      { txHash: "bb".repeat(32), outputIndex: 7 },
      { txHash: "bb".repeat(32), outputIndex: 2 },
    ];
    const source: Source = { refs, value: withToken(20_000_000n, 3n) };
    const ctx = ctxAt(141_494_866n);
    const plan = planPay(ctx, { params, link: linkOf(s.redeemerData), source, merchant: (s.state.params as RawEscrow).merchant, amount: lovelace(5_000_000n) });
    // Sorted by out-ref (R-INP ordering), each one spent with its own redeemer entry in the intent.
    expect(plan.args.sources).toEqual([
      { txHash: "bb".repeat(32), index: 2 },
      { txHash: "bb".repeat(32), index: 7 },
      { txHash: "cc".repeat(32), index: 1 },
    ]);
    expect(plan.args.markerData).toEqual(dataToJson(markerToData(marker(refs))));
    // The escrow holds the whole balance (R-OUT-03): the tokens go with it, the amount stays ADA.
    expect(plan.args.successor.assets).toEqual([...adaAssets("20000000"), { policyId: TOKEN_POLICY, assetNameHex: "746f6b", quantity: "3" }]);
    expect(plan.escrow.amount).toEqual(lovelace(5_000_000n));
    // Send all: the amount is the whole value, tokens included.
    const all = planPay(ctx, { params, link: linkOf(s.redeemerData), source, merchant: (s.state.params as RawEscrow).merchant, amount: "all" });
    expect(all.escrow.amount).toEqual(withToken(20_000_000n, 3n));
    // All the ADA but not the tokens would leave tokens with no ADA on the card.
    expect(() => planPay(ctx, { params, link: linkOf(s.redeemerData), source, merchant: (s.state.params as RawEscrow).merchant, amount: lovelace(20_000_000n) })).toThrow(/2 ADA/);
  });

  it("pay: a transaction spends at most MAX_UTXOS_PER_TX UTxOs; more are split into groups (R-OFF-07)", () => {
    const s = V.pay;
    const params = instrumentOf(s.sourceState.params);
    const utxos = Array.from({ length: MAX_UTXOS_PER_TX * 2 + 1 }, (_, i) => ({ ref: { txHash: (i % 2 ? "dd" : "ee").repeat(32), outputIndex: i }, value: lovelace(3_000_000n) }));
    const groups = sourceGroups(utxos);
    expect(groups.map((g) => g.refs.length)).toEqual([MAX_UTXOS_PER_TX, MAX_UTXOS_PER_TX, 1]);
    // Every UTxO in exactly one group, each group in out-ref order and below the next one.
    expect(new Set(groups.flatMap((g) => g.refs.map((r) => `${r.txHash}#${r.outputIndex}`))).size).toBe(utxos.length);
    expect(groups.map((g) => g.value)).toEqual([lovelace(60_000_000n), lovelace(60_000_000n), lovelace(3_000_000n)]);
    expect(() => sourceGroups([])).toThrow(ProtocolError);
    const ctx = ctxAt(141_494_866n);
    const pay = (source: Source) => planPay(ctx, { params, link: linkOf(s.redeemerData), source, merchant: (s.state.params as RawEscrow).merchant, amount: "all" });
    expect(() => pay(groups[0]!)).not.toThrow();
    expect(() => pay({ refs: utxos.slice(0, MAX_UTXOS_PER_TX + 1).map((u) => u.ref), value: lovelace(63_000_000n) })).toThrow(expect.objectContaining({ anchor: "R-OFF-07" }));
  });

  it("pay: sends to a key address or a card that can receive; refuses other script addresses and unspendable cards", () => {
    const s = V.pay;
    const params = instrumentOf(s.sourceState.params);
    const card = toBech32(instrumentAddress(V.gcqlHash, { ...params, lock: "44".repeat(32) }), 0);
    const ctx = ctxAt(141_494_866n);
    const plan = planPay(ctx, { params, link: linkOf(s.redeemerData), source: sourceOf(s.source, "20000000"), merchant: card, amount: "all" });
    expect(toBech32(plan.escrow.merchantAddr, 0)).toBe(card);
    // A2: the escrow's own successor is a valid destination too.
    const successor = toBech32(instrumentAddress(V.gcqlHash, withLock(params, linkOf(s.redeemerData))), 0);
    expect(() => planPay(ctx, { params, link: linkOf(s.redeemerData), source: sourceOf(s.source, "20000000"), merchant: successor, amount: "all" })).not.toThrow();
    const payment = fromBech32(card).payment;
    // A protocol address with no stake part, or a key stake part, could never be spent (R-PAY-05).
    const noStake = toBech32({ payment }, 0);
    const keyStake = toBech32({ payment, stake: { type: "key", hash: "ab".repeat(28) } }, 0);
    // Another script: its Plutus version cannot be checked here (R-OFF-04).
    const otherScript = toBech32({ payment: { type: "script", hash: "cd".repeat(28) } }, 0);
    expect(() => checkDestination(noStake, V.gcqlHash)).toThrow(expect.objectContaining({ anchor: "R-PAY-05" }));
    expect(() => checkDestination(keyStake, V.gcqlHash)).toThrow(expect.objectContaining({ anchor: "R-PAY-05" }));
    expect(() => checkDestination(otherScript, V.gcqlHash)).toThrow(expect.objectContaining({ anchor: "R-OFF-04" }));
    expect(() => planPay(ctx, { params, link: linkOf(s.redeemerData), source: sourceOf(s.source, "20000000"), merchant: noStake, amount: "all" })).toThrow(ProtocolError);
    expect([WALLET, card, successor, noStake, keyStake, otherScript, "addr1qx", "garbage"].map((a) => isDestination(a, V.gcqlHash))).toEqual([true, true, true, false, false, false, false, false]);
  });

  it("release: 20 ADA escrow of a 5 ADA payment → merchant 3, treasury 2, successor 15, marker of the spent input", () => {
    const s = V.release;
    const escrow = escrowOf(s.sourceState.params as RawEscrow);
    const args = planRelease(ctxAt(BigInt(s.fromSlot) + 10n), escrow, sourceOf(s.source, s.sourceState.balance));
    expect(args.redeemerData).toEqual(s.redeemerData);
    expect(args.markerData).toEqual(s.markerData);
    expect(args.fromSlot).toBe(s.fromSlot);
    expect(args.merchant).toEqual({ address: (s.sourceState.params as RawEscrow).merchant, lovelace: "3000000", assets: adaAssets("3000000") });
    expect(args.merchant.lovelace).toBe(s.merchantLovelace);
    expect(args.treasury).toEqual({ address: V.treasury, lovelace: "2000000", assets: adaAssets("2000000") });
    expect(args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: "15000000", assets: adaAssets("15000000") });
    expect(args.emptySuccessor).toBe(false);
    expect(BigInt(args.untilSlot) - BigInt(args.fromSlot)).toBeGreaterThanOrEqual(600n);
  });

  it("release: an escrow holding exactly its amount leaves no successor", () => {
    const s = V.release;
    const escrow = escrowOf(s.sourceState.params as RawEscrow);
    const args = planRelease(ctxAt(BigInt(s.fromSlot)), escrow, sourceOf(s.source, "5000000"));
    expect(args.emptySuccessor).toBe(true);
    expect(args.successor.balance).toBe("0");
  });

  it("release: a card merchant is paid with the marker like any other (R-OUT-02); the escrow's tokens follow the amount or the remainder", () => {
    const s = V.release;
    const recorded = escrowOf(s.sourceState.params as RawEscrow);
    const card = instrumentAddress(V.gcqlHash, { ...recorded.succParams, lock: "55".repeat(32) });
    const escrow = { ...recorded, merchantAddr: card, amount: withToken(5_000_000n, 2n) };
    const args = planRelease(ctxAt(BigInt(s.fromSlot)), escrow, { refs: [{ txHash: s.source.txHash, outputIndex: s.source.index }], value: withToken(20_000_000n, 5n) });
    expect(args.merchant).toEqual({ address: toBech32(card, 0), lovelace: "3000000", assets: [...adaAssets("3000000"), { policyId: TOKEN_POLICY, assetNameHex: "746f6b", quantity: "2" }] });
    expect(args.markerData).toEqual(s.markerData);
    expect(args.successor.assets).toEqual([...adaAssets("15000000"), { policyId: TOKEN_POLICY, assetNameHex: "746f6b", quantity: "3" }]);
    // An escrow is spent alone (R-INP-02).
    expect(() => planRelease(ctxAt(BigInt(s.fromSlot)), escrow, { refs: [{ txHash: s.source.txHash, outputIndex: s.source.index }, { txHash: s.source.txHash, outputIndex: 9 }], value: withToken(20_000_000n, 5n) })).toThrow(expect.objectContaining({ anchor: "R-INP-02" }));
  });

  it("release: settles with the escrow's recorded fees", () => {
    const s = V.release;
    const escrow = { ...escrowOf(s.sourceState.params as RawEscrow), releaseFee: 1_000_000n };
    const args = planRelease(ctxAt(BigInt(s.fromSlot)), escrow, sourceOf(s.source, s.sourceState.balance));
    expect(args.merchant.lovelace).toBe("4000000");
    expect(args.treasury.lovelace).toBe("1000000");
  });

  it("refundOwner: depth-2 link, whole balance to the successor", () => {
    const s = V.refundOwner;
    const params = instrumentOf(s.sourceState.params);
    const args = planRefundOwner(ctxAt(141_000_000n), params, linkOf(s.redeemerData), sourceOf(s.source, s.sourceState.balance));
    expect(args.redeemerData).toEqual(s.redeemerData);
    expect(args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: s.state.balance, assets: adaAssets(s.state.balance) });
    expect(() => planRefundRescue(ctxAt(141_000_000n), params, linkOf(s.redeemerData), sourceOf(s.source, s.sourceState.balance))).toThrow(ProtocolError);
  });

  it("refundOwner: Quantum Leap and Rescue move every UTxO and every token, marked by the lowest input", () => {
    const s = V.refundOwner;
    const params = instrumentOf(s.sourceState.params);
    const refs = [
      { txHash: "f0".repeat(32), outputIndex: 0 },
      { txHash: "0f".repeat(32), outputIndex: 3 },
    ];
    const args = planRefundOwner(ctxAt(141_000_000n), params, linkOf(s.redeemerData), { refs, value: withToken(9_000_000n, 4n) });
    expect(args.sources).toEqual([
      { txHash: "0f".repeat(32), index: 3 },
      { txHash: "f0".repeat(32), index: 0 },
    ]);
    expect(args.markerData).toEqual(dataToJson(markerToData(refs[1]!)));
    expect(args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: "9000000", assets: [...adaAssets("9000000"), { policyId: TOKEN_POLICY, assetNameHex: "746f6b", quantity: "4" }] });
    expect(() => planRefundOwner(ctxAt(141_000_000n), params, linkOf(s.redeemerData), { refs: [], value: [] })).toThrow(expect.objectContaining({ anchor: "R-OFF-07" }));
  });

  it("refundRescue: depth-1 link; the submitter pays the fallback sweep fee with the marker", () => {
    const s = V.refundRescue;
    const params = instrumentOf(s.sourceState.params);
    const args = planRefundRescue(ctxAt(141_000_000n), params, linkOf(s.redeemerData), sourceOf(s.source, s.sourceState.balance));
    expect(args.redeemerData).toEqual(s.redeemerData);
    expect(args.markerData).toEqual(s.markerData);
    expect(args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: s.sourceState.balance, assets: adaAssets(s.sourceState.balance) });
    expect(args.fee).toEqual({ address: V.treasury, lovelace: "2000000", assets: adaAssets("2000000") });
  });
});

// ── Escrow refunds ───────────────────────────────────────────────────────────

describe("escrow refunds", () => {
  const chain = new HashChain("11".repeat(32), 8);
  const base: InstrumentParams = { ver: 1n, netId: 0n, lock: chain.lock0, cancelWindow: 60_000n, creditWindow: 180_000n };
  const card = { ...base, lock: chain.links[3]! };
  const merchant = (V.release.sourceState.params as RawEscrow).merchant;
  const upper = slotToPosix(141_500_000n, timing);
  const escrow: EscrowParams = {
    merchantAddr: fromBech32(merchant),
    amount: lovelace(5_000_000n),
    treasuryAddr: fallback.treasury,
    releaseFee: 2_000_000n,
    sweepFee: 2_000_000n,
    cancelUntil: upper + 60_000n,
    creditUntil: upper + 180_000n,
    succParams: { ...card, lock: chain.links[4]! },
  };
  const source: Source = { refs: [{ txHash: "ab".repeat(32), outputIndex: 5 }], value: lovelace(20_000_000n) };
  const observed: ObservedPay = { txHash: "ab".repeat(32), params: card, link: chain.links[4]!, escrow, escrowRef: source.refs[0]!, escrowValue: source.value } as ObservedPay;
  const cancelSlot = 141_500_060n;
  const creditSlot = 141_500_180n;

  it("owner, early: free, ends at cancelUntil, link one step past the successor lock", () => {
    const plan = planOwnerRefund(ctxAt(cancelSlot - 50n), { pay: observed, owned: [card], link: escrowRefundLink(chain, escrow), source });
    expect(plan.intent).toBe("escrowRefundOwnerEarly");
    expect(BigInt(plan.args.untilSlot)).toBe(cancelSlot);
    expect(BigInt(plan.args.fromSlot)).toBe(cancelSlot - 50n - 600n);
    expect(plan.args.redeemerData).toEqual(dataToJson(actionToData({ type: "EscrowRefundOwner", escrow, link: chain.links[5]! })));
    expect(plan.args.successor.stakeHash).toBe(paramsHash({ kind: "instrument", params: { ...card, lock: chain.links[5]! } }));
    expect(plan.args.successor.balance).toBe("20000000");
    expect("fee" in plan.args).toBe(false);
  });

  it("owner, late: starts one slot after cancelUntil, pays the recorded sweep fee", () => {
    const plan = planOwnerRefund(ctxAt(cancelSlot + 10n), { pay: observed, owned: [card], link: escrowRefundLink(chain, escrow), source });
    expect(plan.intent).toBe("escrowRefundOwnerLate");
    expect(BigInt(plan.args.fromSlot)).toBe(cancelSlot + 1n);
    expect(BigInt(plan.args.untilSlot)).toBe(creditSlot);
    expect("fee" in plan.args && plan.args.fee).toEqual({ address: V.treasury, lovelace: "2000000", assets: [{ policyId: "ada", assetName: "ada", quantity: "2000000" }] });
  });

  it("owner: refused for a Pay that did not spend one of the owner's cards (R-OFF-01), or another UTxO", () => {
    const foreign = { ...card, lock: "22".repeat(32) };
    expect(() => planOwnerRefund(ctxAt(cancelSlot - 50n), { pay: observed, owned: [foreign], link: escrowRefundLink(chain, escrow), source })).toThrow(/R-OFF-01|owner/);
    expect(() => planOwnerRefund(ctxAt(cancelSlot - 50n), { pay: observed, owned: [card], link: escrowRefundLink(chain, escrow), source: { ...source, refs: [{ ...source.refs[0]!, outputIndex: 0 }] } })).toThrow(ProtocolError);
    // The Pay's own output alone: never another UTxO spent with it (R-INP-02).
    expect(() => planOwnerRefund(ctxAt(cancelSlot - 50n), { pay: observed, owned: [card], link: escrowRefundLink(chain, escrow), source: { ...source, refs: [source.refs[0]!, { txHash: "ab".repeat(32), outputIndex: 6 }] } })).toThrow(ProtocolError);
    expect(() => planEscrowRefund(ctxAt(cancelSlot - 100n), "third", escrow, { ...source, refs: [source.refs[0]!, { txHash: "ab".repeat(32), outputIndex: 6 }] })).toThrow(expect.objectContaining({ anchor: "R-INP-02" }));
  });

  it("merchant: signs with its payment key; late pays the sweep fee; nothing after creditUntil", () => {
    const early = planEscrowRefund(ctxAt(cancelSlot - 100n), "merchant", escrow, source);
    expect(early.intent).toBe("escrowRefundMerchantEarly");
    expect("merchantKeyHash" in early.args && early.args.merchantKeyHash).toBe(fromBech32(merchant).payment.hash);
    expect(early.args.successor.stakeHash).toBe(paramsHash({ kind: "instrument", params: escrow.succParams }));
    const late = planEscrowRefund(ctxAt(cancelSlot + 5n), "merchant", escrow, source);
    expect(late.intent).toBe("escrowRefundMerchantLate");
    expect(() => planEscrowRefund(ctxAt(creditSlot), "merchant", escrow, source)).toThrow(ProtocolError);
  });

  it("third party: only before cancelUntil, always paying the sweep fee", () => {
    const third = planEscrowRefund(ctxAt(cancelSlot - 100n), "third", escrow, source);
    expect(third.intent).toBe("escrowRefundThird");
    expect("fee" in third.args && third.args.fee.lovelace).toBe("2000000");
    expect(() => planEscrowRefund(ctxAt(cancelSlot + 5n), "third", escrow, source)).toThrow(ProtocolError);
  });

  it("a wallet tip behind the local clock still fits the early range", () => {
    const plan = planEscrowRefund(ctxAt(cancelSlot - 300n), "merchant", escrow, source);
    expect(BigInt(plan.args.fromSlot)).toBeLessThan(cancelSlot - 300n - 500n);
  });
});

// ── Intents ──────────────────────────────────────────────────────────────────

describe("intents", () => {
  const d = deploymentArgs({ deployment, scriptSize: 7104 });
  // Each spend is sampled with three protocol inputs (every UTxO of the address is spent, R-OFF-07).
  const sources = [
    { txHash: "01".repeat(32), index: 0 },
    { txHash: "01".repeat(32), index: 4 },
    { txHash: "02".repeat(32), index: 1 },
  ];
  const common = { preparedBy: PREPARED_BY, runId: "r", wallet: WALLET, deployment: d, sources };
  const BATCHES = ["releaseAll", "payAll", "refundOwnerAll"];
  // A batch composes one child script per transaction: sample it with two.
  const sample: Record<string, Gcscript> = Object.fromEntries(
    Object.entries(USER_INTENTS).map(([name, make]) => [name, (make as (a: object) => Gcscript)(BATCHES.includes(name) ? { ...common, items: { p0: common, p1: { ...common, sources: sources.slice(0, 1) } } } : common)]),
  );
  /** The transaction-building scripts of an intent: itself, or each child of a batch. */
  const builders = (script: Gcscript): Record<string, Record<string, unknown>>[] => {
    const run = script.run as Record<string, Record<string, unknown>>;
    return BATCHES.includes(script.exportAs as string) ? Object.keys(run).filter((k) => /^p\d+$/.test(k)).map((k) => run[k]!.run as Record<string, Record<string, unknown>>) : [run];
  };

  it("each intent exports exactly its own name and is strict JSON", () => {
    for (const [name, script] of Object.entries(sample)) {
      expect(script.exportAs).toBe(name);
      expect(script.type).toBe("script");
      expect(JSON.parse(JSON.stringify(script))).toEqual(script);
    }
    expect(Object.keys(intents)).not.toContain("giftCard");
  });

  it("a script referenced by input carries its size and is not repeated as a reference input", () => {
    for (const script of Object.values(sample)) {
      for (const node of builders(script).flatMap((run) => [...nodes(run)])) {
        const tx = node.type === "buildTx" ? (node.tx as Record<string, unknown>) : undefined;
        if (!tx) continue;
        const scripts = ((tx.witnesses as { plutus?: { scripts?: Record<string, unknown>[] } } | undefined)?.plutus?.scripts ?? []).filter((s) => s.input);
        for (const s of scripts) expect(s.scriptSize).toBe("{get('args.deployment.reference.scriptSize')}");
        const refs = (tx.referenceInputs as unknown[] | undefined) ?? [];
        for (const s of scripts) expect(refs.map((r) => JSON.stringify(r))).not.toContain(JSON.stringify(s.input));
      }
    }
  });

  it("every spent protocol UTxO is an input with exactly one redeemer entry, all with the action's redeemer", () => {
    let spends = 0;
    for (const script of Object.values(sample)) {
      for (const node of builders(script).flatMap((run) => [...nodes(run)])) {
        if (node.type !== "buildTx") continue;
        const tx = node.tx as { inputs?: Record<string, { idPattern: string; txHash: string; index: string }>; witnesses?: { plutus?: { consumers?: { redeemer: { itemIdPattern: string; dataHex: string } }[] } } };
        const consumers = tx.witnesses?.plutus?.consumers ?? [];
        const inputs = Object.values(tx.inputs ?? {});
        if (inputs.length === 0) {
          expect(consumers).toEqual([]);
          continue;
        }
        spends++;
        expect(consumers.map((c) => c.redeemer.itemIdPattern).sort()).toEqual(inputs.map((i) => i.idPattern).sort());
        expect(new Set(inputs.map((i) => i.idPattern)).size).toBe(inputs.length);
        for (const c of consumers) expect(c.redeemer.dataHex).toBe("{get('cache.redeemer.dataHex')}");
        expect(inputs.map((i) => i.txHash)).toEqual(inputs.map((_, i) => `{get('args.sources.${i}.txHash')}`));
      }
    }
    expect(spends).toBeGreaterThan(10);
    // A batch child spends what its own arguments list: p1 has one source.
    const p1 = builders(sample.payAll!)[1]!;
    expect(Object.keys((p1.build!.tx as { inputs: object }).inputs)).toEqual(["source0"]);
  });

  it("outputs carry every asset of their arguments (ADA and tokens), never ADA alone", () => {
    for (const script of Object.values(sample)) {
      for (const node of builders(script).flatMap((run) => [...nodes(run)])) {
        if (node.type !== "buildTx") continue;
        const outputs = (node.tx as { outputs?: Record<string, { assets: unknown }> }).outputs ?? {};
        for (const [id, out] of Object.entries(outputs)) if (id === "protocol" || id === "merchant" || id === "treasury") expect(out.assets).toMatch(/^\{get\('args\.[a-z]+\.assets'\)\}$/);
      }
    }
  });

  it("protocol outputs carry no datum or script; settlements carry the marker", () => {
    for (const script of Object.values(sample)) {
      for (const node of builders(script).flatMap((run) => [...nodes(run)])) {
        if (node.type !== "buildTx") continue;
        const outputs = (node.tx as { outputs?: Record<string, Record<string, unknown>> }).outputs ?? {};
        for (const [id, out] of Object.entries(outputs)) {
          if (id === "protocol") {
            expect(out.datum).toBeUndefined();
            expect(out.script).toBeUndefined();
            expect(out.address).toBe("{get('cache.protocol')}");
          } else if (id === "merchant" || id === "treasury") {
            expect(out.datum).toEqual({ datumHex: "{get('cache.marker.dataHex')}" });
          }
        }
      }
    }
  });

  it("signs without detailed permissions and keeps failures in the report", () => {
    for (const [name, script] of Object.entries(sample)) {
      if (name === "connect") continue;
      const run = script.run as Record<string, Record<string, unknown>>;
      expect(run.sign).toMatchObject({ type: "signTxs", detailedPermissions: false });
      expect(run.submit).toMatchObject({ type: "submitTxs", mode: "noWait", extras: true, noFail: true });
      if (BATCHES.includes(name)) {
        expect(run.receipt!.run).toMatchObject({ runId: "{get('args.runId')}", items: { p0: { txHash: "{get('cache.p0.txHash')}", indexMap: "{get('cache.p0.indexMap.output')}" }, p1: { txHash: "{get('cache.p1.txHash')}", indexMap: "{get('cache.p1.indexMap.output')}" } } });
        expect(run.sign!.txs).toEqual({ p0: "{get('cache.p0.txHex')}", p1: "{get('cache.p1.txHex')}" });
      } else expect(run.receipt!.run).toMatchObject({ runId: "{get('args.runId')}", indexMap: "{get('cache.build.indexMap.output')}" });
    }
  });

  it("Send all and Quantum Leap of a card with many deposits: one child per group, same link, one signature", () => {
    for (const name of ["payAll", "refundOwnerAll"]) {
      const run = sample[name]!.run as Record<string, Record<string, unknown>>;
      for (const k of ["p0", "p1"]) {
        expect(run[k]).toMatchObject({ type: "script", isolateCache: true, args: `{get('args.items.${k}')}`, return: { mode: "last" } });
        const child = run[k]!.run as Record<string, Record<string, unknown>>;
        expect(Object.keys(child).at(-1)).toBe("build");
        expect(child.redeemer).toEqual({ type: "plutusData", data: { fromJSON: { schema: 1, obj: "{get('args.redeemerData')}" } } });
      }
      expect(run.sign!.txs).toEqual({ p0: "{get('cache.p0.txHex')}", p1: "{get('cache.p1.txHex')}" });
    }
    // A Pay must be sent before its link times out.
    expect(Object.keys((sample.payAll!.run as Record<string, { run: object }>).p0!.run)).toContain("notExpired");
  });

  it("Collect all: each payment is built by an isolated child with its own arguments, phase and expiry checks", () => {
    const run = sample.releaseAll!.run as Record<string, Record<string, unknown>>;
    for (const k of ["p0", "p1"]) {
      expect(run[k]).toMatchObject({ type: "script", isolateCache: true, args: `{get('args.items.${k}')}`, return: { mode: "last" } });
      const child = run[k]!.run as Record<string, Record<string, unknown>>;
      expect(Object.keys(child)).toEqual(expect.arrayContaining(["validate", "phase", "notExpired", "redeemer", "marker", "protocol", "build"]));
      expect(Object.keys(child).at(-1)).toBe("build");
      // The same transaction as a single Collect with the child's own arguments.
      const own = k === "p0" ? common : { ...common, sources: sources.slice(0, 1) };
      expect(child.build).toEqual((intents.release(own as never).run as Record<string, unknown>).build);
    }
  });

  it("merchant refunds require the merchant's key; timed intents check phase and expiry", () => {
    for (const name of ["escrowRefundMerchantEarly", "escrowRefundMerchantLate"]) {
      const build = (sample[name]!.run as Record<string, { tx: { requiredSigners?: string[] } }>).build!;
      expect(build.tx.requiredSigners).toEqual(["{get('args.merchantKeyHash')}"]);
    }
    for (const name of ["pay", "release", "escrowRefundOwnerEarly", "escrowRefundOwnerLate", "escrowRefundMerchantEarly", "escrowRefundMerchantLate", "escrowRefundThird"]) {
      expect(Object.keys(sample[name]!.run)).toContain("notExpired");
    }
  });

  it("embeds no deployment-specific value: every argument comes from args", () => {
    const text = JSON.stringify(Object.values(sample).map((s) => s.run));
    expect(text).not.toContain(V.gcqlHash);
    expect(text).not.toContain("2000000");
  });

  it("deployment arguments are Preprod only and need the reference script size", () => {
    expect(d).toEqual({ network: "preprod", gcqlHash: V.gcqlHash, reference: { txHash: "b5a04d008aed710376836183910d1cf8b24788e4f5eddfc9428fcd830247e5bf", index: 0, scriptSize: 7104 }, treasury: V.treasury });
    expect(() => deploymentArgs({ deployment, scriptSize: 0 })).toThrow();
    expect(() => deploymentArgs({ deployment: { ...deployment, network: "mainnet", networkId: 1 } as Deployment, scriptSize: 7104 })).toThrow();
  });
});

// ── Results ──────────────────────────────────────────────────────────────────

describe("wallet results", () => {
  const TX = "cd".repeat(32);
  const run = (patch: Partial<GcRun> = {}): GcRun => ({
    runId: "run-1",
    intent: "pay",
    key: "pay:read-1",
    wallet: WALLET,
    createdAt: 0,
    expiresAt: 1_000,
    status: "launched",
    effect: { kind: "activity", type: "charge", amount: 5_000_000n, payment: { readId: "read-1", escrow: escrowOf(V.pay.state.params as RawEscrow) } },
    ...patch,
  });
  const receipt = (patch: Record<string, unknown> = {}) => ({ runId: "run-1", address: WALLET, txHash: TX, indexMap: { protocol: 5 }, transactions: { transaction: { txHash: TX, status: "confirmed", error: "" } }, ...patch });
  const result = (name: string, r: unknown) => ({ exports: { [name]: r } });

  it("accepts a correlated report and reads the protocol output index", () => {
    const v = checkResult(result("pay", receipt()), [run()]);
    expect(v).toMatchObject({ kind: "submitted", txHash: TX, indexMap: { protocol: 5 }, confirmedByWallet: true });
  });

  it("ignores unknown runs, other intents, duplicates and empty results", () => {
    expect(checkResult(result("pay", receipt({ runId: "other" })), [run()])).toEqual({ kind: "ignored", reason: "unknown-run" });
    expect(checkResult(result("release", receipt()), [run()])).toEqual({ kind: "ignored", reason: "malformed" });
    expect(checkResult(result("pay", receipt()), [run({ status: "done" })])).toEqual({ kind: "ignored", reason: "duplicate" });
    expect(checkResult({ exports: {} }, [run()])).toEqual({ kind: "ignored", reason: "no-result" });
    expect(checkResult({ exports: { pay: receipt(), release: receipt() } }, [run()])).toEqual({ kind: "ignored", reason: "malformed" });
    expect(checkResult("garbage", [run()])).toEqual({ kind: "ignored", reason: "no-result" });
  });

  it("rejects malformed hashes and output indices, and a Pay without its protocol index", () => {
    expect(checkResult(result("pay", receipt({ txHash: "zz" })), [run()]).kind).toBe("ignored");
    expect(checkResult(result("pay", receipt({ indexMap: { protocol: -1 } })), [run()]).kind).toBe("ignored");
    expect(checkResult(result("pay", receipt({ indexMap: {} })), [run()]).kind).toBe("ignored");
  });

  it("fails a run reported by another wallet, a submission error, or no submission of the built transaction", () => {
    expect(checkResult(result("pay", receipt({ address: "addr_test1other" })), [run()])).toMatchObject({ kind: "failed" });
    expect(checkResult(result("pay", receipt({ transactions: { transaction: { txHash: TX, error: "BadInputsUTxO" } } })), [run()])).toMatchObject({ kind: "failed", message: "BadInputsUTxO" });
    expect(checkResult(result("pay", receipt({ transactions: { transaction: { txHash: "ef".repeat(32), status: "confirmed" } } })), [run()])).toMatchObject({ kind: "failed" });
  });

  it("submitted is not confirmed: the wallet's status is only a hint", () => {
    const v = checkResult(result("pay", receipt({ transactions: { transaction: { txHash: TX, status: "submitted", error: "" } } })), [run()]);
    expect(v).toMatchObject({ kind: "submitted", confirmedByWallet: false });
  });

  it("links a wallet only with a Preprod payment key", () => {
    const connectRun = run({ intent: "connect", key: "connect", effect: { kind: "connect" } });
    const { wallet: _unused, ...unbound } = connectRun;
    const ok = { runId: "run-1", network: "preprod", address: WALLET, paymentKeyHash: "ab".repeat(28), slot: "1" };
    expect(checkResult(result("connect", ok), [unbound])).toMatchObject({ kind: "connected", address: WALLET });
    expect(checkResult(result("connect", { ...ok, network: "mainnet" }), [unbound]).kind).toBe("ignored");
    expect(checkResult(result("connect", { ...ok, paymentKeyHash: undefined }), [unbound]).kind).toBe("ignored");
  });

  it("Collect all: each payment's transaction is reported on its own; one may fail while the others land", () => {
    const TX2 = "ef".repeat(32);
    const collect = (closes: string, amount: bigint) => ({ kind: "activity" as const, type: "collect" as const, amount, closes });
    const batch = run({ intent: "releaseAll", key: "collectAll:a,b", effect: { kind: "batch", items: [collect("aa".repeat(32), 3_000_000n), collect("bb".repeat(32), 4_000_000n)] } });
    const items = { p0: { txHash: TX, indexMap: { merchant: 0 } }, p1: { txHash: TX2, indexMap: { merchant: 0 } } };
    const ok = { runId: "run-1", address: WALLET, items, transactions: { p0: { txHash: TX, status: "submitted", error: "" }, p1: { txHash: TX2, status: "submitted", error: "" } } };
    expect(checkResult(result("releaseAll", ok), [batch])).toMatchObject({ kind: "batch", items: [{ ok: true, txHash: TX, indexMap: { merchant: 0 } }, { ok: true, txHash: TX2 }] });
    const partial = { ...ok, transactions: { p0: { txHash: TX, error: "" }, p1: { txHash: TX2, error: "BadInputsUTxO" } } };
    expect(checkResult(result("releaseAll", partial), [batch])).toMatchObject({ kind: "batch", items: [{ ok: true }, { ok: false, txHash: TX2, message: "BadInputsUTxO" }] });
    const missing = { ...ok, items: { p0: items.p0 }, transactions: { p0: { txHash: TX, error: "" } } };
    expect(checkResult(result("releaseAll", missing), [batch])).toMatchObject({ kind: "batch", items: [{ ok: true }, { ok: false }] });
    expect(checkResult(result("releaseAll", { ...ok, address: "addr_test1other" }), [batch])).toMatchObject({ kind: "failed" });
    expect(checkResult(result("releaseAll", ok), [run()])).toEqual({ kind: "ignored", reason: "malformed" });
  });

  it("Send all in several transactions: each Pay must report where its escrow is", () => {
    const TX2 = "ef".repeat(32);
    const escrow = escrowOf(V.pay.state.params as RawEscrow);
    const pay = (i: number) => ({ kind: "activity" as const, type: "payment" as const, amount: 5_000_000n, walletId: "w", card: 1, payment: { readId: `send:x#${i}`, escrow, walletId: "w" } });
    const batch = run({ intent: "payAll", key: "send:x", effect: { kind: "batch", items: [pay(0), pay(1)] } });
    const transactions = { p0: { txHash: TX, status: "submitted", error: "" }, p1: { txHash: TX2, status: "submitted", error: "" } };
    const ok = { runId: "run-1", address: WALLET, items: { p0: { txHash: TX, indexMap: { protocol: 0 } }, p1: { txHash: TX2, indexMap: { protocol: 1 } } }, transactions };
    expect(checkResult(result("payAll", ok), [batch])).toMatchObject({ kind: "batch", items: [{ ok: true, indexMap: { protocol: 0 } }, { ok: true, indexMap: { protocol: 1 } }] });
    const noIndex = { ...ok, items: { p0: ok.items.p0, p1: { txHash: TX2, indexMap: {} } } };
    expect(checkResult(result("payAll", noIndex), [batch])).toMatchObject({ kind: "batch", items: [{ ok: true }, { ok: false, txHash: TX2 }] });
    // A batch report for a single run is not accepted, nor a single report for a batch run.
    expect(checkResult(result("pay", receipt()), [run({ intent: "pay", effect: { kind: "batch", items: [pay(0)] } })])).toEqual({ kind: "ignored", reason: "malformed" });
    expect(checkResult(result("payAll", ok), [run({ intent: "payAll" })])).toEqual({ kind: "ignored", reason: "malformed" });
  });

  it("one launched run per action until it expires", () => {
    expect(pendingRun([run()], "pay:read-1", 500)?.runId).toBe("run-1");
    expect(pendingRun([run()], "pay:read-1", 2_000)).toBeUndefined();
    expect(pendingRun([run({ status: "failed" })], "pay:read-1", 500)).toBeUndefined();
  });
});
