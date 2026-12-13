//// Data types of the GCQL-2026 protocol.
////
//// Implements PROTOCOL.md §3.3 (DEF-INSTRUMENT-PARAMS, DEF-ESCROW-PARAMS) and
//// the redeemer layout of §5 (OPEN-01, resolved here as an implementation
//// choice):
////
//// - `Params` is the value hashed into a protocol address. `Instrument` is
////   constructor 0 and `Escrow` is constructor 1, so no encoding is valid as
////   both (R-ADDR-02).
//// - Times are POSIX milliseconds, as in the ledger's validity range.
//// - `amount` is a list of `(policy, [(asset name, quantity)])` pairs, the
////   on-chain shape of a multi-asset value.
//// - Addresses use the standard `Address` type.

use cardano/address.{Address}
use cardano/assets.{AssetName, Lovelace, PolicyId}

/// Instrument parameters (DEF-INSTRUMENT-PARAMS). Shared by instruments and
/// successors; a successor only differs by its `lock`.
pub type InstrumentParams {
  /// Parameter version. Hashed only; never checked on-chain (OPEN-02).
  ver: Int,
  /// Network identifier. Hashed only; never checked on-chain (OPEN-02).
  net_id: Int,
  /// Lock (DEF-LOCK): the link that a spend must reveal a preimage chain to.
  lock: ByteArray,
  /// Milliseconds added to the `Pay` upper bound to obtain `cancelUntil`.
  cancel_window: Int,
  /// Milliseconds added to the `Pay` upper bound to obtain `creditUntil`.
  credit_window: Int,
}

/// Multi-asset quantity as carried in escrow parameters.
pub type AssetList =
  Pairs<PolicyId, Pairs<AssetName, Int>>

/// Escrow parameters (DEF-ESCROW-PARAMS), created by `OP-PAY`.
pub type EscrowParams {
  /// Merchant's address; its payment credential is the merchant.
  merchant_addr: Address,
  /// Value owed to the merchant, before `release_fee`.
  amount: AssetList,
  /// Treasury address copied from the fee source at `Pay`.
  treasury_addr: Address,
  /// `releaseFee` copied from the fee source at `Pay`.
  release_fee: Lovelace,
  /// `sweepFee` copied from the fee source at `Pay`.
  sweep_fee: Lovelace,
  /// End of the free-cancellation window (POSIX ms).
  cancel_until: Int,
  /// End of the reversible window; `Release` is allowed after it (POSIX ms).
  credit_until: Int,
  /// Instrument parameters of the successor.
  succ_params: InstrumentParams,
}

/// The value committed in a protocol address (R-ADDR-01, R-ADDR-02).
pub type Params {
  Instrument(InstrumentParams)
  Escrow(EscrowParams)
}

/// Spend redeemer: one constructor per operation of PROTOCOL.md §5. It carries
/// only parameters, the link and escrow data (R-OFF-15).
///
/// `OP-REFUND-ESCROW-EARLY` and `OP-REFUND-ESCROW-LATE` share the owner and
/// merchant constructors; the validity range selects which one applies.
pub type Action {
  /// OP-PAY: reveals a depth-1 link and creates escrow `escrow`.
  Pay { params: InstrumentParams, link: ByteArray, escrow: EscrowParams }
  /// OP-REFUND-OWNER: reveals a depth-2 link.
  RefundOwner { params: InstrumentParams, link: ByteArray }
  /// OP-REFUND-RESCUE: reveals a depth-1 link and pays `sweepFee`.
  RefundRescue { params: InstrumentParams, link: ByteArray }
  /// OP-REFUND-ESCROW-EARLY / -LATE authorized by the owner's link.
  EscrowRefundOwner { escrow: EscrowParams, link: ByteArray }
  /// OP-REFUND-ESCROW-EARLY / -LATE authorized by the merchant.
  EscrowRefundMerchant { escrow: EscrowParams }
  /// OP-REFUND-ESCROW-THIRD: any party, before `cancelUntil`.
  EscrowRefundThird { escrow: EscrowParams }
  /// OP-RELEASE: any party, after `creditUntil`.
  Release { escrow: EscrowParams }
}

/// Fee values, as read from the settings UTxO or from the fallback values
/// (PARAM-TREASURY-ADDR, PARAM-RELEASE-FEE, PARAM-SWEEP-FEE). This is also the
/// layout of the settings datum's `current` field (OPEN-05).
pub type FeeSettings {
  treasury: Address,
  release_fee: Lovelace,
  sweep_fee: Lovelace,
}

/// Validator parameters, compiled into the script (PROTOCOL.md §3.1).
pub type Config {
  /// PARAM-SETTINGS-POLICY.
  settings_policy: PolicyId,
  /// PARAM-SETTINGS-ASSET.
  settings_asset: AssetName,
  /// PARAM-FALLBACK-TREASURY, PARAM-FALLBACK-RELEASE-FEE and
  /// PARAM-FALLBACK-SWEEP-FEE.
  fallback: FeeSettings,
}
