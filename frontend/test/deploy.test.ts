// The deploy surface: the read-only proxy and the generated config.js.
import { describe, expect, it } from "vitest";

import { handle, isAllowedPath } from "../../netlify/functions/chain.mjs";
import { buildConfig, parseDotenv, SERVER_ONLY } from "../build-config.mjs";

const SITE = "https://gccard.example";
const env = { URL: SITE, CARDANO_NETWORK: "preprod", CARDANO_UPSTREAM_URL: "https://upstream.example/api/v0", CARDANO_API_KEY: "secret-key" };
const ok = async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });

describe("indexer proxy", () => {
  it("forwards allowed reads with the key and caches them briefly", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => ((seen = { url, headers: init.headers }), ok())) as unknown as typeof fetch;
    const res = await handle(new Request(`${SITE}/.netlify/functions/chain/blocks/latest`, { headers: { origin: SITE } }), env, { fetchImpl, ip: "a" });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ url: "https://upstream.example/api/v0/blocks/latest", headers: { project_id: "secret-key" } });
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(res.headers.get("cache-control")).toContain("s-maxage=");
  });
  it("refuses paths outside the allow list, writes and submissions", async () => {
    for (const path of ["tx/submit", "utils/txs/evaluate", "accounts/stake1u9", "addresses/addr_test1x/../../x", "network"]) {
      expect(isAllowedPath(path)).toBe(false);
      expect((await handle(new Request(`${SITE}/.netlify/functions/chain/${path}`), env, { fetchImpl: ok, ip: "b" })).status).toBe(403);
    }
    expect((await handle(new Request(`${SITE}/.netlify/functions/chain/blocks/latest`, { method: "POST", body: "x" }), env, { fetchImpl: ok, ip: "b" })).status).toBe(405);
    expect(isAllowedPath(`txs/${"a".repeat(64)}/cbor`)).toBe(true);
    expect(isAllowedPath("addresses/addr_test1qqq/utxos")).toBe(true);
  });
  it("grants no CORS to a foreign origin", async () => {
    const res = await handle(new Request(`${SITE}/.netlify/functions/chain/blocks/latest`, { headers: { origin: "https://evil.example" } }), env, { fetchImpl: ok, ip: "c" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
  it("limits requests per IP", async () => {
    const limited = { ...env, RATE_LIMIT: "2" };
    const call = () => handle(new Request(`${SITE}/.netlify/functions/chain/blocks/latest`), limited, { fetchImpl: ok, ip: "d", now: 1 });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
  });
});

describe("config.js", () => {
  it("never contains the indexer key or upstream", async () => {
    const config = await buildConfig({ ...env, GA_TOKEN: "" });
    const text = JSON.stringify(config);
    for (const key of SERVER_ONLY) expect(text).not.toContain(env[key as keyof typeof env]);
    expect(config).toMatchObject({ network: "preprod", apiUrl: "/.netlify/functions/chain", deploymentUrl: "./deployment.preprod.json", gaToken: "" });
  });
  it("rejects an unknown network and reads dotenv files", async () => {
    await expect(buildConfig({ CARDANO_NETWORK: "testnet" })).rejects.toThrow();
    expect(parseDotenv("# c\nA=1\nB='two'\n")).toEqual({ A: "1", B: "two" });
  });
  it("reads the devnet slot timing from its genesis", async () => {
    const chain = { networkMagic: 42, epochLength: 500, zeroTime: "1", zeroSlot: "0", slotLength: 1000 };
    const config = (await buildConfig({ CARDANO_NETWORK: "devnet" }, { fetchDevnetChain: async () => chain })) as { chain?: unknown };
    expect(config.chain).toEqual(chain);
  });
});
