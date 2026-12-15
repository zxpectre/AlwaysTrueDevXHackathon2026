# GC Card web app

The web app of the protocol in [`../PROTOCOL.md`](../PROTOCOL.md). One page serves two roles:

- **Owner (Cards tab):** create a card wallet, write cards to NFC tags or show them as QR codes, fund the active card, follow every payment, refund the ones the owner does not recognize, and lock a card.
- **Merchant (Charge tab, `?mode=charge`):** type a price, read a card, check it, charge it, and collect once the refund window ends (or refund the customer).

The app plans every operation in the browser with the off-chain library (`gcql`, `../off-chain`): parameters, redeemers, settlement markers, validity ranges and amounts. GameChanger Wallet receives that plan as a GCScript intent, builds and evaluates the transaction, shows it to the user, signs and submits it. The app runs on Cardano Preprod only. Nothing that can move funds runs on a server.

## Run

```bash
cp .env.example .env     # CARDANO_NETWORK, CARDANO_UPSTREAM_URL, CARDANO_API_KEY
just frontend            # from the repository root: http://localhost:5173/app/ (preprod by default)
just test-frontend       # type-check, unit and component tests
```

Without `CARDANO_UPSTREAM_URL`, the dev server builds the Demeter Preprod URL from `DEMETER_API_KEY` in the root `.env`. The project uses pnpm.

## Architecture

```
frontend/
├── index.html, app/index.html  # landing page and the app (meta tags, config.js)
├── build-config.mjs            # writes public/app/config.js (public values only) and copies the deployment record
├── vite.config.ts              # React, WASM evaluator, indexer proxy as dev middleware
└── src/
    ├── config/     # getConfig(), network constants, windows, limits, storage prefix
    ├── domain/     # framework-neutral rules: money, card payload, secret and chain, vault, card states, storage
    ├── services/   # chain-facing work: network session, transactions, terminal checks, monitor, NFC, QR, analytics
    ├── gc/         # GameChanger Wallet: intents, their arguments (plans), transport, result checks
    ├── state/      # persisted app state (reducer), runtime session (network, opened secrets, monitor)
    ├── ui/         # widgets of the design system: sheet, slide to confirm, keypad, segmented, timeline, rows
    ├── views/      # Cards, Charge, History, Settings, Onboarding, Wallets, NFC, Connect
    └── i18n/       # English and Spanish strings
```

The layers only call downward: views → state → services → domain → `gcql`. Domain modules do not import React.

### Reads

The browser never holds an indexer key. It reads through `../netlify/functions/chain.mjs`, a GET-only proxy that:

- allows only the indexer paths the library uses (addresses, transactions, scripts, datums, protocol parameters, the latest block);
- adds the provider key on the server side;
- answers CORS only for the site's own origins (`URL`, `DEPLOY_PRIME_URL`, `CORS_ORIGINS`);
- limits each client IP to `RATE_LIMIT` requests per minute (600 by default).

The same function runs as Vite middleware in development. Transactions never pass through it: the wallet submits them.

### Wallet: GameChanger Wallet

Every wallet action is a GCScript intent run by GameChanger Wallet (`src/gc/`):

- `intents.ts`: one exported function per intent, named after it (`connect`, `prepareWallet`, `fund`, `pay`, `payAll`, `release`, `releaseAll`, `refundOwner`, `refundOwnerAll`, `refundRescue`, `escrowRefundOwnerEarly`/`Late`, `escrowRefundMerchantEarly`/`Late`, `escrowRefundThird`). Intents hold no deployment value: everything comes from their arguments. The protocol script is spent by reference with its `scriptSize`; every spent protocol UTxO is an input with its own redeemer entry; outputs carry whole asset lists (ADA and tokens); protocol outputs carry no datum and no reference script; settlements, also to a merchant that is a card, carry the marker of the lowest spent input. The `…All` intents build one transaction per item in an isolated child script and sign and submit them together.
- `plan.ts`: the arguments of each intent, computed with the library (the same checks as the library's own builders: link depth, owner windows, R-OFF-01, accounting, validity ranges with room for a wallet tip behind the local clock). Amounts travel as decimal strings.
- `transport.ts`: the wallet URL (encoded, then decoded back and compared before use) and the result that returns to the app (`?result=`), handed over to the tab that launched the run when the result opens in a new tab.
- `returns.ts`: a result is untrusted input. It must name one intent, match a launched run of that intent and wallet, and report its transaction; anything else is ignored.

A run is stored before the wallet opens, so a redirect or a reload loses nothing; its arguments are rebuilt, never stored. "Submitted" is not "confirmed": the monitor confirms every reported transaction on chain. A run with no answer is reconciled from the chain (a charge is found by its escrow address) and is never resubmitted.

The user links two roles once with the `connect` intent: the **funding** wallet (pays deposits and owner fees) and the **payout** wallet (receives merchant payments). Contract transactions need collateral in a UTxO of its own: "Prepare for contracts" splits the wallet's funds once (`prepareWallet`).

### Card wallets and secrets

A card wallet is a 32-byte master secret, shown once as 24 BIP39 words. Its chain has 65,536 positions; card *n* carries the depth-1 link of position *n−1*. The chain seed follows R-OFF-10 with a nonce derived from the secret and the wallet index, so the 24 words and the index restore every card.

At rest, the secret is AES-GCM encrypted in IndexedDB under a key from WebAuthn PRF (biometrics or a security key) or, without PRF, a 6-digit passcode stretched with PBKDF2-SHA256 (600,000 iterations). Five wrong passcodes lock the wallet for five minutes. Links are derived in memory while the wallet is open and are never stored. The refund windows are part of every card address, so importing tries the chosen windows and the presets against card 1; when none has activity, the app asks for the windows instead of guessing.

### Card states

Card states come from the chain only, never from a tap (`domain/cards.ts`):

| State | Meaning |
|---|---|
| Active | The card that pays next. |
| Paying | Its Pay is open; the next card takes over once it ends. |
| Used | A Pay spent from its position. |
| Skipped | An owner refund or recovery revealed its link, so it can no longer pay. |
| Upcoming | Written to a tag, not reached yet. |
| Not written | Not on a tag yet. |

### The monitor

When the app opens, every 30 s while the tab is visible, and when the tab returns, the session:

1. scans each opened card wallet (positions, Pays and their outcomes), derives the cards and sends the due notices to the bell (and as a toast or system notification): one per new Pay ("12 ₳ paid with Card 7 · Refund before 15:10"), a reminder 10 minutes before the free refund of an unrecognized Pay ends, an open send whose destination card was spent from since (R-OFF-18), and value that reached a used card;
2. updates the status of the merchant's own payments: Sent → Confirming → Available → Collected or Refunded;
3. confirms this device's submitted transactions.

Concurrent refreshes share the one in flight; reads within a step run in parallel. Each opened wallet keeps a scan cache, so confirmed transactions and finished escrows are read once; a later pass only re-reads address histories and UTxOs.

Unlocking or importing a wallet derives its 65,536 links in a Web Worker (`domain/chain.worker.ts`), so the page stays responsive.

### Transactions

| Action | Who | Protocol operation |
|---|---|---|
| Add funds | Owner | Create the instrument at the active card's position (single deposit, minimum release fee + merchant min-ADA) |
| Quantum Leap / Rescue | Owner | `OP-REFUND-OWNER` with the depth-2 link: every UTxO and token of the card; more than `MAX_UTXOS_PER_TX` UTxOs in several transactions with one approval (`refundOwnerAll`) |
| Send / Send all | Owner | `OP-PAY` to the destination chosen in `DestinationPicker` (the linked wallet, the active card of an unlocked wallet, or any key address or card pasted in); Send all moves every UTxO and token (`payAll` when it takes several transactions). This app delivers it with `OP-RELEASE` once available |
| Refund (unrecognized Pay, or a send whose destination card was burned) | Owner | Owner escrow refund with the escrow link |
| Charge | Merchant | `OP-PAY` after the terminal checks |
| Collect | Merchant | `OP-RELEASE` after `creditUntil` |
| Refund | Merchant | Merchant escrow refund |

Each goes through `session.launch`: it plans the intent with the role's wallet, stores the run, and shows a sheet with the wallet link. The wallet's result records the activity; failures map to one line for the user. The fallback fees (2 ADA) apply to every Pay and rescue; an escrow's settlement uses the fees it recorded. Early refunds end at `cancelUntil`; late refunds and Release start one slot after their deadline, and every lower bound leaves room for a wallet tip behind the local clock.

## Protocol rules the app applies

| Rule | Where |
|---|---|
| R-OFF-01: links only for escrows of the owner's own confirmed Pays; the terminal follows only its own Pays | `services/ops.ts` (`refundPayment` offers only the Pay's own position), `services/terminal.ts`, `state/model.ts` |
| R-OFF-05: minimum first load in a single deposit | `views/Cards.tsx` (`FUND_MINIMUM`), `services/ops.ts` |
| R-OFF-06: deployment checked against the chain before any address is shown | `services/network.ts` (`openNetwork`) |
| R-OFF-08: evaluation and collateral | GameChanger Wallet evaluates before signing; `prepareWallet` keeps a collateral UTxO apart |
| R-OFF-09: deposits only to the active card; value at a burned position raises "Recover now" | `views/Cards.tsx`, `domain/cards.ts` |
| R-OFF-10: chain seed from the master secret, wallet index and network | `domain/secret.ts` |
| R-OFF-11: refund windows of at least 1 hour with 30 minutes between them | `views/Wallets.tsx` (`windowsValid`) |
| R-OFF-04 / R-PAY-05: a destination is a key address or a card that can receive; other script addresses and unspendable cards are refused | `gc/plan.ts` (`checkDestination`) |
| R-OFF-07: every UTxO of the address is spent, at most `MAX_UTXOS_PER_TX` per transaction | `gc/plan.ts` (`sourceGroups`), `services/ops.ts` |
| R-OFF-12: the terminal refuses cards with no balance, more UTxOs than one Pay spends, low ADA, a total value near `maxValueSize` or a long window | `services/terminal.ts` (`checkCard`) |
| R-OFF-16: monitor, notify each Pay, warn on more deposits than one Pay spends and large values (tokens alone are no warning) | `services/monitor.ts`, `domain/cards.ts` (`cardWarnings`), `state/session.tsx` |
| R-OFF-18: notify an open send whose destination card was burned; the owner may refund it (never automatic) | `services/monitor.ts` (`dueNotices`), `views/Notifications.tsx`, `views/Cards.tsx` |

### Deliberate departures

- **Refunds need a tap (R-OFF-16).** The wallet asks the user to sign each transaction, so an unrecognized Pay raises a notice, a reminder and a "Recover now" button instead of an automatic refund.
- **Quick test windows (R-OFF-11).** On Preprod only, a wallet can use short windows to try the whole cycle in minutes; the `fund` intent refuses them on any other network.
- **Nonce (R-OFF-10).** The nonce is derived from the secret and the wallet index instead of drawn at random, so the 24 words restore every card. Starting over means a new wallet index, which gives a new chain.

## Configuration

`build-config.mjs` reads the environment and writes `public/app/config.js`:

| Variable | Default | Meaning |
|---|---|---|
| `CARDANO_NETWORK` | `preprod` | `preprod` only; any other value fails the build |
| `CARDANO_API_URL` | `/.netlify/functions/chain` | the read proxy (absolute URL for GitHub Pages) |
| `GA_TOKEN` | empty | Google Analytics 4 id; empty means no analytics script at all |
| `GC_DEPLOYMENT_URL`, `GC_EXPLORER_URL` | per network | overrides |

The proxy reads `CARDANO_UPSTREAM_URL`, `CARDANO_API_KEY`, `CORS_ORIGINS` and `RATE_LIMIT`; none of them reach the browser. Local data is namespaced per network (`gc.<network>.*`) and carries a version: an older or unreadable state pauses saving and offers a reset.

## Tests

`just test-frontend` type-checks and runs Vitest (jsdom):

- domain: money parsing without floats, payload round trips, secret and chain determinism, vault lockout, card states and warnings, write batches;
- services: owner notices, error mapping;
- gc: plans reproduce confirmed Preprod transactions byte for byte (Plutus Data, CBOR, stake credentials, markers, accounting), escrow refund ranges, R-OFF-01, intent structure, result checks; with `GC_SCHEMA_FILE` set, every intent is validated against the wallet's GCScript schema;
- state and UI: reducer, runs, persistence version gate and migration, keypad, slide to confirm, language switch, onboarding;
- deployment: proxy allow-list, CORS and rate limit, `config.js` without keys, no analytics without a token.
