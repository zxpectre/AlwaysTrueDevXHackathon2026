# GC Card web app

The web app of the protocol in [`../PROTOCOL.md`](../PROTOCOL.md). One page serves two roles:

- **Owner (Cards tab):** create a card wallet, write cards to NFC tags or show them as QR codes, fund the active card, follow every payment, refund the ones the owner does not recognize, and lock a card.
- **Merchant (Charge tab, `?mode=charge`):** type a price, read a card, check it, charge it, and collect once the refund window ends (or refund the customer).

The app builds and evaluates every transaction in the browser with the off-chain library (`gcql`, `../off-chain`). The user's own wallet (CIP-30) pays the network fee, signs and submits. Nothing that can move funds runs on a server.

## Run

```bash
cp .env.example .env     # CARDANO_NETWORK, CARDANO_UPSTREAM_URL, CARDANO_API_KEY
just frontend            # from the repository root: http://localhost:5173/app/ (preprod by default)
just frontend-devnet     # against the local Yaci devnet (just up; just deploy)
just test-frontend       # type-check, unit and component tests
```

Without `CARDANO_UPSTREAM_URL`, the dev server builds the Demeter URL from `DEMETER_API_KEY` in the root `.env`. On devnet, `vite dev` also lists the CLI's test accounts (owner, merchant) as wallets; the dev server signs for them. That hook never exists in a build.

## Architecture

```
frontend/
├── index.html, app/index.html  # landing page and the app (meta tags, config.js)
├── build-config.mjs            # writes public/app/config.js (public values only) and copies the deployment record
├── vite.config.ts              # React, WASM evaluator, indexer proxy as dev middleware, devnet test wallets
├── dev/                        # devnet test wallets (dev server only)
└── src/
    ├── config/     # getConfig(), network constants, windows, limits, storage prefix
    ├── domain/     # framework-neutral rules: money, card payload, secret and chain, vault, card states, storage
    ├── services/   # chain-facing work: network session, transactions, terminal checks, monitor, NFC, QR, analytics
    ├── wallet/     # wallet providers: CIP-30 browser wallets (and devnet test accounts in dev)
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

### Wallets

A `WalletProvider` connects and returns a `ConnectedWallet`: its address, a client bound to the wallet's UTxOs, and `signAndSubmit`. The registry lists every CIP-30 wallet found in `window.cardano` (deduplicated by name). GameChanger Wallet is planned as one more provider in that list.

The user picks two roles once: the **funding** wallet (pays deposits and owner fees) and the **payout** wallet (receives merchant payments). Both are remembered and reconnected silently.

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

1. scans each opened card wallet (positions, Pays and their outcomes), derives the cards and sends the due notices: one per new Pay ("12 ₳ paid with Card 7 · Refund before 15:10"), and a reminder 10 minutes before the free refund of an unrecognized Pay ends;
2. updates the status of the merchant's own payments: Sent → Confirming → Available → Collected or Refunded;
3. confirms this device's submitted transactions.

Concurrent refreshes share the one in flight; reads within a step run in parallel. Each opened wallet keeps a scan cache, so confirmed transactions and finished escrows are read once; a later pass only re-reads address histories and UTxOs.

Unlocking or importing a wallet derives its 65,536 links in a Web Worker (`domain/chain.worker.ts`), so the page stays responsive.

### Transactions

| Action | Who | Protocol operation |
|---|---|---|
| Add funds | Owner | Create the instrument at the active card's position (single deposit, minimum release fee + merchant min-ADA) |
| Lock card / Recover | Owner | `OP-REFUND-OWNER` with the depth-2 link |
| Refund (unrecognized Pay) | Owner | Owner escrow refund with the escrow link |
| Charge | Merchant | `OP-PAY` after the terminal checks |
| Collect | Merchant | `OP-RELEASE` after `creditUntil` |
| Refund | Merchant | Merchant escrow refund |

Each goes through `session.runTx`: it resolves the role's wallet, builds and evaluates locally, has the wallet sign and submit, records the activity, and maps failures to one line for the user.

## Protocol rules the app applies

| Rule | Where |
|---|---|
| R-OFF-01: links only for escrows of the owner's own confirmed Pays; the terminal follows only its own Pays | `services/ops.ts` (`refundPayment` offers only the Pay's own position), `services/terminal.ts`, `state/model.ts` |
| R-OFF-05: minimum first load in a single deposit | `views/Cards.tsx` (`FUND_MINIMUM`), `services/ops.ts` |
| R-OFF-06: deployment checked against the chain before any address is shown | `services/network.ts` (`openNetwork`) |
| R-OFF-08: local evaluation and collateral return | the library builders used by `services/ops.ts` |
| R-OFF-09: deposits only to the active card; value at a burned position raises "Recover now" | `views/Cards.tsx`, `domain/cards.ts` |
| R-OFF-10: chain seed from the master secret, wallet index and network | `domain/secret.ts` |
| R-OFF-11: refund windows of at least 1 hour with 30 minutes between them | `views/Wallets.tsx` (`windowsValid`) |
| R-OFF-12: the terminal refuses cards with one UTxO missing, low ADA, a value near `maxValueSize` or a long window | `services/terminal.ts` (`checkCard`) |
| R-OFF-16: monitor, notify each Pay, warn on several deposits, large values and unpriced tokens | `services/monitor.ts`, `domain/cards.ts` (`cardWarnings`), `state/session.tsx` |

### Deliberate departures

- **Refunds need a tap (R-OFF-16).** A browser wallet asks the user to sign each transaction, so an unrecognized Pay raises a notice, a reminder and a "Recover now" button instead of an automatic refund.
- **Quick test windows (R-OFF-11).** On testnets only, a wallet can use 30 s / 60 s windows to try the whole cycle in a minute. The library refuses them on mainnet.
- **Nonce (R-OFF-10).** The nonce is derived from the secret and the wallet index instead of drawn at random, so the 24 words restore every card. Starting over means a new wallet index, which gives a new chain.

## Configuration

`build-config.mjs` reads the environment and writes `public/app/config.js`:

| Variable | Default | Meaning |
|---|---|---|
| `CARDANO_NETWORK` | `preprod` | `mainnet`, `preprod`, `preview` or `devnet` |
| `CARDANO_API_URL` | `/.netlify/functions/chain` | the read proxy (absolute URL for GitHub Pages) |
| `GA_TOKEN` | empty | Google Analytics 4 id; empty means no analytics script at all |
| `GC_DEPLOYMENT_URL`, `GC_EXPLORER_URL` | per network | overrides |

The proxy reads `CARDANO_UPSTREAM_URL`, `CARDANO_API_KEY`, `CORS_ORIGINS` and `RATE_LIMIT`; none of them reach the browser. Local data is namespaced per network (`gc.<network>.*`) and carries a version: an older or unreadable state pauses saving and offers a reset.

## Tests

`just test-frontend` type-checks and runs Vitest (jsdom):

- domain: money parsing without floats, payload round trips, secret and chain determinism, vault lockout, card states and warnings, write batches;
- services: charge amounts, owner notices, error mapping;
- wallet: CIP-30 network check, address conversion, signing and submission;
- state and UI: reducer, persistence version gate, keypad, slide to confirm, language switch, onboarding;
- deployment: proxy allow-list, CORS and rate limit, `config.js` without keys, no analytics without a token.
