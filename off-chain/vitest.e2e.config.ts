import { defineConfig } from "vitest/config";

// End-to-end suites: real transactions on the devnet (INDEXER_URL set) or on
// GCQL_E2E_NETWORK (preview | preprod). One file at a time, in order: they
// share wallets and wait for real time windows.
export default defineConfig({
  test: {
    include: ["src/e2e/**/*.e2e.test.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 15 * 60_000,
    hookTimeout: 10 * 60_000,
  },
});
