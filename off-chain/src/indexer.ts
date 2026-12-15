// Browser-safe chain reads over a Blockfrost-compatible API (Blockfrost,
// Demeter, Yaci Store, or a read-only proxy in front of them): transaction
// lookups for the owner monitor (R-OFF-16, R-OFF-01), confirmation depth
// (§8.4) and the Yaci DevKit adapters. No `node:*` imports: frontends use
// these directly, and node.ts re-exports them for the CLI.
import type { Chain } from "@evolution-sdk/evolution";

import { fromBech32 } from "./core/address.js";
import { actionFromData, dataFromCbor } from "./core/codec.js";
import { compareOutRef } from "./core/inputs.js";
import type { ObservedTx } from "./core/monitor.js";
import type { AssetList, Hex } from "./core/types.js";
import { add, lovelace } from "./core/value.js";
import { observeTx } from "./txview.js";
import type { ChainIndex } from "./watch.js";

/**
 * Where reads go. `blockfrost` sends `projectId` as the `project_id` header
 * (omitted when empty, as behind a proxy that adds the key itself).
 */
export type ProviderConfig =
  | { readonly kind: "yaci"; readonly baseUrl: string; readonly adminUrl: string }
  | { readonly kind: "blockfrost"; readonly baseUrl: string; readonly projectId: string };


// ── Devnet (Yaci DevKit) ─────────────────────────────────────────────────────

/** A `Chain` from the running devnet's Shelley genesis (it changes on every restart). */
export async function fetchYaciChain(adminUrl: string): Promise<Chain> {
  const base = adminUrl.replace(/\/+$/, "");
  const response = await fetch(`${base}/local-cluster/api/admin/devnet/genesis/shelley`);
  if (!response.ok) throw new Error(`Fetching the devnet genesis failed: HTTP ${response.status}`);
  const shelley = (await response.json()) as { systemStart: string; slotLength: number; networkMagic: number; epochLength: number };
  return {
    id: 0,
    name: "Yaci DevKit",
    networkMagic: shelley.networkMagic,
    epochLength: shelley.epochLength,
    slotConfig: { zeroTime: BigInt(new Date(shelley.systemStart).getTime()), zeroSlot: 0n, slotLength: shelley.slotLength * 1000 },
  };
}

/**
 * Normalize the Yaci Store responses that diverge from Blockfrost's schema:
 * numbers where strings are expected in the protocol parameters;
 * `output_index` / `block_number` instead of `tx_index` / `block` in address
 * UTxO rows; and no `collateral` / `consumed_by_tx` in transaction outputs
 * (`/txs/{hash}/utxos`, read when resolving reference inputs). Idempotent;
 * every other request passes through untouched.
 */
export function installYaciStoreFetchShim(): void {
  const originalFetch = globalThis.fetch;
  if ((originalFetch as { __yaciShim?: boolean }).__yaciShim) return;
  const shimmed: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = await originalFetch(input, init);
    if (!response.ok) return response;
    let body: unknown;
    if (url.includes("/epochs/latest/parameters")) {
      const params = (await response.json()) as Record<string, unknown>;
      for (const k of ["drep_deposit", "gov_action_deposit"]) if (typeof params[k] === "number") params[k] = String(params[k]);
      body = params;
    } else if (/\/addresses\/[^/]+\/utxos/.test(url)) {
      body = await response.json();
      if (Array.isArray(body)) {
        for (const u of body as Array<Record<string, unknown>>) {
          if (u.tx_index === undefined && typeof u.output_index === "number") u.tx_index = u.output_index;
          if (typeof u.block !== "string") u.block = typeof u.block_hash === "string" ? u.block_hash : typeof u.block_number === "number" ? String(u.block_number) : "";
        }
      }
    } else if (/\/txs\/[^/]+\/utxos/.test(url)) {
      const tx = (await response.json()) as { inputs?: Array<Record<string, unknown>>; outputs?: Array<Record<string, unknown>> };
      for (const row of [...(tx.inputs ?? []), ...(tx.outputs ?? [])]) {
        row.collateral ??= false;
        row.consumed_by_tx ??= null;
      }
      body = tx;
    } else {
      return response;
    }
    return new Response(JSON.stringify(body), { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  (shimmed as { __yaciShim?: boolean }).__yaciShim = true;
  globalThis.fetch = shimmed;
}

/** Blocks a transaction is under: 1 in the tip block, 0 when not on chain yet. */
export const confirmationDepth = (tipHeight: number, txHeight: number | undefined): number => (txHeight === undefined || txHeight > tipHeight ? 0 : tipHeight - txHeight + 1);

/** How many blocks `txHash` is under now (Blockfrost-compatible `/txs` and `/blocks/latest`). */
export async function confirmationsOf(provider: ProviderConfig, txHash: Hex): Promise<number> {
  const [tx, tip] = await Promise.all([getJson<{ block_height?: number }>(provider, `/txs/${txHash}`), getJson<{ height?: number }>(provider, "/blocks/latest")]);
  return tip?.height === undefined ? 0 : confirmationDepth(tip.height, tx?.block_height ?? undefined);
}

/** The slot of the chain tip (Blockfrost-compatible `/blocks/latest`), or undefined before the first block. */
export async function tipSlot(provider: ProviderConfig): Promise<number | undefined> {
  const tip = await getJson<{ slot?: number }>(provider, "/blocks/latest");
  return typeof tip?.slot === "number" ? tip.slot : undefined;
}

/** When `txHash` entered the chain (ms since the epoch, from its block time), or undefined while it is not on chain. */
export async function txTime(provider: ProviderConfig, txHash: Hex): Promise<number | undefined> {
  const tx = await getJson<{ block_time?: number }>(provider, `/txs/${txHash}`);
  return typeof tx?.block_time === "number" ? tx.block_time * 1000 : undefined;
}

// ── Transaction lookups (Blockfrost-compatible API) ──────────────────────────

async function getJson<T>(provider: ProviderConfig, path: string): Promise<T | undefined> {
  const headers: Record<string, string> = provider.kind === "blockfrost" && provider.projectId ? { project_id: provider.projectId } : {};
  const response = await fetch(`${provider.baseUrl}${path}`, { headers });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GET ${path.split("?")[0]} failed: HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** The CBOR of a confirmed transaction, or undefined if unknown. */
export async function fetchTxCbor(provider: ProviderConfig, txHash: Hex): Promise<Hex | undefined> {
  const body = await getJson<{ cbor?: string }>(provider, `/txs/${txHash}/cbor`);
  return body?.cbor;
}

type TxUtxosJson = {
  inputs: Array<{ tx_hash: string; output_index: number; collateral?: boolean; reference?: boolean }>;
  outputs: Array<{ output_index: number; address: string; amount: Array<{ unit: string; quantity: string }>; collateral?: boolean }>;
};
type RedeemerJson = { tx_index: number; purpose: string; redeemer_data_hash: string };

/**
 * A confirmed transaction as the owner monitor reads it. From its CBOR when
 * the indexer serves it; otherwise (Yaci Store without `save-cbor`) from the
 * Blockfrost JSON endpoints: the outputs, the spent inputs in ledger order,
 * and each spend redeemer's data.
 */
export async function fetchObservedTx(provider: ProviderConfig, txHash: Hex): Promise<ObservedTx | undefined> {
  const cbor = await fetchTxCbor(provider, txHash).catch(() => undefined);
  if (cbor) return observeTx(cbor);
  const utxos = await getJson<TxUtxosJson>(provider, `/txs/${txHash}/utxos`);
  if (!utxos) return undefined;
  const inputs = utxos.inputs
    .filter((i) => !i.collateral && !i.reference)
    .map((i) => ({ txHash: i.tx_hash, outputIndex: i.output_index }))
    .sort(compareOutRef);
  const outputs = utxos.outputs
    .filter((o) => !o.collateral)
    .map((o) => ({
      index: o.output_index,
      address: fromBech32(o.address),
      value: o.amount.reduce<AssetList>((acc, a) => add(acc, a.unit === "lovelace" ? lovelace(BigInt(a.quantity)) : [[a.unit.slice(0, 56), [[a.unit.slice(56), BigInt(a.quantity)]]]]), []),
    }));
  const scriptInputs: Array<ObservedTx["scriptInputs"][number]> = [];
  for (const r of (await getJson<RedeemerJson[]>(provider, `/txs/${txHash}/redeemers`)) ?? []) {
    const ref = inputs[r.tx_index];
    if (r.purpose !== "spend" || !ref) continue;
    const data = await getJson<{ cbor: string }>(provider, `/scripts/datum/${r.redeemer_data_hash}/cbor`);
    if (!data) continue;
    try {
      scriptInputs.push({ ref, action: actionFromData(dataFromCbor(data.cbor)) });
    } catch {
      // Not a gcql redeemer.
    }
  }
  return { txHash, scriptInputs, outputs };
}

/** Most pages read from one address history before giving up (100 transactions each). */
const MAX_HISTORY_PAGES = 1_000;

/**
 * Hashes of the transactions that touched `bech32`, oldest first. The whole
 * history is read: a truncated one could hide the newest Pay (R-OFF-16), so
 * an address past the page limit is an error, not a partial answer.
 */
export async function addressTransactions(provider: ProviderConfig, bech32: string): Promise<Hex[]> {
  const out: Hex[] = [];
  for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
    const rows = await getJson<Array<{ tx_hash: string }>>(provider, `/addresses/${bech32}/transactions?order=asc&count=100&page=${page}`);
    if (!rows || rows.length === 0) return out;
    out.push(...rows.map((r) => r.tx_hash));
    if (rows.length < 100) return out;
  }
  throw new Error(`The history of ${bech32} exceeds ${MAX_HISTORY_PAGES * 100} transactions; the monitor cannot read it whole`);
}

/** The owner monitor's chain index (watch.ts) over `provider`. */
export const chainIndex = (provider: ProviderConfig): ChainIndex => ({
  observedTx: (txHash) => fetchObservedTx(provider, txHash),
  addressTxs: (bech32) => addressTransactions(provider, bech32),
});
