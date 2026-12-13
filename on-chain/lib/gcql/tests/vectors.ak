//// Test vectors (R-VEC-01), computed with the same functions the validator
//// runs and pinned here. A change to any type layout or hash breaks these
//// tests (R-ADDR-06).
////
//// Inputs: the `test_kit` fixtures (instrument locked with `x_0` of the chain
//// seeded by 32 bytes of 0x01, windows of 1 h and 2 h, `Pay` upper bound
//// 1 000 000 000 ms, fallback fees).

use aiken/builtin
use aiken/primitive/bytearray
use gcql/address as gaddress
use gcql/inputs
use gcql/protocol
use gcql/test_kit.{
  ada, ada_amount, escrow, escrow_input, instrument, mixed_amount, out_ref,
  staked_merchant_addr, x0, x1, x2, x3,
}
use gcql/types.{Escrow, EscrowParams, Instrument, Params}

fn show(label: String, bytes: ByteArray) -> ByteArray {
  trace label: bytearray.to_hex(bytes)
  bytes
}

fn vector(label: String, params: Params) -> (ByteArray, ByteArray) {
  (
    show(label, builtin.serialise_data(params)),
    show(label, gaddress.params_hash(params)),
  )
}

// ## Item 1: serialise_data and blake2b_224

test vec_instrument() {
  let (cbor, hash) = vector(@"instrument", Instrument(instrument()))
  and {
    cbor == #"d8799fd8799f01005820a8a8487f8d19f177d8e3702d1b49ab63ab2bca5b8a78ebe46b1eab7f35305db91a0036ee801a006ddd00ffff",
    hash == #"23f151e3ac5ef1dd513cffdfd8d65246871275807898bb21a25e9f19",
  }
}

test vec_escrow_ada_amount() {
  let (cbor, hash) = vector(@"escrow-ada", Escrow(escrow(ada_amount())))
  and {
    cbor == #"d87a9fd8799fd8799fd8799f581cd3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3ffd87a80ffa140a1401a00989680d8799fd8799f581ce5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5ffd87a80ff1a001e84801a001e84801a3bd1b8801a3c08a700d8799f010058207c080ea680e202236f58670133a9931c2af03059f52e617d95cd12a978c3a6ca1a0036ee801a006ddd00ffffff",
    hash == #"c647e3b33d0dc71a159efa9f28618ee1b4f7d6d526a282da6870236c",
  }
}

test vec_escrow_multi_asset_amount() {
  let (cbor, hash) = vector(@"escrow-multi", Escrow(escrow(mixed_amount())))
  and {
    cbor == #"d87a9fd8799fd8799fd8799f581cd3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3ffd87a80ffa240a1401a00989680581cc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2a143746f6b05d8799fd8799f581ce5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5ffd87a80ff1a001e84801a001e84801a3bd1b8801a3c08a700d8799f010058207c080ea680e202236f58670133a9931c2af03059f52e617d95cd12a978c3a6ca1a0036ee801a006ddd00ffffff",
    hash == #"b1a5ef249123e55099d36274c44e2b74609045432f3c6ec1f1101e29",
  }
}

test vec_escrow_empty_amount() {
  let (cbor, hash) = vector(@"escrow-empty", Escrow(escrow([])))
  and {
    cbor == #"d87a9fd8799fd8799fd8799f581cd3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3ffd87a80ffa0d8799fd8799f581ce5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5ffd87a80ff1a001e84801a001e84801a3bd1b8801a3c08a700d8799f010058207c080ea680e202236f58670133a9931c2af03059f52e617d95cd12a978c3a6ca1a0036ee801a006ddd00ffffff",
    hash == #"056a5abaf7e3cfdade27d19d17f2f2eb89798d246e5b129904641c07",
  }
}

test vec_escrow_staked_merchant() {
  let e = EscrowParams {
    ..escrow(ada_amount()),
    merchant_addr: staked_merchant_addr(),
  }
  let (cbor, hash) = vector(@"escrow-staked", Escrow(e))
  and {
    cbor == #"d87a9fd8799fd8799fd8799f581cd3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3ffd8799fd8799fd8799f581cf7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7ffffffffa140a1401a00989680d8799fd8799f581ce5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5ffd87a80ff1a001e84801a001e84801a3bd1b8801a3c08a700d8799f010058207c080ea680e202236f58670133a9931c2af03059f52e617d95cd12a978c3a6ca1a0036ee801a006ddd00ffffff",
    hash == #"dc2b2293d23d0d5e023edbaa883e800dfed7fc8591bd146dfa509e7c",
  }
}

// ## Item 3: hash chain

test vec_chain() {
  and {
    show(@"x3", x3) == #"0101010101010101010101010101010101010101010101010101010101010101",
    show(@"x2", x2()) == #"f40ceaf86e5776923332b8d8fd3bef849cadb19c6996bc272af1f648d9566a4c",
    show(@"x1", x1()) == #"7c080ea680e202236f58670133a9931c2af03059f52e617d95cd12a978c3a6ca",
    show(@"x0", x0()) == #"a8a8487f8d19f177d8e3702d1b49ab63ab2bca5b8a78ebe46b1eab7f35305db9",
  }
}

// ## Item 4: cancelUntil and creditUntil

test vec_windows() {
  let e = escrow(ada_amount())
  and {
    e.cancel_until == 1_003_600_000,
    e.credit_until == 1_007_200_000,
  }
}

// ## Item 5: marker with several script inputs

test vec_marker() {
  let e = escrow(ada_amount())
  // Inputs as the ledger presents them, sorted by (transaction id, index):
  // a non-script input first, then three script inputs.
  let tx_inputs = [
    test_kit.wallet_input(0),
    escrow_input(0, e, ada(1)),
    escrow_input(1, e, ada(1)),
    escrow_input(2, e, ada(1)),
  ]
  inputs.marker(inputs.script_inputs(tx_inputs, test_kit.own_hash)) == out_ref(
    0,
  )
}

// ## Protocol constants
//
// Each value of `gcql/protocol` against the literal PROTOCOL.md states, so a
// constant cannot drift from the specification unnoticed.

test vec_protocol_constants() {
  and {
    // PARAM-MIN-RELEASE-FEE: 1 000 000 lovelace.
    protocol.min_release_fee == 1_000_000,
    // R-PAY-04: `E.sweepFee` ≥ 0.
    protocol.min_sweep_fee == 0,
    // PARAM-FALLBACK-RELEASE-FEE: 2 000 000 lovelace.
    protocol.fallback_release_fee == 2_000_000,
    // PARAM-FALLBACK-SWEEP-FEE: 2 000 000 lovelace, twice the initial
    // settings `sweepFee` of 1 000 000 lovelace (OPEN-06).
    protocol.initial_sweep_fee == 1_000_000,
    protocol.fallback_sweep_fee == 2_000_000,
    protocol.fallback_sweep_fee == 2 * protocol.initial_sweep_fee,
    // OPEN-03, R-LINK-01: a link is 32 bytes; `k` is 1 or 2.
    protocol.link_length == 32,
    protocol.min_depth == 1,
    protocol.max_depth == 2,
    // R-AUTH-03: depth 1 for OP-PAY and OP-REFUND-RESCUE, depth 2 for
    // OP-REFUND-OWNER.
    protocol.pay_depth == 1,
    protocol.refund_rescue_depth == 1,
    protocol.refund_owner_depth == 2,
    // OP-REFUND-ESCROW-EARLY and -LATE: depth 1 relative to
    // `E.succParams.lock`.
    protocol.escrow_refund_owner_depth == 1,
    // DEF-WELL-FORMED: 28-byte credential hashes.
    protocol.credential_hash_length == 28,
  }
}
