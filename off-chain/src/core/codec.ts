// Plutus `Data` encoding of every GCQL-2026 type (OPEN-01).
//
// Each encoder produces exactly the `Data` that Aiken derives for the matching
// type in `on-chain/lib/gcql/types.ak` (records are constructor 0, variants
// are numbered in declaration order, `Option` is `Some = 0` / `None = 1`), and
// `serialiseData` encodes it as the Plutus `serialise_data` builtin does. The
// test vectors in `test/vectors.json` pin both, byte for byte (R-ADDR-06).
import { CBOR, Data } from "@evolution-sdk/evolution";

import type {
  Action,
  AssetList,
  Credential,
  EscrowParams,
  FeeSettings,
  GcqlConfig,
  Hex,
  InstrumentParams,
  OutRef,
  Params,
  PlutusAddress,
  SettingsConfig,
  SettingsDatum,
  SettingsMintAction,
  SettingsSpendAction,
} from "./types.js";
import { toHex } from "./hash.js";

/**
 * The CBOR layout of the Plutus `serialiseData` builtin: indefinite-length
 * lists (and constructor fields) when non-empty, definite-length when empty,
 * and definite-length maps in their given order. None of Evolution's presets
 * matches it (`AIKEN_DEFAULT_OPTIONS` encodes maps as lists of pairs), and
 * the protocol address hashes exactly these bytes (R-ADDR-01).
 */
export const SERIALISE_DATA_OPTIONS: CBOR.CodecOptions = {
  mode: "custom",
  useIndefiniteArrays: true,
  useIndefiniteMaps: false,
  useDefiniteForEmpty: true,
  sortMapKeys: false,
  useMinimalEncoding: true,
  mapsAsObjects: false,
};

/** The `serialise_data` builtin. */
export function serialiseData(data: Data.Data): Uint8Array {
  return Data.toCBORBytes(data, SERIALISE_DATA_OPTIONS);
}

export function serialiseDataHex(data: Data.Data): Hex {
  return Data.toCBORHex(data, SERIALISE_DATA_OPTIONS);
}

export function dataFromCbor(hex: Hex): Data.Data {
  return Data.fromCBORHex(hex, SERIALISE_DATA_OPTIONS);
}

// ── Decoding helpers ─────────────────────────────────────────────────────────

/** Thrown when `Data` does not have the shape of the expected type. */
export class DecodeError extends Error {
  override name = "DecodeError";
}

function constrOf(data: Data.Data, what: string): { index: bigint; fields: ReadonlyArray<Data.Data> } {
  if (!Data.isConstr(data)) throw new DecodeError(`${what}: expected a constructor`);
  return { index: data.index, fields: data.fields };
}

function fieldsOf(data: Data.Data, what: string, index: bigint, arity: number): ReadonlyArray<Data.Data> {
  const c = constrOf(data, what);
  if (c.index !== index || c.fields.length !== arity) {
    throw new DecodeError(`${what}: expected constructor ${index} with ${arity} fields, got ${c.index} with ${c.fields.length}`);
  }
  return c.fields;
}

function bytesOf(data: Data.Data | undefined, what: string): Hex {
  if (data === undefined || !Data.isBytes(data)) throw new DecodeError(`${what}: expected bytes`);
  return toHex(data);
}

function intOf(data: Data.Data | undefined, what: string): bigint {
  if (data === undefined || !Data.isInt(data)) throw new DecodeError(`${what}: expected an integer`);
  return data;
}

const bytes = (hex: Hex): Data.Data => Data.bytearray(hex);
const int = (value: bigint): Data.Data => Data.int(value);
const record = (fields: Data.Data[]): Data.Data => Data.constr(0n, fields);
const some = (value: Data.Data): Data.Data => Data.constr(0n, [value]);
const none = (): Data.Data => Data.constr(1n, []);

// ── Addresses ────────────────────────────────────────────────────────────────

export function credentialToData(credential: Credential): Data.Data {
  return Data.constr(credential.type === "key" ? 0n : 1n, [bytes(credential.hash)]);
}

export function credentialFromData(data: Data.Data): Credential {
  const c = constrOf(data, "Credential");
  if (c.index > 1n || c.fields.length !== 1) throw new DecodeError("Credential: unknown constructor");
  return { type: c.index === 0n ? "key" : "script", hash: bytesOf(c.fields[0], "Credential hash") };
}

/** `Address { payment_credential, stake_credential: Option<Inline(cred)> }`. */
export function addressToData(address: PlutusAddress): Data.Data {
  const stake = address.stake ? some(Data.constr(0n, [credentialToData(address.stake)])) : none();
  return record([credentialToData(address.payment), stake]);
}

export function addressFromData(data: Data.Data): PlutusAddress {
  const [payment, stakeOption] = fieldsOf(data, "Address", 0n, 2);
  const option = constrOf(stakeOption!, "Address stake option");
  if (option.index === 1n) return { payment: credentialFromData(payment!) };
  const [referenced] = fieldsOf(stakeOption!, "Address stake option", 0n, 1);
  const ref = constrOf(referenced!, "Stake credential");
  // Pointer stake credentials (constructor 1) are not well formed.
  if (ref.index !== 0n) throw new DecodeError("Address: pointer stake credentials are not supported");
  return { payment: credentialFromData(payment!), stake: credentialFromData(ref.fields[0]!) };
}

// ── Values ───────────────────────────────────────────────────────────────────

export function assetListToData(amount: AssetList): Data.Data {
  return Data.map(amount.map(([policy, tokens]) => [bytes(policy), Data.map(tokens.map(([name, qty]) => [bytes(name), int(qty)]))]));
}

export function assetListFromData(data: Data.Data): AssetList {
  if (!Data.isMap(data)) throw new DecodeError("AssetList: expected a map");
  return [...data].map(([policy, tokens]) => {
    if (!Data.isMap(tokens)) throw new DecodeError("AssetList tokens: expected a map");
    return [bytesOf(policy, "policy"), [...tokens].map(([name, qty]) => [bytesOf(name, "asset name"), intOf(qty, "quantity")] as const)] as const;
  });
}

// ── Parameters ───────────────────────────────────────────────────────────────

export function instrumentToData(p: InstrumentParams): Data.Data {
  return record([int(p.ver), int(p.netId), bytes(p.lock), int(p.cancelWindow), int(p.creditWindow)]);
}

export function instrumentFromData(data: Data.Data): InstrumentParams {
  const [ver, netId, lock, cancelWindow, creditWindow] = fieldsOf(data, "InstrumentParams", 0n, 5);
  return {
    ver: intOf(ver, "ver"),
    netId: intOf(netId, "netId"),
    lock: bytesOf(lock, "lock"),
    cancelWindow: intOf(cancelWindow, "cancelWindow"),
    creditWindow: intOf(creditWindow, "creditWindow"),
  };
}

export function escrowToData(e: EscrowParams): Data.Data {
  return record([
    addressToData(e.merchantAddr),
    assetListToData(e.amount),
    addressToData(e.treasuryAddr),
    int(e.releaseFee),
    int(e.sweepFee),
    int(e.cancelUntil),
    int(e.creditUntil),
    instrumentToData(e.succParams),
  ]);
}

export function escrowFromData(data: Data.Data): EscrowParams {
  const [merchant, amount, treasury, releaseFee, sweepFee, cancelUntil, creditUntil, succ] = fieldsOf(data, "EscrowParams", 0n, 8);
  return {
    merchantAddr: addressFromData(merchant!),
    amount: assetListFromData(amount!),
    treasuryAddr: addressFromData(treasury!),
    releaseFee: intOf(releaseFee, "releaseFee"),
    sweepFee: intOf(sweepFee, "sweepFee"),
    cancelUntil: intOf(cancelUntil, "cancelUntil"),
    creditUntil: intOf(creditUntil, "creditUntil"),
    succParams: instrumentFromData(succ!),
  };
}

/** `Instrument` is constructor 0 and `Escrow` constructor 1 (R-ADDR-02). */
export function paramsToData(params: Params): Data.Data {
  return params.kind === "instrument"
    ? Data.constr(0n, [instrumentToData(params.params)])
    : Data.constr(1n, [escrowToData(params.params)]);
}

export function paramsFromData(data: Data.Data): Params {
  const c = constrOf(data, "Params");
  if (c.index === 0n) return { kind: "instrument", params: instrumentFromData(fieldsOf(data, "Params", 0n, 1)[0]!) };
  if (c.index === 1n) return { kind: "escrow", params: escrowFromData(fieldsOf(data, "Params", 1n, 1)[0]!) };
  throw new DecodeError("Params: unknown constructor");
}

// ── Redeemer ─────────────────────────────────────────────────────────────────

const ACTION_INDEX = {
  Pay: 0n,
  RefundOwner: 1n,
  RefundRescue: 2n,
  EscrowRefundOwner: 3n,
  EscrowRefundMerchant: 4n,
  EscrowRefundThird: 5n,
  Release: 6n,
} as const satisfies Record<Action["type"], bigint>;

export function actionToData(action: Action): Data.Data {
  const index = ACTION_INDEX[action.type];
  switch (action.type) {
    case "Pay":
      return Data.constr(index, [instrumentToData(action.params), bytes(action.link), escrowToData(action.escrow)]);
    case "RefundOwner":
    case "RefundRescue":
      return Data.constr(index, [instrumentToData(action.params), bytes(action.link)]);
    case "EscrowRefundOwner":
      return Data.constr(index, [escrowToData(action.escrow), bytes(action.link)]);
    case "EscrowRefundMerchant":
    case "EscrowRefundThird":
    case "Release":
      return Data.constr(index, [escrowToData(action.escrow)]);
  }
}

export function actionFromData(data: Data.Data): Action {
  const { index, fields } = constrOf(data, "Action");
  const arity = (n: number) => {
    if (fields.length !== n) throw new DecodeError(`Action ${index}: expected ${n} fields`);
  };
  switch (index) {
    case 0n:
      arity(3);
      return { type: "Pay", params: instrumentFromData(fields[0]!), link: bytesOf(fields[1], "link"), escrow: escrowFromData(fields[2]!) };
    case 1n:
    case 2n:
      arity(2);
      return { type: index === 1n ? "RefundOwner" : "RefundRescue", params: instrumentFromData(fields[0]!), link: bytesOf(fields[1], "link") };
    case 3n:
      arity(2);
      return { type: "EscrowRefundOwner", escrow: escrowFromData(fields[0]!), link: bytesOf(fields[1], "link") };
    case 4n:
    case 5n:
    case 6n:
      arity(1);
      return {
        type: index === 4n ? "EscrowRefundMerchant" : index === 5n ? "EscrowRefundThird" : "Release",
        escrow: escrowFromData(fields[0]!),
      };
    default:
      throw new DecodeError(`Action: unknown constructor ${index}`);
  }
}

// ── Fees, configuration and settings ─────────────────────────────────────────

export function feeSettingsToData(fees: FeeSettings): Data.Data {
  return record([addressToData(fees.treasury), int(fees.releaseFee), int(fees.sweepFee)]);
}

export function feeSettingsFromData(data: Data.Data): FeeSettings {
  const [treasury, releaseFee, sweepFee] = fieldsOf(data, "FeeSettings", 0n, 3);
  return { treasury: addressFromData(treasury!), releaseFee: intOf(releaseFee, "releaseFee"), sweepFee: intOf(sweepFee, "sweepFee") };
}

export function gcqlConfigToData(config: GcqlConfig): Data.Data {
  return record([bytes(config.settingsPolicy), bytes(config.settingsAsset), feeSettingsToData(config.fallback)]);
}

export function outRefToData(ref: OutRef): Data.Data {
  return record([bytes(ref.txHash), int(BigInt(ref.outputIndex))]);
}

export function settingsConfigToData(config: SettingsConfig): Data.Data {
  return record([
    outRefToData(config.seed),
    credentialToData(config.proposeAuth),
    credentialToData(config.applyAuth),
    int(config.applyDelay),
    bytes(config.tokenName),
  ]);
}

export function settingsDatumToData(datum: SettingsDatum): Data.Data {
  return record([
    feeSettingsToData(datum.current),
    datum.next ? some(feeSettingsToData(datum.next)) : none(),
    datum.nextApply !== undefined ? some(int(datum.nextApply)) : none(),
  ]);
}

export function settingsDatumFromData(data: Data.Data): SettingsDatum {
  const [current, next, nextApply] = fieldsOf(data, "SettingsDatum", 0n, 3);
  const option = (value: Data.Data, what: string): Data.Data | undefined => {
    const c = constrOf(value, what);
    if (c.index === 1n && c.fields.length === 0) return undefined;
    return fieldsOf(value, what, 0n, 1)[0];
  };
  const nextData = option(next!, "SettingsDatum.next");
  const applyData = option(nextApply!, "SettingsDatum.next_apply");
  return {
    current: feeSettingsFromData(current!),
    ...(nextData !== undefined ? { next: feeSettingsFromData(nextData) } : {}),
    ...(applyData !== undefined ? { nextApply: intOf(applyData, "next_apply") } : {}),
  };
}

export function settingsSpendToData(action: SettingsSpendAction): Data.Data {
  switch (action.type) {
    case "Propose":
      return Data.constr(0n, [int(BigInt(action.outIx))]);
    case "Apply":
      return Data.constr(1n, [int(BigInt(action.outIx))]);
    case "Close":
      return Data.constr(2n, []);
  }
}

export function settingsMintToData(action: SettingsMintAction): Data.Data {
  return action.type === "Mint" ? Data.constr(0n, [int(BigInt(action.outIx))]) : Data.constr(1n, []);
}

/** The marker as the inline datum of a treasury or merchant output (R-OUT-04). */
export function markerToData(marker: OutRef): Data.Data {
  return outRefToData(marker);
}
