// The persisted app state of one network (`gc.<network>.state`) and its
// reducer. Everything here is serializable (bigints are written as "123n").
// The chain is the source of truth: this state is a cache plus the user's
// own choices (names, approvals, written tags, preferences).
import { type Approval, type EscrowParams, type Hex, type OutRef, sameAddress } from "gcql";

import { CARDS_DEFAULT, STATE_VERSION, type WindowPreset } from "../config";
import type { ActivityEffect, GcRun } from "../gc/returns";
import type { Language, StringKey } from "../i18n/strings";
import { ada, formatTime } from "../domain/money";

export type Theme = "dark" | "light";

/** A GC Card wallet: one master secret (sealed in the vault) and its chain. */
export type CardWallet = {
  readonly id: string;
  readonly name: string;
  /** Wallet index: selects the chain derived from the secret. */
  readonly index: number;
  readonly cancelWindow: bigint;
  readonly creditWindow: bigint;
  readonly preset: WindowPreset;
  /** Card numbers written to tags. */
  readonly written: readonly number[];
  /** The owner's own Pays (R-OFF-16); `id` tells apart the Pays of one send split in several transactions (each approval recognizes one Pay). */
  readonly approvals: readonly (Approval & { readonly id?: string })[];
  readonly archived: boolean;
  readonly createdAt: number;
  /**
   * Lock of card 0 (public): the same words and wallet number always give the
   * same value, whatever the windows. Two wallets must never share it, or a
   * reveal in one would expose the other's locks.
   */
  readonly lock0?: Hex;
};

/** The GameChanger Wallet linked by the `connect` intent (a Preprod payment-key address). */
export type LinkedWallet = { readonly address: string; readonly paymentKeyHash: Hex; readonly connectedAt: number };

/** Status of a merchant's payment (the Charge timeline). */
export type PaymentStatus = "sent" | "confirming" | "available" | "collected" | "refunded" | "failed";

/**
 * A payment this device submitted (R-OFF-01: only its own Pays): a charge of
 * the merchant's terminal, or a send from one of the owner's cards
 * (`walletId`), which this app delivers to its destination once available.
 */
export type MerchantPayment = {
  readonly txHash: Hex;
  /** Idempotency key of the card read that produced it. */
  readonly readId: string;
  readonly escrow: EscrowParams;
  readonly escrowRef: OutRef;
  readonly status: PaymentStatus;
  readonly submittedAt: number;
  /** The transaction that collected or refunded it. */
  readonly closingTx?: Hex;
  /** A send from this card wallet (absent: a charge). */
  readonly walletId?: string;
};

export type ActivityType = "payment" | "charge" | "refund" | "recover" | "fund" | "collect";
export type ActivityStatus = "submitted" | "confirmed" | "failed";

/** A transaction this device submitted, until the network confirms it. */
export type Activity = {
  readonly txHash: Hex;
  readonly type: ActivityType;
  readonly amount: bigint;
  readonly at: number;
  readonly status: ActivityStatus;
  readonly walletId?: string;
  readonly card?: number;
  readonly counterparty?: string;
};

/** A local/network difference, recorded for export (the network always wins). */
export type LogEntry = { readonly at: number; readonly message: string };

/** How cards are carried: NFC tags (default where the browser writes tags) or printed QR codes. */
export type Medium = "nfc" | "qr";
/** How GameChanger Wallet opens: a popup window over the app, or this tab (it comes back when done). */
export type LaunchMode = "popup" | "redirect";

export type Prefs = {
  readonly language: Language;
  readonly theme: Theme;
  readonly cardsPerWallet: number;
  /** The service fee is added to the price (default) or deducted from it. */
  readonly confirmations: number;
  readonly notifications: boolean;
  /** Unset: NFC when this browser writes tags, QR otherwise. */
  readonly medium?: Medium;
  /** Write and verify several cards in a row (off: one card at a time). */
  readonly bulk: boolean;
  readonly sounds: boolean;
  /** Unset: a popup on desktop, this tab on phones. */
  readonly launchMode?: LaunchMode;
  /** Opened wallets lock after this many idle minutes (0: when the tab closes). */
  readonly autoLockMinutes: number;
  /** Balances stay hidden until a card is opened. */
  readonly hideBalances: boolean;
};

/** The card medium: NFC only where this browser writes tags (the chosen one, else NFC), QR otherwise. */
export const mediumOf = (prefs: Pick<Prefs, "medium">, nfc = typeof window !== "undefined" && "NDEFReader" in window): Medium => (nfc ? (prefs.medium ?? "nfc") : "qr");

export const DEFAULT_PREFS = { cardsPerWallet: CARDS_DEFAULT, notifications: false, bulk: false, sounds: true, autoLockMinutes: 15, hideBalances: false } as const satisfies Partial<Prefs>;

export type AppState = {
  readonly version: number;
  readonly prefs: Prefs;
  readonly wallets: readonly CardWallet[];
  readonly currentWalletId?: string;
  /**
   * The external wallet (GameChanger Wallet): it adds funds, pays network
   * fees and receives charges. It can be replaced at any time; the card
   * wallets never depend on it.
   */
  readonly external?: LinkedWallet;
  readonly payments: readonly MerchantPayment[];
  readonly activity: readonly Activity[];
  readonly log: readonly LogEntry[];
  /** Intents launched in GameChanger Wallet, newest first (no arguments are kept). */
  readonly runs: readonly GcRun[];
  /** Tx hashes already notified to the owner, and reminders sent. */
  readonly notified: readonly string[];
  /** The owner's notifications, newest first (the bell). */
  readonly inbox: readonly Notice[];
};

/**
 * Something the owner should know about one of its cards:
 * - `paid`: a Pay from the card (the owner's own send, or a charge);
 * - `reminder`: an unrecognized Pay has little free refund time left;
 * - `destination-burned`: an open send pays a card that was spent from
 *   since (R-OFF-18): whoever saw that card could take the payment, so the
 *   owner may refund it while it can still be refunded;
 * - `value-at-burned`: value reached a card that was already used: move it
 *   on (Rescue) before someone else does.
 */
export type NoticeKind = "paid" | "sent" | "reminder" | "destination-burned" | "value-at-burned";
/** A notice in the user's words (the bell, a toast, a system notification). */
export function noticeText(t: (key: StringKey, vars?: Record<string, string | number>) => string, lang: Language, n: Notice): string {
  const time = n.until !== undefined ? formatTime(n.until, lang) : "";
  const amount = ada(n.amount, lang);
  switch (n.kind) {
    case "paid":
      return t("notify.paid", { amount, n: n.card, time });
    case "sent":
      return t("notify.sent", { amount, n: n.card, time });
    case "reminder":
      return t("notify.reminder", { time });
    case "destination-burned":
      return t("notify.destinationBurned", { amount, n: n.card, time });
    case "value-at-burned":
      return t("notify.valueAtBurned", { amount, n: n.card });
  }
}

export type Notice = {
  /** Deduplication key (also kept in `notified`). */
  readonly key: string;
  readonly kind: NoticeKind;
  readonly walletId: string;
  readonly card: number;
  readonly amount: bigint;
  /** The deadline the notice is about (refund before, free refund until), if any. */
  readonly until?: bigint;
  readonly at: number;
  readonly read: boolean;
};

export const initialState = (language: Language, confirmations: number, theme: Theme = "dark"): AppState => ({
  version: STATE_VERSION,
  prefs: { ...DEFAULT_PREFS, language, theme, confirmations },
  wallets: [],
  payments: [],
  activity: [],
  log: [],
  runs: [],
  notified: [],
  inbox: [],
});

export type Action =
  | { type: "prefs"; prefs: Partial<Prefs> }
  | { type: "wallet/add"; wallet: CardWallet }
  | { type: "wallet/update"; id: string; patch: Partial<Pick<CardWallet, "name" | "archived" | "cancelWindow" | "creditWindow" | "preset" | "lock0">> }
  | { type: "wallet/remove"; id: string }
  | { type: "wallet/select"; id: string }
  | { type: "wallet/written"; id: string; card: number; written: boolean }
  | { type: "wallet/approve"; id: string; approval: Approval & { readonly id?: string } }
  | { type: "linked"; wallet: LinkedWallet | undefined }
  | { type: "run/add"; run: GcRun }
  | { type: "run/update"; runId: string; patch: Partial<Pick<GcRun, "status" | "txHash" | "error">> }
  | { type: "payment/add"; payment: MerchantPayment }
  | { type: "payment/update"; txHash: Hex; patch: Partial<Pick<MerchantPayment, "status" | "closingTx">> }
  | { type: "activity/add"; activity: Activity }
  | { type: "activity/status"; txHash: Hex; status: ActivityStatus }
  | { type: "log"; message: string; at: number }
  | { type: "notified"; key: string }
  | { type: "inbox/add"; notice: Notice }
  | { type: "inbox/read" }
  | { type: "inbox/clear" }
  | { type: "reset"; state: AppState };

/**
 * The owner's transactions of `walletId` that the wallet submitted and the
 * network has not confirmed yet. While one exists, the card's balance is about
 * to change, so no other owner action is offered (a second deposit would
 * split the card; a second spend would fail).
 */
export const unconfirmedFor = (state: Pick<AppState, "activity">, walletId: string): readonly Activity[] =>
  state.activity.filter((a) => a.walletId === walletId && a.status === "submitted");

/** The merchant terminal's own charges (not the owner's sends). */
export const chargesOf = (state: Pick<AppState, "payments">): readonly MerchantPayment[] => state.payments.filter((p) => p.walletId === undefined);

/** The sends from a card wallet, which this app delivers once available. */
export const sendsOf = (state: Pick<AppState, "payments">, walletId: string): readonly MerchantPayment[] => state.payments.filter((p) => p.walletId === walletId);

/** Runs still waiting for GameChanger Wallet (opened, not answered, not expired). */
export const waitingRuns = (state: Pick<AppState, "runs">, now: number): readonly GcRun[] => state.runs.filter((r) => r.status === "launched" && r.expiresAt > now);

const LOG_LIMIT = 500;
const RUN_LIMIT = 100;
const INBOX_LIMIT = 100;

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "prefs":
      return { ...state, prefs: { ...state.prefs, ...action.prefs } };
    case "wallet/add":
      return { ...state, wallets: [...state.wallets, action.wallet], currentWalletId: action.wallet.id };
    case "wallet/update":
      return { ...state, wallets: state.wallets.map((w) => (w.id === action.id ? { ...w, ...action.patch } : w)) };
    case "wallet/remove": {
      const wallets = state.wallets.filter((w) => w.id !== action.id);
      const current = state.currentWalletId === action.id ? wallets.find((w) => !w.archived)?.id : state.currentWalletId;
      return { ...state, wallets, ...(current ? { currentWalletId: current } : { currentWalletId: undefined }) };
    }
    case "wallet/select":
      return { ...state, currentWalletId: action.id };
    case "wallet/written":
      return {
        ...state,
        wallets: state.wallets.map((w) =>
          w.id !== action.id ? w : { ...w, written: action.written ? [...new Set([...w.written, action.card])].sort((a, b) => a - b) : w.written.filter((n) => n !== action.card) },
        ),
      };
    case "wallet/approve":
      // One approval per Pay: the same send reported twice (wallet return and chain recovery) is recorded once.
      return { ...state, wallets: state.wallets.map((w) => (w.id === action.id && !w.approvals.some((a) => a.id === action.approval.id && a.lock === action.approval.lock && sameAddress(a.merchant, action.approval.merchant)) ? { ...w, approvals: [...w.approvals, action.approval] } : w)) };
    case "linked":
      if (action.wallet) return { ...state, external: action.wallet };
      return without(state, "external");
    case "run/add":
      return state.runs.some((r) => r.runId === action.run.runId) ? state : { ...state, runs: [action.run, ...state.runs].slice(0, RUN_LIMIT) };
    case "run/update":
      return { ...state, runs: state.runs.map((r) => (r.runId === action.runId ? { ...r, ...action.patch } : r)) };
    case "payment/add":
      return state.payments.some((p) => p.txHash === action.payment.txHash || p.readId === action.payment.readId) ? state : { ...state, payments: [action.payment, ...state.payments] };
    case "payment/update":
      return { ...state, payments: state.payments.map((p) => (p.txHash === action.txHash ? { ...p, ...action.patch } : p)) };
    case "activity/add":
      return state.activity.some((a) => a.txHash === action.activity.txHash) ? state : { ...state, activity: [action.activity, ...state.activity] };
    case "activity/status": {
      const activity = state.activity.map((a) => (a.txHash === action.txHash ? { ...a, status: action.status } : a));
      if (action.status !== "failed") return { ...state, activity };
      // A settlement the network never took no longer holds its payment: Collect or Refund is offered again.
      const payments = state.payments.map((p) => {
        if (p.closingTx !== action.txHash) return p;
        const { closingTx: _dropped, ...rest } = p;
        return rest;
      });
      return { ...state, activity, payments };
    }
    case "log":
      return { ...state, log: [...state.log, { at: action.at, message: action.message }].slice(-LOG_LIMIT) };
    case "notified":
      return state.notified.includes(action.key) ? state : { ...state, notified: [...state.notified, action.key].slice(-LOG_LIMIT) };
    case "inbox/add":
      if (state.inbox.some((n) => n.key === action.notice.key)) return state;
      return { ...state, inbox: [action.notice, ...state.inbox].slice(0, INBOX_LIMIT), notified: state.notified.includes(action.notice.key) ? state.notified : [...state.notified, action.notice.key].slice(-LOG_LIMIT) };
    case "inbox/read":
      return state.inbox.some((n) => !n.read) ? { ...state, inbox: state.inbox.map((n) => (n.read ? n : { ...n, read: true })) } : state;
    case "inbox/clear":
      return { ...state, inbox: [] };
    case "reset":
      return action.state;
  }
}

const without = <T extends object, K extends keyof T>(o: T, key: K): Omit<T, K> => {
  const { [key]: _dropped, ...rest } = o;
  return rest;
};

type LegacyRun = Omit<GcRun, "effect"> & { effect: GcRun["effect"] | { kind: "collectAll"; items: readonly { closes: Hex; amount: bigint }[] } };
type Legacy = Omit<AppState, "inbox" | "runs"> & { inbox?: readonly Notice[]; runs: readonly LegacyRun[]; funding?: LinkedWallet; payout?: LinkedWallet; prefs: Prefs & { showErase?: boolean; serviceFee?: string; onboarded?: boolean } };

/** A run stored before batches were generic: Collect all becomes a batch of collects. */
const migrateRun = (r: LegacyRun): GcRun =>
  r.effect.kind === "collectAll" ? { ...r, effect: { kind: "batch", items: r.effect.items.map((i): ActivityEffect => ({ kind: "activity", type: "collect", amount: i.amount, closes: i.closes })) } } : { ...r, effect: r.effect };

/** Preferences that no longer exist: the erase switch, the service fee mode (it is always deducted from the price) and the onboarding flag (there is no onboarding). */
const dropRetired = ({ showErase: _showErase, serviceFee: _serviceFee, onboarded: _onboarded, ...kept }: Legacy["prefs"]): Prefs => kept;

/**
 * The stored state in the current version:
 * - version 1 (browser-extension wallets) keeps everything but its wallet
 *   links, which GameChanger Wallet replaces;
 * - version 2 (a funding and a payout wallet) keeps the payout wallet, else
 *   the funding one, as the external wallet;
 * - every version drops retired preferences, starts an empty inbox if it
 *   had none, and turns a stored Collect all run into a batch run;
 * - any other version is not migrated (the app starts clean and the chain
 *   rebuilds it).
 */
export function migrate(stored: unknown): AppState | undefined {
  if (typeof stored !== "object" || stored === null) return undefined;
  const s = stored as Legacy;
  const runs = Array.isArray(s.runs) ? s.runs.map(migrateRun) : [];
  if (s.version === STATE_VERSION) return { ...s, runs, inbox: s.inbox ?? [], prefs: dropRetired(s.prefs) };
  if ((s.version !== 1 && s.version !== 2) || !Array.isArray(s.wallets)) return undefined;
  const { funding, payout, prefs, ...rest } = s;
  const external = s.version === 2 ? (payout ?? funding) : undefined;
  return { ...rest, version: STATE_VERSION, prefs: { ...DEFAULT_PREFS, ...dropRetired(prefs) }, runs: s.version === 1 ? [] : runs, inbox: [], ...(external ? { external } : {}) };
}
