// The owner's view of the chain (R-OFF-16, R-OFF-09, R-OFF-01): which of its
// instrument and successor addresses hold value, which Pays spent from them,
// and how each escrow ended. Pure logic over an injected chain index (a
// Blockfrost-compatible API in Node, see node.ts), so it also runs in a
// browser.
//
// Successor addresses are deterministic: the successor locked with link
// `x_i` has the instrument's parameters with `lock = x_i`. Every operation
// moves the lock forward by one or two positions (a Pay reveals `x_(i+1)`, an
// owner refund `x_(i+2)`), so the owner scans positions while any of the next
// three has a history.
import { type GcqlContract, outRefOf, valueSize } from "./contract.js";
import { escrowAddress, instrumentAddress, isProtocolAddress, sameAddress, toBech32, withLock } from "./core/address.js";
import type { HashChain } from "./core/chain.js";
import { sameOutRef } from "./core/inputs.js";
import {
  type Approval,
  type EscrowOutcome,
  type InstrumentView,
  type ObservedPay,
  type ObservedTx,
  type OwnerReview,
  readPay,
  recognizedPays,
  reviewOwner,
  type TrackedPay,
} from "./core/monitor.js";
import type { EscrowParams, Hex, InstrumentParams, OutRef, PlutusAddress } from "./core/types.js";
import { fromAssets } from "./core/value.js";

/** What the monitor needs from an indexer. */
export type ChainIndex = {
  /** A confirmed transaction as the owner reads it (outputs, gcql spend redeemers), or undefined if unknown. */
  observedTx(txHash: Hex): Promise<ObservedTx | undefined>;
  /** Transactions that touched an address, oldest first. */
  addressTxs(bech32: string): Promise<Hex[]>;
}

export type PositionView = InstrumentView & { readonly position: number; readonly history: readonly Hex[] };

export type OwnerSnapshot = {
  readonly positions: PositionView[];
  readonly pays: TrackedPay[];
  readonly review: OwnerReview;
};

/**
 * What a monitor may keep between scans: confirmed transactions never change,
 * and a released or refunded escrow stays so. Unknown transactions and open
 * escrows are always read again.
 */
export type ScanCache = {
  readonly txs: Map<Hex, ObservedTx>;
  readonly outcomes: Map<string, EscrowOutcome>;
};

export const newScanCache = (): ScanCache => ({ txs: new Map(), outcomes: new Map() });

const refKey = (ref: OutRef) => `${ref.txHash}#${ref.outputIndex}`;

const outcomeOf = (actionType: string | undefined): EscrowOutcome => (actionType === "Release" ? "released" : "refunded");

/**
 * Scan an instrument's chain positions and the Pays that spent from them.
 * A Pay is recognized when it matches one of the owner's `approvals`
 * (`recognizedPays`); the others are refunded (R-OFF-16).
 */
export async function scanInstrument(input: {
  contract: GcqlContract;
  index: ChainIndex;
  base: InstrumentParams;
  chain: HashChain;
  approvals: readonly Approval[];
  knownPolicies?: ReadonlySet<Hex>;
  now?: bigint;
  /** Reuse confirmed transactions and final escrow outcomes across scans (see `newScanCache`). */
  cache?: ScanCache;
}): Promise<OwnerSnapshot> {
  const { contract, base, chain } = input;
  const index = cachedIndex(input.index, input.cache);
  const scriptHash = contract.scriptHash;
  const net = contract.networkId;
  const paramsAt = (i: number): InstrumentParams => withLock(base, chain.links[i]!);

  const histories: Promise<Hex[]>[] = [];
  const historyAt = (i: number) => (histories[i] ??= i < chain.links.length ? index.addressTxs(toBech32(instrumentAddress(scriptHash, paramsAt(i)), net)) : Promise.resolve([]));

  const positions: PositionView[] = [];
  const found: ObservedPay[] = [];
  for (let i = 0; i < chain.links.length; i++) {
    const [h0, h1, h2] = await Promise.all([historyAt(i), historyAt(i + 1), historyAt(i + 2)]);
    if (i > 0 && h0.length === 0 && h1.length === 0 && h2.length === 0) break;
    const params = paramsAt(i);
    const [held, observedTxs] = await Promise.all([contract.instrumentUtxos(params), Promise.all(h0.map((h) => index.observedTx(h)))]);
    const utxos = held.map((u) => ({ ref: outRefOf(u), value: fromAssets(u.assets), valueSize: valueSize(u.assets) }));
    // DEF-BURNED: a transaction spent from this address.
    let burned = false;
    for (const observed of observedTxs) {
      if (!observed) continue;
      const spentHere = observed.scriptInputs.some((si) => "params" in si.action && si.action.params.lock === params.lock);
      if (!spentHere) continue;
      burned = true;
      const pay = readPay(observed, scriptHash);
      if (pay) found.push(pay);
    }
    positions.push({ params, utxos, burned, position: i, history: h0 });
  }

  const recognized = recognizedPays(found, input.approvals);
  const pays: TrackedPay[] = await Promise.all(
    found.map(async (pay) => {
      const outcome = await escrowOutcome(contract, index, pay.escrow, pay.escrowRef, input.cache);
      // R-OFF-18: only an open send to a card can have a burned destination.
      const destinationBurned = outcome === "open" && isProtocolAddress(pay.escrow.merchantAddr, scriptHash) && (await isBurned(index, pay.escrow.merchantAddr, scriptHash, net));
      return { ...pay, recognized: recognized.has(pay.txHash), outcome, destinationBurned };
    }),
  );

  const review = reviewOwner({
    scriptHash,
    now: input.now ?? BigInt(Date.now()),
    instruments: positions,
    pays,
    knownPolicies: input.knownPolicies ?? new Set(),
  });
  return { positions, pays, review };
}

/**
 * DEF-BURNED for any protocol address: some transaction in its history spent
 * from it, i.e. one of its script inputs commits to parameters whose address
 * is `address`.
 */
export async function isBurned(index: ChainIndex, address: PlutusAddress, scriptHash: Hex, net: number): Promise<boolean> {
  const history = await index.addressTxs(toBech32(address, net));
  for (const hash of history) {
    const observed = await index.observedTx(hash);
    const spentHere = observed?.scriptInputs.some((si) => "params" in si.action && sameAddress(instrumentAddress(scriptHash, si.action.params), address));
    if (spentHere) return true;
  }
  return false;
}

/** Open while the escrow UTxO is unspent; otherwise refunded or released, by the spending action; unknown when no spender is found. */
export async function escrowOutcome(contract: GcqlContract, index: ChainIndex, e: EscrowParams, ref: OutRef, cache?: ScanCache): Promise<EscrowOutcome> {
  const final = cache?.outcomes.get(refKey(ref));
  if (final) return final;
  const observing = cachedIndex(index, cache);
  const utxos = await contract.escrowUtxos(e);
  if (utxos.some((u) => sameOutRef(outRefOf(u), ref))) return "open";
  const history = await observing.addressTxs(toBech32(escrowAddress(contract.scriptHash, e), contract.networkId));
  for (const txHash of history) {
    if (txHash === ref.txHash) continue;
    const spender = (await observing.observedTx(txHash))?.scriptInputs.find((si) => sameOutRef(si.ref, ref));
    if (spender) {
      const outcome = outcomeOf(spender.action.type);
      cache?.outcomes.set(refKey(ref), outcome);
      return outcome;
    }
  }
  return "unknown";
}

/**
 * A chain index that fetches and decodes each transaction once per scan, and
 * keeps the confirmed ones in `cache` for later scans.
 */
function cachedIndex(index: ChainIndex, cache?: ScanCache): ChainIndex {
  if (cached.has(index)) return index;
  const seen = new Map<Hex, Promise<ObservedTx | undefined>>();
  const wrapped: ChainIndex = {
    addressTxs: (bech32) => index.addressTxs(bech32),
    observedTx: (txHash) => {
      const kept = cache?.txs.get(txHash);
      if (kept) return Promise.resolve(kept);
      let tx = seen.get(txHash);
      if (!tx) {
        tx = index.observedTx(txHash).then((observed) => {
          if (observed) cache?.txs.set(txHash, observed);
          return observed;
        });
        seen.set(txHash, tx);
      }
      return tx;
    },
  };
  cached.add(wrapped);
  return wrapped;
}

const cached = new WeakSet<ChainIndex>();

/** The owner's link for an escrow refund: depth 1 relative to `E.succParams.lock` (R-AUTH-02). */
export function escrowRefundLink(chain: HashChain, e: EscrowParams): Hex {
  return chain.linkFor(e.succParams.lock, 1);
}

/** The owner's link for recovering left-out UTxOs: depth 2 relative to the position's lock. */
export function recoveryLink(chain: HashChain, p: InstrumentParams): Hex {
  return chain.linkFor(p.lock, 2);
}

/**
 * The OP-PAY of a confirmed transaction, read back from the chain index
 * (R-OFF-01: what the owner may reveal a link for), or undefined when the
 * transaction is unknown to the index or is not a Pay.
 */
export async function observePay(index: ChainIndex, txHash: Hex, scriptHash: Hex): Promise<ObservedPay | undefined> {
  const tx = await index.observedTx(txHash);
  return tx ? readPay(tx, scriptHash) : undefined;
}

/** Every parameter set of an instrument's chain: the owner's addresses (R-OFF-01). */
export function ownedPositions(chain: HashChain, base: InstrumentParams): InstrumentParams[] {
  return chain.links.map((lock) => withLock(base, lock));
}
