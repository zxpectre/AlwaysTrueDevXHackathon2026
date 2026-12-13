// Status panels: pure renderers (no network) for the deployment, the role
// wallets, an instrument and an escrow, so they can be tested and reused by
// the demo suites.
import { type BudgetReport, percentOf } from "../budget.js";
import type { FeeSourceChoice } from "../contract.js";
import type { Violation } from "../core/errors.js";
import { escrowPhase, msToNextPhase } from "../core/time.js";
import type { AssetList, EscrowParams, FeeSettings, Hex, SettingsDatum } from "../core/types.js";
import { lovelaceOf, nonAdaAssetCount } from "../core/value.js";
import type { Deployment } from "../deployment.js";
import { ROLES, type Role } from "../node.js";
import type { InstrumentRecord, PayRecord } from "../store.js";
import { ada, type BoxOptions, box, type Color, duration, field, type Row, short, terminal, titled } from "./console.js";

/** "20 tADA + 3 tokens" */
export function valueText(value: AssetList, mainnet = false): string {
  const tokens = nonAdaAssetCount(value);
  return ada(lovelaceOf(value), mainnet) + (tokens > 0 ? ` + ${tokens} token${tokens > 1 ? "s" : ""}` : "");
}

const feesText = (f: Pick<FeeSettings, "releaseFee" | "sweepFee">, mainnet: boolean) => `release ${ada(f.releaseFee, mainnet)} · sweep ${ada(f.sweepFee, mainnet)}`;

// ── Wallets ──────────────────────────────────────────────────────────────────

export type WalletLine = { role: Role; bech32: string; lovelace?: bigint; tokens?: number };

export function walletsPanel(network: string, lines: WalletLine[], options: BoxOptions = {}): string {
  const mainnet = network === "mainnet";
  const rows: Row[] = lines.map(({ role, bech32, lovelace, tokens }) => {
    const { emoji, label } = ROLES[role];
    const balance = lovelace === undefined ? "?" : ada(lovelace, mainnet) + (tokens ? ` + ${tokens} tokens` : "");
    const hue: Color = lovelace === undefined ? "dim" : lovelace === 0n ? "yellow" : "green";
    return [[titled(emoji, label.padEnd(12), options.unicode === undefined ? terminal() : { unicode: options.unicode }), "bold"], [short(bech32, 14, 6).padEnd(23), "dim"], [balance, hue]];
  });
  if (mainnet) rows.push(null, [["Mainnet: these are real funds.", "red"]]);
  return box(titled("👛", "Wallets", { unicode: options.unicode ?? terminal().unicode }), rows, { tone: mainnet ? "red" : "cyan", aside: network, ...options });
}

// ── Deployment ───────────────────────────────────────────────────────────────

export type DeploymentStatus = {
  readonly deployment: Deployment;
  /** R-OFF-03 / R-OFF-06 violations; undefined when the chain was not reached. */
  readonly violations?: readonly Violation[];
  readonly onChain?: { gcql?: Hex; settings?: Hex };
  readonly feeSource?: FeeSourceChoice;
  readonly settings?: SettingsDatum;
  readonly now: bigint;
};

export function deploymentPanel(s: DeploymentStatus, options: BoxOptions = {}): string {
  const d = s.deployment;
  const mainnet = d.network === "mainnet";
  const ok = s.violations !== undefined && s.violations.length === 0;
  const check = (hash: Hex, onChain?: Hex): [string, Color] =>
    onChain === undefined ? ["? not reached", "yellow"] : onChain === hash ? ["✓ matches the chain", "green"] : ["✗ differs on chain", "red"];
  const [gcqlCheck, gcqlHue] = check(d.gcql.scriptHash, s.onChain?.gcql);
  const [setCheck, setHue] = check(d.settings.policyId, s.onChain?.settings);
  const rows: Row[] = [
    [["gcql".padEnd(14), "dim"], [short(d.gcql.scriptHash, 12, 6) + "  ", "magenta"], [gcqlCheck, gcqlHue]],
    [["settings".padEnd(14), "dim"], [short(d.settings.policyId, 12, 6) + "  ", "magenta"], [setCheck, setHue]],
    field("fallback", feesText(d.gcql.config.fallback, mainnet)),
    field("apply delay", duration(d.settings.config.applyDelay)),
  ];
  if (s.settings) {
    rows.push(null, field("current", feesText(s.settings.current, mainnet), "green"));
    if (s.settings.next && s.settings.nextApply !== undefined) {
      const left = s.settings.nextApply - s.now;
      rows.push(field("proposed", feesText(s.settings.next, mainnet), "yellow"));
      rows.push(
        left > 0n
          ? field("applies", `in ${duration(left)}`, "yellow")
          : field("applies", `overdue by ${duration(-left)}: R-OFF-17 says apply it now (settings apply)`, "red"),
      );
    }
  }
  if (d.budget) {
    const worst = d.budget.operations.reduce((m, o) => Math.max(m, Number(percentOf(o.mem, d.budget!.limits.maxTxExMem)), Number(percentOf(o.steps, d.budget!.limits.maxTxExSteps))), 0);
    rows.push(field("R-OFF-02", `worst operation at ${worst.toFixed(1)}% of a limit (measured ${d.budget.measuredAt.slice(0, 10)})`, "green"));
  }
  if (s.feeSource) {
    rows.push(
      s.feeSource.kind === "settings"
        ? field("fee source", "settings UTxO", "green")
        : field("fee source", `fallback (${s.feeSource.reason})`, "yellow"),
    );
  }
  if (s.violations && s.violations.length > 0) {
    rows.push(null, ...s.violations.map((v): Row => [[`✗ ${v.anchor} `, "red"], [v.message]]));
  }
  const tone: Color = s.violations && s.violations.length > 0 ? "red" : mainnet ? "red" : ok ? "green" : "cyan";
  return box(titled("📜", "Deployment"), rows, { tone, aside: `${d.network} · netId ${d.networkId}`, ...options });
}

/** R-OFF-02 at deploy time: every operation's share of the live limits. */
export function budgetPanel(r: BudgetReport): string {
  const rows: Row[] = [[[`Value of ${r.valueSize} bytes (limit ${r.limits.maxValSize}); share of the per-transaction limits:`, "dim"]], null];
  for (const o of r.operations) {
    const mem = percentOf(o.mem, r.limits.maxTxExMem);
    const steps = percentOf(o.steps, r.limits.maxTxExSteps);
    const over = o.mem > r.limits.maxTxExMem || o.steps > r.limits.maxTxExSteps || o.txBytes > r.limits.maxTxSize;
    rows.push([[o.operation.padEnd(34), over ? "red" : "dim"], [`mem ${mem.padStart(5)}%  cpu ${steps.padStart(5)}%  ${String(o.txBytes).padStart(5)} B`, over ? "red" : "green"]]);
  }
  return box(titled("📏", "R-OFF-02 budget"), rows, { tone: r.operations.some((o) => o.mem > r.limits.maxTxExMem || o.steps > r.limits.maxTxExSteps || o.txBytes > r.limits.maxTxSize) ? "red" : "green" });
}

// ── Instruments ──────────────────────────────────────────────────────────────

export type InstrumentStatus = {
  readonly record: InstrumentRecord;
  readonly bech32: string;
  readonly value: AssetList;
  readonly utxos: number;
  readonly linksLeft: number;
  readonly warnings?: readonly Violation[];
  readonly mainnet: boolean;
};

export function instrumentPanel(s: InstrumentStatus, options: BoxOptions = {}): string {
  const r = s.record;
  const empty = s.utxos === 0;
  const rows: Row[] = [
    field("address", short(s.bech32, 18, 8), "magenta"),
    field("balance", empty ? "empty" : valueText(s.value, s.mainnet), empty ? "yellow" : "green"),
    field("UTxOs", String(s.utxos), s.utxos > 1 ? "yellow" : undefined),
    field("position", `x${r.position} · ${s.linksLeft} links left of ${r.length}`, s.linksLeft < 4 ? "yellow" : undefined),
    field("windows", `cancel ${duration(r.cancelWindow)} · credit ${duration(r.creditWindow)}${r.devWindows ? " (dev)" : ""}`, r.devWindows ? "yellow" : undefined),
  ];
  for (const w of s.warnings ?? []) rows.push([[`! ${w.anchor} `, "yellow"], [w.message]]);
  return box(titled("🔗", `Instrument ${r.id}`), rows, { tone: empty ? "yellow" : "green", aside: "owner", ...options });
}

// ── Escrows ──────────────────────────────────────────────────────────────────

const PHASE: Record<ReturnType<typeof escrowPhase>, [string, Color, string]> = {
  cancelable: ["cancelable", "cyan", "owner or merchant refund free · third parties pay the sweep fee"],
  late: ["late", "yellow", "owner or merchant refund for the sweep fee"],
  payable: ["payable", "green", "anyone can release to the merchant"],
};

/** A bar from the Pay to creditUntil with the current instant marked. */
export function timeline(e: EscrowParams, now: bigint, width = 36, unicode = terminal().unicode): Row {
  const start = e.cancelUntil - e.succParams.cancelWindow;
  const span = Number(e.creditUntil - start) || 1;
  const at = (t: bigint) => Math.max(0, Math.min(width - 1, Math.round((Number(t - start) / span) * (width - 1))));
  const cancelAt = at(e.cancelUntil);
  const nowAt = at(now);
  const parts: [string, Color?][] = [];
  for (let i = 0; i < width; i++) {
    const hue: Color = i < cancelAt ? "cyan" : i < width - 1 ? "yellow" : "green";
    const glyph = i === nowAt ? (unicode ? "●" : "*") : i === cancelAt ? (unicode ? "┃" : "|") : unicode ? "━" : "-";
    parts.push([glyph, i === nowAt ? "bold" : hue]);
  }
  return [["Pay ", "dim"], ...parts, [now > e.creditUntil ? " ✓ payable" : " release", now > e.creditUntil ? "green" : "dim"]];
}

export type EscrowStatus = {
  readonly pay: PayRecord;
  readonly now: bigint;
  readonly mainnet: boolean;
  readonly merchantLabel?: string;
};

export function escrowPanel(s: EscrowStatus, options: BoxOptions = {}): string {
  const { pay, now } = s;
  const e = pay.escrow;
  const closed = pay.status !== "open";
  const phase = escrowPhase(e, now);
  const [label, hue, meaning] = PHASE[phase];
  const rows: Row[] = [
    field("merchant", s.merchantLabel ?? short(e.merchantAddr.payment.hash, 10, 6)),
    field("amount", valueText(e.amount, s.mainnet), "bold"),
    field("fees", feesText(e, s.mainnet)),
    field("paid by", `${pay.by}${pay.recognized ? "" : " (not recognized by the owner)"}`, pay.recognized ? undefined : "red"),
  ];
  if (closed) {
    rows.push(field("outcome", pay.status, pay.status === "released" ? "green" : "cyan"));
  } else {
    rows.push(null, timeline(e, now, 36, options.unicode ?? terminal().unicode));
    const left = msToNextPhase(e, now);
    rows.push(field("phase", `${label}${left > 0n ? ` · ${duration(left)} left` : ""}`, hue), [[meaning, "dim"]]);
  }
  return box(titled("🧾", `Pay ${short(pay.txHash, 8, 4)}`), rows, { tone: closed ? "dim" : hue, aside: closed ? pay.status : "escrow", ...options });
}
