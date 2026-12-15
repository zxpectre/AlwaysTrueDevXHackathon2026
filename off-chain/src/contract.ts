// Transaction builders for every GCQL operation (PROTOCOL.md §5) and for the
// settings UTxO, on Evolution SDK's TransactionBuilder.
//
// Each builder runs the protocol pre-checks of `core/rules.ts` first, so a
// transaction that the validator would reject fails here with the PROTOCOL.md
// anchor of the rule, before anything is signed. Builders return the UNSIGNED
// transaction as CBOR hex plus the data derived for it (the escrow `E`, the
// successor, …); `signAndSubmit` signs with the client's wallet.
//
// Conventions shared by all builders:
// - Every script input of a transaction carries the same static redeemer, so
//   the marker input's redeemer is the operation (R-INP-03) and every other
//   input satisfies R-GEN-03 with the same parameters.
// - Validity bounds are slot boundaries (core/time.ts), so the bounds the
//   script sees are the ones computed here (R-TIME-02).
// - Scripts are evaluated locally (evaluator.ts) before the transaction is
//   returned for signing, and the collateral carries a return output and
//   `totalCollateral` (R-OFF-08).
// - The wallet's UTxOs that carry a reference script or the settings asset
//   are never spent by coin selection.
//
// No Node-only dependency: this module runs in a browser as well.
import {
  Assets,
  Bytes,
  Client,
  Credential as EvoCredential,
  type Data,
  DatumHash,
  InlineDatum,
  KeyHash,
  Script,
  Transaction,
  TransactionHash,
  TransactionInput,
  TransactionWitnessSet,
  UTxO,
} from "@evolution-sdk/evolution";
import type { Evaluator } from "@evolution-sdk/evolution/sdk/builders/TransactionBuilder";

import { gcqlScript, scriptAddress, scriptHashOf, settingsScript, type Blueprint } from "./blueprint.js";
import { escrowAddress, escrowSuccessorParams, fromAddress, instrumentAddress, isProtocolAddress, sameAddress, toAddress, withLock } from "./core/address.js";
import { depthOf } from "./core/chain.js";
import { actionToData, markerToData, settingsDatumFromData, settingsDatumToData, settingsMintToData, settingsSpendToData } from "./core/codec.js";
import { assertNone, ProtocolError } from "./core/errors.js";
import { isOwnersEscrow, type ObservedPay } from "./core/monitor.js";
import { balance as balanceOf, marker as markerOf, outRefKey, sameOutRef } from "./core/inputs.js";
import { DEPTH, FALLBACK_RELEASE_FEE, FALLBACK_SWEEP_FEE, MAX_UTXOS_PER_TX } from "./core/protocol.js";
import { checkFallback, checkFeeSource, checkMinimumLoad, checkOperatorFees, checkOwnerWindows, checkPay, checkScriptPayee, checkTerminalInstrument, type ScriptLanguage, type TerminalPolicy } from "./core/rules.js";
import { floorToSlot, lowerBoundAfter, type SlotTiming, upperBoundBefore } from "./core/time.js";
import type { Action, AssetList, Credential, EscrowParams, FeeSettings, GcqlConfig, Hex, InstrumentParams, OutRef, PlutusAddress, SettingsConfig, SettingsDatum } from "./core/types.js";
import { canonical, fromAssets, isEmpty, lovelace, quantityOf, subtract, toAssets } from "./core/value.js";
import { checkDeployment, type Deployment } from "./deployment.js";
import { localEvaluator } from "./evaluator.js";
import { txHashOf } from "./txview.js";

/** Any client with a provider and a wallet address; `signAndSubmit` needs a signing one. */
export type ContractClient = Client.ReadOnlyClient | Client.SigningClient;

/** An unsigned transaction and its id. */
export type BuiltTx = { readonly txCbor: Hex; readonly txHash: Hex };

/** Where the fees of an `OP-PAY` or `OP-REFUND-RESCUE` come from (DEF-FEE-SOURCE). */
export type FeeSourceChoice =
  | { readonly kind: "settings"; readonly fees: FeeSettings; readonly utxo: UTxO.UTxO; readonly datum: SettingsDatum }
  | { readonly kind: "fallback"; readonly fees: FeeSettings; readonly reason: string };

/** The wallet that signs: its payment key hash (enterprise or base address). */
export type Signer = { readonly keyHash: Hex; readonly address: PlutusAddress };

/** Default validity window of a transaction (ms). */
export const DEFAULT_TTL_MS = 120_000n;

/** Lovelace locked with the settings asset (min-ADA is added when needed). */
const SETTINGS_UTXO_LOVELACE = 2_000_000n;

/**
 * Collateral amounts tried in order. The builder takes whole wallet UTxOs
 * (pure ADA first, largest first) up to the amount and fails when what is
 * left over is above zero but below the minimum UTxO (about 1 ADA). Trying
 * one ADA less, then one more, moves the leftover out of that band. Each
 * amount covers 150 % of the fee of any transaction this protocol builds
 * (R-OFF-02 keeps them far below the limits).
 */
const COLLATERAL_TARGETS = [5_000_000n, 4_000_000n, 6_000_000n] as const;
const COLLATERAL_DUST = /Collateral return \(\d+ lovelace\) is below minimum UTxO/;

export const outRefOf = (u: UTxO.UTxO): OutRef => ({ txHash: TransactionHash.toHex(u.transactionId), outputIndex: Number(u.index) });

const inputOf = (ref: OutRef) => new TransactionInput.TransactionInput({ transactionId: TransactionHash.fromHex(ref.txHash), index: BigInt(ref.outputIndex) });

const inlineDatum = (data: Data.Data) => new InlineDatum.InlineDatum({ data });

/** True for UTxOs with a datum hash, which terminals skip (R-OFF-13). */
export const hasDatumHash = (u: UTxO.UTxO): boolean => u.datumOption !== undefined && DatumHash.isDatumHash(u.datumOption);

/** The summed value of some UTxOs (DEF-BALANCE when they are the script inputs). */
export const sumUtxos = (utxos: readonly UTxO.UTxO[]): AssetList => balanceOf(utxos.map((u) => fromAssets(u.assets)));

/** An unsigned transaction with its id. */
export const builtOf = (tx: Transaction.Transaction): BuiltTx => {
  const txCbor = Transaction.toCBORHex(tx);
  return { txCbor, txHash: txHashOf(txCbor) };
};

/** Serialized size of a value in bytes, as the ledger's `maxValueSize` counts it. */
export const valueSize = (assets: Assets.Assets): number => Assets.toCBORBytes(assets).length;

/**
 * The bindings of one deployment for one wallet. Construct one per party
 * (owner, terminal, operator, third party): the client's wallet pays the
 * network fee, provides collateral and signs.
 */
export class GcqlContract {
  readonly client: ContractClient;
  readonly deployment: Deployment;
  readonly networkId: number;
  readonly scriptHash: Hex;
  private readonly evaluator: Evaluator;
  private readonly now: () => bigint;
  private readonly refCache = new Map<string, UTxO.UTxO>();

  constructor(input: {
    client: ContractClient;
    deployment: Deployment;
    /** Script evaluator. Defaults to local evaluation (R-OFF-08). */
    evaluator?: Evaluator;
    /** Wall-clock source in POSIX ms (tests inject a fixed time). */
    now?: () => bigint;
  }) {
    this.client = input.client;
    this.deployment = input.deployment;
    this.networkId = input.deployment.networkId;
    this.scriptHash = input.deployment.gcql.scriptHash;
    this.evaluator = input.evaluator ?? localEvaluator;
    this.now = input.now ?? (() => BigInt(Date.now()));
  }

  /**
   * The documented entry point: a contract whose deployment passed R-OFF-03
   * and R-OFF-06 against the chain (the on-chain reference scripts hash to
   * the locally recomputed scripts), so no address is presented before that
   * check. Throws a ProtocolError naming the first violated rule.
   */
  static async open(input: ConstructorParameters<typeof GcqlContract>[0]): Promise<GcqlContract> {
    const contract = new GcqlContract(input);
    const violations = checkDeployment(input.deployment, await contract.onChainScriptHashes());
    if (violations.length > 0) throw new ProtocolError(violations[0]!.anchor, violations.map((x) => `${x.anchor}: ${x.message}`).join("; "));
    return contract;
  }

  // ── Context ────────────────────────────────────────────────────────────────

  get config(): GcqlConfig {
    return this.deployment.gcql.config;
  }

  /** True when `u` holds the settings asset. */
  private holdsSettingsAsset(u: UTxO.UTxO): boolean {
    return quantityOf(fromAssets(u.assets), this.deployment.settings.policyId, this.deployment.settings.config.tokenName) > 0n;
  }

  /** The address of an instrument or successor, in the ledger's form. */
  private instrumentOut(p: InstrumentParams) {
    return toAddress(instrumentAddress(this.scriptHash, p), this.networkId);
  }

  get slotTiming(): SlotTiming {
    return this.client.chain.slotConfig;
  }

  /** The wallet's payment key hash and address. */
  async signer(): Promise<Signer> {
    const address = fromAddress(await this.client.address());
    if (address.payment.type !== "key") throw new Error("The wallet's payment credential must be a key hash");
    return { keyHash: address.payment.hash, address };
  }

  /** Wallet UTxOs coin selection may spend: none holding a reference script or the settings asset. */
  async spendableWalletUtxos(): Promise<UTxO.UTxO[]> {
    const utxos = await this.client.getWalletUtxos();
    return utxos.filter((u) => u.scriptRef === undefined && !this.holdsSettingsAsset(u));
  }

  private async referenceUtxo(ref: OutRef): Promise<UTxO.UTxO> {
    const key = outRefKey(ref);
    const cached = this.refCache.get(key);
    if (cached) return cached;
    const [utxo] = await this.client.getUtxosByOutRef([inputOf(ref)]);
    if (!utxo) throw new Error(`Reference UTxO ${key} not found`);
    this.refCache.set(key, utxo);
    return utxo;
  }

  /** The UTxO carrying the `gcql` reference script. */
  gcqlReference = (): Promise<UTxO.UTxO> => this.referenceUtxo(this.deployment.gcql.referenceScript);

  /** The UTxO carrying the `settings` reference script. */
  settingsReference = (): Promise<UTxO.UTxO> => this.referenceUtxo(this.deployment.settings.referenceScript);

  /** R-OFF-06: the hashes of the scripts held by the on-chain reference UTxOs. */
  async onChainScriptHashes(): Promise<{ gcql?: Hex; settings?: Hex }> {
    const hashOf = (u: UTxO.UTxO) => (u.scriptRef ? scriptHashOf(u.scriptRef) : undefined);
    const [gcql, settings] = await Promise.all([this.gcqlReference(), this.settingsReference()]);
    return { gcql: hashOf(gcql), settings: hashOf(settings) };
  }

  // ── Queries ────────────────────────────────────────────────────────────────

  /** UTxOs at a protocol address, without those carrying a datum hash (R-OFF-13). */
  async protocolUtxos(address: PlutusAddress): Promise<UTxO.UTxO[]> {
    const utxos = await this.client.getUtxos(toAddress(address, this.networkId));
    return utxos.filter((u) => !hasDatumHash(u));
  }

  instrumentUtxos = (p: InstrumentParams): Promise<UTxO.UTxO[]> => this.protocolUtxos(instrumentAddress(this.scriptHash, p));

  escrowUtxos = (e: EscrowParams): Promise<UTxO.UTxO[]> => this.protocolUtxos(escrowAddress(this.scriptHash, e));

  /** The settings UTxO and its datum, or undefined when the settings asset is gone. */
  async settingsState(): Promise<{ utxo: UTxO.UTxO; datum: SettingsDatum } | undefined> {
    const address = scriptAddress(this.deployment.settings.policyId, this.networkId);
    const utxos = await this.client.getUtxos(address);
    const utxo = utxos.find((u) => this.holdsSettingsAsset(u));
    if (!utxo) return undefined;
    if (!utxo.datumOption || !InlineDatum.isInlineDatum(utxo.datumOption)) throw new ProtocolError("R-SET-05", "the settings UTxO has no inline datum");
    return { utxo, datum: settingsDatumFromData(utxo.datumOption.data) };
  }

  private async requireSettingsState(): Promise<{ utxo: UTxO.UTxO; datum: SettingsDatum }> {
    const state = await this.settingsState();
    if (!state) throw new ProtocolError("R-SET-05", "the settings asset is not on chain");
    return state;
  }

  /**
   * DEF-FEE-SOURCE for a new `OP-PAY` or `OP-REFUND-RESCUE`. The settings UTxO
   * is used when it exists and its values pass R-PAY-04, R-PAY-05 and R-SET-05;
   * otherwise the transaction carries no settings reference input and the
   * fallback values apply (R-SET-02). `useSettings: false` forces the fallback.
   */
  async feeSource(useSettings = true): Promise<FeeSourceChoice> {
    const fallback = this.config.fallback;
    if (!useSettings) return { kind: "fallback", fees: fallback, reason: "settings not requested" };
    let state: Awaited<ReturnType<GcqlContract["settingsState"]>>;
    try {
      state = await this.settingsState();
    } catch (error) {
      return { kind: "fallback", fees: fallback, reason: (error as Error).message };
    }
    if (!state) return { kind: "fallback", fees: fallback, reason: "the settings asset is not on chain" };
    const violations = checkFeeSource(state.datum.current, this.scriptHash, fallback);
    if (violations.length > 0) return { kind: "fallback", fees: fallback, reason: `${violations[0]!.anchor}: ${violations[0]!.message}` };
    return { kind: "settings", fees: state.datum.current, utxo: state.utxo, datum: state.datum };
  }

  // ── Validity ranges ────────────────────────────────────────────────────────

  /**
   * A validity range for `OP-PAY` / `OP-REFUND-RESCUE`: upper bound at most
   * `ttl` ahead, and with a settings source, entirely before or entirely after
   * a pending change (R-SET-03).
   */
  private feeRange(source: FeeSourceChoice, ttl: bigint): { from?: bigint; to: bigint } {
    const t = this.slotTiming;
    const now = this.now();
    let to = floorToSlot(now + ttl, t);
    let from: bigint | undefined;
    const pending = source.kind === "settings" ? source.datum.nextApply : undefined;
    if (pending !== undefined) {
      if (pending > now) to = to < upperBoundBefore(pending, t) ? to : upperBoundBefore(pending, t);
      else from = lowerBoundAfter(pending, t);
      if (to <= now || (from !== undefined && from > now)) {
        throw new ProtocolError("R-SET-03", "a settings change is pending at this instant; retry in one slot");
      }
    }
    return { from, to };
  }

  /** The range of an owner or merchant escrow refund: EARLY before `cancelUntil`, LATE until `creditUntil`. */
  private partyRefundRange(e: EscrowParams, ttl: bigint): { from?: bigint; to: bigint; late: boolean } {
    const t = this.slotTiming;
    const now = this.now();
    const ahead = floorToSlot(now + ttl, t);
    const early = this.earlyEnd(e, ttl);
    if (early > now) return { to: early, late: false };
    const from = lowerBoundAfter(e.cancelUntil, t);
    const lateEnd = upperBoundBefore(e.creditUntil, t);
    const to = ahead < lateEnd ? ahead : lateEnd;
    if (from > now || to <= now) {
      throw new ProtocolError("R-TIME-01", from > now ? "cancelUntil is this slot; retry in one slot" : "the escrow is past creditUntil; only Release applies");
    }
    return { from, to, late: true };
  }

  /** The upper bound of an EARLY refund: `ttl` ahead, but before `cancelUntil` (≤ now when that has passed). */
  private earlyEnd(e: EscrowParams, ttl: bigint): bigint {
    const t = this.slotTiming;
    const ahead = floorToSlot(this.now() + ttl, t);
    const before = upperBoundBefore(e.cancelUntil, t);
    return ahead < before ? ahead : before;
  }

  // ── Build helpers ──────────────────────────────────────────────────────────

  private async finish(builder: ReturnType<ContractClient["newTx"]>): Promise<BuiltTx> {
    const availableUtxos = await this.spendableWalletUtxos();
    for (const [i, setCollateral] of COLLATERAL_TARGETS.entries()) {
      try {
        const built = await builder.build({ evaluator: this.evaluator, availableUtxos, setCollateral });
        return builtOf(await built.toTransaction());
      } catch (e) {
        if (i === COLLATERAL_TARGETS.length - 1 || !COLLATERAL_DUST.test(e instanceof Error ? e.message : String(e))) throw e;
      }
    }
    throw new Error("unreachable");
  }

  /** The script inputs of an operation, with the shared static redeemer and the gcql reference script. */
  private async spend(utxos: readonly UTxO.UTxO[], action: Action) {
    return this.client
      .newTx()
      .readFrom({ referenceInputs: [await this.gcqlReference()] })
      .collectFrom({ inputs: utxos, redeemer: actionToData(action) });
  }

  private requireUtxos(utxos: readonly UTxO.UTxO[], what: string): void {
    if (utxos.length === 0) throw new Error(`No spendable UTxO at the ${what} address`);
    // R-OFF-07: more UTxOs than one transaction spends are swept in several
    // transactions revealing the same link, which this builder does not do.
    if (utxos.length > MAX_UTXOS_PER_TX) {
      throw new ProtocolError("R-OFF-07", `the ${what} holds ${utxos.length} UTxOs; one transaction spends at most ${MAX_UTXOS_PER_TX}`);
    }
  }

  /** The one escrow UTxO an escrow operation spends (R-INP-02). */
  private async escrowInput(e: EscrowParams, ref?: OutRef): Promise<UTxO.UTxO> {
    const utxos = await this.escrowUtxos(e);
    const match = ref ? utxos.find((u) => sameOutRef(outRefOf(u), ref)) : utxos.length === 1 ? utxos[0] : undefined;
    if (!match) {
      throw new ProtocolError("R-INP-02", ref ? "the escrow UTxO is not at the escrow address" : `name the escrow UTxO: ${utxos.length} UTxOs are at the escrow address`);
    }
    return match;
  }

  // ── Instruments ────────────────────────────────────────────────────────────

  /**
   * Fund a new instrument in a single deposit (R-OFF-05). R-TIME-03 and the
   * owner's window rule R-OFF-11 are checked; `devWindows` lifts R-OFF-11
   * (never on mainnet).
   */
  async createInstrument(input: { params: InstrumentParams; deposit: AssetList; devWindows?: boolean }): Promise<BuiltTx & { address: PlutusAddress }> {
    if (input.devWindows && this.networkId === 1) throw new ProtocolError("R-OFF-11", "dev windows are refused on mainnet");
    if (input.params.netId !== BigInt(this.networkId)) throw new ProtocolError("R-ADDR-01", "params.netId differs from the network");
    assertNone(checkOwnerWindows(input.params, { devWindows: input.devWindows }));
    const pp = await this.client.getProtocolParameters();
    assertNone(checkMinimumLoad(input.deposit, pp.coinsPerUtxoByte));
    const address = instrumentAddress(this.scriptHash, input.params);
    const tx = this.client.newTx().payToAddress({ address: toAddress(address, this.networkId), assets: toAssets(canonical(input.deposit)) });
    return { ...(await this.finish(tx)), address };
  }

  /**
   * OP-PAY: a terminal moves the whole balance of the instrument (every UTxO
   * except datum-hash ones, R-OFF-07 and R-OFF-13) into a new escrow.
   */
  async pay(input: {
    params: InstrumentParams;
    link: Hex;
    merchantAddr: PlutusAddress;
    amount: AssetList;
    useSettings?: boolean;
    ttlMs?: bigint;
    /** The terminal's acceptance policy (R-OFF-12). Required unless `skipTerminalPolicy`. */
    terminalPolicy?: TerminalPolicy;
    /** Build without the R-OFF-12 policy (tooling and validator tests only). */
    skipTerminalPolicy?: boolean;
    /** For a script merchant: its language, which must be Plutus V2 or V3 (R-OFF-04). */
    merchantScriptLanguage?: ScriptLanguage;
  }): Promise<BuiltTx & { escrow: EscrowParams; escrowAddress: PlutusAddress; escrowRef: OutRef; successor: InstrumentParams; feeSource: FeeSourceChoice; upper: bigint }> {
    const { params: p, link } = input;
    // A card (a protocol address) is this Plutus V3 validator itself.
    if (!isProtocolAddress(input.merchantAddr, this.scriptHash)) {
      assertNone(checkScriptPayee("merchant", input.merchantAddr, input.merchantScriptLanguage));
    }
    const utxos = await this.instrumentUtxos(p);
    this.requireUtxos(utxos, "instrument");
    if (!input.terminalPolicy && !input.skipTerminalPolicy) throw new ProtocolError("R-OFF-12", "a terminal policy is required (or skipTerminalPolicy for tooling)");
    if (input.terminalPolicy) {
      const holding = { utxos: utxos.map((u) => ({ value: fromAssets(u.assets) })), totalValueSize: valueSize(toAssets(sumUtxos(utxos))) };
      assertNone(checkTerminalInstrument(p, holding, input.terminalPolicy));
    }
    const balance = sumUtxos(utxos);
    const source = await this.feeSource(input.useSettings ?? true);
    const range = this.feeRange(source, input.ttlMs ?? DEFAULT_TTL_MS);
    const u = range.to;
    const escrow: EscrowParams = {
      merchantAddr: input.merchantAddr,
      amount: canonical(input.amount),
      treasuryAddr: source.fees.treasury,
      releaseFee: source.fees.releaseFee,
      sweepFee: source.fees.sweepFee,
      cancelUntil: u + p.cancelWindow,
      creditUntil: u + p.creditWindow,
      succParams: withLock(p, link),
    };
    assertNone(checkPay({ scriptHash: this.scriptHash, params: p, link, escrow, balance, feeSource: source.fees, upper: u }));
    const address = escrowAddress(this.scriptHash, escrow);
    let tx = (await this.spend(utxos, { type: "Pay", params: p, link, escrow }))
      .payToAddress({ address: toAddress(address, this.networkId), assets: toAssets(balance) })
      .setValidity(range);
    if (source.kind === "settings") tx = tx.readFrom({ referenceInputs: [source.utxo] });
    const built = await this.finish(tx);
    const outputIndex = Transaction.fromCBORHex(built.txCbor).body.outputs.findIndex((o) => sameAddress(fromAddress(o.address), address));
    return { ...built, escrow, escrowAddress: address, escrowRef: { txHash: built.txHash, outputIndex }, successor: escrow.succParams, feeSource: source, upper: u };
  }

  /** OP-REFUND-OWNER: the owner moves the balance to the successor locked with a depth-2 link. */
  async refundOwner(input: { params: InstrumentParams; link: Hex }): Promise<BuiltTx & { successor: InstrumentParams }> {
    const { params: p, link } = input;
    if (depthOf(link, p.lock) !== DEPTH.refundOwner) throw new ProtocolError("R-AUTH-03", "OP-REFUND-OWNER needs a link of depth 2");
    const utxos = await this.instrumentUtxos(p);
    this.requireUtxos(utxos, "instrument");
    const successor = withLock(p, link);
    const tx = (await this.spend(utxos, { type: "RefundOwner", params: p, link })).payToAddress({
      address: this.instrumentOut(successor),
      assets: toAssets(sumUtxos(utxos)),
    });
    return { ...(await this.finish(tx)), successor };
  }

  /**
   * OP-REFUND-RESCUE: a third party moves the balance to the successor locked
   * with a depth-1 link and pays the fee source's `sweepFee` to its treasury.
   */
  async refundRescue(input: { params: InstrumentParams; link: Hex; useSettings?: boolean; ttlMs?: bigint }): Promise<BuiltTx & { successor: InstrumentParams; feeSource: FeeSourceChoice }> {
    const { params: p, link } = input;
    if (depthOf(link, p.lock) !== DEPTH.refundRescue) throw new ProtocolError("R-AUTH-03", "OP-REFUND-RESCUE needs a link of depth 1");
    const utxos = await this.instrumentUtxos(p);
    this.requireUtxos(utxos, "instrument");
    const source = await this.feeSource(input.useSettings ?? true);
    const range = this.feeRange(source, input.ttlMs ?? DEFAULT_TTL_MS);
    const successor = withLock(p, link);
    let tx = (await this.spend(utxos, { type: "RefundRescue", params: p, link }))
      .payToAddress({ address: this.instrumentOut(successor), assets: toAssets(sumUtxos(utxos)) })
      .setValidity(range);
    tx = this.paySettlement(tx, source.fees.treasury, source.fees.sweepFee, markerOf(utxos.map(outRefOf)));
    if (source.kind === "settings") tx = tx.readFrom({ referenceInputs: [source.utxo] });
    return { ...(await this.finish(tx)), successor, feeSource: source };
  }

  // ── Escrows ────────────────────────────────────────────────────────────────

  /** An output settling a merchant's or treasury's debt, carrying the marker (R-OUT-04). Skipped for 0. */
  private paySettlement<T extends ReturnType<ContractClient["newTx"]>>(tx: T, to: PlutusAddress, owed: AssetList | bigint, marker: OutRef): T {
    const value = typeof owed === "bigint" ? lovelace(owed) : owed;
    if (isEmpty(value)) return tx;
    return tx.payToAddress({ address: toAddress(to, this.networkId), assets: toAssets(value), datum: inlineDatum(markerToData(marker)), autoMinUtxo: true }) as T;
  }

  /**
   * OP-REFUND-ESCROW-EARLY / -LATE by the owner: a depth-1 link relative to
   * `E.succParams.lock` (R-AUTH-02); the successor is locked with it. Before
   * `cancelUntil` it is free; afterwards, until `creditUntil`, `E.sweepFee` is
   * paid to `E.treasuryAddr`.
   *
   * R-OFF-01: the link is revealed only for the escrow output of a confirmed
   * OP-PAY (`pay`, read from the chain with `observePay`) that spent one of
   * the owner's addresses (`owned`); decoys are refused.
   */
  async escrowRefundOwner(input: { pay: ObservedPay; owned: readonly InstrumentParams[]; link: Hex; ttlMs?: bigint }): Promise<BuiltTx & { successor: InstrumentParams; late: boolean }> {
    const e = input.pay.escrow;
    if (!isOwnersEscrow(input.pay, input.owned, this.scriptHash)) throw new ProtocolError("R-OFF-01", "the escrow was not created by a Pay from one of the owner's addresses");
    if (depthOf(input.link, e.succParams.lock) !== DEPTH.escrowRefundOwner) throw new ProtocolError("R-AUTH-02", "the owner's escrow refund needs a link of depth 1 relative to E.succParams.lock");
    const escrowUtxo = await this.escrowInput(e, input.pay.escrowRef);
    const range = this.partyRefundRange(e, input.ttlMs ?? DEFAULT_TTL_MS);
    const successor = escrowSuccessorParams(e, input.link);
    let tx = (await this.spend([escrowUtxo], { type: "EscrowRefundOwner", escrow: e, link: input.link }))
      .payToAddress({ address: this.instrumentOut(successor), assets: escrowUtxo.assets })
      .setValidity({ from: range.from, to: range.to });
    if (range.late) tx = this.paySettlement(tx, e.treasuryAddr, e.sweepFee, outRefOf(escrowUtxo));
    return { ...(await this.finish(tx)), successor, late: range.late };
  }

  /**
   * OP-REFUND-ESCROW-EARLY / -LATE by the merchant (R-AUTH-01): its key hash
   * signs, or for a script merchant, a withdrawal from its stake script
   * (withdraw-zero). The successor is `E.succParams`.
   */
  async escrowRefundMerchant(input: {
    escrow: EscrowParams;
    utxo?: OutRef;
    ttlMs?: bigint;
    /** For a script merchant: the withdrawal that authorizes it. */
    withdraw?: { amount?: bigint; redeemer?: Data.Data; script?: Script.Script };
  }): Promise<BuiltTx & { successor: InstrumentParams; late: boolean }> {
    const e = input.escrow;
    const escrowUtxo = await this.escrowInput(e, input.utxo);
    const range = this.partyRefundRange(e, input.ttlMs ?? DEFAULT_TTL_MS);
    const merchant = e.merchantAddr.payment;
    let tx = (await this.spend([escrowUtxo], { type: "EscrowRefundMerchant", escrow: e }))
      .payToAddress({ address: this.instrumentOut(e.succParams), assets: escrowUtxo.assets })
      .setValidity({ from: range.from, to: range.to });
    if (merchant.type === "key") {
      tx = tx.addSigner({ keyHash: KeyHash.fromHex(merchant.hash) });
    } else {
      if (!input.withdraw) throw new ProtocolError("R-AUTH-01", "a script merchant authorizes with a withdrawal from its stake script");
      tx = tx.withdraw({ stakeCredential: EvoCredential.makeScriptHash(Bytes.fromHex(merchant.hash)), amount: input.withdraw.amount ?? 0n, redeemer: input.withdraw.redeemer });
      if (input.withdraw.script) tx = tx.attachScript({ script: input.withdraw.script });
    }
    if (range.late) tx = this.paySettlement(tx, e.treasuryAddr, e.sweepFee, outRefOf(escrowUtxo));
    return { ...(await this.finish(tx)), successor: e.succParams, late: range.late };
  }

  /** OP-REFUND-ESCROW-THIRD: any party, before `cancelUntil`, refunds to `E.succParams` and pays `E.sweepFee`. */
  async escrowRefundThird(input: { escrow: EscrowParams; utxo?: OutRef; ttlMs?: bigint }): Promise<BuiltTx & { successor: InstrumentParams }> {
    const e = input.escrow;
    const escrowUtxo = await this.escrowInput(e, input.utxo);
    const to = this.earlyEnd(e, input.ttlMs ?? DEFAULT_TTL_MS);
    if (to <= this.now()) throw new ProtocolError("OP-REFUND-ESCROW-THIRD", "third parties refund only before cancelUntil");
    let tx = (await this.spend([escrowUtxo], { type: "EscrowRefundThird", escrow: e }))
      .payToAddress({ address: this.instrumentOut(e.succParams), assets: escrowUtxo.assets })
      .setValidity({ to });
    tx = this.paySettlement(tx, e.treasuryAddr, e.sweepFee, outRefOf(escrowUtxo));
    return { ...(await this.finish(tx)), successor: e.succParams };
  }

  /**
   * OP-RELEASE: any party, after `creditUntil`, pays `amount − releaseFee` to
   * the merchant and `releaseFee` to the treasury (both carrying the marker),
   * and the remainder, if not empty, to `E.succParams` (INV-06). A merchant
   * at a protocol address (a card) is paid the same way: the marker is the
   * only datum R-OUT-02 allows there.
   */
  async release(input: { escrow: EscrowParams; utxo?: OutRef; ttlMs?: bigint }): Promise<BuiltTx & { remainder: AssetList; successor: InstrumentParams }> {
    const e = input.escrow;
    const escrowUtxo = await this.escrowInput(e, input.utxo);
    const t = this.slotTiming;
    const now = this.now();
    const from = lowerBoundAfter(e.creditUntil, t);
    if (from > now) throw new ProtocolError("OP-RELEASE", `the escrow is releasable from ${from} (now ${now})`);
    const balance = fromAssets(escrowUtxo.assets);
    const remainder = subtract(balance, e.amount);
    const marker = outRefOf(escrowUtxo);
    let tx = (await this.spend([escrowUtxo], { type: "Release", escrow: e })).setValidity({ from, to: floorToSlot(now + (input.ttlMs ?? DEFAULT_TTL_MS), t) });
    tx = this.paySettlement(tx, e.merchantAddr, subtract(e.amount, lovelace(e.releaseFee)), marker);
    tx = this.paySettlement(tx, e.treasuryAddr, e.releaseFee, marker);
    if (!isEmpty(remainder)) {
      tx = tx.payToAddress({ address: this.instrumentOut(e.succParams), assets: toAssets(remainder), autoMinUtxo: true });
    }
    return { ...(await this.finish(tx)), remainder, successor: e.succParams };
  }

  // ── Settings (operator) ────────────────────────────────────────────────────

  private async settingsSpend(state: { utxo: UTxO.UTxO }, redeemer: Data.Data, datum: SettingsDatum, validity: { from?: bigint; to?: bigint }, authKey: Hex) {
    const address = scriptAddress(this.deployment.settings.policyId, this.networkId);
    return this.client
      .newTx()
      .readFrom({ referenceInputs: [await this.settingsReference()] })
      .collectFrom({ inputs: [state.utxo], redeemer })
      .payToAddress({ address, assets: state.utxo.assets, datum: inlineDatum(settingsDatumToData(datum)) })
      .addSigner({ keyHash: KeyHash.fromHex(authKey) })
      .setValidity(validity);
  }

  private authKey(credential: Credential): Hex {
    if (credential.type !== "key") throw new Error("This library signs settings changes with a key credential");
    return credential.hash;
  }

  /**
   * Propose new fee values. The operator never configures fees above the
   * fallback values (R-OFF-14): the proposal is refused here. `next_apply` is
   * the proposal's upper bound plus `apply_delay`.
   */
  async settingsPropose(input: {
    next: FeeSettings;
    ttlMs?: bigint;
    /** For a script treasury: its language, which must be Plutus V2 or V3 (R-OFF-04). */
    treasuryScriptLanguage?: ScriptLanguage;
  }): Promise<BuiltTx & { nextApply: bigint }> {
    const state = await this.requireSettingsState();
    assertNone(checkScriptPayee("treasury", input.next.treasury, input.treasuryScriptLanguage));
    assertNone(checkOperatorFees(input.next, this.scriptHash, this.config.fallback));
    const to = floorToSlot(this.now() + (input.ttlMs ?? DEFAULT_TTL_MS), this.slotTiming);
    const nextApply = to + this.deployment.settings.config.applyDelay;
    const datum: SettingsDatum = { current: state.datum.current, next: input.next, nextApply };
    const tx = await this.settingsSpend(state, settingsSpendToData({ type: "Propose", outIx: 0 }), datum, { to }, this.authKey(this.deployment.settings.config.proposeAuth));
    return { ...(await this.finish(tx)), nextApply };
  }

  /** Apply the pending change once `next_apply` has passed (R-OFF-17). */
  async settingsApply(input: { ttlMs?: bigint } = {}): Promise<BuiltTx & { applied: FeeSettings }> {
    const state = await this.requireSettingsState();
    const { next, nextApply } = state.datum;
    if (!next || nextApply === undefined) throw new Error("No settings change is pending");
    const t = this.slotTiming;
    const now = this.now();
    const from = lowerBoundAfter(nextApply - 1n, t);
    if (from > now) throw new ProtocolError("R-OFF-17", `the change applies from ${nextApply} (now ${now})`);
    const tx = await this.settingsSpend(state, settingsSpendToData({ type: "Apply", outIx: 0 }), { current: next }, { from, to: floorToSlot(now + (input.ttlMs ?? DEFAULT_TTL_MS), t) }, this.authKey(this.deployment.settings.config.applyAuth));
    return { ...(await this.finish(tx)), applied: next };
  }

  // ── Unchecked ──────────────────────────────────────────────────────────────

  /**
   * Spend `inputs` with `action` and pay arbitrary `outputs`, with no
   * pre-check: only the validator decides. For tests and tooling that show
   * the validator rejecting a transaction the builders above refuse to build.
   */
  async buildUnchecked(input: {
    inputs: readonly UTxO.UTxO[];
    action: Action;
    outputs: readonly { address: PlutusAddress; value: AssetList; datum?: Data.Data }[];
    validity?: { from?: bigint; to?: bigint };
    signers?: readonly Hex[];
    referenceInputs?: readonly UTxO.UTxO[];
  }): Promise<BuiltTx> {
    let tx = await this.spend(input.inputs, input.action);
    for (const o of input.outputs) {
      tx = tx.payToAddress({ address: toAddress(o.address, this.networkId), assets: toAssets(o.value), datum: o.datum ? inlineDatum(o.datum) : undefined, autoMinUtxo: true });
    }
    if (input.validity) tx = tx.setValidity(input.validity);
    for (const keyHash of input.signers ?? []) tx = tx.addSigner({ keyHash: KeyHash.fromHex(keyHash) });
    if (input.referenceInputs?.length) tx = tx.readFrom({ referenceInputs: input.referenceInputs });
    return this.finish(tx);
  }

}

/** Sign `unsignedTx` with a signing client's wallet and submit it. */
export async function signAndSubmit(client: ContractClient, unsignedTx: Hex): Promise<Hex> {
  if (!("signTx" in client)) throw new Error("signAndSubmit needs a signing client (provider + wallet)");
  // A seed wallet signs only for inputs it finds in `utxos`; CIP-30 ignores them.
  const witnesses = await client.signTx(unsignedTx, { utxos: await client.getWalletUtxos() });
  const signed = Transaction.addVKeyWitnessesHex(unsignedTx, TransactionWitnessSet.toCBORHex(witnesses));
  return TransactionHash.toHex(await client.submitTx(Transaction.fromCBORHex(signed)));
}

// ── Deployment ───────────────────────────────────────────────────────────────

export type DeployInput = {
  client: ContractClient;
  /** Network name recorded in the deployment. */
  network: string;
  /** Initial fee values of the settings UTxO (R-OFF-14: not above the fallback). */
  initial: { releaseFee: bigint; sweepFee: bigint };
  /** Treasury of the fallback and initial settings values. Defaults to the wallet address. */
  treasury?: PlutusAddress;
  /** For a script treasury: its language, which must be Plutus V2 or V3 (R-OFF-04). */
  treasuryScriptLanguage?: ScriptLanguage;
  /** Minimum delay (ms) between a settings proposal and its application. */
  applyDelay: bigint;
  /** Hex name of the settings asset (PARAM-SETTINGS-ASSET). */
  tokenName: Hex;
  /**
   * Where the reference scripts are kept. Defaults to the wallet address,
   * which suits demos and early testing only (the wallet can spend them); a
   * mainnet release uses an address nobody can spend from (always-fail script).
   */
  referenceHolder?: PlutusAddress;
  evaluator?: Evaluator;
  blueprint?: Blueprint;
};

/**
 * Deploy, in two chained transactions (one would exceed the maximum
 * transaction size):
 * 1. mint the settings asset to the settings address with the initial values,
 *    and publish the `settings` reference script. The settings validator is
 *    parameterized by a wallet UTxO this transaction spends (one-shot), and
 *    the wallet's key both proposes and applies settings changes;
 * 2. publish the `gcql` reference script, spending the change of the first.
 * The fallback values are the PARAM-FALLBACK constants, checked with R-OFF-03
 * before anything is built; the initial values are checked with R-OFF-14.
 * Submit the transactions in order.
 */
export async function buildDeployment(input: DeployInput): Promise<{ txs: [BuiltTx, BuiltTx]; deployment: Deployment }> {
  const { client } = input;
  const networkId = client.chain.id === 1 ? 1 : 0;
  const wallet = fromAddress(await client.address());
  if (wallet.payment.type !== "key") throw new Error("The deploying wallet's payment credential must be a key hash");
  const treasury = input.treasury ?? wallet;
  assertNone(checkScriptPayee("treasury", treasury, input.treasuryScriptLanguage));
  const holder = toAddress(input.referenceHolder ?? wallet, networkId);
  const evaluator = input.evaluator ?? localEvaluator;

  const utxos = (await client.getWalletUtxos()).filter((u) => u.scriptRef === undefined);
  const seedUtxo = utxos[0];
  if (!seedUtxo) throw new Error("The deploying wallet has no UTxO");
  const seed = outRefOf(seedUtxo);

  const settingsConfig: SettingsConfig = { seed, proposeAuth: wallet.payment, applyAuth: wallet.payment, applyDelay: input.applyDelay, tokenName: input.tokenName };
  const settings = settingsScript(settingsConfig, input.blueprint);
  const policyId = scriptHashOf(settings);
  const fallback: FeeSettings = { treasury, releaseFee: FALLBACK_RELEASE_FEE, sweepFee: FALLBACK_SWEEP_FEE };
  const config: GcqlConfig = { settingsPolicy: policyId, settingsAsset: input.tokenName, fallback };
  const gcql = gcqlScript(config, input.blueprint);
  const scriptHash = scriptHashOf(gcql);

  const current: FeeSettings = { treasury, ...input.initial };
  assertNone(checkFallback(fallback, scriptHash));
  assertNone(checkOperatorFees(current, scriptHash, fallback));

  // 1. Settings asset and settings reference script.
  const token = Assets.addByHex(Assets.fromLovelace(0n), policyId, input.tokenName, 1n);
  const settingsValue = Assets.addByHex(Assets.fromLovelace(SETTINGS_UTXO_LOVELACE), policyId, input.tokenName, 1n);
  const first = await client
    .newTx()
    .collectFrom({ inputs: [seedUtxo] })
    .mintAssets({ assets: token, redeemer: settingsMintToData({ type: "Mint", outIx: 0 }) })
    .attachScript({ script: settings })
    .payToAddress({ address: scriptAddress(policyId, networkId), assets: settingsValue, datum: inlineDatum(settingsDatumToData({ current })), autoMinUtxo: true })
    .payToAddress({ address: holder, assets: Assets.fromLovelace(0n), script: settings, autoMinUtxo: true })
    .addSigner({ keyHash: KeyHash.fromHex(wallet.payment.hash) })
    .build({ evaluator, availableUtxos: utxos });
  const tx1 = await first.toTransaction();
  const built1 = builtOf(tx1);

  // 2. gcql reference script, funded by the first transaction's change.
  const change = tx1.body.outputs
    .map((o, index) => ({ o, index }))
    .filter(({ o }) => o.scriptRef === undefined && o.datumOption === undefined && sameAddress(fromAddress(o.address), wallet))
    .map(({ o, index }) => new UTxO.UTxO({ transactionId: TransactionHash.fromHex(built1.txHash), index: BigInt(index), address: o.address, assets: o.assets }));
  const second = await client
    .newTx()
    .payToAddress({ address: holder, assets: Assets.fromLovelace(0n), script: gcql, autoMinUtxo: true })
    .build({ evaluator, availableUtxos: change, changeAddress: toAddress(wallet, networkId) });
  const tx2 = await second.toTransaction();
  const built2 = builtOf(tx2);

  const deployment: Deployment = {
    network: input.network,
    networkId,
    gcql: { scriptHash, config, referenceScript: { txHash: built2.txHash, outputIndex: publishedAt(tx2, scriptHash) } },
    settings: { policyId, config: settingsConfig, referenceScript: { txHash: built1.txHash, outputIndex: publishedAt(tx1, policyId) } },
    deployTx: built1.txHash,
  };
  return { txs: [built1, built2], deployment };
}

/** The output of `tx` that publishes the script `hash` (located by hash, not by assumed position). */
function publishedAt(tx: Transaction.Transaction, hash: Hex): number {
  const i = tx.body.outputs.findIndex((o) => o.scriptRef !== undefined && scriptHashOf(Script.fromCBOR(o.scriptRef.bytes)) === hash);
  if (i < 0) throw new Error(`The deploy transaction does not publish script ${hash}`);
  return i;
}
