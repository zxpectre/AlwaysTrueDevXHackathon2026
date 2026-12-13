use aiken/interval
use cardano/address.{VerificationKey, from_script, from_verification_key}
use cardano/assets.{PolicyId}
use cardano/script_context.{ScriptContext, Withdrawing}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/reference.{reference_mint, reference_spend}
use contracts_library/settings/types.{
  Apply, Burn, Close, Mint, MintRedeemer, Propose, SettingsDatum, SpendRedeemer,
} as library_types
use gcql/settings.{SettingsConfig, is_fee_settings} as settings_config
use gcql/types.{FeeSettings}

/// The settings UTxO's validator (DEF-SETTINGS): the contracts-library Settings
/// reference wiring, with `FeeSettings` as the settings value. One script is
/// both the settings asset's minting policy and the address that holds it, so
/// PARAM-SETTINGS-POLICY is this script's hash.
validator settings(config: SettingsConfig) {
  mint(redeemer: MintRedeemer, policy_id: PolicyId, tx: Transaction) {
    reference_mint(
      config.seed,
      config.apply_auth,
      config.token_name,
      redeemer,
      policy_id,
      tx,
      is_fee_settings,
    )
  }

  spend(
    datum: Option<SettingsDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    reference_spend(
      config.propose_auth,
      config.apply_auth,
      config.apply_delay,
      datum,
      redeemer,
      own_ref,
      tx,
      is_fee_settings,
    )
  }

  else(_) {
    fail
  }
}

// ## Tests
//
// The library tests its own rules. These tests check the wiring: which
// parameter reaches which rule, and that only a `FeeSettings` value is
// accepted. Each rejection has a positive control that differs from it in one
// field.

const policy: PolicyId =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

const proposer = #"11111111111111111111111111111111111111111111111111111111"

const applier = #"22222222222222222222222222222222222222222222222222222222"

const delay = 60_000

const now = 1_000_000

const window = 10_000

fn seed_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn config() -> SettingsConfig {
  SettingsConfig {
    seed: seed_ref(),
    propose_auth: VerificationKey(proposer),
    apply_auth: VerificationKey(applier),
    apply_delay: delay,
    token_name: "settings",
  }
}

fn fees(sweep_fee: Int) -> Data {
  let value: Data = FeeSettings {
    treasury: from_verification_key(
      #"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5",
    ),
    release_fee: 2_000_000,
    sweep_fee,
  }
  value
}

/// A value that does not decode as a `FeeSettings`.
fn malformed() -> Data {
  let wrong: Data = (1, 2)
  wrong
}

fn current(value: Data) -> SettingsDatum {
  SettingsDatum { current: value, next: None, next_apply: None }
}

fn pending(next: Data, next_apply: Int) -> SettingsDatum {
  SettingsDatum {
    current: fees(1_000_000),
    next: Some(next),
    next_apply: Some(next_apply),
  }
}

fn holder(datum: SettingsDatum) -> Output {
  Output {
    address: from_script(policy),
    value: assets.from_lovelace(2_000_000) |> assets.add(policy, "settings", 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn mint_tx(datum: SettingsDatum, signers: List<ByteArray>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: seed_ref(),
        output: Output {
          address: from_verification_key(applier),
          value: assets.from_lovelace(5_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      },
    ],
    outputs: [holder(datum)],
    mint: assets.from_asset(policy, "settings", 1),
    extra_signatories: signers,
  }
}

fn mint(datum: SettingsDatum, signers: List<ByteArray>) -> Bool {
  settings.mint(config(), Mint { out_ix: 0 }, policy, mint_tx(datum, signers))
}

fn spend_tx(
  input: SettingsDatum,
  output: SettingsDatum,
  at: Int,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input { output_reference: seed_ref(), output: holder(input) }],
    outputs: [holder(output)],
    validity_range: interval.between(at, at + window),
    extra_signatories: signers,
  }
}

fn spend(
  redeemer: SpendRedeemer,
  input: SettingsDatum,
  output: SettingsDatum,
  at: Int,
  signers: List<ByteArray>,
) -> Bool {
  settings.spend(
    config(),
    Some(input),
    redeemer,
    seed_ref(),
    spend_tx(input, output, at, signers),
  )
}

// ### Mint (seed, apply_auth, token_name, value shape)

test mint_accepts_fee_settings() {
  mint(current(fees(1_000_000)), [applier])
}

test mint_rejects_proposer_only() {
  !mint(current(fees(1_000_000)), [proposer])
}

test mint_rejects_malformed_value() fail {
  mint(current(malformed()), [applier])
}

test mint_rejects_without_seed() fail {
  settings.mint(
    config(),
    Mint { out_ix: 0 },
    policy,
    Transaction { ..mint_tx(current(fees(1_000_000)), [applier]), inputs: [] },
  )
}

test burn_accepts_minus_one() {
  settings.mint(
    config(),
    Burn,
    policy,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(policy, "settings", -1),
    },
  )
}

// ### Propose (propose_auth, apply_delay, value shape)

test propose_accepts_fee_settings_after_delay() {
  spend(
    Propose { out_ix: 0 },
    current(fees(1_000_000)),
    pending(fees(500_000), now + window + delay),
    now,
    [proposer],
  )
}

test propose_rejects_before_delay() {
  !spend(
    Propose { out_ix: 0 },
    current(fees(1_000_000)),
    pending(fees(500_000), now + window + delay - 1),
    now,
    [proposer],
  )
}

test propose_rejects_applier_only() {
  !spend(
    Propose { out_ix: 0 },
    current(fees(1_000_000)),
    pending(fees(500_000), now + window + delay),
    now,
    [applier],
  )
}

test propose_rejects_malformed_value() fail {
  spend(
    Propose { out_ix: 0 },
    current(fees(1_000_000)),
    pending(malformed(), now + window + delay),
    now,
    [proposer],
  )
}

// ### Apply (apply_auth, next_apply)

test apply_accepts_at_next_apply() {
  spend(
    Apply { out_ix: 0 },
    pending(fees(500_000), now),
    current(fees(500_000)),
    now,
    [applier],
  )
}

test apply_rejects_before_next_apply() {
  !spend(
    Apply { out_ix: 0 },
    pending(fees(500_000), now),
    current(fees(500_000)),
    now - 1,
    [applier],
  )
}

test apply_rejects_proposer_only() {
  !spend(
    Apply { out_ix: 0 },
    pending(fees(500_000), now),
    current(fees(500_000)),
    now,
    [proposer],
  )
}

// ### Close (apply_auth, burn)

fn close_tx(signers: List<ByteArray>) -> Transaction {
  Transaction {
    ..spend_tx(current(fees(1_000_000)), current(fees(1_000_000)), now, signers),
    outputs: [],
    mint: assets.from_asset(policy, "settings", -1),
  }
}

test close_accepts_with_burn() {
  settings.spend(
    config(),
    Some(current(fees(1_000_000))),
    Close,
    seed_ref(),
    close_tx([applier]),
  )
}

test close_rejects_proposer_only() {
  !settings.spend(
    config(),
    Some(current(fees(1_000_000))),
    Close,
    seed_ref(),
    close_tx([proposer]),
  )
}

// ### Other purposes

test else_fails() fail {
  let redeemer: Data = Burn
  settings.else(
    config(),
    ScriptContext {
      transaction: placeholder,
      redeemer,
      info: Withdrawing(VerificationKey(applier)),
    },
  )
}

// ### Value shape

test is_fee_settings_accepts_fee_settings() {
  is_fee_settings(fees(0))
}

test is_fee_settings_rejects_malformed() fail {
  is_fee_settings(malformed())
}
