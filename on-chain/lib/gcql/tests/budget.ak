//// Execution budgets (R-OFF-02).
////
//// Every transaction and redeemer here is a compile-time constant, so the
//// `mem` and `cpu` that `aiken check` reports for a test are the validator's
//// own cost, without building fixtures.
////
//// - `budget_*` tests: the worst admitted case. The balance holds 10 policies ×
////   14 assets with 24-byte names, about 4.5 kB of value, close to
////   `maxValueSize` (5000 bytes). `amount` carries every token, so the redeemer
////   of `Pay` and of the escrow operations is at its largest.
//// - `typical_*` tests: an ADA-only balance with an ADA-only `amount`.

use aiken/collection/list
use aiken/interval
use aiken/primitive/bytearray
use cardano/assets.{Assets}
use cardano/transaction.{Transaction}
use gcql/address as gaddress
use gcql/test_kit.{
  ada, ada_amount, escrow, escrow_input, escrow_output, instrument,
  instrument_input, instrument_output, marked_output, merchant_addr, out_ref,
  pay_upper, run, signed, sweep_output, treasury_addr, until, wallet_input, x1,
  x2,
}
use gcql/types.{
  Action, AssetList, EscrowParams, EscrowRefundMerchant, EscrowRefundOwner,
  EscrowRefundThird, Pay, RefundOwner, RefundRescue, Release,
}

// ## Worst-case fixtures

const policies: Int = 10

const names_per_policy: Int = 14

/// `amount`: 10 ADA plus one unit of each of the 140 tokens, in canonical
/// (sorted) order.
fn heavy_amount() -> AssetList {
  let tokens = list.map(
    list.range(1, policies),
    fn(p) {
      Pair(
        bytearray.from_int_big_endian(p, 28),
        list.map(
          list.range(1, names_per_policy),
          fn(n) { Pair(bytearray.from_int_big_endian(n, 24), 1) },
        ),
      )
    },
  )
  [Pair("", [Pair("", 10_000_000)]), ..tokens]
}

fn heavy_tokens() -> Assets {
  assets.without_lovelace(assets.from_asset_list(heavy_amount()))
}

/// The escrow created by the worst-case `Pay`.
const heavy: EscrowParams = escrow(heavy_amount())

/// The worst-case balance: 20 ADA plus every token.
const heavy_balance: Assets = assets.merge(ada(20_000_000), heavy_tokens())

const late: transaction.ValidityRange =
  test_kit.range(heavy.cancel_until + 1, heavy.credit_until)

const heavy_pay_action: Action =
  Pay { params: instrument(), link: x1(), escrow: heavy }

const heavy_pay_tx: Transaction =
  test_kit.tx(
    [instrument_input(0, heavy_balance)],
    [escrow_output(heavy, heavy_balance)],
    until(pay_upper),
  )

const heavy_refund_owner_action: Action =
  RefundOwner { params: instrument(), link: x2() }

const heavy_refund_owner_tx: Transaction =
  test_kit.tx(
    [instrument_input(0, heavy_balance)],
    [instrument_output(gaddress.with_lock(instrument(), x2()), heavy_balance)],
    interval.everything,
  )

const heavy_rescue_action: Action =
  RefundRescue { params: instrument(), link: x1() }

const heavy_rescue_tx: Transaction =
  test_kit.tx(
    [instrument_input(0, heavy_balance)],
    [
      instrument_output(gaddress.with_lock(instrument(), x1()), heavy_balance),
      sweep_output(),
    ],
    interval.everything,
  )

const heavy_escrow_owner_action: Action =
  EscrowRefundOwner { escrow: heavy, link: x2() }

const heavy_escrow_owner_tx: Transaction =
  test_kit.tx(
    [escrow_input(0, heavy, heavy_balance)],
    [
      instrument_output(
        gaddress.with_lock(heavy.succ_params, x2()),
        heavy_balance,
      ),
      sweep_output(),
    ],
    late,
  )

const heavy_escrow_merchant_action: Action =
  EscrowRefundMerchant { escrow: heavy }

const heavy_escrow_merchant_tx: Transaction =
  signed(
    test_kit.tx(
      [escrow_input(0, heavy, heavy_balance)],
      [instrument_output(heavy.succ_params, heavy_balance), sweep_output()],
      late,
    ),
  )

const heavy_escrow_third_action: Action = EscrowRefundThird { escrow: heavy }

const heavy_escrow_third_tx: Transaction =
  test_kit.tx(
    [escrow_input(0, heavy, heavy_balance)],
    [instrument_output(heavy.succ_params, heavy_balance), sweep_output()],
    until(heavy.cancel_until),
  )

const heavy_release_action: Action = Release { escrow: heavy }

const heavy_release_tx: Transaction =
  test_kit.tx(
    [escrow_input(0, heavy, heavy_balance)],
    [
      instrument_output(heavy.succ_params, ada(10_000_000)),
      marked_output(
        merchant_addr(),
        assets.merge(ada(8_000_000), heavy_tokens()),
        out_ref(0),
      ),
      marked_output(
        treasury_addr(),
        ada(test_kit.fallback_release_fee),
        out_ref(0),
      ),
    ],
    test_kit.from(heavy.credit_until + 1),
  )

/// The worst case for the successor check of `Release`: the balance holds
/// two of each token and `amount` one, so the merchant and the successor
/// both hold all 140 tokens and their sum is merged asset by asset.
const split_balance: Assets = assets.merge(heavy_balance, heavy_tokens())

const heavy_release_split_tx: Transaction =
  test_kit.tx(
    [escrow_input(0, heavy, split_balance)],
    [
      instrument_output(
        heavy.succ_params,
        assets.merge(ada(10_000_000), heavy_tokens()),
      ),
      marked_output(
        merchant_addr(),
        assets.merge(ada(8_000_000), heavy_tokens()),
        out_ref(0),
      ),
      marked_output(
        treasury_addr(),
        ada(test_kit.fallback_release_fee),
        out_ref(0),
      ),
    ],
    test_kit.from(heavy.credit_until + 1),
  )

// ## Worst case

test budget_pay() {
  run(heavy_pay_action, heavy_pay_tx)
}

test budget_refund_owner() {
  run(heavy_refund_owner_action, heavy_refund_owner_tx)
}

test budget_refund_rescue() {
  run(heavy_rescue_action, heavy_rescue_tx)
}

test budget_escrow_refund_owner_late() {
  run(heavy_escrow_owner_action, heavy_escrow_owner_tx)
}

test budget_escrow_refund_merchant_late() {
  run(heavy_escrow_merchant_action, heavy_escrow_merchant_tx)
}

test budget_escrow_refund_third() {
  run(heavy_escrow_third_action, heavy_escrow_third_tx)
}

test budget_release() {
  run(heavy_release_action, heavy_release_tx)
}

test budget_release_split() {
  run(heavy_release_action, heavy_release_split_tx)
}

// ## Typical case: ADA only, with a wallet input paying the network fee

const typical: EscrowParams = escrow(ada_amount())

const typical_pay_action: Action =
  Pay { params: instrument(), link: x1(), escrow: typical }

const typical_pay_tx: Transaction =
  test_kit.tx(
    [instrument_input(0, ada(20_000_000)), wallet_input(0)],
    [escrow_output(typical, ada(20_000_000))],
    until(pay_upper),
  )

const typical_refund_owner_tx: Transaction =
  test_kit.tx(
    [instrument_input(0, ada(20_000_000)), wallet_input(0)],
    [instrument_output(gaddress.with_lock(instrument(), x2()), ada(20_000_000))],
    interval.everything,
  )

const typical_release_action: Action = Release { escrow: typical }

const typical_release_tx: Transaction =
  test_kit.tx(
    [escrow_input(0, typical, ada(20_000_000)), wallet_input(0)],
    [
      instrument_output(typical.succ_params, ada(10_000_000)),
      marked_output(merchant_addr(), ada(8_000_000), out_ref(0)),
      marked_output(
        treasury_addr(),
        ada(test_kit.fallback_release_fee),
        out_ref(0),
      ),
    ],
    test_kit.from(typical.credit_until + 1),
  )

test typical_pay() {
  run(typical_pay_action, typical_pay_tx)
}

test typical_refund_owner() {
  run(heavy_refund_owner_action, typical_refund_owner_tx)
}

test typical_release() {
  run(typical_release_action, typical_release_tx)
}
