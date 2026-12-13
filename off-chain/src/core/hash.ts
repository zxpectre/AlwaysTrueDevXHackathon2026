// Hash primitives of PROTOCOL.md §1: `blake2b_256`, `blake2b_224` and
// `H^k(x)`. Pure and synchronous, so they run the same in a browser and in
// Node.js.
import { blake2b } from "@noble/hashes/blake2.js";
import { Bytes } from "@evolution-sdk/evolution";

import type { Hex } from "./types.js";

export const toBytes = (hex: Hex): Uint8Array => Bytes.fromHex(hex);
export const toHex = (bytes: Uint8Array): Hex => Bytes.toHex(bytes);

/** BLAKE2b with a 32-byte output. */
export const blake2b256 = (bytes: Uint8Array): Uint8Array => blake2b(bytes, { dkLen: 32 });

/** BLAKE2b with a 28-byte output. */
export const blake2b224 = (bytes: Uint8Array): Uint8Array => blake2b(bytes, { dkLen: 28 });

/** `H^k(x)`: `blake2b_256` applied exactly `k` times to `x` (k ≥ 0). */
export function hashTimes(x: Hex, k: number): Hex {
  if (!Number.isInteger(k) || k < 0) throw new RangeError(`k must be a non-negative integer, got ${k}`);
  let bytes = toBytes(x);
  for (let i = 0; i < k; i++) bytes = blake2b256(bytes);
  return toHex(bytes);
}
