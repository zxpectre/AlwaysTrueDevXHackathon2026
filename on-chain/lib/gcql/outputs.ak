//// Output checks.
////
//// Implements R-OUT-01 to R-OUT-04 and INV-10.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Address}
use cardano/assets.{Assets}
use cardano/transaction.{Datum, InlineDatum, NoDatum, Output, OutputReference}
use gcql/address as gaddress
use gcql/value

/// R-OUT-01 and R-OUT-02 when the operation creates one protocol output: the
/// transaction has exactly one output at a protocol address, it is at
/// `address`, carries neither a datum nor a reference script, and its value
/// satisfies `settles` (R-OUT-03, given by the caller).
pub fn single_protocol_output(
  outputs: List<Output>,
  own_hash: ScriptHash,
  address: Address,
  settles: fn(Assets) -> Bool,
) -> Bool {
  when protocol_outputs(outputs, own_hash) is {
    [output] -> and {
        output.address == address,
        output.datum == NoDatum,
        output.reference_script == None,
        settles(output.value),
      }
    _ -> False
  }
}

/// R-OUT-01 when the operation creates no protocol output.
pub fn no_protocol_output(outputs: List<Output>, own_hash: ScriptHash) -> Bool {
  protocol_outputs(outputs, own_hash) == []
}

/// R-OUT-01 and R-OUT-02 in `OP-RELEASE` with a remainder: apart from the
/// outputs that pay `merchant` with the marker (`is_merchant_payment`), the
/// transaction has exactly one protocol output, as in `single_protocol_output`.
pub fn release_protocol_output(
  outputs: List<Output>,
  own_hash: ScriptHash,
  address: Address,
  settles: fn(Assets) -> Bool,
  merchant: Address,
  marker: OutputReference,
) -> Bool {
  single_protocol_output(
    unmarked_outputs(outputs, merchant, marker),
    own_hash,
    address,
    settles,
  )
}

/// R-OUT-01 and R-OUT-02 in `OP-RELEASE` without a remainder: no protocol
/// output other than those that pay `merchant` with the marker.
pub fn release_no_protocol_output(
  outputs: List<Output>,
  own_hash: ScriptHash,
  merchant: Address,
  marker: OutputReference,
) -> Bool {
  no_protocol_output(unmarked_outputs(outputs, merchant, marker), own_hash)
}

/// The outputs other than a merchant payment: an output at `merchant`
/// carrying exactly `marker` as inline datum and no reference script. A datum
/// hash or a reference script keeps the output in the list, so it still
/// counts as a protocol output and fails R-OUT-01/02.
fn unmarked_outputs(
  outputs: List<Output>,
  merchant: Address,
  marker: OutputReference,
) -> List<Output> {
  let datum = marker_datum(marker)
  list.filter(outputs, fn(output) { !and {
        output.address == merchant,
        output.datum == datum,
        output.reference_script == None,
      } })
}

/// R-OUT-03 and R-OUT-04 for a debt to a merchant or to the treasury: some
/// output is at `address`, matches `owed` (the `Data` of an `Assets` or of a
/// canonical `AssetList`), and carries `marker` as inline datum. Existence suffices (OPEN-10, resolved); the marker keeps each output
/// from settling two debts.
pub fn has_settling_output(
  outputs: List<Output>,
  address: Address,
  owed: Data,
  marker: OutputReference,
) -> Bool {
  list.any(outputs, settles(_, address, owed, marker_datum(marker)))
}

/// The first output that `has_settling_output` accepts, if any.
pub fn settling_output(
  outputs: List<Output>,
  address: Address,
  owed: Data,
  marker: OutputReference,
) -> Option<Output> {
  list.find(outputs, settles(_, address, owed, marker_datum(marker)))
}

fn marker_datum(marker: OutputReference) -> Datum {
  let marker_data: Data = marker
  InlineDatum(marker_data)
}

fn settles(output: Output, address: Address, owed: Data, marker: Datum) -> Bool {
  and {
    output.address == address,
    output.datum == marker,
    value.matches(output.value, owed),
  }
}

/// The `sweepFee` debt of a refund: an ADA-only output of `sweep_fee` to
/// `treasury` carrying the marker. A `sweep_fee` of 0 requires no output
/// (OPEN-11, resolved).
pub fn pays_sweep_fee(
  outputs: List<Output>,
  treasury: Address,
  sweep_fee: Int,
  marker: OutputReference,
) -> Bool {
  sweep_fee == 0 || has_settling_output(
    outputs,
    treasury,
    value.lovelace(sweep_fee),
    marker,
  )
}

fn protocol_outputs(outputs: List<Output>, own_hash: ScriptHash) -> List<Output> {
  list.filter(
    outputs,
    fn(output) { gaddress.is_protocol_address(output.address, own_hash) },
  )
}
