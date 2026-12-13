// External wallets: the ones the user funds cards from, pays network fees
// with and gets paid to. The app never holds their keys.
//
// Every wallet kind implements `WalletProvider`; the registry lists them
// side by side. CIP-30 browser wallets are available now; a GameChanger
// Wallet provider (URL intents) is a planned entry of the same registry.
import type { Client } from "@evolution-sdk/evolution";
import type { ContractClient, Hex, PlutusAddress } from "gcql";

/** A wallet the user picked and authorized. */
export type ConnectedWallet = {
  /** Id of the provider that connected it (e.g. "cip30:eternl"). */
  readonly providerId: string;
  readonly name: string;
  readonly icon?: string;
  /** Bech32 change address: where payouts go. */
  readonly address: string;
  readonly plutusAddress: PlutusAddress;
  /** A client that builds transactions with this wallet's address and UTxOs. */
  readonly client: ContractClient;
  /** Sign an unsigned transaction and submit it through the wallet. Returns the tx hash. */
  signAndSubmit(unsignedTx: Hex): Promise<Hex>;
};

/** A kind of wallet in the picker. */
export interface WalletProvider {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  /** Ask the user to authorize the app; `read` is the app's provider client. */
  connect(read: Client.ReadClient, networkId: 0 | 1): Promise<ConnectedWallet>;
}

/** A wallet that can't be used here (wrong network, refused…), with the reason for the user. */
export class WalletError extends Error {
  constructor(readonly reason: "refused" | "wrong-network" | "unavailable", message: string) {
    super(message);
  }
}
