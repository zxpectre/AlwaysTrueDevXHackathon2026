//// Validity-range predicates.
////
//// Implements DEF-BEFORE, DEF-AFTER, R-TIME-01 and R-TIME-02. Bounds are
//// compared by value, regardless of their inclusive flag (OPEN-14, resolved):
//// the ledger presents the upper bound as exclusive and the lower bound as
//// inclusive, and the protocol compares the presented values.

use aiken/interval.{Finite}
use cardano/transaction.{ValidityRange}

/// The finite upper bound of `range`, exactly as presented in the script
/// context (R-TIME-02), or `None` when unbounded.
pub fn upper_bound(range: ValidityRange) -> Option<Int> {
  when range.upper_bound.bound_type is {
    Finite(upper) -> Some(upper)
    _ -> None
  }
}

/// DEF-BEFORE: `range` has a finite upper bound `<= point`. An unbounded
/// upper side is never before any point (R-TIME-01).
pub fn is_before(range: ValidityRange, point: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(upper) -> upper <= point
    _ -> False
  }
}

/// DEF-AFTER: `range` has a finite lower bound `> point`. An unbounded lower
/// side is never after any point (R-TIME-01).
pub fn is_after(range: ValidityRange, point: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(lower) -> lower > point
    _ -> False
  }
}
