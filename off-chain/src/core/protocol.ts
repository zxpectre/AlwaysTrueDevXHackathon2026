// Fixed values of the GCQL-2026 protocol, in one place.
//
// Each on-chain value mirrors `on-chain/lib/gcql/protocol.ak` and carries the
// PROTOCOL.md anchor that fixes it; `protocol.test.ts` pins every value to the
// literal in PROTOCOL.md. Values that change per deployment (settings asset,
// fallback treasury) are not here: they live in a `Deployment`.

/** PARAM-MIN-RELEASE-FEE: minimum valid `releaseFee` (R-PAY-04). */
export const MIN_RELEASE_FEE = 1_000_000n;

/** R-PAY-04: `E.sweepFee` MUST be ≥ 0. */
export const MIN_SWEEP_FEE = 0n;

/** PARAM-FALLBACK-RELEASE-FEE. */
export const FALLBACK_RELEASE_FEE = 2_000_000n;

/** Initial `sweepFee` of the settings UTxO (OPEN-06, resolved in 0.0.3). */
export const INITIAL_SWEEP_FEE = 1_000_000n;

/** PARAM-FALLBACK-SWEEP-FEE: twice the initial `sweepFee`. */
export const FALLBACK_SWEEP_FEE = 2n * INITIAL_SWEEP_FEE;

/**
 * Initial `releaseFee` written by `deploy` into the settings UTxO. A deployment
 * default, not a protocol value: PROTOCOL.md fixes only the initial `sweepFee`.
 * 1 ADA is half the fallback, as OPEN-06 reads the source's "twice the initial
 * fees", and equals PARAM-MIN-RELEASE-FEE, the floor of R-PAY-04.
 */
export const INITIAL_RELEASE_FEE = 1_000_000n;

/** DEF-LINK, R-LINK-01: a link is exactly 32 bytes. */
export const LINK_LENGTH = 32;

/** R-AUTH-03 / R-AUTH-02: the depth each operation reveals. */
export const DEPTH = {
  pay: 1,
  refundRescue: 1,
  refundOwner: 2,
  escrowRefundOwner: 1,
} as const;

/** DEF-WELL-FORMED: byte length of a payment or stake credential hash. */
export const CREDENTIAL_HASH_LENGTH = 28;

/** Parameter version written in `Instrument.ver` (OPEN-02: hashed only). */
export const PARAMS_VERSION = 1n;

// ── Off-chain rules ──────────────────────────────────────────────────────────

/** R-OFF-11: minimum `creditWindow` the owner may choose (1 hour). */
export const MIN_CREDIT_WINDOW_MS = 3_600_000n;

/** R-OFF-11: minimum gap between `cancelWindow` and `creditWindow` (30 min). */
export const MIN_WINDOW_GAP_MS = 1_800_000n;

/**
 * Windows used when the R-OFF-11 dev override is on (never on mainnet): short
 * enough for a demo to reach `Release` in a few minutes.
 */
export const DEV_WINDOWS = { cancelWindow: 60_000n, creditWindow: 180_000n } as const;

/** Windows used when the owner does not choose (R-OFF-11 minima). */
export const DEFAULT_WINDOWS = {
  cancelWindow: MIN_CREDIT_WINDOW_MS - MIN_WINDOW_GAP_MS,
  creditWindow: MIN_CREDIT_WINDOW_MS,
} as const;

/** R-OFF-02 / R-OFF-12 / R-OFF-16: the ledger's `maxValueSize` (bytes). */
export const MAX_VALUE_SIZE = 5000;

/** A value whose serialized size reaches this share of `maxValueSize` is "near" it. */
export const NEAR_MAX_VALUE_SIZE = Math.floor(MAX_VALUE_SIZE * 0.8);

/**
 * R-OFF-07 / R-OFF-12: the most UTxOs one transaction spends from a protocol
 * address. The validator's cost grows with the square of its script inputs:
 * measured on the emulator (preview cost models), an `OP-PAY` of 20 UTxOs,
 * half of them with tokens, uses about 9.6 M of the 14 M memory units; 26
 * exceed them. More UTxOs are spent across several transactions that reveal
 * the same link (R-OFF-07).
 */
export const MAX_UTXOS_PER_TX = 20;

/** Default number of links in a new chain (OPEN-04: exhaustion is not specified). */
export const DEFAULT_CHAIN_LENGTH = 64;

/** R-OFF-10: minimum size of the owner's master secret (128 bits). */
export const MIN_MASTER_SECRET_BYTES = 16;

/** Lovelace in one ADA. */
export const LOVELACE_PER_ADA = 1_000_000n;

/** Default hex name of the settings asset (PARAM-SETTINGS-ASSET): "gcql-settings". */
export const SETTINGS_TOKEN_NAME = "6763716c2d73657474696e6773";
