//// Unit tests of the building blocks: links, time, values, addresses,
//// authorization and fee source.

use aiken/interval
use cardano/address.{Address, Inline, Pointer, Script, VerificationKey}
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use gcql/address as gaddress
use gcql/auth
use gcql/fees
use gcql/link
use gcql/protocol
use gcql/test_kit.{
  ada, asset_list, config, fallback, other_key, own_hash, settings_fees,
  settings_input, treasury_addr, with_tokens, x0, x1, x2, x3,
}
use gcql/time
use gcql/types.{Escrow, FeeSettings, Instrument}
use gcql/value

// ## Links (DEF-DEPTH, R-LINK-01, OPEN-03)

test link_depth_1_and_2_hold() {
  and {
    link.has_depth(x1(), x0(), 1),
    link.has_depth(x2(), x0(), 2),
    link.has_depth(x2(), x1(), 1),
  }
}

test link_depth_is_exact() {
  and {
    !link.has_depth(x2(), x0(), 1),
    !link.has_depth(x1(), x0(), 2),
    !link.has_depth(x3, x0(), 2),
  }
}

test link_depth_only_1_or_2() {
  and {
    !link.has_depth(x3, x0(), 3),
    !link.has_depth(x0(), x0(), 0),
  }
}

test link_must_be_32_bytes() {
  let short = #"00"
  !link.has_depth(short, link.hash_n(short, 1), 1)
}

// ## Time (DEF-BEFORE, DEF-AFTER, R-TIME-01)

test before_compares_upper_bound_value() {
  and {
    time.is_before(interval.before(100), 100),
    time.is_before(interval.entirely_before(100), 100),
    !time.is_before(interval.before(101), 100),
  }
}

test before_requires_finite_upper_bound() {
  and {
    !time.is_before(interval.everything, 100),
    !time.is_before(interval.after(0), 100),
  }
}

test after_compares_lower_bound_value() {
  and {
    time.is_after(interval.after(101), 100),
    !time.is_after(interval.after(100), 100),
    !time.is_after(interval.entirely_after(100), 100),
  }
}

test after_requires_finite_lower_bound() {
  and {
    !time.is_after(interval.everything, 100),
    !time.is_after(interval.before(1000), 100),
  }
}

test upper_bound_is_presented_value() {
  and {
    time.upper_bound(interval.entirely_before(42)) == Some(42),
    time.upper_bound(interval.everything) == None,
  }
}

// ## Values (DEF-VALUE-MATCH, R-PAY-01, R-PAY-07)

test match_allows_more_ada() {
  value.matches(with_tokens(ada(5), 3), with_tokens(ada(4), 3))
}

test match_rejects_less_ada() {
  !value.matches(with_tokens(ada(3), 3), with_tokens(ada(4), 3))
}

test match_rejects_more_tokens() {
  !value.matches(with_tokens(ada(5), 4), with_tokens(ada(4), 3))
}

test match_rejects_fewer_tokens() {
  !value.matches(with_tokens(ada(5), 2), with_tokens(ada(4), 3))
}

test match_rejects_extra_asset() {
  !value.matches(with_tokens(ada(5), 1), ada(4))
}

test match_with_ada_free_owed() {
  value.matches(with_tokens(ada(5), 3), with_tokens(assets.zero, 3))
}

test within_balance() {
  and {
    value.is_within(asset_list(with_tokens(ada(5), 3)), with_tokens(ada(5), 3)),
    value.is_within(asset_list(with_tokens(ada(4), 2)), with_tokens(ada(5), 3)),
    value.is_within(asset_list(ada(5)), with_tokens(ada(5), 3)),
    value.is_within([], with_tokens(ada(5), 3)),
    !value.is_within(asset_list(with_tokens(ada(5), 4)), with_tokens(ada(5), 3)),
    !value.is_within(asset_list(ada(6)), ada(5)),
    !value.is_within(asset_list(with_tokens(ada(1), 1)), ada(5)),
    !value.is_within([Pair("", [Pair("", -1)])], ada(5)),
  }
}

/// R-PAY-01 requires `E.amount` in canonical form (OPEN-01: the form of a
/// ledger value). Each malformed list is rejected even though its assets are
/// all within the balance.
test within_rejects_non_canonical_amount() {
  let tok = test_kit.token_policy
  let balance = assets.add(
    assets.add(with_tokens(ada(5), 3), tok, "zz", 3),
    #"ff",
    "x",
    1,
  )
  and {
    // Sanity: the canonical forms pass.
    value.is_within([Pair(tok, [Pair("tok", 1), Pair("zz", 1)])], balance),
    value.is_within(
      [Pair(tok, [Pair("tok", 1)]), Pair(#"ff", [Pair("x", 1)])],
      balance,
    ),
    // Unsorted asset names.
    !value.is_within([Pair(tok, [Pair("zz", 1), Pair("tok", 1)])], balance),
    // Repeated asset name.
    !value.is_within([Pair(tok, [Pair("tok", 1), Pair("tok", 1)])], balance),
    // Unsorted policies.
    !value.is_within(
      [Pair(#"ff", [Pair("x", 1)]), Pair(tok, [Pair("tok", 1)])],
      balance,
    ),
    // Repeated policy.
    !value.is_within(
      [Pair(tok, [Pair("tok", 1)]), Pair(tok, [Pair("zz", 1)])],
      balance,
    ),
    // Policy with no assets.
    !value.is_within([Pair(tok, [])], balance),
    // Zero quantity.
    !value.is_within([Pair(tok, [Pair("tok", 0)])], balance),
  }
}

test canonical_lovelace() {
  let tok = test_kit.token_policy
  and {
    value.has_canonical_lovelace([]),
    value.has_canonical_lovelace(asset_list(with_tokens(ada(5), 3))),
    value.has_canonical_lovelace(asset_list(with_tokens(assets.zero, 3))),
    value.has_canonical_lovelace([Pair("", [Pair("", -1)])]),
    !value.has_canonical_lovelace([Pair("", [Pair("", 0)])]),
    !value.has_canonical_lovelace([Pair("", [])]),
    !value.has_canonical_lovelace([Pair("", [Pair("x", 1), Pair("", 1)])]),
    !value.has_canonical_lovelace([Pair("", [Pair("", 1), Pair("", 1)])]),
    // Only the ADA policy is checked here; the merchant match covers the
    // rest (see `release_rejects_non_canonical_amount`).
    value.has_canonical_lovelace([Pair(tok, [Pair("b", 1), Pair("a", 1)])]),
  }
}

test release_fee_coverage() {
  and {
    value.covers_release_fee(asset_list(ada(3)), 2),
    !value.covers_release_fee(asset_list(ada(2)), 2),
    value.covers_release_fee(asset_list(with_tokens(ada(2), 1)), 2),
    !value.covers_release_fee(asset_list(with_tokens(ada(1), 1)), 2),
    !value.covers_release_fee(asset_list(with_tokens(assets.zero, 1)), 2),
  }
}

test merchant_share_subtracts_release_fee() {
  and {
    value.merchant_share(asset_list(with_tokens(ada(5), 3)), 2) == asset_list(
      with_tokens(ada(3), 3),
    ),
    // ADA that reaches 0 is dropped.
    value.merchant_share(asset_list(with_tokens(ada(2), 3)), 2) == asset_list(
      with_tokens(assets.zero, 3),
    ),
    value.merchant_share(asset_list(ada(2)), 2) == [],
  }
}

test remainder_checks() {
  let merchant = with_tokens(ada(3), 1)
  let amount = asset_list(with_tokens(ada(5), 1))
  let balance = with_tokens(ada(9), 3)
  and {
    // Exactly spent: nothing remains.
    value.is_spent_exactly(
      asset_list(with_tokens(ada(5), 3)),
      with_tokens(ada(5), 3),
    ),
    !value.is_spent_exactly(asset_list(ada(5)), with_tokens(ada(5), 3)),
    !value.is_spent_exactly(
      asset_list(with_tokens(ada(4), 3)),
      with_tokens(ada(5), 3),
    ),
    // (9 ADA + 3 tok) − (5 ADA + 1 tok) = 4 ADA + 2 tok.
    value.matches_remainder(with_tokens(ada(4), 2), merchant, amount, balance),
    value.matches_remainder(with_tokens(ada(6), 2), merchant, amount, balance),
    !value.matches_remainder(with_tokens(ada(3), 2), merchant, amount, balance),
    !value.matches_remainder(with_tokens(ada(4), 3), merchant, amount, balance),
    !value.matches_remainder(with_tokens(ada(4), 1), merchant, amount, balance),
    !value.matches_remainder(ada(4), merchant, amount, balance),
    // A balance short of `amount` (OPEN-15) leaves no remainder a ledger
    // output can match.
    !value.matches_remainder(ada(4), merchant, amount, with_tokens(ada(9), 0)),
  }
}

// ## Addresses (R-ADDR-01..03, DEF-WELL-FORMED)

test instrument_and_escrow_hashes_differ() {
  let instrument = test_kit.instrument()
  gaddress.params_hash(Instrument(instrument)) != gaddress.params_hash(
    Escrow(test_kit.escrow(test_kit.ada_amount())),
  )
}

test protocol_address_layout() {
  let params = Instrument(test_kit.instrument())
  gaddress.protocol_address(own_hash, params) == Address {
    payment_credential: Script(own_hash),
    stake_credential: Some(Inline(Script(gaddress.params_hash(params)))),
  }
}

test well_formed_addresses() {
  and {
    gaddress.is_well_formed(treasury_addr()),
    gaddress.is_well_formed(test_kit.staked_merchant_addr()),
    gaddress.is_well_formed(test_kit.script_merchant_addr()),
  }
}

test pointer_address_is_not_well_formed() {
  !gaddress.is_well_formed(
    Address {
      payment_credential: VerificationKey(other_key),
      stake_credential: Some(
        Pointer { slot_number: 1, transaction_index: 2, certificate_index: 3 },
      ),
    },
  )
}

test short_hash_is_not_well_formed() {
  and {
    !gaddress.is_well_formed(address.from_verification_key(#"00")),
    !gaddress.is_well_formed(
      Address {
        payment_credential: VerificationKey(other_key),
        stake_credential: Some(Inline(Script(#"0102"))),
      },
    ),
  }
}

// ## Authorization (R-AUTH-01, OPEN-13)

test merchant_key_must_sign() {
  let merchant = VerificationKey(test_kit.merchant_key)
  and {
    auth.merchant_authorized(
      Transaction { ..placeholder, extra_signatories: [test_kit.merchant_key] },
      merchant,
    ),
    !auth.merchant_authorized(placeholder, merchant),
  }
}

test merchant_script_must_withdraw_any_amount() {
  let merchant = Script(test_kit.merchant_script)
  and {
    auth.merchant_authorized(
      Transaction { ..placeholder, withdrawals: [Pair(merchant, 0)] },
      merchant,
    ),
    auth.merchant_authorized(
      Transaction { ..placeholder, withdrawals: [Pair(merchant, 7)] },
      merchant,
    ),
    !auth.merchant_authorized(placeholder, merchant),
  }
}

// ## Fee source (DEF-FEE-SOURCE, R-SET-01..03, OPEN-08, OPEN-12)

test fee_source_fallback_without_settings() {
  fees.resolve(config(), [], interval.everything) == fallback()
}

test fee_source_reads_settings() {
  fees.resolve(
    config(),
    [settings_input(settings_fees(), None)],
    interval.everything,
  ) == settings_fees()
}

test fee_source_rejects_two_settings_inputs() fail {
  let s = settings_input(settings_fees(), None)
  fees.resolve(config(), [s, s], interval.everything) == fallback()
}

test fee_source_rejects_fees_above_fallback() fail {
  let high = FeeSettings { ..settings_fees(), release_fee: 3_000_000 }
  fees.resolve(config(), [settings_input(high, None)], interval.everything) == high
}

test fee_source_rejects_sweep_above_fallback() fail {
  let high = FeeSettings {
    ..settings_fees(),
    sweep_fee: protocol.fallback_sweep_fee + 1,
  }
  fees.resolve(config(), [settings_input(high, None)], interval.everything) == high
}

test fee_source_accepts_range_before_pending_change() {
  fees.resolve(
    config(),
    [settings_input(settings_fees(), Some(100))],
    interval.before(100),
  ) == settings_fees()
}

test fee_source_accepts_range_after_pending_change() {
  fees.resolve(
    config(),
    [settings_input(settings_fees(), Some(100))],
    interval.after(101),
  ) == settings_fees()
}

test fee_source_rejects_range_straddling_pending_change() fail {
  fees.resolve(
    config(),
    [settings_input(settings_fees(), Some(100))],
    interval.between(50, 150),
  ) == settings_fees()
}

test fee_source_rejects_malformed_settings_datum() fail {
  let input = settings_input(settings_fees(), None)
  let bad = Input {
    ..input,
    output: Output { ..input.output, datum: InlineDatum(42) },
  }
  fees.resolve(config(), [bad], interval.everything) == fallback()
}

test fee_validity() {
  and {
    fees.is_valid(fallback(), own_hash),
    !fees.is_valid(FeeSettings { ..fallback(), release_fee: 999_999 }, own_hash),
    !fees.is_valid(FeeSettings { ..fallback(), sweep_fee: -1 }, own_hash),
    !fees.is_valid(
      FeeSettings { ..fallback(), treasury: address.from_script(own_hash) },
      own_hash,
    ),
    fees.is_valid(FeeSettings { ..fallback(), sweep_fee: 0 }, own_hash),
  }
}

// ## Positive controls for the fee-source `fail` tests

test fee_source_accepts_fees_equal_to_fallback() {
  let at_ceiling = FeeSettings {
    ..settings_fees(),
    release_fee: protocol.fallback_release_fee,
    sweep_fee: protocol.fallback_sweep_fee,
  }
  fees.resolve(
    config(),
    [settings_input(at_ceiling, None)],
    interval.everything,
  ) == at_ceiling
}

test fee_validity_rejects_malformed_treasury() {
  and {
    fees.is_valid(fallback(), own_hash),
    !fees.is_valid(
      FeeSettings {
        ..fallback(),
        treasury: address.from_verification_key(#"d0d0"),
      },
      own_hash,
    ),
    !fees.is_valid(
      FeeSettings {
        ..fallback(),
        treasury: Address {
          ..fallback().treasury,
          stake_credential: Some(
            Pointer {
              slot_number: 1,
              transaction_index: 2,
              certificate_index: 3,
            },
          ),
        },
      },
      own_hash,
    ),
  }
}
