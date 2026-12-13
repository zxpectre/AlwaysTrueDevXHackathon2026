// Validation of every intent with the official GameChanger library and the
// wallet's GCScript schema. The schema is the wallet's (about 1.6 MB) and is
// not vendored: point GC_SCHEMA_FILE at a copy to run this suite.
import { readFileSync } from "node:fs";

import gc from "@gamechanger-finance/gc";
import { describe, expect, it } from "vitest";

import { PREPARED_BY, USER_INTENTS } from "./intents";

const schemaFile = process.env.GC_SCHEMA_FILE;

describe.runIf(schemaFile)("intents against the wallet's GCScript schema", () => {
  const useSchema = schemaFile ? JSON.parse(readFileSync(schemaFile, "utf8")) : {};
  const deployment = { network: "preprod", gcqlHash: "aa".repeat(28), reference: { txHash: "bb".repeat(32), index: 0, scriptSize: 7104 }, treasury: "addr_test1" };

  for (const [name, make] of Object.entries(USER_INTENTS)) {
    it(`${name} is a valid GCScript`, async () => {
      const script = (make as (a: object) => object)({ preparedBy: PREPARED_BY, runId: "r", wallet: "addr_test1", deployment });
      const report = JSON.parse(gc.utils.dataURIToBuffer(await gc.validate.file({ input: JSON.stringify(script), useSchema })).toString()) as { isValid: boolean; errors: unknown[] };
      expect(report.errors, JSON.stringify(report.errors).slice(0, 2000)).toEqual([]);
      expect(report.isValid).toBe(true);
    });
  }
});
