import { configDefaults, defineConfig } from "vitest/config";

// Unit and offline tests (no network). The e2e suites run with
// vitest.e2e.config.ts against a devnet or a public testnet.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "src/e2e/**"],
  },
});
