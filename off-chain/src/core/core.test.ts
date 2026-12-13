// Unit tests of the browser-safe core: constants, chain derivation, values,
// addresses, codec round trips, time alignment and the marker. Each rejection
// sits next to a positive control that differs from it in one input.
import { describe, expect, it } from "vitest";

import {
  escrowSuccessor,
  fromBech32,
  instrumentAddress,
  instrumentSuccessor,
  isProtocolAddress,
  isWellFormed,
  paramsHash,
  toBech32,
  withLock,
} from "./address.js";
import { HashChain, deriveSeed, hasDepth, isLink, newMasterSecret, newNonce } from "./chain.js";
import { actionFromData, actionToData, dataFromCbor, serialiseDataHex, settingsDatumFromData, settingsDatumToData } from "./codec.js";
import { escrow, instrument, merchant, SCRIPT, TOKEN_POLICY, treasury, x0, x1, x2 } from "./fixtures.test-kit.js";
import { balance, compareOutRef, marker } from "./inputs.js";
import * as P from "./protocol.js";
import { escrowPhase, floorToSlot, lowerBoundAfter, msToNextPhase, slotToPosix, upperBoundBefore, type SlotTiming } from "./time.js";
import type { Action } from "./types.js";
import { add, canonical, fromAssets, isCanonical, isWithin, lovelace, lovelaceOf, matches, subtract, toAssets } from "./value.js";

describe("protocol constants (pinned to PROTOCOL.md literals)", () => {
  it("fees", () => {
    expect(P.MIN_RELEASE_FEE).toBe(1_000_000n); // PARAM-MIN-RELEASE-FEE
    expect(P.MIN_SWEEP_FEE).toBe(0n); // R-PAY-04
    expect(P.FALLBACK_RELEASE_FEE).toBe(2_000_000n); // PARAM-FALLBACK-RELEASE-FEE
    expect(P.INITIAL_SWEEP_FEE).toBe(1_000_000n); // PARAM-FALLBACK-SWEEP-FEE text
    expect(P.FALLBACK_SWEEP_FEE).toBe(2_000_000n);
    expect(P.FALLBACK_SWEEP_FEE).toBe(2n * P.INITIAL_SWEEP_FEE);
  });
  it("links and depths (DEF-LINK, R-LINK-01, R-AUTH-03)", () => {
    expect(P.LINK_LENGTH).toBe(32);
    expect(P.DEPTH).toEqual({ pay: 1, refundRescue: 1, refundOwner: 2, escrowRefundOwner: 1 });
  });
  it("off-chain limits (R-OFF-02, R-OFF-10, R-OFF-11)", () => {
    expect(P.MIN_CREDIT_WINDOW_MS).toBe(3_600_000n);
    expect(P.MIN_WINDOW_GAP_MS).toBe(1_800_000n);
    expect(P.MAX_VALUE_SIZE).toBe(5000);
    expect(P.MIN_MASTER_SECRET_BYTES).toBe(16);
    expect(P.DEFAULT_WINDOWS.creditWindow - P.DEFAULT_WINDOWS.cancelWindow).toBe(P.MIN_WINDOW_GAP_MS);
  });
});

describe("chain derivation (R-OFF-10)", () => {
  const base = { masterSecret: "11".repeat(32), instrumentId: "demo", nonce: "22".repeat(16), netId: 0 };

  it("is deterministic and 32 bytes", () => {
    expect(deriveSeed(base)).toBe(deriveSeed(base));
    expect(isLink(deriveSeed(base))).toBe(true);
  });
  it("changes with every input (new nonce ⇒ new chain)", () => {
    const seed = deriveSeed(base);
    expect(deriveSeed({ ...base, nonce: "23".repeat(16) })).not.toBe(seed);
    expect(deriveSeed({ ...base, netId: 1 })).not.toBe(seed);
    expect(deriveSeed({ ...base, instrumentId: "demo2" })).not.toBe(seed);
    expect(deriveSeed({ ...base, masterSecret: "12".repeat(32) })).not.toBe(seed);
  });
  it("rejects a master secret below 128 bits, accepts exactly 128", () => {
    expect(() => deriveSeed({ ...base, masterSecret: "11".repeat(15) })).toThrow(/128 bits/);
    expect(() => deriveSeed({ ...base, masterSecret: "11".repeat(16) })).not.toThrow();
  });
  it("rejects a nonce that is not 16 bytes and a netId other than 0 or 1", () => {
    expect(() => deriveSeed({ ...base, nonce: "22".repeat(15) })).toThrow(/nonce/);
    expect(() => deriveSeed({ ...base, netId: 2 })).toThrow(/netId/);
  });
  it("random secrets and nonces have the right sizes and differ", () => {
    expect(newMasterSecret()).toHaveLength(64);
    expect(newNonce()).toHaveLength(32);
    expect(newNonce()).not.toBe(newNonce());
  });
  it("HashChain.fromLinks keeps links derived elsewhere and checks their shape", () => {
    const chain = HashChain.fromInput(base, 8);
    const copy = HashChain.fromLinks([...chain.links]);
    expect(copy).toBeInstanceOf(HashChain);
    expect(copy.links).toEqual(chain.links);
    expect(copy.length).toBe(8);
    expect(copy.lock0).toBe(chain.lock0);
    expect(copy.linkFor(chain.links[3]!, 2)).toBe(chain.links[5]);
    expect(() => HashChain.fromLinks(chain.links.slice(0, 2))).toThrow(RangeError);
    expect(() => HashChain.fromLinks([...chain.links.slice(0, 4), "zz"])).toThrow(RangeError);
  });
  it("HashChain: x_(i-1) = H(x_i), lock is x_0, links move up by depth", () => {
    const chain = HashChain.fromInput(base, 8);
    expect(chain.links).toHaveLength(9);
    for (let i = 1; i <= 8; i++) expect(hasDepth(chain.links[i]!, chain.links[i - 1]!, 1)).toBe(true);
    expect(chain.linkFor(chain.lock0, 2)).toBe(chain.links[2]);
    expect(chain.remaining(chain.links[6]!)).toBe(2);
    expect(() => chain.linkFor("ff".repeat(32), 1)).toThrow(/not in the owner's chain/);
  });
  it("R-LINK-01: a link of the wrong length never has a depth", () => {
    expect(hasDepth(x1, x0, 1)).toBe(true);
    expect(hasDepth(x1.slice(0, 62), x0, 1)).toBe(false);
    expect(hasDepth(x1 + "00", x0, 1)).toBe(false);
  });
});

describe("values (R-PAY-01 canonical form, DEF-VALUE-MATCH)", () => {
  const tok = (q: bigint) => [TOKEN_POLICY, [["746f6b", q]]] as const;

  it("canonical merges, sorts and drops zeros", () => {
    const messy = [tok(2n), ["", [["", 5n]]], tok(3n), [TOKEN_POLICY, [["00", 0n]]]] as const;
    expect(canonical(messy)).toEqual([["", [["", 5n]]], tok(5n)]);
    expect(isCanonical(canonical(messy))).toBe(true);
  });
  it("isCanonical rejects unsorted, repeated, empty and zero entries", () => {
    expect(isCanonical([["", [["", 1n]]], tok(1n)])).toBe(true);
    expect(isCanonical([tok(1n), ["", [["", 1n]]]])).toBe(false);
    expect(isCanonical([tok(1n), tok(1n)])).toBe(false);
    expect(isCanonical([[TOKEN_POLICY, []]])).toBe(false);
    expect(isCanonical([tok(0n)])).toBe(false);
  });
  it("isWithin: canonical, non-negative and not above the balance", () => {
    const bal = add(lovelace(10n), [tok(5n)]);
    expect(isWithin(add(lovelace(10n), [tok(5n)]), bal)).toBe(true);
    expect(isWithin(lovelace(11n), bal)).toBe(false);
    expect(isWithin([tok(-1n)], bal)).toBe(false);
    expect(isWithin([tok(1n), ["", [["", 1n]]]], bal)).toBe(false);
    expect(isWithin([], bal)).toBe(true);
  });
  it("arithmetic and DEF-VALUE-MATCH", () => {
    const owed = add(lovelace(3n), [tok(2n)]);
    expect(subtract(add(owed, lovelace(1n)), owed)).toEqual(lovelace(1n));
    expect(matches(add(owed, lovelace(5n)), owed)).toBe(true);
    expect(matches(lovelace(3n), owed)).toBe(false);
    expect(matches(add(owed, [tok(1n)]), owed)).toBe(false);
    expect(matches(add(lovelace(2n), [tok(2n)]), owed)).toBe(false);
    expect(lovelaceOf(owed)).toBe(3n);
  });
  it("round-trips through Evolution Assets", () => {
    const value = add(lovelace(7_000_000n), [tok(9n)]);
    expect(fromAssets(toAssets(value))).toEqual(value);
  });
});

describe("addresses (R-ADDR-01 … R-ADDR-05)", () => {
  it("instrument and escrow parameters never hash alike (R-ADDR-02)", () => {
    expect(paramsHash({ kind: "instrument", params: instrument })).not.toBe(paramsHash({ kind: "escrow", params: escrow() }));
  });
  it("R-ADDR-04: an instrument successor replaces the lock with the link", () => {
    expect(instrumentSuccessor(SCRIPT, instrument, x2)).toEqual(instrumentAddress(SCRIPT, withLock(instrument, x2)));
  });
  it("R-ADDR-05: an escrow successor uses succParams, with the link if one is revealed", () => {
    const e = escrow();
    expect(escrowSuccessor(SCRIPT, e)).toEqual(instrumentAddress(SCRIPT, e.succParams));
    expect(escrowSuccessor(SCRIPT, e, x2)).toEqual(instrumentAddress(SCRIPT, withLock(e.succParams, x2)));
  });
  it("well formed and protocol address checks", () => {
    expect(isWellFormed(merchant)).toBe(true);
    expect(isWellFormed({ payment: { type: "key", hash: "d3".repeat(27) } })).toBe(false);
    expect(isWellFormed({ ...merchant, stake: { type: "key", hash: "f7".repeat(29) } })).toBe(false);
    expect(isProtocolAddress(instrumentAddress(SCRIPT, instrument), SCRIPT)).toBe(true);
    expect(isProtocolAddress(treasury, SCRIPT)).toBe(false);
  });
  it("bech32 round trip", () => {
    const a = instrumentAddress(SCRIPT, instrument);
    expect(fromBech32(toBech32(a, 0))).toEqual(a);
    expect(fromBech32(toBech32(merchant, 1))).toEqual(merchant);
  });
});

describe("codec round trips", () => {
  const e = escrow();
  const actions: Action[] = [
    { type: "Pay", params: instrument, link: x1, escrow: e },
    { type: "RefundOwner", params: instrument, link: x2 },
    { type: "RefundRescue", params: instrument, link: x1 },
    { type: "EscrowRefundOwner", escrow: e, link: x2 },
    { type: "EscrowRefundMerchant", escrow: e },
    { type: "EscrowRefundThird", escrow: e },
    { type: "Release", escrow: e },
  ];
  it.each(actions.map((a, i) => [a.type, i, a] as const))("%s is constructor %i and decodes back", (_, index, action) => {
    const cbor = serialiseDataHex(actionToData(action));
    expect(cbor.slice(0, 4)).toBe(`d8${(0x79 + index).toString(16)}`);
    expect(actionFromData(dataFromCbor(cbor))).toEqual(action);
  });
  it("settings datum with and without a pending change", () => {
    const current = { treasury, releaseFee: 1_000_000n, sweepFee: 1_000_000n };
    for (const datum of [{ current }, { current, next: { ...current, sweepFee: 0n }, nextApply: 42n }]) {
      expect(settingsDatumFromData(dataFromCbor(serialiseDataHex(settingsDatumToData(datum))))).toEqual(datum);
    }
  });
});

describe("time (DEF-BEFORE, DEF-AFTER, R-TIME-02)", () => {
  const t: SlotTiming = { zeroTime: 1_000n, zeroSlot: 0n, slotLength: 1000 };

  it("bounds land on slot boundaries", () => {
    expect(slotToPosix(5n, t)).toBe(6_000n);
    expect(floorToSlot(6_999n, t)).toBe(6_000n);
    expect(floorToSlot(6_000n, t)).toBe(6_000n);
    expect(floorToSlot(500n, t)).toBe(0n);
  });
  it("before X: the latest upper bound is ≤ X", () => {
    expect(upperBoundBefore(6_500n, t)).toBe(6_000n);
    expect(upperBoundBefore(6_000n, t)).toBe(6_000n);
  });
  it("after X: the earliest lower bound is > X", () => {
    expect(lowerBoundAfter(6_500n, t)).toBe(7_000n);
    expect(lowerBoundAfter(6_000n, t)).toBe(7_000n);
  });
  it("escrow phases follow cancelUntil and creditUntil", () => {
    const e = { cancelUntil: 100n, creditUntil: 200n };
    expect(escrowPhase(e, 99n)).toBe("cancelable");
    expect(escrowPhase(e, 100n)).toBe("late");
    expect(escrowPhase(e, 200n)).toBe("late");
    expect(escrowPhase(e, 201n)).toBe("payable");
    expect(msToNextPhase(e, 40n)).toBe(60n);
    expect(msToNextPhase(e, 150n)).toBe(51n);
    expect(msToNextPhase(e, 300n)).toBe(0n);
  });
});

describe("marker and balance (DEF-MARKER, DEF-BALANCE; R-VEC-01 item 5)", () => {
  it("the marker is the lowest (transaction id, output index)", () => {
    const refs = [
      { txHash: "bb".repeat(32), outputIndex: 0 },
      { txHash: "aa".repeat(32), outputIndex: 2 },
      { txHash: "aa".repeat(32), outputIndex: 1 },
    ];
    expect(marker(refs)).toEqual({ txHash: "aa".repeat(32), outputIndex: 1 });
    expect(compareOutRef(refs[1]!, refs[2]!)).toBeGreaterThan(0);
    expect(() => marker([])).toThrow();
  });
  it("the balance sums the script inputs", () => {
    expect(balance([lovelace(1n), lovelace(2n)])).toEqual(lovelace(3n));
    expect(balance([])).toEqual([]);
  });
});
