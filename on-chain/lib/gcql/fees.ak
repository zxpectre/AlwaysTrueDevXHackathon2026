//// Fee source: the settings UTxO or the compiled fallback values.
////
//// Implements DEF-FEE-SOURCE, R-SET-01 to R-SET-03, R-PAY-04 and R-PAY-05 for
//// the fee source's values, and these resolved open issues:
////
//// - OPEN-05: the settings UTxO is a contracts-library Settings UTxO. Its
////   inline `SettingsDatum.current` holds a `FeeSettings`, and a pending change
////   is a `next_apply` time.
//// - OPEN-08: settings fees above the fallback values make the transaction
////   fail.
//// - OPEN-12: a reference input "holds" the settings asset when it has any
////   positive quantity of it.
////
//// Only `OP-PAY` and `OP-REFUND-RESCUE` call this module (R-SET-04).

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/assets
use cardano/transaction.{InlineDatum, Input, ValidityRange}
use contracts_library/settings/types.{SettingsDatum} as settings
use gcql/address as gaddress
use gcql/protocol
use gcql/time
use gcql/types.{Config, FeeSettings}

/// DEF-FEE-SOURCE: the fee values for `OP-PAY` and `OP-REFUND-RESCUE`.
///
/// - No reference input holds the settings asset: the fallback values
///   (R-SET-02).
/// - Exactly one does: its `FeeSettings`, provided the validity range lies
///   entirely before or after any pending change (R-SET-03) and the fees do
///   not exceed the fallback values (OPEN-08).
/// - More than one does: the transaction fails (R-SET-01).
pub fn resolve(
  config: Config,
  reference_inputs: List<Input>,
  range: ValidityRange,
) -> FeeSettings {
  let holders = list.filter(
    reference_inputs,
    fn(input) {
      assets.quantity_of(
        input.output.value,
        config.settings_policy,
        config.settings_asset,
      ) > 0
    },
  )
  when holders is {
    [] -> config.fallback
    [settings_input] -> {
      expect InlineDatum(raw) = settings_input.output.datum
      expect datum: SettingsDatum = raw
      expect current: FeeSettings = datum.current
      expect outside_pending_change(range, datum.next_apply)
      expect and {
          current.release_fee <= config.fallback.release_fee,
          current.sweep_fee <= config.fallback.sweep_fee,
        }
      current
    }
    _ -> fail @"R-SET-01: more than one settings reference input"
  }
}

/// R-SET-03: with no pending change any range is accepted; with a change
/// pending at `t`, the range lies entirely before or entirely after `t`.
pub fn outside_pending_change(
  range: ValidityRange,
  next_apply: Option<Int>,
) -> Bool {
  when next_apply is {
    None -> True
    Some(t) -> time.is_before(range, t) || time.is_after(range, t)
  }
}

/// R-PAY-04 and R-PAY-05 applied to fee values: a well-formed treasury that
/// is not a protocol address, `release_fee >= PARAM-MIN-RELEASE-FEE` and
/// `sweep_fee >= 0`. `OP-REFUND-RESCUE` applies the same checks to its fee
/// source (OPEN-09, resolved).
pub fn is_valid(fees: FeeSettings, own_hash: ScriptHash) -> Bool {
  and {
    gaddress.is_well_formed(fees.treasury),
    !gaddress.is_protocol_address(fees.treasury, own_hash),
    fees.release_fee >= protocol.min_release_fee,
    fees.sweep_fee >= protocol.min_sweep_fee,
  }
}
