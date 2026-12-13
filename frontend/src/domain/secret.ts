// A wallet's master secret, its 24-word backup and its chain (R-OFF-10).
//
// One 256-bit master secret per wallet, backed up as 24 BIP39 words. The chain
// seed is `x_n = HKDF(secret, instrument id ‖ nonce ‖ netId)` (deriveSeed in
// the protocol library), where:
//   instrument id = "gccard-wallet-<index>"
//   nonce         = HKDF(secret, "gccard-nonce" ‖ index), 16 bytes
// so the words and the wallet index rebuild every link, and each index yields
// a distinct chain. Writing cards again for the same funds uses a new index
// (a new chain), never the same nonce.
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { deriveSeed, HashChain, type Hex, newMasterSecret, NONCE_LENGTH, toBytes, toHex } from "gcql";

import { CHAIN_LENGTH } from "../config";

export const SECRET_BYTES = 32;
export const WORD_COUNT = 24;
export const BIP39_WORDS: readonly string[] = wordlist;

/** A fresh random master secret (32 bytes). */
export const generateSecret = (): Hex => newMasterSecret();

/** The 24 backup words of a secret. */
export const wordsOf = (secret: Hex): string[] => entropyToMnemonic(toBytes(secret), wordlist).split(" ");

/** The secret of 24 backup words, or undefined if they are not a valid backup. */
export function secretOf(words: readonly string[]): Hex | undefined {
  const phrase = words.map((w) => w.trim().toLowerCase()).join(" ");
  if (words.length !== WORD_COUNT || !validateMnemonic(phrase, wordlist)) return undefined;
  return toHex(mnemonicToEntropy(phrase, wordlist));
}

/** BIP39 words starting with `prefix` (for autocompletion). */
export const suggestWords = (prefix: string, limit = 6): string[] => {
  const p = prefix.trim().toLowerCase();
  return p ? wordlist.filter((w) => w.startsWith(p)).slice(0, limit) : [];
};

/** The per-wallet nonce, derived from the secret and the wallet index. */
export function nonceOf(secret: Hex, index: number): Hex {
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) throw new RangeError("wallet index out of range");
  const info = new Uint8Array([...new TextEncoder().encode("gccard-nonce"), (index >>> 24) & 255, (index >>> 16) & 255, (index >>> 8) & 255, index & 255]);
  return toHex(hkdf(sha256, toBytes(secret), undefined, info, NONCE_LENGTH));
}

/** The chain seed of wallet `index` on network `netId` (R-OFF-10). */
export const walletSeed = (secret: Hex, index: number, netId: 0 | 1): Hex => deriveSeed({ masterSecret: secret, instrumentId: `gccard-wallet-${index}`, nonce: nonceOf(secret, index), netId });

/** The chain of wallet `index` on network `netId`, derived on this thread (R-OFF-10). */
export function walletChain(secret: Hex, index: number, netId: 0 | 1, length = CHAIN_LENGTH): HashChain {
  return new HashChain(walletSeed(secret, index, netId), length);
}

/**
 * The same chain, with its hashes computed in a Web Worker so the page stays
 * responsive (falls back to this thread where workers are unavailable).
 */
export async function walletChainAsync(secret: Hex, index: number, netId: 0 | 1, length = CHAIN_LENGTH): Promise<HashChain> {
  if (typeof Worker === "undefined") return walletChain(secret, index, netId, length);
  const seed = walletSeed(secret, index, netId);
  const worker = new Worker(new URL("./chain.worker.ts", import.meta.url), { type: "module" });
  try {
    const links = await new Promise<Hex[]>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<Hex[]>) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(event.message || "chain worker failed"));
      worker.postMessage({ seed, length });
    });
    const chain = HashChain.fromLinks(links);
    if (chain.links[length] !== seed || chain.length !== length) throw new Error("chain worker returned another chain");
    return chain;
  } finally {
    worker.terminate();
  }
}
