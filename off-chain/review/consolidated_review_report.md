# Consolidated review — off-chain (PROTOCOL.md compliance audit + /egm:egm-review)

Target: `off-chain/README.md`, with `PROTOCOL.md` and `off-chain/src/` as context. The review ran in uninterrupted mode, stages 5→8. Stage 9 did not apply: the README has no implementation plan section, so there is no DetailedRange.

Stage reports:
- [zoom_out_report.md](zoom_out_report.md)
- [comprehension_report.md](comprehension_report.md)
- [critic_report.md](critic_report.md)
- [intermediate_zoom_out_report.md](intermediate_zoom_out_report.md)

## Prioritized tasks

### 🔴 Blocker
None remain. The one Blocker the critic raised (no Alternatives or Risks sections) was dropped in stage 8: those sections belong to a feature spec, not a usage README.

### 🟡 Major
| # | Task | Status |
|---|---|---|
| M1 | R-OFF-04: script merchants and treasuries must be Plutus V2/V3 (`checkScriptPayee` in `pay`, deployment and propose) | Fixed + tests |
| M2 | R-OFF-06: record the gcql hash per instrument; hide or refuse instruments from another deployment | Fixed + test |
| M3 | R-OFF-12: the CLI terminal applies its policy (R-OFF-05 minimum load; credit window ≤ the owner's default) | Fixed (e2e green) |
| M4 | R-OFF-08 / R-OFF-15: no test covered them | Tests added |
| M5 | R-OFF-16 fail-open: an escrow that is gone with no visible spender counted as "refunded" | Fixed: new `"unknown"` outcome blocks recovery and warns + test |
| M6 | R-OFF-16: recovery checked only the first Pay from an address | Fixed: any Pay not ended blocks + test |
| M7 | R-OFF-16/01: address history silently truncated at 2,000 transactions | Fixed: reads to the end; an error past 100,000 |
| M8 | R-OFF-06 fail-open in `status` when the chain cannot be read | Fixed: fails closed |
| M9 | README: library flow, "always matches" claim, protocol summary, anchors, R-OFF-11 inline, colours, e2e skip and side effects, setup pointer | Fixed in README |
| M10 | R-OFF-16 monitor is one-shot (`watch --act`), not continuous; state is single-writer | Fixed (round 1, F1): `watch --follow --interval`; state written under a lock file + tests |
| M11 | R-OFF-01 / R-OFF-06 / R-OFF-12 are optional in the library (the caller must check) | Fixed (F2): `GcqlContract.open`; terminal policy required (explicit opt-out); `escrowRefundOwner` takes an observed Pay + tests |
| M12 | "Recognized" is written by the terminal; amount and merchant are not checked against an owner approval | Fixed (F3): owner approvals (`approve`), `recognizedPays` + tests |
| M13 | R-OFF-09: the displayed position does not follow a spend made by someone else | Fixed (F3): `status`/`watch` follow the balance on chain + e2e |
| M14 | Reference scripts at the operator's key address (liveness) | Documented (F4): demo/early testing only; a mainnet release uses an always-fail holder |
| M15 | R-OFF-02 measured offline only, not at deploy time against live parameters | Fixed (F4): `deploy` measures under live parameters, refuses on excess, records it |
| M16 | Custody: one mnemonic and a plaintext secret, yet the CLI allows mainnet | Fixed (F5): the CLI refuses mainnet |

### 🟢 Nit
| # | Task | Status |
|---|---|---|
| N1 | README: commands from the root, units, `last`, `core/errors`/`core/protocol`/`blueprint` in the table, Evolution SDK link, `vectors` command, no test count, master-secret warning, browser `ChainIndex`, `/node` scope | Fixed |
| N2 | `src/deployment.ts:3` pointed at a list the README does not have | Fixed |
| N3 | Dev windows by default on public testnets (catalyst #3) | Kept as is (round 1) |
| N4 | Confirmation depth (§8.4), `knownPolicies` and "little data", an overdue-apply warning (R-OFF-17) | Fixed (F6): `GCQL_CONFIRMATIONS`, R-OFF-17 overdue warning; `knownPolicies` explained, open |
| N5 | Evaluator keeps two redeemer byte layouts (catalyst #4) | Pinned (F6): test fixes the SDK versions and the rewrite's assumption |
| — | Dropped in stage 8: critic A sections, glossary items, minor style nits | Dropped |

## Traceability matrix
| Raw finding | Task |
|---|---|
| Audit: R-OFF-04 not implemented | M1 |
| Audit: R-OFF-06 script hash per instrument | M2 |
| Audit: R-OFF-12 not applied by CLI; critic B8 (part) | M3, M11 |
| Audit: R-OFF-08/R-OFF-15 untested | M4 |
| Critic B2 | M5 |
| Critic B3 | M6 |
| Critic B4 | M7 |
| Critic B7 | M8 |
| Zoom-out #1, #2, #5, #6, #10; comprehension #1, #3; style L6, L55-56, L79-80; stage 8 keep items 1–7 | M9 |
| Catalyst #1; critic B1 | M10 |
| Critic B6, B8; zoom-out #2 (library) | M11 |
| Critic B5; catalyst #1 (journal) | M12 |
| Critic B9 | M13 |
| Critic B10 | M14 |
| Catalyst #2 | M15 |
| Critic B11 | M16 |
| Zoom-out #3, #4, #7–9, #11–14; comprehension #2, #4–8, #12, #17–18; structural C; style nits; stage 8 keep items 8–16 | N1, N2 |
| Catalyst #3 | N3 |
| Critic B12–B14 | N4 |
| Catalyst #4 | N5 |
| Critic A; comprehension #9–11, #13–16, #19 | Dropped (stage 8) |
