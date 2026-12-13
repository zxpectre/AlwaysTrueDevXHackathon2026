//// Deployment checks (R-OFF-03).
////
//// Not used by the validator. A deployment applies a `Config` to the
//// validator; before presenting any address, that exact `Config` must pass
//// `is_valid_config`, so that the fallback values are the ones PROTOCOL.md
//// fixes and pass the rules `OP-PAY` applies to the fee source.

use aiken/crypto.{ScriptHash}
use gcql/fees
use gcql/protocol
use gcql/types.{Config}

/// `config` carries PARAM-FALLBACK-RELEASE-FEE and PARAM-FALLBACK-SWEEP-FEE,
/// and its fallback values pass R-PAY-04 and R-PAY-05 for the validator
/// `own_hash` (PARAM-FALLBACK-TREASURY: well formed, not a protocol address).
pub fn is_valid_config(config: Config, own_hash: ScriptHash) -> Bool {
  and {
    config.fallback.release_fee == protocol.fallback_release_fee,
    config.fallback.sweep_fee == protocol.fallback_sweep_fee,
    fees.is_valid(config.fallback, own_hash),
  }
}
