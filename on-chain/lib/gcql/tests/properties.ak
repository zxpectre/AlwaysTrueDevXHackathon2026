//// Property tests (aiken-lang/fuzz) for exact depth, time predicates, the
//// value arithmetic of R-PAY-01 and OP-RELEASE and the value invariants INV-04, INV-05 and
//// INV-06.

use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/fuzz
use aiken/interval
use aiken/primitive/bytearray
use cardano/assets.{Assets}
use cardano/transaction.{Transaction}
use gcql/address as gaddress
use gcql/link
use gcql/test_kit.{
  ada, ada_amount, asset_list, escrow, escrow_input, escrow_output, instrument,
  instrument_input, instrument_output, marked_output, merchant_addr, out_ref,
  pay_upper, run, treasury_addr, until, with_tokens, x1, x2,
}
use gcql/time
use gcql/types.{Pay, RefundOwner, Release}
use gcql/value

// ## Exact depth (DEF-DEPTH, R-LINK-01)

/// For any 32-byte seed `s` with lock `H^2(s)`: `s` has depth 2 only and
/// `H(s)` has depth 1 only.
test prop_depth_is_exact(seed via fuzz.bytearray_fixed(32)) {
  let lock = link.hash_n(seed, 2)
  let mid = blake2b_256(seed)
  and {
    link.has_depth(seed, lock, 2),
    !link.has_depth(seed, lock, 1),
    link.has_depth(mid, lock, 1),
    !link.has_depth(mid, lock, 2),
  }
}

/// A link of any length other than 32 bytes never has a depth (OPEN-03).
fn non_32_bytes() -> Fuzzer<ByteArray> {
  fuzz.such_that(
    fuzz.bytearray_between(0, 64),
    fn(b) { bytearray.length(b) != 32 },
  )
}

test prop_link_length_is_enforced(seed via non_32_bytes()) {
  !link.has_depth(seed, link.hash_n(seed, 1), 1)
}

// ## Time (DEF-BEFORE, DEF-AFTER)

fn small_int() -> Fuzzer<Int> {
  fuzz.int_between(-1000, 1000)
}

fn three_ints() -> Fuzzer<(Int, Int, Int)> {
  fuzz.tuple3(small_int(), small_int(), small_int())
}

test prop_before_and_after_agree_with_definitions(
  (lower, upper, point) via three_ints(),
) {
  let range = interval.between(lower, upper)
  and {
    time.is_before(range, point) == ( upper <= point ),
    time.is_after(range, point) == ( lower > point ),
  }
}

// ## Value arithmetic (R-PAY-01, R-PAY-07, OP-RELEASE)
//
// The validator works on `E.amount` as a list with merge walks. These
// properties pin each walk to the literal definition on `Assets`, on values drawn from a small key space (ADA plus 3
// policies × 3 names) so that shared, missing and negative entries all occur.

fn entry() -> Fuzzer<(Int, Int, Int)> {
  fuzz.tuple3(
    fuzz.int_between(0, 3),
    fuzz.int_between(0, 2),
    fuzz.int_between(-3, 6),
  )
}

fn to_assets(entries: List<(Int, Int, Int)>) -> Assets {
  list.foldl(
    entries,
    assets.zero,
    fn((p, n, q), acc) {
      if p == 0 {
        assets.add(acc, assets.ada_policy_id, assets.ada_asset_name, q)
      } else {
        assets.add(
          acc,
          bytearray.from_int_big_endian(p, 28),
          bytearray.from_int_big_endian(n, 1),
          q,
        )
      }
    },
  )
}

fn two_values() -> Fuzzer<(Assets, Assets)> {
  fuzz.tuple(value_of(0, 8), value_of(0, 8))
}

/// The literal definition: `amount >= 0` and `balance − amount >= 0` for
/// every asset.
fn within_by_definition(amount: Assets, balance: Assets) -> Bool {
  let non_negative = fn(v) {
    assets.reduce(v, True, fn(_, _, q, ok) { ok && q >= 0 })
  }
  and {
    non_negative(amount),
    non_negative(assets.merge(balance, assets.negate(amount))),
  }
}

test prop_is_within_matches_definition((amount, balance) via two_values()) {
  and {
    value.is_within(asset_list(amount), balance) == within_by_definition(
      amount,
      balance,
    ),
    value.is_within(asset_list(amount), amount) == within_by_definition(
      amount,
      amount,
    ),
  }
}

/// Any list that is not in canonical form is rejected by R-PAY-01, even when
/// its assets are within the balance: swapping two adjacent entries of a
/// canonical list (policies, or asset names of one policy) breaks the order.
test prop_is_within_rejects_unsorted_amount(amount via value_of(2, 8)) {
  let entries = asset_list(amount)
  let swapped_policies = when entries is {
    [first, second, ..rest] -> Some([second, first, ..rest])
    _ -> None
  }
  let swapped_names = when entries is {
    [Pair(policy, [first, second, ..rest]), ..others] ->
      Some([Pair(policy, [second, first, ..rest]), ..others])
    _ -> None
  }
  let positive = assets.reduce(amount, True, fn(_, _, q, ok) { ok && q > 0 })
  and {
    // The canonical list passes exactly when the definition holds.
    value.is_within(entries, amount) == positive,
    when swapped_policies is {
      Some(bad) -> !value.is_within(bad, amount)
      None -> True
    },
    when swapped_names is {
      Some(bad) -> !value.is_within(bad, amount)
      None -> True
    },
  }
}

fn value_of(min: Int, max: Int) -> Fuzzer<Assets> {
  fuzz.map(fuzz.list_between(entry(), min, max), to_assets)
}

fn three_values() -> Fuzzer<(Assets, Assets, Assets)> {
  fuzz.tuple3(value_of(0, 8), value_of(0, 8), value_of(0, 8))
}

/// The remainder checks of OP-RELEASE agree with computing
/// `remainder = balance − amount` literally, for any successor value, given a
/// merchant value that matches `amount − releaseFee` (its non-ADA assets are
/// those of `amount`, plus any ADA).
test prop_remainder_matches_definition(
  (successor, amount, balance) via three_values(),
) {
  let expected = assets.merge(balance, assets.negate(amount))
  let merchant = assets.add(
    assets.without_lovelace(amount),
    assets.ada_policy_id,
    assets.ada_asset_name,
    7,
  )
  and {
    value.matches_remainder(successor, merchant, asset_list(amount), balance) == value.matches(
      successor,
      expected,
    ),
    value.matches_remainder(expected, merchant, asset_list(amount), balance) == value.matches(
      expected,
      expected,
    ),
    value.is_spent_exactly(asset_list(amount), balance) == assets.is_zero(
      expected,
    ),
  }
}

fn four_values() -> Fuzzer<(Assets, Assets, Assets, Assets)> {
  fuzz.tuple4(value_of(0, 8), value_of(0, 8), value_of(0, 8), value_of(0, 8))
}

/// For any merchant value, the remainder check of OP-RELEASE agrees with
/// literally merging the merchant and successor values and matching the sum
/// against the balance (non-ADA), with ADA compared separately.
test prop_remainder_sum_matches_merge(
  (successor, merchant, amount, balance) via four_values(),
) {
  let balance_data: Data = balance
  value.matches_remainder(successor, merchant, asset_list(amount), balance) == and {
    assets.lovelace_of(successor) + assets.lovelace_of(amount) >= assets.lovelace_of(
      balance,
    ),
    assets.match(
      assets.merge(merchant, successor),
      balance_data,
      fn(_, _) { True },
    ),
  }
}

fn value_and_fee() -> Fuzzer<(Assets, Int)> {
  fuzz.tuple(value_of(0, 8), fuzz.int_between(0, 8))
}

/// The merchant's share and R-PAY-07 agree with their definitions on `Assets`.
test prop_release_fee_matches_definition((amount, fee) via value_and_fee()) {
  let share = assets.add(
    amount,
    assets.ada_policy_id,
    assets.ada_asset_name,
    -fee,
  )
  and {
    value.merchant_share(asset_list(amount), fee) == asset_list(share),
    value.lovelace_of(asset_list(amount)) == assets.lovelace_of(amount),
    value.covers_release_fee(asset_list(amount), fee) == and {
      assets.lovelace_of(amount) >= fee,
      !assets.is_zero(share),
    },
  }
}

// ## INV-05: every refund places the full balance at the successor

fn holding_and_shortfall() -> Fuzzer<(Int, Int)> {
  fuzz.tuple(
    fuzz.int_between(1_000_000, 1_000_000_000_000),
    fuzz.int_between(0, 1_000_000),
  )
}

test prop_inv_05_refund_owner_requires_full_balance(
  (holding, shortfall) via holding_and_shortfall(),
) {
  let successor = gaddress.with_lock(instrument(), x2())
  let tx = test_kit.tx(
    [instrument_input(0, ada(holding))],
    [instrument_output(successor, ada(holding - shortfall))],
    interval.everything,
  )
  run(RefundOwner { params: instrument(), link: x2() }, tx) == (
    shortfall == 0
  )
}

// ## INV-04: no non-ADA asset is added to an owed output

fn nonzero_delta() -> Fuzzer<Int> {
  fuzz.such_that(fuzz.int_between(-5, 1_000), fn(d) { d != 0 })
}

test prop_inv_04_pay_rejects_any_token_change(delta via nonzero_delta()) {
  let e = escrow(ada_amount())
  let holding = with_tokens(ada(20_000_000), 5)
  let tx = test_kit.tx(
    [instrument_input(0, holding)],
    [escrow_output(e, with_tokens(ada(20_000_000), 5 + delta))],
    until(pay_upper),
  )
  !run(Pay { params: instrument(), link: x1(), escrow: e }, tx)
}

test prop_inv_04_pay_accepts_extra_ada(
  extra via fuzz.int_between(0, 1_000_000_000),
) {
  let e = escrow(ada_amount())
  let tx = test_kit.tx(
    [instrument_input(0, ada(20_000_000))],
    [escrow_output(e, ada(20_000_000 + extra))],
    until(pay_upper),
  )
  run(Pay { params: instrument(), link: x1(), escrow: e }, tx)
}

// ## INV-06: the successor is paid only when the remainder is not empty

fn remainder_and_choice() -> Fuzzer<(Int, Bool)> {
  fuzz.tuple(fuzz.int_between(0, 1_000_000_000), fuzz.bool())
}

test prop_inv_06_release_successor_iff_remainder(
  (remainder, with_successor) via remainder_and_choice(),
) {
  let e = escrow(ada_amount())
  let paid = [
    marked_output(merchant_addr(), ada(8_000_000), out_ref(0)),
    marked_output(
      treasury_addr(),
      ada(test_kit.fallback_release_fee),
      out_ref(0),
    ),
  ]
  let outputs = if with_successor {
    [instrument_output(e.succ_params, ada(remainder)), ..paid]
  } else {
    paid
  }
  let tx: Transaction = test_kit.tx(
    [escrow_input(0, e, ada(10_000_000 + remainder))],
    outputs,
    test_kit.from(e.credit_until + 1),
  )
  run(Release { escrow: e }, tx) == ( with_successor == ( remainder > 0 ) )
}
