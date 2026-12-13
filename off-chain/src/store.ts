// Local state of the CLI, per network:
//   .data/<network>/secret.json   the owner's master secret (R-OFF-10), mode 600
//   .data/<network>/state.json    instruments (id, nonce, windows), the owner's
//                                 approvals and Pays; written under state.lock
//                                 so a following monitor and other CLI runs
//                                 never overwrite each other
//   deployments/<network>.json    the public deployment record (tracked), except
//                                 on the devnet, which restarts empty: there
//                                 it is .data/devnet/deployment.json
// `.data/` is gitignored. Escrow parameters are stored as the CBOR of their
// Plutus Data, the exact bytes the validator hashes.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { HashChain, newMasterSecret, newNonce } from "./core/chain.js";
import { dataFromCbor, escrowFromData, escrowToData, serialiseDataHex } from "./core/codec.js";
import { DEFAULT_CHAIN_LENGTH, PARAMS_VERSION } from "./core/protocol.js";
import type { Approval } from "./core/monitor.js";
import type { EscrowParams, Hex, InstrumentParams, OutRef, PlutusAddress } from "./core/types.js";
import { lovelace } from "./core/value.js";
import { type Deployment, deploymentFromJson, deploymentToJson } from "./deployment.js";
import type { Network, Role } from "./node.js";

export type InstrumentRecord = {
  /** Instrument identifier, part of the seed derivation (R-OFF-10). */
  readonly id: string;
  /** The gcql script hash the instrument's addresses derive from (R-OFF-06). */
  readonly scriptHash: Hex;
  readonly nonce: Hex;
  readonly length: number;
  readonly netId: number;
  readonly cancelWindow: bigint;
  readonly creditWindow: bigint;
  readonly devWindows: boolean;
  readonly createdAt: string;
  /** Chain position `i` whose address (`lock = x_i`) holds, or will receive, the balance. */
  position: number;
};

export type PayStatus = "open" | "refunded" | "released";

export type PayRecord = {
  readonly txHash: Hex;
  readonly instrumentId?: string;
  readonly escrow: EscrowParams;
  readonly escrowRef: OutRef;
  /** Who submitted it. */
  readonly by: Role | "unknown";
  /** The owner approved it (its own terminal reported it); others are refunded (R-OFF-16). */
  readonly recognized: boolean;
  readonly createdAt: string;
  status: PayStatus;
  closedBy?: Hex;
};

/**
 * The owner's approval of one charge: at chain position `position`, the
 * terminal may charge `merchant` up to `maxLovelace`. Revealing the depth-1
 * link to that terminal is the act this records (R-OFF-16 recognition).
 */
export type ApprovalRecord = {
  readonly instrumentId: string;
  readonly position: number;
  readonly merchant: PlutusAddress;
  readonly maxLovelace: bigint;
  readonly createdAt: string;
};

type StateFile = {
  approvals?: Array<Omit<ApprovalRecord, "maxLovelace"> & { maxLovelace: string }>;
  instruments: Array<Omit<InstrumentRecord, "cancelWindow" | "creditWindow"> & { cancelWindow: string; creditWindow: string }>;
  pays: Array<Omit<PayRecord, "escrow"> & { escrow: Hex }>;
};

/** The default data directory: off-chain/.data (relative to the package). */
export const DEFAULT_DATA_DIR = new URL("../.data/", import.meta.url).pathname;
export const DEFAULT_DEPLOYMENTS_DIR = new URL("../deployments/", import.meta.url).pathname;

/** How long a CLI run waits for the state lock, and the age after which a lock is stale. */
const LOCK_WAIT_MS = 10_000;
const STALE_LOCK_MS = 30_000;

export class Store {
  readonly dir: string;
  // One CLI run is the only writer, so state is read once and written through.
  private cache?: StateFile;
  private secret?: Hex;
  private readonly chains = new Map<string, HashChain>();

  constructor(
    readonly network: Network,
    readonly dataDir = DEFAULT_DATA_DIR,
    readonly deploymentsDir = DEFAULT_DEPLOYMENTS_DIR,
  ) {
    this.dir = join(dataDir, network);
  }

  private path = (name: string) => join(this.dir, name);

  private read<T>(path: string): T | undefined {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
  }

  private write(path: string, value: unknown, mode?: number): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value, null, 2) + "\n", mode ? { mode } : undefined);
    if (mode) chmodSync(path, mode);
  }

  // ── Deployment ─────────────────────────────────────────────────────────────

  get deploymentPath(): string {
    return this.network === "devnet" ? this.path("deployment.json") : join(this.deploymentsDir, `${this.network}.json`);
  }

  deployment(): Deployment | undefined {
    const json = this.read<unknown>(this.deploymentPath);
    return json ? deploymentFromJson(json) : undefined;
  }

  saveDeployment(d: Deployment): void {
    this.write(this.deploymentPath, deploymentToJson(d));
  }

  // ── Owner secret ───────────────────────────────────────────────────────────

  /** The owner's master secret, created on first use (256 bits). */
  masterSecret(): Hex {
    if (this.secret) return this.secret;
    const path = this.path("secret.json");
    const existing = this.read<{ masterSecret: Hex }>(path);
    this.secret = existing?.masterSecret ?? newMasterSecret();
    if (!existing) this.write(path, { masterSecret: this.secret }, 0o600);
    return this.secret;
  }

  // ── State ──────────────────────────────────────────────────────────────────

  private state(): StateFile {
    return (this.cache ??= this.readState());
  }

  private readState(): StateFile {
    return this.read<StateFile>(this.path("state.json")) ?? { instruments: [], pays: [] };
  }

  /** Forget the cached state, so the next read sees other runs' writes (a following monitor calls this each pass). */
  refresh(): void {
    this.cache = undefined;
  }

  /** Apply `change` to the state as it is on disk now, under the state lock. */
  private mutate<T>(change: (s: StateFile) => T): T {
    const release = this.lock();
    try {
      const s = this.readState();
      const result = change(s);
      this.cache = s;
      this.write(this.path("state.json"), s);
      return result;
    } finally {
      release();
    }
  }

  /** An exclusive lock file; a lock older than STALE_LOCK_MS is left by a crashed run and taken over. */
  private lock(): () => void {
    const path = this.path("state.lock");
    mkdirSync(this.dir, { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(path, "wx"));
        return () => rmSync(path, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const age = existsSync(path) ? Date.now() - statSync(path).mtimeMs : 0;
      if (age > STALE_LOCK_MS) rmSync(path, { force: true });
      else if (Date.now() > deadline) throw new Error(`The local state is locked by another CLI run (${path})`);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }

  instruments(): InstrumentRecord[] {
    return this.state().instruments.map((i) => ({ ...i, position: i.position ?? 0, cancelWindow: BigInt(i.cancelWindow), creditWindow: BigInt(i.creditWindow) }));
  }

  /** Instruments whose addresses derive from the gcql script `scriptHash` (R-OFF-06). */
  instrumentsOf(scriptHash: Hex): InstrumentRecord[] {
    return this.instruments().filter((i) => i.scriptHash === scriptHash);
  }

  instrument(id: string): InstrumentRecord | undefined {
    return this.instruments().find((i) => i.id === id);
  }

  /** Register a new instrument with a fresh nonce (R-OFF-10). */
  newInstrument(input: { id?: string; scriptHash: Hex; cancelWindow: bigint; creditWindow: bigint; devWindows: boolean; netId: number; length?: number }): InstrumentRecord {
    return this.mutate((s) => {
      const id = input.id ?? `i${s.instruments.length + 1}`;
      if (s.instruments.some((i) => i.id === id)) throw new Error(`Instrument "${id}" already exists`);
      const record: InstrumentRecord = {
        id,
        scriptHash: input.scriptHash,
        nonce: newNonce(),
        length: input.length ?? DEFAULT_CHAIN_LENGTH,
        netId: input.netId,
        cancelWindow: input.cancelWindow,
        creditWindow: input.creditWindow,
        devWindows: input.devWindows,
        createdAt: new Date().toISOString(),
        position: 0,
      };
      s.instruments.push({ ...record, cancelWindow: record.cancelWindow.toString(), creditWindow: record.creditWindow.toString() });
      return record;
    });
  }

  /** Forget an instrument whose funding transaction failed. */
  dropInstrument(id: string): void {
    this.mutate((s) => {
      s.instruments = s.instruments.filter((i) => i.id !== id);
    });
  }

  /**
   * Record that an operation moved the instrument's balance behind
   * `successor.lock` (the successor every builder returns).
   */
  advance(record: InstrumentRecord, successor: InstrumentParams): void {
    const position = this.chain(record).indexOf(successor.lock);
    if (position === undefined) throw new Error(`The successor of ${record.id} is not in its chain`);
    this.moveInstrument(record.id, position);
  }

  /** Record that the instrument's balance moved to chain position `position`. */
  moveInstrument(id: string, position: number): void {
    this.mutate((s) => {
      const record = s.instruments.find((i) => i.id === id);
      if (!record) throw new Error(`Unknown instrument "${id}"`);
      record.position = position;
    });
  }

  // ── Approvals ──────────────────────────────────────────────────────────────

  approvals(): ApprovalRecord[] {
    return (this.state().approvals ?? []).map((a) => ({ ...a, maxLovelace: BigInt(a.maxLovelace) }));
  }

  addApproval(approval: ApprovalRecord): void {
    this.mutate((s) => {
      (s.approvals ??= []).push({ ...approval, maxLovelace: approval.maxLovelace.toString() });
    });
  }

  /** The approvals of an instrument as the monitor matches them (`recognizedPays`). */
  approvalsOf(record: InstrumentRecord): Approval[] {
    const chain = this.chain(record);
    return this.approvals()
      .filter((a) => a.instrumentId === record.id && chain.links[a.position] !== undefined)
      .map((a) => ({ lock: chain.links[a.position]!, merchant: a.merchant, maxAmount: lovelace(a.maxLovelace) }));
  }

  /** The hash chain of an instrument, rebuilt from the master secret. */
  chain(record: InstrumentRecord): HashChain {
    const key = `${record.id}#${record.nonce}`;
    let chain = this.chains.get(key);
    if (!chain) {
      chain = HashChain.fromInput({ masterSecret: this.masterSecret(), instrumentId: record.id, nonce: record.nonce, netId: record.netId }, record.length);
      this.chains.set(key, chain);
    }
    return chain;
  }

  /** Parameters of the instrument (i = 0) or of its successor locked with `x_i`. */
  params(record: InstrumentRecord, i = 0): InstrumentParams {
    const lock = this.chain(record).links[i];
    if (lock === undefined) throw new Error(`Position ${i} is past the end of ${record.id}'s chain`);
    return { ver: PARAMS_VERSION, netId: BigInt(record.netId), lock, cancelWindow: record.cancelWindow, creditWindow: record.creditWindow };
  }

  pays(): PayRecord[] {
    return this.state().pays.map((p) => ({ ...p, escrow: escrowFromData(dataFromCbor(p.escrow)) }));
  }

  addPay(pay: PayRecord): void {
    this.mutate((s) => {
      if (s.pays.some((p) => p.txHash === pay.txHash)) return;
      s.pays.push({ ...pay, escrow: serialiseDataHex(escrowToData(pay.escrow)) });
    });
  }

  closePay(txHash: Hex, status: Exclude<PayStatus, "open">, closedBy: Hex): void {
    this.mutate((s) => {
      const pay = s.pays.find((p) => p.txHash === txHash);
      if (!pay) return;
      pay.status = status;
      pay.closedBy = closedBy;
    });
  }
}
