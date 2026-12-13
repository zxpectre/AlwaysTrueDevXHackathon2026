# Stage 5 — Initial Zoom Out Review

Target: `off-chain/README.md` (FeatureRange 1..End, no DetailedRange).
Context: `PROTOCOL.md`, `off-chain/src/`, `off-chain/Justfile`, `off-chain/.env.example`.

## egm-zoom-out

Verdict: passes with revisions; no blocker. The context check passes, and so does the YAGNI check. The CLI commands, flags, role mapping, dev windows, the mainnet refusal, the two-transaction deploy and the demo delay all match the code.

### Major
1. **L4–6, the "always matches" claim.** `scripts/bundle-blueprint.mjs` copies `../blueprint/plutus.json` exactly as it is at build time, and that copy can be stale. The real protection is R-OFF-06 at runtime (`checkDeployment`, `src/deployment.ts:110`). Fix: say "rebuild on-chain first; drift against a live deployment is caught by R-OFF-06".
2. **L10–18, the integration flow for library users is missing.** The README never explains how to get a `Deployment` and check it before showing addresses. The steps are `deploymentFromJson`, then `checkDeployment(record, await contract.onChainScriptHashes())`, then refuse on any violation. Fix: add a 5-line sketch.
3. **L16/L27, the browser-safe root has no browser `ChainIndex`.** `scanInstrument` needs an index, and the only implementation (`fetchObservedTx`, `addressTransactions`) is in `/node`, although it uses only `fetch`. Fix: move a Blockfrost `ChainIndex` adapter into the root, or document that browser users supply one.
4. **L13/L48–52, `loadEnv` and `Store` are tied to the CLI layout.** Both resolve `.env`, `.data/` and `deployments/` relative to the working directory or the module, so in an installed package the secret could land in `node_modules`. Fix: present `/node` as the CLI support layer, or document `envFiles`, `dataDir` and `deploymentsDir`.
5. **L71–73, the e2e suite passes silently with no network.** `describe.runIf(NETWORK)` reports a run of zero tests as green. On a public network the suite also deploys if no record exists and writes `deployments/<net>.json`. Fix: document both, or fail when no network is resolved.

### Nit
6. **Title/opening:** no one-line description of the protocol.
7. **Module table:** `blueprint`, `core/protocol` and `core/errors` (`ProtocolError` anchors) are missing.
8. **Commands:** root and component paths are mixed. Fix: "All commands run from the project root".
9. **Setup:** there is no setup step (`.env.example`, `MNEMONIC`, `DEMETER_API_KEY`, the network rule).
10. **L56:** "its panels are drawn in red" is ambiguous. Dev windows are yellow; mainnet is red.
11. **L70:** the "131 tests" count will go stale.
12. **L79:** the `vectors` refresh command is not documented.
13. **L11:** the package name has capitals and is not publishable to npm.
14. **`src/deployment.ts:3`:** says the records are "listed in the README", but there is no such list.

## egm-inventive-catalyst (Mode: REVIEW)

1. **Major, the R-OFF-16 monitor is one-shot.** `watch --act` scans once. `Store` is single-writer ("One CLI run is the only writer"), so a resident monitor cannot run alongside other commands. "Recognized" means "recorded in the same `state.json`". Resolution:
   - `watch --act --follow [--interval N]` as an idempotent reconciliation loop;
   - locked read-modify-write in `Store`;
   - a journal of reported Pays as the terminal-to-owner channel.

   Liabilities: indexer polling, stale locks, retry backoff.
2. **Major, R-OFF-02 is measured offline only.** It is measured against a preview snapshot and is not repeated at deploy time against live parameters. Resolution:
   - extract `measureWorstCase(client)` into the library;
   - have `deploy` run it and refuse when a limit is exceeded;
   - record the budgets in the deployment;
   - add a drift check in e2e.

   Liabilities: slower deploy, fixture code in the library.
3. **Nit, dev windows by default on public testnets.** The CLI default (`s.mainnet ? "default" : "dev"`) silently lifts R-OFF-11 on preview and preprod. Resolution: a `dev` profile only on devnet, in demos and in the kits; public testnets default to the production windows, with an opt-in flag.
4. **Nit (conditional), the evaluator keeps two redeemer byte layouts.** Resolution: emit canonical `serialise_data` at build time if the SDK allows it. If it does not, pin the wrapper's behaviour to the SDK version with a test.
