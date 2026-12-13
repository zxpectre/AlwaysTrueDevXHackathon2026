// Development only: the devnet test accounts as wallets of the dev server.
//
// A browser without a Cardano wallet extension cannot test the app on the
// local devnet, so `vite dev` on devnet exposes the off-chain CLI's owner and
// merchant accounts (MNEMONIC, accounts 0 and 1). The page builds every
// transaction itself with the account's address; this middleware only signs
// and submits. It is never part of a build and refuses other networks.
import type { Plugin } from "vite";

import { DEV_WALLET_PATH } from "./devWalletPath";

export { DEV_WALLET_PATH };
const ROLES = ["owner", "merchant"] as const;

export function devWallet(network: string): Plugin {
  return {
    name: "gc-dev-wallet",
    apply: "serve",
    configureServer(server) {
      if (network !== "devnet") return;
      let wallets: Promise<Record<string, { bech32: string; client: unknown }>> | undefined;
      const load = async () => {
        const node = await import("gcql/node");
        const result = node.loadEnv({ network: "devnet", envFiles: ["../.env"] });
        if (!result.ok) throw new Error(`devnet env missing: ${result.missing.join(", ")}`);
        return node.createRoleWallets(result.env);
      };
      server.middlewares.use(DEV_WALLET_PATH, async (req, res) => {
        const reply = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(body));
        };
        try {
          wallets ??= load();
          const all = await wallets;
          const role = (req.url ?? "/").replace(/^\/+/, "");
          if (req.method === "GET" && role === "") return reply(200, ROLES.map((r) => ({ role: r, address: all[r]!.bech32 })));
          if (req.method !== "POST" || !ROLES.includes(role as (typeof ROLES)[number])) return reply(404, { error: "not found" });
          let body = "";
          for await (const chunk of req) body += chunk;
          const { tx } = JSON.parse(body) as { tx: string };
          const { signAndSubmit } = await import("gcql");
          reply(200, { txHash: await signAndSubmit(all[role]!.client as never, tx) });
        } catch (error) {
          wallets = undefined;
          reply(500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
    },
  };
}
