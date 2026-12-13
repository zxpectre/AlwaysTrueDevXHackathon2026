// Local script evaluation (R-OFF-08) that matches what a Cardano node sees.
//
// A node decodes every redeemer into Plutus `Data` and forgets its CBOR
// layout, so `serialise_data` in the script always yields the canonical
// layout (`SERIALISE_DATA_OPTIONS`: indefinite-length lists when non-empty,
// definite-length when empty, definite-length maps). The Aiken UPLC evaluator
// instead keeps the layout of the transaction bytes, and Evolution writes
// redeemer data with definite-length lists. The validator hashes data taken
// from the redeemer (R-GEN-03, R-ADDR-01), so evaluating Evolution's bytes as
// they are would compute other hashes than the node and reject valid
// transactions.
//
// So, before evaluation, the redeemer data of the transaction is rewritten in
// the canonical layout; every other byte is kept. Phase 2 does not read the
// script data hash, and the execution units measured are those of the layout
// the node runs.
import { createAikenEvaluator } from "@evolution-sdk/aiken-uplc";
import { CBOR, Transaction } from "@evolution-sdk/evolution";
import type { Evaluator } from "@evolution-sdk/evolution/sdk/builders/TransactionBuilder";

type Format = CBOR.CBORFormat;
type Value = CBOR.CBOR;

/** The witness-set key of the redeemers (Conway CDDL). */
const REDEEMERS_KEY = 5n;

/** `format` with every list and map below it in the `serialise_data` layout. */
function canonicalFormat(format: Format, value: Value): Format {
  switch (format._tag) {
    case "array": {
      const items = value as ReadonlyArray<Value>;
      return {
        _tag: "array",
        length: items.length > 0 ? { tag: "indefinite" } : { tag: "definite", byteSize: 0 },
        children: format.children.map((child, i) => canonicalFormat(child, items[i]!)),
      };
    }
    case "map": {
      const entries = [...(value as ReadonlyMap<Value, Value>).entries()];
      return {
        _tag: "map",
        keyOrder: format.keyOrder,
        entries: format.entries.map(([k, v], i) => [canonicalFormat(k, entries[i]![0]), canonicalFormat(v, entries[i]![1])] as const),
      };
    }
    case "tag":
      return { _tag: "tag", child: canonicalFormat(format.child, (value as { value: Value }).value) };
    default:
      return format;
  }
}

/** Rewrite the data field of each redeemer (array or map form of the redeemers). */
function canonicalRedeemers(format: Format, value: Value): Format {
  if (format._tag === "array") {
    const items = value as ReadonlyArray<ReadonlyArray<Value>>;
    return {
      ...format,
      children: format.children.map((r, i) => {
        if (r._tag !== "array") return r;
        const children = [...r.children];
        children[2] = canonicalFormat(children[2]!, items[i]![2]!);
        return { ...r, children };
      }),
    };
  }
  if (format._tag === "map") {
    const entries = [...(value as ReadonlyMap<Value, ReadonlyArray<Value>>).entries()];
    return {
      ...format,
      entries: format.entries.map(([k, v], i) => {
        if (v._tag !== "array") return [k, v] as const;
        const children = [...v.children];
        children[0] = canonicalFormat(children[0]!, entries[i]![1][0]!);
        return [k, { ...v, children }] as const;
      }),
    };
  }
  return format;
}

/** The CBOR bytes of `tx` with its redeemer data in the canonical layout. */
export function canonicalRedeemerBytes(tx: Transaction.Transaction): Uint8Array {
  const bytes = Transaction.toCBORBytes(tx);
  const { value, format } = CBOR.fromCBORBytesWithFormat(bytes);
  const root = value as ReadonlyArray<Value>;
  if (format._tag !== "array" || format.children[1]?._tag !== "map") return bytes;
  const witnessFormat = format.children[1];
  const witnessKeys = [...(root[1] as ReadonlyMap<Value, Value>).keys()];
  const at = witnessKeys.findIndex((k) => k === REDEEMERS_KEY);
  if (at < 0) return bytes;
  const redeemers = (root[1] as ReadonlyMap<Value, Value>).get(REDEEMERS_KEY)!;
  const entries = witnessFormat.entries.map(([k, v], i) => (i === at ? ([k, canonicalRedeemers(v, redeemers)] as const) : ([k, v] as const)));
  const children = [...format.children];
  children[1] = { ...witnessFormat, entries };
  return CBOR.toCBORBytesWithFormat(value, { ...format, children });
}

/** `tx` decoded from `canonicalRedeemerBytes`, so it re-encodes to those bytes. */
export const canonicalLayout = (tx: Transaction.Transaction): Transaction.Transaction =>
  tx.witnessSet.redeemers === undefined ? tx : Transaction.fromCBORBytes(canonicalRedeemerBytes(tx));

/** Wrap `inner` so that it evaluates the node's layout of each transaction. */
export const nodeFaithful = (inner: Evaluator): Evaluator => ({
  evaluate: (tx, additionalUtxos, context) => inner.evaluate(canonicalLayout(tx), additionalUtxos, context),
});

/** The default evaluator: the Aiken UPLC evaluator, run on the node's view of the data. */
export const localEvaluator: Evaluator = nodeFaithful(createAikenEvaluator);
