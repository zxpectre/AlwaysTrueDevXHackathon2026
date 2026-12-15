// End-to-end: every operation as real transactions on a running network.
//
//   devnet (default when INDEXER_URL is set):   just up, then just test-e2e
//   preview / preprod: GCQL_E2E_NETWORK=preview just test-e2e
//                      (funded MNEMONIC owner account; reuses
//                      deployments/<network>.json when present)
//
// The suite drives the CLI commands (so the CLI is tested too) and checks the
// chain after each step. Escrows are created together and their windows
// waited once (dev windows: cancel 60 s, credit 180 s). Negative cases build
// with a blind evaluator so the node itself, not the local evaluation,
// rejects them.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Redeemer } from "@evolution-sdk/evolution";
import type { Evaluator } from "@evolution-sdk/evolution/sdk/builders/TransactionBuilder";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as cmd from "../cli/commands.js";
import { sleep } from "../cli/console.js";
import { Session } from "../cli/session.js";
import { GcqlContract, outRefOf, signAndSubmit } from "../contract.js";
import { markerToData } from "../core/codec.js";
import { escrowSuccessorParams, instrumentAddress, instrumentSuccessor } from "../core/address.js";
import { LOVELACE_PER_ADA as ADA } from "../core/protocol.js";
import { escrowPhase } from "../core/time.js";
import { lovelace, lovelaceOf } from "../core/value.js";
import { awaitTx, loadDotenvFiles } from "../node.js";

loadDotenvFiles();
const NETWORK = process.env.GCQL_E2E_NETWORK ?? (process.env.INDEXER_URL ? "devnet" : undefined);

/** Fixed budgets, no evaluation: lets an invalid transaction reach the node. */
const blindEvaluator: Evaluator = {
  evaluate: (tx) =>
    Effect.succeed(
      (tx.witnessSet.redeemers?.toArray() ?? []).map((r) => ({
        ex_units: new Redeemer.ExUnits({ mem: 2_000_000n, steps: 800_000_000n }),
        redeemer_index: Number(r.index),
        redeemer_tag: r.tag,
      })),
    ),
};

const waitUntil = (ms: bigint) => sleep(Math.max(0, Number(ms - BigInt(Date.now()))));

describe.runIf(NETWORK)(`gcql end-to-end on ${NETWORK}`, () => {
  let s: Session;

  beforeAll(async () => {
    // A throwaway store on the devnet; on public networks the tracked deployment is reused.
    const dataDir = mkdtempSync(join(tmpdir(), "gcql-e2e-"));
    s = await Session.open(NETWORK, NETWORK === "devnet" ? { dataDir, deploymentsDir: dataDir } : { dataDir });
    if (NETWORK === "devnet") await cmd.topup(s);
    else await cmd.topup(s, "40");
  });

  afterAll(async () => {
    if (s) await cmd.status(s).catch(() => undefined);
  });

  it("deploys and verifies the deployment against the chain (R-OFF-03, R-OFF-06)", async () => {
    if (!s.deployment()) await cmd.deploy(s, {});
    await expect(s.verify()).resolves.toBeUndefined();
    const contract = s.readContract()!;
    const hashes = await contract.onChainScriptHashes();
    expect(hashes).toEqual({ gcql: s.deployment()!.gcql.scriptHash, settings: s.deployment()!.settings.policyId });
    const source = await contract.feeSource();
    expect(source.kind).toBe("settings");
  });

  it("runs every operation: Pay, Release, the four escrow refunds, owner refund and rescue", async () => {
    const owner = await s.contract("owner");
    const treasury = s.deployment()!.gcql.config.fallback.treasury;
    const treasuryBefore = (await s.balance("operator")).lovelace;

    // Instruments for every path, funded one after the other.
    const ids = ["happy", "cancel", "late", "third", "refund", "rescue"].map((n) => `${n}-${Date.now().toString(36)}`);
    for (const id of ids) await cmd.fund(s, "12", { id });
    for (const id of ids) expect(lovelaceOf(await cmd.instrumentValue(s, id))).toBe(12n * ADA);

    // Pays on four of them.
    const pays = [];
    for (const id of ids.slice(0, 4)) pays.push(await cmd.pay(s, id, "4", {}));
    const [happy, cancel, late, third] = pays;
    for (const p of [happy, cancel, late, third]) {
      expect(p!.recognized).toBe(true);
      expect(await owner.escrowUtxos(p!.escrow)).toHaveLength(1);
    }

    // EARLY: the owner (free) and a third party (sweep fee), right after the
    // Pays, while the dev cancel window is still open on a public network.
    expect(escrowPhase(cancel!.escrow, BigInt(Date.now()))).toBe("cancelable");
    await cmd.refundEscrow(s, cancel!.txHash, { as: "owner" });
    expect(await owner.escrowUtxos(cancel!.escrow)).toHaveLength(0);
    expect(lovelaceOf(await cmd.instrumentValue(s, ids[1]!))).toBe(12n * ADA);
    await cmd.refundEscrow(s, third!.txHash, { as: "third" });
    expect(lovelaceOf(await cmd.instrumentValue(s, ids[3]!))).toBe(12n * ADA);

    // OP-REFUND-OWNER (depth 2) and OP-REFUND-RESCUE (depth 1) on the other two.
    await cmd.refundInstrument(s, "owner", ids[4]);
    expect(s.store.instrument(ids[4]!)!.position).toBe(2);
    expect(lovelaceOf(await cmd.instrumentValue(s, ids[4]!))).toBe(12n * ADA);
    await cmd.refundInstrument(s, "rescue", ids[5], { as: "third" });
    expect(s.store.instrument(ids[5]!)!.position).toBe(1);
    expect(lovelaceOf(await cmd.instrumentValue(s, ids[5]!))).toBe(12n * ADA);

    // LATE: the merchant, after cancelUntil, pays the sweep fee.
    await waitUntil(late!.escrow.cancelUntil + 3_000n);
    await cmd.refundEscrow(s, late!.txHash, { as: "merchant" });
    expect(lovelaceOf(await cmd.instrumentValue(s, ids[2]!))).toBe(12n * ADA);

    // Release after creditUntil: merchant share, release fee, remainder to E.succParams.
    const merchantBefore = (await s.balance("merchant")).lovelace;
    await cmd.release(s, happy!.txHash, { wait: true });
    expect(await owner.escrowUtxos(happy!.escrow)).toHaveLength(0);
    expect(lovelaceOf(await cmd.instrumentValue(s, ids[0]!))).toBe(8n * ADA);
    expect((await s.balance("merchant")).lovelace - merchantBefore).toBe(4n * ADA - happy!.escrow.releaseFee);
    expect(s.store.pays().filter((p) => p.status === "open")).toHaveLength(0);

    // The treasury (operator wallet) received the fees, each in its own marked output.
    if (treasury.payment.hash === s.wallets.operator.address.payment.hash) {
      expect((await s.balance("operator")).lovelace).toBeGreaterThan(treasuryBefore);
    }
  });

  it("the owner's monitor refunds a Pay it does not recognize (R-OFF-16)", async () => {
    const id = `rogue-${Date.now().toString(36)}`;
    await cmd.fund(s, "12", { id });
    const rogue = await cmd.pay(s, id, "12", { as: "third", to: "third" });
    expect(rogue.recognized).toBe(false);
    expect(await cmd.watch(s, { act: true })).toBe(1);
    expect(s.store.pays().find((p) => p.txHash === rogue.txHash)?.status).toBe("refunded");
    expect(lovelaceOf(await cmd.instrumentValue(s, id))).toBe(12n * ADA);
    expect(await cmd.watch(s, { act: true })).toBe(0);
  });

  it("R-OFF-16: a following monitor refunds a charge above the owner's approval", async () => {
    const id = `over-${Date.now().toString(36)}`;
    await cmd.fund(s, "12", { id });
    cmd.approve(s, id, "5", {});
    const over = await cmd.pay(s, id, "10", {});
    expect(over.recognized).toBe(false);
    await cmd.follow(s, { act: true, interval: "1", passes: 1 });
    expect(s.store.pays().find((p) => p.txHash === over.txHash)?.status).toBe("refunded");
    expect(lovelaceOf(await cmd.instrumentValue(s, id))).toBe(12n * ADA);
  });

  it("R-OFF-09: the recorded position follows a rescue made outside this CLI", async () => {
    const id = `moved-${Date.now().toString(36)}`;
    const record = await cmd.fund(s, "12", { id });
    const params = s.store.params(record);
    const third = await GcqlContract.open({ client: s.wallets.third.client, deployment: s.deployment()! });
    const rescue = await third.refundRescue({ params, link: s.store.chain(record).links[1]! });
    await awaitTx(s.wallets.third.client, await signAndSubmit(s.wallets.third.client, rescue.txCbor));
    expect(s.store.instrument(id)!.position).toBe(0);
    await cmd.status(s);
    expect(s.store.instrument(id)!.position).toBe(1);
    // OP-REFUND-RESCUE: the successor gets the whole balance; the rescuer pays the sweep fee.
    expect(lovelaceOf(await cmd.instrumentValue(s, id))).toBe(12n * ADA);
  });

  it("the node rejects what the validator forbids", async () => {
    const id = `neg-${Date.now().toString(36)}`;
    const record = await cmd.fund(s, "12", { id });
    const params = s.store.params(record);
    const chain = s.store.chain(record);
    const third = new GcqlContract({ client: s.wallets.third.client, deployment: s.deployment()!, evaluator: blindEvaluator });
    const utxos = await third.instrumentUtxos(params);

    // A depth-2 link presented as a rescue (R-LINK-01). The sweep fee is
    // irrelevant: the link check fails first.
    const wrongDepth = await third.buildUnchecked({
      inputs: utxos,
      action: { type: "RefundRescue", params, link: chain.links[2]! },
      outputs: [{ address: instrumentSuccessor(third.scriptHash, params, chain.links[2]!), value: lovelace(12n * ADA) }],
    });
    await expect(signAndSubmit(s.wallets.third.client, wrongDepth.txCbor)).rejects.toThrow();

    // An early Release (OP-RELEASE needs DEF-AFTER creditUntil): every output
    // is right, only the validity range is not.
    const p = await cmd.pay(s, id, "4", {});
    const escrowUtxos = await third.escrowUtxos(p.escrow);
    const marker = markerToData(outRefOf(escrowUtxos[0]!));
    const early = await third.buildUnchecked({
      inputs: escrowUtxos,
      action: { type: "Release", escrow: p.escrow },
      validity: { to: BigInt(Date.now()) + 60_000n },
      outputs: [
        { address: p.escrow.merchantAddr, value: lovelace(4n * ADA - p.escrow.releaseFee), datum: marker },
        { address: p.escrow.treasuryAddr, value: lovelace(p.escrow.releaseFee), datum: marker },
        { address: instrumentAddress(third.scriptHash, escrowSuccessorParams(p.escrow)), value: lovelace(8n * ADA) },
      ],
    });
    await expect(signAndSubmit(s.wallets.third.client, early.txCbor)).rejects.toThrow();
    await cmd.refundEscrow(s, p.txHash, { as: "owner" });
  });

  it("changes the fees: propose, wait the apply delay, apply; new Pays record them", async () => {
    const before = (await s.readContract()!.settingsState())!.datum.current;
    const nextRelease = before.releaseFee === 1_500_000n ? 1_000_000n : 1_500_000n;
    await cmd.settingsPropose(s, { releaseFee: (Number(nextRelease) / 1e6).toString() });
    await cmd.settingsApply(s, { wait: true });
    const after = (await s.readContract()!.settingsState())!.datum;
    expect(after.current.releaseFee).toBe(nextRelease);
    expect(after.next).toBeUndefined();

    const id = `fees-${Date.now().toString(36)}`;
    await cmd.fund(s, "12", { id });
    const p = await cmd.pay(s, id, "3", {});
    expect(p.escrow.releaseFee).toBe(nextRelease);
    await cmd.refundEscrow(s, p.txHash, { as: "owner" });
  });
});
