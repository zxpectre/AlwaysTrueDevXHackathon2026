// GameChanger Wallet integration: intents, arguments and results.
//
// The vectors are the arguments of Preprod transactions confirmed through
// GameChanger Wallet; the plans must reproduce them byte for byte (Plutus
// Data, CBOR, stake credentials, settlement markers, accounting).
import { preprod } from "@evolution-sdk/evolution";
import {
  actionToData,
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
} from "gcql";
import { describe, expect, it } from "vitest";

import { dataToJson } from "./data";
import * as intents from "./intents";
import { type Gcscript, PREPARED_BY, USER_INTENTS } from "./intents";
import { deploymentArgs, type PlanContext, planEscrowRefund, planFund, planOwnerRefund, planPay, planRefundOwner, planRefundRescue, planRelease, type Source } from "./plan";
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
const sourceOf = (ref: { txHash: string; index: number }, balance: string): Source => ({ ref: { txHash: ref.txHash, outputIndex: ref.index }, value: lovelace(BigInt(balance)) });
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
    const plan = planPay(ctxAt(untilSlot - 120n), { params, link: linkOf(s.redeemerData), source: sourceOf(s.source, s.sourceState.balance), merchant: (s.state.params as RawEscrow).merchant, amount: BigInt((s.state.params as RawEscrow).amount), ttlSlots: 120n });
    expect(plan.args.untilSlot).toBe(s.untilSlot);
    expect(plan.upper).toBe(slotToPosix(untilSlot, timing));
    expect(plan.escrow).toEqual(escrowOf(s.state.params as RawEscrow));
    expect(plan.args.redeemerData).toEqual(s.redeemerData);
    expect(plan.args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: s.state.balance });
    expect(toBech32(escrowAddress(V.gcqlHash, plan.escrow), 0)).toBe(s.state.address);
    // The lower bound tolerates a wallet tip behind the local clock.
    expect(BigInt(plan.args.fromSlot)).toBeLessThan(untilSlot - 120n);
  });

  it("pay: refuses a wrong-depth link, an overdraft, a dust remainder and a merchant equal to the treasury", () => {
    const s = V.pay;
    const params = instrumentOf(s.sourceState.params);
    const base = { params, link: linkOf(s.redeemerData), source: sourceOf(s.source, "20000000"), merchant: (s.state.params as RawEscrow).merchant, amount: 5_000_000n };
    const ctx = ctxAt(141_494_866n);
    expect(() => planPay(ctx, { ...base, link: "00".repeat(32) })).toThrow(ProtocolError);
    expect(() => planPay(ctx, { ...base, amount: 21_000_000n })).toThrow(ProtocolError);
    expect(() => planPay(ctx, { ...base, amount: 19_000_000n })).toThrow(/2 ADA/);
    expect(() => planPay(ctx, { ...base, amount: 20_000_000n })).not.toThrow();
    expect(() => planPay(ctx, { ...base, merchant: V.treasury })).toThrow(ProtocolError);
    expect(() => planPay(ctx, { ...base, source: { ...base.source, value: [...lovelace(20_000_000n), ["aa".repeat(28), [["", 1n]]]] } })).toThrow(/ADA only/);
  });

  it("release: 20 ADA escrow of a 5 ADA payment → merchant 3, treasury 2, successor 15, marker of the spent input", () => {
    const s = V.release;
    const escrow = escrowOf(s.sourceState.params as RawEscrow);
    const args = planRelease(ctxAt(BigInt(s.fromSlot) + 10n), escrow, sourceOf(s.source, s.sourceState.balance));
    expect(args.redeemerData).toEqual(s.redeemerData);
    expect(args.markerData).toEqual(s.markerData);
    expect(args.fromSlot).toBe(s.fromSlot);
    expect(args.merchant).toEqual({ address: (s.sourceState.params as RawEscrow).merchant, lovelace: "3000000" });
    expect(args.merchant.lovelace).toBe(s.merchantLovelace);
    expect(args.treasury).toEqual({ address: V.treasury, lovelace: "2000000" });
    expect(args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: "15000000" });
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
    expect(args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: s.state.balance });
    expect(() => planRefundRescue(ctxAt(141_000_000n), params, linkOf(s.redeemerData), sourceOf(s.source, s.sourceState.balance))).toThrow(ProtocolError);
  });

  it("refundRescue: depth-1 link; the submitter pays the fallback sweep fee with the marker", () => {
    const s = V.refundRescue;
    const params = instrumentOf(s.sourceState.params);
    const args = planRefundRescue(ctxAt(141_000_000n), params, linkOf(s.redeemerData), sourceOf(s.source, s.sourceState.balance));
    expect(args.redeemerData).toEqual(s.redeemerData);
    expect(args.markerData).toEqual(s.markerData);
    expect(args.successor).toEqual({ stakeHash: s.state.stakeHash, balance: s.sourceState.balance });
    expect(args.fee).toEqual({ address: V.treasury, lovelace: "2000000" });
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
  const source: Source = { ref: { txHash: "ab".repeat(32), outputIndex: 5 }, value: lovelace(20_000_000n) };
  const observed: ObservedPay = { txHash: "ab".repeat(32), params: card, link: chain.links[4]!, escrow, escrowRef: source.ref, escrowValue: source.value } as ObservedPay;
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
    expect("fee" in plan.args && plan.args.fee).toEqual({ address: V.treasury, lovelace: "2000000" });
  });

  it("owner: refused for a Pay that did not spend one of the owner's cards (R-OFF-01), or another UTxO", () => {
    const foreign = { ...card, lock: "22".repeat(32) };
    expect(() => planOwnerRefund(ctxAt(cancelSlot - 50n), { pay: observed, owned: [foreign], link: escrowRefundLink(chain, escrow), source })).toThrow(/R-OFF-01|owner/);
    expect(() => planOwnerRefund(ctxAt(cancelSlot - 50n), { pay: observed, owned: [card], link: escrowRefundLink(chain, escrow), source: { ...source, ref: { ...source.ref, outputIndex: 0 } } })).toThrow(ProtocolError);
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
  const sample: Record<string, Gcscript> = Object.fromEntries(Object.entries(USER_INTENTS).map(([name, make]) => [name, (make as (a: object) => Gcscript)({ preparedBy: PREPARED_BY, runId: "r", wallet: WALLET, deployment: d })]));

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
      for (const node of nodes(script.run)) {
        const tx = node.type === "buildTx" ? (node.tx as Record<string, unknown>) : undefined;
        if (!tx) continue;
        const scripts = ((tx.witnesses as { plutus?: { scripts?: Record<string, unknown>[] } } | undefined)?.plutus?.scripts ?? []).filter((s) => s.input);
        for (const s of scripts) expect(s.scriptSize).toBe("{get('args.deployment.reference.scriptSize')}");
        const refs = (tx.referenceInputs as unknown[] | undefined) ?? [];
        for (const s of scripts) expect(refs.map((r) => JSON.stringify(r))).not.toContain(JSON.stringify(s.input));
      }
    }
  });

  it("protocol outputs carry no datum or script; settlements carry the marker", () => {
    for (const script of Object.values(sample)) {
      for (const node of nodes(script.run)) {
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
      expect(run.submit).toMatchObject({ type: "submitTxs", extras: true, noFail: true });
      expect(run.receipt!.run).toMatchObject({ runId: "{get('args.runId')}", indexMap: "{get('cache.build.indexMap.output')}" });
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
    const connectRun = run({ intent: "connect", key: "connect:payout", effect: { kind: "connect", roles: ["payout"] } });
    const { wallet: _unused, ...unbound } = connectRun;
    const ok = { runId: "run-1", network: "preprod", address: WALLET, paymentKeyHash: "ab".repeat(28), slot: "1" };
    expect(checkResult(result("connect", ok), [unbound])).toMatchObject({ kind: "connected", address: WALLET });
    expect(checkResult(result("connect", { ...ok, network: "mainnet" }), [unbound]).kind).toBe("ignored");
    expect(checkResult(result("connect", { ...ok, paymentKeyHash: undefined }), [unbound]).kind).toBe("ignored");
  });

  it("one launched run per action until it expires", () => {
    expect(pendingRun([run()], "pay:read-1", 500)?.runId).toBe("run-1");
    expect(pendingRun([run()], "pay:read-1", 2_000)).toBeUndefined();
    expect(pendingRun([run({ status: "failed" })], "pay:read-1", 500)).toBeUndefined();
  });
});
