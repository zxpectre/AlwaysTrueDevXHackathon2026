// R-ADDR-06 / R-VEC-01: the library reproduces the vectors that the compiled
// on-chain code computes, byte for byte. `test/vectors.json` is exported from
// `on-chain/lib/gcql/tests/vectors.ak` by scripts/export-vectors.mjs; the
// fixtures below restate `on-chain/lib/gcql/test_kit.ak`.
import { describe, expect, it } from "vitest";

import vectors from "../../test/vectors.json" with { type: "json" };
import { paramsHash, protocolAddress, toBech32 } from "./address.js";
import { HashChain, depthOf, hasDepth } from "./chain.js";
import { dataFromCbor, paramsFromData, paramsToData, serialiseDataHex } from "./codec.js";
import { hashTimes } from "./hash.js";
import { canonical, lovelace } from "./value.js";
import type { AssetList, EscrowParams, InstrumentParams, Params, PlutusAddress } from "./types.js";

const fill = (byte: string) => byte.repeat(28);
const x3 = "01".repeat(32);
const x2 = hashTimes(x3, 1);
const x1 = hashTimes(x3, 2);
const x0 = hashTimes(x3, 3);

const instrument: InstrumentParams = { ver: 1n, netId: 0n, lock: x0, cancelWindow: 3_600_000n, creditWindow: 7_200_000n };
const merchant: PlutusAddress = { payment: { type: "key", hash: fill("d3") } };
const treasury: PlutusAddress = { payment: { type: "key", hash: fill("e5") } };
const payUpper = 1_000_000_000n;

const escrow = (amount: AssetList, merchantAddr = merchant): EscrowParams => ({
  merchantAddr,
  amount,
  treasuryAddr: treasury,
  releaseFee: 2_000_000n,
  sweepFee: 2_000_000n,
  cancelUntil: payUpper + instrument.cancelWindow,
  creditUntil: payUpper + instrument.creditWindow,
  succParams: { ...instrument, lock: x1 },
});

const ada = lovelace(10_000_000n);
const mixed = canonical([...ada, [fill("c2"), [["746f6b", 5n]]]]);
const staked: PlutusAddress = { ...merchant, stake: { type: "key", hash: fill("f7") } };

const cases: Record<keyof typeof vectors.params, Params> = {
  instrument: { kind: "instrument", params: instrument },
  "escrow-ada": { kind: "escrow", params: escrow(ada) },
  "escrow-multi": { kind: "escrow", params: escrow(mixed) },
  "escrow-empty": { kind: "escrow", params: escrow([]) },
  "escrow-staked": { kind: "escrow", params: escrow(ada, staked) },
};

describe("test vectors from the compiled validator (R-VEC-01)", () => {
  for (const [label, params] of Object.entries(cases) as [keyof typeof cases, Params][]) {
    const expected = vectors.params[label];

    it(`item 1: serialise_data and blake2b_224 of ${label}`, () => {
      expect(serialiseDataHex(paramsToData(params))).toBe(expected.cbor);
      expect(paramsHash(params)).toBe(expected.hash);
    });

    it(`decodes ${label} back to the same parameters`, () => {
      expect(paramsFromData(dataFromCbor(expected.cbor))).toEqual(params);
    });

    it(`item 2: protocol address of ${label} (raw bytes and bech32)`, () => {
      const scriptHash = fill("a0");
      const address = protocolAddress(scriptHash, params);
      expect(address.stake).toEqual({ type: "script", hash: expected.hash });
      // Header 0x30 = base address, script payment, script stake, network 0.
      const bech32 = toBech32(address, 0);
      expect(bech32.startsWith("addr_test1x")).toBe(true);
      expect(toBech32(address, 1).startsWith("addr1x")).toBe(true);
    });
  }

  it("item 3: the hash chain x3 … x0 and the depth checks against x0", () => {
    expect({ x3, x2, x1, x0 }).toEqual(vectors.chain);
    expect(hasDepth(x1, x0, 1)).toBe(true);
    expect(hasDepth(x2, x0, 2)).toBe(true);
    expect(hasDepth(x2, x0, 1)).toBe(false);
    expect(depthOf(x1, x0)).toBe(1);
    expect(depthOf(x2, x0)).toBe(2);
    expect(depthOf(x3, x0)).toBeUndefined();
  });

  it("item 3: HashChain rebuilds the same links from the seed", () => {
    const chain = new HashChain(x3, 3);
    expect(chain.links).toEqual([x0, x1, x2, x3]);
    expect(chain.linkFor(x0, 1)).toBe(x1);
    expect(chain.linkFor(x0, 2)).toBe(x2);
    expect(() => chain.linkFor(x2, 2)).toThrow(/exhausted/);
  });

  it("item 4: cancelUntil and creditUntil for the vector upper bound", () => {
    const e = escrow(ada);
    expect(e.cancelUntil).toBe(1_003_600_000n);
    expect(e.creditUntil).toBe(1_007_200_000n);
  });
});
