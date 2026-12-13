// The on-chain → off-chain contract: the CIP-57 blueprint produced by the
// on-chain `aiken build` (AGENTS.md golden rule 1).
//
// The blueprint is bundled at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the library always carries its
// validators and needs no file access: it runs in a browser as well as in
// Node.js. This module looks validators up, applies their parameters and
// derives script hashes and addresses.
import { Address, Bytes, CBOR, Credential, PlutusV3, ScriptHash, UPLC } from "@evolution-sdk/evolution";

import { bundledBlueprint } from "./blueprint.generated.js";
import { gcqlConfigToData, settingsConfigToData } from "./core/codec.js";
import type { GcqlConfig, Hex, SettingsConfig } from "./core/types.js";

/** The fields of a CIP-57 blueprint this library reads. */
export type Blueprint = {
  preamble?: { [key: string]: unknown };
  validators: { title: string; compiledCode: string; hash?: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Plutus language version of the validators. */
export const LANGUAGE_VERSION = "PlutusV3" as const;

/** Blueprint titles of the two validators the protocol uses. */
export const VALIDATORS = { gcql: "gcql.gcql.spend", settings: "settings.settings.mint" } as const;

export { bundledBlueprint };

export const hasBundledBlueprint = (): boolean => bundledBlueprint !== null;

/** The bundled blueprint; throws a build hint when none was bundled. */
export function requireBlueprint(blueprint: Blueprint | null = bundledBlueprint): Blueprint {
  if (blueprint === null) {
    throw new Error("No blueprint bundled. Build the on-chain component (just build-on-chain), then rebuild the off-chain library.");
  }
  return blueprint;
}

/** The compiled code (double CBOR, unapplied) of the validator `title`. */
export function compiledCode(blueprint: Blueprint, title: string): string {
  const validator = blueprint.validators.find((v) => v.title === title);
  if (!validator) {
    throw new Error(`Validator "${title}" not found in the blueprint. Available: ${blueprint.validators.map((v) => v.title).join(", ")}`);
  }
  return validator.compiledCode;
}

// `applyParamsToScript` returns the double-CBOR form; the ledger script (whose
// blake2b-224 is the script hash) is the inner bytestring.
function plutusV3FromApplied(appliedDoubleCbor: string): PlutusV3.PlutusV3 {
  const inner = CBOR.decodeItemWithOffset(Bytes.fromHex(appliedDoubleCbor), 0).item as Uint8Array;
  return new PlutusV3.PlutusV3({ bytes: inner });
}

/** The hash of any script (a validator, or a reference script read from chain). */
export const scriptHashOf = (script: Parameters<typeof ScriptHash.fromScript>[0]): Hex => ScriptHash.toHex(ScriptHash.fromScript(script));

/** The `gcql` validator with its `Config` applied (PROTOCOL.md §3.1). */
export function gcqlScript(config: GcqlConfig, blueprint = requireBlueprint()): PlutusV3.PlutusV3 {
  return plutusV3FromApplied(UPLC.applyParamsToScript(compiledCode(blueprint, VALIDATORS.gcql), [gcqlConfigToData(config)]));
}

/** The `settings` validator with its parameters applied. Its hash is PARAM-SETTINGS-POLICY. */
export function settingsScript(config: SettingsConfig, blueprint = requireBlueprint()): PlutusV3.PlutusV3 {
  return plutusV3FromApplied(UPLC.applyParamsToScript(compiledCode(blueprint, VALIDATORS.settings), [settingsConfigToData(config)]));
}

/** The enterprise address of a script on network `networkId`. */
export function scriptAddress(scriptHash: Hex, networkId: number): Address.Address {
  return new Address.Address({ networkId, paymentCredential: Credential.makeScriptHash(Bytes.fromHex(scriptHash)) });
}
