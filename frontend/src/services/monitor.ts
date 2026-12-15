// The owner's monitor (R-OFF-16, R-OFF-09, R-OFF-01, R-OFF-18): read every position of
// the wallet's chain, the Pays made from them and how each ended, then derive
// the cards. It runs when the app opens and every 30 s while visible.
// Refunds are never automatic: the owner is notified and refunds with a tap.
import { confirmationsOf, type HashChain, type Hex, type InstrumentParams, lovelaceOf, type OwnerSnapshot, scanInstrument, type ScanCache } from "gcql";

import { ACTIVITY_LOST_MS, ACTIVITY_RECHECK_MS, REMINDER_BEFORE_MS } from "../config";
import { type CardView, deriveCards } from "../domain/cards";
import type { Activity, ActivityStatus, CardWallet, MerchantPayment, PaymentStatus } from "../state/model";
import type { NetworkSession } from "./network";
import { paymentStatus } from "./terminal";

export type WalletScan = { readonly snapshot: OwnerSnapshot; readonly cards: CardView[]; readonly at: number };

/** Scan one wallet; `cache` keeps confirmed transactions and final escrow outcomes between scans. */
export async function scanWallet(s: NetworkSession, wallet: CardWallet, chain: HashChain, base: InstrumentParams, cache?: ScanCache, now = Date.now()): Promise<WalletScan> {
  const snapshot = await scanInstrument({ contract: s.reader, index: s.index, base, chain, approvals: wallet.approvals, now: BigInt(now), ...(cache ? { cache } : {}) });
  return { snapshot, cards: deriveCards({ snapshot, chain, written: new Set(wallet.written) }), at: now };
}

/**
 * A notice for the owner about one of its cards. `recognized`: the owner
 * made this Pay (a send), so there is nothing to refund unless its
 * destination was burned since.
 */
export type PayNotice = {
  readonly key: string;
  readonly kind: "paid" | "reminder" | "destination-burned" | "value-at-burned";
  readonly card: number;
  readonly amount: bigint;
  readonly until?: bigint;
  readonly recognized: boolean;
};

/**
 * The notices due now. `sent` holds the keys already notified; `scope`
 * tells apart the wallets in keys that carry no transaction hash.
 * - one per new Pay ("12 ₳ paid with Card 7 · Refund before 15:10");
 * - a reminder when an unrecognized Pay has 10 minutes of free refund left;
 * - R-OFF-18: an open send whose destination card was spent from since,
 *   whether or not it can still be refunded (never refunded automatically);
 * - value that reached a card already used (Rescue it before anyone else).
 */
export function dueNotices(scan: WalletScan, sent: ReadonlySet<string>, now = Date.now(), scope = ""): PayNotice[] {
  const out: PayNotice[] = [];
  const due = (n: PayNotice) => {
    if (!sent.has(n.key)) out.push(n);
  };
  for (const card of scan.cards) {
    const pay = card.pay;
    if (card.alert?.kind === "recover" && card.balance) {
      const amount = lovelaceOf(card.balance);
      due({ key: `value:${scope}:${card.position}:${amount}`, kind: "value-at-burned", card: card.number, amount, recognized: true });
    }
    if (!pay || pay.outcome !== "open") continue;
    const amount = lovelaceOf(pay.escrow.amount);
    due({ key: `paid:${pay.txHash}`, kind: "paid", card: card.number, amount, until: pay.escrow.creditUntil, recognized: pay.recognized });
    if (pay.destinationBurned) due({ key: `destination-burned:${pay.txHash}`, kind: "destination-burned", card: card.number, amount, until: pay.escrow.creditUntil, recognized: pay.recognized });
    const left = pay.escrow.cancelUntil - BigInt(now);
    if (!pay.recognized && left > 0n && left <= REMINDER_BEFORE_MS) due({ key: `reminder:${pay.txHash}`, kind: "reminder", card: card.number, amount, until: pay.escrow.cancelUntil, recognized: false });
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

/**
 * The new status of this device's transactions, read in parallel: confirmed
 * once they have `k` confirmations; not completed when the network still does
 * not show them `ACTIVITY_LOST_MS` after submission. A transaction marked not
 * completed is checked again for `ACTIVITY_RECHECK_MS`, so a late inclusion
 * still turns it confirmed (the chain always wins).
 */
export async function activityChanges(s: NetworkSession, activity: readonly Activity[], k: number, now = Date.now()): Promise<{ txHash: Hex; status: ActivityStatus }[]> {
  const watched = activity.filter((a) => a.status === "submitted" || (a.status === "failed" && now - a.at < ACTIVITY_RECHECK_MS));
  const counts = await Promise.all(watched.map((a) => confirmationsOf(s.provider, a.txHash).catch(() => undefined)));
  return watched.flatMap((a, i): { txHash: Hex; status: ActivityStatus }[] => {
    const n = counts[i];
    if (n === undefined) return [];
    if (n >= k) return [{ txHash: a.txHash, status: "confirmed" }];
    if (a.status === "submitted" && n === 0 && now - a.at > ACTIVITY_LOST_MS) return [{ txHash: a.txHash, status: "failed" }];
    return [];
  });
}
