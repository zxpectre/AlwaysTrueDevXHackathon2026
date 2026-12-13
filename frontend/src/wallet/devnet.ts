// Development only (`vite dev` on devnet): the dev server's test accounts as
// wallets. Transactions are built here with the account's address and UTxOs
// from the network; the dev server signs and submits them (see dev/devWallet.ts).
import { fromBech32 } from "gcql";

import { DEV_WALLET_PATH as PATH } from "../../dev/devWalletPath";

import type { ConnectedWallet, WalletProvider } from "./types";
import { WalletError } from "./types";

const ROLES = [
  { role: "owner", name: "Devnet owner" },
  { role: "merchant", name: "Devnet merchant" },
] as const;

export const devnetProviders = (): WalletProvider[] =>
  ROLES.map(({ role, name }) => ({
    id: `devnet:${role}`,
    name,
    async connect(read, networkId): Promise<ConnectedWallet> {
      if (networkId !== 0) throw new WalletError("wrong-network", "devnet only");
      const res = await fetch(PATH).catch(() => undefined);
      if (!res?.ok) throw new WalletError("unavailable", "dev wallet unavailable");
      const accounts = (await res.json()) as { role: string; address: string }[];
      const address = accounts.find((a) => a.role === role)?.address;
      if (!address) throw new WalletError("unavailable", "dev wallet unavailable");
      return {
        providerId: `devnet:${role}`,
        name,
        address,
        plutusAddress: fromBech32(address),
        client: read.withAddress(address),
        async signAndSubmit(tx) {
          const r = await fetch(`${PATH}/${role}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tx }) });
          const body = (await r.json()) as { txHash?: string; error?: string };
          if (!r.ok || !body.txHash) throw new Error(body.error ?? "submit failed");
          return body.txHash;
        },
      };
    },
  }));
