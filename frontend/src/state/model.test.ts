import { describe, expect, it } from "vitest";

import { fromJson, toJson } from "../domain/storage";
import { type CardWallet, initialState, isCompatible, type MerchantPayment, reducer } from "./model";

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
    expect(isCompatible(back)).toBe(true);
    expect(isCompatible({ ...s, version: 999 })).toBe(false);
  });
});
