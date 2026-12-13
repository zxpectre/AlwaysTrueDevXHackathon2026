import { afterEach, describe, expect, it } from "vitest";

import { confirmationDepth, loadEnv } from "./node.js";

describe("environment and confirmations (§8.4)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const env = (vars: Record<string, string | undefined>) => {
    for (const k of ["INDEXER_URL", "GCQL_NETWORK", "GCQL_CONFIRMATIONS", "MNEMONIC", "CARDANO_NETWORK", "DEMETER_API_KEY"]) delete process.env[k];
    Object.assign(process.env, vars);
    return loadEnv({ envFiles: [] });
  };

  it("counts the tip block as one confirmation and an unknown transaction as none", () => {
    expect(confirmationDepth(100, 100)).toBe(1);
    expect(confirmationDepth(100, 96)).toBe(5);
    expect(confirmationDepth(100, undefined)).toBe(0);
    expect(confirmationDepth(100, 101)).toBe(0);
  });

  it("GCQL_CONFIRMATIONS sets k (default 1) and must be a whole number of blocks", () => {
    const base = { INDEXER_URL: "http://localhost:8080/api/v1", MNEMONIC: "test only" };
    const ok = env(base);
    expect(ok.ok && ok.env.confirmations).toBe(1);
    const three = env({ ...base, GCQL_CONFIRMATIONS: "3" });
    expect(three.ok && three.env.confirmations).toBe(3);
    for (const bad of ["0", "1.5", "two"]) {
      const r = env({ ...base, GCQL_CONFIRMATIONS: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.missing.join()).toContain("GCQL_CONFIRMATIONS");
    }
  });
});
