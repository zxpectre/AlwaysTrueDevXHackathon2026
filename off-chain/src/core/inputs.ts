// Script inputs and the marker (DEF-SCRIPT-INPUT, DEF-MARKER, DEF-BALANCE).
import type { AssetList, OutRef } from "./types.js";
import { add } from "./value.js";

/** Order of two output references: by transaction id, then output index. */
export function compareOutRef(a: OutRef, b: OutRef): number {
  if (a.txHash !== b.txHash) return a.txHash < b.txHash ? -1 : 1;
  return a.outputIndex - b.outputIndex;
}

/**
 * DEF-MARKER: the script input lowest in (transaction id, output index)
 * order. Its redeemer is the one the validator checks the operation against
 * (R-INP-03), and the merchant and treasury outputs carry it as inline datum
 * (R-OUT-04).
 */
export function marker(scriptInputs: readonly OutRef[]): OutRef {
  const first = [...scriptInputs].sort(compareOutRef)[0];
  if (!first) throw new Error("A transaction without script inputs has no marker");
  return first;
}

/** DEF-BALANCE: the sum of the values of the script inputs. */
export const balance = (values: readonly AssetList[]): AssetList => values.reduce<AssetList>((sum, value) => add(sum, value), []);

export const outRefKey = (ref: OutRef): string => `${ref.txHash}#${ref.outputIndex}`;

export const sameOutRef = (a: OutRef, b: OutRef): boolean => a.txHash === b.txHash && a.outputIndex === b.outputIndex;
