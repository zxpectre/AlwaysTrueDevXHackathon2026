// R-OFF-02: the execution budget of every operation at the worst admitted
// case (a value near maxValueSize), under the preview limits. In its own
// file so vitest runs it in parallel with the other offline tests.
import { describe, expect, it } from "vitest";

import { checkBudget, measureBudget, percentOf } from "./budget.js";
import { MAX_VALUE_SIZE } from "./core/protocol.js";
import { PROTOCOL_PARAMS } from "./testing/emulator.test-kit.js";
import { deployScenario, INITIAL } from "./testing/scenario.test-kit.js";

describe("R-OFF-02: execution budget at the worst admitted case", () => {
  it("Pay, the Refunds and Release stay within the transaction limits with a value near maxValueSize", async () => {
    const s = await deployScenario();
    const report = await measureBudget({ deployment: s.deployment, protocolParams: PROTOCOL_PARAMS, initial: INITIAL });
    // About 4 kB of tokens, just under the R-OFF-12 threshold and near maxValueSize.
    expect(report.valueSize).toBeGreaterThan(3_500);
    expect(report.valueSize).toBeLessThan(MAX_VALUE_SIZE);
    expect(report.operations.map((o) => o.operation)).toEqual([
      "OP-PAY",
      "OP-RELEASE",
      "OP-REFUND-OWNER",
      "OP-REFUND-RESCUE",
      "OP-REFUND-ESCROW-THIRD",
      "OP-REFUND-ESCROW-EARLY (owner)",
      "OP-REFUND-ESCROW-LATE (merchant)",
    ]);
    for (const o of report.operations) {
      expect(o.mem, o.operation).toBeGreaterThan(0n);
      expect(o.mem, o.operation).toBeLessThanOrEqual(PROTOCOL_PARAMS.maxTxExMem);
      expect(o.steps, o.operation).toBeLessThanOrEqual(PROTOCOL_PARAMS.maxTxExSteps);
      expect(o.txBytes, o.operation).toBeLessThanOrEqual(PROTOCOL_PARAMS.maxTxSize);
    }
    expect(checkBudget(report)).toEqual([]);
    console.log(`R-OFF-02 budget, value of ${report.valueSize} bytes:`);
    console.table(report.operations.map((o) => ({ operation: o.operation, mem: `${o.mem} (${percentOf(o.mem, PROTOCOL_PARAMS.maxTxExMem)}%)`, steps: `${o.steps} (${percentOf(o.steps, PROTOCOL_PARAMS.maxTxExSteps)}%)`, txBytes: o.txBytes })));
  }, 120_000);

  it("checkBudget names R-OFF-02 when an operation exceeds a limit", () => {
    const limits = { maxTxExMem: 10n, maxTxExSteps: 10n, maxTxSize: 10, maxValSize: 5000 };
    expect(checkBudget({ valueSize: 0, limits, operations: [{ operation: "OP-PAY", mem: 10n, steps: 10n, txBytes: 10 }] })).toEqual([]);
    for (const over of [{ mem: 11n }, { steps: 11n }, { txBytes: 11 }]) {
      const report = { valueSize: 0, limits, operations: [{ operation: "OP-PAY", mem: 10n, steps: 10n, txBytes: 10, ...over }] };
      expect(checkBudget(report).map((v) => v.anchor)).toEqual(["R-OFF-02"]);
    }
  });
});
