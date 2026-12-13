//// End-to-end tests, through the validator's spend logic, of the operations
//// that spend an escrow: OP-REFUND-ESCROW-EARLY, OP-REFUND-ESCROW-THIRD,
//// OP-REFUND-ESCROW-LATE and OP-RELEASE, plus R-INP-02.

use cardano/address.{Script}
use cardano/assets.{Assets}
use cardano/transaction.{Output, Transaction}
use gcql/address as gaddress
use gcql/test_kit.{
  ada, ada_amount, escrow, escrow_input, instrument_input, instrument_output,
  marked_output, merchant_addr, mixed_amount, out_ref, output, pay_upper, range,
  run, signed, sweep_output, treasury_addr, until, wallet_input, with_tokens, x1,
  x2, x3,
}
use gcql/types.{
  Action, AssetList, EscrowParams, EscrowRefundMerchant, EscrowRefundOwner,
  EscrowRefundThird, Release,
}

// ## Fixtures

const held: Int = 20_000_000

fn e() -> EscrowParams {
  escrow(ada_amount())
}

fn cancel_until() -> Int {
  e().cancel_until
}

fn credit_until() -> Int {
  e().credit_until
}

/// A validity range entirely before `cancelUntil`.
fn early() -> transaction.ValidityRange {
  until(cancel_until())
}

/// A validity range after `cancelUntil` and before `creditUntil`.
fn late() -> transaction.ValidityRange {
  range(cancel_until() + 1, credit_until())
}

/// A validity range after `creditUntil`.
fn after_credit() -> transaction.ValidityRange {
  test_kit.from(credit_until() + 1)
}

/// A refund transaction to the successor `succ`, plus `extra` outputs.
fn refund_tx(
  succ: types.InstrumentParams,
  extra: List<Output>,
  validity_range: transaction.ValidityRange,
) -> Transaction {
  test_kit.tx(
    [escrow_input(0, e(), ada(held)), wallet_input(0)],
    [instrument_output(succ, ada(held)), ..extra],
    validity_range,
  )
}

fn owner_successor() -> types.InstrumentParams {
  gaddress.with_lock(e().succ_params, x2())
}

fn owner() -> Action {
  EscrowRefundOwner { escrow: e(), link: x2() }
}

fn merchant() -> Action {
  EscrowRefundMerchant { escrow: e() }
}

// ## OP-REFUND-ESCROW-EARLY

test early_owner_refund_is_free() {
  run(owner(), refund_tx(owner_successor(), [], early()))
}

test early_owner_refund_rejects_depth_2_link() {
  !run(
    EscrowRefundOwner { escrow: e(), link: x3 },
    refund_tx(gaddress.with_lock(e().succ_params, x3), [], early()),
  )
}

test early_owner_refund_rejects_depth_0_link() {
  !run(
    EscrowRefundOwner { escrow: e(), link: x1() },
    refund_tx(gaddress.with_lock(e().succ_params, x1()), [], early()),
  )
}

test r_addr_05_owner_refund_rejects_succ_params_successor() {
  !run(owner(), refund_tx(e().succ_params, [], early()))
}

test early_merchant_refund_is_free() {
  run(merchant(), signed(refund_tx(e().succ_params, [], early())))
}

test early_merchant_refund_requires_signature() {
  !run(merchant(), refund_tx(e().succ_params, [], early()))
}

test early_merchant_refund_by_script_withdrawal() {
  let script_merchant = EscrowParams {
    ..e(),
    merchant_addr: test_kit.script_merchant_addr(),
  }
  let tx = test_kit.tx(
    [escrow_input(0, script_merchant, ada(held))],
    [instrument_output(script_merchant.succ_params, ada(held))],
    early(),
  )
  and {
    run(
      EscrowRefundMerchant { escrow: script_merchant },
      Transaction {
        ..tx,
        withdrawals: [Pair(Script(test_kit.merchant_script), 0)],
      },
    ),
    !run(EscrowRefundMerchant { escrow: script_merchant }, tx),
  }
}

test r_addr_05_merchant_refund_rejects_owner_successor() {
  !run(merchant(), signed(refund_tx(owner_successor(), [], early())))
}

test early_refund_requires_full_balance() {
  !run(
    owner(),
    test_kit.tx(
      [escrow_input(0, e(), ada(held))],
      [instrument_output(owner_successor(), ada(held - 1))],
      early(),
    ),
  )
}

test early_refund_boundary_upper_equals_cancel_until() {
  run(owner(), refund_tx(owner_successor(), [], until(cancel_until())))
}

test early_refund_rejects_open_range_without_late_conditions() {
  !run(owner(), refund_tx(owner_successor(), [], test_kit.from(0)))
}

// ## OP-REFUND-ESCROW-THIRD

fn third() -> Action {
  EscrowRefundThird { escrow: e() }
}

test third_party_refund_pays_sweep_fee() {
  run(third(), refund_tx(e().succ_params, [sweep_output()], early()))
}

test third_party_refund_requires_sweep_fee() {
  !run(third(), refund_tx(e().succ_params, [], early()))
}

test third_party_refund_requires_marker() {
  !run(
    third(),
    refund_tx(
      e().succ_params,
      [output(treasury_addr(), ada(test_kit.fallback_sweep_fee))],
      early(),
    ),
  )
}

test third_party_refund_rejects_late_range() {
  !run(third(), refund_tx(e().succ_params, [sweep_output()], late()))
}

test third_party_refund_rejects_straddling_range() {
  !run(
    third(),
    refund_tx(
      e().succ_params,
      [sweep_output()],
      range(cancel_until() - 1, cancel_until() + 1),
    ),
  )
}

test third_party_refund_with_zero_sweep_fee() {
  let free = EscrowParams { ..e(), sweep_fee: 0 }
  run(
    EscrowRefundThird { escrow: free },
    test_kit.tx(
      [escrow_input(0, free, ada(held))],
      [instrument_output(free.succ_params, ada(held))],
      early(),
    ),
  )
}

test third_party_refund_uses_recorded_fees_not_settings() {
  run(
    third(),
    Transaction {
      ..refund_tx(e().succ_params, [sweep_output()], early()),
      reference_inputs: [
        test_kit.settings_input(test_kit.settings_fees(), Some(cancel_until())),
      ],
    },
  )
}

// ## OP-REFUND-ESCROW-LATE

test late_owner_refund_pays_sweep_fee() {
  run(owner(), refund_tx(owner_successor(), [sweep_output()], late()))
}

test late_owner_refund_requires_sweep_fee() {
  !run(owner(), refund_tx(owner_successor(), [], late()))
}

test late_merchant_refund_pays_sweep_fee() {
  run(merchant(), signed(refund_tx(e().succ_params, [sweep_output()], late())))
}

test late_merchant_refund_requires_signature() {
  !run(merchant(), refund_tx(e().succ_params, [sweep_output()], late()))
}

test late_refund_rejects_range_reaching_credit_until() {
  !run(
    owner(),
    refund_tx(
      owner_successor(),
      [sweep_output()],
      range(cancel_until() + 1, credit_until() + 1),
    ),
  )
}

test late_refund_rejects_range_after_credit_until() {
  !run(owner(), refund_tx(owner_successor(), [sweep_output()], after_credit()))
}

test late_refund_rejects_lower_bound_equal_to_cancel_until() {
  !run(
    owner(),
    refund_tx(
      owner_successor(),
      [sweep_output()],
      range(cancel_until(), credit_until()),
    ),
  )
}

// ## OP-RELEASE

fn release_outputs(remainder: Int) -> List<Output> {
  let paid = [
    marked_output(merchant_addr(), ada(8_000_000), out_ref(0)),
    marked_output(
      treasury_addr(),
      ada(test_kit.fallback_release_fee),
      out_ref(0),
    ),
  ]
  if remainder > 0 {
    [instrument_output(e().succ_params, ada(remainder)), ..paid]
  } else {
    paid
  }
}

fn release_tx(holding: Int, outputs: List<Output>) -> Transaction {
  test_kit.tx(
    [escrow_input(0, e(), ada(holding)), wallet_input(0)],
    outputs,
    after_credit(),
  )
}

fn release() -> Action {
  Release { escrow: e() }
}

test release_with_remainder() {
  run(release(), release_tx(held, release_outputs(10_000_000)))
}

test release_without_remainder() {
  run(release(), release_tx(10_000_000, release_outputs(0)))
}

test inv_06_release_rejects_successor_for_empty_remainder() {
  !run(
    release(),
    release_tx(
      10_000_000,
      [instrument_output(e().succ_params, ada(1_000_000)), ..release_outputs(0)],
    ),
  )
}

test release_rejects_short_remainder() {
  !run(release(), release_tx(held, release_outputs(9_999_999)))
}

test release_rejects_before_credit_until() {
  !run(
    release(),
    Transaction {
      ..release_tx(held, release_outputs(10_000_000)),
      validity_range: late(),
    },
  )
}

test release_rejects_lower_bound_equal_to_credit_until() {
  !run(
    release(),
    Transaction {
      ..release_tx(held, release_outputs(10_000_000)),
      validity_range: test_kit.from(credit_until()),
    },
  )
}

test release_rejects_short_merchant_payment() {
  !run(
    release(),
    release_tx(
      held,
      [
        instrument_output(e().succ_params, ada(10_000_000)),
        marked_output(merchant_addr(), ada(7_999_999), out_ref(0)),
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_release_fee),
          out_ref(0),
        ),
      ],
    ),
  )
}

test release_rejects_missing_treasury_payment() {
  !run(
    release(),
    release_tx(
      held,
      [
        instrument_output(e().succ_params, ada(10_000_000)),
        marked_output(merchant_addr(), ada(8_000_000), out_ref(0)),
      ],
    ),
  )
}

test r_out_04_release_requires_marker_on_merchant_output() {
  !run(
    release(),
    release_tx(
      held,
      [
        instrument_output(e().succ_params, ada(10_000_000)),
        output(merchant_addr(), ada(8_000_000)),
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_release_fee),
          out_ref(0),
        ),
      ],
    ),
  )
}

test release_multi_asset() {
  let m = escrow(mixed_amount())
  let holding = with_tokens(ada(held), 5)
  run(
    Release { escrow: m },
    test_kit.tx(
      [escrow_input(0, m, holding)],
      [
        instrument_output(m.succ_params, ada(10_000_000)),
        marked_output(
          merchant_addr(),
          with_tokens(ada(8_000_000), 5),
          out_ref(0),
        ),
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_release_fee),
          out_ref(0),
        ),
      ],
      after_credit(),
    ),
  )
}

test inv_04_release_rejects_extra_token_to_merchant() {
  let m = escrow(mixed_amount())
  let holding = with_tokens(ada(held), 6)
  !run(
    Release { escrow: m },
    test_kit.tx(
      [escrow_input(0, m, holding)],
      [
        instrument_output(m.succ_params, with_tokens(ada(10_000_000), 0)),
        marked_output(
          merchant_addr(),
          with_tokens(ada(8_000_000), 6),
          out_ref(0),
        ),
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_release_fee),
          out_ref(0),
        ),
      ],
      after_credit(),
    ),
  )
}

// ## Canonical `E.amount` (OPEN-01)
//
// An escrow can only come from `Pay` with a canonical `E.amount`, but anyone
// can send funds to any escrow address. `Release` must reject a malformed
// `E.amount` even when the outputs would match it.

const tok: ByteArray = test_kit.token_policy

/// Releases an escrow owing `amount`, holding `ada(held)` plus `tokens`, with
/// the merchant output carrying 8 ADA plus `tokens` and the remainder to the
/// successor.
fn release_amount(amount: AssetList, tokens: Assets) -> Bool {
  let m = EscrowParams { ..e(), amount }
  run(
    Release { escrow: m },
    test_kit.tx(
      [escrow_input(0, m, assets.merge(ada(held), tokens))],
      [
        instrument_output(m.succ_params, ada(10_000_000)),
        marked_output(
          merchant_addr(),
          assets.merge(ada(8_000_000), tokens),
          out_ref(0),
        ),
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_release_fee),
          out_ref(0),
        ),
      ],
      after_credit(),
    ),
  )
}

fn two_tokens() -> Assets {
  assets.from_asset_list([Pair(tok, [Pair("a", 1), Pair("b", 1)])])
}

fn two_policies() -> Assets {
  assets.from_asset_list(
    [Pair(tok, [Pair("a", 1)]), Pair(#"ff", [Pair("b", 1)])],
  )
}

test release_canonical_amount_sanity() {
  and {
    release_amount(
      [
        Pair("", [Pair("", 10_000_000)]),
        Pair(tok, [Pair("a", 1), Pair("b", 1)]),
      ],
      two_tokens(),
    ),
    release_amount(
      [
        Pair("", [Pair("", 10_000_000)]), Pair(tok, [Pair("a", 1)]),
        Pair(#"ff", [Pair("b", 1)]),
      ],
      two_policies(),
    ),
  }
}

test release_rejects_non_canonical_amount() {
  and {
    // Unsorted asset names.
    !release_amount(
      [
        Pair("", [Pair("", 10_000_000)]),
        Pair(tok, [Pair("b", 1), Pair("a", 1)]),
      ],
      two_tokens(),
    ),
    // Unsorted policies.
    !release_amount(
      [
        Pair("", [Pair("", 10_000_000)]), Pair(#"ff", [Pair("b", 1)]),
        Pair(tok, [Pair("a", 1)]),
      ],
      two_policies(),
    ),
    // ADA after the other policies.
    !release_amount(
      [
        Pair(tok, [Pair("a", 1), Pair("b", 1)]),
        Pair("", [Pair("", 10_000_000)]),
      ],
      two_tokens(),
    ),
    // Repeated policy.
    !release_amount(
      [
        Pair("", [Pair("", 10_000_000)]), Pair(tok, [Pair("a", 1)]),
        Pair(tok, [Pair("b", 1)]),
      ],
      two_tokens(),
    ),
    // Zero quantities.
    !release_amount(
      [
        Pair("", [Pair("", 10_000_000)]),
        Pair(tok, [Pair("a", 1), Pair("b", 0)]),
      ],
      assets.from_asset_list([Pair(tok, [Pair("a", 1)])]),
    ),
    !release_amount(
      [Pair("", [Pair("", 0)]), Pair(tok, [Pair("a", 1), Pair("b", 1)])],
      two_tokens(),
    ),
    // A policy with no assets.
    !release_amount(
      [Pair("", [Pair("", 10_000_000)]), Pair(tok, [])],
      assets.zero,
    ),
  }
}

// ## R-INP-02 and mixed inputs

test r_inp_02_rejects_two_inputs_of_one_escrow() {
  !run(
    owner(),
    test_kit.tx(
      [
        escrow_input(0, e(), ada(10_000_000)),
        escrow_input(1, e(), ada(10_000_000)),
      ],
      [instrument_output(owner_successor(), ada(held))],
      early(),
    ),
  )
}

test r_inp_01_rejects_escrow_with_instrument() {
  !run(
    owner(),
    test_kit.tx(
      [escrow_input(0, e(), ada(held)), instrument_input(1, ada(1_000_000))],
      [instrument_output(owner_successor(), ada(held + 1_000_000))],
      early(),
    ),
  )
}

test r_gen_03_rejects_escrow_spent_as_instrument() {
  !run(
    types.RefundOwner { params: e().succ_params, link: x3 },
    refund_tx(gaddress.with_lock(e().succ_params, x3), [], early()),
  )
}

test r_out_01_refund_rejects_second_protocol_output() {
  !run(
    owner(),
    refund_tx(
      owner_successor(),
      [instrument_output(e().succ_params, ada(1_000_000))],
      early(),
    ),
  )
}

test pay_upper_is_used_by_fixture() {
  e().cancel_until == pay_upper + test_kit.cancel_window
}
