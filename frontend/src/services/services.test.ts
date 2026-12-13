import { lovelace, ProtocolError } from "gcql";
import { describe, expect, it } from "vitest";

import { WalletError } from "../wallet/types";
import { dueNotices, type WalletScan } from "./monitor";
import { userError } from "./ops";
import { priceSplit } from "./terminal";

describe("charge amounts", () => {
  it("adds the service fee to the price by default, or deducts it", () => {
    expect(priceSplit(10_000_000n, 1_000_000n, "add")).toEqual({ total: 11_000_000n, receive: 10_000_000n, fee: 1_000_000n });
    expect(priceSplit(10_000_000n, 1_000_000n, "deduct")).toEqual({ total: 10_000_000n, receive: 9_000_000n, fee: 1_000_000n });
  });
});

describe("owner notices", () => {
  const NOW = 1_000_000;
  const pay = (txHash: string, recognized: boolean, cancelUntil: number, outcome = "open") => ({
    txHash,
    recognized,
    outcome,
    escrow: { amount: lovelace(12_000_000n), cancelUntil: BigInt(cancelUntil), creditUntil: BigInt(cancelUntil + 60_000) },
  });
  const scan = (pays: ReturnType<typeof pay>[]) => ({ cards: pays.map((p, i) => ({ number: i + 1, pay: p })) }) as unknown as WalletScan;

  it("notifies each new payment once", () => {
    const s = scan([pay("aa", false, NOW + 3_600_000), pay("bb", true, NOW + 3_600_000, "released")]);
    expect(dueNotices(s, new Set(), NOW).map((n) => [n.key, n.card, n.amount])).toEqual([["paid:aa", 1, 12_000_000n]]);
    expect(dueNotices(s, new Set(["paid:aa"]), NOW)).toEqual([]);
  });

  it("reminds 10 minutes before the free refund ends, only for unrecognized payments", () => {
    const s = scan([pay("aa", false, NOW + 5 * 60_000), pay("bb", true, NOW + 5 * 60_000), pay("cc", false, NOW - 1)]);
    const keys = dueNotices(s, new Set(["paid:aa", "paid:bb", "paid:cc"]), NOW).map((n) => n.key);
    expect(keys).toEqual(["reminder:aa"]);
  });
});

describe("error messages", () => {
  it("maps failures to one line for the user", () => {
    expect(userError(new WalletError("refused", "x"))).toBe("error.walletRefused");
    expect(userError(new WalletError("wrong-network", "x"))).toBe("connect.wrongNetwork");
    expect(userError(new Error("Insufficient funds for coin selection"))).toBe("error.insufficient");
    expect(userError(new Error("User declined to sign"))).toBe("error.walletRefused");
    expect(userError(new Error("boom"))).toBe("error.generic");
    expect(userError(new ProtocolError("R-TIME-01", "validity must end before cancelUntil"))).toBe("error.expired");
  });
});
