// A deployment: the parameters applied to the validators on one network, and
// where their reference scripts live. Public data only (no keys), so it is
// stored in deployments/<network>.json (devnet: .data/devnet/deployment.json).
//
// `checkDeployment` runs the two deployment rules before any address is
// presented: R-OFF-03 (the fallback values) and R-OFF-06 (the on-chain
// reference script hash equals the locally recomputed one).
//
// The dev CLI keeps the reference scripts at the operator's key address, for
// the demo and early testing only: that wallet can spend them by mistake. A
// mainnet release publishes them where nobody can spend them, e.g. an
// always-fail script address (`DeployInput.referenceHolder`).
import type { BudgetReport } from "./budget.js";
import { gcqlScript, scriptHashOf, settingsScript, type Blueprint } from "./blueprint.js";
import type { Violation } from "./core/errors.js";
import { checkFallback } from "./core/rules.js";
import type { Credential, FeeSettings, GcqlConfig, Hex, OutRef, PlutusAddress, SettingsConfig } from "./core/types.js";

export type Deployment = {
  /** Network name (devnet, preview, preprod, mainnet). */
  readonly network: string;
  readonly networkId: 0 | 1;
  readonly gcql: {
    readonly scriptHash: Hex;
    readonly config: GcqlConfig;
    /** UTxO carrying the `gcql` reference script. */
    readonly referenceScript: OutRef;
  };
  readonly settings: {
    /** PARAM-SETTINGS-POLICY: the settings validator's hash. */
    readonly policyId: Hex;
    readonly config: SettingsConfig;
    readonly referenceScript: OutRef;
  };
  /** Transaction that minted the settings asset (the first deploy transaction). */
  readonly deployTx: Hex;
  /** R-OFF-02 measured at deploy time against the network's live parameters (absent in older records). */
  readonly budget?: BudgetReport & { readonly measuredAt: string };
};

// ── JSON (bigints as decimal strings) ────────────────────────────────────────

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const credentialJson = (c: Credential): Json => ({ type: c.type, hash: c.hash });
const addressJson = (a: PlutusAddress): Json => ({ payment: credentialJson(a.payment), ...(a.stake ? { stake: credentialJson(a.stake) } : {}) });
const feesJson = (f: FeeSettings): Json => ({ treasury: addressJson(f.treasury), releaseFee: f.releaseFee.toString(), sweepFee: f.sweepFee.toString() });

export function deploymentToJson(d: Deployment): Json {
  return {
    network: d.network,
    networkId: d.networkId,
    gcql: {
      scriptHash: d.gcql.scriptHash,
      config: { settingsPolicy: d.gcql.config.settingsPolicy, settingsAsset: d.gcql.config.settingsAsset, fallback: feesJson(d.gcql.config.fallback) },
      referenceScript: { ...d.gcql.referenceScript },
    },
    settings: {
      policyId: d.settings.policyId,
      config: {
        seed: { ...d.settings.config.seed },
        proposeAuth: credentialJson(d.settings.config.proposeAuth),
        applyAuth: credentialJson(d.settings.config.applyAuth),
        applyDelay: d.settings.config.applyDelay.toString(),
        tokenName: d.settings.config.tokenName,
      },
      referenceScript: { ...d.settings.referenceScript },
    },
    deployTx: d.deployTx,
    ...(d.budget
      ? {
          budget: {
            measuredAt: d.budget.measuredAt,
            valueSize: d.budget.valueSize,
            limits: { ...d.budget.limits, maxTxExMem: d.budget.limits.maxTxExMem.toString(), maxTxExSteps: d.budget.limits.maxTxExSteps.toString() },
            operations: d.budget.operations.map((o) => ({ ...o, mem: o.mem.toString(), steps: o.steps.toString() })),
          },
        }
      : {}),
  };
}

const credentialFrom = (c: any): Credential => ({ type: c.type === "script" ? "script" : "key", hash: String(c.hash) });
const addressFrom = (a: any): PlutusAddress => ({ payment: credentialFrom(a.payment), ...(a.stake ? { stake: credentialFrom(a.stake) } : {}) });
const feesFrom = (f: any): FeeSettings => ({ treasury: addressFrom(f.treasury), releaseFee: BigInt(f.releaseFee), sweepFee: BigInt(f.sweepFee) });
const outRefFrom = (r: any): OutRef => ({ txHash: String(r.txHash), outputIndex: Number(r.outputIndex) });

export function deploymentFromJson(j: any): Deployment {
  if (j?.networkId !== 0 && j?.networkId !== 1) throw new Error("Invalid deployment: networkId must be 0 or 1");
  return {
    network: String(j.network),
    networkId: j.networkId,
    gcql: {
      scriptHash: String(j.gcql.scriptHash),
      config: { settingsPolicy: String(j.gcql.config.settingsPolicy), settingsAsset: String(j.gcql.config.settingsAsset), fallback: feesFrom(j.gcql.config.fallback) },
      referenceScript: outRefFrom(j.gcql.referenceScript),
    },
    settings: {
      policyId: String(j.settings.policyId),
      config: {
        seed: outRefFrom(j.settings.config.seed),
        proposeAuth: credentialFrom(j.settings.config.proposeAuth),
        applyAuth: credentialFrom(j.settings.config.applyAuth),
        applyDelay: BigInt(j.settings.config.applyDelay),
        tokenName: String(j.settings.config.tokenName),
      },
      referenceScript: outRefFrom(j.settings.referenceScript),
    },
    deployTx: String(j.deployTx),
    ...(j.budget
      ? {
          budget: {
            measuredAt: String(j.budget.measuredAt),
            valueSize: Number(j.budget.valueSize),
            limits: {
              maxTxExMem: BigInt(j.budget.limits.maxTxExMem),
              maxTxExSteps: BigInt(j.budget.limits.maxTxExSteps),
              maxTxSize: Number(j.budget.limits.maxTxSize),
              maxValSize: Number(j.budget.limits.maxValSize),
            },
            operations: (j.budget.operations as any[]).map((o) => ({ operation: String(o.operation), mem: BigInt(o.mem), steps: BigInt(o.steps), txBytes: Number(o.txBytes) })),
          },
        }
      : {}),
  };
}

// ── Checks ───────────────────────────────────────────────────────────────────

/** The script hashes recomputed from the bundled blueprint and the deployment's parameters. */
export function recomputeHashes(d: Deployment, blueprint?: Blueprint): { gcql: Hex; settings: Hex } {
  return { gcql: scriptHashOf(gcqlScript(d.gcql.config, blueprint)), settings: scriptHashOf(settingsScript(d.settings.config, blueprint)) };
}

/**
 * Checks a deployment before any of its addresses is presented:
 * - the recorded hashes equal the ones recomputed from the blueprint;
 * - `gcql` reads the settings asset of this settings validator;
 * - R-OFF-03: the fallback values;
 * - R-OFF-06: the hash of each on-chain reference script (`onChain`, read
 *   from the reference UTxOs) equals the recomputed one.
 */
export function checkDeployment(d: Deployment, onChain: { gcql?: Hex; settings?: Hex }, blueprint?: Blueprint): Violation[] {
  const local = recomputeHashes(d, blueprint);
  const out: Violation[] = [];
  if (local.gcql !== d.gcql.scriptHash) out.push({ anchor: "R-OFF-06", message: "the recorded gcql hash differs from the blueprint" });
  if (local.settings !== d.settings.policyId) out.push({ anchor: "R-OFF-06", message: "the recorded settings policy differs from the blueprint" });
  if (d.gcql.config.settingsPolicy !== d.settings.policyId || d.gcql.config.settingsAsset !== d.settings.config.tokenName) {
    out.push({ anchor: "PARAM-SETTINGS-POLICY", message: "gcql does not read this deployment's settings asset" });
  }
  out.push(...checkFallback(d.gcql.config.fallback, local.gcql));
  const compare = (name: string, found: Hex | undefined, expected: Hex) => {
    if (found === undefined) out.push({ anchor: "R-OFF-06", message: `no ${name} reference script at the recorded UTxO` });
    else if (found !== expected) out.push({ anchor: "R-OFF-06", message: `the on-chain ${name} reference script hash differs from the local one` });
  };
  compare("gcql", onChain.gcql, local.gcql);
  compare("settings", onChain.settings, local.settings);
  return out;
}
