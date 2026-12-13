// Hash chains and links (DEF-LINK, DEF-LOCK, DEF-DEPTH, R-LINK-01, R-OFF-10).
//
// A chain `x_n, …, x_0` has `x_(i-1) = blake2b_256(x_i)`. The lock of a new
// instrument is `x_0`. A link `y` has depth `k` relative to a lock `L` when
// `H^k(y) = L`. Each operation that reveals a link moves the lock one or two
// steps up the chain, so the owner only needs the seed `x_n` to answer any
// operation: `linkFor(lock, k)` finds the lock in the chain and returns the
// link `k` steps above it.
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { blake2b256, hashTimes, toBytes, toHex } from "./hash.js";
import { DEFAULT_CHAIN_LENGTH, LINK_LENGTH, MIN_MASTER_SECRET_BYTES } from "./protocol.js";
import type { Hex } from "./types.js";

/** Byte length of the per-instrument nonce of R-OFF-10. */
export const NONCE_LENGTH = 16;

/** Cryptographically secure random bytes (WebCrypto, in browsers and Node.js). */
export function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

/** A new owner master secret (R-OFF-10: at least 128 bits; 256 here). */
export const newMasterSecret = (): Hex => toHex(randomBytes(32));

/** A new per-instrument nonce (R-OFF-10: random per instrument). */
export const newNonce = (): Hex => toHex(randomBytes(NONCE_LENGTH));

export type SeedInput = {
  /** Owner master secret, ≥ 16 bytes, held only by the owner. */
  readonly masterSecret: Hex;
  /** Instrument identifier (any text; UTF-8 encoded). */
  readonly instrumentId: string;
  /** Random per instrument; a re-issue uses a new nonce (R-OFF-10). */
  readonly nonce: Hex;
  /** 0 for testnets, 1 for mainnet. */
  readonly netId: number;
};

/**
 * R-OFF-10: `x_n = HKDF(master secret, instrument identifier ‖ nonce ‖ netId)`.
 * HKDF-SHA-256 with the master secret as input key material and the
 * concatenation as `info`. The nonce and netId have fixed lengths (16 bytes and
 * 1 byte), so the concatenation is unambiguous for any identifier.
 */
export function deriveSeed(input: SeedInput): Hex {
  const secret = toBytes(input.masterSecret);
  if (secret.length < MIN_MASTER_SECRET_BYTES) {
    throw new RangeError(`R-OFF-10: the master secret must be at least ${MIN_MASTER_SECRET_BYTES * 8} bits`);
  }
  const nonce = toBytes(input.nonce);
  if (nonce.length !== NONCE_LENGTH) throw new RangeError(`R-OFF-10: the nonce must be ${NONCE_LENGTH} bytes`);
  if (input.netId !== 0 && input.netId !== 1) throw new RangeError("netId must be 0 or 1");
  const id = new TextEncoder().encode(input.instrumentId);
  const info = new Uint8Array([...id, ...nonce, input.netId]);
  return toHex(hkdf(sha256, secret, undefined, info, LINK_LENGTH));
}

/** True when `link` is exactly 32 bytes of hex (DEF-LINK). */
export const isLink = (link: Hex): boolean => /^[0-9a-f]*$/.test(link) && link.length === 2 * LINK_LENGTH;

/** R-LINK-01: `y` is 32 bytes and `H^k(y) = lock`, for exactly this `k`. */
export function hasDepth(link: Hex, lock: Hex, k: number): boolean {
  return isLink(link) && hashTimes(link, k) === lock;
}

/** The depth (1 or 2) of `link` relative to `lock`, if any. */
export function depthOf(link: Hex, lock: Hex): 1 | 2 | undefined {
  if (hasDepth(link, lock, 1)) return 1;
  if (hasDepth(link, lock, 2)) return 2;
  return undefined;
}

/** An owner's hash chain `x_n … x_0`, rebuilt from its seed. */
export class HashChain {
  /** `links[i]` is `x_i`; `links[0]` is the lock of the new instrument. */
  readonly links: readonly Hex[];

  constructor(seed: Hex, readonly length: number = DEFAULT_CHAIN_LENGTH) {
    if (!isLink(seed)) throw new RangeError("The chain seed must be a 32-byte link");
    if (!Number.isInteger(length) || length < 2) throw new RangeError("A chain needs at least 2 links");
    const links: Hex[] = new Array(length + 1);
    let current = toBytes(seed);
    links[length] = seed;
    for (let i = length - 1; i >= 0; i--) {
      current = blake2b256(current);
      links[i] = toHex(current);
    }
    this.links = links;
  }

  /**
   * A chain from links already derived elsewhere (e.g. a Web Worker), `x_0 … x_n`.
   * Only the shape is checked; the caller vouches that `links[i] = H(links[i+1])`.
   */
  static fromLinks(links: readonly Hex[]): HashChain {
    if (links.length < 3 || !links.every(isLink)) throw new RangeError("A chain needs at least 3 links of 32 bytes");
    const chain: HashChain = Object.create(HashChain.prototype);
    Object.assign(chain, { links, length: links.length - 1 });
    return chain;
  }

  static fromInput(input: SeedInput, length = DEFAULT_CHAIN_LENGTH): HashChain {
    return new HashChain(deriveSeed(input), length);
  }

  /** `x_0`: the lock of a new instrument (DEF-LOCK). */
  get lock0(): Hex {
    return this.links[0]!;
  }

  /** The position `i` of `lock` (`x_i = lock`), or undefined if not in this chain. */
  indexOf(lock: Hex): number | undefined {
    const i = this.links.indexOf(lock);
    return i < 0 ? undefined : i;
  }

  /**
   * The link of depth `k` relative to `lock` (`x_(i+k)` when `lock = x_i`).
   * Throws when the lock is not in this chain or the chain is exhausted
   * (OPEN-04).
   */
  linkFor(lock: Hex, k: number): Hex {
    const i = this.indexOf(lock);
    if (i === undefined) throw new Error("This lock is not in the owner's chain");
    const link = this.links[i + k];
    if (link === undefined) throw new Error(`The chain is exhausted: no link ${k} above position ${i} of ${this.length}`);
    return link;
  }

  /** Links left above `lock`. */
  remaining(lock: Hex): number {
    const i = this.indexOf(lock);
    return i === undefined ? 0 : this.length - i;
  }
}
