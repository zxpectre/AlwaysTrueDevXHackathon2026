// Wallet runs and their results. A run is persisted before the wallet opens
// (so a redirect or reload loses nothing) and holds no argument: links and
// plans are rebuilt, never stored. A result is untrusted input: it must name
// exactly one intent, correlate with a launched run of that intent and
// wallet, and report its transaction. "Submitted" is not "confirmed": the
// chain monitor confirms (or not) every transaction a result reports.
import type { Approval, EscrowParams, Hex } from "gcql";

import { batchKey, USER_INTENTS, type UserIntent } from "./intents";

/** An approval the app records for the owner's own Pay; `id` tells apart the Pays of one send split in several transactions. */
export type RecordedApproval = Approval & { readonly id?: string };

/** What the app records when one transaction of a run is reported. */
export type ActivityEffect = {
  readonly kind: "activity";
  readonly type: "payment" | "charge" | "refund" | "recover" | "fund" | "collect";
  readonly amount: bigint;
  readonly walletId?: string;
  readonly card?: number;
  /** A Pay: the escrow it creates (its index comes from the wallet's index map); `walletId` for a send from a card. */
  readonly payment?: { readonly readId: string; readonly escrow: EscrowParams; readonly walletId?: string };
  /** A send from a card: the owner's own Pay, recognized once the wallet reports it (never flagged as someone else's). */
  readonly approval?: RecordedApproval;
  /** Collect or merchant refund: the payment it closes. */
  readonly closes?: Hex;
};

/** What the app records when a run's transactions are reported. */
export type RunEffect =
  | { readonly kind: "connect" }
  | { readonly kind: "prepare" }
  | ActivityEffect
  /** Several transactions with one approval (Collect all, a send or a move split by R-OFF-07): one effect per transaction, in the order of the script's items. */
  | { readonly kind: "batch"; readonly items: readonly ActivityEffect[] };

/** The card wallet a run acts for (a send, a move, a delivery), if any. */
export const runWallet = (effect: RunEffect): string | undefined => (effect.kind === "activity" ? effect.walletId : effect.kind === "batch" ? effect.items[0]?.walletId : undefined);

/** The intents that run several transactions (`batchKey(i)` items). */
export const BATCH_INTENTS: readonly UserIntent[] = ["releaseAll", "payAll", "refundOwnerAll"];

/** What a run is to the user: an owner's send is a Pay too, but not a charge. */
export function runLabel(run: Pick<GcRun, "intent" | "effect">): UserIntent | "send" | "deliver" {
  const own = run.effect.kind === "activity" && run.effect.walletId !== undefined;
  if ((run.intent === "pay" || run.intent === "payAll") && own) return "send";
  if (run.intent === "release" && own) return "deliver";
  return run.intent;
}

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
  | { readonly kind: "failed"; readonly run: GcRun; readonly txHash?: Hex; readonly message: string }
  /** A batch run: each item's transaction, submitted or not (one may fail while the others land). */
  | { readonly kind: "batch"; readonly run: GcRun; readonly items: readonly ({ readonly ok: true; readonly txHash: Hex; readonly indexMap: Readonly<Record<string, number>> } | { readonly ok: false; readonly txHash?: Hex; readonly message: string })[] };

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
  if (run.wallet !== undefined && receipt.address !== run.wallet) return { kind: "failed", run, message: "the intent ran in another wallet than the one connected to GC Card" };

  if (intent === "connect") {
    if (receipt.network !== "preprod" || !isHex(receipt.paymentKeyHash, 28)) return { kind: "ignored", reason: "malformed" };
    return { kind: "connected", run, address: receipt.address, paymentKeyHash: receipt.paymentKeyHash };
  }

  if (BATCH_INTENTS.includes(intent)) {
    if (run.effect.kind !== "batch" || !isRecord(receipt.items) || !isRecord(receipt.transactions)) return { kind: "ignored", reason: "malformed" };
    const reports = Object.values(receipt.transactions).filter(isRecord);
    const items = run.effect.items.map((effect, i) => {
      const entry = (receipt.items as Record<string, unknown>)[batchKey(i)];
      const txHash = isRecord(entry) ? entry.txHash : undefined;
      if (!isHex(txHash, 32)) return { ok: false as const, message: "the wallet reported no transaction for this item" };
      const report = reports.find((t) => t.txHash === txHash);
      const error = report ? text(report.error) || text(report.errorDetail) : "the wallet reported no submission of this transaction";
      if (error) return { ok: false as const, txHash, message: error };
      const indexMap = indexMapOf(isRecord(entry) ? entry.indexMap : undefined);
      // A Pay must report where its escrow is.
      if (!indexMap || (effect.payment && indexMap.protocol === undefined)) return { ok: false as const, txHash, message: "the wallet reported no output index for this transaction" };
      return { ok: true as const, txHash, indexMap };
    });
    return { kind: "batch", run, items };
  }

  if (run.effect.kind === "batch" || !isHex(receipt.txHash, 32)) return { kind: "ignored", reason: "malformed" };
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
