//// Fixed values of the GCQL-2026 protocol, in one place.
////
//// Every number the validator compares against is defined here, with the
//// PROTOCOL.md anchor that fixes it. Values that change per deployment
//// (settings asset, fallback treasury and fees) are not here: they reach the
//// validator through its `Config` parameter.
////
//// `tests/vectors.ak` pins each value against the literal in PROTOCOL.md, so a
//// change here that departs from the specification fails the tests.

use cardano/assets.{Lovelace}

// ## Fees

/// PARAM-MIN-RELEASE-FEE: minimum valid `releaseFee` (R-PAY-04).
pub const min_release_fee: Lovelace = 1_000_000

/// Minimum valid `sweepFee` (R-PAY-04, OPEN-11).
pub const min_sweep_fee: Lovelace = 0

/// PARAM-FALLBACK-RELEASE-FEE: the `releaseFee` that `Config.fallback` carries
/// at deployment.
pub const fallback_release_fee: Lovelace = 2_000_000

/// The initial `sweepFee` of the settings UTxO (OPEN-06, resolved in 0.0.3).
pub const initial_sweep_fee: Lovelace = 1_000_000

/// PARAM-FALLBACK-SWEEP-FEE: the `sweepFee` that `Config.fallback` carries at
/// deployment, twice `initial_sweep_fee`.
pub const fallback_sweep_fee: Lovelace = 2_000_000

// ## Links (DEF-LINK, DEF-DEPTH, R-LINK-01)

/// Byte length of a link (OPEN-03).
pub const link_length: Int = 32

/// Smallest and largest depth an operation may require (R-LINK-01).
pub const min_depth: Int = 1

pub const max_depth: Int = 2

/// Depth of the link that authorizes `OP-PAY` (R-AUTH-03).
pub const pay_depth: Int = 1

/// Depth of the link that authorizes `OP-REFUND-OWNER` (R-AUTH-03).
pub const refund_owner_depth: Int = 2

/// Depth of the link that authorizes `OP-REFUND-RESCUE` (R-AUTH-03).
pub const refund_rescue_depth: Int = 1

/// Depth, relative to `E.succParams.lock`, of the owner's link in
/// `OP-REFUND-ESCROW-EARLY` and `OP-REFUND-ESCROW-LATE`.
pub const escrow_refund_owner_depth: Int = 1

// ## Addresses (DEF-WELL-FORMED)

/// Byte length of a payment or stake credential hash.
pub const credential_hash_length: Int = 28
