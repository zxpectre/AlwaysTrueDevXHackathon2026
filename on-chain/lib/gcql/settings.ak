//// Settings contract wiring (DEF-SETTINGS, OPEN-05).
////
//// The settings UTxO is managed with the Settings contract of contracts-library
//// v0.2.0. This module holds only what that contract leaves to its user: the
//// parameters of the validator and the shape check of the settings value. The
//// mint, propose, apply and close rules are the library's own
//// (`contracts_library/settings/reference`).
////
//// The fee ceiling (R-SET-05) is not checked here: `gcql` rejects settings fees
//// above the fallback values when it reads the settings UTxO, and any party can
//// then omit the settings UTxO (INV-08).

use cardano/address.{Credential}
use cardano/assets.{AssetName}
use cardano/transaction.{OutputReference}
use gcql/types.{FeeSettings}

/// Parameters of the `settings` validator.
pub type SettingsConfig {
  /// UTxO spent by the mint transaction; makes the settings asset unique.
  seed: OutputReference,
  /// Credential that must authorize `Propose`.
  propose_auth: Credential,
  /// Credential that must authorize the mint, `Apply` and `Close`.
  apply_auth: Credential,
  /// Minimum delay (ms) between a proposal's upper bound and its `next_apply`.
  apply_delay: Int,
  /// PARAM-SETTINGS-ASSET.
  token_name: AssetName,
}

/// True when `value` decodes as a `FeeSettings` (the layout `gcql` reads from
/// `SettingsDatum.current`). A value with any other shape makes the
/// transaction fail.
pub fn is_fee_settings(value: Data) -> Bool {
  expect _: FeeSettings = value
  True
}
