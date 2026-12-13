// The emulator of the offline tests: src/emulator.ts under the protocol
// parameters of test/protocol-params.json (a snapshot of preview).
import { readFileSync } from "node:fs";

import type { ProtocolParameters } from "@evolution-sdk/evolution/sdk/provider/Provider";

import { Emulator as LedgerEmulator } from "../emulator.js";

export { CHAIN, party, type Party } from "../emulator.js";

const reviveBigints = (_key: string, value: unknown) => (typeof value === "string" && /^-?\d+n$/.test(value) ? BigInt(value.slice(0, -1)) : value);

/** Protocol parameters of the preview snapshot. */
export const PROTOCOL_PARAMS: ProtocolParameters = JSON.parse(readFileSync(new URL("../../test/protocol-params.json", import.meta.url), "utf8"), reviveBigints).params;

/** A ledger under the snapshot's parameters. */
export const newEmulator = (): LedgerEmulator => new LedgerEmulator(PROTOCOL_PARAMS);
export type Emulator = LedgerEmulator;
