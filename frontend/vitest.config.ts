import { defineConfig } from "vitest/config";
import wasm from "vite-plugin-wasm";

export default defineConfig({
  plugins: [wasm()],
  resolve: { dedupe: ["@evolution-sdk/evolution", "@evolution-sdk/aiken-uplc", "@noble/hashes", "effect"] },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}", "test/**/*.test.{ts,mjs}"],
    exclude: ["**/*.e2e.test.ts", "node_modules/**"],
    setupFiles: ["test/setup.ts"],
    testTimeout: 30_000,
  },
});
