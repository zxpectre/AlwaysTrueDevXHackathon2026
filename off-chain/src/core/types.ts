// Off-chain model of the GCQL-2026 types (PROTOCOL.md §3.3 and §5).
//
// These mirror `on-chain/lib/gcql/types.ak` field for field. Byte strings are
// lowercase hex, integers are bigint, and every time is POSIX milliseconds, as
// in the ledger's validity range. `codec.ts` maps each type to the exact
// `Data` the validator reads.

/** Lowercase hex string. */
export type Hex = string;

/** A payment or stake credential (28-byte hash). */
export type Credential = { readonly type: "key" | "script"; readonly hash: Hex };

/**
 * An address as Plutus sees it. Only inline stake credentials are modelled:
 * pointer addresses are not well formed (DEF-WELL-FORMED), so the validator
 * rejects them wherever an address is checked and the library never builds
 * one.
 */
export type PlutusAddress = { readonly payment: Credential; readonly stake?: Credential };

/** Quantities of one policy: `[assetName, quantity]` pairs. */
export type TokenList = ReadonlyArray<readonly [assetName: Hex, quantity: bigint]>;

/**
 * Multi-asset quantity in its on-chain shape (`AssetList`): `[policy, tokens]`
 * pairs, ADA under the empty policy and empty asset name. `canonical()` (see
 * `value.ts`) gives the only form the validator accepts (R-PAY-01).
 */
export type AssetList = ReadonlyArray<readonly [policy: Hex, tokens: TokenList]>;

/** DEF-INSTRUMENT-PARAMS. Shared by instruments and successors. */
export type InstrumentParams = {
  /** Parameter version (OPEN-02: hashed only). */
  readonly ver: bigint;
  /** Network identifier (OPEN-02: hashed only). */
  readonly netId: bigint;
  /** DEF-LOCK: 32-byte link. */
  readonly lock: Hex;
  /** Added to the `Pay` upper bound to obtain `cancelUntil` (ms). */
  readonly cancelWindow: bigint;
  /** Added to the `Pay` upper bound to obtain `creditUntil` (ms). */
  readonly creditWindow: bigint;
};

/** DEF-ESCROW-PARAMS, created by `OP-PAY`. */
export type EscrowParams = {
  readonly merchantAddr: PlutusAddress;
  readonly amount: AssetList;
  readonly treasuryAddr: PlutusAddress;
  readonly releaseFee: bigint;
  readonly sweepFee: bigint;
  readonly cancelUntil: bigint;
  readonly creditUntil: bigint;
  readonly succParams: InstrumentParams;
};

/** The value committed in a protocol address (R-ADDR-01, R-ADDR-02). */
export type Params =
  | { readonly kind: "instrument"; readonly params: InstrumentParams }
  | { readonly kind: "escrow"; readonly params: EscrowParams };

/**
 * Spend redeemer: one constructor per operation (PROTOCOL.md §5), in the
 * constructor order of `types.ak`.
 */
export type Action =
  | { readonly type: "Pay"; readonly params: InstrumentParams; readonly link: Hex; readonly escrow: EscrowParams }
  | { readonly type: "RefundOwner"; readonly params: InstrumentParams; readonly link: Hex }
  | { readonly type: "RefundRescue"; readonly params: InstrumentParams; readonly link: Hex }
  | { readonly type: "EscrowRefundOwner"; readonly escrow: EscrowParams; readonly link: Hex }
  | { readonly type: "EscrowRefundMerchant"; readonly escrow: EscrowParams }
  | { readonly type: "EscrowRefundThird"; readonly escrow: EscrowParams }
  | { readonly type: "Release"; readonly escrow: EscrowParams };

export type ActionType = Action["type"];

/** Fee values (PARAM-TREASURY-ADDR, PARAM-RELEASE-FEE, PARAM-SWEEP-FEE). */
export type FeeSettings = {
  readonly treasury: PlutusAddress;
  readonly releaseFee: bigint;
  readonly sweepFee: bigint;
};

/** Parameters of the `gcql` validator (PROTOCOL.md §3.1). */
export type GcqlConfig = {
  /** PARAM-SETTINGS-POLICY. */
  readonly settingsPolicy: Hex;
  /** PARAM-SETTINGS-ASSET. */
  readonly settingsAsset: Hex;
  /** PARAM-FALLBACK-TREASURY, -RELEASE-FEE and -SWEEP-FEE. */
  readonly fallback: FeeSettings;
};

/** A transaction output reference. */
export type OutRef = { readonly txHash: Hex; readonly outputIndex: number };

/** Parameters of the `settings` validator (contracts-library wiring). */
export type SettingsConfig = {
  readonly seed: OutRef;
  readonly proposeAuth: Credential;
  readonly applyAuth: Credential;
  /** Minimum delay (ms) between a proposal's upper bound and `next_apply`. */
  readonly applyDelay: bigint;
  /** PARAM-SETTINGS-ASSET. */
  readonly tokenName: Hex;
};

/** contracts-library `SettingsDatum`, with `FeeSettings` as its value. */
export type SettingsDatum = {
  readonly current: FeeSettings;
  readonly next?: FeeSettings;
  /** POSIX ms from which the pending change may be applied. */
  readonly nextApply?: bigint;
};

/** contracts-library Settings redeemers. */
export type SettingsSpendAction =
  | { readonly type: "Propose"; readonly outIx: number }
  | { readonly type: "Apply"; readonly outIx: number }
  | { readonly type: "Close" };

export type SettingsMintAction = { readonly type: "Mint"; readonly outIx: number } | { readonly type: "Burn" };
