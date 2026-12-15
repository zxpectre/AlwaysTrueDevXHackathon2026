// One CLI run: the resolved environment, the role wallets, the local store,
// and the contract seen by each role. The deployment is verified (R-OFF-03,
// R-OFF-06) once, before the first address is shown or any transaction built.
import { type Client, Transaction } from "@evolution-sdk/evolution";

import { type BuiltTx, GcqlContract, signAndSubmit, sumUtxos } from "../contract.js";
import { lovelaceOf, nonAdaAssetCount } from "../core/value.js";
import type { Hex } from "../core/types.js";
import { checkDeployment, type Deployment } from "../deployment.js";
import {
  addressTransactions,
  awaitSlot,
  awaitTx,
  createProviderClient,
  createRoleWallets,
  fetchObservedTx,
  type GcqlEnv,
  loadEnv,
  type Network,
  type Role,
  type RoleWallet,
} from "../node.js";
import { Store } from "../store.js";
import { redeemerCosts } from "../txview.js";
import type { ChainIndex } from "../watch.js";
import { ada, box, cli, link, note, paint, short, show, spin, titled, type Row } from "./console.js";

/** Per-transaction limits of the current protocol parameters (preview, preprod and mainnet). */
export const MAX_TX_MEM = 14_000_000n;
export const MAX_TX_STEPS = 10_000_000_000n;

const EXPLORERS: Partial<Record<Network, string>> = {
  preview: "https://preview.cardanoscan.io/transaction/",
  preprod: "https://preprod.cardanoscan.io/transaction/",
  mainnet: "https://cardanoscan.io/transaction/",
};

export class UsageError extends Error {}

export class Session {
  private verified = false;
  private readonly contracts = new Map<Role, GcqlContract>();

  private constructor(
    readonly env: GcqlEnv,
    readonly store: Store,
    readonly read: Client.ReadClient,
    readonly wallets: Record<Role, RoleWallet>,
  ) {}

  /** Resolve the environment; on missing settings print what to set and exit. */
  static async open(network?: string, options: { dataDir?: string; deploymentsDir?: string } = {}): Promise<Session> {
    const result = loadEnv({ network });
    if (!result.ok) {
      show(
        box(
          titled("🔧", "Setup needed"),
          [
            `Network: ${result.network}`,
            null,
            "Missing:",
            ...result.missing.map((m) => `  • ${m}`),
            null,
            [["Set them in the root .env (see off-chain/.env.example).", "dim"]],
            ...(result.network === "devnet" ? [[["Start the devnet first: just up", "dim"]] as Row] : []),
          ],
          { tone: "yellow" },
        ),
      );
      process.exit(2);
    }
    const env = result.env;
    if (env.network === "mainnet") {
      // The CLI is a development tool: one mnemonic for every role and a plaintext owner secret.
      show(
        box(
          titled("✗", "Not on mainnet"),
          [
            "The dev CLI does not run on mainnet: its roles share one MNEMONIC and",
            "the owner's master secret is a plaintext file.",
            null,
            [["Use the library with separate keys and a protected secret instead.", "dim"]],
          ],
          { tone: "red" },
        ),
      );
      process.exit(2);
    }
    const read = await createProviderClient(env);
    const wallets = await createRoleWallets(env, read);
    return new Session(env, new Store(env.network, options.dataDir, options.deploymentsDir), read, wallets);
  }

  get network(): Network {
    return this.env.network;
  }

  get mainnet(): boolean {
    return this.env.network === "mainnet";
  }

  /** The tone of every panel: red where funds are real. */
  get tone(): "red" | "cyan" {
    return this.mainnet ? "red" : "cyan";
  }

  formatAda = (lovelace: bigint): string => ada(lovelace, this.mainnet);

  private cachedDeployment?: Deployment | null;
  private reader?: GcqlContract;

  deployment(): Deployment | undefined {
    if (this.cachedDeployment === undefined) this.cachedDeployment = this.store.deployment() ?? null;
    return this.cachedDeployment ?? undefined;
  }

  /** Record a new deployment (and forget what was derived from the old one). */
  saveDeployment(d: Deployment): void {
    this.store.saveDeployment(d);
    this.cachedDeployment = d;
    this.reader = undefined;
    this.verified = false;
    this.contracts.clear();
  }

  requireDeployment(): Deployment {
    const d = this.deployment();
    if (!d) throw new UsageError(`No deployment on ${this.network} yet. Run: ${cli("deploy")}`);
    return d;
  }

  /** R-OFF-03 and R-OFF-06 against the chain; throws on any violation. */
  async verify(): Promise<void> {
    if (this.verified) return;
    const d = this.requireDeployment();
    const onChain = await this.readContract()!.onChainScriptHashes();
    const violations = checkDeployment(d, onChain);
    if (violations.length > 0) throw new Error(`The deployment in ${this.store.deploymentPath} fails its checks:\n${violations.map((v) => `  ${v.anchor}: ${v.message}`).join("\n")}`);
    this.verified = true;
  }

  /** The contract as seen by `role` (verified first). */
  async contract(role: Role): Promise<GcqlContract> {
    await this.verify();
    let c = this.contracts.get(role);
    if (!c) {
      c = new GcqlContract({ client: this.wallets[role].client, deployment: this.requireDeployment() });
      this.contracts.set(role, c);
    }
    return c;
  }

  /** A contract for queries (no verification: status shows the check itself). */
  readContract(): GcqlContract | undefined {
    const d = this.deployment();
    if (d && !this.reader) this.reader = new GcqlContract({ client: this.wallets.operator.client, deployment: d });
    return this.reader;
  }

  /** The chain index for the owner's monitor. */
  get index(): ChainIndex {
    return {
      observedTx: (txHash) => fetchObservedTx(this.env.provider, txHash),
      addressTxs: (bech32) => addressTransactions(this.env.provider, bech32),
    };
  }

  /** Lovelace (and token count) held by a role's wallet. */
  async balance(role: Role): Promise<{ lovelace: bigint; tokens: number; utxos: number }> {
    const utxos = await this.wallets[role].client.getWalletUtxos();
    const total = sumUtxos(utxos);
    return { lovelace: lovelaceOf(total), tokens: nonAdaAssetCount(total), utxos: utxos.length };
  }

  explorer(txHash: Hex): string | undefined {
    const base = EXPLORERS[this.network];
    return base ? base + txHash : undefined;
  }

  /** Sign as `role`, submit, wait for confirmation, and print the transaction's footprint. */
  async submit(role: Role, built: BuiltTx, what: string): Promise<Hex> {
    const tx = Transaction.fromCBORHex(built.txCbor);
    const costs = redeemerCosts(tx);
    const mem = costs.reduce((a, c) => a + c.mem, 0n);
    const steps = costs.reduce((a, c) => a + c.steps, 0n);
    const pct = (a: bigint, b: bigint) => `${((Number(a) / Number(b)) * 100).toFixed(1)}%`;
    const footprint = [`${built.txCbor.length / 2} bytes`, `fee ${this.formatAda(tx.body.fee)}`];
    if (costs.length > 0) footprint.push(`${costs.length} script${costs.length > 1 ? "s" : ""}: mem ${pct(mem, MAX_TX_MEM)} · cpu ${pct(steps, MAX_TX_STEPS)}`);
    note("info", `${what}  ${paint("dim", footprint.join(" · "))}`);
    const start = tx.body.validityIntervalStart;
    if (start !== undefined) await spin(`The chain reached the validity start (slot ${start})`, () => awaitSlot(this.env.provider, start));
    const txHash = await spin(`Signed by the ${role} and submitted ${paint("dim", short(built.txHash))}`, () => signAndSubmit(this.wallets[role].client, built.txCbor));
    const k = this.env.confirmations;
    await spin(k > 1 ? `Confirmed under ${k} blocks (§8.4)` : "Confirmed on chain", () => awaitTx(this.read, txHash, 180_000 + k * 60_000, { provider: this.env.provider, k }));
    const url = this.explorer(txHash);
    if (url) console.info("    " + link("View transaction", url));
    return txHash;
  }
}

/** Print an error as a red box (usage errors also show the help hint). */
export function reportError(e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  const rows: Row[] = message.split("\n");
  if (e instanceof UsageError) rows.push(null, [[`Help: ${cli("help")}`, "dim"]]);
  console.error("\n" + box(titled("✗", e instanceof UsageError ? "Cannot do that" : "Failed"), rows, { tone: "red" }));
}
