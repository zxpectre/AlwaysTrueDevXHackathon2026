// App configuration: runtime values from config.js (written at deploy time by
// build-config.mjs) plus the product constants every view shares.

/** Networks the app can run on. */
export type Network = "mainnet" | "preprod" | "preview" | "devnet";

/** Slot timing of a devnet, from its genesis (public networks use Evolution's presets). */
export type DevnetChain = { networkMagic: number; epochLength: number; zeroTime: string; zeroSlot: string; slotLength: number };

/** The public runtime configuration (`window.GC_CONFIG`). Serializable; holds no secret. */
export type AppConfig = {
  readonly network: Network;
  /** Base URL of the Blockfrost-compatible read API (the proxy by default). */
  readonly apiUrl: string;
  /** URL of the public deployment record. */
  readonly deploymentUrl: string;
  /** Google Analytics 4 measurement id; empty disables analytics. */
  readonly gaToken: string;
  /** Base URL of GameChanger Wallet (reserved for its wallet adapter). */
  readonly walletUrl: string;
  /** Base URL of a block explorer; empty picks the default for the network. */
  readonly explorerUrl: string;
  readonly chain?: DevnetChain;
};

declare global {
  interface Window {
    GC_CONFIG?: Partial<AppConfig>;
  }
}

const NETWORKS: readonly Network[] = ["mainnet", "preprod", "preview", "devnet"];

/** Defaults when config.js is missing: preprod, no analytics. */
export const DEFAULT_CONFIG: AppConfig = {
  network: "preprod",
  apiUrl: "/.netlify/functions/chain",
  deploymentUrl: "./deployment.preprod.json",
  gaToken: "",
  walletUrl: "https://wallet.gamechanger.finance",
  explorerUrl: "",
};

/** Merge a raw `GC_CONFIG` over the defaults, rejecting an unknown network. */
export function parseConfig(raw: Partial<AppConfig> | undefined): AppConfig {
  const merged = { ...DEFAULT_CONFIG, ...(raw ?? {}) };
  if (!NETWORKS.includes(merged.network)) throw new Error(`Unknown network: ${String(merged.network)}`);
  if (!raw?.deploymentUrl) merged.deploymentUrl = `./deployment.${merged.network}.json`;
  return merged;
}

/** The app configuration of this page. */
export async function getConfig(): Promise<AppConfig> {
  return parseConfig(typeof window === "undefined" ? undefined : window.GC_CONFIG);
}

export const isTestnet = (network: Network): boolean => network !== "mainnet";

/** 0 for testnets, 1 for mainnet (address network id and `netId`). */
export const networkIdOf = (network: Network): 0 | 1 => (network === "mainnet" ? 1 : 0);

const EXPLORERS: Record<Network, string> = {
  mainnet: "https://cardanoscan.io",
  preprod: "https://preprod.cardanoscan.io",
  preview: "https://preview.cardanoscan.io",
  devnet: "http://localhost:5173/yaci-viewer",
};

/** Transaction page on the explorer. */
export const explorerTxUrl = (config: AppConfig, txHash: string): string => `${(config.explorerUrl || EXPLORERS[config.network]).replace(/\/+$/, "")}/transaction/${txHash}`;

// ── Product constants ────────────────────────────────────────────────────────

/** Positions of a wallet's chain. */
export const CHAIN_LENGTH = 65_536;
/** Cards to write for a new wallet, and its bounds. */
export const CARDS_DEFAULT = 50;
export const CARDS_MIN = 1;
export const CARDS_MAX = 200;
/** Wallet name length. */
export const NAME_MAX = 32;

const HOUR = 3_600_000n;
const MINUTE = 60_000n;
const SECOND = 1_000n;

/** Refund window presets (ms). Quick test exists only on testnets. */
export const WINDOW_PRESETS = {
  standard: { cancelWindow: HOUR, creditWindow: 24n * HOUR },
  quick: { cancelWindow: 30n * SECOND, creditWindow: 60n * SECOND },
} as const;
export type WindowPreset = keyof typeof WINDOW_PRESETS | "custom";

/** Longest refund window a merchant accepts (R-OFF-12 terminal policy). */
export const MAX_ACCEPTED_CREDIT_WINDOW = 7n * 24n * HOUR;

/** The QR of the active card hides after this long. */
export const QR_TIMEOUT_MS = 60_000;
/** Owner monitoring period while the app is visible. */
export const MONITOR_INTERVAL_MS = 30_000;
/** Second notice when this much free-refund time is left. */
export const REMINDER_BEFORE_MS = 10n * MINUTE;
/** History rows per page. */
export const HISTORY_PAGE = 20;
/** Confirmations before a payment counts as confirmed (merchant setting bounds). */
export const CONFIRMATIONS_MIN = 1;
export const CONFIRMATIONS_MAX = 10;
export const defaultConfirmations = (network: Network): number => (network === "mainnet" ? 3 : 1);

/** Passcode protection of the secret when WebAuthn PRF is unavailable. */
export const PASSCODE_LENGTH = 6;
export const PBKDF2_ITERATIONS = 600_000;
export const LOCKOUT_ATTEMPTS = 5;
export const LOCKOUT_MS = 5 * 60_000;

/** Version of the persisted local state; a different stored version is reset. */
export const STATE_VERSION = 1;

/** localStorage / IndexedDB namespace of a network: `gc.<network>.`. */
export const storagePrefix = (network: Network): string => `gc.${network}.`;
