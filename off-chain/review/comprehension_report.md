# Stage 6 — Comprehension Test

Reviewer: egm-comprehension, reading only `off-chain/README.md` with no context and no standard.

## What this proposes

This README describes the off-chain half of a Cardano project called "GCQL-2026". The protocol itself is specified in `../PROTOCOL.md`. The half described here has three parts:

- **A TypeScript library.** It builds unsigned transactions for every protocol operation. It uses validators bundled from the on-chain blueprint, so on-chain and off-chain code cannot drift apart. It runs in the browser and in Node.js; a Node-only entry point adds environment loading, role wallets and local state.
- **A dev CLI, driven by `just`.** It funds wallets, deploys, and walks an instrument through its lifecycle: the owner funds it, a merchant terminal charges it (which creates an escrow), then the escrow is released or refunded. An owner-side monitor refunds "unrecognized Pays".
- **Demo scenarios and tests.** There is an offline suite and an end-to-end suite that runs against a local devnet or the preview testnet.

## How the existing system works, per this document

- **Roles.** Four roles map to account indexes of one `MNEMONIC`: owner, merchant/terminal, operator and third party.
- **State.** Local state, including the owner's master secret, lives in `.data/<network>/`. Public deployments are recorded in `deployments/<network>.json`.
- **Deployment.** One step publishes a "settings asset" and reference scripts. Settings changes then go through a propose step and an apply step.
- **Time windows.** Off mainnet, instruments get short cancel and credit windows (60 s and 180 s) so a whole lifecycle fits in a few minutes. This breaks rule R-OFF-11, which the document says is allowed only for development.
- **Rules.** Each library module implements numbered protocol rules (R-OFF-*, R-ADDR-*, R-LINK-*). Pre-checks name the rule a transaction would break before it is signed.

The reviewer could only paraphrase this at the level of plumbing. From this document alone it could not say what the protocol is for, or how hash chains, instruments, Pays and escrows relate.

(Editorial note: one example in the reviewer's first finding was reworded to follow the repository's wording rules.)

## Findings

1. **Blocker, L1–6: the purpose and domain model are never stated.** The README never says what problem the protocol solves, or what an instrument, a Pay and an escrow are, or who releases or refunds and when. It does not expand "GCQL". A newcomer cannot tell what kind of payment scheme this is. Fix: add a 3–5 sentence overview after L4.
2. **Major, L1/L3:** "Evolution SDK" is never explained. Fix: link it and add one clause saying what it is.
3. **Major, L22–31, L25, L55: rule IDs are used without definitions or links.** Fix: add a line saying the R-… anchors are in `../PROTOCOL.md`, link each one, and state R-OFF-11's content inline.
4. **Major, no setup:** the prerequisites (`just`, Node, Yaci and what it needs), the install and build commands, and whether the package is published are all missing.
5. **Major, L13/L48: the environment is undefined.** Fix: add a table of variables (meaning, default, file) and list the valid networks and the default.
6. **Major, L16–18: the signing flow is too compressed.** Fix: add a 5–10 line example covering construction, one operation, CIP-30 and `signAndSubmit`.
7. **Major, L36–45: the CLI order and prerequisites are implicit.** `just up` must come first and `deploy` must come before `fund`. `just deploy` breaks the `just gcql` pattern. Fix: write it as a numbered walkthrough.
8. **Major, L40–45:** the units (ADA vs lovelace) and the meaning of `last` are not stated.
9. **Major, L42:** `creditUntil` and the effect of a release are not defined.
10. **Major, L27/L44:** "Pay", "unrecognized Pay" and "observed Pays" are not defined, and the README does not say what the monitor checks or how often.
11. **Major, L28/L45:** the settings mechanism, the settings asset, Propose/Apply and who is authorized are not explained.
12. **Major, L50:** the README does not explain the owner's master secret, or warn that `.data/` must not be deleted or shared.
13. **Major, L54–56:** the cancel and credit windows are not defined. The README does not say which layer refuses on mainnet, or which "panels" it means.
14. **Nit, L26:** "marker input" and "canonical values" are not defined.
15. **Nit, L29:** "Deployment records and their checks" is vague.
16. **Nit, L61–64:** the list of demo scenarios is incomplete, and the unit of `--delay` is not stated.
17. **Nit, L70–71:** the test count will go stale, and the emulator and Yaci DevKit are not named or linked.
18. **Nit, L73:** the README does not say how to fund preview account 0 (faucet, `status --network preview`).
19. **Nit, L78–80:** the README does not say when to rerun `fetch-params`, or what the R-OFF-02 report means and whether it fails.
