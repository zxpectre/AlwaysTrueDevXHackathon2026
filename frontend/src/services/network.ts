// The app's connection to the network: a read client over the indexer proxy,
// the deployment record checked against the chain (R-OFF-06) and the owner
// monitor's chain index. No address is shown before `openNetwork` succeeds.
import { type Chain, Client, mainnet, preprod, preview } from "@evolution-sdk/evolution";
import {
  type ChainIndex,
  chainIndex,
  type Deployment,
  deploymentFromJson,
  GcqlContract,
  installYaciStoreFetchShim,
  type ProviderConfig,
  type SlotTiming,
  toBech32,
} from "gcql";

import { type AppConfig, networkIdOf } from "../config";
import type { ConnectedWallet } from "../wallet/types";

export type NetworkSession = {
  readonly config: AppConfig;
  readonly networkId: 0 | 1;
  readonly deployment: Deployment;
  readonly read: Client.ReadClient;
  /** A contract for reads (verified deployment, R-OFF-06). */
  readonly reader: GcqlContract;
  readonly index: ChainIndex;
  readonly provider: ProviderConfig;
  readonly slotTiming: SlotTiming;
};

/** The deployment is missing or does not match the chain: the app shows no address. */
export class ServiceUnavailable extends Error {}

const PUBLIC: Record<Exclude<AppConfig["network"], "devnet">, Chain> = { mainnet, preprod, preview };

/** The Evolution `Chain` of the configured network. */
export function chainOf(config: AppConfig): Chain {
  if (config.network !== "devnet") return PUBLIC[config.network];
  if (!config.chain) throw new ServiceUnavailable("devnet timing missing from config.js");
  const c = config.chain;
  return { id: 0, name: "Yaci DevKit", networkMagic: c.networkMagic, epochLength: c.epochLength, slotConfig: { zeroTime: BigInt(c.zeroTime), zeroSlot: BigInt(c.zeroSlot), slotLength: c.slotLength } };
}

/** Connect to the network and verify the deployment against the chain. */
export async function openNetwork(config: AppConfig, fetchImpl: typeof fetch = fetch): Promise<NetworkSession> {
  const networkId = networkIdOf(config.network);
  const baseUrl = new URL(config.apiUrl, location.href).href.replace(/\/+$/, "");
  if (config.network === "devnet") installYaciStoreFetchShim();
  const response = await fetchImpl(new URL(config.deploymentUrl, location.href).href).catch(() => undefined);
  if (!response?.ok) throw new ServiceUnavailable("no deployment record");
  const deployment = deploymentFromJson(await response.json());
  if (deployment.network !== config.network || deployment.networkId !== networkId) throw new ServiceUnavailable("deployment of another network");
  const chain = chainOf(config);
  const read = Client.make(chain).withBlockfrost({ baseUrl, projectId: "" });
  // Reads need an address-bound client; the treasury is a public address.
  const reader = await GcqlContract.open({ client: read.withAddress(toBech32(deployment.gcql.config.fallback.treasury, networkId)), deployment }).catch((error: unknown) => {
    throw new ServiceUnavailable(error instanceof Error ? error.message : "deployment check failed");
  });
  const provider: ProviderConfig = { kind: "blockfrost", baseUrl, projectId: "" };
  return { config, networkId, deployment, read, reader, index: chainIndex(provider), provider, slotTiming: chain.slotConfig };
}

const contracts = new WeakMap<ConnectedWallet, GcqlContract>();

/**
 * A contract that builds with `wallet`'s UTxOs and fees (same verified
 * deployment). One per connected wallet, so its reference-script reads are reused.
 */
export function contractFor(session: NetworkSession, wallet: ConnectedWallet): GcqlContract {
  let contract = contracts.get(wallet);
  if (!contract) {
    contract = new GcqlContract({ client: wallet.client, deployment: session.deployment });
    contracts.set(wallet, contract);
  }
  return contract;
}
