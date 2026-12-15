//// End-to-end tests, through the validator's spend logic, of the operations
//// that spend an instrument or successor: OP-PAY, OP-REFUND-OWNER and
//// OP-REFUND-RESCUE, plus R-GEN-03 and the multi-input rules.

use aiken/interval
use cardano/address.{Address, Inline, Pointer, VerificationKey}
use cardano/assets
use cardano/transaction.{InlineDatum, Output, Transaction}
use gcql/address as gaddress
use gcql/spend
use gcql/test_kit.{
  ada, ada_amount, config, escrow, escrow_output, instrument, instrument_input,
  instrument_output, marked_output, mixed_amount, other_key, out_ref, output,
  own_hash, pay_upper, run, settings_fees, settings_input,
  settings_treasury_addr, treasury_addr, until, wallet_input, with_tokens, x0,
  x1, x2,
}
use gcql/types.{
  EscrowParams, FeeSettings, InstrumentParams, Pay, RefundOwner, RefundRescue,
}

// ## Helpers

const balance_ada: Int = 20_000_000

/// A valid ADA-only `Pay` of 10 ADA from a 20 ADA instrument.
fn pay_tx(e: EscrowParams) -> Transaction {
  test_kit.tx(
    [instrument_input(0, ada(balance_ada)), wallet_input(0)],
    [escrow_output(e, ada(balance_ada))],
    until(pay_upper),
  )
}

fn pay(e: EscrowParams) -> types.Action {
  Pay { params: instrument(), link: x1(), escrow: e }
}

// ## OP-PAY: happy paths

test op_pay_ada_only() {
  let e = escrow(ada_amount())
  run(pay(e), pay_tx(e))
}

test op_pay_multi_asset() {
  let e = escrow(mixed_amount())
  let holding = with_tokens(ada(balance_ada), 5)
  run(
    pay(e),
    test_kit.tx(
      [instrument_input(0, holding)],
      [escrow_output(e, holding)],
      until(pay_upper),
    ),
  )
}

/// R-PAY-01 with OPEN-01: `Pay` only records a canonical `E.amount`, even
/// when every asset of a malformed one is within the balance.
test op_pay_rejects_non_canonical_amount() {
  let tok = test_kit.token_policy
  let holding = assets.merge(
    ada(balance_ada),
    assets.from_asset_list([Pair(tok, [Pair("a", 1), Pair("b", 1)])]),
  )
  let pays = fn(amount) {
    let e = escrow(amount)
    run(
      pay(e),
      test_kit.tx(
        [instrument_input(0, holding)],
        [escrow_output(e, holding)],
        until(pay_upper),
      ),
    )
  }
  and {
    pays(
      [
        Pair("", [Pair("", 10_000_000)]),
        Pair(tok, [Pair("a", 1), Pair("b", 1)]),
      ],
    ),
    !pays(
      [
        Pair("", [Pair("", 10_000_000)]),
        Pair(tok, [Pair("b", 1), Pair("a", 1)]),
      ],
    ),
    !pays(
      [
        Pair(tok, [Pair("a", 1), Pair("b", 1)]),
        Pair("", [Pair("", 10_000_000)]),
      ],
    ),
    !pays(
      [
        Pair("", [Pair("", 10_000_000)]),
        Pair(tok, [Pair("a", 1), Pair("a", 1)]),
      ],
    ),
    !pays(
      [
        Pair("", [Pair("", 10_000_000)]), Pair(tok, [Pair("a", 1)]),
        Pair(tok, [Pair("b", 1)]),
      ],
    ),
    !pays(
      [
        Pair("", [Pair("", 10_000_000)]),
        Pair(tok, [Pair("a", 1), Pair("b", 0)]),
      ],
    ),
    !pays([Pair("", [Pair("", 10_000_000)]), Pair(tok, [])]),
  }
}

test op_pay_escrow_may_hold_more_ada() {
  let e = escrow(ada_amount())
  run(
    pay(e),
    test_kit.tx(
      [instrument_input(0, ada(balance_ada))],
      [escrow_output(e, ada(balance_ada + 1_500_000))],
      until(pay_upper),
    ),
  )
}

test op_pay_with_settings() {
  let fees = settings_fees()
  let e = EscrowParams {
    ..escrow(ada_amount()),
    treasury_addr: fees.treasury,
    release_fee: fees.release_fee,
    sweep_fee: fees.sweep_fee,
  }
  run(
    pay(e),
    Transaction { ..pay_tx(e), reference_inputs: [settings_input(fees, None)] },
  )
}

test op_pay_amount_may_equal_balance() {
  let e = escrow([Pair("", [Pair("", balance_ada)])])
  run(pay(e), pay_tx(e))
}

test op_pay_two_utxos_of_one_instrument() {
  let e = escrow(ada_amount())
  run(
    pay(e),
    test_kit.tx(
      [
        instrument_input(0, ada(10_000_000)),
        instrument_input(1, ada(10_000_000)),
      ],
      [escrow_output(e, ada(balance_ada))],
      until(pay_upper),
    ),
  )
}

// ## OP-PAY: authorization and time

test op_pay_rejects_depth_2_link() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    succ_params: gaddress.with_lock(instrument(), x2()),
  }
  !run(Pay { params: instrument(), link: x2(), escrow: e }, pay_tx(e))
}

test op_pay_rejects_lock_as_link() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    succ_params: gaddress.with_lock(instrument(), x0()),
  }
  !run(Pay { params: instrument(), link: x0(), escrow: e }, pay_tx(e))
}

test op_pay_requires_finite_upper_bound() fail {
  let e = escrow(ada_amount())
  run(pay(e), Transaction { ..pay_tx(e), validity_range: interval.everything })
}

test op_pay_rejects_wrong_cancel_until() {
  let e = EscrowParams { ..escrow(ada_amount()), cancel_until: pay_upper }
  !run(pay(e), pay_tx(e))
}

test op_pay_rejects_wrong_credit_until() {
  let e = EscrowParams { ..escrow(ada_amount()), credit_until: pay_upper + 1 }
  !run(pay(e), pay_tx(e))
}

test op_pay_upper_bound_must_match_escrow() {
  let e = escrow(ada_amount())
  !run(
    pay(e),
    Transaction { ..pay_tx(e), validity_range: until(pay_upper + 1) },
  )
}

test op_pay_rejects_wrong_successor() {
  let e = EscrowParams { ..escrow(ada_amount()), succ_params: instrument() }
  !run(pay(e), pay_tx(e))
}

test r_time_03_rejects_cancel_window_not_below_credit_window() {
  let params = InstrumentParams { ..instrument(), cancel_window: 7_200_000 }
  let e = EscrowParams {
    ..escrow(ada_amount()),
    cancel_until: pay_upper + 7_200_000,
    succ_params: gaddress.with_lock(params, x1()),
  }
  let tx = test_kit.tx(
    [test_kit.protocol_input(0, types.Instrument(params), ada(balance_ada))],
    [escrow_output(e, ada(balance_ada))],
    until(pay_upper),
  )
  !run(Pay { params, link: x1(), escrow: e }, tx)
}

test r_time_03_rejects_negative_cancel_window() {
  let params = InstrumentParams { ..instrument(), cancel_window: -1 }
  let e = EscrowParams {
    ..escrow(ada_amount()),
    cancel_until: pay_upper - 1,
    succ_params: gaddress.with_lock(params, x1()),
  }
  let tx = test_kit.tx(
    [test_kit.protocol_input(0, types.Instrument(params), ada(balance_ada))],
    [escrow_output(e, ada(balance_ada))],
    until(pay_upper),
  )
  !run(Pay { params, link: x1(), escrow: e }, tx)
}

// ## OP-PAY: fee source (R-PAY-03, R-SET-01..03)

test r_pay_03_rejects_zero_release_fee() {
  let e = EscrowParams { ..escrow(ada_amount()), release_fee: 0 }
  !run(pay(e), pay_tx(e))
}

test r_pay_03_rejects_own_treasury() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    treasury_addr: address.from_verification_key(other_key),
  }
  !run(pay(e), pay_tx(e))
}

test r_pay_03_rejects_fallback_fees_when_settings_present() {
  let e = escrow(ada_amount())
  !run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      reference_inputs: [settings_input(settings_fees(), None)],
    },
  )
}

test r_set_01_rejects_two_settings_inputs() fail {
  let fees = settings_fees()
  let e = EscrowParams {
    ..escrow(ada_amount()),
    treasury_addr: fees.treasury,
    release_fee: fees.release_fee,
    sweep_fee: fees.sweep_fee,
  }
  let s = settings_input(fees, None)
  run(pay(e), Transaction { ..pay_tx(e), reference_inputs: [s, s] })
}

test r_set_03_rejects_pay_straddling_pending_change() fail {
  let fees = settings_fees()
  let e = EscrowParams {
    ..escrow(ada_amount()),
    treasury_addr: fees.treasury,
    release_fee: fees.release_fee,
    sweep_fee: fees.sweep_fee,
  }
  run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      reference_inputs: [settings_input(fees, Some(pay_upper - 1))],
      validity_range: test_kit.range(pay_upper - 10, pay_upper),
    },
  )
}

// ## OP-PAY: recorded values (R-PAY-01, 02, 04..07)

test r_pay_01_rejects_amount_above_balance() {
  let e = escrow([Pair("", [Pair("", balance_ada + 1)])])
  !run(pay(e), pay_tx(e))
}

test r_pay_01_rejects_negative_amount() {
  let e = escrow(
    [
      Pair("", [Pair("", 10_000_000)]),
      Pair(test_kit.token_policy, [Pair("tok", -1)]),
    ],
  )
  !run(pay(e), pay_tx(e))
}

test r_pay_01_rejects_token_not_in_balance() {
  let e = escrow(mixed_amount())
  !run(pay(e), pay_tx(e))
}

test r_pay_02_rejects_pointer_merchant() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    merchant_addr: Address {
      payment_credential: VerificationKey(test_kit.merchant_key),
      stake_credential: Some(
        Pointer { slot_number: 1, transaction_index: 1, certificate_index: 1 },
      ),
    },
  }
  !run(pay(e), pay_tx(e))
}

test r_pay_02_accepts_staked_merchant() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    merchant_addr: test_kit.staked_merchant_addr(),
  }
  run(pay(e), pay_tx(e))
}

/// R-PAY-05: a protocol address without a stake part can never be spent
/// (R-GEN-03), so it is rejected as merchant.
test r_pay_05_rejects_merchant_at_protocol_address() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    merchant_addr: address.from_script(own_hash),
  }
  !run(pay(e), pay_tx(e))
}

/// R-PAY-05: a protocol address with a key stake part can never be spent
/// either.
test r_pay_05_rejects_merchant_at_protocol_address_with_key_stake() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    merchant_addr: Address {
      payment_credential: address.Script(own_hash),
      stake_credential: Some(Inline(VerificationKey(other_key))),
    },
  }
  !run(pay(e), pay_tx(e))
}

/// R-PAY-05: a card (a protocol address committing to instrument
/// parameters) is accepted as merchant.
test r_pay_05_accepts_merchant_at_card() {
  let card = InstrumentParams { ..instrument(), lock: x0() }
  let e = EscrowParams {
    ..escrow(ada_amount()),
    merchant_addr: gaddress.instrument_address(own_hash, card),
  }
  run(pay(e), pay_tx(e))
}

test r_pay_06_rejects_shared_payment_credential() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    merchant_addr: Address {
      payment_credential: treasury_addr().payment_credential,
      stake_credential: Some(Inline(VerificationKey(other_key))),
    },
  }
  !run(pay(e), pay_tx(e))
}

test r_pay_07_rejects_amount_equal_to_release_fee() {
  let e = escrow([Pair("", [Pair("", test_kit.fallback_release_fee)])])
  !run(pay(e), pay_tx(e))
}

test r_pay_07_rejects_ada_below_release_fee_with_tokens() {
  let e = escrow(
    [
      Pair("", [Pair("", 1_000_000)]),
      Pair(test_kit.token_policy, [Pair("tok", 5)]),
    ],
  )
  let holding = with_tokens(ada(balance_ada), 5)
  !run(
    pay(e),
    test_kit.tx(
      [instrument_input(0, holding)],
      [escrow_output(e, holding)],
      until(pay_upper),
    ),
  )
}

test r_pay_07_accepts_tokens_with_ada_equal_to_fee() {
  let e = escrow(
    [
      Pair("", [Pair("", test_kit.fallback_release_fee)]),
      Pair(test_kit.token_policy, [Pair("tok", 5)]),
    ],
  )
  let holding = with_tokens(ada(balance_ada), 5)
  run(
    pay(e),
    test_kit.tx(
      [instrument_input(0, holding)],
      [escrow_output(e, holding)],
      until(pay_upper),
    ),
  )
}

// ## OP-PAY: outputs (R-OUT-01..03)

test op_pay_rejects_missing_escrow_output() {
  let e = escrow(ada_amount())
  !run(pay(e), Transaction { ..pay_tx(e), outputs: [] })
}

test op_pay_rejects_escrow_short_of_ada() {
  let e = escrow(ada_amount())
  !run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      outputs: [escrow_output(e, ada(balance_ada - 1))],
    },
  )
}

test op_pay_rejects_escrow_missing_token() {
  let e = escrow(mixed_amount())
  let holding = with_tokens(ada(balance_ada), 5)
  !run(
    pay(e),
    test_kit.tx(
      [instrument_input(0, holding)],
      [escrow_output(e, with_tokens(ada(balance_ada), 4))],
      until(pay_upper),
    ),
  )
}

test op_pay_rejects_extra_token_in_escrow() {
  let e = escrow(ada_amount())
  !run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      outputs: [escrow_output(e, with_tokens(ada(balance_ada), 1))],
    },
  )
}

test r_out_01_rejects_second_protocol_output() {
  let e = escrow(ada_amount())
  !run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      outputs: [
        escrow_output(e, ada(balance_ada)),
        instrument_output(instrument(), ada(2_000_000)),
      ],
    },
  )
}

test r_out_02_rejects_datum_on_escrow_output() {
  let e = escrow(ada_amount())
  let out = escrow_output(e, ada(balance_ada))
  !run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      outputs: [Output { ..out, datum: InlineDatum(0) }],
    },
  )
}

test r_out_02_rejects_reference_script_on_escrow_output() {
  let e = escrow(ada_amount())
  let out = escrow_output(e, ada(balance_ada))
  !run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      outputs: [Output { ..out, reference_script: Some(own_hash) }],
    },
  )
}

test op_pay_rejects_escrow_at_wrong_address() {
  let e = escrow(ada_amount())
  let other = EscrowParams { ..e, sweep_fee: 0 }
  !run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      outputs: [escrow_output(other, ada(balance_ada))],
    },
  )
}

// ## R-GEN-03, R-INP-01

test r_gen_03_rejects_params_not_committed_by_input() {
  let e = escrow(ada_amount())
  let other = InstrumentParams { ..instrument(), ver: 2 }
  !run(Pay { params: other, link: x1(), escrow: e }, pay_tx(e))
}

test r_inp_01_rejects_second_instrument() {
  let e = escrow(ada_amount())
  let other = InstrumentParams { ..instrument(), ver: 2 }
  !run(
    pay(e),
    test_kit.tx(
      [
        instrument_input(0, ada(balance_ada)),
        test_kit.protocol_input(1, types.Instrument(other), ada(1_000_000)),
      ],
      [escrow_output(e, ada(balance_ada + 1_000_000))],
      until(pay_upper),
    ),
  )
}

test non_marker_input_defers_to_marker() {
  let e = escrow(ada_amount())
  let tx = test_kit.tx(
    [instrument_input(0, ada(10_000_000)), instrument_input(1, ada(10_000_000))],
    [],
    until(pay_upper),
  )
  // The run for input 1 only checks R-GEN-03 and R-INP-01; input 0 (the
  // marker) carries the full check, which fails here for lack of outputs.
  and {
    spend.validate(config(), pay(e), out_ref(1), tx),
    !run(pay(e), tx),
  }
}

test non_marker_input_still_checks_its_commitment() {
  let e = escrow(ada_amount())
  let other = InstrumentParams { ..instrument(), ver: 2 }
  let tx = test_kit.tx(
    [instrument_input(0, ada(10_000_000)), instrument_input(1, ada(10_000_000))],
    [escrow_output(e, ada(balance_ada))],
    until(pay_upper),
  )
  !spend.validate(
    config(),
    Pay { params: other, link: x1(), escrow: e },
    out_ref(1),
    tx,
  )
}

// ## OP-REFUND-OWNER

fn refund_owner_tx(successor_lock: ByteArray, holding: Int) -> Transaction {
  test_kit.tx(
    [instrument_input(0, ada(balance_ada)), wallet_input(0)],
    [
      instrument_output(
        gaddress.with_lock(instrument(), successor_lock),
        ada(holding),
      ),
    ],
    interval.everything,
  )
}

test op_refund_owner() {
  run(
    RefundOwner { params: instrument(), link: x2() },
    refund_owner_tx(x2(), balance_ada),
  )
}

test op_refund_owner_rejects_depth_1() {
  !run(
    RefundOwner { params: instrument(), link: x1() },
    refund_owner_tx(x1(), balance_ada),
  )
}

test op_refund_owner_requires_full_balance() {
  !run(
    RefundOwner { params: instrument(), link: x2() },
    refund_owner_tx(x2(), balance_ada - 1),
  )
}

test op_refund_owner_rejects_other_successor() {
  !run(
    RefundOwner { params: instrument(), link: x2() },
    refund_owner_tx(x1(), balance_ada),
  )
}

test op_refund_owner_needs_no_settings_or_window() {
  run(
    RefundOwner { params: instrument(), link: x2() },
    Transaction {
      ..refund_owner_tx(x2(), balance_ada),
      reference_inputs: [settings_input(settings_fees(), Some(5))],
    },
  )
}

// ## OP-REFUND-RESCUE

fn rescue_tx(extra: List<Output>) -> Transaction {
  test_kit.tx(
    [instrument_input(0, ada(balance_ada)), wallet_input(0)],
    [
      instrument_output(
        gaddress.with_lock(instrument(), x1()),
        ada(balance_ada),
      ),
      ..extra
    ],
    interval.everything,
  )
}

fn rescue() -> types.Action {
  RefundRescue { params: instrument(), link: x1() }
}

test op_refund_rescue_pays_fallback_sweep_fee() {
  run(
    rescue(),
    rescue_tx(
      [
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_sweep_fee),
          out_ref(0),
        ),
      ],
    ),
  )
}

test op_refund_rescue_pays_settings_sweep_fee() {
  let fees = settings_fees()
  run(
    rescue(),
    Transaction {
      ..rescue_tx(
        [
          marked_output(
            settings_treasury_addr(),
            ada(fees.sweep_fee),
            out_ref(0),
          ),
        ],
      ),
      reference_inputs: [settings_input(fees, None)],
    },
  )
}

test op_refund_rescue_rejects_missing_sweep_fee() {
  !run(rescue(), rescue_tx([]))
}

test op_refund_rescue_rejects_short_sweep_fee() {
  !run(
    rescue(),
    rescue_tx(
      [
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_sweep_fee - 1),
          out_ref(0),
        ),
      ],
    ),
  )
}

test r_out_04_rescue_requires_marker() {
  !run(
    rescue(),
    rescue_tx([output(treasury_addr(), ada(test_kit.fallback_sweep_fee))]),
  )
}

test r_out_04_rescue_rejects_foreign_marker() {
  !run(
    rescue(),
    rescue_tx(
      [
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_sweep_fee),
          out_ref(9),
        ),
      ],
    ),
  )
}

test op_refund_rescue_rejects_depth_2() {
  !run(
    RefundRescue { params: instrument(), link: x2() },
    test_kit.tx(
      [instrument_input(0, ada(balance_ada))],
      [
        instrument_output(
          gaddress.with_lock(instrument(), x2()),
          ada(balance_ada),
        ),
        marked_output(
          treasury_addr(),
          ada(test_kit.fallback_sweep_fee),
          out_ref(0),
        ),
      ],
      interval.everything,
    ),
  )
}

test open_11_rescue_with_zero_sweep_fee_needs_no_treasury_output() {
  let fees = FeeSettings { ..settings_fees(), sweep_fee: 0 }
  run(
    rescue(),
    Transaction {
      ..rescue_tx([]),
      reference_inputs: [settings_input(fees, None)],
    },
  )
}

test open_09_rescue_rejects_invalid_settings_fees() {
  let fees = FeeSettings { ..settings_fees(), release_fee: 0 }
  !run(
    rescue(),
    Transaction {
      ..rescue_tx(
        [
          marked_output(
            settings_treasury_addr(),
            ada(fees.sweep_fee),
            out_ref(0),
          ),
        ],
      ),
      reference_inputs: [settings_input(fees, None)],
    },
  )
}

// ## Positive controls for the `fail` tests above

/// Control for `op_pay_requires_finite_upper_bound`: the same transaction
/// with a finite upper bound passes.
test op_pay_requires_finite_upper_bound_control() {
  let e = escrow(ada_amount())
  run(pay(e), pay_tx(e))
}

/// Control for `r_set_01_rejects_two_settings_inputs`: one settings input.
test r_set_01_one_settings_input_control() {
  let fees = settings_fees()
  let e = EscrowParams {
    ..escrow(ada_amount()),
    treasury_addr: fees.treasury,
    release_fee: fees.release_fee,
    sweep_fee: fees.sweep_fee,
  }
  let s = settings_input(fees, None)
  run(pay(e), Transaction { ..pay_tx(e), reference_inputs: [s] })
}

/// Control for `r_set_03_rejects_pay_straddling_pending_change`: the same
/// pending change, with the range entirely after it.
test r_set_03_range_after_pending_change_control() {
  let fees = settings_fees()
  let e = EscrowParams {
    ..escrow(ada_amount()),
    treasury_addr: fees.treasury,
    release_fee: fees.release_fee,
    sweep_fee: fees.sweep_fee,
  }
  run(
    pay(e),
    Transaction {
      ..pay_tx(e),
      reference_inputs: [settings_input(fees, Some(pay_upper - 11))],
      validity_range: test_kit.range(pay_upper - 10, pay_upper),
    },
  )
}
