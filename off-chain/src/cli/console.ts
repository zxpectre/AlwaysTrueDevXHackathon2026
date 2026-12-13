// Terminal output for the CLI: titled boxes, semantic status lines, "next
// step" hints, countdowns and clickable links. Every helper degrades to plain
// text without a TTY, without Unicode (the Linux console), with NO_COLOR, and
// without OSC-8 hyperlinks.
//
// Semantic colors: green = done / safe, cyan = information, yellow = waiting
// or attention, red = error or real funds (mainnet), magenta = the protocol's
// own values (links, hashes), dim = secondary detail.
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { styleText } from "node:util";

export type Color = Parameters<typeof styleText>[0];
/** A box row: plain text, colored parts, or null for a separator. */
export type Row = string | [string, Color?][] | null;
export type Terminal = { tty: boolean; unicode: boolean; links: boolean; color: boolean; columns: number };
type Env = Record<string, string | undefined>;
type Stream = { isTTY?: boolean; columns?: number };

/** OSC-8 links only where the terminal is known to render them; FORCE_HYPERLINK overrides. */
function hyperlinks(env: Env): boolean {
  if (env.FORCE_HYPERLINK) return env.FORCE_HYPERLINK !== "0";
  if (env.TMUX || /^screen/.test(env.TERM ?? "") || env.CI) return false;
  return (
    ["iTerm.app", "WezTerm", "vscode", "ghostty", "Hyper", "Tabby", "rio"].includes(env.TERM_PROGRAM ?? "") ||
    Boolean(env.WT_SESSION || env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || env.DOMTERM) ||
    Number(env.VTE_VERSION) >= 5000 ||
    /kitty|foot|alacritty|ghostty/.test(env.TERM ?? "")
  );
}

export function terminal(stream: Stream = process.stdout, env: Env = process.env): Terminal {
  const tty = Boolean(stream.isTTY && env.TERM !== "dumb") || env.FORCE_TTY === "1";
  const unicode = tty && env.TERM !== "linux";
  return { tty, unicode, links: tty && hyperlinks(env), color: tty && !("NO_COLOR" in env), columns: stream.columns ?? 80 };
}

export const paint = (color: Color, value: string, enabled = terminal().color): string => (enabled ? styleText(color, value, { validateStream: false }) : value);

/** Prefix an emoji only where the terminal can draw it. */
export const titled = (emoji: string, text: string, t: Pick<Terminal, "unicode"> = terminal()): string => (t.unicode ? `${emoji} ${text}` : text);

// ── Widths ───────────────────────────────────────────────────────────────────

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const segments = (value: string) => Array.from(segmenter.segment(value), (part) => part.segment);
const wide = /[\p{Extended_Pictographic}ᄀ-ᅟ⺀-꓏가-힣豈-﫿！-｠]/u;
/** Terminal cells taken by a string (emoji and CJK are two cells wide). */
export const cells = (value: string): number => segments(value).reduce((size, char) => size + (wide.test(char) ? 2 : 1), 0);
const plain = (row: Exclude<Row, null>) => (Array.isArray(row) ? row.map(([text]) => text).join("") : row);

/** Word wrap; only words wider than the box are split. */
function wrap(text: string, width: number): string[] {
  const lines = [""];
  const last = () => lines[lines.length - 1]!;
  for (const word of text.split(" ")) {
    if (last() && cells(last() + " " + word) > width) lines.push("");
    lines[lines.length - 1] += (last() ? " " : "") + word;
    while (cells(last()) > width) {
      let head = "";
      for (const char of segments(last())) if (cells(head + char) <= width) head += char;
      else break;
      lines.splice(-1, 1, head, last().slice(head.length));
    }
  }
  return lines;
}

export type BoxOptions = Partial<Terminal> & { tone?: Color; aside?: string; width?: number };

/**
 * A titled box. Rows are strings, [text, color][] parts, or null for a
 * separator. Without a Unicode terminal it degrades to a bold title and plain
 * rows.
 */
export function box(title: string, rows: Row[] = [], options: BoxOptions = {}): string {
  const { tty, unicode, color, columns, tone = "cyan", aside } = { ...terminal(), ...options };
  const style = (row: Exclude<Row, null>) => (Array.isArray(row) ? row.map(([text, hue]) => (hue ? paint(hue, text, color) : text)).join("") : row);
  if (!tty || !unicode || columns < 30) {
    const heading = paint("bold", aside ? `${title} · ${aside}` : title, color);
    return [heading, ...rows.map((row) => (row === null ? "" : "  " + style(row)))].join("\n");
  }
  const max = Math.min(options.width ?? 72, columns - 4);
  const content = rows.filter((row): row is Exclude<Row, null> => row !== null).map((row) => cells(plain(row)));
  const width = Math.min(max, Math.max(30, cells(title) + (aside ? cells(aside) + 3 : 0), ...content));
  const edge = (value: string) => paint(tone, value, color);
  const line = (text: string, styled = text) => `${edge("│")} ${styled}${" ".repeat(Math.max(0, width - cells(text)))} ${edge("│")}`;
  const lines = [edge(`╭${"─".repeat(width + 2)}╮`)];
  if (aside && cells(title) + cells(aside) + 3 <= width) {
    const gap = " ".repeat(width - cells(title) - cells(aside));
    lines.push(line(title + gap + aside, paint("bold", title, color) + gap + paint("dim", aside, color)));
  } else {
    for (const part of wrap(title, width)) lines.push(line(part, paint("bold", part, color)));
    if (aside) lines.push(line(aside, paint("dim", aside, color)));
  }
  if (rows.length > 0) lines.push(edge(`├${"─".repeat(width + 2)}┤`));
  for (const row of rows) {
    if (row === null) {
      lines.push(edge(`├${"─".repeat(width + 2)}┤`));
      continue;
    }
    // Styled rows keep their colors when they fit; otherwise they wrap as plain text.
    if (cells(plain(row)) <= width) lines.push(line(plain(row), style(row)));
    else for (const part of wrap(plain(row), width)) lines.push(line(part));
  }
  lines.push(edge(`╰${"─".repeat(width + 2)}╯`));
  return lines.join("\n");
}

/** A `label  value` row with the label padded, for panels. */
export const field = (label: string, value: string, hue?: Color, width = 14): Row => [[label.padEnd(width), "dim"], [value, hue]];

// ── Status lines ─────────────────────────────────────────────────────────────

const NOTES = {
  success: ["green", "✓", "OK"],
  waiting: ["yellow", "◌", "Waiting"],
  info: ["cyan", "›", "Info"],
  warning: ["yellow", "!", "Warning"],
  error: ["red", "✗", "Error"],
} satisfies Record<string, [Color, string, string]>;
export type NoteKind = keyof typeof NOTES;

/** One status line. `replace` overwrites the previous line on a terminal (◌ → ✓). */
export function note(kind: NoteKind, text: string, { replace = false } = {}): void {
  const [color, icon, word] = NOTES[kind];
  const stream = kind === "error" || kind === "warning" ? process.stderr : process.stdout;
  const { tty, unicode, color: enabled } = terminal(stream);
  stream.write(`${replace && tty ? "\x1b[1A\r\x1b[2K" : ""}  ${paint(color, tty && unicode ? icon : word + ":", enabled)} ${text}\n`);
}

/** Print a panel (or any block) with a blank line before it. */
export const show = (block: string): void => console.info("\n" + block);

// ── Commands to run next ─────────────────────────────────────────────────────

/** The command prefix, relative to where the user ran `just` (the Justfile exports it). */
export function cli(command = "", env: Env = process.env): string {
  const offChain = new URL("../../", import.meta.url).pathname;
  let prefix = "just -f off-chain/Justfile cli";
  try {
    if (env.GCQL_INVOKED_FROM) {
      const path = relative(realpathSync(env.GCQL_INVOKED_FROM), realpathSync(offChain));
      prefix = path === "" ? "just cli" : path === "off-chain" ? "just gcql" : `just -f ${path}/Justfile cli`;
    }
  } catch {
    /* Keep the project-root form. */
  }
  return [prefix, command].filter(Boolean).join(" ");
}

/** "Next step" hints: the commands that make sense after this one. */
export function next(...commands: string[]): void {
  if (commands.length === 0) return;
  const { tty, unicode, color } = terminal();
  console.info("\n" + paint("bold", commands.length > 1 ? "Next steps" : "Next step", color));
  for (const c of commands) console.info(paint("cyan", (tty && unicode ? "  → " : "  > ") + c, color));
}

// ── Waiting ──────────────────────────────────────────────────────────────────

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Human duration: 1h 02m, 3m 05s, 42s. */
export function duration(ms: bigint | number): string {
  const s = Math.max(0, Math.ceil(Number(ms) / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
}

/** Count down `ms` on one line, then clear it. Without a TTY: one line, then sleep. */
export async function countdown(text: string, ms: number): Promise<void> {
  const { tty, unicode, color } = terminal();
  if (!tty) {
    console.info(`  Waiting: ${text} (${duration(ms)})`);
    return sleep(ms);
  }
  const end = Date.now() + ms;
  for (let left = ms; left > 0; left = end - Date.now()) {
    process.stdout.write(`\r\x1b[2K  ${paint("yellow", unicode ? "◌" : "*", color)} ${text}  ${paint("dim", duration(left), color)}`);
    await sleep(Math.min(1000, left));
  }
  process.stdout.write("\r\x1b[2K");
}

/** Run `task` while a spinner shows `text`; ends with ✓ or ✗ on the same line. */
export async function spin<T>(text: string, task: () => Promise<T>): Promise<T> {
  const { tty, unicode, color } = terminal();
  if (!tty) {
    const value = await task().catch((e) => {
      note("error", text);
      throw e;
    });
    note("success", text);
    return value;
  }
  const frames = unicode ? ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] : ["-", "\\", "|", "/"];
  let i = 0;
  const started = Date.now();
  const timer = setInterval(() => {
    const secs = Math.floor((Date.now() - started) / 1000);
    process.stdout.write(`\r\x1b[2K  ${paint("yellow", frames[i++ % frames.length]!, color)} ${text}${secs >= 2 ? paint("dim", `  ${secs}s`, color) : ""}`);
  }, 100);
  try {
    const value = await task();
    clearInterval(timer);
    process.stdout.write(`\r\x1b[2K  ${paint("green", unicode ? "✓" : "OK:", color)} ${text}\n`);
    return value;
  } catch (e) {
    clearInterval(timer);
    process.stdout.write(`\r\x1b[2K  ${paint("red", unicode ? "✗" : "Error:", color)} ${text}\n`);
    throw e;
  }
}

/** Clickable label on terminals with OSC-8; otherwise the label and the URL. */
export function link(label: string, url: string): string {
  const { tty, unicode, links, color } = terminal();
  if (links) return `\x1b]8;;${url}\x1b\\${paint("underline", paint("cyan", label + (unicode ? " ↗" : ""), color), color)}\x1b]8;;\x1b\\`;
  return tty ? `${paint("cyan", label, color)} ${paint("dim", url, color)}` : `${label} ${url}`;
}

/** Wait for Enter (no-op without a TTY on stdin). */
export async function pressEnter(prompt = "Press Enter to continue"): Promise<void> {
  if (!process.stdin.isTTY) return;
  const { color } = terminal();
  process.stdout.write(paint("dim", `  ⏎ ${prompt}…`, color));
  await new Promise<void>((done) => {
    process.stdin.resume();
    process.stdin.once("data", () => {
      process.stdin.pause();
      done();
    });
  });
  process.stdout.write("\x1b[1A\r\x1b[2K\n");
}

// ── Values ───────────────────────────────────────────────────────────────────

/** First and last characters of a long hex or bech32 string. */
export const short = (value: string, head = 10, tail = 6): string => (value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`);

/** Lovelace as ADA: "12.5 ADA" (tADA on testnets). */
export function ada(lovelace: bigint, mainnet = false): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  const fraction = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${abs / 1_000_000n}${fraction ? "." + fraction : ""} ${mainnet ? "ADA" : "tADA"}`;
}

/** "2.5" ADA → 2_500_000n lovelace. */
export function parseAda(value: string): bigint {
  if (!/^[0-9]+(?:\.[0-9]{1,6})?$/.test(value)) throw new Error(`"${value}" is not an ADA amount (up to 6 decimals, e.g. 10 or 2.5)`);
  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}
