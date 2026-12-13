// Node-only helpers: configuration from the environment, provider and role
// wallets, the devnet faucet, transaction lookups and local files. Importing
// this in a browser bundle would pull in `node:fs` (via dotenv and the
// store); frontends import the package root and build their own client
// (a provider, then `.withCip30(walletApi)`).
//
// Where transactions go is decided by the environment, the cardano-init
// connection seam (../.env):
//   - INDEXER_URL set: a local devnet is up (Yaci DevKit). Its
//     Blockfrost-compatible API needs no key, and its faucet funds wallets.
//   - INDEXER_URL absent: Demeter's Blockfrost-compatible API for
//     CARDANO_NETWORK (preview | preprod | mainnet), with DEMETER_API_KEY.
// `--network <name>` (CLI) or GCQL_NETWORK overrides the choice.
import { existsSync } from "node:fs";

import { Address, type Chain, Client, mainnet, preprod, preview, TransactionHash } from "@evolution-sdk/evolution";
import { config as loadDotenv } from "dotenv";

import { fromAddress, fromBech32 } from "./core/address.js";
import { actionFromData, dataFromCbor } from "./core/codec.js";
import { compareOutRef } from "./core/inputs.js";
import type { ObservedTx } from "./core/monitor.js";
import type { AssetList, Hex, PlutusAddress } from "./core/types.js";
import { add, lovelace } from "./core/value.js";
import { observeTx } from "./txview.js";

const PUBLIC_CHAINS = { preview, preprod, mainnet } as const;
export type PublicNetwork = keyof typeof PUBLIC_CHAINS;
export type Network = PublicNetwork | "devnet";
export const NETWORKS: readonly Network[] = ["devnet", "preview", "preprod", "mainnet"];

export const isNetwork = (n: string): n is Network => (NETWORKS as readonly string[]).includes(n);

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
export const demeterUrl = (network: PublicNetwork, apiKey: string) => `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

export type ProviderConfig =
  | { readonly kind: "yaci"; readonly baseUrl: string; readonly adminUrl: string }
  | { readonly kind: "blockfrost"; readonly baseUrl: string; readonly projectId: string };

export type GcqlEnv = {
  readonly network: Network;
  readonly networkId: 0 | 1;
  readonly provider: ProviderConfig;
  readonly mnemonic: string;
  /**
   * Blocks a transaction must be under before it counts as confirmed (§8.4:
   * a confirmed Pay can still be rolled back). GCQL_CONFIRMATIONS, default 1.
   */
  readonly confirmations: number;
};

export type EnvResult = { ok: true; env: GcqlEnv } | { ok: false; network: Network; missing: string[] };

/** The default Yaci DevKit admin API (genesis and faucet). */
export const DEFAULT_YACI_ADMIN_URL = "http://localhost:10000";

/** Load the dotenv files (without overriding variables already set). */
export function loadDotenvFiles(envFiles = ["../.env", ".env.local", ".env"]): void {
  for (const path of envFiles) if (existsSync(path)) loadDotenv({ path, override: false, quiet: true });
}

/**
 * Resolve the network and its connection details. `network` (CLI flag)
 * overrides GCQL_NETWORK, which overrides the INDEXER_URL / CARDANO_NETWORK
 * choice.
 */
export function loadEnv(options: { network?: string; envFiles?: string[] } = {}): EnvResult {
  loadDotenvFiles(options.envFiles);
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim().replace(/\/+$/, "");
  const requested = (options.network ?? process.env.GCQL_NETWORK ?? (indexerUrl ? "devnet" : process.env.CARDANO_NETWORK ?? "preview")).trim();
  const network: Network = isNetwork(requested) ? requested : "preview";
  const missing: string[] = [];
  if (!isNetwork(requested)) missing.push(`a known network (got "${requested}"; one of ${NETWORKS.join(", ")})`);

  let provider: ProviderConfig;
  if (network === "devnet") {
    if (!indexerUrl) missing.push("INDEXER_URL (start the devnet: just up)");
    provider = { kind: "yaci", baseUrl: indexerUrl, adminUrl: (process.env.YACI_ADMIN_URL ?? "").trim() || DEFAULT_YACI_ADMIN_URL };
  } else {
    const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
    if (!apiKey) missing.push("DEMETER_API_KEY");
    // Demeter authenticates by hostname; the project_id header is ignored.
    provider = { kind: "blockfrost", baseUrl: demeterUrl(network, apiKey), projectId: apiKey };
  }

  const mnemonic = (process.env.MNEMONIC ?? "").trim();
  if (!mnemonic) missing.push("MNEMONIC");
  const confirmationsText = (process.env.GCQL_CONFIRMATIONS ?? "").trim() || "1";
  const confirmations = Number(confirmationsText);
  if (!Number.isInteger(confirmations) || confirmations < 1) missing.push(`GCQL_CONFIRMATIONS as a whole number of blocks ≥ 1 (got "${confirmationsText}")`);
  if (missing.length > 0) return { ok: false, network, missing };
  return { ok: true, env: { network, networkId: network === "mainnet" ? 1 : 0, provider, mnemonic, confirmations } };
}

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

/** Fund `address` from the devnet faucet (`ada` in ADA). */
export async function topupOnDevnet(provider: ProviderConfig, address: string, ada: number): Promise<void> {
  if (provider.kind !== "yaci") throw new Error("The faucet exists only on the devnet");
  const response = await fetch(`${provider.adminUrl.replace(/\/+$/, "")}/local-cluster/api/addresses/topup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, adaAmount: ada }),
  });
  if (!response.ok) throw new Error(`Devnet faucet top-up failed: HTTP ${response.status}`);
}

// ── Clients and roles ────────────────────────────────────────────────────────

/** A provider client for the environment (no wallet). */
export async function createProviderClient(env: Pick<GcqlEnv, "network" | "provider">): Promise<Client.ReadClient> {
  if (env.provider.kind === "yaci") {
    installYaciStoreFetchShim();
    const chain = await fetchYaciChain(env.provider.adminUrl);
    return Client.make(chain).withBlockfrost({ baseUrl: env.provider.baseUrl, projectId: "yaci-devnet" });
  }
  return Client.make(PUBLIC_CHAINS[env.network as PublicNetwork]).withBlockfrost({ baseUrl: env.provider.baseUrl, projectId: env.provider.projectId });
}

/**
 * The parties of the CLI, each an account of the MNEMONIC wallet (CIP-1852
 * account index). One mnemonic drives a whole demo; on a public network fund
 * the account addresses `status` prints.
 */
export const ROLES = {
  owner: { account: 0, emoji: "🧑", label: "owner", what: "funds instruments and holds the hash chains" },
  merchant: { account: 1, emoji: "🏪", label: "merchant", what: "the terminal: submits Pay and is paid on Release" },
  operator: { account: 2, emoji: "🛠️", label: "operator", what: "deploys, holds the settings asset and the treasury" },
  third: { account: 3, emoji: "🕵️", label: "third party", what: "any party: rescues, third-party refunds, Release" },
} as const;
export type Role = keyof typeof ROLES;
export const ROLE_NAMES = Object.keys(ROLES) as Role[];

export type RoleWallet = { readonly role: Role; readonly client: Client.SigningClient; readonly bech32: string; readonly address: PlutusAddress };

/** A signing client per role, all on the same provider. */
export async function createRoleWallets(env: GcqlEnv, read?: Client.ReadClient): Promise<Record<Role, RoleWallet>> {
  const provider = read ?? (await createProviderClient(env));
  const out = {} as Record<Role, RoleWallet>;
  for (const role of ROLE_NAMES) {
    const client = provider.withSeed({ mnemonic: env.mnemonic, accountIndex: ROLES[role].account });
    const address = await client.address();
    out[role] = { role, client, bech32: Address.toBech32(address), address: fromAddress(address) };
  }
  return out;
}

/** Blocks a transaction is under: 1 in the tip block, 0 when not on chain yet. */
export const confirmationDepth = (tipHeight: number, txHeight: number | undefined): number => (txHeight === undefined || txHeight > tipHeight ? 0 : tipHeight - txHeight + 1);

/** How many blocks `txHash` is under now (Blockfrost-compatible `/txs` and `/blocks/latest`). */
export async function confirmationsOf(provider: ProviderConfig, txHash: Hex): Promise<number> {
  const [tx, tip] = await Promise.all([getJson<{ block_height?: number }>(provider, `/txs/${txHash}`), getJson<{ height?: number }>(provider, "/blocks/latest")]);
  return tip?.height === undefined ? 0 : confirmationDepth(tip.height, tx?.block_height ?? undefined);
}

/**
 * Wait until `txHash` is on chain and, with `k` > 1, under `k` blocks
 * (§8.4), polling the provider.
 */
export async function awaitTx(
  client: Client.ReadClient | Client.SigningClient,
  txHash: Hex,
  timeoutMs = 180_000,
  depth?: { provider: ProviderConfig; k: number; onProgress?: (seen: number) => void },
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const ok = await client.awaitTx(TransactionHash.fromHex(txHash), 2_000, timeoutMs);
  if (!ok) throw new Error(`Transaction ${txHash} not confirmed within ${timeoutMs / 1000}s`);
  if (!depth || depth.k <= 1) return;
  for (;;) {
    const seen = await confirmationsOf(depth.provider, txHash);
    depth.onProgress?.(seen);
    if (seen >= depth.k) return;
    if (Date.now() > deadline) throw new Error(`Transaction ${txHash} has ${seen} of ${depth.k} confirmations after ${timeoutMs / 1000}s`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

// ── Transaction lookups (Blockfrost-compatible API) ──────────────────────────

async function getJson<T>(provider: ProviderConfig, path: string): Promise<T | undefined> {
  const headers: Record<string, string> = provider.kind === "blockfrost" ? { project_id: provider.projectId } : {};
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

// Local CLI state (owner secret, instruments, Pays, deployment records).
export * from "./store.js";
