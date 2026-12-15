// Protocol address derivation (R-ADDR-01 … R-ADDR-05, DEF-WELL-FORMED).
//
// A protocol address has the validator's script hash as payment credential
// and a script-type stake credential equal to
// `blake2b_224(serialise_data(P))`. `paramsHash` and `protocolAddress` mirror
// `on-chain/lib/gcql/address.ak`; the vectors in `test/vectors.json` pin them.
import { Address, Credential as EvoCredential, KeyHash, ScriptHash } from "@evolution-sdk/evolution";

import { paramsToData, serialiseData } from "./codec.js";
import { blake2b224, toBytes, toHex } from "./hash.js";
import { CREDENTIAL_HASH_LENGTH } from "./protocol.js";
import type { Credential, EscrowParams, Hex, InstrumentParams, Params, PlutusAddress } from "./types.js";

/** R-ADDR-01: `blake2b_224(serialise_data(P))`. */
export const paramsHash = (params: Params): Hex => toHex(blake2b224(serialiseData(paramsToData(params))));

/** R-ADDR-01: the protocol address of `params` under the validator `scriptHash`. */
export function protocolAddress(scriptHash: Hex, params: Params): PlutusAddress {
  return { payment: { type: "script", hash: scriptHash }, stake: { type: "script", hash: paramsHash(params) } };
}

export const instrumentAddress = (scriptHash: Hex, p: InstrumentParams) => protocolAddress(scriptHash, { kind: "instrument", params: p });
export const escrowAddress = (scriptHash: Hex, e: EscrowParams) => protocolAddress(scriptHash, { kind: "escrow", params: e });

/** `P` with `lock` replaced by `link`. */
export const withLock = (params: InstrumentParams, link: Hex): InstrumentParams => ({ ...params, lock: link });

/** R-ADDR-04: the successor of an instrument or successor that reveals `link`. */
export const instrumentSuccessor = (scriptHash: Hex, p: InstrumentParams, link: Hex) => instrumentAddress(scriptHash, withLock(p, link));

/**
 * R-ADDR-05: the successor of an escrow — derived from `E.succParams` with
 * `lock` replaced by `link` when the operation reveals one, otherwise from
 * `E.succParams` itself.
 */
export function escrowSuccessorParams(e: EscrowParams, link?: Hex): InstrumentParams {
  return link === undefined ? e.succParams : withLock(e.succParams, link);
}

export const escrowSuccessor = (scriptHash: Hex, e: EscrowParams, link?: Hex) => instrumentAddress(scriptHash, escrowSuccessorParams(e, link));

// ── Checks ───────────────────────────────────────────────────────────────────

const isHash28 = (c: Credential) => /^[0-9a-f]*$/.test(c.hash) && c.hash.length === 2 * CREDENTIAL_HASH_LENGTH;

/** DEF-WELL-FORMED (pointer addresses cannot be represented, see `PlutusAddress`). */
export const isWellFormed = (a: PlutusAddress): boolean => isHash28(a.payment) && (a.stake === undefined || isHash28(a.stake));

/** DEF-PROTOCOL-ADDRESS: payment credential is the validator's script hash. */
export const isProtocolAddress = (a: PlutusAddress, scriptHash: Hex): boolean => a.payment.type === "script" && a.payment.hash === scriptHash;

/**
 * R-PAY-05 for the merchant: a merchant at a protocol address (a card) has a
 * script stake credential; without one, nothing paid there could ever be
 * spent (R-GEN-03). Any other address passes.
 */
export const isSpendableMerchant = (a: PlutusAddress, scriptHash: Hex): boolean => !isProtocolAddress(a, scriptHash) || a.stake?.type === "script";

export const sameCredential = (a: Credential, b: Credential): boolean => a.type === b.type && a.hash === b.hash;

export const sameAddress = (a: PlutusAddress, b: PlutusAddress): boolean =>
  sameCredential(a.payment, b.payment) &&
  (a.stake === undefined ? b.stake === undefined : b.stake !== undefined && sameCredential(a.stake, b.stake));

export const sameInstrument = (a: InstrumentParams, b: InstrumentParams): boolean =>
  a.ver === b.ver && a.netId === b.netId && a.lock === b.lock && a.cancelWindow === b.cancelWindow && a.creditWindow === b.creditWindow;

// ── Evolution SDK addresses ──────────────────────────────────────────────────

const toEvoCredential = (c: Credential) => (c.type === "key" ? EvoCredential.makeKeyHash(toBytes(c.hash)) : EvoCredential.makeScriptHash(toBytes(c.hash)));

function fromEvoCredential(c: KeyHash.KeyHash | ScriptHash.ScriptHash): Credential {
  return c instanceof KeyHash.KeyHash ? { type: "key", hash: toHex(c.hash) } : { type: "script", hash: toHex(c.hash) };
}

/** A Plutus address as a ledger address on network `networkId`. */
export function toAddress(a: PlutusAddress, networkId: number): Address.Address {
  return new Address.Address({
    networkId,
    paymentCredential: toEvoCredential(a.payment),
    ...(a.stake ? { stakingCredential: toEvoCredential(a.stake) } : {}),
  });
}

export const toBech32 = (a: PlutusAddress, networkId: number): string => Address.toBech32(toAddress(a, networkId));

export function fromAddress(address: Address.Address): PlutusAddress {
  return {
    payment: fromEvoCredential(address.paymentCredential),
    ...(address.stakingCredential ? { stake: fromEvoCredential(address.stakingCredential) } : {}),
  };
}

/** Parse a bech32 address. Throws on anything that is not a Shelley address. */
export const fromBech32 = (bech32: string): PlutusAddress => fromAddress(Address.fromBech32(bech32));
