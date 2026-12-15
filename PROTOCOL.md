# GCQL-2026 Protocol Specification

| Field | Value |
|---|---|
| Title | GCQL-2026 |
| Version | 0.0.4 |
| Status | Draft |
| Author | zxpectre |
| Date | 2026-12-15 |


Anchors are frozen. Any change to an anchor ID or to anchored normative text requires explicit written approval from the author.

## Abstract

This document specifies an on-chain protocol for single-use value instruments on
Cardano. A single shared Plutus V3 spending validator holds funds at addresses whose
stake credential commits to all operation parameters; the outputs the validator requires
at protocol addresses carry no datum, except a merchant output at a protocol address,
which carries the marker. Spending from an instrument or successor is
authorized by revealing a link of a hash chain at an exact depth relative to its lock. An
escrow can also be spent by its merchant, by any party for `sweepFee` before
`cancelUntil`, and by any party after `creditUntil`. Three operations exist: `Pay` moves
the balance of the spent inputs into an escrow; `Refund` returns funds to a
validator-computed successor; `Release` pays the merchant, the treasury and the successor
after a credit window. Every destination except `merchantAddr` in `Pay` is computed by
the validator.

## 1. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD",
"SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document
are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when,
they appear in all capitals, as shown here.

Additional conventions:

- `blake2b_256` and `blake2b_224` denote BLAKE2b with 32-byte and 28-byte output.
- `serialise_data` denotes the Plutus `serialiseData` builtin (canonical CBOR of
  `Data`).
- `H^k(x)` denotes `blake2b_256` applied exactly `k` times to `x`.
- All ADA amounts are in lovelace (1 ADA = 1 000 000 lovelace).
- "Rationale (source, …):" lines are informative, fit on one line, and name the part of
  the source document that gives the reason; all other text in anchored sections is
  normative.
- Text outside anchored sections is informative and contains no BCP 14 keywords.
- `OPEN-xx` marks an ambiguity in the source that this version does not resolve. See
  [Open Issues](#open-issues).

## 2. Terminology

### DEF-LINK {#DEF-LINK}
A **link** is a 32-byte string that is an element of a hash chain `x_n, …, x_0` with
`x_(i-1) = blake2b_256(x_i)`. (OPEN-03)

### DEF-LOCK {#DEF-LOCK}
The **lock** is the link committed in the parameters of an instrument or successor. The
lock of a newly created chain is `x_0`.

### DEF-DEPTH {#DEF-DEPTH}
A link `y` has **depth k** relative to a lock `L` when `H^k(y) = L`, for an exact integer
`k ≥ 1`.

### DEF-INSTRUMENT {#DEF-INSTRUMENT}
An **instrument** is the protocol address derived from the owner's instrument parameters
([DEF-INSTRUMENT-PARAMS](#DEF-INSTRUMENT-PARAMS)) with lock `x_0`. It accepts any number
of deposits and is designed for a single spending transaction.

### DEF-SUCCESSOR {#DEF-SUCCESSOR}
A **successor** is a protocol address derived from instrument parameters whose lock was
replaced by a link revealed in a previous operation (or by the escrow's `succParams.lock`).
A successor has the same rights and rules as an instrument. Only the owner knows the
depth-1 link of a successor.

### DEF-ESCROW {#DEF-ESCROW}
An **escrow** is a protocol address derived from escrow parameters
([DEF-ESCROW-PARAMS](#DEF-ESCROW-PARAMS)) created by `Pay`.

### DEF-OWNER {#DEF-OWNER}
The **owner** is the party that generates an instrument's chain and holds all its links;
only the depth-1 link of the original instrument is also made available to terminals.

### DEF-TERMINAL {#DEF-TERMINAL}
A **terminal** is the party that obtains a depth-1 link, builds and submits `Pay` on
behalf of a merchant, and pays its network fee.

### DEF-MERCHANT {#DEF-MERCHANT}
The **merchant** of an escrow is the payment credential of its `merchantAddr`, either a
verification key hash or a script hash.

### DEF-THIRD-PARTY {#DEF-THIRD-PARTY}
A **third party** is any party other than the owner and the merchant.

### DEF-OPERATOR {#DEF-OPERATOR}
The **operator** controls the settings UTxO and the treasury.

### DEF-TREASURY {#DEF-TREASURY}
The **treasury** is the address that receives every service fee.

### DEF-SETTINGS {#DEF-SETTINGS}
The **settings UTxO** is a UTxO that holds the asset (`PARAM-SETTINGS-POLICY`,
`PARAM-SETTINGS-ASSET`) and carries the settings values
([PARAM-TREASURY-ADDR](#PARAM-TREASURY-ADDR), [PARAM-RELEASE-FEE](#PARAM-RELEASE-FEE),
[PARAM-SWEEP-FEE](#PARAM-SWEEP-FEE)), managed with the Settings contract of
contracts-library. (OPEN-05, OPEN-12)

### DEF-FALLBACK {#DEF-FALLBACK}
The **fallback values** are the compile-time parameters
[PARAM-FALLBACK-TREASURY](#PARAM-FALLBACK-TREASURY),
[PARAM-FALLBACK-RELEASE-FEE](#PARAM-FALLBACK-RELEASE-FEE) and
[PARAM-FALLBACK-SWEEP-FEE](#PARAM-FALLBACK-SWEEP-FEE).

### DEF-FEE-SOURCE {#DEF-FEE-SOURCE}
The **fee source** is defined only for `OP-PAY` and `OP-REFUND-RESCUE`. It is the settings
UTxO if the transaction has exactly one reference input holding the settings asset, and
the fallback values if it has none.

### DEF-PROTOCOL-ADDRESS {#DEF-PROTOCOL-ADDRESS}
A **protocol address** is any address whose payment credential is the validator's script
hash.

### DEF-SCRIPT-INPUT {#DEF-SCRIPT-INPUT}
A **script input** is a transaction input at a protocol address.

### DEF-BALANCE {#DEF-BALANCE}
The **balance** of a transaction is the sum of the values of all its script inputs.

### DEF-OWED {#DEF-OWED}
The **owed value** of an output is the value an operation assigns to that output in
[Operations](#5-operations).

### DEF-VALUE-MATCH {#DEF-VALUE-MATCH}
An output **matches** its owed value when it holds exactly the owed quantity of every
non-ADA asset, no other non-ADA asset, and at least the owed amount of ADA.

### DEF-MARKER {#DEF-MARKER}
The **marker** of a transaction is the output reference of its script input that is
lowest in (transaction id, output index) order.

### DEF-WELL-FORMED {#DEF-WELL-FORMED}
An address is **well formed** when its payment credential is a 28-byte hash, its stake
part is absent or a 28-byte credential, and it is not a pointer address.

### DEF-BEFORE {#DEF-BEFORE}
A transaction is **before X** when its validity range has a finite upper bound `≤ X`,
comparing the bound value as presented in the script context, whether or not it is
inclusive.
(OPEN-14)

### DEF-AFTER {#DEF-AFTER}
A transaction is **after X** when its validity range has a finite lower bound `> X`,
comparing the bound value as presented in the script context, whether or not it is
inclusive.
(OPEN-14)

### DEF-BURNED {#DEF-BURNED}
A protocol address is **burned** once a transaction has spent from it.

## 3. Parameters

### 3.1 Deployment parameters

#### PARAM-SETTINGS-POLICY {#PARAM-SETTINGS-POLICY}
Policy id of the settings asset. Compiled into the validator.

#### PARAM-SETTINGS-ASSET {#PARAM-SETTINGS-ASSET}
Asset name of the settings asset. Compiled into the validator.

#### PARAM-FALLBACK-TREASURY {#PARAM-FALLBACK-TREASURY}
Treasury address used when the fee source is the fallback values. Compiled into the
validator; it can never be changed. It MUST be an address controlled by the operator,
well formed, and distinct from the validator's script and from any merchant. A multisig
script of the operator (Plutus V2 or V3) is suggested for the future.

#### PARAM-FALLBACK-RELEASE-FEE {#PARAM-FALLBACK-RELEASE-FEE}
`releaseFee` used when the fee source is the fallback values. Value: 2 000 000 lovelace.

#### PARAM-FALLBACK-SWEEP-FEE {#PARAM-FALLBACK-SWEEP-FEE}
`sweepFee` used when the fee source is the fallback values. Value: 2 000 000 lovelace,
twice the initial `sweepFee` of the settings UTxO, which is 1 000 000 lovelace.

#### PARAM-MIN-RELEASE-FEE {#PARAM-MIN-RELEASE-FEE}
Minimum valid `releaseFee`. Value: 1 000 000 lovelace.

### 3.2 Settings values

#### PARAM-TREASURY-ADDR {#PARAM-TREASURY-ADDR}
`treasuryAddr`: the treasury address.

#### PARAM-RELEASE-FEE {#PARAM-RELEASE-FEE}
`releaseFee`: fixed ADA amount paid to the treasury on each `Release`.

#### PARAM-SWEEP-FEE {#PARAM-SWEEP-FEE}
`sweepFee`: fixed ADA amount paid to the treasury on each operation marked with
`sweepFee` in [Operations](#5-operations).

### 3.3 Address parameters

#### DEF-INSTRUMENT-PARAMS {#DEF-INSTRUMENT-PARAMS}
`Instrument {ver, netId, lock, cancelWindow, creditWindow}`

| Field | Meaning |
|---|---|
| `ver` | Parameter version. (OPEN-02) |
| `netId` | Network identifier. (OPEN-02) |
| `lock` | Lock ([DEF-LOCK](#DEF-LOCK)). |
| `cancelWindow` | Duration added to the `Pay` upper bound to obtain `cancelUntil`. |
| `creditWindow` | Duration added to the `Pay` upper bound to obtain `creditUntil`. |

The owner chooses `cancelWindow` and `creditWindow` when creating the instrument.
Encoding and units: OPEN-01.

#### DEF-ESCROW-PARAMS {#DEF-ESCROW-PARAMS}
`Escrow {merchantAddr, amount, treasuryAddr, releaseFee, sweepFee, cancelUntil,
creditUntil, succParams}`

| Field | Meaning |
|---|---|
| `merchantAddr` | Merchant's address. |
| `amount` | Value owed to the merchant, before `releaseFee`. |
| `treasuryAddr` | Treasury address copied from the fee source at `Pay`. |
| `releaseFee` | `releaseFee` copied from the fee source at `Pay`. |
| `sweepFee` | `sweepFee` copied from the fee source at `Pay`. |
| `cancelUntil` | End of the free-cancellation window. |
| `creditUntil` | End of the reversible window; `Release` is allowed after it. |
| `succParams` | Instrument parameters of the successor. |

Encoding: OPEN-01.

## 4. Address Derivation

### R-ADDR-01 {#R-ADDR-01}
A protocol address MUST consist of the validator's script hash as payment credential and
a script-type stake credential equal to `blake2b_224(serialise_data(P))`, where `P` is
the address parameters encoded as `Data`.

### R-ADDR-02 {#R-ADDR-02}
Instrument parameters and escrow parameters MUST be encoded with distinct `Data`
constructors, so that no encoding is valid as both.

### R-ADDR-03 {#R-ADDR-03}
The address of an instrument or successor MUST be derived from `Instrument` parameters.
The address of an escrow MUST be derived from `Escrow` parameters.

### R-ADDR-04 {#R-ADDR-04}
For an operation that spends an instrument or successor with parameters `P` and reveals
link `y`, the successor MUST be the address derived from `P` with `lock` replaced by `y`.

### R-ADDR-05 {#R-ADDR-05}
For an operation that spends an escrow with parameters `E`:
- if the operation reveals link `y`, the successor MUST be the address derived from
  `E.succParams` with `lock` replaced by `y`;
- otherwise, the successor MUST be the address derived from `E.succParams`.

### R-ADDR-06 {#R-ADDR-06}
Every implementation that derives protocol addresses MUST reproduce the test vectors
([R-VEC-01](#R-VEC-01)) byte for byte and MUST NOT present a derived address to any party
unless it does.
Rationale (source, rule 3): one differing byte sends funds to an address nobody can spend.

## 5. Operations

Each operation is a single transaction. The redeemer identifies the operation and
carries only the data listed under **Inputs** (OPEN-01).

### OP-PAY {#OP-PAY}
Moves the balance ([DEF-BALANCE](#DEF-BALANCE)) of the spent instrument or successor
inputs into a new escrow.

- **Authorized by:** any party revealing a link `y` of depth 1 relative to `P.lock`.
- **Inputs:**
  - Script inputs: UTxOs at one instrument or successor address with parameters `P`
    ([R-OFF-07](#R-OFF-07)).
  - Reference inputs: at most one holding the settings asset ([R-SET-01](#R-SET-01)).
  - Redeemer: `P`, `y` and the escrow parameters `E`. The `OP-PAY` redeemer of the
    marker input ([R-INP-03](#R-INP-03)) is the canonical record of `E`, with `u` as seen by the script; any party can rebuild `E`
    from the chain.
- **Preconditions:**
  - The transaction has a finite validity upper bound `u`.
  - `E.succParams` = `P` with `lock` replaced by `y`.
  - `E.cancelUntil = u + P.cancelWindow` and `E.creditUntil = u + P.creditWindow`.
  - `E.treasuryAddr`, `E.releaseFee`, `E.sweepFee` equal the fee source values.
  - All of [R-PAY-01](#R-PAY-01) to [R-PAY-08](#R-PAY-08).
- **Outputs:** exactly one output at the escrow address derived from `E`, whose owed value
  is the balance.
- **Fees:** network fee paid by the party submitting the transaction; no service fee.
  `E` records `releaseFee` and `sweepFee` for the escrow operations.
- **Time windows:** a finite upper bound; when the fee source is the settings UTxO,
  [R-SET-03](#R-SET-03).

### OP-REFUND-OWNER {#OP-REFUND-OWNER}
Owner moves the balance of the spent instrument or successor inputs to a new successor.

- **Authorized by:** revealing a link `y` of depth 2 relative to `P.lock`.
- **Inputs:**
  - Script inputs: UTxOs at one instrument or successor address with parameters `P`.
  - Redeemer: `P` and `y`.
- **Preconditions:** none beyond the authorization.
- **Outputs:** one output at the successor derived per [R-ADDR-04](#R-ADDR-04), owed value
  = balance.
- **Fees:** network fee paid by the party submitting the transaction; no service fee.
- **Time windows:** none.

### OP-REFUND-RESCUE {#OP-REFUND-RESCUE}
A third party moves the balance of the spent instrument or successor inputs to a new
successor.

- **Authorized by:** revealing a link `y` of depth 1 relative to `P.lock`.
- **Inputs:**
  - Script inputs: UTxOs at one instrument or successor address with parameters `P`.
  - Reference inputs: at most one holding the settings asset ([R-SET-01](#R-SET-01)).
  - Redeemer: `P` and `y`.
- **Preconditions:** none beyond the authorization and the reference-input limit.
- **Outputs:**
  - one output at the successor derived per [R-ADDR-04](#R-ADDR-04), owed value = balance;
  - if the fee source's `sweepFee` is greater than 0, one output at the fee source's
    `treasuryAddr`, owed value = the fee source's `sweepFee` in ADA, carrying the marker as inline datum. (OPEN-09, OPEN-11)
- **Fees:** network fee and `sweepFee` paid by the party submitting the transaction.
- **Time windows:** when the fee source is the settings UTxO, [R-SET-03](#R-SET-03).

### OP-REFUND-ESCROW-EARLY {#OP-REFUND-ESCROW-EARLY}
Owner or merchant cancels an escrow before `cancelUntil`, free of service fee.

- **Authorized by:** the owner revealing a link `y` of depth 1 relative to
  `E.succParams.lock`, or the merchant per [R-AUTH-01](#R-AUTH-01).
- **Inputs:**
  - Script inputs: exactly one, at an escrow address with parameters `E`.
  - Redeemer: `E`, and `y` when the owner authorizes.
- **Preconditions:** none beyond the authorization.
- **Outputs:** one output at the successor derived per [R-ADDR-05](#R-ADDR-05), owed value
  = balance.
- **Fees:** network fee paid by the party submitting the transaction; no service fee.
- **Time windows:** the transaction is before `E.cancelUntil`.

### OP-REFUND-ESCROW-THIRD {#OP-REFUND-ESCROW-THIRD}
A third party cancels an escrow before `cancelUntil`.

- **Authorized by:** no link and no signature.
- **Inputs:**
  - Script inputs: exactly one, at an escrow address with parameters `E`.
  - Redeemer: `E`.
- **Preconditions:** none.
- **Outputs:**
  - one output at the successor derived from `E.succParams`, owed value = balance;
  - if `E.sweepFee` is greater than 0, one output at `E.treasuryAddr`, owed value =
    `E.sweepFee` in ADA, carrying the marker as inline datum. (OPEN-11)
- **Fees:** network fee and `E.sweepFee` paid by the party submitting the transaction.
- **Time windows:** the transaction is before `E.cancelUntil`.

### OP-REFUND-ESCROW-LATE {#OP-REFUND-ESCROW-LATE}
Owner or merchant cancels an escrow between `cancelUntil` and `creditUntil`.

- **Authorized by:** as in [OP-REFUND-ESCROW-EARLY](#OP-REFUND-ESCROW-EARLY).
- **Inputs:** as in [OP-REFUND-ESCROW-EARLY](#OP-REFUND-ESCROW-EARLY).
- **Preconditions:** none beyond the authorization.
- **Outputs:** as in [OP-REFUND-ESCROW-THIRD](#OP-REFUND-ESCROW-THIRD), with the successor
  derived per [R-ADDR-05](#R-ADDR-05).
- **Fees:** network fee and `E.sweepFee` paid by the party submitting the transaction.
- **Time windows:** the transaction is after `E.cancelUntil` and before `E.creditUntil`.

### OP-RELEASE {#OP-RELEASE}
Settles an escrow after `creditUntil`.

- **Authorized by:** no link and no signature; any party.
- **Inputs:**
  - Script inputs: exactly one, at an escrow address with parameters `E`.
  - Redeemer: `E`.
- **Preconditions:** none.
- **Outputs:**
  - one output at `E.merchantAddr`, owed value = `E.amount` minus `E.releaseFee` ADA,
    carrying the marker as inline datum;
  - one output at `E.treasuryAddr`, owed value = `E.releaseFee` in ADA, carrying the marker
    as inline datum;
  - if `balance − E.amount` is not empty, one output at the successor derived from
    `E.succParams`, owed value = `balance − E.amount`; otherwise no successor output.
- **Fees:** network fee paid by the party submitting the transaction; `E.releaseFee` is
  taken from `E.amount`.
- **Time windows:** the transaction is after `E.creditUntil`.

### Summary (informative)

| Operation | Spends | Authorized by | Window | Service fee | Fee source read |
|---|---|---|---|---|---|
| `OP-PAY` | instrument / successor | depth-1 link | finite upper bound; R-SET-03 with settings | none (records fees) | settings or fallback |
| `OP-REFUND-OWNER` | instrument / successor | depth-2 link | any | none | none |
| `OP-REFUND-RESCUE` | instrument / successor | depth-1 link | any; R-SET-03 with settings | `sweepFee` | settings or fallback |
| `OP-REFUND-ESCROW-EARLY` | escrow | owner link or merchant | before `cancelUntil` | none | none |
| `OP-REFUND-ESCROW-THIRD` | escrow | none | before `cancelUntil` | recorded `sweepFee` | none |
| `OP-REFUND-ESCROW-LATE` | escrow | owner link or merchant | after `cancelUntil`, before `creditUntil` | recorded `sweepFee` | none |
| `OP-RELEASE` | escrow | none | after `creditUntil` | recorded `releaseFee` | none |

## 6. Validator Rules

### 6.1 General

#### R-GEN-01 {#R-GEN-01}
The validator MUST succeed only for the `spend` purpose. Every other purpose MUST fail.

#### R-GEN-02 {#R-GEN-02}
The validator MUST ignore the datum of the spent output.
Rationale (source, rule 3): all data is committed in the address; there is no datum to forge.

#### R-GEN-03 {#R-GEN-03}
The validator MUST recompute `blake2b_224(serialise_data(P))` from the parameters in the
redeemer and MUST fail unless it equals the stake credential of the spent input.

#### R-GEN-04 {#R-GEN-04}
The validator MUST NOT take any parameter, amount or address from a datum, except the
settings values from the settings UTxO. The validator MUST inspect output datums only to
check [R-OUT-02](#R-OUT-02) and [R-OUT-04](#R-OUT-04).

### 6.2 Inputs

#### R-INP-01 {#R-INP-01}
All script inputs of a transaction MUST share the same stake credential.
Rationale (source, rule 4): two escrows in one `Release` would let one successor output serve both.

#### R-INP-02 {#R-INP-02}
A transaction that spends an escrow MUST have exactly one script input.

#### R-INP-03 {#R-INP-03}
The validator MUST check the operation against the redeemer of the marker input only. The
redeemer of any other script input MUST satisfy [R-GEN-03](#R-GEN-03) for that input and
is otherwise ignored.

### 6.3 Outputs

#### R-OUT-01 {#R-OUT-01}
A transaction MUST have at most one output at a protocol address that carries no datum,
and that output MUST be at the address computed by the operation. In `OP-RELEASE`,
outputs at `E.merchantAddr` that carry the marker as inline datum MAY also exist. No
other output at a protocol address is allowed.

#### R-OUT-02 {#R-OUT-02}
An output at a protocol address MUST NOT carry a reference script. It MUST NOT carry a
datum unless, in `OP-RELEASE`, it is at `E.merchantAddr` and carries the marker as
inline datum.
Rationale (source, rule 9): a datum hash makes a UTxO unspendable; an inline datum does not.

#### R-OUT-03 {#R-OUT-03}
Every output required by an operation MUST match its owed value
([DEF-VALUE-MATCH](#DEF-VALUE-MATCH)).
Rationale (source, rule 4): with free quantities the party submitting `Release` could pay the merchant 1 USDM and keep the rest; the validator cannot see `coinsPerUTxOByte`, so it cannot compute min-ADA.

#### R-OUT-04 {#R-OUT-04}
The output that settles a merchant's or a treasury's debt MUST carry the marker
([DEF-MARKER](#DEF-MARKER)) as inline datum. (OPEN-10)
Rationale (source, rule 4): no output settles two debts, including debts of other contracts in the same transaction.

### 6.4 Links

#### R-LINK-01 {#R-LINK-01}
An operation that requires a link of depth `k` MUST verify `H^k(y) = L` for exactly that
`k`, where `L` is the reference lock of the operation. `k` MUST be 1 or 2, and `y` MUST
be exactly 32 bytes. (OPEN-03)
Rationale (source, rejected alternatives): with a minimum depth, a party copying a deep link could submit a shallower one and leave the successor locked with a public link.

#### R-LINK-02 {#R-LINK-02}
The reference lock is `P.lock` for an instrument or successor and `E.succParams.lock`
for an escrow.

### 6.5 Time

#### R-TIME-01 {#R-TIME-01}
"Before X" and "after X" MUST be evaluated as in [DEF-BEFORE](#DEF-BEFORE) and
[DEF-AFTER](#DEF-AFTER). A transaction whose range is not bounded on the side required
by an operation MUST fail.

#### R-TIME-02 {#R-TIME-02}
`OP-PAY` MUST have a finite validity upper bound `u`, and the validator MUST use `u`
exactly as presented in the script context to compute `cancelUntil` and `creditUntil`.

#### R-TIME-03 {#R-TIME-03}
`OP-PAY` MUST reject instrument parameters unless `0 ≤ cancelWindow < creditWindow`.

### 6.6 Fee source

#### R-SET-01 {#R-SET-01}
In `OP-PAY` and `OP-REFUND-RESCUE`, the validator MUST treat as the settings UTxO only a
reference input holding the asset (`PARAM-SETTINGS-POLICY`, `PARAM-SETTINGS-ASSET`). Such
a transaction with more than one such reference input MUST fail. (OPEN-12)

#### R-SET-02 {#R-SET-02}
In `OP-PAY` and `OP-REFUND-RESCUE`, if the transaction has no such reference input, the
fee source MUST be the fallback values.

#### R-SET-03 {#R-SET-03}
In `OP-PAY` and `OP-REFUND-RESCUE`, when the fee source is the settings UTxO, the validity
range MUST lie entirely before or entirely after any pending settings change. Until the
change is applied, the settings values are the current values of the settings datum,
also when the range lies after the pending change. (OPEN-05)

#### R-SET-04 {#R-SET-04}
Operations other than `OP-PAY` and `OP-REFUND-RESCUE` MUST NOT read the settings UTxO or
the fallback values. Escrow operations MUST use only the values recorded in `E`.
Rationale (source, rule 3): escrows remain settleable and refundable if the settings asset is burned.

#### R-SET-05 {#R-SET-05}
In `OP-PAY` and `OP-REFUND-RESCUE`, a transaction whose settings UTxO does not carry an
inline settings datum, or whose settings `releaseFee` or `sweepFee` exceeds the
corresponding fallback value, MUST fail. (OPEN-08)
Rationale (source, rule 8): the fallback values are the ceiling of the fees.

### 6.7 Pay validation

#### R-PAY-01 {#R-PAY-01}
`E.amount` MUST be non-negative in every asset and MUST NOT exceed the balance in any
asset. `E.amount` MUST be in canonical form: policies strictly ascending, each with at
least one asset; asset names strictly ascending within their policy; no quantity equal
to 0.

#### R-PAY-02 {#R-PAY-02}
`E.merchantAddr` MUST be well formed ([DEF-WELL-FORMED](#DEF-WELL-FORMED)).

#### R-PAY-03 {#R-PAY-03}
`E.treasuryAddr`, `E.releaseFee` and `E.sweepFee` MUST equal the values of the fee
source.
Rationale (source, rule 5): otherwise a terminal could record a zero fee or its own treasury.

#### R-PAY-04 {#R-PAY-04}
`E.treasuryAddr` MUST be well formed, `E.releaseFee` MUST be ≥
[PARAM-MIN-RELEASE-FEE](#PARAM-MIN-RELEASE-FEE), and `E.sweepFee` MUST be ≥ 0. (OPEN-11)
Rationale (source, rule 5): a misconfigured fee source makes `Pay` fail instead of creating a stuck escrow.

#### R-PAY-05 {#R-PAY-05}
`E.treasuryAddr` MUST NOT have the validator's script hash as payment credential. If
`E.merchantAddr` has the validator's script hash as payment credential, its stake part
MUST be a script credential.
Rationale (source, rules 5 and 9): a treasury output at a protocol address would block `Release`, and a protocol address whose stake part is not a script can never be spent ([R-GEN-03](#R-GEN-03)).

#### R-PAY-06 {#R-PAY-06}
`E.merchantAddr` and `E.treasuryAddr` MUST NOT share a payment credential.
Rationale (source, rule 5): one output would satisfy both debts and the party submitting `Release` would keep `releaseFee`.

#### R-PAY-07 {#R-PAY-07}
The ADA in `E.amount` MUST be ≥ `E.releaseFee`, and `E.amount − E.releaseFee` MUST NOT
be empty: `E.amount` MUST contain more ADA than `E.releaseFee` or at least one non-ADA
asset.
Rationale (source, rule 5): if `releaseFee` exceeded the ADA in `amount`, `Release` would be stuck.

#### R-PAY-08 {#R-PAY-08}
`E.succParams`, `E.cancelUntil` and `E.creditUntil` MUST be as stated in
[OP-PAY](#OP-PAY).

### 6.8 Authorization

#### R-AUTH-01 {#R-AUTH-01}
The validator MUST accept merchant authorization if and only if the merchant credential is
a key hash present in the transaction's required signers, or a script hash present in the
transaction's withdrawals (withdraw-zero). (OPEN-13)

#### R-AUTH-02 {#R-AUTH-02}
Owner authorization on an escrow MUST be a link of depth 1 relative to
`E.succParams.lock`.

#### R-AUTH-03 {#R-AUTH-03}
On an instrument or successor, depth 1 MUST authorize only `OP-PAY` or
`OP-REFUND-RESCUE`, and depth 2 MUST authorize only `OP-REFUND-OWNER`.

## 7. Invariants

### INV-01 {#INV-01}
Every transaction spends from at most one protocol address and creates at most one
protocol address computed by the validator, plus, in `OP-RELEASE`, `E.merchantAddr`.

### INV-02 {#INV-02}
No revealed link authorizes a destination chosen in the transaction, except
`merchantAddr` in `OP-PAY`. Every other destination is the successor, the escrow, or the
recorded or fee-source treasury.

### INV-03 {#INV-03}
Funds at protocol addresses never pay the network fee or `sweepFee`. The only service fee
taken from protocol funds is `releaseFee`, taken from `amount` and never from the
remainder.

### INV-04 {#INV-04}
No operation removes value from protocol funds other than as owed, and no operation adds
non-ADA assets to an owed output.

### INV-05 {#INV-05}
Every `Refund` places the full balance at a successor.

### INV-06 {#INV-06}
An escrow pays its successor at most once, when the escrow is refunded or released. A
`Release` with an empty remainder pays the successor nothing.

### INV-07 {#INV-07}
Escrow operations do not depend on the settings UTxO.

### INV-08 {#INV-08}
No party submitting a transaction is forced to record or pay a `releaseFee` or
`sweepFee` above the fallback values.
Rationale (source, rule 8): any party can omit the settings UTxO.

### INV-09 {#INV-09}
A balance whose ADA covers `PARAM-FALLBACK-RELEASE-FEE` plus the merchant output's
min-ADA can always reach a non-protocol address through `OP-PAY` and `OP-RELEASE`,
whether or not the settings asset exists.

### INV-10 {#INV-10}
Each merchant or treasury output settles exactly one debt.

### INV-11 {#INV-11}
The stake credential of a protocol address is a hash of `Data`, not of a script. It is
not registered and earns no rewards.

## 8. Security Considerations

### 8.1 Adversary model

The protocol assumes the following adversaries:

- Any party that learns a depth-1 link of an instrument.
- Any party that observes the mempool, copies revealed links and submits competing
  transactions.
- Block producers that choose which of several conflicting transactions to include.
- A dishonest terminal (excessive `amount`, competing `Pay`s across multiple UTxOs).
- A dishonest merchant.
- An operator that misconfigures, changes or burns the settings asset.
- Any party that sends arbitrary UTxOs to protocol addresses, including decoy escrows.

The adversary cannot invert `blake2b_256`.

### 8.2 Theft window

A party holding a depth-1 link can execute `OP-PAY` to itself. Funds become payable only
after `creditUntil`; until then the owner or merchant can refund. If nobody refunds in
time, the merchant recorded in that escrow is paid. Delivery of goods before
`creditUntil` is credit extended by the merchant. A dishonest terminal can overcharge (a
high `amount`, or two `Pay`s when an instrument holds several UTxOs, which
[R-OFF-07](#R-OFF-07) prevents for terminals that follow it); the same delay and the
owner's monitoring limit it.

### 8.3 Races

Conflicting transactions over the same UTxO are resolved by first-seen mempool policy
and block producer choice, not by fee. With exact depth ([R-LINK-01](#R-LINK-01)), a party
copying a link from a `Refund` in the mempool can only build a transaction with the same
destination. A party copying a depth-1 link from a `Pay` can submit a competing `Pay`
with its own `merchantAddr`; the owner refunds it to the next successor and retries, and
that party is not paid provided the owner refunds before `creditUntil`. Terminals submit
`OP-PAY` through their own relay or a cooperating block producer to shorten the copy
window. With [R-OFF-08](#R-OFF-08), a losing transaction fails phase 1 and forfeits no
collateral. The network fee paid by the party submitting a transaction is always the
minimum.

Harassment: a race winner can force the owner to react in each window, consuming fees and
links but not funds. A known case: the owner reveals `a2` to refund an escrow, but a
third-party refund or `Release` confirms first; the remainder reaches the successor
locked with `a1`, whose depth-1 link `a2` is public. Any party can then `Pay` from it,
and the owner reverts with `a3`. This is inherent to hash chains and accepted.

Third parties can cancel sales before `cancelUntil` at a cost of `sweepFee` per escrow.

### 8.4 Rollback

A confirmed `Pay` can be rolled back and replaced by a conflicting transaction. A
terminal reports the states Sent → Confirming (k confirmations, refundable) → Payable →
Paid | Refunded; the merchant decides when to deliver.

### 8.5 Burned addresses and residual UTxOs

The validator sees only the transaction's inputs. A spent address has public links. The
source states that a finished escrow admits no further operations; whether a later UTxO
at a used escrow address can be released again is OPEN-15. Any UTxO that arrives
afterwards (a mistaken deposit, a UTxO left out of the spend, a deposit to an expired
escrow) is unprotected: any party can take it, or it becomes stuck. Residual UTxOs left at
the original instrument by a `Pay` remain recoverable by the owner with depth 2 once the
escrow of that `Pay` is finished, because that depth-2 link is also the owner's link for
refunding the escrow. A `Pay` whose `merchantAddr` is a card sends a deposit to it: if
that card is burned before `OP-RELEASE`, [R-OFF-18](#R-OFF-18) applies.

#### R-OFF-07 {#R-OFF-07}
A terminal building `OP-PAY` MUST include every UTxO at the instrument or successor
address except those skipped under [R-OFF-13](#R-OFF-13), and the owner MUST include every
spendable UTxO at the address it spends. When they do not fit in one transaction, the
owner MUST spend them in several transactions that reveal the same link, and MUST submit
them together.

#### R-OFF-09 {#R-OFF-09}
The owner MUST NOT present a burned address as a deposit destination and MUST warn when
value arrives at one.

#### R-OFF-16 {#R-OFF-16}
The owner MUST monitor its instruments, escrows and successors and MUST notify each
`OP-PAY`. Subject to [R-OFF-01](#R-OFF-01), the owner MUST automatically refund escrows
created by an `OP-PAY` that it does not recognize when they hold ADA or known tokens (dust
of unknown tokens is ignored), and MUST recover with depth 2 the UTxOs that a `Pay` left
out, only after the escrow created by that `Pay` is refunded or released. The owner MUST warn when an instrument holds a value near
`maxValueSize`. Tokens alone are not a reason to warn: the merchant is paid from `E.amount`,
and [OP-RELEASE](#OP-RELEASE) sends `balance − E.amount`, tokens included, to the successor
derived from `E.succParams`.

#### R-OFF-18 {#R-OFF-18}
Until an escrow created by the owner is released or refunded, the owner MUST check
whether its `E.merchantAddr` is burned. When it is, the owner MUST notify and MUST offer
to refund the escrow while a refund is possible. When value reaches a burned address of
the owner, the owner MUST notify and MUST offer to recover it with depth 2.
Rationale (source, "Burned addresses"): what arrives at a spent address is unprotected; a burned destination makes a send unprotected.

### 8.6 Decoy escrows

Any party can create a UTxO at an escrow address derived from arbitrary parameters,
including the owner's `succParams`.

#### R-OFF-01 {#R-OFF-01}
The owner MUST NOT reveal a link for an escrow unless the escrow UTxO is an output of a
confirmed `OP-PAY` that spent UTxOs of that instrument or successor, and MUST ignore any
other UTxO at an escrow address. A terminal MUST NOT report an escrow as Confirming unless
the escrow UTxO is an output of the `OP-PAY` that the terminal itself submitted.

### 8.7 Value size and execution limits

#### R-OFF-02 {#R-OFF-02}
Before deployment, `OP-PAY`, every `Refund` operation and `OP-RELEASE` MUST be measured at
the worst admitted case, with values near `maxValueSize` (5000 bytes).

#### R-OFF-12 {#R-OFF-12}
A terminal MUST reject instruments with insufficient ADA, with a total value near
`maxValueSize`, with UTxOs that do not fit in one `OP-PAY`, or with a `creditWindow`
above the terminal's policy.

#### R-OFF-13 {#R-OFF-13}
A terminal MUST skip UTxOs at protocol addresses that carry a datum hash.

#### R-OFF-15 {#R-OFF-15}
Redeemers MUST carry only parameters, the link and escrow data, without lists that grow.

#### R-OFF-08 {#R-OFF-08}
Terminals and the owner MUST evaluate scripts locally before signing and MUST set a
collateral return output (`totalCollateral`).

### 8.8 Fee source trust

The operator controls `treasuryAddr`, `releaseFee` and `sweepFee` within the ceiling of
[R-OFF-14](#R-OFF-14), subject to `apply_delay`. Burning the settings asset stops reading
settings; `OP-PAY` and `OP-REFUND-RESCUE` continue with the fallback values. A new
settings asset cannot replace the compiled one. contracts-library is in preview and
unaudited, and assumes inline datums; only its Settings contract is used, and it does not
touch the outputs at protocol addresses.

#### R-OFF-03 {#R-OFF-03}
Deployment tests MUST verify the fallback values with the rules `OP-PAY` applies to the
fee source ([R-PAY-04](#R-PAY-04), [R-PAY-05](#R-PAY-05)).

#### R-OFF-04 {#R-OFF-04}
A treasury or merchant whose payment credential is a script MUST be a Plutus V2 or V3
script. The operator MUST ensure this for every treasury address.
Rationale (source, rule 5): Plutus V1 cannot spend outputs with inline datums.

#### R-OFF-05 {#R-OFF-05}
When creating an instrument, the owner MUST require a minimum load of
`PARAM-FALLBACK-RELEASE-FEE` plus the merchant output's min-ADA, in a single deposit.
Rationale (source, purchase cycle step 1): [INV-09](#INV-09) then applies to the instrument.

#### R-OFF-14 {#R-OFF-14}
The operator MUST NOT configure settings fees above the fallback values. (OPEN-08)

#### R-OFF-17 {#R-OFF-17}
The operator MUST apply a pending settings change promptly after its apply time; until
then `OP-PAY` and `OP-REFUND-RESCUE` use the current settings values
([R-SET-03](#R-SET-03)).

### 8.9 Deployment integrity

#### R-OFF-06 {#R-OFF-06}
For each deployment, before presenting any address, implementations MUST compare the
on-chain reference script hash with a locally recomputed hash, and MUST record the script
hash associated with each instrument.

### 8.10 Chain generation

#### R-OFF-10 {#R-OFF-10}
The chain seed `x_n` MUST be derived as `HKDF(master secret, instrument identifier ‖ nonce
‖ netId)`, with a master secret of at least 128 bits held only by the owner and a nonce
that is random per instrument. Re-issuing a depth-1 link for an instrument MUST use a new
nonce, producing a new chain.

#### R-OFF-11 {#R-OFF-11}
The owner MUST NOT create an instrument with `creditWindow` below 1 hour or with less
than 30 minutes between `cancelWindow` and `creditWindow`.

### 8.11 Unspendable outputs

A UTxO at a protocol address with a datum hash whose preimage is unavailable cannot be
spent. A UTxO with an inline datum is spent normally ([R-GEN-02](#R-GEN-02)).

## 9. Test Vectors

### R-VEC-01 {#R-VEC-01}
Test vectors MUST be generated by the compiled validator.

Suggested coverage (informative):

1. `serialise_data` and `blake2b_224` of an `Instrument` and of an `Escrow` value,
   including empty and multi-asset `amount`, and `merchantAddr` with and without stake
   part.
2. The full protocol address (bech32 and raw bytes) for each vector in item 1.
3. A hash chain `x_3 … x_0` and the depth-1 and depth-2 checks against `x_0`.
4. `cancelUntil` and `creditUntil` for a given validity upper bound and windows.
5. The marker ([DEF-MARKER](#DEF-MARKER)) for a transaction with several script inputs.

Values: OPEN-07.

## 10. Versioning

- This specification follows Semantic Versioning.
- The validator is not upgradable. An instrument and all its successors and escrows are
  bound to the validator script that derived them. Migration is an `OP-PAY` to the owner,
  which waits `creditWindow` and pays `releaseFee`, followed by funding a new instrument.
- `Instrument.ver` is only hashed into the address (OPEN-02); its meaning is defined
  off-chain.
- Changes to this document follow [Editing Rules](#11-editing-rules).

## 11. Editing Rules

These rules bind every editor of this document, human or automated.

### R-EDIT-01 {#R-EDIT-01}
The document MUST be written in English.

### R-EDIT-02 {#R-EDIT-02}
The document MUST follow the conventions of RFC 7322, BCP 14 [RFC 2119] [RFC 8174] and
CIP-0001. It MUST start with a header that states title, Semantic Versioning version,
status, author, date and source, followed verbatim by the sentence "Anchors are frozen.
Any change to an anchor ID or to anchored normative text requires explicit written
approval from the author."

### R-EDIT-03 {#R-EDIT-03}
The document MUST keep these sections in this order: Abstract, Conventions, Terminology,
Parameters, Address Derivation, Operations, Validator Rules, Invariants, Security
Considerations, Test Vectors, Versioning, Editing Rules, Changelog, followed by Open
Issues and Anchor Index. Security Considerations MUST follow RFC 3552 and cover at least
the adversary model, races and rollback.

### R-EDIT-04 {#R-EDIT-04}
Each operation MUST state, in this order, who authorizes it, its inputs, preconditions,
outputs, fees and time windows.

### R-EDIT-05 {#R-EDIT-05}
Anchored sections MUST contain only normative text. The reason for a rule MUST be a
single line of the form "Rationale (source, …): …" that names the part of the source
document giving the reason; it MUST NOT be a paragraph. BCP 14 key words MUST NOT appear
outside anchored sections.

### R-EDIT-06 {#R-EDIT-06}
Roles and protocol objects MUST be named only with the terms instrument, successor,
escrow, link, depth k, owner, terminal, merchant, third party, operator and treasury.
Unnamed actors MAY be called "party" or "block producer".

### R-EDIT-07 {#R-EDIT-07}
The document MUST be agnostic of the medium that carries a link. It MUST NOT describe
physical, transport or reading media, nor the cryptographic motivation for avoiding
signatures.

### R-EDIT-08 {#R-EDIT-08}
Every definition, parameter, operation, rule and invariant MUST carry a stable ID with an
explicit anchor in its heading, in the form `### R-PAY-01 {#R-PAY-01}`, using the prefix
DEF, PARAM, OP, R or INV.

### R-EDIT-09 {#R-EDIT-09}
An ID MUST NOT be renumbered, reused or deleted. An item that ceases to apply MUST be
marked `DEPRECATED`, with the version and the replacing anchor if any, and kept.

### R-EDIT-10 {#R-EDIT-10}
A change to an anchor ID or to anchored normative text MUST NOT be made without explicit
written approval from the author.

### R-EDIT-11 {#R-EDIT-11}
Every rule MUST be traceable to the source document. Where the source is ambiguous, the
editor MUST add an `OPEN-xx` entry instead of deciding. An `OPEN-xx` ID MUST NOT be
reused; a resolved one MUST be marked `RESOLVED` with the version and the anchor that
resolves it, and kept.

### R-EDIT-12 {#R-EDIT-12}
Every published change MUST increase the version and add a Changelog row that lists
every added, modified and deprecated anchor and every opened or resolved `OPEN-xx`.

### R-EDIT-13 {#R-EDIT-13}
The document MUST end with an Anchor Index that lists every anchor, including deprecated
ones, with its section.

## 12. Changelog

| Version | Date | Change |
|---|---|---|
| 0.0.1 | 2026-12-12 | First version |
| 0.0.2 | 2026-12-12 | Resolved OPEN-01, OPEN-02, OPEN-03, OPEN-05, OPEN-08, OPEN-09, OPEN-10, OPEN-11, OPEN-12, OPEN-13 and OPEN-14, as implemented by the validator in `on-chain/`. No anchor added, modified or deprecated. |
| 0.0.3 | 2026-12-13 | Added [R-INP-03](#R-INP-03), [R-SET-05](#R-SET-05) and [R-OFF-17](#R-OFF-17). Modified [DEF-LINK](#DEF-LINK), [DEF-BEFORE](#DEF-BEFORE), [DEF-AFTER](#DEF-AFTER), [PARAM-FALLBACK-SWEEP-FEE](#PARAM-FALLBACK-SWEEP-FEE), [OP-PAY](#OP-PAY), [OP-REFUND-RESCUE](#OP-REFUND-RESCUE), [OP-REFUND-ESCROW-THIRD](#OP-REFUND-ESCROW-THIRD), [R-LINK-01](#R-LINK-01), [R-PAY-01](#R-PAY-01), [R-SET-03](#R-SET-03) and [R-OFF-16](#R-OFF-16), so that the anchored text states what the 0.0.2 resolutions decided. Resolved OPEN-06. Clarified the resolutions of OPEN-01, OPEN-05, OPEN-08 and OPEN-11. No anchor deprecated. |
| 0.0.4 | 2026-12-15 | Modified [R-PAY-05](#R-PAY-05), [R-OUT-01](#R-OUT-01), [R-OUT-02](#R-OUT-02), [INV-01](#INV-01), [R-OFF-07](#R-OFF-07), [R-OFF-12](#R-OFF-12) and [R-OFF-16](#R-OFF-16), so that `E.merchantAddr` can be a card (a spendable protocol address) paid with the marker in `OP-RELEASE`, terminals accept instruments with several UTxOs that fit in one `OP-PAY`, and the owner sweeps more UTxOs in several transactions revealing the same link; [R-OFF-16](#R-OFF-16) no longer asks to warn about several UTxOs or about tokens without a price, since what the merchant does not charge reaches the successor. Added [R-OFF-18](#R-OFF-18). No anchor deprecated. No open issue opened or resolved. |

## Open Issues

| ID | Issue |
|---|---|
| OPEN-01 | Exact `Data` encodings: constructor indices, redeemer layout per operation, time units of windows and bounds, representation of `amount` and addresses. RESOLVED in 0.0.2 by [DEF-INSTRUMENT-PARAMS](#DEF-INSTRUMENT-PARAMS), [DEF-ESCROW-PARAMS](#DEF-ESCROW-PARAMS) and [R-ADDR-02](#R-ADDR-02): `P` is `Instrument` = constructor 0 or `Escrow` = constructor 1, each wrapping a record with the fields in table order; the redeemer has one constructor per operation and authorization (`OP-PAY` {P, y, E} = 0, `OP-REFUND-OWNER` {P, y} = 1, `OP-REFUND-RESCUE` {P, y} = 2, owner escrow refund {E, y} = 3, merchant escrow refund {E} = 4, where 3 and 4 serve both `OP-REFUND-ESCROW-EARLY` and `OP-REFUND-ESCROW-LATE` and the validity range selects which applies (clarified in 0.0.3), `OP-REFUND-ESCROW-THIRD` {E} = 5, `OP-RELEASE` {E} = 6); times and windows are POSIX milliseconds; `amount` is a map from policy id to a map from asset name to quantity, with ADA under the empty policy and asset name; addresses use the Plutus `Address` type. |
| OPEN-02 | Meaning and on-chain validation of `ver` and `netId`. RESOLVED in 0.0.2 by [DEF-INSTRUMENT-PARAMS](#DEF-INSTRUMENT-PARAMS): `ver` and `netId` are only hashed into the address; the validator does not check them. |
| OPEN-03 | Required byte length of a link and whether the validator enforces it. RESOLVED in 0.0.2 by [R-LINK-01](#R-LINK-01): a link is exactly 32 bytes and the validator enforces it. |
| OPEN-04 | Behavior when a chain is exhausted. |
| OPEN-05 | Settings datum layout, the pending-change field used by R-SET-03, and the pinned contracts-library version. RESOLVED in 0.0.2 by [DEF-SETTINGS](#DEF-SETTINGS) and [R-SET-03](#R-SET-03): the settings UTxO carries the inline `SettingsDatum {current, next, next_apply}` of contracts-library-aiken v0.2.0; `current` is `{treasury: Address, release_fee: Int, sweep_fee: Int}`; the pending change is `next_apply` (POSIX milliseconds); `current` applies until the change is applied ([R-SET-03](#R-SET-03), clarified in 0.0.3). |
| OPEN-06 | Initial `sweepFee` value, and therefore `PARAM-FALLBACK-SWEEP-FEE`. The source's "twice the initial fees" with a 2 ADA fallback implies an initial `releaseFee` of 1 ADA; confirm. RESOLVED in 0.0.3 by [PARAM-FALLBACK-SWEEP-FEE](#PARAM-FALLBACK-SWEEP-FEE): the initial `sweepFee` is 1 ADA and the fallback `sweepFee` is 2 ADA. |
| OPEN-07 | Test vector values (to be generated by the compiled validator). |
| OPEN-08 | Whether the validator enforces settings fees ≤ fallback values, or relies on R-OFF-14 and INV-08 only. RESOLVED in 0.0.2 by [DEF-FEE-SOURCE](#DEF-FEE-SOURCE), stated in [R-SET-05](#R-SET-05) in 0.0.3: the validator enforces it; settings fees above the fallback values make the transaction fail. |
| OPEN-09 | Whether `OP-REFUND-RESCUE` applies R-PAY-04/05 to the fee source's `treasuryAddr`. RESOLVED in 0.0.2 by [OP-REFUND-RESCUE](#OP-REFUND-RESCUE): yes, the same checks as `OP-PAY` apply to the fee source. |
| OPEN-10 | Whether a required merchant or treasury output must be unique or only must exist. RESOLVED in 0.0.2 by [R-OUT-04](#R-OUT-04): the output only must exist; the marker keeps it from settling two debts. |
| OPEN-11 | Whether a `sweepFee` of 0 still requires a treasury output. RESOLVED in 0.0.2 by [R-PAY-04](#R-PAY-04), stated in [OP-REFUND-RESCUE](#OP-REFUND-RESCUE) and [OP-REFUND-ESCROW-THIRD](#OP-REFUND-ESCROW-THIRD) in 0.0.3: a `sweepFee` of 0 requires no treasury output. |
| OPEN-12 | Meaning of "at most one exact match" of the settings asset: number of reference inputs, token quantity, or both. RESOLVED in 0.0.2 by [R-SET-01](#R-SET-01): it counts reference inputs holding any positive quantity of the settings asset; more than one fails. |
| OPEN-13 | Whether withdraw-zero requires a withdrawal amount of exactly 0. RESOLVED in 0.0.2 by [R-AUTH-01](#R-AUTH-01): any withdrawal amount is accepted. |
| OPEN-14 | Whether validity bounds are compared as inclusive or exclusive (the ledger's upper bound is exclusive). RESOLVED in 0.0.2 by [DEF-BEFORE](#DEF-BEFORE) and [DEF-AFTER](#DEF-AFTER): the bound values are compared as presented, regardless of their inclusive flag. |
| OPEN-15 | Whether a UTxO arriving later at a used escrow address can be released to the merchant again, or only taken by any party or stuck as the source states. |

## Anchor Index

| Anchor | Section |
|---|---|
| [DEF-LINK](#DEF-LINK) | Terminology |
| [DEF-LOCK](#DEF-LOCK) | Terminology |
| [DEF-DEPTH](#DEF-DEPTH) | Terminology |
| [DEF-INSTRUMENT](#DEF-INSTRUMENT) | Terminology |
| [DEF-SUCCESSOR](#DEF-SUCCESSOR) | Terminology |
| [DEF-ESCROW](#DEF-ESCROW) | Terminology |
| [DEF-OWNER](#DEF-OWNER) | Terminology |
| [DEF-TERMINAL](#DEF-TERMINAL) | Terminology |
| [DEF-MERCHANT](#DEF-MERCHANT) | Terminology |
| [DEF-THIRD-PARTY](#DEF-THIRD-PARTY) | Terminology |
| [DEF-OPERATOR](#DEF-OPERATOR) | Terminology |
| [DEF-TREASURY](#DEF-TREASURY) | Terminology |
| [DEF-SETTINGS](#DEF-SETTINGS) | Terminology |
| [DEF-FALLBACK](#DEF-FALLBACK) | Terminology |
| [DEF-FEE-SOURCE](#DEF-FEE-SOURCE) | Terminology |
| [DEF-PROTOCOL-ADDRESS](#DEF-PROTOCOL-ADDRESS) | Terminology |
| [DEF-SCRIPT-INPUT](#DEF-SCRIPT-INPUT) | Terminology |
| [DEF-BALANCE](#DEF-BALANCE) | Terminology |
| [DEF-OWED](#DEF-OWED) | Terminology |
| [DEF-VALUE-MATCH](#DEF-VALUE-MATCH) | Terminology |
| [DEF-MARKER](#DEF-MARKER) | Terminology |
| [DEF-WELL-FORMED](#DEF-WELL-FORMED) | Terminology |
| [DEF-BEFORE](#DEF-BEFORE) | Terminology |
| [DEF-AFTER](#DEF-AFTER) | Terminology |
| [DEF-BURNED](#DEF-BURNED) | Terminology |
| [PARAM-SETTINGS-POLICY](#PARAM-SETTINGS-POLICY) | Parameters |
| [PARAM-SETTINGS-ASSET](#PARAM-SETTINGS-ASSET) | Parameters |
| [PARAM-FALLBACK-TREASURY](#PARAM-FALLBACK-TREASURY) | Parameters |
| [PARAM-FALLBACK-RELEASE-FEE](#PARAM-FALLBACK-RELEASE-FEE) | Parameters |
| [PARAM-FALLBACK-SWEEP-FEE](#PARAM-FALLBACK-SWEEP-FEE) | Parameters |
| [PARAM-MIN-RELEASE-FEE](#PARAM-MIN-RELEASE-FEE) | Parameters |
| [PARAM-TREASURY-ADDR](#PARAM-TREASURY-ADDR) | Parameters |
| [PARAM-RELEASE-FEE](#PARAM-RELEASE-FEE) | Parameters |
| [PARAM-SWEEP-FEE](#PARAM-SWEEP-FEE) | Parameters |
| [DEF-INSTRUMENT-PARAMS](#DEF-INSTRUMENT-PARAMS) | Parameters |
| [DEF-ESCROW-PARAMS](#DEF-ESCROW-PARAMS) | Parameters |
| [R-ADDR-01](#R-ADDR-01) | Address Derivation |
| [R-ADDR-02](#R-ADDR-02) | Address Derivation |
| [R-ADDR-03](#R-ADDR-03) | Address Derivation |
| [R-ADDR-04](#R-ADDR-04) | Address Derivation |
| [R-ADDR-05](#R-ADDR-05) | Address Derivation |
| [R-ADDR-06](#R-ADDR-06) | Address Derivation |
| [OP-PAY](#OP-PAY) | Operations |
| [OP-REFUND-OWNER](#OP-REFUND-OWNER) | Operations |
| [OP-REFUND-RESCUE](#OP-REFUND-RESCUE) | Operations |
| [OP-REFUND-ESCROW-EARLY](#OP-REFUND-ESCROW-EARLY) | Operations |
| [OP-REFUND-ESCROW-THIRD](#OP-REFUND-ESCROW-THIRD) | Operations |
| [OP-REFUND-ESCROW-LATE](#OP-REFUND-ESCROW-LATE) | Operations |
| [OP-RELEASE](#OP-RELEASE) | Operations |
| [R-GEN-01](#R-GEN-01) | Validator Rules |
| [R-GEN-02](#R-GEN-02) | Validator Rules |
| [R-GEN-03](#R-GEN-03) | Validator Rules |
| [R-GEN-04](#R-GEN-04) | Validator Rules |
| [R-INP-01](#R-INP-01) | Validator Rules |
| [R-INP-02](#R-INP-02) | Validator Rules |
| [R-INP-03](#R-INP-03) | Validator Rules |
| [R-OUT-01](#R-OUT-01) | Validator Rules |
| [R-OUT-02](#R-OUT-02) | Validator Rules |
| [R-OUT-03](#R-OUT-03) | Validator Rules |
| [R-OUT-04](#R-OUT-04) | Validator Rules |
| [R-LINK-01](#R-LINK-01) | Validator Rules |
| [R-LINK-02](#R-LINK-02) | Validator Rules |
| [R-TIME-01](#R-TIME-01) | Validator Rules |
| [R-TIME-02](#R-TIME-02) | Validator Rules |
| [R-TIME-03](#R-TIME-03) | Validator Rules |
| [R-SET-01](#R-SET-01) | Validator Rules |
| [R-SET-02](#R-SET-02) | Validator Rules |
| [R-SET-03](#R-SET-03) | Validator Rules |
| [R-SET-04](#R-SET-04) | Validator Rules |
| [R-SET-05](#R-SET-05) | Validator Rules |
| [R-PAY-01](#R-PAY-01) | Validator Rules |
| [R-PAY-02](#R-PAY-02) | Validator Rules |
| [R-PAY-03](#R-PAY-03) | Validator Rules |
| [R-PAY-04](#R-PAY-04) | Validator Rules |
| [R-PAY-05](#R-PAY-05) | Validator Rules |
| [R-PAY-06](#R-PAY-06) | Validator Rules |
| [R-PAY-07](#R-PAY-07) | Validator Rules |
| [R-PAY-08](#R-PAY-08) | Validator Rules |
| [R-AUTH-01](#R-AUTH-01) | Validator Rules |
| [R-AUTH-02](#R-AUTH-02) | Validator Rules |
| [R-AUTH-03](#R-AUTH-03) | Validator Rules |
| [INV-01](#INV-01) | Invariants |
| [INV-02](#INV-02) | Invariants |
| [INV-03](#INV-03) | Invariants |
| [INV-04](#INV-04) | Invariants |
| [INV-05](#INV-05) | Invariants |
| [INV-06](#INV-06) | Invariants |
| [INV-07](#INV-07) | Invariants |
| [INV-08](#INV-08) | Invariants |
| [INV-09](#INV-09) | Invariants |
| [INV-10](#INV-10) | Invariants |
| [INV-11](#INV-11) | Invariants |
| [R-OFF-01](#R-OFF-01) | Security Considerations |
| [R-OFF-02](#R-OFF-02) | Security Considerations |
| [R-OFF-03](#R-OFF-03) | Security Considerations |
| [R-OFF-04](#R-OFF-04) | Security Considerations |
| [R-OFF-05](#R-OFF-05) | Security Considerations |
| [R-OFF-06](#R-OFF-06) | Security Considerations |
| [R-OFF-07](#R-OFF-07) | Security Considerations |
| [R-OFF-08](#R-OFF-08) | Security Considerations |
| [R-OFF-09](#R-OFF-09) | Security Considerations |
| [R-OFF-10](#R-OFF-10) | Security Considerations |
| [R-OFF-11](#R-OFF-11) | Security Considerations |
| [R-OFF-12](#R-OFF-12) | Security Considerations |
| [R-OFF-13](#R-OFF-13) | Security Considerations |
| [R-OFF-14](#R-OFF-14) | Security Considerations |
| [R-OFF-15](#R-OFF-15) | Security Considerations |
| [R-OFF-16](#R-OFF-16) | Security Considerations |
| [R-OFF-17](#R-OFF-17) | Security Considerations |
| [R-OFF-18](#R-OFF-18) | Security Considerations |
| [R-VEC-01](#R-VEC-01) | Test Vectors |
| [R-EDIT-01](#R-EDIT-01) | Editing Rules |
| [R-EDIT-02](#R-EDIT-02) | Editing Rules |
| [R-EDIT-03](#R-EDIT-03) | Editing Rules |
| [R-EDIT-04](#R-EDIT-04) | Editing Rules |
| [R-EDIT-05](#R-EDIT-05) | Editing Rules |
| [R-EDIT-06](#R-EDIT-06) | Editing Rules |
| [R-EDIT-07](#R-EDIT-07) | Editing Rules |
| [R-EDIT-08](#R-EDIT-08) | Editing Rules |
| [R-EDIT-09](#R-EDIT-09) | Editing Rules |
| [R-EDIT-10](#R-EDIT-10) | Editing Rules |
| [R-EDIT-11](#R-EDIT-11) | Editing Rules |
| [R-EDIT-12](#R-EDIT-12) | Editing Rules |
| [R-EDIT-13](#R-EDIT-13) | Editing Rules |
