// Guided scenarios for presenting the protocol to people. Each scenario is a
// list of narrated steps that run the same commands a developer would type
// (src/cli/commands.ts), on the devnet or a public testnet.
//
// Pacing: --step waits for Enter before each step; --auto (the default
// without a TTY) pauses --delay seconds (default 4) so the audience can read
// the console.
import * as cmd from "../cli/commands.js";
import { box, cli, countdown, paint, pressEnter, show, titled, type Row } from "../cli/console.js";
import { Session, UsageError } from "../cli/session.js";

type Step = { title: string; say: string; run: (s: Session, ctx: Ctx) => Promise<void> };
type Ctx = { instrument?: string; pay?: string };
type Scenario = { title: string; emoji: string; summary: string; steps: Step[] };

const fund: Step = {
  title: "The owner funds an instrument",
  say: "A hash chain is derived from the owner's secret; its last link locks a fresh address, funded in one deposit.",
  run: async (s, ctx) => {
    ctx.instrument = (await cmd.fund(s, "20", {})).id;
  },
};

const pay = (who: "merchant" | "third" = "merchant"): Step => ({
  title: who === "merchant" ? "The terminal charges 5 ADA" : "Someone who learned x1 charges it to themself",
  say:
    who === "merchant"
      ? "The owner reveals the next link; the terminal moves the whole balance into an escrow that records the amount, the fees and two deadlines."
      : "A leaked link lets anyone create a Pay. The funds still go to an escrow the owner can undo before creditUntil.",
  run: async (s, ctx) => {
    ctx.pay = (await cmd.pay(s, ctx.instrument, "5", { as: who, to: who })).txHash.slice(0, 8);
  },
});

const SCENARIOS: Record<string, Scenario> = {
  happy: {
    title: "Happy path",
    emoji: "✅",
    summary: "fund → pay → wait for creditUntil → release",
    steps: [
      fund,
      pay(),
      {
        title: "Anyone releases after creditUntil",
        say: "The merchant gets its amount minus the release fee; the treasury gets the fee; the rest returns to the owner's next link.",
        run: (s, ctx) => cmd.release(s, ctx.pay, { wait: true }),
      },
    ],
  },
  cancel: {
    title: "The owner cancels a Pay",
    emoji: "↩️",
    summary: "fund → pay → owner refund before cancelUntil",
    steps: [
      fund,
      pay(),
      {
        title: "The owner undoes the Pay for free",
        say: "Before cancelUntil the owner reveals one more link; the whole escrow goes back behind it.",
        run: (s, ctx) => cmd.refundEscrow(s, ctx.pay, { as: "owner" }),
      },
    ],
  },
  late: {
    title: "The merchant refunds late",
    emoji: "⏰",
    summary: "fund → pay → wait for cancelUntil → merchant refund with the sweep fee",
    steps: [
      fund,
      pay(),
      {
        title: "Waiting until cancelUntil passes",
        say: "After cancelUntil a refund by the owner or the merchant still works, but pays the sweep fee to the treasury.",
        run: async (s) => {
          const p = cmd.payOf(s, "last");
          await countdown("Waiting for cancelUntil", Number(p.escrow.cancelUntil - BigInt(Date.now())) + cmd.SLOT_MARGIN_MS);
        },
      },
      {
        title: "The merchant refunds",
        say: "Signed by the merchant's key; the escrow returns to the owner's next link minus the sweep fee.",
        run: (s, ctx) => cmd.refundEscrow(s, ctx.pay, { as: "merchant" }),
      },
    ],
  },
  rescue: {
    title: "Third-party rescue",
    emoji: "🛟",
    summary: "fund → anyone holding x1 moves the balance forward for the sweep fee",
    steps: [
      fund,
      {
        title: "A helper rescues the instrument",
        say: "With the depth-1 link, anyone can move the balance to the owner's next address, paying the sweep fee to the treasury.",
        run: (s, ctx) => cmd.refundInstrument(s, "rescue", ctx.instrument, { as: "third" }),
      },
    ],
  },
  monitor: {
    title: "The owner's monitor refunds an unknown Pay",
    emoji: "👁️",
    summary: "fund → a leaked link is used → watch finds and refunds it",
    steps: [
      fund,
      pay("third"),
      {
        title: "The owner's monitor reads the chain",
        say: "It rebuilds every Pay from its redeemer, recognizes the ones its owner approved (address, merchant, amount), and refunds the rest.",
        run: async (s) => {
          await cmd.watch(s, { act: true });
          await cmd.status(s);
        },
      },
    ],
  },
  settings: {
    title: "Changing the fees",
    emoji: "🛠️",
    summary: "propose → wait for the apply delay → apply",
    steps: [
      {
        title: "The operator proposes new fees",
        say: "The settings UTxO records the proposal and the instant it may apply; Pays keep the current fees until then.",
        run: (s) => cmd.settingsPropose(s, { releaseFee: "1.5", sweepFee: "1" }),
      },
      {
        title: "The operator applies them",
        say: "Once the delay passes, the proposal becomes the current fees.",
        run: (s) => cmd.settingsApply(s, { wait: true }),
      },
    ],
  },
};

export const SCENARIO_NAMES = Object.keys(SCENARIOS);

function listScenarios(): void {
  const rows: Row[] = Object.entries(SCENARIOS).map(([name, sc]): Row => [[name.padEnd(10), "cyan"], [`${sc.title} · `, "bold"], [sc.summary, "dim"]]);
  rows.push(null, [["all runs every scenario in order", "dim"]]);
  show(box(titled("🎬", "Demo scenarios"), rows, { width: 100 }));
  console.info("\n" + paint("bold", "Example") + "\n  " + paint("cyan", cli("demo happy --auto")) + "\n  " + paint("cyan", cli("demo all --step")));
}

/** Make sure the role wallets hold funds and the protocol is deployed. */
async function prepare(s: Session): Promise<void> {
  const [owner, operator] = await Promise.all([s.balance("owner"), s.balance("operator")]);
  if (s.network === "devnet" && (owner.lovelace < 100_000_000n || operator.lovelace < 50_000_000n)) await cmd.topup(s);
  else if (s.network !== "devnet" && owner.lovelace < 30_000_000n) throw new UsageError(`The owner wallet needs at least 30 ADA on ${s.network}: ${s.wallets.owner.bech32}`);
  if (!s.deployment()) await cmd.deploy(s, {});
}

export async function runDemo(opts: { scenario?: string; network?: string; step?: boolean; auto?: boolean; delay?: string }): Promise<void> {
  const name = opts.scenario;
  if (!name || (name !== "all" && !SCENARIOS[name])) return listScenarios();
  const s = await Session.open(opts.network);
  // --step waits for Enter (needs a TTY); otherwise pause --delay seconds.
  const interactive = Boolean(opts.step && !opts.auto && process.stdin.isTTY);
  const delayMs = Math.round(Number(opts.delay ?? "4") * 1000);
  const pause = async () => (interactive ? pressEnter() : countdown("Next step", delayMs));

  const names = name === "all" ? SCENARIO_NAMES : [name];
  await prepare(s);
  for (const key of names) {
    const sc = SCENARIOS[key]!;
    show(box(titled(sc.emoji, `Demo · ${sc.title}`), [[[sc.summary, "dim"]], [[`${sc.steps.length} steps on ${s.network}`, "dim"]]], { tone: "magenta", width: 90 }));
    const ctx: Ctx = {};
    for (const [i, step] of sc.steps.entries()) {
      await pause();
      show(box(`${paint("magenta", `Step ${i + 1}/${sc.steps.length}`)}  ${step.title}`, [step.say], { tone: "magenta", width: 90 }));
      await step.run(s, ctx);
    }
    show(box(titled("🎉", `${sc.title}: done`), [[["Every step above was a real transaction, validated on chain.", "green"]]], { tone: "green" }));
  }
}
