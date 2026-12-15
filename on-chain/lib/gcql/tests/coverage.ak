//// End-to-end tests for rules that the operation test modules do not cover on
//// every path: R-GEN-02, R-OUT-01, R-OUT-02, R-OUT-04, R-ADDR-05, R-SET-01,
//// R-SET-03, R-SET-04, R-SET-05, R-PAY-04, R-PAY-05, R-INP-01, R-INP-03,
//// R-AUTH-01 and INV-09, plus the deployment check of R-OFF-03.
////
//// Every rejection is paired with a positive control on the same fixture, so
//// a broken fixture cannot make a rejection pass vacuously. A `fail` test is
//// paired with a separate test that runs the same builder without the fault.

use aiken/interval
use cardano/address.{Address, Pointer}
use cardano/transaction.{DatumHash, InlineDatum, Input, Output, Transaction}
use gcql/address as gaddress
use gcql/deployment
use gcql/spend
use gcql/test_kit.{
  ada, ada_amount, config, escrow, escrow_input, escrow_output, instrument,
  instrument_input, instrument_output, marked_output, merchant_addr, out_ref,
  output, own_hash, pay_upper, range, run, settings_fees, settings_input,
  settings_treasury_addr, signed, sweep_output, treasury_addr, until,
  wallet_input, x1, x2,
}
use gcql/types.{
  Action, Config, EscrowParams, EscrowRefundMerchant, EscrowRefundOwner,
  EscrowRefundThird, FeeSettings, InstrumentParams, Pay, RefundOwner,
  RefundRescue, Release,
}

// ## Fixtures

const held: Int = 20_000_000

/// An output that breaks R-OUT-02 with a datum.
fn with_datum(o: Output) -> Output {
  Output { ..o, datum: InlineDatum(0) }
}

/// An output that breaks R-OUT-02 with a reference script.
fn with_reference_script(o: Output) -> Output {
  Output { ..o, reference_script: Some(own_hash) }
}

/// A script input at an instrument address other than `instrument()`.
fn foreign_instrument_input(index: Int) -> Input {
  test_kit.protocol_input(
    index,
    types.Instrument(InstrumentParams { ..instrument(), ver: 2 }),
    ada(1_000_000),
  )
}

/// A spent input carrying an inline datum, which R-GEN-02 ignores.
fn with_input_datum(input: Input) -> Input {
  Input { ..input, output: Output { ..input.output, datum: InlineDatum(42) } }
}

// ### OP-REFUND-OWNER

fn refund_owner() -> Action {
  RefundOwner { params: instrument(), link: x2() }
}

fn refund_owner_successor() -> Output {
  instrument_output(gaddress.with_lock(instrument(), x2()), ada(held))
}

fn refund_owner_tx(inputs: List<Input>, outputs: List<Output>) -> Transaction {
  test_kit.tx(inputs, outputs, interval.everything)
}

// ### OP-REFUND-RESCUE

fn rescue() -> Action {
  RefundRescue { params: instrument(), link: x1() }
}

fn rescue_successor() -> Output {
  instrument_output(gaddress.with_lock(instrument(), x1()), ada(held))
}

fn rescue_tx(
  outputs: List<Output>,
  reference_inputs: List<Input>,
  validity_range: transaction.ValidityRange,
) -> Transaction {
  Transaction {
    ..test_kit.tx(
      [instrument_input(0, ada(held)), wallet_input(0)],
      outputs,
      validity_range,
    ),
    reference_inputs,
  }
}

/// The sweep output a rescue owes when the fee source is `settings_fees()`.
fn settings_sweep_output() -> Output {
  marked_output(
    settings_treasury_addr(),
    ada(settings_fees().sweep_fee),
    out_ref(0),
  )
}

// ### OP-PAY with settings

/// A `Pay` of 10 ADA that records `fees` and reads them from one settings
/// reference input.
fn settings_pay(fees: FeeSettings) -> (Action, Transaction) {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    treasury_addr: fees.treasury,
    release_fee: fees.release_fee,
    sweep_fee: fees.sweep_fee,
  }
  (
    Pay { params: instrument(), link: x1(), escrow: e },
    Transaction {
      ..test_kit.tx(
        [instrument_input(0, ada(held)), wallet_input(0)],
        [escrow_output(e, ada(held))],
        until(pay_upper),
      ),
      reference_inputs: [settings_input(fees, None)],
    },
  )
}

fn runs_pay(fees: FeeSettings) -> Bool {
  let (action, tx) = settings_pay(fees)
  run(action, tx)
}

// ### Escrow operations

fn e() -> EscrowParams {
  escrow(ada_amount())
}

fn early() -> transaction.ValidityRange {
  until(e().cancel_until)
}

fn late() -> transaction.ValidityRange {
  range(e().cancel_until + 1, e().credit_until)
}

fn after_credit() -> transaction.ValidityRange {
  test_kit.from(e().credit_until + 1)
}

fn escrow_tx(
  outputs: List<Output>,
  validity_range: transaction.ValidityRange,
) -> Transaction {
  test_kit.tx(
    [escrow_input(0, e(), ada(held)), wallet_input(0)],
    outputs,
    validity_range,
  )
}

fn owner_successor() -> Output {
  instrument_output(gaddress.with_lock(e().succ_params, x2()), ada(held))
}

fn plain_successor() -> Output {
  instrument_output(e().succ_params, ada(held))
}

fn merchant_paid() -> Output {
  marked_output(merchant_addr(), ada(8_000_000), out_ref(0))
}

fn treasury_paid() -> Output {
  marked_output(treasury_addr(), ada(test_kit.fallback_release_fee), out_ref(0))
}

fn remainder_output() -> Output {
  instrument_output(e().succ_params, ada(10_000_000))
}

// ## R-GEN-02: the datum of the spent input is ignored

test r_gen_02_ignores_datum_of_spent_instrument() {
  run(
    refund_owner(),
    refund_owner_tx(
      [with_input_datum(instrument_input(0, ada(held)))],
      [refund_owner_successor()],
    ),
  )
}

test r_gen_02_ignores_datum_of_spent_escrow() {
  run(
    Release { escrow: e() },
    test_kit.tx(
      [with_input_datum(escrow_input(0, e(), ada(held)))],
      [remainder_output(), merchant_paid(), treasury_paid()],
      after_credit(),
    ),
  )
}

// ## R-OUT-02 on successor outputs

test r_out_02_refund_owner_successor() {
  let tx = fn(o) { refund_owner_tx([instrument_input(0, ada(held))], [o]) }
  and {
    run(refund_owner(), tx(refund_owner_successor())),
    !run(refund_owner(), tx(with_datum(refund_owner_successor()))),
    !run(refund_owner(), tx(with_reference_script(refund_owner_successor()))),
  }
}

test r_out_02_rescue_successor() {
  let tx = fn(o) {
    rescue_tx([o, test_kit.sweep_output()], [], interval.everything)
  }
  and {
    run(rescue(), tx(rescue_successor())),
    !run(rescue(), tx(with_datum(rescue_successor()))),
    !run(rescue(), tx(with_reference_script(rescue_successor()))),
  }
}

test r_out_02_escrow_owner_refund_successor() {
  let action = EscrowRefundOwner { escrow: e(), link: x2() }
  and {
    run(action, escrow_tx([owner_successor()], early())),
    !run(action, escrow_tx([with_datum(owner_successor())], early())),
    !run(action, escrow_tx([with_reference_script(owner_successor())], early())),
  }
}

test r_out_02_escrow_merchant_refund_successor() {
  let action = EscrowRefundMerchant { escrow: e() }
  and {
    run(action, signed(escrow_tx([plain_successor()], early()))),
    !run(action, signed(escrow_tx([with_datum(plain_successor())], early()))),
    !run(
      action,
      signed(escrow_tx([with_reference_script(plain_successor())], early())),
    ),
  }
}

test r_out_02_escrow_third_refund_successor() {
  let action = EscrowRefundThird { escrow: e() }
  and {
    run(action, escrow_tx([plain_successor(), sweep_output()], early())),
    !run(
      action,
      escrow_tx([with_datum(plain_successor()), sweep_output()], early()),
    ),
    !run(
      action,
      escrow_tx(
        [with_reference_script(plain_successor()), sweep_output()],
        early(),
      ),
    ),
  }
}

test r_out_02_release_successor() {
  let tx = fn(o) {
    escrow_tx([o, merchant_paid(), treasury_paid()], after_credit())
  }
  and {
    run(Release { escrow: e() }, tx(remainder_output())),
    !run(Release { escrow: e() }, tx(with_datum(remainder_output()))),
    !run(Release { escrow: e() }, tx(with_reference_script(remainder_output()))),
  }
}

// ## R-OUT-01: at most one protocol output

test r_out_01_release_rejects_second_protocol_output() {
  let extra = instrument_output(e().succ_params, ada(1_000_000))
  and {
    run(
      Release { escrow: e() },
      escrow_tx(
        [remainder_output(), merchant_paid(), treasury_paid()],
        after_credit(),
      ),
    ),
    !run(
      Release { escrow: e() },
      escrow_tx(
        [remainder_output(), extra, merchant_paid(), treasury_paid()],
        after_credit(),
      ),
    ),
  }
}

test r_out_01_rescue_rejects_second_protocol_output() {
  let extra = instrument_output(instrument(), ada(1_000_000))
  and {
    run(
      rescue(),
      rescue_tx([rescue_successor(), sweep_output()], [], interval.everything),
    ),
    !run(
      rescue(),
      rescue_tx(
        [rescue_successor(), extra, sweep_output()],
        [],
        interval.everything,
      ),
    ),
  }
}

// ## R-OUT-04: the treasury outputs carry the marker

test r_out_04_release_requires_marker_on_treasury_output() {
  let unmarked = output(treasury_addr(), ada(test_kit.fallback_release_fee))
  let foreign = marked_output(
    treasury_addr(),
    ada(test_kit.fallback_release_fee),
    out_ref(9),
  )
  and {
    run(
      Release { escrow: e() },
      escrow_tx(
        [remainder_output(), merchant_paid(), treasury_paid()],
        after_credit(),
      ),
    ),
    !run(
      Release { escrow: e() },
      escrow_tx([remainder_output(), merchant_paid(), unmarked], after_credit()),
    ),
    !run(
      Release { escrow: e() },
      escrow_tx([remainder_output(), merchant_paid(), foreign], after_credit()),
    ),
  }
}

test r_out_04_late_refund_requires_marker_on_sweep_output() {
  let action = EscrowRefundOwner { escrow: e(), link: x2() }
  let unmarked = output(treasury_addr(), ada(test_kit.fallback_sweep_fee))
  let foreign = marked_output(
    treasury_addr(),
    ada(test_kit.fallback_sweep_fee),
    out_ref(9),
  )
  and {
    run(action, escrow_tx([owner_successor(), sweep_output()], late())),
    !run(action, escrow_tx([owner_successor(), unmarked], late())),
    !run(action, escrow_tx([owner_successor(), foreign], late())),
  }
}

// ## R-ADDR-05: THIRD and Release pay `E.succParams`, not a relocked successor

test r_addr_05_third_refund_rejects_relocked_successor() {
  let action = EscrowRefundThird { escrow: e() }
  and {
    run(action, escrow_tx([plain_successor(), sweep_output()], early())),
    !run(action, escrow_tx([owner_successor(), sweep_output()], early())),
  }
}

test r_addr_05_release_rejects_relocked_successor() {
  let relocked = instrument_output(
    gaddress.with_lock(e().succ_params, x2()),
    ada(10_000_000),
  )
  and {
    run(
      Release { escrow: e() },
      escrow_tx(
        [remainder_output(), merchant_paid(), treasury_paid()],
        after_credit(),
      ),
    ),
    !run(
      Release { escrow: e() },
      escrow_tx([relocked, merchant_paid(), treasury_paid()], after_credit()),
    ),
  }
}

// ## R-SET-01 and R-SET-03 for OP-REFUND-RESCUE

test r_set_01_rescue_with_one_settings_input() {
  run(
    rescue(),
    rescue_tx(
      [rescue_successor(), settings_sweep_output()],
      [settings_input(settings_fees(), None)],
      interval.everything,
    ),
  )
}

test r_set_01_rescue_rejects_two_settings_inputs() fail {
  let s = settings_input(settings_fees(), None)
  run(
    rescue(),
    rescue_tx(
      [rescue_successor(), settings_sweep_output()],
      [s, s],
      interval.everything,
    ),
  )
}

test r_set_03_rescue_outside_pending_change() {
  run(
    rescue(),
    rescue_tx(
      [rescue_successor(), settings_sweep_output()],
      [settings_input(settings_fees(), Some(100))],
      interval.after(101),
    ),
  )
}

test r_set_03_rescue_rejects_range_straddling_pending_change() fail {
  run(
    rescue(),
    rescue_tx(
      [rescue_successor(), settings_sweep_output()],
      [settings_input(settings_fees(), Some(100))],
      interval.between(50, 150),
    ),
  )
}

// ## R-SET-04: escrow operations never read the settings UTxO

/// Reference inputs that would make any fee-source read fail: two settings
/// UTxOs with fees above the fallback values.
fn poisoned_settings() -> List<Input> {
  let s = settings_input(
    FeeSettings { ..settings_fees(), release_fee: 9_000_000, sweep_fee: 9 },
    None,
  )
  [s, s]
}

fn with_refs(tx: Transaction) -> Transaction {
  Transaction { ..tx, reference_inputs: poisoned_settings() }
}

test r_set_04_escrow_owner_refund_ignores_settings() {
  run(
    EscrowRefundOwner { escrow: e(), link: x2() },
    with_refs(escrow_tx([owner_successor()], early())),
  )
}

test r_set_04_escrow_merchant_refund_ignores_settings() {
  run(
    EscrowRefundMerchant { escrow: e() },
    with_refs(signed(escrow_tx([plain_successor(), sweep_output()], late()))),
  )
}

test r_set_04_release_ignores_settings() {
  run(
    Release { escrow: e() },
    with_refs(
      escrow_tx(
        [remainder_output(), merchant_paid(), treasury_paid()],
        after_credit(),
      ),
    ),
  )
}

// ## R-PAY-04 and R-PAY-05 end-to-end, on values served by the settings UTxO

test r_pay_04_settings_pay_control() {
  runs_pay(settings_fees())
}

test r_pay_04_rejects_settings_release_fee_below_minimum() {
  and {
    runs_pay(FeeSettings { ..settings_fees(), release_fee: 1_000_000 }),
    !runs_pay(FeeSettings { ..settings_fees(), release_fee: 999_999 }),
  }
}

test r_pay_04_rejects_negative_settings_sweep_fee() {
  and {
    runs_pay(FeeSettings { ..settings_fees(), sweep_fee: 0 }),
    !runs_pay(FeeSettings { ..settings_fees(), sweep_fee: -1 }),
  }
}

test r_pay_04_rejects_malformed_settings_treasury() {
  let pointer = Address {
    ..settings_treasury_addr(),
    stake_credential: Some(
      Pointer { slot_number: 1, transaction_index: 2, certificate_index: 3 },
    ),
  }
  let short = address.from_verification_key(#"d0d0")
  and {
    !runs_pay(FeeSettings { ..settings_fees(), treasury: pointer }),
    !runs_pay(FeeSettings { ..settings_fees(), treasury: short }),
  }
}

test r_pay_05_rejects_settings_treasury_at_protocol_address() {
  let protocol = gaddress.instrument_address(own_hash, instrument())
  !runs_pay(FeeSettings { ..settings_fees(), treasury: protocol })
}

// ## R-SET-05: the fallback values are the ceiling of the settings fees

test r_set_05_accepts_settings_fees_equal_to_fallback() {
  runs_pay(
    FeeSettings {
      ..settings_fees(),
      release_fee: test_kit.fallback_release_fee,
      sweep_fee: test_kit.fallback_sweep_fee,
    },
  )
}

test r_set_05_rejects_settings_release_fee_above_fallback() fail {
  runs_pay(
    FeeSettings {
      ..settings_fees(),
      release_fee: test_kit.fallback_release_fee + 1,
    },
  )
}

test r_set_05_rejects_settings_sweep_fee_above_fallback() fail {
  runs_pay(
    FeeSettings {
      ..settings_fees(),
      sweep_fee: test_kit.fallback_sweep_fee + 1,
    },
  )
}

// ## R-INP-01 for OP-REFUND-OWNER, OP-REFUND-RESCUE and OP-RELEASE

test r_inp_01_refund_owner_rejects_second_address() {
  and {
    run(
      refund_owner(),
      refund_owner_tx(
        [instrument_input(0, ada(held))],
        [refund_owner_successor()],
      ),
    ),
    !run(
      refund_owner(),
      refund_owner_tx(
        [instrument_input(0, ada(held)), foreign_instrument_input(1)],
        [
          instrument_output(
            gaddress.with_lock(instrument(), x2()),
            ada(held + 1_000_000),
          ),
        ],
      ),
    ),
  }
}

test r_inp_01_rescue_rejects_second_address() {
  !run(
    rescue(),
    test_kit.tx(
      [instrument_input(0, ada(held)), foreign_instrument_input(1)],
      [
        instrument_output(
          gaddress.with_lock(instrument(), x1()),
          ada(held + 1_000_000),
        ),
        sweep_output(),
      ],
      interval.everything,
    ),
  )
}

test r_inp_01_release_rejects_instrument_input() {
  !run(
    Release { escrow: e() },
    test_kit.tx(
      [escrow_input(0, e(), ada(held)), foreign_instrument_input(1)],
      [
        instrument_output(e().succ_params, ada(11_000_000)),
        merchant_paid(),
        treasury_paid(),
      ],
      after_credit(),
    ),
  )
}

// ## R-INP-03: only the marker input's redeemer decides the operation

test r_inp_03_non_marker_redeemer_is_ignored() {
  let tx = test_kit.tx(
    [instrument_input(0, ada(10_000_000)), instrument_input(1, ada(10_000_000))],
    [refund_owner_successor()],
    until(pay_upper),
  )
  let conflicting = Pay {
    params: instrument(),
    link: #"00",
    escrow: EscrowParams { ..e(), merchant_addr: treasury_addr() },
  }
  and {
    // The marker's own redeemer decides.
    run(refund_owner(), tx),
    // Another input of the same address may carry any redeemer with the same
    // parameters: its run checks only R-GEN-03.
    spend.validate(config(), conflicting, out_ref(1), tx),
    // The same redeemer on the marker is checked in full, and fails.
    !run(conflicting, tx),
  }
}

// ## R-AUTH-01: a script merchant refunds late through a withdrawal

test r_auth_01_late_merchant_refund_by_script_withdrawal() {
  let script_escrow = EscrowParams {
    ..e(),
    merchant_addr: test_kit.script_merchant_addr(),
  }
  let tx = test_kit.tx(
    [escrow_input(0, script_escrow, ada(held))],
    [instrument_output(script_escrow.succ_params, ada(held)), sweep_output()],
    late(),
  )
  let withdrawing = Transaction {
    ..tx,
    withdrawals: [Pair(address.Script(test_kit.merchant_script), 0)],
  }
  let action = EscrowRefundMerchant { escrow: script_escrow }
  and {
    run(action, withdrawing),
    !run(action, tx),
  }
}

// ## INV-09: a balance covering the fallback release fee plus the merchant's
// min-ADA reaches the merchant through OP-PAY and OP-RELEASE, without settings

test inv_09_fallback_pay_then_release() {
  let min_ada = 1_000_000
  let balance = test_kit.fallback_release_fee + min_ada
  let e = EscrowParams {
    ..escrow([Pair("", [Pair("", balance)])]),
    sweep_fee: test_kit.fallback_sweep_fee,
  }
  let pay_tx = test_kit.tx(
    [instrument_input(0, ada(balance))],
    [escrow_output(e, ada(balance))],
    until(pay_upper),
  )
  let release_tx = test_kit.tx(
    [escrow_input(0, e, ada(balance)), wallet_input(0)],
    [
      marked_output(merchant_addr(), ada(min_ada), out_ref(0)),
      marked_output(
        treasury_addr(),
        ada(test_kit.fallback_release_fee),
        out_ref(0),
      ),
    ],
    test_kit.from(e.credit_until + 1),
  )
  and {
    run(Pay { params: instrument(), link: x1(), escrow: e }, pay_tx),
    run(Release { escrow: e }, release_tx),
  }
}

// ## R-OFF-03: deployment check of the applied `Config`

test r_off_03_test_config_is_a_valid_deployment() {
  deployment.is_valid_config(config(), own_hash)
}

test r_off_03_rejects_invalid_deployments() {
  let with_fallback = fn(f: FeeSettings) { Config { ..config(), fallback: f } }
  let fallback = config().fallback
  and {
    !deployment.is_valid_config(
      with_fallback(FeeSettings { ..fallback, release_fee: 1_500_000 }),
      own_hash,
    ),
    !deployment.is_valid_config(
      with_fallback(FeeSettings { ..fallback, sweep_fee: 1_000_000 }),
      own_hash,
    ),
    !deployment.is_valid_config(
      with_fallback(
        FeeSettings {
          ..fallback,
          treasury: gaddress.instrument_address(own_hash, instrument()),
        },
      ),
      own_hash,
    ),
    !deployment.is_valid_config(
      with_fallback(
        FeeSettings {
          ..fallback,
          treasury: address.from_verification_key(#"d0d0"),
        },
      ),
      own_hash,
    ),
  }
}

// ## Merchant at a card (R-PAY-05, R-OUT-01, R-OUT-02, INV-01)
//
// A send pays a card: `E.merchantAddr` is a protocol address committing to
// instrument parameters. `OP-RELEASE` pays it with the marker as inline datum
// next to the successor, and nothing else changes.

/// A card other than the escrow's successor.
fn card() -> Address {
  gaddress.instrument_address(
    own_hash,
    InstrumentParams { ..instrument(), ver: 2 },
  )
}

/// The escrow of a send to `to`.
fn send_escrow(to: Address) -> EscrowParams {
  EscrowParams { ..e(), merchant_addr: to }
}

fn send_tx(to: Address, holding: Int, outputs: List<Output>) -> Transaction {
  test_kit.tx(
    [escrow_input(0, send_escrow(to), ada(holding)), wallet_input(0)],
    outputs,
    after_credit(),
  )
}

fn card_paid(to: Address) -> Output {
  marked_output(to, ada(8_000_000), out_ref(0))
}

fn release_to(to: Address) -> Action {
  Release { escrow: send_escrow(to) }
}

test card_release_with_remainder() {
  run(
    release_to(card()),
    send_tx(
      card(),
      held,
      [remainder_output(), card_paid(card()), treasury_paid()],
    ),
  )
}

test card_release_without_remainder() {
  run(
    release_to(card()),
    send_tx(card(), 10_000_000, [card_paid(card()), treasury_paid()]),
  )
}

/// A2: the destination is the escrow's own successor. The marked output is
/// the payment and the unmarked one the remainder.
test card_release_to_own_successor() {
  let succ = gaddress.instrument_address(own_hash, e().succ_params)
  and {
    run(
      release_to(succ),
      send_tx(
        succ,
        held,
        [remainder_output(), card_paid(succ), treasury_paid()],
      ),
    ),
    run(
      release_to(succ),
      send_tx(succ, 10_000_000, [card_paid(succ), treasury_paid()]),
    ),
    // The remainder still has to be there, unmarked.
    !run(
      release_to(succ),
      send_tx(succ, held, [card_paid(succ), treasury_paid()]),
    ),
  }
}

/// An extra marked output at the card is paid by the submitter: allowed.
test card_release_accepts_extra_marked_output() {
  run(
    release_to(card()),
    send_tx(
      card(),
      held,
      [
        remainder_output(),
        card_paid(card()),
        marked_output(card(), ada(1_000_000), out_ref(0)),
        treasury_paid(),
      ],
    ),
  )
}

/// R-OUT-02: the card payment carries exactly the marker as inline datum and
/// no reference script.
test card_release_rejects_other_datums_or_reference_script() {
  let tx = fn(paid) {
    send_tx(card(), held, [remainder_output(), paid, treasury_paid()])
  }
  and {
    run(release_to(card()), tx(card_paid(card()))),
    !run(release_to(card()), tx(with_reference_script(card_paid(card())))),
    !run(release_to(card()), tx(with_datum(card_paid(card())))),
    !run(
      release_to(card()),
      tx(Output { ..card_paid(card()), datum: DatumHash(#"00") }),
    ),
    !run(release_to(card()), tx(output(card(), ada(8_000_000)))),
  }
}

/// R-OUT-01: a marked output is excepted only at `E.merchantAddr`.
test card_release_rejects_marked_output_elsewhere() {
  let other = gaddress.instrument_address(
    own_hash,
    InstrumentParams { ..instrument(), ver: 3 },
  )
  and {
    run(
      release_to(card()),
      send_tx(
        card(),
        held,
        [remainder_output(), card_paid(card()), treasury_paid()],
      ),
    ),
    !run(
      release_to(card()),
      send_tx(
        card(),
        held,
        [
          remainder_output(),
          card_paid(card()),
          marked_output(other, ada(1_000_000), out_ref(0)),
          treasury_paid(),
        ],
      ),
    ),
  }
}

/// R-OUT-01: the exception exists only in `OP-RELEASE`. A marked protocol
/// output next to a refund's successor fails.
test card_marked_output_rejected_outside_release() {
  let gift = marked_output(card(), ada(1_000_000), out_ref(0))
  let third = EscrowRefundThird { escrow: send_escrow(card()) }
  let third_tx = fn(extra) {
    test_kit.tx(
      [escrow_input(0, send_escrow(card()), ada(held)), wallet_input(0)],
      [plain_successor(), sweep_output(), ..extra],
      early(),
    )
  }
  let owner_tx = fn(extra) {
    refund_owner_tx(
      [instrument_input(0, ada(held))],
      [refund_owner_successor(), ..extra],
    )
  }
  and {
    run(third, third_tx([])),
    !run(third, third_tx([gift])),
    run(refund_owner(), owner_tx([])),
    !run(refund_owner(), owner_tx([gift])),
  }
}

/// §5.4: a card cannot authorize a merchant refund. A key signature does not
/// count, and the withdrawal it would need fails under R-GEN-01 (tested in
/// validators/gcql.ak).
test card_merchant_refund_without_withdrawal_fails() {
  let action = EscrowRefundMerchant { escrow: send_escrow(card()) }
  let refund = fn(t) { run(action, t) }
  let base = test_kit.tx(
    [escrow_input(0, send_escrow(card()), ada(held)), wallet_input(0)],
    [plain_successor()],
    early(),
  )
  and {
    // Control: the same refund of a key merchant's escrow, signed, passes.
    run(
      EscrowRefundMerchant { escrow: e() },
      signed(escrow_tx([plain_successor()], early())),
    ),
    !refund(base),
    !refund(signed(base)),
  }
}
