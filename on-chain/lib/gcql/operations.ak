//// The operations of PROTOCOL.md §5.
////
//// Each function checks one operation over the whole transaction: its
//// authorization, inputs, preconditions, outputs, fees and time windows. They
//// assume `spend.validate` already established R-GEN-03 (the spent input
//// commits to the action's parameters), R-INP-01 (all script inputs share
//// that commitment) and, for escrows, R-INP-02 (exactly one script input).

use aiken/crypto.{ScriptHash}
use cardano/assets.{Assets}
use cardano/transaction.{Output, OutputReference, Transaction, ValidityRange}
use gcql/address as gaddress
use gcql/auth
use gcql/fees
use gcql/link
use gcql/outputs
use gcql/protocol
use gcql/time
use gcql/types.{Config, EscrowParams, FeeSettings, InstrumentParams}
use gcql/value

/// What every operation needs to know about the transaction, computed once by
/// the validator.
///
/// Fields are ordered by how often the operations read them, and the
/// transaction fields the operations use are copied out of `tx` once.
pub type Context {
  /// The validator's script hash (payment credential of protocol addresses).
  own_hash: ScriptHash,
  /// The transaction's outputs.
  outputs: List<Output>,
  /// DEF-BALANCE.
  balance: Assets,
  /// DEF-MARKER.
  marker: OutputReference,
  /// The transaction's validity range.
  range: ValidityRange,
  config: Config,
  tx: Transaction,
}

// ## Instrument and successor operations

/// OP-PAY: a depth-1 link moves the balance into the escrow `escrow`.
pub fn pay(
  ctx: Context,
  params: InstrumentParams,
  link: ByteArray,
  escrow: EscrowParams,
) -> Bool {
  // R-TIME-02: a finite upper bound, used exactly as presented.
  expect Some(upper) = time.upper_bound(ctx.range)
  let fee_source = fee_source(ctx)
  and {
    // R-LINK-01, R-AUTH-03: depth 1 relative to `P.lock`.
    link.has_depth(link, params.lock, protocol.pay_depth),
    // R-TIME-03.
    0 <= params.cancel_window,
    params.cancel_window < params.credit_window,
    // R-PAY-08: successor parameters and windows as stated in OP-PAY.
    escrow.succ_params == gaddress.with_lock(params, link),
    escrow.cancel_until == upper + params.cancel_window,
    escrow.credit_until == upper + params.credit_window,
    // R-PAY-03: the recorded fees are the fee source's.
    escrow.treasury_addr == fee_source.treasury,
    escrow.release_fee == fee_source.release_fee,
    escrow.sweep_fee == fee_source.sweep_fee,
    // R-PAY-04 and R-PAY-05 for the treasury and fees.
    fees.is_valid(fee_source, ctx.own_hash),
    // R-PAY-02 and R-PAY-05 for the merchant: a merchant at a protocol
    // address (a card) must be spendable.
    gaddress.is_well_formed(escrow.merchant_addr),
    gaddress.is_spendable_merchant(escrow.merchant_addr, ctx.own_hash),
    // R-PAY-06.
    !gaddress.same_payment_credential(
      escrow.merchant_addr,
      escrow.treasury_addr,
    ),
    // R-PAY-01, which also requires `E.amount` in canonical form.
    value.is_within(escrow.amount, ctx.balance),
    // R-PAY-07.
    value.covers_release_fee(escrow.amount, escrow.release_fee),
    // Outputs: exactly one escrow output owed the balance.
    outputs.single_protocol_output(
      ctx.outputs,
      ctx.own_hash,
      gaddress.escrow_address(ctx.own_hash, escrow),
      value.matches(_, ctx.balance),
    ),
  }
}

/// OP-REFUND-OWNER: a depth-2 link moves the balance to the successor locked
/// with that link. No service fee and no time window.
pub fn refund_owner(
  ctx: Context,
  params: InstrumentParams,
  link: ByteArray,
) -> Bool {
  and {
    link.has_depth(link, params.lock, protocol.refund_owner_depth),
    pays_successor(ctx, gaddress.with_lock(params, link)),
  }
}

/// OP-REFUND-RESCUE: a depth-1 link moves the balance to the successor locked
/// with that link, and the party submitting the transaction pays the fee
/// source's `sweepFee` to its treasury.
pub fn refund_rescue(
  ctx: Context,
  params: InstrumentParams,
  link: ByteArray,
) -> Bool {
  let fee_source = fee_source(ctx)
  and {
    link.has_depth(link, params.lock, protocol.refund_rescue_depth),
    fees.is_valid(fee_source, ctx.own_hash),
    pays_successor(ctx, gaddress.with_lock(params, link)),
    outputs.pays_sweep_fee(
      ctx.outputs,
      fee_source.treasury,
      fee_source.sweep_fee,
      ctx.marker,
    ),
  }
}

// ## Escrow operations

/// OP-REFUND-ESCROW-EARLY and OP-REFUND-ESCROW-LATE authorized by the owner
/// with a depth-1 link relative to `E.succParams.lock` (R-AUTH-02). The
/// successor is locked with that link (R-ADDR-05).
pub fn escrow_refund_owner(
  ctx: Context,
  escrow: EscrowParams,
  link: ByteArray,
) -> Bool {
  and {
    link.has_depth(
      link,
      escrow.succ_params.lock,
      protocol.escrow_refund_owner_depth,
    ),
    escrow_refund_by_party(
      ctx,
      escrow,
      gaddress.with_lock(escrow.succ_params, link),
    ),
  }
}

/// OP-REFUND-ESCROW-EARLY and OP-REFUND-ESCROW-LATE authorized by the merchant
/// (R-AUTH-01). The successor is `E.succParams` (R-ADDR-05).
pub fn escrow_refund_merchant(ctx: Context, escrow: EscrowParams) -> Bool {
  and {
    auth.merchant_authorized(ctx.tx, escrow.merchant_addr.payment_credential),
    escrow_refund_by_party(ctx, escrow, escrow.succ_params),
  }
}

/// OP-REFUND-ESCROW-THIRD: any party, before `cancelUntil`, pays the recorded
/// `sweepFee` and refunds to `E.succParams`.
pub fn escrow_refund_third(ctx: Context, escrow: EscrowParams) -> Bool {
  and {
    time.is_before(ctx.range, escrow.cancel_until),
    pays_successor(ctx, escrow.succ_params),
    outputs.pays_sweep_fee(
      ctx.outputs,
      escrow.treasury_addr,
      escrow.sweep_fee,
      ctx.marker,
    ),
  }
}

/// OP-RELEASE: any party, after `creditUntil`, pays `amount − releaseFee` to
/// the merchant, `releaseFee` to the treasury, and the remainder, if any, to
/// `E.succParams`.
pub fn release(ctx: Context, escrow: EscrowParams) -> Bool {
  let amount = escrow.amount
  // R-OUT-03, R-OUT-04: the merchant's debt. Matching it also makes the
  // non-ADA part of `E.amount` canonical (see `value.has_canonical_lovelace`).
  let merchant = outputs.settling_output(
    ctx.outputs,
    escrow.merchant_addr,
    value.merchant_share(amount, escrow.release_fee),
    ctx.marker,
  )
  when merchant is {
    None -> False
    Some(merchant) -> and {
        // `E.amount` in canonical form, which the checks below rely on.
        value.has_canonical_lovelace(amount),
        time.is_after(ctx.range, escrow.credit_until),
        outputs.has_settling_output(
          ctx.outputs,
          escrow.treasury_addr,
          value.lovelace(escrow.release_fee),
          ctx.marker,
        ),
        // INV-06: the successor is paid only when the remainder is not
        // empty.
        // R-OUT-01 and R-OUT-02: besides the successor, only outputs that pay
        // a merchant at a protocol address with the marker.
        if value.is_spent_exactly(amount, ctx.balance) {
          outputs.release_no_protocol_output(
            ctx.outputs,
            ctx.own_hash,
            escrow.merchant_addr,
            ctx.marker,
          )
        } else {
          outputs.release_protocol_output(
            ctx.outputs,
            ctx.own_hash,
            gaddress.instrument_address(ctx.own_hash, escrow.succ_params),
            value.matches_remainder(_, merchant.value, amount, ctx.balance),
            escrow.merchant_addr,
            ctx.marker,
          )
        },
      }
  }
}

// ## Shared checks

/// The early or late refund of an escrow by its owner or merchant, once the
/// authorization holds: before `cancelUntil` it is free
/// (OP-REFUND-ESCROW-EARLY); after `cancelUntil` and before `creditUntil` the
/// recorded `sweepFee` is paid (OP-REFUND-ESCROW-LATE). Any other range fails.
fn escrow_refund_by_party(
  ctx: Context,
  escrow: EscrowParams,
  successor: InstrumentParams,
) -> Bool {
  let range = ctx.range
  and {
    pays_successor(ctx, successor),
    if time.is_before(range, escrow.cancel_until) {
      True
    } else {
      and {
        time.is_after(range, escrow.cancel_until),
        time.is_before(range, escrow.credit_until),
        outputs.pays_sweep_fee(
          ctx.outputs,
          escrow.treasury_addr,
          escrow.sweep_fee,
          ctx.marker,
        ),
      }
    },
  }
}

/// The only protocol output is the successor with parameters `successor`,
/// owed the full balance (INV-05).
fn pays_successor(ctx: Context, successor: InstrumentParams) -> Bool {
  outputs.single_protocol_output(
    ctx.outputs,
    ctx.own_hash,
    gaddress.instrument_address(ctx.own_hash, successor),
    value.matches(_, ctx.balance),
  )
}

/// DEF-FEE-SOURCE for `OP-PAY` and `OP-REFUND-RESCUE` (R-SET-04).
fn fee_source(ctx: Context) -> FeeSettings {
  fees.resolve(ctx.config, ctx.tx.reference_inputs, ctx.range)
}
