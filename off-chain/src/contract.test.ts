// Offline tests of every transaction builder. Each transaction is built by
// the real builder, evaluated by the real validator (local UPLC evaluator,
// preview cost models) and applied to the in-memory ledger, so a passing
// test means the compiled validator accepts the transaction. Negative cases
// show both layers: the builder's pre-check (with its PROTOCOL.md anchor)
// and, through `buildUnchecked`, the validator itself.
import { Assets, InlineDatum, Transaction, TransactionHash } from "@evolution-sdk/evolution";
import { beforeEach, describe, expect, it } from "vitest";

import { GcqlContract, valueSize } from "./contract.js";
import { escrowAddress, instrumentAddress, withLock } from "./core/address.js";
import { actionToData, markerToData, serialiseDataHex, settingsDatumFromData } from "./core/codec.js";
import { ProtocolError } from "./core/errors.js";
import { marker } from "./core/inputs.js";
import { type ObservedPay, readPay } from "./core/monitor.js";
import { FALLBACK_RELEASE_FEE, FALLBACK_SWEEP_FEE, MAX_UTXOS_PER_TX, MAX_VALUE_SIZE } from "./core/protocol.js";
import type { AssetList, EscrowParams, InstrumentParams, PlutusAddress } from "./core/types.js";
import { add, canonical, fromAssets, lovelace, lovelaceOf, matches, subtract } from "./core/value.js";
import { checkDeployment, deploymentFromJson, deploymentToJson } from "./deployment.js";
import { PROTOCOL_PARAMS } from "./testing/emulator.test-kit.js";
import { ADA, APPLY_DELAY, deployScenario, INITIAL, manyTokens, type Scenario, someDatumHash, TEST_POLICY } from "./testing/scenario.test-kit.js";
import { observeTx, redeemerCosts } from "./txview.js";

const TIMEOUT = 60_000;

/** The anchor of the ProtocolError `run` throws. */
async function anchorOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ProtocolError) return error.anchor;
    throw error;
  }
  throw new Error("expected a ProtocolError");
}

/** True when the validator (or phase-2 evaluation) rejects what `run` builds. */
async function validatorRejects(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return false;
  } catch (error) {
    return /evaluation failed|validator/i.test(String((error as Error).message));
  }
}

const outputsAt = (s: Scenario, txCbor: string, address: PlutusAddress) => {
  const target = JSON.stringify(address);
  return observeTx(txCbor).outputs.filter((o) => JSON.stringify(o.address) === target);
};

/**
 * DEF-VALUE-MATCH for an ADA debt: at least `owed` lovelace and no token.
 * The builder only tops it up to the ledger's min-ADA, never beyond.
 */
const settlesAda = (value: AssetList, owed: bigint) => {
  const minAda = (160n + 120n) * PROTOCOL_PARAMS.coinsPerUtxoByte;
  return matches(value, lovelace(owed)) && lovelaceOf(value) <= (owed > minAda ? owed : minAda);
};

/** Output datums of a built transaction, by index. */
const datumAt = (txCbor: string, index: number) => {
  const o = Transaction.fromCBORHex(txCbor).body.outputs[index]!;
  return o.datumOption && InlineDatum.isInlineDatum(o.datumOption) ? o.datumOption.data : undefined;
};

describe("deployment", () => {
  let s: Scenario;
  beforeEach(async () => {
    s = await deployScenario();
  }, TIMEOUT);

  it("publishes both reference scripts and passes R-OFF-03 and R-OFF-06", async () => {
    const onChain = await s.as(s.owner).onChainScriptHashes();
    expect(onChain).toEqual({ gcql: s.deployment.gcql.scriptHash, settings: s.deployment.settings.policyId });
    expect(checkDeployment(s.deployment, onChain)).toEqual([]);
  });

  it("R-OFF-06 flags an on-chain reference script that differs from the local one", () => {
    const anchors = checkDeployment(s.deployment, { gcql: "00".repeat(28), settings: s.deployment.settings.policyId }).map((v) => v.anchor);
    expect(anchors).toEqual(["R-OFF-06"]);
  });

  it("R-OFF-06: GcqlContract.open checks the deployment against the chain before returning a contract", async () => {
    const client = s.em.client(s.owner);
    await expect(GcqlContract.open({ client, deployment: s.deployment, now: () => s.now() })).resolves.toBeInstanceOf(GcqlContract);
    // The record points the gcql script at the settings reference UTxO: what is on chain there is another script.
    const swapped = { ...s.deployment, gcql: { ...s.deployment.gcql, referenceScript: s.deployment.settings.referenceScript } };
    expect(await anchorOf(() => GcqlContract.open({ client, deployment: swapped, now: () => s.now() }))).toBe("R-OFF-06");
  });

  it("records the PARAM-FALLBACK values and mints the settings asset with the initial values", async () => {
    expect(s.deployment.gcql.config.fallback.releaseFee).toBe(FALLBACK_RELEASE_FEE);
    expect(s.deployment.gcql.config.fallback.sweepFee).toBe(FALLBACK_SWEEP_FEE);
    const state = await s.as(s.owner).settingsState();
    expect(state?.datum).toEqual({ current: { treasury: s.operator.address, ...INITIAL } });
  });

  it("round-trips through JSON", () => {
    expect(deploymentFromJson(JSON.parse(JSON.stringify(deploymentToJson(s.deployment))))).toEqual(s.deployment);
  });
});

describe("instruments", () => {
  let s: Scenario;
  beforeEach(async () => {
    s = await deployScenario();
  }, TIMEOUT);

  it("funds an instrument at its protocol address in a single deposit", async () => {
    const p = await s.fund(lovelace(25n * ADA));
    const utxos = await s.as(s.owner).instrumentUtxos(p);
    expect(utxos.map((u) => fromAssets(u.assets))).toEqual([lovelace(25n * ADA)]);
    expect(s.em.at(instrumentAddress(s.deployment.gcql.scriptHash, p))).toHaveLength(1);
  });

  it("R-OFF-05: refuses a first deposit below the fallback release fee plus the merchant min-ADA", async () => {
    expect(await anchorOf(() => s.as(s.owner).createInstrument({ params: s.params(), deposit: lovelace(2n * ADA), devWindows: true }))).toBe("R-OFF-05");
  });

  it("R-OFF-11: refuses short windows unless dev windows are requested", async () => {
    expect(await anchorOf(() => s.as(s.owner).createInstrument({ params: s.params(), deposit: lovelace(20n * ADA) }))).toBe("R-OFF-11");
  });

  it("R-TIME-03 applies even with dev windows", async () => {
    const params = s.params(0, { cancelWindow: 60_000n, creditWindow: 60_000n });
    expect(await anchorOf(() => s.as(s.owner).createInstrument({ params, deposit: lovelace(20n * ADA), devWindows: true }))).toBe("R-TIME-03");
  });

  it("refuses parameters for another network", async () => {
    expect(await anchorOf(() => s.as(s.owner).createInstrument({ params: { ...s.params(), netId: 1n }, deposit: lovelace(20n * ADA), devWindows: true }))).toBe("R-ADDR-01");
  });
});

describe("OP-PAY", () => {
  let s: Scenario;
  let p: InstrumentParams;
  beforeEach(async () => {
    s = await deployScenario();
    p = await s.fund();
  }, TIMEOUT);

  const pay = (amount: AssetList = lovelace(5n * ADA), extra: Partial<Parameters<GcqlContract["pay"]>[0]> = {}) =>
    s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount, ...extra });

  it("moves the whole balance into the escrow derived from E, with the settings values", async () => {
    const r = await pay();
    expect(r.feeSource.kind).toBe("settings");
    const e = r.escrow;
    expect(e.cancelUntil).toBe(r.upper + p.cancelWindow);
    expect(e.creditUntil).toBe(r.upper + p.creditWindow);
    expect(e.succParams).toEqual(withLock(p, s.chain.links[1]!));
    expect({ treasury: e.treasuryAddr, releaseFee: e.releaseFee, sweepFee: e.sweepFee }).toEqual({ treasury: s.operator.address, ...INITIAL });
    const [escrowOut] = outputsAt(s, r.txCbor, escrowAddress(s.deployment.gcql.scriptHash, e));
    expect(escrowOut?.value).toEqual(lovelace(20n * ADA));
    expect(datumAt(r.txCbor, escrowOut!.index)).toBeUndefined();
    // The settings UTxO is the one settings reference input (R-SET-01).
    const refs = Transaction.fromCBORHex(r.txCbor).body.referenceInputs ?? [];
    const settingsRef = (await s.as(s.owner).settingsState())!.utxo;
    expect(refs.filter((i) => TransactionHash.toHex(i.transactionId) === TransactionHash.toHex(settingsRef.transactionId))).toHaveLength(1);
    s.submit(r);
    expect(await s.as(s.owner).instrumentUtxos(p)).toHaveLength(0);
  }, TIMEOUT);

  it("R-INP-03: any party rebuilds E from the marker's redeemer", async () => {
    const r = await pay();
    const observed = readPay(observeTx(r.txCbor), s.deployment.gcql.scriptHash);
    expect(observed?.escrow).toEqual(r.escrow);
    expect(observed?.escrowValue).toEqual(lovelace(20n * ADA));
  }, TIMEOUT);

  it("R-OFF-07: spends every UTxO of the instrument; R-OFF-13: skips datum-hash UTxOs", async () => {
    const at = instrumentAddress(s.deployment.gcql.scriptHash, p);
    s.em.fund(at, 3n * ADA);
    s.em.fund(at, 4n * ADA, undefined, someDatumHash());
    const r = await pay(lovelace(5n * ADA), { terminalPolicy: undefined, skipTerminalPolicy: true });
    expect(Transaction.fromCBORHex(r.txCbor).body.inputs.length).toBeGreaterThanOrEqual(2);
    const [escrowOut] = outputsAt(s, r.txCbor, escrowAddress(s.deployment.gcql.scriptHash, r.escrow));
    expect(escrowOut?.value).toEqual(lovelace(23n * ADA));
    s.submit(r);
    expect(s.em.at(at)).toHaveLength(1);
  }, TIMEOUT);

  it("uses the fallback values when asked to, and the validator accepts them (R-SET-02)", async () => {
    const r = await pay(lovelace(5n * ADA), { useSettings: false });
    expect(r.feeSource.kind).toBe("fallback");
    expect(r.escrow.releaseFee).toBe(FALLBACK_RELEASE_FEE);
    expect(r.escrow.sweepFee).toBe(FALLBACK_SWEEP_FEE);
    expect(Transaction.fromCBORHex(r.txCbor).body.referenceInputs).toHaveLength(1);
  }, TIMEOUT);

  it("carries tokens: E.amount within the balance (R-PAY-01)", async () => {
    const tokens = manyTokens(2);
    const q = s.params(2);
    s.em.fund(instrumentAddress(s.deployment.gcql.scriptHash, q), 30n * ADA, tokens);
    const amount = canonical([...lovelace(4n * ADA), ...fromAssets(manyTokens(1)).filter(([pol]) => pol !== "")]);
    const r = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: q, link: s.chain.links[3]!, merchantAddr: s.merchant.address, amount });
    expect(r.escrow.amount).toEqual(amount);
    s.submit(r);
  }, TIMEOUT);

  it("pre-checks: R-LINK-01 wrong depth, R-PAY-01 amount above balance, R-PAY-06 merchant = treasury, R-PAY-07", async () => {
    expect(await anchorOf(() => s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[2]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) }))).toBe("R-LINK-01");
    expect(await anchorOf(() => pay(lovelace(50n * ADA)))).toBe("R-PAY-01");
    expect(await anchorOf(() => s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.operator.address, amount: lovelace(5n * ADA) }))).toBe("R-PAY-06");
    expect(await anchorOf(() => pay(lovelace(INITIAL.releaseFee)))).toBe("R-PAY-07");
  }, TIMEOUT);

  it("R-OFF-12: pay needs a terminal policy unless the caller opts out explicitly", async () => {
    expect(await anchorOf(() => pay(lovelace(5n * ADA), { terminalPolicy: undefined }))).toBe("R-OFF-12");
    await expect(pay(lovelace(5n * ADA), { terminalPolicy: undefined, skipTerminalPolicy: true })).resolves.toBeDefined();
  });

  it("R-OFF-12: a terminal refuses instruments outside its policy", async () => {
    expect(await anchorOf(() => pay(lovelace(5n * ADA), { terminalPolicy: { maxCreditWindow: 60_000n, minLovelace: 0n } }))).toBe("R-OFF-12");
    expect(await anchorOf(() => pay(lovelace(5n * ADA), { terminalPolicy: { maxCreditWindow: 10n ** 12n, minLovelace: 21n * ADA } }))).toBe("R-OFF-12");
    // A second UTxO that fits in the Pay is accepted, and its ADA counts toward the policy.
    s.em.fund(instrumentAddress(s.deployment.gcql.scriptHash, p), 2n * ADA);
    await expect(pay(lovelace(5n * ADA), { terminalPolicy: { maxCreditWindow: 10n ** 12n, minLovelace: 21n * ADA } })).resolves.toBeDefined();
  }, TIMEOUT);

  it("R-OFF-04: a script merchant must be a Plutus V2 or V3 script", async () => {
    const scriptMerchant: PlutusAddress = { payment: { type: "script", hash: "7e".repeat(28) } };
    expect(await anchorOf(() => pay(lovelace(5n * ADA), { merchantAddr: scriptMerchant }))).toBe("R-OFF-04");
    expect(await anchorOf(() => pay(lovelace(5n * ADA), { merchantAddr: scriptMerchant, merchantScriptLanguage: "PlutusV1" }))).toBe("R-OFF-04");
    s.submit(await pay(lovelace(5n * ADA), { merchantAddr: scriptMerchant, merchantScriptLanguage: "PlutusV3" }));
  }, TIMEOUT);

  it("R-OFF-08: evaluated locally, with collateral, a collateral return and totalCollateral", async () => {
    const r = await pay();
    const tx = Transaction.fromCBORHex(r.txCbor);
    expect(tx.body.collateralInputs?.length).toBeGreaterThan(0);
    expect(tx.body.collateralReturn).toBeDefined();
    // totalCollateral covers collateralPercentage of the fee (150% on preview).
    expect(tx.body.totalCollateral! * 100n).toBeGreaterThanOrEqual(tx.body.fee * BigInt(PROTOCOL_PARAMS.collateralPercentage));
    // The ExUnits come from local evaluation: every redeemer carries a non-zero budget.
    expect(redeemerCosts(r.txCbor).every((c) => c.mem > 0n && c.steps > 0n)).toBe(true);
  }, TIMEOUT);

  it("the validator rejects a Pay whose E records a cancelUntil other than u + cancelWindow", async () => {
    const r = await pay();
    const utxos = await s.as(s.merchant).instrumentUtxos(p);
    const forged: EscrowParams = { ...r.escrow, cancelUntil: r.escrow.cancelUntil + 1_000n };
    const settings = (await s.as(s.merchant).settingsState())!.utxo;
    expect(
      await validatorRejects(() =>
        s.as(s.merchant).buildUnchecked({
          inputs: utxos,
          action: { type: "Pay", params: p, link: s.chain.links[1]!, escrow: forged },
          outputs: [{ address: escrowAddress(s.deployment.gcql.scriptHash, forged), value: lovelace(20n * ADA) }],
          validity: { to: r.upper },
          referenceInputs: [settings],
        }),
      ),
    ).toBe(true);
  }, TIMEOUT);

  it("the validator rejects a depth-2 link for Pay (R-AUTH-03)", async () => {
    const r = await pay();
    const utxos = await s.as(s.merchant).instrumentUtxos(p);
    const link = s.chain.links[2]!;
    const e: EscrowParams = { ...r.escrow, succParams: withLock(p, link) };
    const settings = (await s.as(s.merchant).settingsState())!.utxo;
    expect(
      await validatorRejects(() =>
        s.as(s.merchant).buildUnchecked({
          inputs: utxos,
          action: { type: "Pay", params: p, link, escrow: e },
          outputs: [{ address: escrowAddress(s.deployment.gcql.scriptHash, e), value: lovelace(20n * ADA) }],
          validity: { to: r.upper },
          referenceInputs: [settings],
        }),
      ),
    ).toBe(true);
  }, TIMEOUT);
});

describe("instrument refunds", () => {
  let s: Scenario;
  let p: InstrumentParams;
  beforeEach(async () => {
    s = await deployScenario();
    p = await s.fund();
  }, TIMEOUT);

  it("OP-REFUND-OWNER: a depth-2 link moves the balance to the successor locked with it", async () => {
    const r = await s.as(s.owner).refundOwner({ params: p, link: s.chain.links[2]! });
    expect(r.successor).toEqual(withLock(p, s.chain.links[2]!));
    s.submit(r);
    expect((await s.as(s.owner).instrumentUtxos(r.successor)).map((u) => fromAssets(u.assets))).toEqual([lovelace(20n * ADA)]);
    // The successor is a live instrument: the next depth-1 link pays from it.
    const next = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: r.successor, link: s.chain.links[3]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    s.submit(next);
  }, TIMEOUT);

  it("R-OFF-15: the redeemer carries only the parameters and the link; it does not grow with the inputs", async () => {
    const redeemersOf = (txCbor: string) => (Transaction.fromCBORHex(txCbor).witnessSet.redeemers?.toArray() ?? []).map((r) => serialiseDataHex(r.data));
    const one = redeemersOf((await s.as(s.owner).refundOwner({ params: p, link: s.chain.links[2]! })).txCbor);
    expect(one).toEqual([serialiseDataHex(actionToData({ type: "RefundOwner", params: p, link: s.chain.links[2]! }))]);
    const at = instrumentAddress(s.deployment.gcql.scriptHash, p);
    s.em.fund(at, 3n * ADA, manyTokens(3));
    s.em.fund(at, 4n * ADA);
    const three = redeemersOf((await s.as(s.owner).refundOwner({ params: p, link: s.chain.links[2]! })).txCbor);
    expect(three).toEqual([one[0], one[0], one[0]]);
  }, TIMEOUT);

  it("OP-REFUND-OWNER refuses a depth-1 link (R-AUTH-03)", async () => {
    expect(await anchorOf(() => s.as(s.owner).refundOwner({ params: p, link: s.chain.links[1]! }))).toBe("R-AUTH-03");
  });

  it("OP-REFUND-RESCUE: a depth-1 link, the sweep fee to the treasury with the marker", async () => {
    const r = await s.as(s.third).refundRescue({ params: p, link: s.chain.links[1]! });
    const marked = outputsAt(s, r.txCbor, s.operator.address).filter((o) => datumAt(r.txCbor, o.index) !== undefined);
    expect(marked).toHaveLength(1);
    expect(settlesAda(marked[0]!.value, INITIAL.sweepFee)).toBe(true);
    const inputs = Transaction.fromCBORHex(r.txCbor).body.inputs.map((i) => ({ txHash: TransactionHash.toHex(i.transactionId), outputIndex: Number(i.index) }));
    const scriptInputs = (await s.as(s.owner).instrumentUtxos(p)).map((u) => ({ txHash: TransactionHash.toHex(u.transactionId), outputIndex: Number(u.index) }));
    expect(inputs).toEqual(expect.arrayContaining(scriptInputs));
    expect(datumAt(r.txCbor, marked[0]!.index)).toEqual(markerToData(marker(scriptInputs)));
    s.submit(r);
    expect((await s.as(s.owner).instrumentUtxos(r.successor)).map((u) => fromAssets(u.assets))).toEqual([lovelace(20n * ADA)]);
  }, TIMEOUT);

  it("the validator rejects a rescue whose treasury output lacks the marker (R-OUT-04)", async () => {
    const utxos = await s.as(s.third).instrumentUtxos(p);
    const settings = (await s.as(s.third).settingsState())!.utxo;
    const link = s.chain.links[1]!;
    expect(
      await validatorRejects(() =>
        s.as(s.third).buildUnchecked({
          inputs: utxos,
          action: { type: "RefundRescue", params: p, link },
          outputs: [
            { address: instrumentAddress(s.deployment.gcql.scriptHash, withLock(p, link)), value: lovelace(20n * ADA) },
            { address: s.operator.address, value: lovelace(INITIAL.sweepFee) },
          ],
          referenceInputs: [settings],
        }),
      ),
    ).toBe(true);
  }, TIMEOUT);

  it("the validator rejects a successor that carries a datum (R-OUT-02)", async () => {
    const utxos = await s.as(s.owner).instrumentUtxos(p);
    const link = s.chain.links[2]!;
    expect(
      await validatorRejects(() =>
        s.as(s.owner).buildUnchecked({
          inputs: utxos,
          action: { type: "RefundOwner", params: p, link },
          outputs: [{ address: instrumentAddress(s.deployment.gcql.scriptHash, withLock(p, link)), value: lovelace(20n * ADA), datum: markerToData({ txHash: "00".repeat(32), outputIndex: 0 }) }],
        }),
      ),
    ).toBe(true);
  }, TIMEOUT);
});

describe("escrow operations", () => {
  let s: Scenario;
  let p: InstrumentParams;
  let e: EscrowParams;
  let paid: ObservedPay;
  beforeEach(async () => {
    s = await deployScenario();
    p = await s.fund();
    const r = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    s.submit(r);
    e = r.escrow;
    paid = await s.observed(r.txHash);
  }, TIMEOUT);

  const successorValue = async (params: InstrumentParams) => (await s.as(s.owner).instrumentUtxos(params)).map((u) => fromAssets(u.assets));

  it("EARLY by the owner: free, successor locked with the depth-1 link relative to E.succParams.lock", async () => {
    const link = s.chain.links[2]!;
    const r = await s.as(s.owner).escrowRefundOwner({ pay: paid, owned: s.owned, link });
    expect(r.late).toBe(false);
    expect(outputsAt(s, r.txCbor, s.operator.address)).toHaveLength(0);
    s.submit(r);
    expect(await successorValue(withLock(e.succParams, link))).toEqual([lovelace(20n * ADA)]);
  }, TIMEOUT);

  it("R-OFF-01: the owner reveals no link for an escrow that no Pay of its own created", async () => {
    // Not one of the owner's addresses: the link stays secret.
    expect(await anchorOf(() => s.as(s.owner).escrowRefundOwner({ pay: paid, owned: [], link: s.chain.links[2]! }))).toBe("R-OFF-01");
    // A decoy at an escrow address is no Pay at all: nothing to observe.
    const decoy = s.em.fund(escrowAddress(s.deployment.gcql.scriptHash, e), 5n * ADA);
    await expect(s.observed(decoy.txHash)).rejects.toThrow(/not a confirmed Pay/);
  }, TIMEOUT);

  it("R-AUTH-02: the owner's escrow refund needs depth 1 relative to E.succParams.lock", async () => {
    expect(await anchorOf(() => s.as(s.owner).escrowRefundOwner({ pay: paid, owned: s.owned, link: s.chain.links[3]! }))).toBe("R-AUTH-02");
  });

  it("LATE by the owner: after cancelUntil, the recorded sweep fee goes to the treasury", async () => {
    s.advance(e.cancelUntil - s.now() + 2_000n);
    const r = await s.as(s.owner).escrowRefundOwner({ pay: paid, owned: s.owned, link: s.chain.links[2]! });
    expect(r.late).toBe(true);
    const marked = outputsAt(s, r.txCbor, e.treasuryAddr).filter((o) => datumAt(r.txCbor, o.index) !== undefined);
    expect(marked.map((o) => settlesAda(o.value, e.sweepFee))).toEqual([true]);
    s.submit(r);
  }, TIMEOUT);

  it("EARLY and LATE by the merchant (R-AUTH-01: its key signs); the successor is E.succParams", async () => {
    const early = await s.as(s.merchant).escrowRefundMerchant({ escrow: e });
    expect(early.late).toBe(false);
    const signers = Transaction.fromCBORHex(early.txCbor).body.requiredSigners ?? [];
    expect(signers.map((k) => Buffer.from(k.hash).toString("hex"))).toEqual([s.merchant.keyHash]);
    s.advance(e.cancelUntil - s.now() + 2_000n);
    const late = await s.as(s.merchant).escrowRefundMerchant({ escrow: e });
    expect(late.late).toBe(true);
    s.submit(late);
    expect(await successorValue(e.succParams)).toEqual([lovelace(20n * ADA)]);
  }, TIMEOUT);

  it("the validator rejects a merchant refund without the merchant's signature (R-AUTH-01)", async () => {
    const [utxo] = await s.as(s.third).escrowUtxos(e);
    expect(
      await validatorRejects(() =>
        s.as(s.third).buildUnchecked({
          inputs: [utxo!],
          action: { type: "EscrowRefundMerchant", escrow: e },
          outputs: [{ address: instrumentAddress(s.deployment.gcql.scriptHash, e.succParams), value: lovelace(20n * ADA) }],
          validity: { to: e.cancelUntil - 10_000n },
        }),
      ),
    ).toBe(true);
  }, TIMEOUT);

  it("OP-REFUND-ESCROW-THIRD: before cancelUntil, with the sweep fee; refused afterwards", async () => {
    const r = await s.as(s.third).escrowRefundThird({ escrow: e });
    const marked = outputsAt(s, r.txCbor, e.treasuryAddr).filter((o) => datumAt(r.txCbor, o.index) !== undefined);
    expect(marked.map((o) => settlesAda(o.value, e.sweepFee))).toEqual([true]);
    s.advance(e.cancelUntil - s.now() + 2_000n);
    expect(await anchorOf(() => s.as(s.third).escrowRefundThird({ escrow: e }))).toBe("OP-REFUND-ESCROW-THIRD");
    s.advance(-(e.cancelUntil - s.now() + 2_000n) - 10_000n);
    s.submit(r);
    expect(await successorValue(e.succParams)).toEqual([lovelace(20n * ADA)]);
  }, TIMEOUT);

  it("the validator rejects a third-party refund after cancelUntil", async () => {
    const [utxo] = await s.as(s.third).escrowUtxos(e);
    expect(
      await validatorRejects(() =>
        s.as(s.third).buildUnchecked({
          inputs: [utxo!],
          action: { type: "EscrowRefundThird", escrow: e },
          outputs: [
            { address: instrumentAddress(s.deployment.gcql.scriptHash, e.succParams), value: lovelace(20n * ADA) },
            { address: e.treasuryAddr, value: lovelace(e.sweepFee), datum: markerToData({ txHash: TransactionHash.toHex(utxo!.transactionId), outputIndex: Number(utxo!.index) }) },
          ],
          validity: { from: e.cancelUntil + 1_000n, to: e.creditUntil - 1_000n },
        }),
      ),
    ).toBe(true);
  }, TIMEOUT);

  it("OP-RELEASE: merchant share and release fee with the marker, remainder to E.succParams", async () => {
    expect(await anchorOf(() => s.as(s.third).release({ escrow: e }))).toBe("OP-RELEASE");
    s.advance(e.creditUntil - s.now() + 2_000n);
    const r = await s.as(s.third).release({ escrow: e });
    const merchantOut = outputsAt(s, r.txCbor, e.merchantAddr).filter((o) => datumAt(r.txCbor, o.index) !== undefined);
    expect(merchantOut).toHaveLength(1);
    expect(matches(merchantOut[0]!.value, subtract(e.amount, lovelace(e.releaseFee)))).toBe(true);
    const fee = outputsAt(s, r.txCbor, e.treasuryAddr).filter((o) => datumAt(r.txCbor, o.index) !== undefined);
    expect(fee.map((o) => settlesAda(o.value, e.releaseFee))).toEqual([true]);
    expect(r.remainder).toEqual(lovelace(15n * ADA));
    s.submit(r);
    expect(await successorValue(e.succParams)).toEqual([lovelace(15n * ADA)]);
  }, TIMEOUT);

  it("the validator rejects a Release before creditUntil (DEF-AFTER)", async () => {
    const [utxo] = await s.as(s.third).escrowUtxos(e);
    const m = { txHash: TransactionHash.toHex(utxo!.transactionId), outputIndex: Number(utxo!.index) };
    expect(
      await validatorRejects(() =>
        s.as(s.third).buildUnchecked({
          inputs: [utxo!],
          action: { type: "Release", escrow: e },
          outputs: [
            { address: e.merchantAddr, value: subtract(e.amount, lovelace(e.releaseFee)), datum: markerToData(m) },
            { address: e.treasuryAddr, value: lovelace(e.releaseFee), datum: markerToData(m) },
            { address: instrumentAddress(s.deployment.gcql.scriptHash, e.succParams), value: lovelace(15n * ADA) },
          ],
          validity: { from: e.creditUntil - 60_000n },
        }),
      ),
    ).toBe(true);
  }, TIMEOUT);

  it("R-INP-02: escrow operations name the escrow UTxO when the address holds several", async () => {
    s.em.fund(escrowAddress(s.deployment.gcql.scriptHash, e), 2n * ADA);
    expect(await anchorOf(() => s.as(s.third).escrowRefundThird({ escrow: e }))).toBe("R-INP-02");
  });
});

describe("OP-RELEASE spending the whole balance (INV-06)", () => {
  it("creates no successor when E.amount equals the balance", async () => {
    const s = await deployScenario();
    const p = await s.fund(lovelace(10n * ADA));
    const r = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(10n * ADA) });
    s.submit(r);
    s.advance(r.escrow.creditUntil - s.now() + 2_000n);
    const rel = await s.as(s.third).release({ escrow: r.escrow });
    expect(rel.remainder).toEqual([]);
    expect(observeTx(rel.txCbor).outputs.filter((o) => o.address.payment.hash === s.deployment.gcql.scriptHash)).toHaveLength(0);
    s.submit(rel);
  }, TIMEOUT);
});

describe("settings (operator)", () => {
  let s: Scenario;
  beforeEach(async () => {
    s = await deployScenario();
  }, TIMEOUT);

  const next = () => ({ treasury: s.operator.address, releaseFee: 2n * ADA, sweepFee: ADA / 2n });

  it("R-OFF-14: refuses a proposal above the fallback values", async () => {
    expect(await anchorOf(() => s.as(s.operator).settingsPropose({ next: { ...next(), releaseFee: FALLBACK_RELEASE_FEE + 1n } }))).toBe("R-OFF-14");
  });

  it("R-OFF-04: a script treasury must be a Plutus V2 or V3 script", async () => {
    const treasury: PlutusAddress = { payment: { type: "script", hash: "7e".repeat(28) } };
    expect(await anchorOf(() => s.as(s.operator).settingsPropose({ next: { ...next(), treasury } }))).toBe("R-OFF-04");
    expect(await anchorOf(() => s.as(s.operator).settingsPropose({ next: { ...next(), treasury }, treasuryScriptLanguage: "PlutusV1" }))).toBe("R-OFF-04");
    s.submit(await s.as(s.operator).settingsPropose({ next: { ...next(), treasury }, treasuryScriptLanguage: "PlutusV2" }));
  }, TIMEOUT);

  it("propose, R-SET-03 during the pending change, apply after next_apply (R-OFF-17), new values in use", async () => {
    const proposal = await s.as(s.operator).settingsPropose({ next: next() });
    s.submit(proposal);
    const pending = (await s.as(s.operator).settingsState())!.datum;
    expect(pending.next).toEqual(next());
    expect(pending.nextApply).toBe(proposal.nextApply);
    expect(proposal.nextApply).toBeGreaterThanOrEqual(s.now() + APPLY_DELAY);

    // Before next_apply: a Pay reads the current values and ends before the change.
    const p = await s.fund();
    const before = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    expect(before.escrow.releaseFee).toBe(INITIAL.releaseFee);
    expect(before.upper).toBeLessThanOrEqual(proposal.nextApply);

    expect(await anchorOf(() => s.as(s.operator).settingsApply())).toBe("R-OFF-17");

    // After next_apply and before it is applied: still the current values (R-SET-03).
    s.advance(proposal.nextApply - s.now() + 2_000n);
    const after = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    expect(after.escrow.releaseFee).toBe(INITIAL.releaseFee);

    const applied = await s.as(s.operator).settingsApply();
    s.submit(applied);
    const datum = settingsDatumFromData((datumAt(applied.txCbor, 0) ?? (() => { throw new Error("no datum"); })()));
    expect(datum).toEqual({ current: next() });
    const newer = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    expect(newer.escrow.releaseFee).toBe(next().releaseFee);
    expect(newer.escrow.sweepFee).toBe(next().sweepFee);
    s.submit(newer);
  }, TIMEOUT);
});

describe("sends to a card (R-PAY-05, R-OUT-01, R-OUT-02)", () => {
  let s: Scenario;
  beforeEach(async () => {
    s = await deployScenario();
  }, TIMEOUT);

  /** A Pay of the whole balance of `p` (every UTxO and asset) to `to`, released after creditUntil. */
  const sendAll = async (p: InstrumentParams, to: PlutusAddress) => {
    const at = instrumentAddress(s.deployment.gcql.scriptHash, p);
    const balance = (await s.as(s.owner).instrumentUtxos(p)).map((u) => fromAssets(u.assets)).reduce((sum, v) => add(sum, v), [] as AssetList);
    const r = await s.as(s.owner).pay({ skipTerminalPolicy: true, params: p, link: s.chain.links[1]!, merchantAddr: to, amount: canonical(balance) });
    s.submit(r);
    expect(s.em.at(at)).toHaveLength(0);
    s.advance(r.escrow.creditUntil - s.now() + 2_000n);
    return { pay: r, release: await s.as(s.third).release({ escrow: r.escrow }) };
  };

  it("moves every UTxO and every asset to another card, which can then be spent", async () => {
    const p = await s.fund(lovelace(20n * ADA));
    s.em.fund(instrumentAddress(s.deployment.gcql.scriptHash, p), 3n * ADA, manyTokens(2));
    const card = s.params(10);
    const to = instrumentAddress(s.deployment.gcql.scriptHash, card);
    const { pay, release } = await sendAll(p, to);
    // The card is paid with the marker as inline datum; nothing remains for the successor.
    const paid = outputsAt(s, release.txCbor, to);
    expect(paid).toHaveLength(1);
    expect(datumAt(release.txCbor, paid[0]!.index)).toBeDefined();
    expect(matches(paid[0]!.value, subtract(pay.escrow.amount, lovelace(pay.escrow.releaseFee)))).toBe(true);
    expect(release.remainder).toEqual([]);
    s.submit(release);
    // The inline datum does not stop the card's owner from spending it (R-GEN-02).
    const moved = await s.as(s.owner).refundOwner({ params: card, link: s.chain.links[12]! });
    s.submit(moved);
    expect(s.em.at(to)).toHaveLength(0);
  }, TIMEOUT);

  it("A2: the destination may be the escrow's own successor; the marked output is the payment", async () => {
    const p = await s.fund(lovelace(20n * ADA));
    const succ = instrumentAddress(s.deployment.gcql.scriptHash, withLock(p, s.chain.links[1]!));
    const r = await s.as(s.owner).pay({ skipTerminalPolicy: true, params: p, link: s.chain.links[1]!, merchantAddr: succ, amount: lovelace(5n * ADA) });
    s.submit(r);
    s.advance(r.escrow.creditUntil - s.now() + 2_000n);
    const rel = await s.as(s.third).release({ escrow: r.escrow });
    const atSucc = outputsAt(s, rel.txCbor, succ);
    expect(atSucc.filter((o) => datumAt(rel.txCbor, o.index) !== undefined)).toHaveLength(1);
    expect(atSucc.filter((o) => datumAt(rel.txCbor, o.index) === undefined).map((o) => o.value)).toEqual([lovelace(15n * ADA)]);
    s.submit(rel);
  }, TIMEOUT);

  it("the validator rejects a card payment without the marker", async () => {
    const p = await s.fund(lovelace(20n * ADA));
    const to = instrumentAddress(s.deployment.gcql.scriptHash, s.params(10));
    const r = await s.as(s.owner).pay({ skipTerminalPolicy: true, params: p, link: s.chain.links[1]!, merchantAddr: to, amount: lovelace(5n * ADA) });
    s.submit(r);
    s.advance(r.escrow.creditUntil - s.now() + 2_000n);
    const e = r.escrow;
    const [utxo] = await s.as(s.third).escrowUtxos(e);
    const m = { txHash: TransactionHash.toHex(utxo!.transactionId), outputIndex: Number(utxo!.index) };
    const build = (merchantDatum: boolean) =>
      s.as(s.third).buildUnchecked({
        inputs: [utxo!],
        action: { type: "Release", escrow: e },
        outputs: [
          { address: to, value: subtract(e.amount, lovelace(e.releaseFee)), ...(merchantDatum ? { datum: markerToData(m) } : {}) },
          { address: e.treasuryAddr, value: lovelace(e.releaseFee), datum: markerToData(m) },
          { address: instrumentAddress(s.deployment.gcql.scriptHash, e.succParams), value: lovelace(15n * ADA) },
        ],
        validity: { from: e.creditUntil + 1_000n },
      });
    await expect(build(true)).resolves.toBeDefined();
    expect(await validatorRejects(() => build(false))).toBe(true);
  }, TIMEOUT);

  it("R-PAY-05: a protocol address that could never be spent is refused as destination", async () => {
    const p = await s.fund(lovelace(20n * ADA));
    const frozen: PlutusAddress = { payment: { type: "script", hash: s.deployment.gcql.scriptHash } };
    expect(await anchorOf(() => s.as(s.owner).pay({ skipTerminalPolicy: true, params: p, link: s.chain.links[1]!, merchantAddr: frozen, amount: lovelace(5n * ADA) }))).toBe("R-PAY-05");
  }, TIMEOUT);

  it("R-OFF-12: a terminal accepts several UTxOs that fit in one Pay; R-OFF-07: more are refused", async () => {
    const p = await s.fund(lovelace(20n * ADA));
    const at = instrumentAddress(s.deployment.gcql.scriptHash, p);
    s.em.fund(at, 3n * ADA);
    const pay = () => s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    await expect(pay()).resolves.toBeDefined();
    for (let i = 2; i <= MAX_UTXOS_PER_TX; i++) s.em.fund(at, 2n * ADA);
    expect(await anchorOf(pay)).toBe("R-OFF-07");
  }, TIMEOUT);
});
