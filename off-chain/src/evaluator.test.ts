// The local evaluator (R-OFF-08) rewrites redeemer data into the layout a node
// evaluates (evaluator.ts). That rewrite rests on how this SDK version writes
// redeemers; these tests pin it, so an upgrade of Evolution or of the UPLC
// evaluator fails here first instead of as rejected transactions.
import { readFileSync } from "node:fs";

import { Transaction } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { actionToData, serialiseDataHex } from "./core/codec.js";
import { toHex } from "./core/hash.js";
import { canonicalLayout, canonicalRedeemerBytes } from "./evaluator.js";
import { deployScenario } from "./testing/scenario.test-kit.js";
import { txHashOf } from "./txview.js";

/** The versions the canonical rewrite was verified against (devnet e2e included). */
const VERIFIED = { "@evolution-sdk/evolution": "0.5.19", "@evolution-sdk/aiken-uplc": "2.0.19" } as const;

const installed = (name: string): string => JSON.parse(readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), "utf8")).version;

describe("evaluator pinned to the SDK version (R-OFF-08)", () => {
  it.each(Object.entries(VERIFIED))("%s is the verified version %s (after an upgrade: re-verify evaluator.ts, then update this pin)", (name, version) => {
    expect(installed(name)).toBe(version);
  });

  it("Evolution writes redeemer data in another layout than serialise_data, and the rewrite yields exactly that layout", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    const link = s.chain.links[2]!;
    const built = await s.as(s.owner).refundOwner({ params: p, link });
    const tx = Transaction.fromCBORHex(built.txCbor);
    const node = serialiseDataHex(actionToData({ type: "RefundOwner", params: p, link }));
    // The assumption behind the rewrite: the builder's bytes are not the node's layout.
    expect(built.txCbor.includes(node)).toBe(false);
    const rewritten = toHex(canonicalRedeemerBytes(tx));
    expect(rewritten.includes(node)).toBe(true);
    // Only the witness set changes: same body, same transaction id; and the rewrite is stable.
    expect(txHashOf(rewritten)).toBe(txHashOf(built.txCbor));
    expect(Transaction.toCBORHex(canonicalLayout(tx))).toBe(rewritten);
    expect(toHex(canonicalRedeemerBytes(canonicalLayout(tx)))).toBe(rewritten);
  }, 60_000);
});
