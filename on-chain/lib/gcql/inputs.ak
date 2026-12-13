//// Script inputs, balance and marker.
////
//// Implements DEF-SCRIPT-INPUT, DEF-BALANCE, DEF-MARKER, R-INP-01 and
//// R-INP-02.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{StakeCredential}
use cardano/assets.{Assets}
use cardano/transaction.{Input, OutputReference}
use gcql/address as gaddress

/// DEF-SCRIPT-INPUT: the inputs at a protocol address, in transaction order.
pub fn script_inputs(inputs: List<Input>, own_hash: ScriptHash) -> List<Input> {
  list.filter(inputs, is_script_input(_, own_hash))
}

/// DEF-MARKER: the output reference of the script input that is lowest in
/// (transaction id, output index) order. The ledger presents inputs sorted in
/// that order, so it is the first of `script_inputs` (which keeps transaction
/// order). Fails if there is none.
pub fn marker(script_inputs: List<Input>) -> OutputReference {
  expect [first, ..] = script_inputs
  first.output_reference
}

/// DEF-BALANCE: the sum of the values of `script_inputs`.
pub fn balance(script_inputs: List<Input>) -> Assets {
  list.foldl(
    script_inputs,
    assets.zero,
    fn(input, total) { assets.merge(total, input.output.value) },
  )
}

/// R-INP-01: every script input carries the stake credential `stake`.
pub fn share_stake(
  script_inputs: List<Input>,
  stake: Option<StakeCredential>,
) -> Bool {
  list.all(
    script_inputs,
    fn(input) { input.output.address.stake_credential == stake },
  )
}

/// R-INP-02: exactly one script input.
pub fn is_single(script_inputs: List<Input>) -> Bool {
  when script_inputs is {
    [_] -> True
    _ -> False
  }
}

fn is_script_input(input: Input, own_hash: ScriptHash) -> Bool {
  gaddress.is_protocol_address(input.output.address, own_hash)
}
