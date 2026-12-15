import { lovelace, ProtocolError } from "gcql";
import { describe, expect, it } from "vitest";

import { initialState, migrate, type Notice, reducer as reduce } from "../state/model";
import { dueNotices, type WalletScan } from "./monitor";
import { userError } from "./ops";
import { priceSplit } from "./terminal";

describe("charge amounts", () => {
  it("adds the service fee to the price by default, or deducts it", () => {
    // The customer pays the price; the service fee comes out of what the merchant receives.
    expect(priceSplit(10_000_000n, 1_000_000n)).toEqual({ total: 10_000_000n, receive: 9_000_000n, fee: 1_000_000n });
    // A price that does not cover the fee leaves the merchant nothing: Charge stays disabled.
    expect(priceSplit(1_000_000n, 1_000_000n).receive).toBe(0n);
    expect(priceSplit(500_000n, 1_000_000n).receive).toBeLessThan(0n);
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

  it("tells the owner's own sends apart, so they never read as a payment to refund", () => {
    const s = scan([pay("aa", true, NOW + 3_600_000), pay("bb", false, NOW + 3_600_000)]);
    expect(dueNotices(s, new Set(), NOW).map((n) => [n.key, n.recognized])).toEqual([
      ["paid:aa", true],
      ["paid:bb", false],
    ]);
  });

  it("reminds 10 minutes before the free refund ends, only for unrecognized payments", () => {
    const s = scan([pay("aa", false, NOW + 5 * 60_000), pay("bb", true, NOW + 5 * 60_000), pay("cc", false, NOW - 1)]);
    const keys = dueNotices(s, new Set(["paid:aa", "paid:bb", "paid:cc"]), NOW).map((n) => n.key);
    expect(keys).toEqual(["reminder:aa"]);
  });
});

describe("R-OFF-18 and value at a used card", () => {
  const NOW = 1_000_000;
  const open = (txHash: string, recognized: boolean, destinationBurned: boolean) => ({ txHash, recognized, destinationBurned, outcome: "open", escrow: { amount: lovelace(7_000_000n), cancelUntil: BigInt(NOW + 3_600_000), creditUntil: BigInt(NOW + 7_200_000) } });

  it("notifies once when an open send's destination card is burned, even when the send is the owner's own", () => {
    const s = { cards: [{ number: 3, position: 2, pay: open("aa", true, true) }] } as unknown as WalletScan;
    const due = dueNotices(s, new Set(["paid:aa"]), NOW);
    expect(due.map((n) => [n.key, n.kind, n.card, n.amount, n.until])).toEqual([["destination-burned:aa", "destination-burned", 3, 7_000_000n, BigInt(NOW + 7_200_000)]]);
    expect(dueNotices(s, new Set(["paid:aa", "destination-burned:aa"]), NOW)).toEqual([]);
    // Not burned: nothing beyond the payment itself.
    expect(dueNotices({ cards: [{ number: 3, position: 2, pay: open("bb", true, false) }] } as unknown as WalletScan, new Set(["paid:bb"]), NOW)).toEqual([]);
  });

  it("notifies value that reached a used card, per wallet and amount", () => {
    const card = { number: 2, position: 1, balance: lovelace(4_000_000n), alert: { kind: "recover", position: 1, available: true } };
    const s = { cards: [card] } as unknown as WalletScan;
    const [n] = dueNotices(s, new Set(), NOW, "w1");
    expect(n).toMatchObject({ key: "value:w1:1:4000000", kind: "value-at-burned", card: 2, amount: 4_000_000n });
    // Another wallet with the same card number is another notice.
    expect(dueNotices(s, new Set([n!.key]), NOW, "w2").map((x) => x.key)).toEqual(["value:w2:1:4000000"]);
  });
});

describe("notifications inbox", () => {
  const base = initialState("en", 3);
  const notice = (key: string): Notice => ({ key, kind: "destination-burned", walletId: "w", card: 1, amount: 1n, at: 1, read: false });

  it("adds each notice once, newest first, and marks it notified", () => {
    let s = reduce(base, { type: "inbox/add", notice: notice("a") });
    s = reduce(s, { type: "inbox/add", notice: notice("b") });
    s = reduce(s, { type: "inbox/add", notice: notice("a") });
    expect(s.inbox.map((n) => n.key)).toEqual(["b", "a"]);
    expect(s.notified).toEqual(["a", "b"]);
    s = reduce(s, { type: "inbox/read" });
    expect(s.inbox.every((n) => n.read)).toBe(true);
    expect(reduce(s, { type: "inbox/clear" }).inbox).toEqual([]);
  });

  it("a stored state without an inbox gets an empty one; a stored Collect all run becomes a batch", () => {
    const { inbox: _inbox, ...old } = base;
    const run = { runId: "r", intent: "releaseAll", key: "k", createdAt: 0, expiresAt: 1, status: "launched", effect: { kind: "collectAll", items: [{ closes: "aa", amount: 3n }] } };
    const migrated = migrate({ ...old, runs: [run] });
    expect(migrated?.inbox).toEqual([]);
    expect(migrated?.runs[0]?.effect).toEqual({ kind: "batch", items: [{ kind: "activity", type: "collect", amount: 3n, closes: "aa" }] });
  });
});

describe("error messages", () => {
  it("maps failures to one line for the user", () => {
    expect(userError(new Error("The user rejected the request"))).toBe("error.walletRefused");
    expect(userError(new Error("No more available inputs to cover transaction collateral"))).toBe("error.insufficient");
    expect(userError(new ProtocolError("R-INP-02", "no balance at this card"))).toBe("error.source");
    expect(userError(new ProtocolError("R-PAY-02", "the payment exceeds the card balance"))).toBe("error.generic");
    expect(userError(new Error("Insufficient funds for coin selection"))).toBe("error.insufficient");
    expect(userError(new Error("User declined to sign"))).toBe("error.walletRefused");
    expect(userError(new Error("boom"))).toBe("error.generic");
    expect(userError(new ProtocolError("R-TIME-01", "validity must end before cancelUntil"))).toBe("error.expired");
    expect(userError(new ProtocolError("R-OFF-07", "too many deposits"))).toBe("error.tooManyDeposits");
    expect(userError(new ProtocolError("R-PAY-05", "this card address could never be spent"))).toBe("send.badAddress");
  });
});

describe("printable codes", () => {
  it("lays out one code per item with its caption, nested at its own position", async () => {
    const { codesSvg } = await import("./qrImage");
    const svg = codesSvg([{ text: "a", caption: "GC Card · 1" }, { text: "b", caption: "GC Card · 2" }, { text: "c", caption: "GC Card · 3" }, { text: "d", caption: "GC Card · 4" }], 3);
    expect(svg.startsWith("<svg xmlns")).toBe(true);
    expect(svg.match(/<svg x="/g)).toHaveLength(4);
    for (const n of [1, 2, 3, 4]) expect(svg).toContain(`GC Card · ${n}</text>`);
    // Two rows: the fourth code starts the second row at the left margin.
    expect(svg).toContain('<svg x="60" y="784"');
  });

  it("prints 12 codes per page, keeping the full page size when fewer remain", async () => {
    const { sheetPages } = await import("./qrImage");
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `c${i}`, caption: `GC Card · ${i + 1}` }));
    const size = (svg: string) => svg.match(/viewBox="0 0 (\d+) (\d+)"/)!.slice(1).join("x");
    expect(sheetPages([])).toEqual([]);
    const one = sheetPages(items(1));
    expect(one).toHaveLength(1);
    expect(one[0]!.match(/<svg x="/g)).toHaveLength(1);
    const full = sheetPages(items(12));
    expect(full).toHaveLength(1);
    expect(full[0]!.match(/<svg x="/g)).toHaveLength(12);
    // A short page has the same geometry as a full one, so every code prints at the same size.
    expect(size(one[0]!)).toBe(size(full[0]!));
    const pages = sheetPages(items(25));
    expect(pages.map((p) => p.match(/<svg x="/g)!.length)).toEqual([12, 12, 1]);
    expect(pages[2]).toContain("GC Card · 25</text>");
    expect(new Set(pages.map(size)).size).toBe(1);
  });
});

describe("zip of card images", () => {
  it("computes the standard CRC-32", async () => {
    const { crc32 } = await import("./zip");
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("stores each file whole, with a central directory that points back to it", async () => {
    const { zipStore } = await import("./zip");
    const files = [
      { name: "gc-card-3.png", data: new Uint8Array([1, 2, 3]) },
      { name: "gc-card-4.png", data: new Uint8Array([4, 5]) },
    ];
    const bytes = new Uint8Array(await zipStore(files).arrayBuffer());
    const view = new DataView(bytes.buffer);
    const end = bytes.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(2);
    let at = view.getUint32(end + 16, true);
    for (const file of files) {
      expect(view.getUint32(at, true)).toBe(0x02014b50);
      const nameLength = view.getUint16(at + 28, true);
      expect(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))).toBe(file.name);
      const local = view.getUint32(at + 42, true);
      expect(view.getUint32(local, true)).toBe(0x04034b50);
      const dataAt = local + 30 + view.getUint16(local + 26, true);
      expect([...bytes.subarray(dataAt, dataAt + view.getUint32(local + 18, true))]).toEqual([...file.data]);
      at += 46 + nameLength;
    }
  });
});
