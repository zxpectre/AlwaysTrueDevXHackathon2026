//// Hash-chain links and exact depth.
////
//// Implements DEF-LINK, DEF-DEPTH and R-LINK-01. A link is exactly
//// `protocol.link_length` bytes (OPEN-03, resolved: enforced on-chain).

use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use gcql/protocol

/// `H^k(link)`: `blake2b_256` applied exactly `k` times.
pub fn hash_n(link: ByteArray, k: Int) -> ByteArray {
  if k <= 0 {
    link
  } else {
    hash_n(blake2b_256(link), k - 1)
  }
}

/// `link` has depth exactly `k` relative to `lock` (DEF-DEPTH, R-LINK-01):
/// `link` is `protocol.link_length` bytes long, `k` is within
/// `protocol.min_depth..protocol.max_depth`, and `H^k(link) = lock`.
pub fn has_depth(link: ByteArray, lock: ByteArray, k: Int) -> Bool {
  and {
    protocol.min_depth <= k,
    k <= protocol.max_depth,
    bytearray.length(link) == protocol.link_length,
    hash_n(link, k) == lock,
  }
}
