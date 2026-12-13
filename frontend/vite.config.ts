// Vite build of the web app (app/index.html) and its landing page (index.html).
//
// - `base: "./"`: every URL is relative, so the site also works under a
//   subpath (GitHub Pages).
// - WASM: the local script evaluator (R-OFF-08) ships as a WebAssembly
//   module (ESM integration via vite-plugin-wasm); the es2022 target keeps
//   top-level await native.
// - In development, the read-only indexer proxy (../netlify/functions/chain.mjs)
//   is mounted at /.netlify/functions/chain, so `just frontend` needs no
//   Netlify tooling; it reads frontend/.env like the deployed function reads
//   its environment.
import { resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import wasm from "vite-plugin-wasm";

import { devWallet } from "./dev/devWallet";

const FUNCTION_PATH = "/.netlify/functions/chain";

/** Serve the proxy function inside the dev server. */
function chainFunction(env: Record<string, string>): Plugin {
  return {
    name: "gc-chain-function",
    configureServer(server) {
      server.middlewares.use(FUNCTION_PATH, async (req, res) => {
        const { handle } = await import("../netlify/functions/chain.mjs");
        const origin = `http://${req.headers.host}`;
        const request = new Request(`${origin}${FUNCTION_PATH}${req.url ?? ""}`, {
          method: req.method,
          headers: req.headers.origin ? { origin: String(req.headers.origin) } : {},
        });
        const response: Response = await handle(request, { ...env, URL: origin }, { ip: req.socket.remoteAddress ?? "local" });
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        res.end(Buffer.from(await response.arrayBuffer()));
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, "");
  // Convenience for `just frontend`: without an upstream of its own, the dev
  // proxy reuses the project's Demeter key from the root .env (server side only).
  const root = loadEnv(mode, resolve(import.meta.dirname, ".."), "");
  const network = env.CARDANO_NETWORK || "preprod";
  if (!env.CARDANO_UPSTREAM_URL && root.DEMETER_API_KEY && network !== "devnet") env.CARDANO_UPSTREAM_URL = `https://${root.DEMETER_API_KEY}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;
  return {
    base: "./",
    plugins: [react(), wasm(), chainFunction(env), devWallet(network)],
    worker: { format: "es" },
    resolve: { dedupe: ["@evolution-sdk/evolution", "@evolution-sdk/aiken-uplc", "@noble/hashes", "effect"] },
    build: {
      target: "es2022",
      rollupOptions: { input: { landing: resolve(import.meta.dirname, "index.html"), app: resolve(import.meta.dirname, "app/index.html") } },
    },
    server: { port: 5173 },
  };
});
