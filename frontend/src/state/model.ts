// The persisted app state of one network (`gc.<network>.state`) and its
// reducer. Everything here is serializable (bigints are written as "123n").
// The chain is the source of truth: this state is a cache plus the user's
// own choices (names, approvals, written tags, preferences).
import type { Approval, EscrowParams, Hex, OutRef } from "gcql";

import { CARDS_DEFAULT, STATE_VERSION, type WindowPreset } from "../config";
import type { GcRun, Role } from "../gc/returns";
import type { Language } from "../i18n/strings";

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
  /** Pays the owner marked as theirs (R-OFF-16 recognition). */
  readonly approvals: readonly Approval[];
  readonly archived: boolean;
  readonly createdAt: number;
};

/** A GameChanger Wallet address linked to a role by its `connect` intent (a Preprod payment-key address). */
export type LinkedWallet = { readonly address: string; readonly paymentKeyHash: Hex; readonly connectedAt: number };

/** Status of a merchant's payment (the Charge timeline). */
export type PaymentStatus = "sent" | "confirming" | "available" | "collected" | "refunded" | "failed";

/** A payment the merchant's terminal submitted (R-OFF-01: only its own Pays). */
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

export type Prefs = {
  readonly language: Language;
  readonly theme: Theme;
  readonly cardsPerWallet: number;
  readonly showErase: boolean;
  /** The service fee is added to the price (default) or deducted from it. */
  readonly serviceFee: "add" | "deduct";
  readonly confirmations: number;
  readonly notifications: boolean;
  readonly onboarded: boolean;
};

export type AppState = {
  readonly version: number;
  readonly prefs: Prefs;
  readonly wallets: readonly CardWallet[];
  readonly currentWalletId?: string;
  /** Wallet that funds cards and pays the owner's network fees. */
  readonly funding?: LinkedWallet;
  /** Wallet that charges and receives payments. */
  readonly payout?: LinkedWallet;
  readonly payments: readonly MerchantPayment[];
  readonly activity: readonly Activity[];
  readonly log: readonly LogEntry[];
  /** Intents launched in GameChanger Wallet, newest first (no arguments are kept). */
  readonly runs: readonly GcRun[];
  /** Tx hashes already notified to the owner, and reminders sent. */
  readonly notified: readonly string[];
};

export const initialState = (language: Language, confirmations: number, theme: Theme = "dark"): AppState => ({
  version: STATE_VERSION,
  prefs: { language, theme, cardsPerWallet: CARDS_DEFAULT, showErase: false, serviceFee: "add", confirmations, notifications: false, onboarded: false },
  wallets: [],
  payments: [],
  activity: [],
  log: [],
  runs: [],
  notified: [],
});

export type Action =
  | { type: "prefs"; prefs: Partial<Prefs> }
  | { type: "wallet/add"; wallet: CardWallet }
  | { type: "wallet/update"; id: string; patch: Partial<Pick<CardWallet, "name" | "archived" | "cancelWindow" | "creditWindow" | "preset">> }
  | { type: "wallet/remove"; id: string }
  | { type: "wallet/select"; id: string }
  | { type: "wallet/written"; id: string; card: number; written: boolean }
  | { type: "wallet/approve"; id: string; approval: Approval }
  | { type: "linked"; role: Role; wallet: LinkedWallet | undefined }
  | { type: "run/add"; run: GcRun }
  | { type: "run/update"; runId: string; patch: Partial<Pick<GcRun, "status" | "txHash" | "error">> }
  | { type: "payment/add"; payment: MerchantPayment }
  | { type: "payment/update"; txHash: Hex; patch: Partial<Pick<MerchantPayment, "status" | "closingTx">> }
  | { type: "activity/add"; activity: Activity }
  | { type: "activity/status"; txHash: Hex; status: ActivityStatus }
  | { type: "log"; message: string; at: number }
  | { type: "notified"; key: string }
  | { type: "reset"; state: AppState };

const LOG_LIMIT = 500;
const RUN_LIMIT = 100;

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
      return { ...state, wallets: state.wallets.map((w) => (w.id === action.id ? { ...w, approvals: [...w.approvals, action.approval] } : w)) };
    case "linked":
      return { ...state, [action.role]: action.wallet };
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
    case "activity/status":
      return { ...state, activity: state.activity.map((a) => (a.txHash === action.txHash ? { ...a, status: action.status } : a)) };
    case "log":
      return { ...state, log: [...state.log, { at: action.at, message: action.message }].slice(-LOG_LIMIT) };
    case "notified":
      return state.notified.includes(action.key) ? state : { ...state, notified: [...state.notified, action.key].slice(-LOG_LIMIT) };
    case "reset":
      return action.state;
  }
}

/**
 * The stored state in the current version. Version 1 (browser-extension
 * wallets) keeps everything but its wallet links, which GameChanger Wallet
 * replaces; any other version is not migrated (the app starts clean and the
 * chain rebuilds it).
 */
export function migrate(stored: unknown): AppState | undefined {
  if (typeof stored !== "object" || stored === null) return undefined;
  const s = stored as AppState;
  if (s.version === STATE_VERSION) return s;
  if (s.version !== 1 || !Array.isArray(s.wallets)) return undefined;
  const { funding: _funding, payout: _payout, ...rest } = s;
  return { ...rest, version: STATE_VERSION, runs: [] };
}
