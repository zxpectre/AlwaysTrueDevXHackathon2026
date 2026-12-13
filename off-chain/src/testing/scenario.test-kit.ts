// A deployed protocol on the emulator, with named parties, a controllable
// clock and an owner's hash chain. Shared by the offline contract tests.
import { Assets, DatumHash } from "@evolution-sdk/evolution";

import { buildDeployment, GcqlContract, type BuiltTx } from "../contract.js";
import { HashChain } from "../core/chain.js";
import { DEV_WINDOWS, LOVELACE_PER_ADA, PARAMS_VERSION, SETTINGS_TOKEN_NAME } from "../core/protocol.js";
import { readPay, type ObservedPay } from "../core/monitor.js";
import type { TerminalPolicy } from "../core/rules.js";
import type { AssetList, InstrumentParams } from "../core/types.js";
import { lovelace } from "../core/value.js";
import type { Deployment } from "../deployment.js";
import { type Emulator, newEmulator, party, type Party } from "./emulator.test-kit.js";

export const ADA = LOVELACE_PER_ADA;

/** Initial settings values: below the fallback values (R-OFF-14). */
export const INITIAL = { releaseFee: 1n * ADA, sweepFee: 1n * ADA } as const;

/** A terminal policy that accepts every single-UTxO instrument of the scenarios (R-OFF-12). */
export const TEST_POLICY: TerminalPolicy = { maxCreditWindow: 10n ** 12n, minLovelace: 0n };

/** Settings apply delay used by the scenarios (ms). */
export const APPLY_DELAY = 60_000n;


export type Scenario = {
  em: Emulator;
  deployment: Deployment;
  operator: Party;
  owner: Party;
  merchant: Party;
  third: Party;
  chain: HashChain;
  /** The scenario clock (POSIX ms); move it with `advance`. */
  now: () => bigint;
  advance: (ms: bigint) => void;
  as: (who: Party) => GcqlContract;
  submit: (tx: BuiltTx) => string;
  /** Instrument parameters locked with the chain's link `x_i`. */
  params: (i?: number, windows?: { cancelWindow: bigint; creditWindow: bigint }) => InstrumentParams;
  /** Every position of the owner's chain (R-OFF-01: the owner's addresses). */
  owned: InstrumentParams[];
  /** A confirmed Pay read back from the ledger, as the owner sees it (R-OFF-01). */
  observed: (txHash: string) => Promise<ObservedPay>;
  /** Create and fund an instrument, returning its parameters. */
  fund: (deposit?: AssetList, params?: InstrumentParams) => Promise<InstrumentParams>;
};

const operator = party("operator");
const owner = party("owner");
const merchant = party("merchant");
const third = party("third");

/** The deployed ledger, built once per test file (deterministic) and cloned for each scenario. */
let deployed: Promise<{ em: Emulator; deployment: Deployment }> | undefined;

async function deployOnce(): Promise<{ em: Emulator; deployment: Deployment }> {
  const em = newEmulator();
  em.fund(operator.address, 500n * ADA);
  em.fund(owner.address, 500n * ADA);
  em.fund(merchant.address, 100n * ADA);
  em.fund(third.address, 100n * ADA);
  const { txs, deployment } = await buildDeployment({
    client: em.client(operator),
    network: "emulator",
    initial: INITIAL,
    applyDelay: APPLY_DELAY,
    tokenName: SETTINGS_TOKEN_NAME,
  });
  txs.forEach((t) => em.submit(t.txCbor));
  return { em, deployment };
}

export async function deployScenario(opts: { start?: bigint } = {}): Promise<Scenario> {
  const base = await (deployed ??= deployOnce());
  const em = base.em.clone();
  const deployment = base.deployment;

  let clock = opts.start ?? 1_797_000_000_000n;
  const chain = new HashChain("5e".repeat(32), 16);
  const s: Scenario = {
    em,
    deployment,
    operator,
    owner,
    merchant,
    third,
    chain,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    as: (who) => new GcqlContract({ client: em.client(who), deployment, now: () => clock }),
    submit: (tx) => em.submit(tx.txCbor),
    params: (i = 0, windows = DEV_WINDOWS) => ({ ver: PARAMS_VERSION, netId: 0n, lock: chain.links[i]!, ...windows }),
    owned: chain.links.map((lock) => ({ ver: PARAMS_VERSION, netId: 0n, lock, ...DEV_WINDOWS })),
    observed: async (txHash) => {
      const tx = await em.index.observedTx(txHash);
      const pay = tx && readPay(tx, deployment.gcql.scriptHash);
      if (!pay) throw new Error(`${txHash} is not a confirmed Pay`);
      return pay;
    },
    fund: async (deposit = lovelace(20n * ADA), params = s.params()) => {
      s.submit(await s.as(owner).createInstrument({ params, deposit, devWindows: true }));
      return params;
    },
  };
  return s;
}

export { manyTokens } from "../budget.js";

/** A datum-hash datum option (R-OFF-13 fixtures). */
export const someDatumHash = () => DatumHash.fromHex("ab".repeat(32));
