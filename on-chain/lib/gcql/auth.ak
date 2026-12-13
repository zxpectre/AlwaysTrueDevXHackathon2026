//// Merchant authorization.
////
//// Implements R-AUTH-01: a verification-key merchant signs the transaction;
//// a script merchant is present in the withdrawals (withdraw-zero). Any
//// withdrawal amount is accepted (OPEN-13, resolved).

use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Credential, Script, VerificationKey}
use cardano/transaction.{Transaction}

/// The merchant credential `merchant` authorizes `tx`.
pub fn merchant_authorized(tx: Transaction, merchant: Credential) -> Bool {
  when merchant is {
    VerificationKey(key_hash) -> list.has(tx.extra_signatories, key_hash)
    Script(script_hash) -> pairs.has_key(tx.withdrawals, Script(script_hash))
  }
}
