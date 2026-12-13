// Read a transaction back from its CBOR: its hash, its outputs, the gcql
// actions in its spend redeemers (to rebuild `E` from the marker input,
// R-INP-03) and the execution units of each redeemer (R-OFF-02). Pure
// decoding, safe in a browser.
import { Bytes, Transaction, TransactionHash } from "@evolution-sdk/evolution";

import { fromAddress } from "./core/address.js";
import { actionFromData } from "./core/codec.js";
import { blake2b256, toHex } from "./core/hash.js";
import { compareOutRef } from "./core/inputs.js";
import type { ObservedTx } from "./core/monitor.js";
import type { Hex, OutRef } from "./core/types.js";
import { fromAssets } from "./core/value.js";

/** The transaction id: blake2b-256 of the body bytes as serialized. */
export const txHashOf = (txCbor: Hex): Hex => toHex(blake2b256(Transaction.extractBodyBytes(Bytes.fromHex(txCbor))));

export type RedeemerCost = { readonly tag: string; readonly index: number; readonly mem: bigint; readonly steps: bigint };

/** The execution units declared for each redeemer of a built transaction. */
export function redeemerCosts(tx: Hex | Transaction.Transaction): RedeemerCost[] {
  const decoded = typeof tx === "string" ? Transaction.fromCBORHex(tx) : tx;
  const redeemers = decoded.witnessSet.redeemers?.toArray() ?? [];
  return redeemers.map((r) => ({ tag: r.tag, index: Number(r.index), mem: r.exUnits.mem, steps: r.exUnits.steps }));
}

/** The spent inputs of a transaction, in ledger order (sorted). */
export function sortedInputs(tx: Transaction.Transaction): OutRef[] {
  return tx.body.inputs
    .map((i) => ({ txHash: TransactionHash.toHex(i.transactionId), outputIndex: Number(i.index) }))
    .sort(compareOutRef);
}

/**
 * Decode `txCbor` into the view the owner monitor reads (`ObservedTx`).
 * Spend redeemers that do not decode as a gcql action (another script's
 * inputs in the same transaction) are skipped.
 */
export function observeTx(txCbor: Hex): ObservedTx {
  const tx = Transaction.fromCBORHex(txCbor);
  const inputs = sortedInputs(tx);
  const scriptInputs: Array<ObservedTx["scriptInputs"][number]> = [];
  for (const r of tx.witnessSet.redeemers?.toArray() ?? []) {
    if (r.tag !== "spend") continue;
    const ref = inputs[Number(r.index)];
    if (!ref) continue;
    try {
      scriptInputs.push({ ref, action: actionFromData(r.data) });
    } catch {
      // Not a gcql redeemer.
    }
  }
  const outputs = tx.body.outputs.map((o, index) => ({
    index,
    address: fromAddress(o.address),
    value: fromAssets(o.assets),
  }));
  return { txHash: txHashOf(txCbor), scriptInputs, outputs };
}
