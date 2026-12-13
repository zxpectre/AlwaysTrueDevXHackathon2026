// The owner's monitor (R-OFF-16, R-OFF-09, R-OFF-01): read every position of
// the wallet's chain, the Pays made from them and how each ended, then derive
// the cards. It runs when the app opens and every 30 s while visible.
// Refunds are never automatic: the owner is notified and refunds with a tap.
import { confirmationsOf, type HashChain, type Hex, type InstrumentParams, lovelaceOf, type OwnerSnapshot, scanInstrument, type ScanCache } from "gcql";

import { REMINDER_BEFORE_MS } from "../config";
import { type CardView, deriveCards } from "../domain/cards";
import type { Activity, CardWallet, MerchantPayment, PaymentStatus } from "../state/model";
import type { NetworkSession } from "./network";
import { paymentStatus } from "./terminal";

export type WalletScan = { readonly snapshot: OwnerSnapshot; readonly cards: CardView[]; readonly at: number };

/** Scan one wallet; `cache` keeps confirmed transactions and final escrow outcomes between scans. */
export async function scanWallet(s: NetworkSession, wallet: CardWallet, chain: HashChain, base: InstrumentParams, cache?: ScanCache, now = Date.now()): Promise<WalletScan> {
  const snapshot = await scanInstrument({ contract: s.reader, index: s.index, base, chain, approvals: wallet.approvals, now: BigInt(now), ...(cache ? { cache } : {}) });
  return { snapshot, cards: deriveCards({ snapshot, chain, written: new Set(wallet.written) }), at: now };
}

/** A notice for the owner about a Pay from one of its cards. */
export type PayNotice = { readonly key: string; readonly kind: "paid" | "reminder"; readonly card: number; readonly amount: bigint; readonly until: bigint };

/**
 * The notices due now: one per new Pay ("12 ₳ paid with Card 7 · Refund
 * before 15:10"), and a reminder when an unrecognized Pay has 10 minutes of
 * free refund left. `sent` holds the keys already notified.
 */
export function dueNotices(scan: WalletScan, sent: ReadonlySet<string>, now = Date.now()): PayNotice[] {
  const out: PayNotice[] = [];
  for (const card of scan.cards) {
    const pay = card.pay;
    if (!pay || pay.outcome !== "open") continue;
    const amount = lovelaceOf(pay.escrow.amount);
    const paidKey = `paid:${pay.txHash}`;
    if (!sent.has(paidKey)) out.push({ key: paidKey, kind: "paid", card: card.number, amount, until: pay.escrow.creditUntil });
    const left = pay.escrow.cancelUntil - BigInt(now);
    const reminderKey = `reminder:${pay.txHash}`;
    if (!pay.recognized && left > 0n && left <= REMINDER_BEFORE_MS && !sent.has(reminderKey)) out.push({ key: reminderKey, kind: "reminder", card: card.number, amount, until: pay.escrow.cancelUntil });
  }
  return out;
}

const FINAL: readonly PaymentStatus[] = ["collected", "refunded", "failed"];

/** The merchant payments whose status changed, read in parallel (an unreadable one keeps its status). */
export async function paymentChanges(s: NetworkSession, payments: readonly MerchantPayment[], k: number, now = Date.now()): Promise<{ txHash: Hex; status: PaymentStatus }[]> {
  const open = payments.filter((p) => !FINAL.includes(p.status));
  const next = await Promise.all(open.map((p) => paymentStatus(s, p, k, now).catch(() => p.status)));
  return open.flatMap((p, i) => (next[i] !== p.status ? [{ txHash: p.txHash, status: next[i]! }] : []));
}

/** This device's submitted transactions that now have `k` confirmations, read in parallel. */
export async function confirmedActivity(s: NetworkSession, activity: readonly Activity[], k: number): Promise<Hex[]> {
  const pending = activity.filter((a) => a.status === "submitted");
  const counts = await Promise.all(pending.map((a) => confirmationsOf(s.provider, a.txHash).catch(() => 0)));
  return pending.flatMap((a, i) => (counts[i]! >= k ? [a.txHash] : []));
}
