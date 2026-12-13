import { mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { hashTimes } from "./core/hash.js";
import { DEV_WINDOWS } from "./core/protocol.js";
import { escrow, merchant } from "./core/fixtures.test-kit.js";
import { lovelace } from "./core/value.js";
import { Store } from "./store.js";

const fresh = (network: "devnet" | "preview" = "devnet", root = mkdtempSync(join(tmpdir(), "gcql-store-"))) => new Store(network, join(root, "data"), join(root, "deployments"));

describe("Store", () => {
  it("creates a 256-bit master secret once, readable only by its owner", () => {
    const s = fresh();
    const secret = s.masterSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(s.masterSecret()).toBe(secret);
    expect(statSync(join(s.dir, "secret.json")).mode & 0o777).toBe(0o600);
  });

  it("registers instruments with fresh nonces and rebuilds their chains deterministically (R-OFF-10)", () => {
    const s = fresh();
    const a = s.newInstrument({ scriptHash: "ab".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    const b = s.newInstrument({ scriptHash: "ab".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    expect(a.id).toBe("i1");
    expect(b.id).toBe("i2");
    expect(a.nonce).not.toBe(b.nonce);
    expect(s.chain(a).lock0).not.toBe(s.chain(b).lock0);
    expect(s.chain(s.instrument("i1")!).links).toEqual(s.chain(a).links);
    expect(a.position).toBe(0);
    s.moveInstrument("i1", 2);
    expect(s.instrument("i1")!.position).toBe(2);
    expect(() => s.moveInstrument("nope", 1)).toThrow(/Unknown instrument/);
    s.advance(a, s.params(a, 3));
    expect(s.instrument("i1")!.position).toBe(3);
    expect(() => s.advance(a, s.params(b, 1))).toThrow(/not in its chain/);
    expect(() => s.newInstrument({ scriptHash: "ab".repeat(28), id: "i1", ...DEV_WINDOWS, devWindows: true, netId: 0 })).toThrow(/already exists/);
  });

  it("records the gcql script hash of each instrument and lists them by deployment (R-OFF-06)", () => {
    const s = fresh();
    const a = s.newInstrument({ scriptHash: "ab".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    s.newInstrument({ scriptHash: "cd".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    expect(s.instrument(a.id)?.scriptHash).toBe("ab".repeat(28));
    expect(s.instrumentsOf("ab".repeat(28)).map((i) => i.id)).toEqual([a.id]);
    expect(s.instrumentsOf("ef".repeat(28))).toEqual([]);
  });

  it("derives the successor parameters of position i", () => {
    const s = fresh();
    const r = s.newInstrument({ scriptHash: "ab".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    const p0 = s.params(r);
    const p2 = s.params(r, 2);
    expect(hashTimes(p2.lock, 2)).toBe(p0.lock);
    expect({ ...p2, lock: p0.lock }).toEqual(p0);
  });

  it("stores Pays with E as its Plutus Data and closes them", () => {
    const s = fresh();
    const e = escrow();
    s.addPay({ txHash: "aa".repeat(32), escrow: e, escrowRef: { txHash: "aa".repeat(32), outputIndex: 0 }, by: "merchant", recognized: true, createdAt: "now", status: "open" });
    s.addPay({ txHash: "aa".repeat(32), escrow: e, escrowRef: { txHash: "aa".repeat(32), outputIndex: 0 }, by: "merchant", recognized: true, createdAt: "now", status: "open" });
    expect(s.pays()).toHaveLength(1);
    expect(s.pays()[0]!.escrow).toEqual(e);
    s.closePay("aa".repeat(32), "released", "bb".repeat(32));
    expect(s.pays()[0]).toMatchObject({ status: "released", closedBy: "bb".repeat(32) });
  });

  it("keeps the devnet deployment under .data and public ones under deployments/", () => {
    expect(fresh("devnet").deploymentPath).toMatch(/data\/devnet\/deployment\.json$/);
    expect(fresh("preview").deploymentPath).toMatch(/deployments\/preview\.json$/);
  });

  it("records the owner's approvals and resolves them to the chain's locks (R-OFF-16)", () => {
    const s = fresh();
    const a = s.newInstrument({ scriptHash: "ab".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    s.addApproval({ instrumentId: a.id, position: 1, merchant, maxLovelace: 5_000_000n, createdAt: "t" });
    s.addApproval({ instrumentId: "other", position: 0, merchant, maxLovelace: 1n, createdAt: "t" });
    expect(s.approvalsOf(a)).toEqual([{ lock: s.chain(a).links[1], merchant, maxAmount: lovelace(5_000_000n) }]);
  });

  it("two runs sharing the state never overwrite each other's writes (a following monitor)", () => {
    const root = mkdtempSync(join(tmpdir(), "gcql-store-"));
    const monitor = fresh("devnet", root);
    const cli = fresh("devnet", root);
    const a = cli.newInstrument({ scriptHash: "ab".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    expect(monitor.instruments().map((i) => i.id)).toEqual(["i1"]);
    // The monitor's cache is stale; its next write still keeps the other run's records.
    cli.addApproval({ instrumentId: a.id, position: 0, merchant, maxLovelace: 1n, createdAt: "t" });
    monitor.moveInstrument(a.id, 2);
    monitor.refresh();
    expect(monitor.approvals()).toHaveLength(1);
    expect(monitor.instrument(a.id)!.position).toBe(2);
  });

  it("waits for the state lock, and takes over one left by a crashed run", () => {
    const s = fresh();
    s.newInstrument({ scriptHash: "ab".repeat(28), ...DEV_WINDOWS, devWindows: true, netId: 0, length: 8 });
    const lock = join(s.dir, "state.lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    s.moveInstrument("i1", 1);
    expect(s.instrument("i1")!.position).toBe(1);
  });
});
