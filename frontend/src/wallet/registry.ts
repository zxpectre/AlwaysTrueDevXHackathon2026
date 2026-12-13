// Every wallet kind the picker offers. GameChanger Wallet joins this list as
// one more provider (URL intents) when its adapter lands. The devnet test
// accounts appear only in `vite dev` on devnet.
import { cip30Providers } from "./cip30";
import { devnetProviders } from "./devnet";
import type { WalletProvider } from "./types";

import type { Network } from "../config";

/** The wallets available in this browser on `network`. */
export function walletProviders(network: Network): WalletProvider[] {
  const devnet = import.meta.env.DEV && network === "devnet" ? devnetProviders() : [];
  return [...cip30Providers(), ...devnet];
}

/** A provider by id (to reconnect a remembered wallet). */
export const findProvider = (network: Network, id: string): WalletProvider | undefined => walletProviders(network).find((p) => p.id === id);
