// Read-only proxy from the web app to a Blockfrost-compatible indexer
// (Blockfrost, Demeter, Yaci Store). It keeps the indexer key on the server:
// the key and the upstream URL come from the function's environment and never
// reach the browser.
//
//   GET /.netlify/functions/chain/<path>  →  GET <CARDANO_UPSTREAM_URL>/<path>
//
// Only GET requests to the read paths the app uses are forwarded; everything
// else is 403. Transactions are submitted by the user's wallet, never here.
// CORS is granted only to the site's own origin (Netlify's `URL`) and to the
// origins listed in `CORS_ORIGINS` (comma-separated, e.g. a GitHub Pages
// site). Responses are cached a few seconds on the CDN to spare the quota,
// and each client IP is limited to `RATE_LIMIT` requests per minute (600 by
// default: the owner monitor rescans every opened wallet each 30 s).
//
// No dependencies: the same handler runs on Netlify Functions and inside the
// Vite dev server (frontend/vite.config.ts).

/** Read paths the app needs, relative to the indexer's API root. */
export const ALLOWED_PATHS = [
  /^addresses\/[a-z0-9_]+(\/(utxos|transactions|utxos\/[a-z0-9]+))?$/,
  /^txs\/[0-9a-f]{64}(\/(utxos|cbor|redeemers|metadata))?$/,
  /^scripts\/[0-9a-f]{56}(\/(cbor|json))?$/,
  /^scripts\/datum\/[0-9a-f]{64}(\/cbor)?$/,
  /^assets\/[0-9a-f]{56,120}\/addresses$/,
  /^epochs\/latest\/parameters$/,
  /^blocks\/latest$/,
];

/** Public Blockfrost endpoints, used when no upstream is configured. */
const DEFAULT_UPSTREAMS = {
  mainnet: "https://cardano-mainnet.blockfrost.io/api/v0",
  preprod: "https://cardano-preprod.blockfrost.io/api/v0",
  preview: "https://cardano-preview.blockfrost.io/api/v0",
  devnet: "http://localhost:8080/api/v1",
};

const PREFIX = /^\/?(\.netlify\/functions\/chain|api\/chain)\/?/;
const WINDOW_MS = 60_000;
const CACHE_SECONDS = 5;

/** Requests per IP in the current window (per function instance). */
const hits = new Map();

/** True when `path` (without query) is one of the allowed read paths. */
export const isAllowedPath = (path) => ALLOWED_PATHS.some((re) => re.test(path));

/** The origins allowed to read through the proxy. */
export function allowedOrigins(env) {
  return [env.URL, env.DEPLOY_PRIME_URL, ...(env.CORS_ORIGINS ?? "").split(",")]
    .map((o) => (o ?? "").trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function rateLimited(ip, limit, now) {
  const entry = hits.get(ip);
  if (!entry || now - entry.start >= WINDOW_MS) {
    // Forget the clients whose window ended, so the map holds only active IPs.
    if (!entry) for (const [key, old] of hits) if (now - old.start >= WINDOW_MS) hits.delete(key);
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

/**
 * Handle one request. `env` defaults to the process environment; tests and
 * the dev server pass their own.
 */
export async function handle(request, env = process.env, { now = Date.now(), fetchImpl = fetch, ip = "unknown" } = {}) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const origins = allowedOrigins(env);
  const cors = origin && origins.includes(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};
  const reply = (status, body, headers = {}) => new Response(body, { status, headers: { ...cors, ...headers } });

  if (request.method === "OPTIONS") {
    return reply(204, null, cors["Access-Control-Allow-Origin"] ? { "Access-Control-Allow-Methods": "GET", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" } : {});
  }
  if (request.method !== "GET") return reply(405, "Method not allowed", { Allow: "GET" });
  const path = url.pathname.replace(PREFIX, "");
  if (!isAllowedPath(path)) return reply(403, "Forbidden");
  if (rateLimited(ip, Number(env.RATE_LIMIT ?? 600), now)) return reply(429, "Too many requests", { "Retry-After": "60" });

  const network = env.CARDANO_NETWORK || "preprod";
  const upstream = (env.CARDANO_UPSTREAM_URL || DEFAULT_UPSTREAMS[network] || "").replace(/\/+$/, "");
  if (!upstream) return reply(500, "Indexer not configured");
  const headers = env.CARDANO_API_KEY ? { project_id: env.CARDANO_API_KEY } : {};
  let response;
  try {
    response = await fetchImpl(`${upstream}/${path}${url.search}`, { headers });
  } catch {
    return reply(502, "Indexer unreachable");
  }
  const body = await response.arrayBuffer();
  return reply(response.status, body, {
    "Content-Type": response.headers.get("content-type") ?? "application/json",
    "Cache-Control": response.ok ? `public, max-age=0, s-maxage=${CACHE_SECONDS}` : "no-store",
  });
}

/** Netlify Functions (v2) entry point. */
export default async (request, context) => handle(request, process.env, { ip: context?.ip ?? "unknown" });
