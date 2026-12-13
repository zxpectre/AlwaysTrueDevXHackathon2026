# Stage 8 — Intermediate Zoom Out

Reviewer: egm-zoom-out (zoom-out-standard). It audited stages 5–7 for scope creep.

**Verdict: the reports over-reach.** Taken together they would grow an 81-line usage README to several hundred lines. Much of what they ask for already exists in `PROTOCOL.md` (Abstract, §2 Terminology, Anchor Index) and in the root `README.md` (setup, network, Yaci). Cap the additions at about 20–25 lines and point to those documents instead.

## Keep (merged), by priority
1. **Major.** Add a library flow sketch: `deploymentFromJson` → `checkDeployment(record, await contract.onChainScriptHashes())`, refuse on violations → build → `.withCip30` / `signAndSubmit`.
2. **Major.** Correct the "always matches" claim: rebuild on-chain first; drift is caught by R-OFF-06 at runtime.
3. **Major.** Add one sentence on what the protocol is, plus a link to `PROTOCOL.md`.
4. **Major.** Say once where the R-… anchors live, and state R-OFF-11 inline.
5. **Major.** Correct L56: dev windows are yellow; mainnet is red.
6. **Major.** Note that e2e is skipped (green) without a network, and that it deploys on a public network.
7. **Major.** Add a one-line setup pointer (`.env.example`, `../README.md`) instead of a setup section.
8. **Nit.** Commands run from the project root; order: `just up` or a funded account → `deploy` → `fund`.
9. **Nit.** `/node` is the CLI support layer, and the package is not published.
10. **Nit.** Warn not to delete or share `.data/` (master secret).
11. **Nit.** Browser users supply their own `ChainIndex`.
12. **Nit.** Remove "131 tests".
13. **Nit.** Add `core/errors` (`ProtocolError` anchors) to the module table.
14. **Nit.** Give units and the meaning of `last` in the command comments.
15. **Nit.** Link the Evolution SDK; add the `vectors` command.
16. **Nit, code.** Fix the comment in `src/deployment.ts:3` that points at a list the README does not have.

## Drop
- Critic A (Alternatives, Risks, Problem Statement, Goals, data flow): it applies the feature-spec standard to a usage README.
- The glossary items in comprehension (#9–11, #13–14) duplicate PROTOCOL §2.
- Comprehension #15–17 and #19, and the minor style nits.
- Catalyst #1, #2 and #4 as README content. They are new features and refactors.

## Re-route (code track, not README)
- Critic B1–B14 are code-conformance findings. B2, B4 and B7 look like real fail-open paths.
- Catalyst #3 (dev windows on by default on public testnets) is a design decision.
