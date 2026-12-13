// Wallet runs and their results. A run is persisted before the wallet opens
// (so a redirect or reload loses nothing) and holds no argument: links and
// plans are rebuilt, never stored. A result is untrusted input: it must name
// exactly one intent, correlate with a launched run of that intent and
// wallet, and report its transaction. "Submitted" is not "confirmed": the
// chain monitor confirms (or not) every transaction a result reports.
import type { EscrowParams, Hex } from "gcql";

import { USER_INTENTS, type UserIntent } from "./intents";

export type Role = "funding" | "payout";

/** What the app records when a run's transaction is reported. */
export type RunEffect =
  | { readonly kind: "connect"; readonly roles: readonly Role[] }
  | { readonly kind: "prepare" }
  | {
      readonly kind: "activity";
      readonly type: "payment" | "charge" | "refund" | "recover" | "fund" | "collect";
      readonly amount: bigint;
      readonly walletId?: string;
      readonly card?: number;
      /** A charge: the escrow the Pay creates (its index comes from the wallet's index map). */
      readonly payment?: { readonly readId: string; readonly escrow: EscrowParams };
      /** Collect or merchant refund: the payment it closes. */
      readonly closes?: Hex;
    };

/** launched → done (the wallet reported its transaction, or linked) | failed | dismissed by the user. */
export type RunStatus = "launched" | "done" | "failed" | "dismissed";

export type GcRun = {
  readonly runId: string;
  readonly intent: UserIntent;
  /** Deduplication key of the action (one launched run per key). */
  readonly key: string;
  /** Address that must run it (absent for `connect`). */
  readonly wallet?: string;
  readonly createdAt: number;
  /** After this, an unanswered run is shown as unknown and the chain decides. */
  readonly expiresAt: number;
  readonly status: RunStatus;
  readonly effect: RunEffect;
  readonly txHash?: Hex;
  readonly error?: string;
};

export type Verdict =
  | { readonly kind: "ignored"; readonly reason: "malformed" | "unknown-run" | "duplicate" | "no-result" }
  | { readonly kind: "connected"; readonly run: GcRun; readonly address: string; readonly paymentKeyHash: Hex }
  | { readonly kind: "submitted"; readonly run: GcRun; readonly txHash: Hex; readonly indexMap: Readonly<Record<string, number>>; readonly confirmedByWallet: boolean }
  | { readonly kind: "failed"; readonly run: GcRun; readonly txHash?: Hex; readonly message: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isHex = (v: unknown, bytes: number): v is Hex => typeof v === "string" && new RegExp(`^[0-9a-f]{${2 * bytes}}$`).test(v);
const isIntent = (name: string): name is UserIntent => Object.prototype.hasOwnProperty.call(USER_INTENTS, name);
const text = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/** The output indices the wallet reports (`build.indexMap.output`), as non-negative integers. */
function indexMapOf(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(raw)) {
    const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return undefined;
    out[name] = n;
  }
  return out;
}

/** Validate and correlate a decoded wallet result against the persisted runs. */
export function checkResult(decoded: unknown, runs: readonly GcRun[]): Verdict {
  if (!isRecord(decoded) || !isRecord(decoded.exports)) return { kind: "ignored", reason: "no-result" };
  const names = Object.keys(decoded.exports);
  if (names.length === 0) return { kind: "ignored", reason: "no-result" };
  if (names.length !== 1 || !isIntent(names[0]!)) return { kind: "ignored", reason: "malformed" };
  const intent = names[0]!;
  const receipt = decoded.exports[intent];
  if (!isRecord(receipt) || typeof receipt.runId !== "string") return { kind: "ignored", reason: "malformed" };
  const run = runs.find((r) => r.runId === receipt.runId);
  if (!run) return { kind: "ignored", reason: "unknown-run" };
  if (run.intent !== intent) return { kind: "ignored", reason: "malformed" };
  if (run.status !== "launched") return { kind: "ignored", reason: "duplicate" };
  if (typeof receipt.address !== "string" || !receipt.address.startsWith("addr_test1")) return { kind: "ignored", reason: "malformed" };
  if (run.wallet !== undefined && receipt.address !== run.wallet) return { kind: "failed", run, message: "the intent ran in another wallet than the one connected for this role" };

  if (intent === "connect") {
    if (receipt.network !== "preprod" || !isHex(receipt.paymentKeyHash, 28)) return { kind: "ignored", reason: "malformed" };
    return { kind: "connected", run, address: receipt.address, paymentKeyHash: receipt.paymentKeyHash };
  }

  if (!isHex(receipt.txHash, 32)) return { kind: "ignored", reason: "malformed" };
  const indexMap = indexMapOf(receipt.indexMap);
  if (!indexMap || !isRecord(receipt.transactions)) return { kind: "ignored", reason: "malformed" };
  const report = Object.values(receipt.transactions).find((t) => isRecord(t) && t.txHash === receipt.txHash);
  if (!isRecord(report)) return { kind: "failed", run, txHash: receipt.txHash, message: "the wallet reported no submission of the built transaction" };
  const error = text(report.error) || text(report.errorDetail);
  if (error) return { kind: "failed", run, txHash: receipt.txHash, message: error };
  if (run.effect.kind === "activity" && run.effect.payment && indexMap.protocol === undefined) return { kind: "ignored", reason: "malformed" };
  return { kind: "submitted", run, txHash: receipt.txHash, indexMap, confirmedByWallet: report.status === "confirmed" };
}

/** The launched run of `key`, if any: one action is never launched twice while its result may still arrive. */
export const pendingRun = (runs: readonly GcRun[], key: string, now: number): GcRun | undefined => runs.find((r) => r.key === key && r.status === "launched" && r.expiresAt > now);
