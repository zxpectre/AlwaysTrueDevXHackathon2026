//// Protocol address derivation and address well-formedness.
////
//// Implements R-ADDR-01 to R-ADDR-05, R-GEN-03, DEF-WELL-FORMED and the
//// merchant part of R-PAY-05.

use aiken/builtin
use aiken/crypto.{ScriptHash, blake2b_224}
use aiken/primitive/bytearray
use cardano/address.{
  Address, Credential, Inline, Pointer, Script, StakeCredential, VerificationKey,
}
use gcql/protocol
use gcql/types.{Escrow, EscrowParams, Instrument, InstrumentParams, Params}

/// `blake2b_224(serialise_data(P))`: the stake credential hash of the
/// protocol address committing to `params` (R-ADDR-01).
pub fn params_hash(params: Params) -> ScriptHash {
  blake2b_224(builtin.serialise_data(params))
}

/// The protocol address for `params`: the validator's script hash as payment
/// credential and a script-type stake credential equal to `params_hash`
/// (R-ADDR-01). The address of an instrument or successor uses `Instrument`
/// parameters and the address of an escrow uses `Escrow` ones (R-ADDR-03).
pub fn protocol_address(own_hash: ScriptHash, params: Params) -> Address {
  Address {
    payment_credential: Script(own_hash),
    stake_credential: expected_stake(params),
  }
}

/// `params` with `lock` replaced by `link` (R-ADDR-04, R-ADDR-05).
pub fn with_lock(params: InstrumentParams, link: ByteArray) -> InstrumentParams {
  InstrumentParams { ..params, lock: link }
}

/// Address of the instrument or successor with parameters `params`.
pub fn instrument_address(
  own_hash: ScriptHash,
  params: InstrumentParams,
) -> Address {
  protocol_address(own_hash, Instrument(params))
}

/// Address of the escrow with parameters `escrow`.
pub fn escrow_address(own_hash: ScriptHash, escrow: EscrowParams) -> Address {
  protocol_address(own_hash, Escrow(escrow))
}

/// The stake credential every input spent under `params` must carry
/// (R-GEN-03).
pub fn expected_stake(params: Params) -> Option<StakeCredential> {
  Some(Inline(Script(params_hash(params))))
}

/// DEF-WELL-FORMED: the payment credential is a 28-byte hash, the stake part
/// is absent or a 28-byte credential, and the address is not a pointer
/// address.
pub fn is_well_formed(address: Address) -> Bool {
  and {
    is_hash_28(address.payment_credential),
    when address.stake_credential is {
      None -> True
      Some(Inline(credential)) -> is_hash_28(credential)
      Some(Pointer { .. }) -> False
    },
  }
}

/// The payment credentials of `left` and `right` are equal.
pub fn same_payment_credential(left: Address, right: Address) -> Bool {
  left.payment_credential == right.payment_credential
}

/// `address` is a protocol address, i.e. its payment credential is the
/// validator's script hash (DEF-PROTOCOL-ADDRESS).
pub fn is_protocol_address(address: Address, own_hash: ScriptHash) -> Bool {
  address.payment_credential == Script(own_hash)
}

/// R-PAY-05 for the merchant: a merchant at a protocol address has a script
/// stake credential, without which no output there could ever be spent
/// (R-GEN-03). Any other merchant address passes.
pub fn is_spendable_merchant(address: Address, own_hash: ScriptHash) -> Bool {
  !is_protocol_address(address, own_hash) || when address.stake_credential is {
    Some(Inline(Script(_))) -> True
    _ -> False
  }
}

fn is_hash_28(credential: Credential) -> Bool {
  when credential is {
    VerificationKey(hash) ->
      bytearray.length(hash) == protocol.credential_hash_length
    Script(hash) -> bytearray.length(hash) == protocol.credential_hash_length
  }
}
