//// Spend entry point of the GCQL-2026 validator, as a library function so that
//// tests can exercise the exact validator logic.
////
//// Every protocol address commits to its parameters through its stake
//// credential, so the validator ignores datums (R-GEN-02) and re-derives
//// everything from the redeemer.
////
//// Each spent script input runs the validator, and every run checks that its
//// own input commits to the parameters of its redeemer (R-GEN-03). Only the
//// run for the marker input (the lowest script input) then checks the whole
//// transaction: that all script inputs share its commitment (R-INP-01), R-INP-02
//// for escrows, and the operation. That run always happens, because the marker
//// input is itself a script input of this validator. Since every run's
//// commitment equals the marker's, all runs agree on the parameters.

use cardano/address.{Script}
use cardano/transaction.{OutputReference, Transaction}
use gcql/address as gaddress
use gcql/inputs
use gcql/operations.{Context}
use gcql/types.{
  Action, Config, Escrow, EscrowRefundMerchant, EscrowRefundOwner,
  EscrowRefundThird, Instrument, Params, Pay, RefundOwner, RefundRescue, Release,
}

/// Validates the spend of `own_ref` with redeemer `action`.
pub fn validate(
  config: Config,
  action: Action,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  let run = run(config, own_ref, tx, _, _)
  when action is {
    Pay { params, link, escrow } ->
      run(Instrument(params), operations.pay(_, params, link, escrow))
    RefundOwner { params, link } ->
      run(Instrument(params), operations.refund_owner(_, params, link))
    RefundRescue { params, link } ->
      run(Instrument(params), operations.refund_rescue(_, params, link))
    EscrowRefundOwner { escrow, link } ->
      run(Escrow(escrow), operations.escrow_refund_owner(_, escrow, link))
    EscrowRefundMerchant { escrow } ->
      run(Escrow(escrow), operations.escrow_refund_merchant(_, escrow))
    EscrowRefundThird { escrow } ->
      run(Escrow(escrow), operations.escrow_refund_third(_, escrow))
    Release { escrow } -> run(Escrow(escrow), operations.release(_, escrow))
  }
}

fn run(
  config: Config,
  own_ref: OutputReference,
  tx: Transaction,
  params: Params,
  operation: fn(Context) -> Bool,
) -> Bool {
  let own_input = transaction.resolve_input(tx.inputs, own_ref)
  expect Script(own_hash) = own_input.address.payment_credential
  let stake = gaddress.expected_stake(params)
  let script_inputs = inputs.script_inputs(tx.inputs, own_hash)
  and {
    // R-GEN-03.
    own_input.address.stake_credential == stake,
    or {
      inputs.marker(script_inputs) != own_ref,
      and {
        // R-INP-01.
        inputs.share_stake(script_inputs, stake),
        // R-INP-02.
        when params is {
          Escrow(_) -> inputs.is_single(script_inputs)
          Instrument(_) -> True
        },
        operation(
          Context {
            own_hash,
            outputs: tx.outputs,
            balance: inputs.balance(script_inputs),
            marker: own_ref,
            range: tx.validity_range,
            config,
            tx,
          },
        ),
      },
    },
  }
}
