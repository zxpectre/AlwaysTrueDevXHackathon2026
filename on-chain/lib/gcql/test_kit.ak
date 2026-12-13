//// Test fixtures and transaction builders. Used only by tests.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  ValidityRange, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings
use gcql/address as gaddress
use gcql/protocol
use gcql/spend
use gcql/types.{
  Action, AssetList, Config, EscrowParams, FeeSettings, Instrument,
  InstrumentParams, Params,
}
use gcql/value

// ## Identities

/// The validator's script hash in tests.
pub const own_hash: ScriptHash =
  #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

pub const settings_policy: ByteArray =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

pub const settings_asset: ByteArray = "settings"

pub const token_policy: ByteArray =
  #"c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2"

pub const merchant_key: ByteArray =
  #"d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3"

pub const merchant_script: ByteArray =
  #"d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"

pub const treasury_key: ByteArray =
  #"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5"

pub const settings_treasury_key: ByteArray =
  #"e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6"

pub const other_key: ByteArray =
  #"f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7"

pub fn merchant_addr() -> Address {
  address.from_verification_key(merchant_key)
}

pub fn treasury_addr() -> Address {
  address.from_verification_key(treasury_key)
}

pub fn settings_treasury_addr() -> Address {
  address.from_verification_key(settings_treasury_key)
}

// ## Configuration

/// The fallback fees a deployment applies (PARAM-FALLBACK-*).
pub const fallback_release_fee: Int = protocol.fallback_release_fee

pub const fallback_sweep_fee: Int = protocol.fallback_sweep_fee

pub fn fallback() -> FeeSettings {
  FeeSettings {
    treasury: treasury_addr(),
    release_fee: fallback_release_fee,
    sweep_fee: fallback_sweep_fee,
  }
}

pub fn config() -> Config {
  Config { settings_policy, settings_asset, fallback: fallback() }
}

/// Fees served by a settings UTxO in tests: below the fallback ceiling.
pub fn settings_fees() -> FeeSettings {
  FeeSettings {
    treasury: settings_treasury_addr(),
    release_fee: 1_000_000,
    sweep_fee: 500_000,
  }
}

// ## Hash chain `x_3 → x_2 → x_1 → x_0`

pub const x3: ByteArray =
  #"0101010101010101010101010101010101010101010101010101010101010101"

pub fn x2() -> ByteArray {
  blake2b_256(x3)
}

pub fn x1() -> ByteArray {
  blake2b_256(x2())
}

pub fn x0() -> ByteArray {
  blake2b_256(x1())
}

// ## Parameters

pub const cancel_window: Int = 3_600_000

pub const credit_window: Int = 7_200_000

/// The instrument, locked with `x_0`.
pub fn instrument() -> InstrumentParams {
  InstrumentParams {
    ver: 1,
    net_id: 0,
    lock: x0(),
    cancel_window,
    credit_window,
  }
}

/// Validity upper bound used for `Pay` in tests.
pub const pay_upper: Int = 1_000_000_000

/// The escrow that a `Pay` from `instrument()` revealing `x_1`, with upper bound
/// `pay_upper` and the fallback fees, must create.
pub fn escrow(amount: AssetList) -> EscrowParams {
  EscrowParams {
    merchant_addr: merchant_addr(),
    amount,
    treasury_addr: treasury_addr(),
    release_fee: fallback_release_fee,
    sweep_fee: fallback_sweep_fee,
    cancel_until: pay_upper + cancel_window,
    credit_until: pay_upper + credit_window,
    succ_params: gaddress.with_lock(instrument(), x1()),
  }
}

/// 10 ADA owed to the merchant.
pub fn ada_amount() -> AssetList {
  [Pair("", [Pair("", 10_000_000)])]
}

/// 10 ADA plus 5 tokens owed to the merchant.
pub fn mixed_amount() -> AssetList {
  [Pair("", [Pair("", 10_000_000)]), Pair(token_policy, [Pair("tok", 5)])]
}

// ## Values

pub fn ada(quantity: Int) -> Assets {
  value.lovelace(quantity)
}

pub fn with_tokens(base: Assets, quantity: Int) -> Assets {
  assets.add(base, token_policy, "tok", quantity)
}

/// `value` as a canonical `AssetList`, the form `E.amount` takes.
pub fn asset_list(value: Assets) -> AssetList {
  list.map(
    dict.to_pairs(assets.to_dict(value)),
    fn(Pair(policy, tokens)) { Pair(policy, dict.to_pairs(tokens)) },
  )
}

// ## Inputs and outputs

pub fn out_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    output_index: index,
  }
}

/// A UTxO at the protocol address of `params`.
pub fn protocol_input(index: Int, params: Params, holding: Assets) -> Input {
  Input {
    output_reference: out_ref(index),
    output: Output {
      address: gaddress.protocol_address(own_hash, params),
      value: holding,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

pub fn instrument_input(index: Int, holding: Assets) -> Input {
  protocol_input(index, Instrument(instrument()), holding)
}

pub fn escrow_input(index: Int, escrow: EscrowParams, holding: Assets) -> Input {
  protocol_input(index, types.Escrow(escrow), holding)
}

/// A UTxO of the party submitting the transaction, used for fees.
pub fn wallet_input(index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"2222222222222222222222222222222222222222222222222222222222222222",
      output_index: index,
    },
    output: Output {
      address: address.from_verification_key(other_key),
      value: ada(50_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

pub fn output(to: Address, holding: Assets) -> Output {
  Output { address: to, value: holding, datum: NoDatum, reference_script: None }
}

/// An output carrying `marker` as inline datum (R-OUT-04).
pub fn marked_output(
  to: Address,
  holding: Assets,
  marker: OutputReference,
) -> Output {
  let marker_data: Data = marker
  Output {
    address: to,
    value: holding,
    datum: InlineDatum(marker_data),
    reference_script: None,
  }
}

pub fn instrument_output(params: InstrumentParams, holding: Assets) -> Output {
  output(gaddress.instrument_address(own_hash, params), holding)
}

pub fn escrow_output(escrow: EscrowParams, holding: Assets) -> Output {
  output(gaddress.escrow_address(own_hash, escrow), holding)
}

/// A settings reference input carrying `fees` and an optional pending change.
pub fn settings_input(fees: FeeSettings, next_apply: Option<Int>) -> Input {
  let current: Data = fees
  let datum: Data = SettingsDatum {
    current,
    next: when next_apply is {
      None -> None
      Some(_) -> Some(current)
    },
    next_apply,
  }
  Input {
    output_reference: OutputReference {
      transaction_id: #"3333333333333333333333333333333333333333333333333333333333333333",
      output_index: 0,
    },
    output: Output {
      address: address.from_script(settings_policy),
      value: assets.add(ada(2_000_000), settings_policy, settings_asset, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

// ## Validity ranges

pub fn range(lower: Int, upper: Int) -> ValidityRange {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lower), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: False,
    },
  }
}

pub fn until(upper: Int) -> ValidityRange {
  interval.before(upper)
}

pub fn from(lower: Int) -> ValidityRange {
  interval.after(lower)
}

// ## Transactions

pub fn tx(
  inputs: List<Input>,
  outputs: List<Output>,
  validity_range: ValidityRange,
) -> Transaction {
  Transaction { ..placeholder, inputs, outputs, validity_range }
}

/// A merchant whose payment credential is a script.
pub fn script_merchant_addr() -> Address {
  address.from_script(merchant_script)
}

/// A merchant address with a stake key, for well-formedness tests.
pub fn staked_merchant_addr() -> Address {
  merchant_addr() |> address.with_delegation_key(other_key)
}

// ## Running the validator

/// Runs the validator's spend logic for the marker input `out_ref(0)`.
pub fn run(action: Action, tx: Transaction) -> Bool {
  spend.validate(config(), action, out_ref(0), tx)
}

/// `tx` signed by the merchant key.
pub fn signed(tx: Transaction) -> Transaction {
  Transaction { ..tx, extra_signatories: [merchant_key] }
}

/// The fallback `sweepFee` paid to the fallback treasury with marker
/// `out_ref(0)`.
pub fn sweep_output() -> Output {
  marked_output(treasury_addr(), ada(fallback_sweep_fee), out_ref(0))
}
