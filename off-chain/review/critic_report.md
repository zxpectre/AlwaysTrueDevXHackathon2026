# Stage 7 — Critic Review (single pass, uninterrupted)

Target: `off-chain/README.md` (FeatureRange 1..End). Standards: feature-spec-standard for the design and structural reviewers.
Context: `PROTOCOL.md`, `off-chain/src/`, `off-chain/Justfile` and `off-chain/.env.example`.

The README is a usage and reference document, not a feature spec. All three reviewers point out that it therefore lacks every section the standard requires. Those findings are grouped under A; B and C hold the findings that apply under any standard.

## A. Standard compliance (structural + design)
- **Blocker.** There is no Alternatives Considered section. Decisions that need one:
  - bundling the blueprint at build time;
  - unsigned CBOR;
  - root vs `/node` subpaths;
  - one mnemonic for all roles;
  - Demeter;
  - Evolution SDK;
  - reference scripts at the operator's key address;
  - the rewrite-then-evaluate evaluator;
  - a polling monitor instead of chain-sync;
  - a plaintext master secret.
- **Blocker.** There is no Risks & Mitigations section. Missing risks: the plaintext master secret, one mnemonic for all roles, the R-OFF-11 dev override, trust in the indexer, and a stale parameter snapshot.
- **Major.** There is no Problem Statement and no Goals & Non-Goals.
- **Major.** There is no data-flow description: network → provider → builders → local evaluation → signing → submission, and how the monitor reads transactions (CBOR first, then the JSON fallback).

## B. Design / R-OFF conformance (egm-design) — code findings
1. **Major R-OFF-16.** `watch --act` runs one scan and exits. There is no follow mode and no notification hook (`commands.ts:420-464`).
2. **Major R-OFF-16, fail-open.** `escrowOutcome` returns `"refunded"` when the UTxO is gone and no spender is found. That outcome can come from indexer lag or an error, and it then allows a depth-2 recovery while the escrow is still open (`watch.ts:93-104`, `monitor.ts:118,130`). Fix: add an `"unknown"` outcome that blocks recovery and is treated as open for refunds.
3. **Major R-OFF-16.** The left-out recovery check looks only at the first Pay from a position, so a second open Pay (the two-Pay case in §8.2) does not block it (`monitor.ts:129-130`). Fix: block if any Pay from that lock is still open.
4. **Major R-OFF-16/R-OFF-01.** `addressTransactions` reads `order=asc` and silently stops at 20 pages. An attacker can push new transactions out of view with dust deposits (`node.ts:266-275`). Fix: read to the end, or fail at the cap.
5. **Major.** "Recognized" is written by the terminal's `pay` command, and the amount and merchant are never compared against an owner approval (`commands.ts:292`).
6. **Major R-OFF-01.** `escrowRefundOwner` in the library does not check that the escrow is the output of a confirmed OP-PAY that spent an owner position. `isOwnersEscrow` is never called.
7. **Major R-OFF-06, fail-open in `status`.** When `onChainScriptHashes()` throws, `violations` is `undefined`, `!violations?.length` is true, and addresses are still shown (`commands.ts:81-88,168-172`).
8. **Major R-OFF-06/R-OFF-12.** Both are optional in the library: `GcqlContract` accepts an unchecked deployment, and `pay` skips the policy when it is omitted.
9. **Major R-OFF-09.** The displayed position advances only for operations this process ran. After a third party spends from that position, `status` still shows the burned address.
10. **Major.** Reference scripts sit at the operator's key address, and the `refCache` is never invalidated. If another wallet spends that UTxO, every operation stops.
11. **Major.** Custody on mainnet: all roles come from one mnemonic, the master secret is a plaintext file, and propose and apply use one key, yet mainnet deploy and fund are allowed.
12. **Nit §8.4.** "Confirmed" means one block; there is no configurable confirmation depth.
13. **Nit R-OFF-16.** `knownPolicies` is never supplied, and "little data" is not implemented.
14. **Nit R-OFF-17.** `status` and `watch` do not warn when a settings change is overdue.

The reviewer confirmed conformance for R-OFF-02, 03, 04, 05, 07, 08, 10, 11, 13, 14 and 15.

## C. Structure and style (structural + style)
- **Major.** The module table leaves out `core/errors`, `core/protocol`, `blueprint`, and the `/node` and `store` modules.
- **Major.** Commands use inconsistent directories. Fix: state once that all commands run from the root, and say why `just deploy` differs from `just gcql …`.
- **Major.** Rule anchors are plain text. Fix: link them as `../PROTOCOL.md#R-…` and state R-OFF-11 inline.
- **Major.** There is no Configuration or Prerequisites section (`.env.example`, network choice, `just`, Node, Yaci, aiken).
- **Major (style).** Overclaims:
  - "always matches" (L6);
  - "lifts R-OFF-11 … its panels" (L55-56);
  - "131 tests" (L70);
  - R-OFF-02 does not list the operations it measures (L79-80);
  - L76-80 packs four claims into one sentence.
- **Nit (style).**
  - L1/L3: expand GCQL.
  - L16-18: say "in the browser" vs "in Node".
  - L25: "fails before signing".
  - L30: figurative wording.
  - L41: passive voice.
  - L43/L45: commands without comments.
  - L48: loose wording.
  - L49-51: mixed parenthetical.
  - L55: "a few minutes".
  - L73: the prerequisite is hidden.
