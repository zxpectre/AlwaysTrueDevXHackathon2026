# GCQL-2026 off-chain (Evolution SDK)

TypeScript integration library, dev CLI and demo scenarios for the protocol
specified in [`../PROTOCOL.md`](../PROTOCOL.md): single-use value instruments on
Cardano, spent by revealing hash-chain links, where a `Pay` moves an instrument's
balance into an escrow that is later refunded or released to the merchant. Rule
names such as R-OFF-06 are anchors of that document (see its Anchor Index).

Built on the [Evolution SDK](https://github.com/IntersectMBO/evolution-sdk). The
validators come from the blueprint (`../blueprint/plutus.json`), copied into the
library at build time: rebuild the on-chain code first (`just build`). A deployment
that drifted from the local scripts is refused at runtime (R-OFF-06).

## Setup

Copy `.env.example` to `../.env` (or `.env.local`) and fill in `MNEMONIC` and, for
preview/preprod, `DEMETER_API_KEY`; the root [`../README.md`](../README.md) covers
the tools and the devnet. All commands below run from the project root.

## Library

```ts
import { deploymentFromJson, GcqlContract, observePay, ownedPositions, signAndSubmit } from "AlwaysTrueDevXHackathon2026-off-chain";

const deployment = deploymentFromJson(json); // deployments/<network>.json
// Checks R-OFF-03 and R-OFF-06 against the chain first; throws a ProtocolError otherwise.
const contract = await GcqlContract.open({ client, deployment });
// Terminal: its acceptance policy is required (R-OFF-12).
const built = await contract.pay({ params, link, merchantAddr, amount, terminalPolicy });
// Owner: a link is revealed only for a confirmed Pay from one of its addresses (R-OFF-01).
const pay = await observePay(index, payTxHash, contract.scriptHash);
await contract.escrowRefundOwner({ pay, owned: ownedPositions(chain, base), link });
// Browser: a client made with .withCip30(api) signs; Node: signAndSubmit(client, built.txCbor)
```

`new GcqlContract(...)` skips the deployment check and is for tooling; so is
`pay({ skipTerminalPolicy: true })`.

The package root runs in a browser and in Node.js; the package is used as a local
workspace dependency (not published). Transaction builders return **unsigned**
CBOR. A failed pre-check throws a `ProtocolError` whose `anchor` names the broken
rule. The owner's monitor (`scanInstrument`) reads the chain through a `ChainIndex`;
the `/node` subpath provides one for Blockfrost-compatible indexers, and browser
apps supply their own. A monitor that scans repeatedly passes a `ScanCache`
(`newScanCache()`): confirmed transactions and released or refunded escrows are
read once. `/node` (environment, role wallets, local state) is the
CLI's support layer and assumes this folder's layout. `/chain` exports only the
hash chain (`HashChain`, `deriveSeed`), for Web Workers that must not load the
transaction builders; `HashChain.fromLinks` takes the links they return.

| Module | What it holds |
|---|---|
| `core/types`, `core/codec` | The protocol types and their exact Plutus Data (byte-equal to the validator's `serialise_data`) |
| `core/chain`, `core/hash` | Hash chains, seed derivation (R-OFF-10), link depth (R-LINK-01) |
| `core/address` | Protocol addresses and successors (R-ADDR-01, R-ADDR-04/05) |
| `core/rules`, `core/errors` | Pre-checks named by anchor; `ProtocolError` and `Violation` |
| `core/protocol` | Protocol constants: fees, depths, windows, limits |
| `core/time`, `core/inputs`, `core/value` | Slot-aligned bounds, the marker input, canonical values |
| `core/monitor`, `watch` | The owner's monitor (R-OFF-01, R-OFF-09, R-OFF-16): approvals, recognition, refunds |
| `contract` | `GcqlContract`: every operation, settings Propose/Apply, deployment |
| `deployment` | Deployment records and their checks (R-OFF-03, R-OFF-06) |
| `evaluator` | Local script evaluation on the redeemer bytes the node sees (R-OFF-08) |
| `txview` | Transaction decoding: hashes, redeemer budgets, observed Pays |
| `blueprint` | The bundled validators, applied to their parameters |
| `budget`, `emulator` | R-OFF-02 measured on an in-memory ledger under given protocol parameters |

## CLI

Start the devnet (`just up`) or fund account 0 on preview, then deploy before
funding. Amounts are in ADA; `last` is the most recent instrument or Pay.

```bash
just gcql help                 # (or: just cli help inside off-chain/)
just gcql status               # wallets, deployment checks, instruments, open escrows
just gcql topup                # fund the role wallets
just deploy                    # root shortcut for `just gcql deploy`: settings asset + reference scripts
just gcql fund 20              # the owner funds an instrument with 20 ADA
just gcql approve last 5       # optional: the owner approves at most 5 ADA to the merchant
just gcql pay last 5           # the terminal charges 5 ADA; this creates an escrow
just gcql release last --wait  # after creditUntil, anyone releases
just gcql refund escrow last --as owner   # the owner refunds the latest escrow
just gcql watch --act          # the owner's monitor refunds unrecognized Pays, once
just gcql watch --act --follow --interval 20   # the same, every 20 s until Ctrl-C
just gcql settings propose --release-fee 1.5 && just gcql settings apply --wait   # new fee after the apply delay
```

The roles are accounts of `MNEMONIC`: 0 owner, 1 merchant (terminal),
2 operator (deploys, treasury), 3 third party. Use a throwaway wallet. The CLI is a
development tool and refuses mainnet; use the library with separate keys there.
Local state lives in `.data/<network>/` (gitignored): the owner's master secret,
from which every instrument's chain derives, plus instruments, approvals, Pays and
the devnet deployment. Do not delete or share it. Commands write it under a lock
file, so a following monitor and other commands can run at the same time. Public
deployments are recorded in `deployments/<network>.json`.

A Pay is recognized when it matches an owner approval: the address it spent, the
merchant, and at most the approved amount; each approval recognizes one Pay.
`pay` by the merchant approves its own charge when the owner approved nothing for
that position; a charge by anyone else, above the approval, or a second one from the
same address is refunded by `watch --act` (R-OFF-16). `status` and `watch` follow
an instrument whose balance someone else moved (R-OFF-09).

`deploy` measures every operation with a value near `maxValueSize` under the
network's live parameters before submitting anything, refuses if one exceeds a
transaction limit (R-OFF-02), and records the result in the deployment.
`GCQL_CONFIRMATIONS=k` makes every command wait until its transaction is under
k blocks (§8.4); the default is 1.

Off mainnet, instruments use short windows (cancel 60 s, credit 180 s) so a whole
lifecycle takes about three minutes. These break R-OFF-11 (`creditWindow` ≥ 1 h,
≥ 30 min after `cancelWindow`) and are for development only: the library refuses
them on mainnet, the CLI marks such instruments "(dev)" in yellow, and every panel
on mainnet is drawn in red.

### Reference scripts

For the demo and early testing, `deploy` keeps both reference scripts at the
operator's key address. That wallet can spend them by mistake (sending its whole
balance takes them along), and every operation then fails until they are
published again. A mainnet release must publish them at an address nobody can
spend from, such as an always-fail script address (`referenceHolder` of
`buildDeployment`).

## Demos

```bash
just demo                      # list the scenarios
just demo happy --auto         # fund → pay → release, 4 s pause between steps
just demo all --step           # every scenario, Enter before each step
just demo monitor --auto --delay 8 --network preview
```

## Tests

```bash
just test-off-chain            # unit and offline tests
just up                        # terminal 1: the Yaci devnet
just test-e2e                  # terminal 2: every operation as real transactions
GCQL_E2E_NETWORK=preview just test-e2e   # on preview; needs funds in account 0 of MNEMONIC
```

The offline suite:
- builds every transaction with the library's builders and runs the validator
  locally under the preview cost models (`test/protocol-params.json`; refresh with
  `just -f off-chain/Justfile fetch-params`);
- checks the codec against vectors exported from the on-chain tests
  (`test/vectors.json`; refresh with `just -f off-chain/Justfile vectors`, needs aiken);
- measures `OP-PAY`, every Refund and `OP-RELEASE` with a value near `maxValueSize`
  and fails if any exceeds the transaction limits (R-OFF-02).

Without a running devnet or `GCQL_E2E_NETWORK`, the e2e suite is skipped. On a
public network it deploys and records `deployments/<network>.json` when none exists.
