import { describe, expect, it } from "vitest";

import { fromJson, toJson } from "../domain/storage";
import { type CardWallet, initialState, migrate, type MerchantPayment, reducer } from "./model";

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
    expect(migrated.funding).toBeUndefined();
  });

  it("records runs once and updates their status", () => {
    const run = { runId: "r", intent: "pay" as const, key: "pay:x", createdAt: 1, expiresAt: 2, status: "launched" as const, effect: { kind: "prepare" as const } };
    let s = reducer(start, { type: "run/add", run });
    s = reducer(s, { type: "run/add", run });
    expect(s.runs).toHaveLength(1);
    s = reducer(s, { type: "run/update", runId: "r", patch: { status: "done", txHash: "ab" } });
    expect(s.runs[0]).toMatchObject({ status: "done", txHash: "ab" });
    s = reducer(s, { type: "linked", role: "payout", wallet: { address: "addr_test1", paymentKeyHash: "ab", connectedAt: 1 } });
    expect(s.payout?.address).toBe("addr_test1");
  });
});
