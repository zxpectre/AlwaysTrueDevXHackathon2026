// Console helpers and status panels: plain-text degradation, widths, ADA
// parsing, and what each panel says in each state.
import { describe, expect, it } from "vitest";

import { DEV_WINDOWS } from "../core/protocol.js";
import { escrow } from "../core/fixtures.test-kit.js";
import { lovelace } from "../core/value.js";
import type { Deployment } from "../deployment.js";
import type { PayRecord } from "../store.js";
import { budgetPanel, deploymentPanel, escrowPanel, instrumentPanel, timeline, valueText, walletsPanel } from "./panels.js";
import { ada, box, cells, cli, duration, parseAda, short } from "./console.js";

const PLAIN = { tty: false, unicode: false, color: false, links: false, columns: 80 };
const FANCY = { tty: true, unicode: true, color: false, links: false, columns: 80 };
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("console", () => {
  it("parses and prints ADA amounts exactly", () => {
    expect(parseAda("2.5")).toBe(2_500_000n);
    expect(parseAda("10")).toBe(10_000_000n);
    expect(parseAda("0.000001")).toBe(1n);
    expect(() => parseAda("1.0000001")).toThrow(/ADA amount/);
    expect(() => parseAda("-1")).toThrow();
    expect(ada(2_500_000n)).toBe("2.5 tADA");
    expect(ada(3_000_000n, true)).toBe("3 ADA");
    expect(ada(-1n)).toBe("-0.000001 tADA");
  });

  it("measures emoji as two cells and shortens long values", () => {
    expect(cells("ab")).toBe(2);
    expect(cells("🔗x")).toBe(3);
    expect(short("a".repeat(40), 4, 2)).toBe("aaaa…aa");
    expect(short("abc")).toBe("abc");
    expect(duration(61_000n)).toBe("1m 01s");
    expect(duration(3_660_000)).toBe("1h 01m");
    expect(duration(500)).toBe("1s");
  });

  it("draws boxes of equal width on a Unicode terminal and plain text elsewhere", () => {
    const fancy = box("🔗 Title", ["row", [["left ", "dim"], ["right", "green"]], null, "x".repeat(120)], { ...FANCY, aside: "aside" }).split("\n");
    const widths = new Set(fancy.map((l) => cells(strip(l))));
    expect(widths.size).toBe(1);
    expect(fancy[0]).toMatch(/^╭─+╮$/);
    const plain = box("Title", ["row", null], { ...PLAIN, aside: "aside" });
    expect(plain).toBe("Title · aside\n  row\n");
  });

  it("prints commands relative to where just ran", () => {
    expect(cli("status", {})).toBe("just -f off-chain/Justfile cli status");
    const root = new URL("../../../", import.meta.url).pathname;
    const offChain = new URL("../../", import.meta.url).pathname;
    expect(cli("status", { GCQL_INVOKED_FROM: root })).toBe("just gcql status");
    expect(cli("status", { GCQL_INVOKED_FROM: offChain })).toBe("just cli status");
  });
});

const deployment: Deployment = {
  network: "preview",
  networkId: 0,
  gcql: {
    scriptHash: "aa".repeat(28),
    config: { settingsPolicy: "bb".repeat(28), settingsAsset: "00", fallback: { treasury: escrow().treasuryAddr, releaseFee: 2_000_000n, sweepFee: 2_000_000n } },
    referenceScript: { txHash: "cc".repeat(32), outputIndex: 0 },
  },
  settings: {
    policyId: "bb".repeat(28),
    config: { seed: { txHash: "dd".repeat(32), outputIndex: 0 }, proposeAuth: { type: "key", hash: "ee".repeat(28) }, applyAuth: { type: "key", hash: "ee".repeat(28) }, applyDelay: 60_000n, tokenName: "00" },
    referenceScript: { txHash: "cc".repeat(32), outputIndex: 1 },
  },
  deployTx: "cc".repeat(32),
};

describe("panels", () => {
  it("wallets: zero balances in yellow, real funds flagged on mainnet", () => {
    const text = walletsPanel("mainnet", [{ role: "owner", bech32: "addr1" + "q".repeat(50), lovelace: 0n }], PLAIN);
    expect(text).toContain("0 ADA");
    expect(text).toContain("Mainnet: these are real funds.");
    expect(walletsPanel("preview", [{ role: "merchant", bech32: "addr_test1xyz", lovelace: undefined }], PLAIN)).toContain("?");
  });

  it("deployment: R-OFF-06 outcome per script, pending proposal and fee source", () => {
    const ok = deploymentPanel(
      {
        deployment,
        onChain: { gcql: "aa".repeat(28), settings: "bb".repeat(28) },
        violations: [],
        settings: { current: { treasury: escrow().treasuryAddr, releaseFee: 1_000_000n, sweepFee: 1_000_000n }, next: { treasury: escrow().treasuryAddr, releaseFee: 1_500_000n, sweepFee: 1_000_000n }, nextApply: 70_000n },
        feeSource: { kind: "fallback", fees: deployment.gcql.config.fallback, reason: "R-SET-05: missing" },
        now: 10_000n,
      },
      PLAIN,
    );
    expect(ok.match(/✓ matches the chain/g)).toHaveLength(2);
    expect(ok).toContain("proposed");
    expect(ok).toContain("in 1m 00s");
    expect(ok).toContain("fallback (R-SET-05: missing)");
    const bad = deploymentPanel({ deployment, onChain: { gcql: "ff".repeat(28) }, violations: [{ anchor: "R-OFF-06", message: "differs" }], now: 0n }, PLAIN);
    expect(bad).toContain("✗ differs on chain");
    expect(bad).toContain("? not reached");
    expect(bad).toContain("✗ R-OFF-06 differs");
  });

  it("deployment: R-OFF-17 flags a pending change whose next_apply has passed", () => {
    const settings = { current: { treasury: escrow().treasuryAddr, releaseFee: 1_000_000n, sweepFee: 1_000_000n }, next: { treasury: escrow().treasuryAddr, releaseFee: 1_500_000n, sweepFee: 1_000_000n }, nextApply: 70_000n };
    const overdue = deploymentPanel({ deployment, onChain: { gcql: "aa".repeat(28), settings: "bb".repeat(28) }, violations: [], settings, now: 370_000n }, PLAIN);
    expect(overdue).toContain("overdue by 5m 00s: R-OFF-17 says apply it now");
  });

  it("R-OFF-02: the budget panel shows each operation's share and marks one over a limit", () => {
    const limits = { maxTxExMem: 1_000n, maxTxExSteps: 1_000n, maxTxSize: 100, maxValSize: 5000 };
    const ok = budgetPanel({ valueSize: 4000, limits, operations: [{ operation: "OP-PAY", mem: 500n, steps: 250n, txBytes: 50 }] });
    expect(strip(ok)).toContain("mem  50.0%  cpu  25.0%");
    const withBudget = deploymentPanel({ deployment: { ...deployment, budget: { measuredAt: "2026-12-13T00:00:00Z", valueSize: 4000, limits, operations: [{ operation: "OP-PAY", mem: 500n, steps: 250n, txBytes: 50 }] } }, violations: [], now: 0n }, PLAIN);
    expect(withBudget).toContain("worst operation at 50.0% of a limit (measured 2026-12-13)");
  });

  it("instrument: balance, position, dev windows and warnings", () => {
    const record = { id: "i1", scriptHash: "ab".repeat(28), nonce: "00".repeat(16), length: 64, netId: 0, ...DEV_WINDOWS, devWindows: true, createdAt: "", position: 3 };
    const text = instrumentPanel({ record, bech32: "addr_test1" + "w".repeat(50), value: lovelace(20_000_000n), utxos: 2, linksLeft: 61, warnings: [{ anchor: "R-OFF-16", message: "2 UTxOs" }], mainnet: false }, PLAIN);
    expect(text).toContain("20 tADA");
    expect(text).toContain("x3 · 61 links left of 64");
    expect(text).toContain("(dev)");
    expect(text).toContain("! R-OFF-16 2 UTxOs");
    expect(instrumentPanel({ record, bech32: "a", value: [], utxos: 0, linksLeft: 61, mainnet: false }, PLAIN)).toContain("empty");
  });

  it("escrow: phase, time left and the timeline marker", () => {
    const e = escrow();
    const pay: PayRecord = { txHash: "ab".repeat(32), escrow: e, escrowRef: { txHash: "ab".repeat(32), outputIndex: 0 }, by: "third", recognized: false, createdAt: "", status: "open" };
    const before = escrowPanel({ pay, now: e.cancelUntil - 5_000n, mainnet: false }, PLAIN);
    expect(before).toContain("cancelable · 5s left");
    expect(before).toContain("not recognized by the owner");
    expect(escrowPanel({ pay, now: e.cancelUntil + 1n, mainnet: false }, PLAIN)).toContain("late");
    expect(escrowPanel({ pay, now: e.creditUntil + 1n, mainnet: false }, PLAIN)).toContain("payable");
    expect(escrowPanel({ pay: { ...pay, status: "released" }, now: 0n, mainnet: false }, PLAIN)).toContain("outcome       released");

    const bar = (now: bigint) => (timeline(e, now, 20, false) as [string][]).map(([t]) => t).join("");
    expect(bar(e.cancelUntil - e.succParams.cancelWindow)).toMatch(/^Pay \*/);
    expect(bar(e.creditUntil + 10n)).toMatch(/\*  ?✓ payable$/);
    expect(valueText([["", [["", 1_000_000n]]], ["ab".repeat(28), [["01", 1n], ["02", 1n]]]])).toBe("1 tADA + 2 tokens");
  });
});
