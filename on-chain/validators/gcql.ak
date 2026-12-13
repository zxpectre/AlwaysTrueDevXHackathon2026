//// The GCQL-2026 validator: a single Plutus V3 spending validator shared by
//// every instrument, successor and escrow (PROTOCOL.md). The logic lives in
//// `gcql/spend` so that tests run the exact same code.

use aiken/interval
use cardano/address.{Script}
use cardano/script_context.{Minting, ScriptContext, ScriptInfo, Withdrawing}
use cardano/transaction.{OutputReference, Transaction}
use gcql/address as gaddress
use gcql/spend as entry
use gcql/test_kit
use gcql/types.{Action, Config, RefundOwner}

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

// ## R-GEN-01

const r_gen_01_tx: Transaction =
  test_kit.tx(
    [test_kit.instrument_input(0, test_kit.ada(20_000_000))],
    [
      test_kit.instrument_output(
        gaddress.with_lock(test_kit.instrument(), test_kit.x2()),
        test_kit.ada(20_000_000),
      ),
    ],
    interval.everything,
  )

const r_gen_01_action: Action =
  RefundOwner { params: test_kit.instrument(), link: test_kit.x2() }

/// Control: the same transaction passes through the spend handler.
test r_gen_01_spend_purpose_succeeds() {
  gcql.spend(
    test_kit.config(),
    None,
    r_gen_01_action,
    test_kit.out_ref(0),
    r_gen_01_tx,
  )
}

fn other_purpose(info: ScriptInfo) -> Bool {
  let redeemer: Data = r_gen_01_action
  gcql.else(
    test_kit.config(),
    ScriptContext { transaction: r_gen_01_tx, redeemer, info },
  )
}

test r_gen_01_mint_purpose_fails() fail {
  other_purpose(Minting(test_kit.own_hash))
}

test r_gen_01_withdraw_purpose_fails() fail {
  other_purpose(Withdrawing(Script(test_kit.own_hash)))
}
