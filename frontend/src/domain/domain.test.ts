import { blake2b256, canonical, HashChain, lovelace, MAX_UTXOS_PER_TX, NEAR_MAX_VALUE_SIZE, type OwnerSnapshot, toBytes, toHex, type TrackedPay } from "gcql";
import { describe, expect, it } from "vitest";

import { activePosition, cardLook, cardOfLink, type CardView, cardWarnings, deriveCards, nextWriteBatch, rescuesSafely, tagRefusal } from "./cards";
import { ada, formatAda, parseAda, pressKey } from "./money";
import { decodePayload, encodePayload, ndefRecords, paramsOf, payloadFromFragment, payloadFromNdef, payloadFromQr, PAYLOAD_LENGTH, qrText } from "./payload";
import { generateSecret, nonceOf, secretOf, suggestWords, walletChain, walletChainAsync, wordsOf } from "./secret";
import { afterFailure, isLocked, NO_LOCKOUT, openWithPasscode, sealWithPasscode } from "./vault";

describe("money", () => {
  it("parses ADA into lovelace without floats", () => {
    expect(parseAda("12")).toBe(12_000_000n);
    expect(parseAda("12.5")).toBe(12_500_000n);
    expect(parseAda("0.000001")).toBe(1n);
    expect(parseAda(".5")).toBe(500_000n);
    expect(parseAda("0.1")! + parseAda("0.2")!).toBe(300_000n);
    for (const bad of ["", ".", "1.2345678", "-1", "1e3", "abc"]) expect(parseAda(bad)).toBeUndefined();
  });
  it("formats with grouping and no trailing zeros", () => {
    expect(formatAda(1_234_500_000n)).toBe("1,234.5");
    expect(formatAda(0n)).toBe("0");
    expect(ada(1_000_001n)).toBe("1.000001 ₳");
    expect(formatAda(1_234_500_000n, "es")).toBe("1.234,5");
  });
  it("keypad keeps a valid amount", () => {
    const type = (keys: string[]) => keys.reduce(pressKey, "");
    expect(type(["0", "0", "5"])).toBe("5");
    expect(type([".", "5"])).toBe("0.5");
    expect(type(["1", ".", ".", "2"])).toBe("1.2");
    expect(type(["1", ".", "1", "2", "3", "4", "5", "6", "7"])).toBe("1.123456");
    expect(type(["1", "2", "back"])).toBe("1");
    expect(type(["1", "2", "clear"])).toBe("");
  });
});

describe("card payload", () => {
  const card = { netId: 0 as const, link: "ab".repeat(32), ver: 1n, cancelWindow: 3_600_000n, creditWindow: 86_400_000n };
  it("round-trips through bytes, QR text and NDEF records", () => {
    const bytes = encodePayload(card);
    expect(bytes.length).toBe(PAYLOAD_LENGTH);
    expect(decodePayload(bytes)).toEqual(card);
    const text = qrText("https://example.org/app/", card);
    expect(text.startsWith("https://example.org/app/?mode=charge#v1.")).toBe(true);
    expect(payloadFromQr(text)).toEqual(card);
    expect(payloadFromFragment(new URL(text).hash)).toEqual(card);
    const records = ndefRecords("https://example.org/app/", card);
    expect(records.map((r) => r.recordType)).toEqual(["url", "mime"]);
    expect(records[0]!.data).toBe("https://example.org/app/?mode=charge");
    const mime = records[1]!.data as Uint8Array;
    expect(payloadFromNdef([{ recordType: "url" }, { recordType: "mime", mediaType: "application/vnd.gccard.v1", data: new DataView(mime.buffer) }])).toEqual(card);
  });
  it("rejects anything else", () => {
    expect(decodePayload(new Uint8Array(50))).toBeUndefined();
    expect(payloadFromQr("https://example.org/app/?mode=charge")).toBeUndefined();
    expect(payloadFromFragment("#v2.AAAA")).toBeUndefined();
    expect(payloadFromNdef([{ recordType: "text" }])).toBeUndefined();
  });
  it("rebuilds the position parameters with lock = H(link) (DEF-DEPTH)", () => {
    expect(paramsOf(card).lock).toBe(toHex(blake2b256(toBytes(card.link))));
    expect(paramsOf(card).netId).toBe(0n);
  });
});

describe("secret and chain (R-OFF-10)", () => {
  it("derives the same chain off the main thread (or here without workers)", async () => {
    const secret = "ab".repeat(32);
    const async = await walletChainAsync(secret, 3, 0, 16);
    expect(async.links).toEqual(walletChain(secret, 3, 0, 16).links);
  });
  it("24 words round-trip and autocomplete", () => {
    const secret = generateSecret();
    const words = wordsOf(secret);
    expect(words).toHaveLength(24);
    expect(secretOf(words)).toBe(secret);
    expect(secretOf(words.slice(0, 23))).toBeUndefined();
    expect(secretOf([...words.slice(0, 23), words[0] === "abandon" ? "zoo" : "abandon"])).toBeUndefined();
    expect(suggestWords("aban")).toContain("abandon");
  });
  it("derives a distinct chain per wallet index, deterministically", () => {
    const secret = "11".repeat(32);
    expect(nonceOf(secret, 0)).toBe(nonceOf(secret, 0));
    expect(nonceOf(secret, 0)).not.toBe(nonceOf(secret, 1));
    const a = walletChain(secret, 0, 0, 8);
    expect(walletChain(secret, 0, 0, 8).links).toEqual(a.links);
    expect(walletChain(secret, 1, 0, 8).lock0).not.toBe(a.lock0);
    expect(walletChain(secret, 0, 1, 8).lock0).not.toBe(a.lock0);
    expect(toHex(blake2b256(toBytes(a.links[1]!)))).toBe(a.links[0]);
  });
});

describe("vault", () => {
  it("opens with the right passcode only", async () => {
    const sealed = await sealWithPasscode("secret-hex", "123456", 1000);
    expect(await openWithPasscode(sealed, "123456", 1000)).toBe("secret-hex");
    expect(await openWithPasscode(sealed, "654321", 1000)).toBeUndefined();
  });
  it("locks for 5 minutes every 5 wrong passcodes", () => {
    let l = NO_LOCKOUT;
    for (let i = 0; i < 4; i++) l = afterFailure(l, 0);
    expect(isLocked(l, 0)).toBe(false);
    l = afterFailure(l, 1000);
    expect(isLocked(l, 1000)).toBe(true);
    expect(isLocked(l, 1000 + 5 * 60_000)).toBe(false);
  });
});

describe("cards", () => {
  it("looks: active, upcoming, burned when empty, endangered while value or an alert remains", () => {
    const card = (state: CardView["state"], extra: Partial<CardView> = {}): CardView => ({ number: 2, position: 1, state, written: true, warnings: [], ...extra });
    expect(cardLook(card("active"))).toBe("active");
    expect(cardLook(card("paying"))).toBe("active");
    expect(cardLook(card("upcoming"))).toBe("upcoming");
    expect(cardLook(card("not-written", { written: false }))).toBe("upcoming");
    expect(cardLook(card("used", { balance: [] }))).toBe("burned");
    expect(cardLook(card("skipped"))).toBe("burned");
    expect(cardLook(card("used", { balance: lovelace(5_000_000n) }))).toBe("endangered");
    expect(cardLook(card("skipped", { balance: [], alert: { kind: "recover", position: 1, available: true } }))).toBe("endangered");
  });

  it("rescues forward only when the value lands at or after the active position", () => {
    const at = (position: number): CardView => ({ number: position + 1, position, state: "used", written: true, warnings: [] });
    // Active at position 9: a depth-2 move lands two positions ahead.
    expect(rescuesSafely(at(8), 9)).toBe(true); // lands at 10, after the active card
    expect(rescuesSafely(at(7), 9)).toBe(true); // lands on the active position
    expect(rescuesSafely(at(6), 9)).toBe(false); // lands at 8, a burned card
    expect(rescuesSafely(at(1), 9)).toBe(false);
  });


  const chain = new HashChain("22".repeat(32), 64);
  const base = { ver: 1n, netId: 0n, cancelWindow: 1n, creditWindow: 2n };
  const pos = (position: number, o: Partial<{ burned: boolean; history: string[]; utxos: { ref: { txHash: string; outputIndex: number }; value: ReturnType<typeof lovelace>; valueSize: number }[] }> = {}) => ({
    params: { ...base, lock: chain.links[position]! },
    position,
    burned: o.burned ?? false,
    history: o.history ?? [],
    utxos: o.utxos ?? [],
  });
  const utxo = (n: bigint) => ({ ref: { txHash: "aa".repeat(32), outputIndex: 0 }, value: lovelace(n), valueSize: 60 });
  const pay = (position: number, outcome: TrackedPay["outcome"], recognized = true) =>
    ({ txHash: `${position}`.padStart(64, "0"), params: { ...base, lock: chain.links[position]! }, link: chain.links[position + 1]!, escrow: {} as never, escrowRef: { txHash: "bb".repeat(32), outputIndex: 0 }, escrowValue: lovelace(9n), recognized, outcome }) as TrackedPay;
  const snap = (positions: ReturnType<typeof pos>[], pays: TrackedPay[] = [], actions: OwnerSnapshot["review"]["actions"] = []): OwnerSnapshot => ({ positions, pays, review: { actions, warnings: [] } });

  it("0 cards written: card 1 is active, and card 2 is shown to back up ahead", () => {
    const cards = deriveCards({ snapshot: snap([pos(0)]), chain, written: new Set() });
    expect(cards.map((c) => [c.number, c.state])).toEqual([[1, "active"], [2, "not-written"]]);
  });
  it("50 written, first funded: 1 active, 49 upcoming", () => {
    const cards = deriveCards({ snapshot: snap([pos(0, { history: ["t"], utxos: [utxo(5n)] })]), chain, written: new Set(Array.from({ length: 50 }, (_, i) => i + 1)) });
    expect(cards).toHaveLength(50);
    expect(cards[0]!.state).toBe("active");
    expect(cards[0]!.balance).toEqual(lovelace(5n));
    expect(cards.slice(1).every((c) => c.state === "upcoming")).toBe(true);
  });
  it("an open Pay keeps the card paying; once released, the next card is active and the first used", () => {
    const paying = snap([pos(0, { burned: true, history: ["a", "b"] }), pos(1)], [pay(0, "open")]);
    expect(activePosition(paying, chain)).toBe(0);
    expect(deriveCards({ snapshot: paying, chain, written: new Set([1, 2]) }).map((c) => c.state)).toEqual(["paying", "upcoming"]);
    const released = snap([pos(0, { burned: true, history: ["a", "b"] }), pos(1, { history: ["b"], utxos: [utxo(3n)] })], [pay(0, "released")]);
    expect(deriveCards({ snapshot: released, chain, written: new Set([1, 2, 3]) }).map((c) => c.state)).toEqual(["used", "active", "upcoming"]);
  });
  it("a payment that took the whole balance leaves the next card active and empty (0, not unread)", () => {
    // The scan stops before card 2: its address has no history.
    const spent = snap([pos(0, { burned: true, history: ["a", "b"] })], [pay(0, "released")]);
    const cards = deriveCards({ snapshot: spent, chain, written: new Set([1, 2]) });
    expect(cards.map((c) => c.state)).toEqual(["used", "active", "not-written"]);
    expect(cards[1]!.balance).toEqual([]);
    expect(cards[0]!.balance).toEqual([]);
  });
  it("an owner refund skips a card", () => {
    const refunded = snap([pos(0, { burned: true, history: ["a"] }), pos(1), pos(2, { history: ["r"], utxos: [utxo(3n)] })], [pay(0, "refunded")]);
    expect(deriveCards({ snapshot: refunded, chain, written: new Set([1, 2, 3, 4]) }).map((c) => c.state)).toEqual(["used", "skipped", "active", "upcoming"]);
  });
  it("flags an unrecognized Pay and value left at a used card", () => {
    const p = pay(0, "open", false);
    const s = snap([pos(0, { burned: true, history: ["a"], utxos: [utxo(2n)] })], [p], [{ kind: "refund-escrow", pay: p, phase: "cancelable", reason: "unrecognized" }]);
    const card = deriveCards({ snapshot: s, chain, written: new Set([1]) })[0]!;
    expect(card.alert).toEqual({ kind: "refund", pay: p, reason: "unrecognized" });
    expect(card.pending).toEqual(lovelace(9n));
  });
  it("R-OFF-18: flags the owner's own send whose destination card was burned since", () => {
    const p = { ...pay(0, "open", true), destinationBurned: true };
    const s = snap([pos(0, { burned: true, history: ["a"] })], [p], [{ kind: "refund-escrow", pay: p, phase: "cancelable", reason: "destination-burned" }]);
    const card = deriveCards({ snapshot: s, chain, written: new Set([1]) })[0]!;
    expect(card.alert).toEqual({ kind: "refund", pay: p, reason: "destination-burned" });
    // The card that sent is still paying; the alert is what puts the refund first.
    expect(card.state).toBe("paying");
  });
  it("warns only on what a terminal refuses (R-OFF-12): more deposits than one Pay spends and a value near maxValueSize", () => {
    expect(cardWarnings([utxo(5n)])).toEqual([]);
    // Several deposits are fine (R-OFF-12): only more than one transaction spends is a warning.
    expect(cardWarnings(Array.from({ length: MAX_UTXOS_PER_TX }, () => utxo(1n)))).toEqual([]);
    expect(cardWarnings(Array.from({ length: MAX_UTXOS_PER_TX + 1 }, () => utxo(1n)))).toEqual(["split"]);
    expect(cardWarnings([{ ...utxo(5n), valueSize: NEAR_MAX_VALUE_SIZE }])).toEqual(["large"]);
    const token: ReturnType<typeof lovelace> = canonical([...lovelace(5n), ["ab".repeat(28), [["746f6b", 1n]]]]);
    // Tokens never block a card: a Pay charges the amount and the rest, tokens included, goes to the next card.
    expect(cardWarnings([{ ...utxo(5n), value: token }])).toEqual([]);
    expect(deriveCards({ snapshot: snap([pos(0, { history: ["t"], utxos: [utxo(5n), utxo(1n)] })]), chain, written: new Set() })[0]!.warnings).toEqual([]);
    const card = deriveCards({ snapshot: snap([pos(0, { history: ["t"], utxos: Array.from({ length: MAX_UTXOS_PER_TX + 1 }, () => utxo(1n)) })]), chain, written: new Set() })[0]!;
    expect(card.warnings).toEqual(["split"]);
  });
  it("finds the next cards to write and the card of a link", () => {
    const released = snap([pos(0, { burned: true, history: ["a", "b"] }), pos(1, { history: ["b"], utxos: [utxo(3n)] })], [pay(0, "released")]);
    const cards = deriveCards({ snapshot: released, chain, written: new Set([1, 2]) });
    expect(nextWriteBatch(cards, new Set([1, 2]), 5)).toEqual({ first: 3, last: 7 });
    expect(nextWriteBatch(cards, new Set([1]), 5)).toEqual({ first: 2, last: 6 });
    expect(cardOfLink(chain, cards, chain.links[2]!)).toEqual({ number: 2, card: cards[1] });
    expect(cardOfLink(chain, cards, chain.links[9]!)).toEqual({ number: 9 });
    expect(cardOfLink(chain, cards, "33".repeat(32))).toBeUndefined();
  });
  it("refuses tags that hold a card still in use, and tags written earlier in the run", () => {
    // Card 1 used, card 2 active, cards 3+ to come.
    const released = snap([pos(0, { burned: true, history: ["a", "b"] }), pos(1, { history: ["b"], utxos: [utxo(3n)] })], [pay(0, "released")]);
    const cards = deriveCards({ snapshot: released, chain, written: new Set([1, 2]) });
    const wallet = { netId: 0 as const, chain, cards };
    const none = new Map<string, number>();
    const holding = (n: number, netId: 0 | 1 = 0) => ({ serial: "s", card: { netId, link: chain.links[n]! } });
    // Blank tags, foreign content, the same card and used cards may be overwritten.
    expect(tagRefusal({ serial: "s" }, 3, wallet, none)).toBeUndefined();
    expect(tagRefusal(holding(3), 3, wallet, none)).toBeUndefined();
    expect(tagRefusal(holding(1), 3, wallet, none)).toBeUndefined();
    // The active card and the ones to come are still needed.
    expect(tagRefusal(holding(2), 3, wallet, none)).toEqual({ reason: "in-use", number: 2 });
    expect(tagRefusal(holding(9), 3, wallet, none)).toEqual({ reason: "in-use", number: 9 });
    // Another wallet's (or network's) card is never overwritten.
    expect(tagRefusal({ serial: "s", card: { netId: 0, link: "33".repeat(32) } }, 3, wallet, none)).toEqual({ reason: "other-wallet" });
    expect(tagRefusal(holding(3, 1), 3, wallet, none)).toEqual({ reason: "other-wallet" });
    // A tag written earlier in this run is refused; the tag just written for this card is not.
    expect(tagRefusal({ serial: "s" }, 4, wallet, new Map([["s", 3]]))).toEqual({ reason: "written-now", number: 3 });
    expect(tagRefusal({ serial: "s" }, 3, wallet, new Map([["s", 3]]))).toBeUndefined();
  });
});
