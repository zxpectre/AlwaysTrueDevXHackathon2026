// Shared fixtures for the core unit tests (mirrors on-chain/lib/gcql/test_kit.ak).
import { escrowAddress, withLock } from "./address.js";
import { hashTimes } from "./hash.js";
import { FALLBACK_RELEASE_FEE, FALLBACK_SWEEP_FEE } from "./protocol.js";
import type { AssetList, EscrowParams, FeeSettings, InstrumentParams, PlutusAddress } from "./types.js";
import { canonical, lovelace } from "./value.js";

export const fill = (byte: string) => byte.repeat(28);
export const SCRIPT = fill("a0");
export const x3 = "01".repeat(32);
export const x2 = hashTimes(x3, 1);
export const x1 = hashTimes(x3, 2);
export const x0 = hashTimes(x3, 3);

export const merchant: PlutusAddress = { payment: { type: "key", hash: fill("d3") } };
export const scriptMerchant: PlutusAddress = { payment: { type: "script", hash: fill("d4") } };
export const treasury: PlutusAddress = { payment: { type: "key", hash: fill("e5") } };
export const TOKEN_POLICY = fill("c2");

export const instrument: InstrumentParams = { ver: 1n, netId: 0n, lock: x0, cancelWindow: 3_600_000n, creditWindow: 7_200_000n };
export const fallback: FeeSettings = { treasury, releaseFee: FALLBACK_RELEASE_FEE, sweepFee: FALLBACK_SWEEP_FEE };
export const PAY_UPPER = 1_000_000_000n;

export const balance20: AssetList = canonical([...lovelace(20_000_000n), [TOKEN_POLICY, [["746f6b", 5n]]]]);

export function escrow(amount: AssetList = lovelace(10_000_000n), overrides: Partial<EscrowParams> = {}): EscrowParams {
  return {
    merchantAddr: merchant,
    amount,
    treasuryAddr: fallback.treasury,
    releaseFee: fallback.releaseFee,
    sweepFee: fallback.sweepFee,
    cancelUntil: PAY_UPPER + instrument.cancelWindow,
    creditUntil: PAY_UPPER + instrument.creditWindow,
    succParams: withLock(instrument, x1),
    ...overrides,
  };
}

export const escrowAt = (e: EscrowParams) => escrowAddress(SCRIPT, e);
