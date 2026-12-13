// The Universal Dapp Connector transport: an intent becomes a GameChanger
// Wallet URL (encoded by the official library, which is loaded on first use),
// the wallet runs it and comes back to this page with `?result=<message>`.
//
// The callback may land in a new tab while the launching tab is still open.
// That tab hands the raw message to the launcher over a BroadcastChannel and
// closes; only one tab ever applies a result, so the persisted state of the
// two tabs never races. With no launcher alive, the landing tab applies it.
import type { Gcscript } from "./intents";

type GcLib = typeof import("@gamechanger-finance/gc").default;
let lib: Promise<GcLib> | undefined;
const gcLib = (): Promise<GcLib> => (lib ??= import("@gamechanger-finance/gc").then((m) => m.default));

/** Where the wallet returns: this page without query or fragment (the result arrives as `?result=`). */
export const returnUrl = (loc: Pick<Location, "origin" | "pathname"> = location): string => `${loc.origin}${loc.pathname}`;

/** The wallet URL of `script`, checked by decoding it back (the wallet must run exactly this intent and arguments). */
export async function intentUrl(script: Gcscript, returnTo: string): Promise<string> {
  const gc = await gcLib();
  const input = { ...script, returnURLPattern: returnTo };
  const url = await gc.encode.url({ input: JSON.stringify(input), apiVersion: "2", network: "preprod", encoding: "gzip" });
  const decoded = await gc.encodings.msg.decoder(new URL(url).pathname.split("/").pop() ?? "");
  if (JSON.stringify(decoded) !== JSON.stringify(input)) throw new Error("the wallet URL does not decode to the intent");
  return url;
}

/** Decode a wallet result message. */
export async function decodeResult(raw: string): Promise<unknown> {
  const gc = await gcLib();
  return gc.encodings.msg.decoder(raw);
}

/**
 * Open the wallet: a new tab when the browser allows it, otherwise this tab
 * (the pending run is persisted before, so the redirect loses nothing).
 */
export function openWallet(url: string): "tab" | "redirect" {
  const tab = window.open(url, "_blank");
  if (tab) return "tab";
  location.assign(url);
  return "redirect";
}

/** Take the wallet's `?result=` from this page's URL and remove it from the address bar and history entry. */
export function takeResult(): string | undefined {
  const url = new URL(location.href);
  const raw = url.searchParams.get("result");
  if (raw === null) return undefined;
  url.searchParams.delete("result");
  history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  return raw;
}

const CHANNEL = "gc-card-wallet";
type Message = { kind: "result"; raw: string; id: string } | { kind: "taken"; id: string };

/**
 * Listen for results handed over by callback tabs. `apply` resolves true when
 * this tab launched the run the result belongs to; only then is the sender
 * told it was taken (so it can close).
 */
export function listenForResults(apply: (raw: string) => Promise<boolean>): () => void {
  if (typeof BroadcastChannel === "undefined") return () => undefined;
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<Message>) => {
    const m = event.data;
    if (m?.kind !== "result" || typeof m.raw !== "string") return;
    void apply(m.raw).then((mine) => mine && channel.postMessage({ kind: "taken", id: m.id } satisfies Message), () => undefined);
  };
  return () => channel.close();
}

/**
 * Hand `raw` to an open GC Card tab. Resolves true when one took it (this
 * tab can close), false when none answered within `waitMs`.
 */
export function handOver(raw: string, waitMs = 3_000): Promise<boolean> {
  if (typeof BroadcastChannel === "undefined") return Promise.resolve(false);
  const channel = new BroadcastChannel(CHANNEL);
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const done = (taken: boolean) => {
      window.clearTimeout(timer);
      channel.close();
      resolve(taken);
    };
    const timer = window.setTimeout(() => done(false), waitMs);
    channel.onmessage = (event: MessageEvent<Message>) => event.data?.kind === "taken" && event.data.id === id && done(true);
    channel.postMessage({ kind: "result", raw, id } satisfies Message);
  });
}
