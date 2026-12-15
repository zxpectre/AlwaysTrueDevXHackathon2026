// The CLI commands. Each one prints its result as panels and status lines and
// ends with the commands that make sense next. The demo suites call the same
// functions, so a presentation shows exactly what a developer would run.
//
// Rules are enforced by the library (`GcqlContract` throws a ProtocolError
// naming the anchor); the CLI only chooses inputs, shows state, and records
// where each instrument's balance moved.
import { checkBudget, measureBudget } from "../budget.js";
import { type BuiltTx, buildDeployment, builtOf, type GcqlContract, outRefOf, sumUtxos, valueSize } from "../contract.js";
import { assertNone } from "../core/errors.js";
import { instrumentAddress, toAddress, toBech32 } from "../core/address.js";
import { instrumentWarnings, matchesApproval } from "../core/monitor.js";
import { DEFAULT_WINDOWS, DEPTH, DEV_WINDOWS, FALLBACK_RELEASE_FEE, INITIAL_RELEASE_FEE, INITIAL_SWEEP_FEE, SETTINGS_TOKEN_NAME } from "../core/protocol.js";
import { merchantMinAda, type TerminalPolicy } from "../core/rules.js";
import { escrowPhase } from "../core/time.js";
import type { AssetList, InstrumentParams } from "../core/types.js";
import { lovelace, toAssets } from "../core/value.js";
import { checkDeployment, type Deployment } from "../deployment.js";
import { ROLE_NAMES, ROLES, type Role, topupOnDevnet } from "../node.js";
import type { InstrumentRecord, PayRecord } from "../store.js";
import { escrowRefundLink, observePay, type OwnerSnapshot, ownedPositions, recoveryLink, scanInstrument } from "../watch.js";
import { box, cli, countdown, duration, field, next, note, paint, parseAda, show, spin, titled, type Row } from "./console.js";
import { budgetPanel, deploymentPanel, escrowPanel, instrumentPanel, valueText, walletsPanel } from "./panels.js";
import { type Session, UsageError } from "./session.js";

/** Settings apply delay off mainnet (a demo can watch a change apply). */
export const DEV_APPLY_DELAY_MS = 60_000n;
/** Extra wait after a window ends, so the next slot has started (DEF-AFTER). */
export const SLOT_MARGIN_MS = 2_000;

// ── Lookups ──────────────────────────────────────────────────────────────────

/** Instruments of the current deployment (R-OFF-06: each records the script hash it was created under). */
function deployedInstruments(s: Session): InstrumentRecord[] {
  return s.store.instrumentsOf(s.requireDeployment().gcql.scriptHash);
}

export function instrumentOf(s: Session, ref = "last"): InstrumentRecord {
  const all = deployedInstruments(s);
  const record = ref === "last" ? all[all.length - 1] : all.find((i) => i.id === ref);
  if (!record) {
    if (s.store.instrument(ref)) throw new UsageError(`R-OFF-06: instrument "${ref}" was created under another gcql script than the current deployment's`);
    throw new UsageError(all.length === 0 ? `No instrument yet. Run: ${cli("fund 20")}` : `Unknown instrument "${ref}" (known: ${all.map((i) => i.id).join(", ")})`);
  }
  return record;
}

export function payOf(s: Session, ref = "last"): PayRecord {
  const all = s.store.pays();
  const pay = ref === "last" ? all[all.length - 1] : all.find((p) => p.txHash.startsWith(ref.toLowerCase()));
  if (!pay) throw new UsageError(all.length === 0 ? `No Pay yet. Run: ${cli("pay last 5")}` : `Unknown Pay "${ref}" (use a transaction hash prefix or "last")`);
  return pay;
}

function openPayOf(s: Session, ref?: string): PayRecord {
  const pay = payOf(s, ref);
  if (pay.status !== "open") throw new UsageError(`Pay ${pay.txHash.slice(0, 8)} is already ${pay.status}`);
  return pay;
}

const roleOf = (value: string | undefined, fallback: Role, allowed: readonly Role[] = ROLE_NAMES): Role => {
  const role = (value ?? fallback) as Role;
  if (!allowed.includes(role)) throw new UsageError(`--as must be one of ${allowed.join(", ")} (got "${value}")`);
  return role;
};

const roleTag = (role: Role) => `${ROLES[role].emoji} ${ROLES[role].label}`;

const recordOfPay = (s: Session, pay: PayRecord) => (pay.instrumentId ? s.store.instrument(pay.instrumentId) : undefined);

/** Build (with a spinner), then sign as `role`, submit and confirm. */
async function run<T extends BuiltTx>(s: Session, role: Role, building: string, build: () => Promise<T>, what: (built: T) => string): Promise<T & { submitted: string }> {
  const built = await spin(building, build);
  const submitted = await s.submit(role, built, what(built));
  return { ...built, submitted };
}

// ── Shared panels ────────────────────────────────────────────────────────────

/** The deployment panel with its on-chain checks; returns whether they passed (not when the chain could not be read: R-OFF-06 fails closed). */
async function showDeployment(s: Session, d: Deployment): Promise<boolean> {
  const contract = s.readContract()!;
  const [onChain, settings] = await Promise.all([contract.onChainScriptHashes().catch(() => undefined), contract.settingsState().catch(() => undefined)]);
  const violations = onChain ? checkDeployment(d, onChain) : undefined;
  const feeSource = await contract.feeSource().catch(() => undefined);
  show(deploymentPanel({ deployment: d, onChain, violations, settings: settings?.datum, feeSource, now: BigInt(Date.now()) }));
  return violations !== undefined && violations.length === 0;
}

/** Scan an instrument's chain as its owner (R-OFF-16, R-OFF-09). */
async function scan(s: Session, record: InstrumentRecord): Promise<OwnerSnapshot> {
  const owner = await s.contract("owner");
  return scanInstrument({ contract: owner, index: s.index, base: s.store.params(record), chain: s.store.chain(record), approvals: s.store.approvalsOf(record) });
}

/**
 * R-OFF-09: the recorded position follows the chain. When someone else spent
 * from it (a rescue, a Pay by whoever learned the link), the record moves to
 * the latest position that holds the balance; while the balance sits in an
 * escrow, the burned address is reported instead of shown as current.
 */
async function followPosition(s: Session, record: InstrumentRecord, snap?: OwnerSnapshot): Promise<InstrumentRecord> {
  snap ??= await spin(`Following ${record.id} on chain`, () => scan(s, record));
  if (!snap.positions.find((p) => p.position === record.position)?.burned) return record;
  const live = snap.positions.filter((p) => p.position > record.position && !p.burned && p.utxos.length > 0).at(-1);
  if (!live) {
    note("warning", `R-OFF-09: x${record.position} of ${record.id} was spent; its balance is not at a later address yet (an open escrow?). Run: ${cli("watch")}`);
    return record;
  }
  note("warning", `R-OFF-09: x${record.position} of ${record.id} was spent by another transaction; following the balance to x${live.position}`);
  s.store.moveInstrument(record.id, live.position);
  return s.store.instrument(record.id)!;
}

/** An instrument's panel at its current position, with the R-OFF-16 warnings. */
async function showInstrument(s: Session, record: InstrumentRecord): Promise<void> {
  const params = s.store.params(record, record.position);
  const utxos = await s.readContract()!.instrumentUtxos(params);
  const views = utxos.map((u) => ({ ref: outRefOf(u), value: sumUtxos([u]), valueSize: valueSize(u.assets) }));
  show(
    instrumentPanel({
      record,
      bech32: toBech32(instrumentAddress(s.requireDeployment().gcql.scriptHash, params), s.env.networkId),
      value: sumUtxos(utxos),
      utxos: utxos.length,
      linksLeft: record.length - record.position,
      warnings: instrumentWarnings(views),
      mainnet: s.mainnet,
    }),
  );
}

const merchantLabel = (s: Session, pay: PayRecord): string => {
  const role = ROLE_NAMES.find((r) => s.wallets[r].address.payment.hash === pay.escrow.merchantAddr.payment.hash);
  return role ? roleTag(role) : pay.escrow.merchantAddr.payment.hash.slice(0, 12) + "…";
};

const showEscrow = (s: Session, pay: PayRecord, now = BigInt(Date.now())) => show(escrowPanel({ pay, now, mainnet: s.mainnet, merchantLabel: merchantLabel(s, pay) }));

// ── status / wallets / topup ─────────────────────────────────────────────────

export async function wallets(s: Session, { quiet = false } = {}): Promise<void> {
  const lines = await Promise.all(
    ROLE_NAMES.map(async (role) => {
      const b = await s.balance(role).catch(() => undefined);
      return { role, bech32: s.wallets[role].bech32, lovelace: b?.lovelace, tokens: b?.tokens };
    }),
  );
  show(walletsPanel(s.network, lines));
  if (!quiet && lines.some((l) => l.lovelace === 0n)) next(cli("topup"));
}

/** Fund the role wallets: the devnet faucet, or the owner's wallet elsewhere. */
export async function topup(s: Session, adaEach?: string): Promise<void> {
  if (s.network === "devnet") {
    const amounts: Record<Role, number> = { owner: 1000, merchant: 200, operator: 500, third: 200 };
    for (const role of ROLE_NAMES) {
      await spin(`Faucet → ${ROLES[role].label} (${amounts[role]} ADA)`, () => topupOnDevnet(s.env.provider, s.wallets[role].bech32, amounts[role]));
    }
  } else {
    if (s.mainnet) throw new UsageError("topup does not move funds on mainnet; fund each role yourself");
    const each = parseAda(adaEach ?? "40");
    const others = ROLE_NAMES.filter((r) => r !== "owner");
    const balances = await Promise.all(others.map((r) => s.balance(r)));
    const recipients = others.filter((_, i) => balances[i]!.lovelace < each);
    if (recipients.length === 0) note("success", `Every role already holds ${s.formatAda(each)} or more`);
    else {
      await run(
        s,
        "owner",
        "Transfer built",
        async () => {
          let tx = s.wallets.owner.client.newTx();
          for (const role of recipients) tx = tx.payToAddress({ address: toAddress(s.wallets[role].address, s.env.networkId), assets: toAssets(lovelace(each)) });
          return builtOf(await (await tx.build()).toTransaction());
        },
        () => `Owner → ${recipients.map((r) => ROLES[r].label).join(", ")}: ${s.formatAda(each)} each`,
      );
    }
  }
  await wallets(s, { quiet: true });
  next(s.deployment() ? cli("fund 20") : cli("deploy"));
}

export async function status(s: Session): Promise<void> {
  await wallets(s, { quiet: true });
  const d = s.deployment();
  if (!d) {
    show(box(titled("📜", "Deployment"), [`Nothing deployed on ${s.network} yet.`], { tone: "yellow" }));
    next(cli("topup"), cli("deploy"));
    return;
  }
  if (!(await showDeployment(s, d))) return;
  const instruments = deployedInstruments(s);
  const stale = s.store.instruments().length - instruments.length;
  if (stale > 0) note("warning", `${stale} instrument${stale > 1 ? "s" : ""} of an earlier deployment hidden (R-OFF-06)`);
  for (const record of instruments) await showInstrument(s, await followPosition(s, record));
  const now = BigInt(Date.now());
  const open = s.store.pays().filter((p) => p.status === "open");
  for (const pay of open) showEscrow(s, pay, now);

  const hints: string[] = [];
  if (instruments.length === 0) hints.push(cli("fund 20"));
  for (const pay of open) {
    const ref = pay.txHash.slice(0, 8);
    hints.push(escrowPhase(pay.escrow, now) === "payable" ? cli(`release ${ref}`) : cli(`refund escrow ${ref} --as owner`));
  }
  if (hints.length === 0) hints.push(cli("pay last 5"), cli("watch"));
  next(...hints);
}

// ── deploy ───────────────────────────────────────────────────────────────────

export async function deploy(s: Session, opts: { releaseFee?: string; sweepFee?: string; applyDelay?: string; force?: boolean }): Promise<void> {
  const existing = s.deployment();
  if (existing && !opts.force) {
    show(deploymentPanel({ deployment: existing, now: BigInt(Date.now()) }));
    throw new UsageError(`Already deployed on ${s.network} (${s.store.deploymentPath}). Pass --force to deploy a new instance.`);
  }
  const applyDelay = opts.applyDelay !== undefined ? BigInt(Math.round(Number(opts.applyDelay) * 1000)) : DEV_APPLY_DELAY_MS;
  const initial = {
    releaseFee: opts.releaseFee ? parseAda(opts.releaseFee) : INITIAL_RELEASE_FEE,
    sweepFee: opts.sweepFee ? parseAda(opts.sweepFee) : INITIAL_SWEEP_FEE,
  };
  show(
    box(
      titled("🚀", "Deploy"),
      [
        field("operator", s.wallets.operator.bech32.slice(0, 24) + "…"),
        field("initial fees", `release ${s.formatAda(initial.releaseFee)} · sweep ${s.formatAda(initial.sweepFee)}`),
        field("apply delay", duration(applyDelay)),
        [["Two transactions: the settings asset with its script, then the gcql script.", "dim"]],
      ],
      { tone: s.tone, aside: s.network },
    ),
  );
  const { txs, deployment: built } = await spin("Built and evaluated locally (R-OFF-08)", () =>
    buildDeployment({ client: s.wallets.operator.client, network: s.network, initial, applyDelay, tokenName: SETTINGS_TOKEN_NAME }),
  );
  // R-OFF-02 before anything is submitted: the worst admitted case under this network's live limits.
  const protocolParams = await s.wallets.operator.client.getProtocolParameters();
  const report = await spin(`R-OFF-02: measuring every operation near maxValueSize under ${s.network}'s live parameters`, () => measureBudget({ deployment: built, protocolParams, initial }));
  show(budgetPanel(report));
  assertNone(checkBudget(report));
  const deployment: Deployment = { ...built, budget: { ...report, measuredAt: new Date().toISOString() } };
  await s.submit("operator", txs[0], "1/2 settings asset + settings reference script");
  await s.submit("operator", txs[1], "2/2 gcql reference script");
  s.saveDeployment(deployment);
  note("success", `Saved ${paint("dim", s.store.deploymentPath)}`);
  await s.verify();
  note("success", "R-OFF-03 and R-OFF-06 verified against the chain");
  await showDeployment(s, deployment);
  next(cli("fund 20"));
}

// ── fund ─────────────────────────────────────────────────────────────────────

export async function fund(s: Session, adaAmount: string, opts: { id?: string; windows?: string }): Promise<InstrumentRecord> {
  const deposit = parseAda(adaAmount);
  const windows = opts.windows ?? (s.mainnet ? "default" : "dev");
  if (windows !== "dev" && windows !== "default") throw new UsageError('--windows must be "dev" or "default"');
  const devWindows = windows === "dev";
  const contract = await s.contract("owner");
  const w = devWindows ? DEV_WINDOWS : DEFAULT_WINDOWS;
  const record = s.store.newInstrument({ id: opts.id, scriptHash: contract.scriptHash, cancelWindow: w.cancelWindow, creditWindow: w.creditWindow, devWindows, netId: s.env.networkId });
  try {
    await run(
      s,
      "owner",
      `Instrument ${record.id}: chain of ${record.length} links derived (R-OFF-10), deposit built`,
      () => contract.createInstrument({ params: s.store.params(record), deposit: lovelace(deposit), devWindows }),
      () => `Fund ${record.id} with ${s.formatAda(deposit)} in one deposit (R-OFF-05)`,
    );
  } catch (e) {
    s.store.dropInstrument(record.id);
    throw e;
  }
  await showInstrument(s, record);
  next(cli(`pay ${record.id} 5`), cli(`refund owner ${record.id}`));
  return record;
}

// ── pay ──────────────────────────────────────────────────────────────────────

/** The instrument's current parameters and the link of depth `k` above them (OPEN-04 when exhausted). */
function current(s: Session, record: InstrumentRecord, k: number): { params: InstrumentParams; link: string } {
  const params = s.store.params(record, record.position);
  return { params, link: s.store.chain(record).linkFor(params.lock, k) };
}

/**
 * The CLI terminal's acceptance policy (R-OFF-12): at least the R-OFF-05 load
 * (so INV-09 holds for the merchant output), and a credit window no longer
 * than the owner's default.
 */
async function terminalPolicy(contract: GcqlContract): Promise<TerminalPolicy> {
  const pp = await contract.client.getProtocolParameters();
  return { maxCreditWindow: DEFAULT_WINDOWS.creditWindow, minLovelace: FALLBACK_RELEASE_FEE + merchantMinAda(pp.coinsPerUtxoByte) };
}

/**
 * The owner approves one charge at the instrument's current position: up to
 * `maxAda` to `to` (R-OFF-16 recognition). Revealing the depth-1 link to that
 * terminal is what the approval stands for.
 */
export function approve(s: Session, instrument: string | undefined, maxAda: string, opts: { to?: string }): void {
  const record = instrumentOf(s, instrument);
  const to = roleOf(opts.to, "merchant", ["merchant", "third"]);
  const maxLovelace = parseAda(maxAda);
  s.store.addApproval({ instrumentId: record.id, position: record.position, merchant: s.wallets[to].address, maxLovelace, createdAt: new Date().toISOString() });
  note("success", `${roleTag("owner")} approves up to ${s.formatAda(maxLovelace)} to the ${ROLES[to].label} from x${record.position} of ${record.id}`);
  next(cli(`pay ${record.id} ${maxAda}`));
}

export async function pay(s: Session, instrument: string | undefined, adaAmount: string, opts: { as?: string; to?: string; noSettings?: boolean }): Promise<PayRecord> {
  const record = instrumentOf(s, instrument);
  const by = roleOf(opts.as, "merchant", ["merchant", "third"]);
  const to = roleOf(opts.to, by, ["merchant", "third"]);
  const amount = parseAda(adaAmount);
  const { params, link } = current(s, record, DEPTH.pay);
  // The honest terminal is the merchant charging for itself. Unless the owner
  // already approved this position (`approve`), it approves this exact charge
  // now, before the link is revealed, so a following monitor never sees the
  // Pay before its approval. Anyone else charges without an approval.
  const approved = s.store.approvals().some((a) => a.instrumentId === record.id && a.position === record.position);
  if (!approved && by === "merchant" && to === "merchant") {
    s.store.addApproval({ instrumentId: record.id, position: record.position, merchant: s.wallets.merchant.address, maxLovelace: amount, createdAt: new Date().toISOString() });
  }
  note("info", `The owner reveals ${paint("magenta", `x${record.position + 1}`)} to the ${ROLES[by].label} ${paint("dim", link.slice(0, 16) + "…")}`);
  const contract = await s.contract(by);
  const built = await run(
    s,
    by,
    `Pay built: whole balance of ${record.id} into a new escrow`,
    async () => contract.pay({ params, link, merchantAddr: s.wallets[to].address, amount: lovelace(amount), useSettings: !opts.noSettings, terminalPolicy: await terminalPolicy(contract) }),
    (b) => `${b.feeSource.kind === "fallback" ? `[fallback fees: ${b.feeSource.reason}] ` : ""}${roleTag(by)} charges ${s.formatAda(amount)}`,
  );
  const record2: PayRecord = {
    txHash: built.submitted,
    instrumentId: record.id,
    escrow: built.escrow,
    escrowRef: built.escrowRef,
    by,
    recognized: s.store.approvalsOf(record).some((a) => matchesApproval({ params, escrow: built.escrow }, a)),
    createdAt: new Date().toISOString(),
    status: "open",
  };
  s.store.addPay(record2);
  s.store.advance(record, built.successor);
  showEscrow(s, record2);
  const ref = record2.txHash.slice(0, 8);
  next(cli(`release ${ref} --wait`), cli(`refund escrow ${ref} --as owner`), cli("watch"));
  return record2;
}

// ── refunds ──────────────────────────────────────────────────────────────────

/** OP-REFUND-OWNER (depth 2) or OP-REFUND-RESCUE (depth 1, sweep fee) on an instrument. */
export async function refundInstrument(s: Session, kind: "owner" | "rescue", instrument: string | undefined, opts: { as?: string } = {}): Promise<void> {
  const record = instrumentOf(s, instrument);
  const i = record.position;
  if (kind === "owner") {
    const { params, link } = current(s, record, DEPTH.refundOwner);
    const contract = await s.contract("owner");
    const built = await run(s, "owner", `Refund built: depth-2 link x${i + 2}, balance to the successor`, () => contract.refundOwner({ params, link }), () => `${roleTag("owner")} moves ${record.id} from x${i} to x${i + 2}`);
    s.store.advance(record, built.successor);
  } else {
    const by = roleOf(opts.as, "third");
    const { params, link } = current(s, record, DEPTH.refundRescue);
    const contract = await s.contract(by);
    const built = await run(s, by, `Rescue built: depth-1 link x${i + 1}, sweep fee to the treasury`, () => contract.refundRescue({ params, link }), (b) => `${roleTag(by)} rescues ${record.id} for ${s.formatAda(b.feeSource.fees.sweepFee)}`);
    s.store.advance(record, built.successor);
  }
  await status(s);
}

/** OP-REFUND-ESCROW-OWNER / -MERCHANT / -THIRD. */
export async function refundEscrow(s: Session, ref: string | undefined, opts: { as?: string }): Promise<void> {
  const pay = openPayOf(s, ref);
  const by = roleOf(opts.as, "owner");
  const record = recordOfPay(s, pay);
  const contract = await s.contract(by);
  const e = pay.escrow;
  const phase = escrowPhase(e, BigInt(Date.now()));
  const what = () => `${roleTag(by)} refunds the escrow back to the owner's chain`;
  let built;
  if (by === "owner") {
    if (!record) throw new UsageError("The owner refunds only escrows of its own instruments");
    const chain = s.store.chain(record);
    const observed = await spin("Reading the Pay back from the chain (R-OFF-01)", () => observePay(s.index, pay.txHash, contract.scriptHash));
    if (!observed) throw new UsageError(`R-OFF-01: Pay ${pay.txHash.slice(0, 8)} is not visible on chain as a Pay; no link is revealed`);
    const link = escrowRefundLink(chain, observed.escrow);
    built = await run(
      s,
      by,
      `Escrow refund built (${phase}): depth-1 link relative to E.succParams.lock`,
      () => contract.escrowRefundOwner({ pay: observed, owned: ownedPositions(chain, s.store.params(record)), link }),
      what,
    );
  } else if (by === "merchant") {
    built = await run(s, by, `Escrow refund built (${phase}): signed by the merchant`, () => contract.escrowRefundMerchant({ escrow: e, utxo: pay.escrowRef }), what);
  } else {
    built = await run(s, by, `Third-party refund built (${phase}): sweep fee to the treasury`, () => contract.escrowRefundThird({ escrow: e, utxo: pay.escrowRef }), what);
  }
  s.store.closePay(pay.txHash, "refunded", built.submitted);
  if (record) s.store.advance(record, built.successor);
  await status(s);
}

// ── release ──────────────────────────────────────────────────────────────────

/** Wait until the escrow is payable (after creditUntil plus one slot). */
export async function waitPayable(pay: PayRecord): Promise<void> {
  const now = BigInt(Date.now());
  if (escrowPhase(pay.escrow, now) !== "payable") await countdown(`Waiting for creditUntil (${escrowPhase(pay.escrow, now)})`, Number(pay.escrow.creditUntil - now) + SLOT_MARGIN_MS);
}

export async function release(s: Session, ref: string | undefined, opts: { as?: string; wait?: boolean }): Promise<void> {
  const pay = openPayOf(s, ref);
  const by = roleOf(opts.as, "third");
  const now = BigInt(Date.now());
  if (escrowPhase(pay.escrow, now) !== "payable" && !opts.wait) throw new UsageError(`Not payable yet: ${duration(pay.escrow.creditUntil - now)} until creditUntil. Add --wait to wait.`);
  await waitPayable(pay);
  const contract = await s.contract(by);
  const built = await run(
    s,
    by,
    "Release built: merchant share, release fee, remainder to E.succParams",
    () => contract.release({ escrow: pay.escrow, utxo: pay.escrowRef }),
    (b) => `${roleTag(by)} releases ${valueText(pay.escrow.amount, s.mainnet)} (remainder ${valueText(b.remainder, s.mainnet)})`,
  );
  s.store.closePay(pay.txHash, "released", built.submitted);
  const record = recordOfPay(s, pay);
  if (record) s.store.advance(record, built.successor);
  await status(s);
}

// ── settings ─────────────────────────────────────────────────────────────────

export async function settingsShow(s: Session): Promise<void> {
  await showDeployment(s, s.requireDeployment());
  const settings = await s.readContract()!.settingsState().catch(() => undefined);
  next(settings?.datum.nextApply !== undefined ? cli("settings apply --wait") : cli("settings propose --release-fee 1.5 --sweep-fee 1"));
}

export async function settingsPropose(s: Session, opts: { releaseFee?: string; sweepFee?: string }): Promise<void> {
  const contract = await s.contract("operator");
  const state = await contract.settingsState();
  if (!state) throw new UsageError("The settings asset is not on chain (R-SET-05)");
  const { current: now } = state.datum;
  const proposed = {
    treasury: now.treasury,
    releaseFee: opts.releaseFee ? parseAda(opts.releaseFee) : now.releaseFee,
    sweepFee: opts.sweepFee ? parseAda(opts.sweepFee) : now.sweepFee,
  };
  const built = await run(
    s,
    "operator",
    "Proposal built (R-OFF-14 checked)",
    () => contract.settingsPropose({ next: proposed }),
    () => `${roleTag("operator")} proposes release ${s.formatAda(proposed.releaseFee)} · sweep ${s.formatAda(proposed.sweepFee)}`,
  );
  note("info", `Applies at ${new Date(Number(built.nextApply)).toLocaleTimeString()} (${duration(built.nextApply - BigInt(Date.now()))})`);
  await settingsShow(s);
}

export async function settingsApply(s: Session, opts: { wait?: boolean }): Promise<void> {
  const contract = await s.contract("operator");
  const nextApply = (await contract.settingsState())?.datum.nextApply;
  if (nextApply === undefined) throw new UsageError("No pending proposal. Run settings propose first.");
  const left = Number(nextApply - BigInt(Date.now()));
  if (left > 0 && !opts.wait) throw new UsageError(`The change applies in ${duration(left)} (R-OFF-17). Add --wait to wait.`);
  if (left > -SLOT_MARGIN_MS) await countdown("Waiting for next_apply", left + SLOT_MARGIN_MS);
  await run(s, "operator", "Apply built", () => contract.settingsApply(), (b) => `${roleTag("operator")} applies release ${s.formatAda(b.applied.releaseFee)} · sweep ${s.formatAda(b.applied.sweepFee)}`);
  await settingsShow(s);
}

// ── watch (owner monitor) ────────────────────────────────────────────────────

/** R-OFF-16 / R-OFF-09: scan every instrument; with `act`, refund and recover. Returns the actions taken. */
export async function watch(s: Session, opts: { act?: boolean; quiet?: boolean } = {}): Promise<number> {
  const owner = await s.contract("owner");
  const nextApply = (await owner.settingsState().catch(() => undefined))?.datum.nextApply;
  if (nextApply !== undefined && nextApply <= BigInt(Date.now())) {
    note("warning", `R-OFF-17: a settings change is overdue by ${duration(BigInt(Date.now()) - nextApply)}; the operator should run ${cli("settings apply")}`);
  }
  let acted = 0;
  for (const listed of deployedInstruments(s)) {
    const chain = s.store.chain(listed);
    const snap = await spin(`Scanning ${listed.id} on chain`, () => scan(s, listed));
    const record = await followPosition(s, listed, snap);
    const rows: Row[] = snap.pays.map((p): Row => [
      [`Pay ${p.txHash.slice(0, 8)} `, "bold"],
      [p.recognized ? "recognized " : "NOT recognized ", p.recognized ? "green" : "red"],
      [p.outcome, p.outcome === "open" ? "yellow" : "dim"],
    ]);
    if (rows.length === 0) rows.push([["No Pay from this instrument yet", "dim"]]);
    rows.push(null, ...snap.review.actions.map((a): Row => [["→ ", "yellow"], [a.kind === "refund-escrow" ? `refund Pay ${a.pay.txHash.slice(0, 8)} (${a.phase}${a.reason === "destination-burned" ? ", destination burned" : ""})` : `recover x${chain.indexOf(a.instrument.params.lock) ?? "?"} (depth 2)`]]));
    rows.push(...snap.review.warnings.map((w): Row => [[`! ${w.anchor} `, "yellow"], [w.message]]));
    const idle = snap.review.actions.length === 0 && snap.review.warnings.length === 0;
    if (idle) rows.push([["✓ nothing to do", "green"]]);
    if (!(opts.quiet && idle)) show(box(titled("👁️", `Owner monitor · ${record.id}`), rows, { tone: snap.review.actions.length > 0 ? "yellow" : "green" }));

    if (!opts.act) continue;
    const owned = ownedPositions(chain, s.store.params(record));
    for (const action of snap.review.actions) {
      if (action.kind === "refund-escrow") {
        const { pay: p } = action;
        const built = await run(
          s,
          "owner",
          action.reason === "destination-burned" ? `Refund built for Pay ${p.txHash.slice(0, 8)}: its destination is burned` : `Refund built for unrecognized Pay ${p.txHash.slice(0, 8)}`,
          () => owner.escrowRefundOwner({ pay: p, owned, link: escrowRefundLink(chain, p.escrow) }),
          () => (action.reason === "destination-burned" ? `${roleTag("owner")} refunds a Pay to a burned destination (R-OFF-18)` : `${roleTag("owner")} refunds an unrecognized Pay (R-OFF-16)`),
        );
        s.store.addPay({ txHash: p.txHash, instrumentId: record.id, escrow: p.escrow, escrowRef: p.escrowRef, by: "unknown", recognized: p.recognized, createdAt: new Date().toISOString(), status: "open" });
        s.store.closePay(p.txHash, "refunded", built.submitted);
        s.store.advance(record, built.successor);
      } else {
        const params = action.instrument.params;
        const built = await run(s, "owner", "Recovery built: depth-2 link", () => owner.refundOwner({ params, link: recoveryLink(chain, params) }), () => `${roleTag("owner")} recovers left-out UTxOs (R-OFF-16)`);
        s.store.advance(record, built.successor);
      }
      acted++;
    }
  }
  if (!opts.act && !opts.quiet) next(cli("watch --act"));
  return acted;
}

/**
 * R-OFF-16 as a service: run the monitor every `intervalSec` seconds until
 * interrupted. Each pass rereads the local state (other CLI runs write it
 * under the store lock) and acts idempotently: an escrow already refunded is
 * no longer open on the next pass.
 */
export async function follow(s: Session, opts: { act?: boolean; interval?: string; passes?: number }): Promise<void> {
  const intervalMs = Math.round(Number(opts.interval ?? "20") * 1000);
  if (!(intervalMs >= 1000)) throw new UsageError("--interval must be at least 1 second");
  note("info", `Following every ${intervalMs / 1000} s${opts.act ? ", acting" : " (add --act to refund and recover)"}. Ctrl-C stops.`);
  for (let pass = 1; opts.passes === undefined || pass <= opts.passes; pass++) {
    s.store.refresh();
    const acted = await watch(s, { act: opts.act, quiet: true }).catch((error: unknown) => {
      // A transient provider error must not stop the monitor; the next pass retries.
      note("error", `Pass ${pass} failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
    note(acted > 0 ? "success" : "info", `${new Date().toLocaleTimeString()} pass ${pass}: ${acted > 0 ? `${acted} action${acted > 1 ? "s" : ""} taken` : "nothing to do"}`);
    if (opts.passes === undefined || pass < opts.passes) await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** The value at an instrument's current position. */
export async function instrumentValue(s: Session, id: string): Promise<AssetList> {
  const record = instrumentOf(s, id);
  return sumUtxos(await s.readContract()!.instrumentUtxos(s.store.params(record, record.position)));
}
