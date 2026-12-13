// GCQL dev CLI. Run through the Justfile (`just gcql <command>` from the
// project root, `just cli <command>` inside off-chain/).
import { parseArgs } from "node:util";

import { box, cli, paint, show, titled, type Row } from "./console.js";
import * as cmd from "./commands.js";
import { reportError, Session, UsageError } from "./session.js";

const HELP: [command: string, what: string, flags?: string][] = [
  ["status", "wallets, deployment, instruments, escrows"],
  ["topup [ada]", "fund the role wallets", "devnet: faucet · elsewhere: from the owner"],
  ["deploy", "settings asset + reference scripts", "--release-fee --sweep-fee --apply-delay --force"],
  ["fund <ada>", "owner funds a new instrument", "--id NAME --windows dev|default"],
  ["pay <instrument> <ada>", "a terminal charges the instrument", "--as merchant|third --to ROLE --no-settings"],
  ["refund owner <instrument>", "owner moves it with a depth-2 link"],
  ["refund rescue <instrument>", "anyone with x(i+1), for the sweep fee", "--as ROLE"],
  ["refund escrow <pay>", "undo a Pay", "--as owner|merchant|third"],
  ["release <pay>", "pay the merchant after creditUntil", "--as ROLE --wait"],
  ["settings show|propose|apply", "fee settings", "--release-fee --sweep-fee --wait"],
  ["approve <id|last> <ada>", "the owner approves one charge (R-OFF-16)", "--to merchant|third"],
  ["watch", "owner monitor (R-OFF-16)", "--act refunds and recovers; --follow --interval SEC keeps running"],
  ["demo <scenario>", "guided scenarios for an audience", "--step | --auto --delay SEC"],
];

export function help(): void {
  const rows: Row[] = [];
  for (const [c, what, flags] of HELP) {
    rows.push([[c.padEnd(28), "cyan"], [what]]);
    if (flags) rows.push([[" ".repeat(28) + flags, "dim"]]);
  }
  rows.push(
    null,
    [["<instrument>: an id (i1) or last · <pay>: a tx hash prefix or last", "dim"]],
    [["--network devnet|preview|preprod (never mainnet)", "dim"]],
    [["  default: devnet when running, else CARDANO_NETWORK", "dim"]],
  );
  show(box(titled("📖", "GCQL commands"), rows, { width: 100 }));
  console.info("\n" + paint("bold", "Example") + "\n  " + paint("cyan", cli("status")));
}

const OPTIONS = {
  network: { type: "string" },
  as: { type: "string" },
  to: { type: "string" },
  id: { type: "string" },
  windows: { type: "string" },
  "release-fee": { type: "string" },
  "sweep-fee": { type: "string" },
  "apply-delay": { type: "string" },
  "no-settings": { type: "boolean" },
  force: { type: "boolean" },
  wait: { type: "boolean" },
  act: { type: "boolean" },
  follow: { type: "boolean" },
  interval: { type: "string" },
  step: { type: "boolean" },
  auto: { type: "boolean" },
  delay: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export async function main(argv: string[]): Promise<void> {
  const { values: o, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  const [command = "help", ...rest] = positionals;
  if (o.help || command === "help") return help();

  if (command === "demo") {
    const { runDemo } = await import("../demo/run.js");
    return runDemo({ scenario: rest[0], network: o.network, step: o.step, auto: o.auto, delay: o.delay });
  }

  const s = await Session.open(o.network);
  switch (command) {
    case "status":
      return cmd.status(s);
    case "wallets":
      return cmd.wallets(s);
    case "topup":
      return cmd.topup(s, rest[0]);
    case "deploy":
      return cmd.deploy(s, { releaseFee: o["release-fee"], sweepFee: o["sweep-fee"], applyDelay: o["apply-delay"], force: o.force });
    case "fund":
      if (!rest[0]) throw new UsageError(`fund needs an amount in ADA, e.g. ${cli("fund 20")}`);
      await cmd.fund(s, rest[0], { id: o.id, windows: o.windows });
      return;
    case "pay": {
      const [instrument, amount] = rest.length >= 2 ? rest : ["last", rest[0]];
      if (!amount) throw new UsageError(`pay needs an amount in ADA, e.g. ${cli("pay last 5")}`);
      await cmd.pay(s, instrument, amount, { as: o.as, to: o.to, noSettings: o["no-settings"] });
      return;
    }
    case "refund": {
      const [kind, ref] = rest;
      if (kind === "owner" || kind === "rescue") return cmd.refundInstrument(s, kind, ref, { as: o.as });
      if (kind === "escrow") return cmd.refundEscrow(s, ref, { as: o.as });
      throw new UsageError("refund needs owner, rescue or escrow");
    }
    case "release":
      return cmd.release(s, rest[0], { as: o.as, wait: o.wait });
    case "settings": {
      const [sub = "show"] = rest;
      if (sub === "show") return cmd.settingsShow(s);
      if (sub === "propose") return cmd.settingsPropose(s, { releaseFee: o["release-fee"], sweepFee: o["sweep-fee"] });
      if (sub === "apply") return cmd.settingsApply(s, { wait: o.wait });
      throw new UsageError("settings needs show, propose or apply");
    }
    case "watch":
      if (o.follow) return cmd.follow(s, { act: o.act, interval: o.interval });
      await cmd.watch(s, { act: o.act });
      return;
    case "approve": {
      const [instrument, max] = rest.length >= 2 ? rest : ["last", rest[0]];
      if (!max) throw new UsageError(`approve needs the most the terminal may charge, in ADA, e.g. ${cli("approve last 5")}`);
      return cmd.approve(s, instrument, max, { to: o.to });
    }
    default:
      throw new UsageError(`Unknown command "${command}"`);
  }
}

// Entry point (not when imported by tests or the demo runner).
if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (e) => {
      reportError(e);
      process.exit(e instanceof UsageError ? 2 : 1);
    },
  );
}
