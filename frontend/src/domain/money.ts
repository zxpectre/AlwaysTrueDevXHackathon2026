// ADA amounts as integer lovelace (bigint). Never floats: every amount the user
// types or sees goes through these helpers.

import { LOVELACE_PER_ADA } from "gcql";

export { LOVELACE_PER_ADA };
const DECIMALS = 6;

/**
 * Parse a typed ADA amount ("12", "12.5", "0.000001") into lovelace.
 * Returns undefined for anything that is not a non-negative amount with at
 * most 6 decimals.
 */
export function parseAda(text: string): bigint | undefined {
  const m = text.trim().match(/^(\d{1,12})?(?:\.(\d{0,6}))?$/);
  if (!m || (m[1] === undefined && (m[2] === undefined || m[2] === ""))) return undefined;
  const whole = BigInt(m[1] ?? "0");
  const frac = BigInt((m[2] ?? "").padEnd(DECIMALS, "0") || "0");
  return whole * LOVELACE_PER_ADA + frac;
}

/** Lovelace as ADA without trailing zeros, grouped: 1234500000 → "1,234.5". */
export function formatAda(lovelace: bigint, locale = "en"): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = abs / LOVELACE_PER_ADA;
  const frac = (abs % LOVELACE_PER_ADA).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  const grouped = new Intl.NumberFormat(locale === "es" ? "es-AR" : "en-US", { useGrouping: true }).format(whole);
  const sep = locale === "es" ? "," : ".";
  return `${negative ? "−" : ""}${grouped}${frac ? sep + frac : ""}`;
}

/** Lovelace with the ADA symbol: "1,234.5 ₳". */
export const ada = (lovelace: bigint, locale = "en"): string => `${formatAda(lovelace, locale)} ₳`;

/** An amount while balances are hidden. */
export const HIDDEN_AMOUNT = "•••• ₳";

/**
 * Apply one keypad key to the typed amount text. Digits, ".", and
 * "back"; keeps at most 6 decimals and 12 whole digits, and no leading zeros.
 */
export function pressKey(text: string, key: string): string {
  if (key === "back") return text.slice(0, -1);
  if (key === "clear") return "";
  if (key === ".") return text.includes(".") ? text : (text || "0") + ".";
  if (!/^\d$/.test(key)) return text;
  const [whole, frac] = text.split(".");
  if (frac !== undefined) return frac.length >= DECIMALS ? text : text + key;
  if ((whole ?? "").length >= 12) return text;
  return whole === "0" ? key : text + key;
}

// ── Dates and addresses ──────────────────────────────────────────────────────

/** "15:10": the time of a POSIX ms instant (refund deadlines, lockouts). */
export const formatTime = (ms: number | bigint, lang: string): string => new Date(Number(ms)).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });

/** "Dec 13, 2026, 10:37 AM": the date and time of a POSIX ms instant. */
export const formatDateTime = (ms: number | bigint, lang: string): string => new Date(Number(ms)).toLocaleString(lang, { dateStyle: "medium", timeStyle: "short" });

/** "addr_test1qr…6ggttk": an address short enough for one line. */
export const shortAddress = (address: string): string => (address.length <= 20 ? address : `${address.slice(0, 12)}…${address.slice(-6)}`);
