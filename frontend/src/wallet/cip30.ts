// CIP-30 browser wallets (Eternl, Lace, Nami, Typhon, …), through Evolution's
// `withCip30` client: transactions are built and evaluated locally with the
// wallet's UTxOs (R-OFF-08), signed by the wallet, and submitted by the
// wallet itself, so the app's read proxy never needs a submit endpoint.
import { Address, type Client, Transaction } from "@evolution-sdk/evolution";
import type { WalletApi } from "@evolution-sdk/evolution/sdk/wallet/Wallet";
import { fromBech32, type Hex } from "gcql";

import { type ConnectedWallet, WalletError, type WalletProvider } from "./types";

/** The CIP-30 entry a wallet extension injects at `window.cardano[key]`. */
export type Cip30Entry = {
  readonly name: string;
  readonly icon?: string;
  readonly apiVersion?: string;
  enable(): Promise<Cip30Api>;
};
/** The authorized API (CIP-30 methods the app uses). */
export type Cip30Api = WalletApi & { getNetworkId(): Promise<number>; getChangeAddress(): Promise<string> };

declare global {
  interface Window {
    cardano?: Record<string, unknown>;
  }
}

const isEntry = (v: unknown): v is Cip30Entry => typeof v === "object" && v !== null && typeof (v as Cip30Entry).enable === "function" && typeof (v as Cip30Entry).name === "string";

/** Hex or bech32 address → bech32. */
const bech32Of = (raw: string): string => (/^[0-9a-f]+$/i.test(raw) ? Address.toBech32(Address.fromHex(raw)) : raw);

/** Wrap an authorized CIP-30 API as a connected wallet. */
export async function connectedFromApi(input: { providerId: string; name: string; icon?: string; api: Cip30Api; read: Client.ReadClient; networkId: 0 | 1 }): Promise<ConnectedWallet> {
  const { api } = input;
  const networkId = await api.getNetworkId();
  if (networkId !== input.networkId) throw new WalletError("wrong-network", "wrong network");
  const address = bech32Of(await api.getChangeAddress());
  const client = input.read.withCip30(api);
  return {
    providerId: input.providerId,
    name: input.name,
    ...(input.icon ? { icon: input.icon } : {}),
    address,
    plutusAddress: fromBech32(address),
    client,
    async signAndSubmit(unsignedTx: Hex): Promise<Hex> {
      let witnesses: string;
      try {
        witnesses = await api.signTx(unsignedTx, true);
      } catch {
        throw new WalletError("refused", "signature refused");
      }
      return api.submitTx(Transaction.addVKeyWitnessesHex(unsignedTx, witnesses));
    },
  };
}

/** Providers for every CIP-30 wallet injected in this page. */
export function cip30Providers(root: Record<string, unknown> | undefined = typeof window === "undefined" ? undefined : window.cardano): WalletProvider[] {
  if (!root) return [];
  const seen = new Set<string>();
  return Object.entries(root)
    .filter((entry): entry is [string, Cip30Entry] => isEntry(entry[1]))
    .filter(([, e]) => (seen.has(e.name) ? false : (seen.add(e.name), true)))
    .map(([key, entry]) => ({
      id: `cip30:${key}`,
      name: entry.name,
      ...(entry.icon ? { icon: entry.icon } : {}),
      async connect(read: Client.ReadClient, networkId: 0 | 1) {
        let api: Cip30Api;
        try {
          api = await entry.enable();
        } catch {
          throw new WalletError("refused", "connection refused");
        }
        return connectedFromApi({ providerId: `cip30:${key}`, name: entry.name, ...(entry.icon ? { icon: entry.icon } : {}), api, read, networkId });
      },
    }));
}
