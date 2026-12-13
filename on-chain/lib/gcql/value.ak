//// Value arithmetic and the single value comparison of the protocol.
////
//// Implements DEF-VALUE-MATCH, R-OUT-03, R-PAY-01 and R-PAY-07.

use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{AssetName, Assets, Lovelace, PolicyId, Tokens}
use gcql/types.{AssetList}

/// Turns an `amount` into `Assets`. Fails if the list is malformed: duplicate
/// policies or asset names, unsorted asset names, empty inner lists or zero
/// quantities.
pub fn from_asset_list(amount: AssetList) -> Assets {
  assets.from_asset_list(amount)
}

/// DEF-VALUE-MATCH: `actual` holds exactly the owed quantity of every non-ADA
/// asset, no other non-ADA asset, and at least the owed amount of ADA.
pub fn matches(actual: Assets, owed: Assets) -> Bool {
  let owed_data: Data = owed
  assets.match(actual, owed_data, fn(have, need) { have >= need })
}

/// An ADA-only value of `quantity` lovelace.
pub fn lovelace(quantity: Lovelace) -> Assets {
  assets.from_lovelace(quantity)
}

/// R-PAY-01: every quantity of `amount` is non-negative and does not exceed
/// the quantity of the same asset in `balance`.
///
/// Equivalent to `amount >= 0` and `balance − amount >= 0` asset by asset (an
/// absent asset counts as 0), decided by a single merge walk in linear time
/// without building any intermediate value. It relies on two invariants of
/// `Assets`: entries are sorted by policy and then by asset name, and no
/// quantity is 0. So an asset of `amount` that `balance` lacks is never
/// within it, and the walk only has to skip entries of `balance`.
pub fn is_within(amount: Assets, balance: Assets) -> Bool {
  policies_within(
    dict.to_pairs(assets.to_dict(amount)),
    dict.to_pairs(assets.to_dict(balance)),
  )
}

fn policies_within(
  amount: Pairs<PolicyId, Tokens>,
  balance: Pairs<PolicyId, Tokens>,
) -> Bool {
  when amount is {
    [] -> list.all(balance, fn(Pair(_, held)) { tokens_within([], held) })
    [Pair(policy, tokens), ..rest] ->
      when balance is {
        [] -> False
        [Pair(held_policy, held), ..held_rest] ->
          if policy == held_policy {
            and {
              tokens_within(dict.to_pairs(tokens), held),
              policies_within(rest, held_rest),
            }
          } else {
            and {
              tokens_within([], held),
              policies_within(amount, held_rest),
            }
          }
      }
  }
}

fn tokens_within(amount: Pairs<AssetName, Int>, balance: Tokens) -> Bool {
  do_tokens_within(amount, dict.to_pairs(balance))
}

fn do_tokens_within(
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
              0 <= quantity,
              quantity <= held,
              do_tokens_within(rest, held_rest),
            }
          } else {
            and {
              held >= 0,
              do_tokens_within(amount, held_rest),
            }
          }
      }
  }
}

/// R-OUT-03 for the successor of a Release: `actual` matches the remainder
/// `balance − amount`.
///
/// Verified as `actual + amount` matching `balance`, which is equivalent
/// (non-ADA quantities equal, ADA at least) and avoids computing the
/// difference.
pub fn matches_remainder(
  actual: Assets,
  amount: Assets,
  balance: Assets,
) -> Bool {
  matches(assets.merge(actual, amount), balance)
}

/// The remainder `balance − amount` is empty. Both values are in canonical
/// form, so this is plain equality.
pub fn is_spent_exactly(amount: Assets, balance: Assets) -> Bool {
  amount == balance
}

/// The merchant's share of an escrow: `amount` minus `release_fee` lovelace.
pub fn merchant_share(amount: Assets, release_fee: Lovelace) -> Assets {
  assets.add(amount, assets.ada_policy_id, assets.ada_asset_name, -release_fee)
}

/// R-PAY-07: the ADA in `amount` is at least `release_fee`, and
/// `amount − release_fee` is not empty (more ADA than `release_fee`, or at
/// least one non-ADA asset).
pub fn covers_release_fee(amount: Assets, release_fee: Lovelace) -> Bool {
  and {
    assets.lovelace_of(amount) >= release_fee,
    !assets.is_zero(merchant_share(amount, release_fee)),
  }
}
