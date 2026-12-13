//// Value arithmetic and the single value comparison of the protocol.
////
//// Implements DEF-VALUE-MATCH, R-OUT-03, R-PAY-01, R-PAY-07 and the value
//// arithmetic of OP-RELEASE.
////
//// `E.amount` arrives in the redeemer as an `AssetList`. The validator never
//// converts it to `Assets`: converting validates and rebuilds every entry,
//// which dominated the cost of `Pay` and `Release`. Instead, the functions
//// below read the list directly and require it in canonical form, the form
//// of every ledger value (OPEN-01: a map from policy id to a map from asset
//// name to quantity):
////
//// - policies strictly ascending, each with at least one asset;
//// - asset names strictly ascending within their policy;
//// - no quantity equal to 0.
////
//// A canonical `AssetList` has the same `Data` encoding as the `Assets` it
//// denotes, so it can be compared with DEF-VALUE-MATCH directly.
////
//// Walking a value asset by asset in Aiken costs several thousand memory
//// units per asset, while comparing whole maps with `Data` equality is a
//// single builtin. So wherever the rules allow it, the checks below compare
//// whole policies or whole values instead of walking their assets.

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{AssetName, Assets, Lovelace, PolicyId, Tokens}
use gcql/types.{AssetList}

// ## Comparing

/// DEF-VALUE-MATCH: `actual` holds exactly the owed quantity of every non-ADA
/// asset, no other non-ADA asset, and at least the owed amount of ADA.
/// `owed` is the `Data` of an `Assets` or of a canonical `AssetList`.
pub fn matches(actual: Assets, owed: Data) -> Bool {
  assets.match(actual, owed, fn(have, need) { have >= need })
}

/// An ADA-only value of `quantity` lovelace.
pub fn lovelace(quantity: Lovelace) -> Assets {
  assets.from_lovelace(quantity)
}

// ## Canonical form

/// The ADA policy of `amount`, if any, is in canonical form: asset names
/// strictly ascending and no quantity equal to 0.
///
/// `Release` checks only this part. The rest of `E.amount` is canonical
/// whenever the merchant output matches `E.amount − E.releaseFee`: matching
/// compares every non-ADA policy with the output's value by `Data` equality,
/// and a ledger value is always canonical.
pub fn has_canonical_lovelace(amount: AssetList) -> Bool {
  when amount is {
    [Pair(policy, tokens), ..] ->
      policy != assets.ada_policy_id || names_canonical(tokens)
    [] -> True
  }
}

fn names_canonical(tokens: Pairs<AssetName, Int>) -> Bool {
  when tokens is {
    [] -> False
    [Pair(name, quantity), ..rest] -> and {
        quantity != 0,
        names_after(name, rest),
      }
  }
}

fn names_after(previous: AssetName, tokens: Pairs<AssetName, Int>) -> Bool {
  when tokens is {
    [] -> True
    [Pair(name, quantity), ..rest] -> and {
        builtin.less_than_bytearray(previous, name),
        quantity != 0,
        names_after(name, rest),
      }
  }
}

// ## R-PAY-01

/// R-PAY-01: `amount` is canonical, and every quantity of `amount` is
/// non-negative and does not exceed the quantity of the same asset in
/// `balance`.
///
/// Equivalent to `amount >= 0` and `balance − amount >= 0` asset by asset (an
/// absent asset counts as 0), decided by a single merge walk in linear time
/// without building any value.
///
/// The walk only moves forward through `balance`, which is sorted, and an
/// entry of `amount` passes only when `balance` holds the same asset with at
/// least its (non-zero, hence positive) quantity. So an `amount` that is not
/// canonical (unsorted or repeated keys, an empty policy, a zero quantity)
/// never passes, and canonical form needs no separate check.
pub fn is_within(amount: AssetList, balance: Assets) -> Bool {
  policies_within(amount, dict.to_pairs(assets.to_dict(balance)))
}

fn policies_within(amount: AssetList, balance: Pairs<PolicyId, Tokens>) -> Bool {
  when amount is {
    [] ->
      list.all(
        balance,
        fn(Pair(_, held)) { tokens_within([], dict.to_pairs(held)) },
      )
    [Pair(policy, tokens), ..rest] ->
      when balance is {
        [] -> False
        [Pair(held_policy, held), ..held_rest] ->
          if policy == held_policy {
            and {
              tokens != [],
              tokens_within(tokens, dict.to_pairs(held)),
              policies_within(rest, held_rest),
            }
          } else {
            and {
              tokens_within([], dict.to_pairs(held)),
              policies_within(amount, held_rest),
            }
          }
      }
  }
}

fn tokens_within(
  amount: Pairs<AssetName, Int>,
  balance: Pairs<AssetName, Int>,
) -> Bool {
  when amount is {
    [] -> list.all(balance, fn(Pair(_, held)) { held >= 0 })
    [Pair(name, quantity), ..rest] ->
      when balance is {
        [] -> False
        [Pair(held_name, held), ..held_rest] ->
          if name == held_name {
            and {
              0 < quantity,
              quantity <= held,
              tokens_within(rest, held_rest),
            }
          } else {
            and {
              held >= 0,
              tokens_within(amount, held_rest),
            }
          }
      }
  }
}

// ## Release fee (R-PAY-07, OP-RELEASE)

/// The ADA in `amount`, in lovelace (0 when it has none).
pub fn lovelace_of(amount: AssetList) -> Lovelace {
  when amount is {
    [Pair(policy, [Pair(name, quantity), ..]), ..] ->
      if policy == assets.ada_policy_id && name == assets.ada_asset_name {
        quantity
      } else {
        0
      }
    _ -> 0
  }
}

/// The merchant's share of an escrow: `amount` minus `release_fee` lovelace,
/// in canonical form when `amount` is. An ADA quantity that reaches 0 is
/// dropped, as `assets.add` does.
pub fn merchant_share(amount: AssetList, release_fee: Lovelace) -> AssetList {
  when amount is {
    [Pair(policy, tokens), ..rest] ->
      if policy == assets.ada_policy_id {
        when add_lovelace(tokens, -release_fee) is {
          [] -> rest
          left -> [Pair(policy, left), ..rest]
        }
      } else {
        prepend_lovelace(amount, -release_fee)
      }
    [] -> prepend_lovelace(amount, -release_fee)
  }
}

/// `amount`, which has no ADA policy, with `delta` lovelace added.
fn prepend_lovelace(amount: AssetList, delta: Lovelace) -> AssetList {
  if delta == 0 {
    amount
  } else {
    [Pair(assets.ada_policy_id, [Pair(assets.ada_asset_name, delta)]), ..amount]
  }
}

fn add_lovelace(
  tokens: Pairs<AssetName, Int>,
  delta: Lovelace,
) -> Pairs<AssetName, Int> {
  when tokens is {
    [Pair(name, quantity), ..rest] ->
      if name == assets.ada_asset_name {
        if quantity + delta == 0 {
          rest
        } else {
          [Pair(name, quantity + delta), ..rest]
        }
      } else if delta == 0 {
        tokens
      } else {
        [Pair(assets.ada_asset_name, delta), ..tokens]
      }
    [] ->
      if delta == 0 {
        tokens
      } else {
        [Pair(assets.ada_asset_name, delta)]
      }
  }
}

/// R-PAY-07: the ADA in `amount` is at least `release_fee`, and
/// `amount − release_fee` is not empty (more ADA than `release_fee`, or at
/// least one non-ADA asset).
pub fn covers_release_fee(amount: AssetList, release_fee: Lovelace) -> Bool {
  and {
    lovelace_of(amount) >= release_fee,
    merchant_share(amount, release_fee) != [],
  }
}

// ## Remainder (OP-RELEASE)

/// The remainder `balance − amount` is empty, i.e. `amount` equals `balance`.
/// A canonical `amount` has the `Data` encoding of the equal `Assets`, so
/// this is one `Data` equality.
pub fn is_spent_exactly(amount: AssetList, balance: Assets) -> Bool {
  let amount: Data = amount
  let balance: Data = balance
  amount == balance
}

/// R-OUT-03 for the successor of a Release: `successor` matches the
/// remainder `balance − amount`, given a `merchant` output that matches
/// `amount − releaseFee` (so its non-ADA assets are exactly those of
/// `amount`).
///
/// Verified instead of computed: non-ADA, `successor = balance − amount`
/// holds exactly when `merchant + successor = balance`; ADA, the successor
/// holds at least `balance − amount`.
pub fn matches_remainder(
  successor: Assets,
  merchant: Assets,
  amount: AssetList,
  balance: Assets,
) -> Bool {
  and {
    assets.lovelace_of(successor) + lovelace_of(amount) >= assets.lovelace_of(
      balance,
    ),
    policies_sum(
      without_lovelace(merchant),
      without_lovelace(successor),
      without_lovelace(balance),
    ),
  }
}

fn without_lovelace(value: Assets) -> Pairs<PolicyId, Tokens> {
  when dict.to_pairs(assets.to_dict(value)) is {
    [Pair(policy, _), ..rest] as all ->
      if policy == assets.ada_policy_id {
        rest
      } else {
        all
      }
    [] -> []
  }
}

/// `left + right = total`, asset by asset, for three canonical values, in one
/// merge walk that builds nothing. A policy held by only one of `left` and
/// `right` is compared with `total` as a whole (`Data` equality); only
/// policies held by both are walked asset by asset. The sum is symmetric, so
/// the walk swaps `left` and `right` to keep the smaller key on the left.
fn policies_sum(
  left: Pairs<PolicyId, Tokens>,
  right: Pairs<PolicyId, Tokens>,
  total: Pairs<PolicyId, Tokens>,
) -> Bool {
  when left is {
    [] -> same(right, total)
    [Pair(left_policy, left_tokens) as entry, ..left_rest] ->
      when right is {
        [] -> same(left, total)
        [Pair(right_policy, right_tokens), ..right_rest] ->
          if left_policy == right_policy {
            let (total_tokens, total_rest) = when total is {
              [Pair(policy, tokens), ..total_rest] ->
                if policy == left_policy {
                  (dict.to_pairs(tokens), total_rest)
                } else {
                  ([], total)
                }
              [] -> ([], total)
            }
            and {
              tokens_sum(
                dict.to_pairs(left_tokens),
                dict.to_pairs(right_tokens),
                total_tokens,
              ),
              policies_sum(left_rest, right_rest, total_rest),
            }
          } else if builtin.less_than_bytearray(left_policy, right_policy) {
            when total is {
              [total_entry, ..total_rest] -> and {
                  same(entry, total_entry),
                  policies_sum(left_rest, right, total_rest),
                }
              [] -> False
            }
          } else {
            policies_sum(right, left, total)
          }
      }
  }
}

fn tokens_sum(
  left: Pairs<AssetName, Int>,
  right: Pairs<AssetName, Int>,
  total: Pairs<AssetName, Int>,
) -> Bool {
  when left is {
    [] -> same(right, total)
    [Pair(left_name, left_quantity), ..left_rest] ->
      when right is {
        [] -> same(left, total)
        [Pair(right_name, right_quantity), ..right_rest] ->
          if left_name == right_name {
            let quantity = left_quantity + right_quantity
            when total is {
              [Pair(name, total_quantity), ..total_rest] ->
                if name == left_name {
                  and {
                    total_quantity == quantity,
                    tokens_sum(left_rest, right_rest, total_rest),
                  }
                } else {
                  and {
                    quantity == 0,
                    tokens_sum(left_rest, right_rest, total),
                  }
                }
              [] -> and {
                  quantity == 0,
                  tokens_sum(left_rest, right_rest, total),
                }
            }
          } else if builtin.less_than_bytearray(left_name, right_name) {
            when total is {
              [Pair(name, total_quantity), ..total_rest] -> and {
                  name == left_name,
                  total_quantity == left_quantity,
                  tokens_sum(left_rest, right, total_rest),
                }
              [] -> False
            }
          } else {
            tokens_sum(right, left, total)
          }
      }
  }
}

/// `Data` equality, one builtin.
fn same(left: Data, right: Data) -> Bool {
  left == right
}
