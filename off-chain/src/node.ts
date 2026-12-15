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

import { Address, Client, mainnet, preprod, preview, TransactionHash } from "@evolution-sdk/evolution";
import { config as loadDotenv } from "dotenv";

import { fromAddress } from "./core/address.js";
import type { Hex, PlutusAddress } from "./core/types.js";
import { confirmationsOf, fetchYaciChain, installYaciStoreFetchShim, type ProviderConfig, tipSlot } from "./indexer.js";

const PUBLIC_CHAINS = { preview, preprod, mainnet } as const;
export type PublicNetwork = keyof typeof PUBLIC_CHAINS;
export type Network = PublicNetwork | "devnet";
export const NETWORKS: readonly Network[] = ["devnet", "preview", "preprod", "mainnet"];

export const isNetwork = (n: string): n is Network => (NETWORKS as readonly string[]).includes(n);

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
export const demeterUrl = (network: PublicNetwork, apiKey: string) => `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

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

/**
 * Wait until the chain tip reaches `slot`. A node checks a transaction's
 * validity start against its ledger tip, not the wall clock, so a transaction
 * valid from "now" is rejected until a block at or after that slot exists.
 */
export async function awaitSlot(provider: ProviderConfig, slot: bigint, timeoutMs = 600_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tip = await tipSlot(provider);
    if (tip !== undefined && BigInt(tip) >= slot) return;
    if (Date.now() > deadline) throw new Error(`The chain tip did not reach slot ${slot} within ${timeoutMs / 1000}s (tip ${tip ?? "unknown"})`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

// Chain reads (browser-safe), re-exported for the CLI.
export * from "./indexer.js";

// Local CLI state (owner secret, instruments, Pays, deployment records).
export * from "./store.js";
