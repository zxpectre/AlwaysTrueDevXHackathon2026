// The app's connection to the network: a read client over the indexer proxy,
// the deployment record checked against the chain (R-OFF-06) and the owner
// monitor's chain index. No address is shown before `openNetwork` succeeds.
// Transactions are built, signed and submitted by GameChanger Wallet; the app
// only reads.
import { Client, preprod } from "@evolution-sdk/evolution";
import { type ChainIndex, chainIndex, type Deployment, deploymentFromJson, GcqlContract, type ProviderConfig, type SlotTiming, toBech32 } from "gcql";

import type { AppConfig } from "../config";
import type { GcDeployment } from "../gc/plan";

export type NetworkSession = {
  readonly config: AppConfig;
  readonly networkId: 0;
  readonly deployment: Deployment;
  /** The deployment as the wallet intents need it (reference script size). */
  readonly gc: GcDeployment;
  readonly read: Client.ReadClient;
  /** A contract for reads (verified deployment, R-OFF-06). */
  readonly reader: GcqlContract;
  readonly index: ChainIndex;
  readonly provider: ProviderConfig;
  readonly slotTiming: SlotTiming;
};

/** The deployment is missing or does not match the chain: the app shows no address. */
export class ServiceUnavailable extends Error {}

/** Bytes of a CBOR byte string holding `n` bytes: the size of a reference script as the ledger counts it. */
export const cborBytesSize = (n: number): number => n + (n < 24 ? 1 : n < 0x100 ? 2 : n < 0x10000 ? 3 : n < 0x100000000 ? 5 : 9);

/** Connect to the network and verify the deployment against the chain. */
export async function openNetwork(config: AppConfig, fetchImpl: typeof fetch = fetch): Promise<NetworkSession> {
  const baseUrl = new URL(config.apiUrl, location.href).href.replace(/\/+$/, "");
  const response = await fetchImpl(new URL(config.deploymentUrl, location.href).href).catch(() => undefined);
  if (!response?.ok) throw new ServiceUnavailable("no deployment record");
  const deployment = deploymentFromJson(await response.json());
  if (deployment.network !== "preprod" || deployment.networkId !== 0) throw new ServiceUnavailable("deployment of another network");
  const read = Client.make(preprod).withBlockfrost({ baseUrl, projectId: "" });
  // Reads need an address-bound client; the treasury is a public address.
  const reader = await GcqlContract.open({ client: read.withAddress(toBech32(deployment.gcql.config.fallback.treasury, 0)), deployment }).catch((error: unknown) => {
    throw new ServiceUnavailable(error instanceof Error ? error.message : "deployment check failed");
  });
  // The reference script read from chain (its hash was just checked); the wallet needs its size.
  const script = (await reader.gcqlReference()).scriptRef;
  if (!script || !("bytes" in script)) throw new ServiceUnavailable("the gcql reference script is not a Plutus script");
  const gc: GcDeployment = { deployment, scriptSize: cborBytesSize(script.bytes.length) };
  const provider: ProviderConfig = { kind: "blockfrost", baseUrl, projectId: "" };
  return { config, networkId: 0, deployment, gc, read, reader, index: chainIndex(provider), provider, slotTiming: preprod.slotConfig };
}
