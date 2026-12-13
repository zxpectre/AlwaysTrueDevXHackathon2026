// Plutus Data in the wallet's detailed JSON form ("fromJSON" schema 1, the
// cardano-cli layout): {constructor, fields}, {int}, {bytes}, {list}, {map}.
// The wallet serializes it with the same layout as the `serialise_data`
// builtin, which the instrument intent checks against `serialiseDataHex`.
import { Data } from "@evolution-sdk/evolution";
import { toHex } from "gcql";

export type DataJson =
  | { readonly constructor: number; readonly fields: readonly DataJson[] }
  | { readonly int: number }
  | { readonly bytes: string }
  | { readonly list: readonly DataJson[] }
  | { readonly map: readonly { readonly k: DataJson; readonly v: DataJson }[] };

/** JSON numbers are exact only up to 2^53 − 1: larger Data integers are refused. */
const MAX_JSON_INT = BigInt(Number.MAX_SAFE_INTEGER);

/** `data` as detailed JSON. */
export function dataToJson(data: Data.Data): DataJson {
  if (Data.isConstr(data)) return { constructor: Number(data.index), fields: data.fields.map(dataToJson) };
  if (typeof data === "bigint") {
    if (data > MAX_JSON_INT || data < -MAX_JSON_INT) throw new RangeError("Data integer outside the exact JSON range");
    return { int: Number(data) };
  }
  if (data instanceof Uint8Array) return { bytes: toHex(data) };
  if (data instanceof Map) return { map: [...data.entries()].map(([k, v]) => ({ k: dataToJson(k), v: dataToJson(v) })) };
  if (Array.isArray(data)) return { list: data.map(dataToJson) };
  throw new TypeError("unsupported Plutus Data");
}
