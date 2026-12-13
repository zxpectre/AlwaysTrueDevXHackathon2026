//// The GCQL-2026 validator: a single Plutus V3 spending validator shared by
//// every instrument, successor and escrow (PROTOCOL.md). The logic lives in
//// `gcql/spend` so that tests run the exact same code.

use cardano/transaction.{OutputReference, Transaction}
use gcql/spend as entry
use gcql/types.{Action, Config}

validator gcql(config: Config) {
  // R-GEN-02: the datum of the spent output is ignored.
  spend(
    _datum: Option<Data>,
    action: Action,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    entry.validate(config, action, own_ref, tx)
  }

  // R-GEN-01: every purpose other than spend fails.
  else(_) {
    fail
  }
}
