// R-OFF-02: the execution budget of every operation at the worst admitted
// case (a value near maxValueSize), measured against given protocol
// parameters. `deploy` runs it against the live parameters of the target
// network and records the result in the deployment; the offline suite runs
// it against the preview snapshot.
//
// The measurement rebuilds the deployment on an in-memory ledger from the
// same configuration (seed UTxO, keys, treasury, apply delay, token name), so
// the scripts it evaluates hash exactly to the deployed ones; then it runs
// Pay, Release and every Refund with about 4 kB of tokens.
import { Assets } from "@evolution-sdk/evolution";
import type { ProtocolParameters } from "@evolution-sdk/evolution/sdk/provider/Provider";

import type { Blueprint } from "./blueprint.js";
import { buildDeployment, GcqlContract, valueSize } from "./contract.js";
import { instrumentAddress } from "./core/address.js";
import { HashChain } from "./core/chain.js";
import type { Violation } from "./core/errors.js";
import { readPay } from "./core/monitor.js";
import { DEV_WINDOWS, LOVELACE_PER_ADA, PARAMS_VERSION } from "./core/protocol.js";
import type { AssetList, Hex, InstrumentParams } from "./core/types.js";
import { canonical, fromAssets, lovelace } from "./core/value.js";
import type { Deployment } from "./deployment.js";
import { Emulator, party, type Party } from "./emulator.js";
import { redeemerCosts } from "./txview.js";

/** The measured cost of one operation. */
export type OperationBudget = { readonly operation: string; readonly mem: bigint; readonly steps: bigint; readonly txBytes: number };

/** A budget report: what was measured, under which limits. */
export type BudgetReport = {
  /** Size in bytes of the measured instrument value. */
  readonly valueSize: number;
  readonly limits: { readonly maxTxExMem: bigint; readonly maxTxExSteps: bigint; readonly maxTxSize: number; readonly maxValSize: number };
  readonly operations: readonly OperationBudget[];
};

const ADA = LOVELACE_PER_ADA;

/** `count` synthetic tokens under distinct policies (the in-memory ledger mints nothing: it only holds them). */
export function manyTokens(count: number, perPolicy = 1): Assets.Assets {
  let assets = Assets.fromLovelace(0n);
  for (let p = 0; p < count; p++) {
    const policy = p.toString(16).padStart(4, "0").repeat(14);
    for (let n = 0; n < perPolicy; n++) assets = Assets.addByHex(assets, policy, `746f6b656e${n.toString(16).padStart(4, "0")}`, 1_000n + BigInt(n));
  }
  return assets;
}

/**
 * Measure Pay, Release and every Refund of `deployment`'s scripts with a value
 * near `maxValSize`, under `protocolParams`. `initial` are the settings values
 * the deployment started with.
 */
export async function measureBudget(input: {
  deployment: Deployment;
  protocolParams: ProtocolParameters;
  initial: { releaseFee: bigint; sweepFee: bigint };
  blueprint?: Blueprint;
}): Promise<BudgetReport> {
  const { deployment: real, protocolParams: pp } = input;
  const em = new Emulator(pp);
  const operator: Party = { name: "operator", keyHash: real.settings.config.proposeAuth.hash, address: { payment: real.settings.config.proposeAuth } };
  if (operator.address.payment.type !== "key") throw new Error("R-OFF-02: the settings authority must be a key hash to rebuild the deployment");
  em.place(real.settings.config.seed, operator.address, 10_000n * ADA);
  const { txs, deployment } = await buildDeployment({
    client: em.client(operator),
    network: real.network,
    initial: input.initial,
    treasury: real.gcql.config.fallback.treasury,
    applyDelay: real.settings.config.applyDelay,
    tokenName: real.settings.config.tokenName,
    blueprint: input.blueprint,
  });
  if (deployment.gcql.scriptHash !== real.gcql.scriptHash || deployment.settings.policyId !== real.settings.policyId) {
    throw new Error("R-OFF-02: the rebuilt scripts do not hash to the deployed ones; nothing was measured");
  }
  txs.forEach((t) => em.submit(t.txCbor));

  const [owner, merchant, third] = [party("owner"), party("merchant"), party("third")];
  em.fund(owner.address, 1_000n * ADA);
  em.fund(merchant.address, 100n * ADA);
  em.fund(third.address, 100n * ADA);
  let clock = 1_797_000_000_000n;
  const as = (who: Party) => new GcqlContract({ client: em.client(who), deployment, now: () => clock });
  const chain = new HashChain("5e".repeat(32), 16);
  const params = (i: number): InstrumentParams => ({ ver: PARAMS_VERSION, netId: 0n, lock: chain.links[i]!, ...DEV_WINDOWS });

  // About 4 kB of tokens, just under the R-OFF-12 threshold and near maxValueSize.
  const maxValSize = Number(pp.maxValSize);
  let count = 1;
  while (valueSize(manyTokens(count + 1, 1)) < maxValSize - 1_100) count++;
  const tokens = manyTokens(count, 1);
  const size = valueSize(Assets.merge(Assets.fromLovelace(400n * ADA), tokens));
  const fundBig = (i: number) => {
    em.fund(instrumentAddress(deployment.gcql.scriptHash, params(i)), 400n * ADA, tokens);
    return params(i);
  };
  const amountOf = (n: number): AssetList => canonical([...lovelace(5n * ADA), ...fromAssets(manyTokens(n, 1)).filter(([pol]) => pol !== "")]);

  const operations: OperationBudget[] = [];
  const record = (operation: string, txCbor: Hex) => {
    const costs = redeemerCosts(txCbor);
    operations.push({ operation, mem: costs.reduce((a, c) => a + c.mem, 0n), steps: costs.reduce((a, c) => a + c.steps, 0n), txBytes: txCbor.length / 2 });
  };
  // The worst case is a value no terminal policy would accept (R-OFF-12): measured without it.
  const pay = (i: number, link: Hex, n: number) => as(merchant).pay({ skipTerminalPolicy: true, params: params(i), link, merchantAddr: merchant.address, amount: amountOf(n) });

  // Pay + Release with the token set split between merchant and successor.
  fundBig(0);
  const pay1 = await pay(0, chain.links[1]!, Math.floor(count / 2));
  record("OP-PAY", pay1.txCbor);
  em.submit(pay1.txCbor);
  clock = pay1.escrow.creditUntil + 2_000n;
  record("OP-RELEASE", (await as(third).release({ escrow: pay1.escrow })).txCbor);

  const p2 = fundBig(2);
  record("OP-REFUND-OWNER", (await as(owner).refundOwner({ params: p2, link: chain.links[4]! })).txCbor);
  record("OP-REFUND-RESCUE", (await as(third).refundRescue({ params: p2, link: chain.links[3]! })).txCbor);

  fundBig(5);
  const pay2 = await pay(5, chain.links[6]!, count);
  em.submit(pay2.txCbor);
  const observed = readPay((await em.index.observedTx(pay2.txHash))!, deployment.gcql.scriptHash)!;
  record("OP-REFUND-ESCROW-THIRD", (await as(third).escrowRefundThird({ escrow: pay2.escrow })).txCbor);
  record("OP-REFUND-ESCROW-EARLY (owner)", (await as(owner).escrowRefundOwner({ pay: observed, owned: [params(5)], link: chain.links[7]! })).txCbor);
  clock = pay2.escrow.cancelUntil + 2_000n;
  record("OP-REFUND-ESCROW-LATE (merchant)", (await as(merchant).escrowRefundMerchant({ escrow: pay2.escrow })).txCbor);

  return {
    valueSize: size,
    limits: { maxTxExMem: pp.maxTxExMem, maxTxExSteps: pp.maxTxExSteps, maxTxSize: Number(pp.maxTxSize), maxValSize },
    operations,
  };
}

/** R-OFF-02: every operation within the transaction limits. */
export function checkBudget(report: BudgetReport): Violation[] {
  const { limits } = report;
  return report.operations.flatMap((o): Violation[] =>
    o.mem > limits.maxTxExMem || o.steps > limits.maxTxExSteps || o.txBytes > limits.maxTxSize
      ? [{ anchor: "R-OFF-02", message: `${o.operation} exceeds the transaction limits (mem ${o.mem}/${limits.maxTxExMem}, steps ${o.steps}/${limits.maxTxExSteps}, ${o.txBytes}/${limits.maxTxSize} bytes)` }]
      : [],
  );
}

/** Share of a limit, as a percentage with one decimal. */
export const percentOf = (used: bigint | number, limit: bigint | number): string => ((Number(used) * 100) / Number(limit)).toFixed(1);
