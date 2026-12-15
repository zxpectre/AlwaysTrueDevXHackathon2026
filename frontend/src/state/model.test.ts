import { describe, expect, it } from "vitest";

import { fromJson, toJson } from "../domain/storage";
import { lovelace } from "gcql";

import { type Activity, type CardWallet, chargesOf, initialState, mediumOf, migrate, type MerchantPayment, reducer, sendsOf, unconfirmedFor, waitingRuns } from "./model";

const wallet = (id: string, archived = false): CardWallet => ({
  id,
  name: id,
  index: 0,
  cancelWindow: 3_600_000n,
  creditWindow: 86_400_000n,
  preset: "standard",
  written: [],
  approvals: [],
  archived,
  createdAt: 1,
});

describe("app state", () => {
  it("records a send's approval once, however many times it is reported", () => {
    const merchant = { payment: { type: "key" as const, hash: "ab".repeat(28) } };
    const approval = { lock: "cd".repeat(32), merchant, maxAmount: lovelace(5_000_000n) };
    let s = reducer(initialState("en", 1), { type: "wallet/add", wallet: wallet("a") });
    s = reducer(s, { type: "wallet/approve", id: "a", approval });
    s = reducer(s, { type: "wallet/approve", id: "a", approval });
    expect(s.wallets[0]!.approvals).toEqual([approval]);
  });

  it("keeps the terminal's charges apart from the owner's sends", () => {
    const base = { escrowRef: { txHash: "00".repeat(32), outputIndex: 0 }, status: "sent" as const, submittedAt: 1 } as const;
    const charge = { ...base, txHash: "01".repeat(32), readId: "r1" } as unknown as MerchantPayment;
    const send = { ...base, txHash: "02".repeat(32), readId: "send:x", walletId: "a" } as unknown as MerchantPayment;
    const other = { ...base, txHash: "03".repeat(32), readId: "send:y", walletId: "b" } as unknown as MerchantPayment;
    const state = { payments: [charge, send, other] };
    expect(chargesOf(state)).toEqual([charge]);
    expect(sendsOf(state, "a")).toEqual([send]);
  });


  const start = initialState("en", 1);

  it("adds, selects and removes wallets", () => {
    let s = reducer(start, { type: "wallet/add", wallet: wallet("a") });
    s = reducer(s, { type: "wallet/add", wallet: wallet("b") });
    expect(s.currentWalletId).toBe("b");
    s = reducer(s, { type: "wallet/remove", id: "b" });
    expect(s.currentWalletId).toBe("a");
    s = reducer(s, { type: "wallet/remove", id: "a" });
    expect(s.currentWalletId).toBeUndefined();
  });

  it("keeps the written cards sorted and unique", () => {
    let s = reducer(start, { type: "wallet/add", wallet: wallet("a") });
    for (const card of [3, 1, 3, 2]) s = reducer(s, { type: "wallet/written", id: "a", card, written: true });
    s = reducer(s, { type: "wallet/written", id: "a", card: 2, written: false });
    expect(s.wallets[0]!.written).toEqual([1, 3]);
  });

  it("records a charge once per card read (idempotent retry)", () => {
    const p = { txHash: "aa", readId: "r1", status: "sent" } as unknown as MerchantPayment;
    let s = reducer(start, { type: "payment/add", payment: p });
    s = reducer(s, { type: "payment/add", payment: { ...p, txHash: "bb" } });
    expect(s.payments).toHaveLength(1);
    s = reducer(s, { type: "payment/update", txHash: "aa", patch: { status: "collected" } });
    expect(s.payments[0]!.status).toBe("collected");
  });

  it("survives a JSON round trip and rejects another version", () => {
    const s = reducer(start, { type: "wallet/add", wallet: wallet("a") });
    const back = fromJson(toJson(s));
    expect(back).toEqual(s);
    expect(migrate(back)).toEqual(s);
    expect(migrate({ ...s, version: 999 })).toBeUndefined();
    expect(migrate(null)).toBeUndefined();
  });

  it("keeps a version 1 state but its browser-extension wallet links", () => {
    const s = reducer(start, { type: "wallet/add", wallet: wallet("a") });
    const { runs: _runs, ...v1 } = { ...s, version: 1, funding: { providerId: "x", name: "X", address: "addr_test1" } };
    const migrated = migrate(v1)!;
    expect(migrated.version).toBe(s.version);
    expect(migrated.wallets).toEqual(s.wallets);
    expect(migrated.runs).toEqual([]);
    expect(migrated.external).toBeUndefined();
    expect(migrated.prefs.bulk).toBe(false);
  });

  it("keeps a version 2 payout wallet (else its funding wallet) as the one external wallet", () => {
    const s = reducer(start, { type: "wallet/add", wallet: wallet("a") });
    const link = (address: string) => ({ address, paymentKeyHash: "ab", connectedAt: 1 });
    const v2 = { ...s, version: 2, funding: link("addr_test1fund"), payout: link("addr_test1pay"), prefs: { ...s.prefs, showErase: true } };
    const migrated = migrate(v2)!;
    expect(migrated.version).toBe(s.version);
    expect(migrated.external?.address).toBe("addr_test1pay");
    expect(migrated).not.toHaveProperty("funding");
    expect(migrated).not.toHaveProperty("payout");
    expect(migrated.prefs).not.toHaveProperty("showErase");
    expect(migrate({ ...v2, prefs: { ...v2.prefs, serviceFee: "add" } })!.prefs).not.toHaveProperty("serviceFee");
    expect(migrated.wallets).toEqual(s.wallets);
    const { payout: _p, ...fundingOnly } = v2;
    expect(migrate(fundingOnly)!.external?.address).toBe("addr_test1fund");
  });

  it("a settlement the network never took frees its payment; a confirmed one keeps it", () => {
    const p = { txHash: "aa", readId: "r1", status: "available" } as unknown as MerchantPayment;
    const collect = (txHash: string): Activity => ({ txHash, type: "collect", amount: 1n, at: 1, status: "submitted" });
    let s = reducer(start, { type: "payment/add", payment: p });
    s = reducer(s, { type: "activity/add", activity: collect("c1") });
    s = reducer(s, { type: "payment/update", txHash: "aa", patch: { closingTx: "c1" } });
    s = reducer(s, { type: "activity/status", txHash: "c1", status: "confirmed" });
    expect(s.payments[0]!.closingTx).toBe("c1");
    s = reducer(s, { type: "activity/add", activity: collect("c2") });
    s = reducer(s, { type: "payment/update", txHash: "aa", patch: { closingTx: "c2" } });
    s = reducer(s, { type: "activity/status", txHash: "c2", status: "failed" });
    expect(s.payments[0]).not.toHaveProperty("closingTx");
    expect(s.activity.find((a) => a.txHash === "c2")!.status).toBe("failed");
  });

  it("lists a wallet's unconfirmed transactions and the runs still waiting for the wallet", () => {
    const a = (txHash: string, walletId: string, status: Activity["status"]): Activity => ({ txHash, walletId, type: "fund", amount: 1n, at: 1, status });
    const s = { activity: [a("1", "w", "submitted"), a("2", "w", "confirmed"), a("3", "x", "submitted")] };
    expect(unconfirmedFor(s, "w").map((x) => x.txHash)).toEqual(["1"]);
    const run = (runId: string, status: "launched" | "done", expiresAt: number) => ({ runId, intent: "fund" as const, key: runId, createdAt: 0, expiresAt, status, effect: { kind: "prepare" as const } });
    expect(waitingRuns({ runs: [run("a", "launched", 10), run("b", "launched", 1), run("c", "done", 10)] }, 5).map((r) => r.runId)).toEqual(["a"]);
  });

  it("records runs once and updates their status", () => {
    const run = { runId: "r", intent: "pay" as const, key: "pay:x", createdAt: 1, expiresAt: 2, status: "launched" as const, effect: { kind: "prepare" as const } };
    let s = reducer(start, { type: "run/add", run });
    s = reducer(s, { type: "run/add", run });
    expect(s.runs).toHaveLength(1);
    s = reducer(s, { type: "run/update", runId: "r", patch: { status: "done", txHash: "ab" } });
    expect(s.runs[0]).toMatchObject({ status: "done", txHash: "ab" });
    s = reducer(s, { type: "wallet/add", wallet: wallet("a") });
    s = reducer(s, { type: "linked", wallet: { address: "addr_test1", paymentKeyHash: "ab", connectedAt: 1 } });
    expect(s.external?.address).toBe("addr_test1");
    // Disconnecting the external wallet never touches the card wallets.
    s = reducer(s, { type: "linked", wallet: undefined });
    expect(s).not.toHaveProperty("external");
    expect(s.wallets.map((w) => w.id)).toEqual(["a"]);
  });

  it("carries cards on NFC only where the browser writes tags", () => {
    expect(mediumOf({}, true)).toBe("nfc");
    expect(mediumOf({ medium: "qr" }, true)).toBe("qr");
    expect(mediumOf({}, false)).toBe("qr");
    expect(mediumOf({ medium: "nfc" }, false)).toBe("qr");
  });
});
