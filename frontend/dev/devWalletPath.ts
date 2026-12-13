// Shared by the dev server plugin (dev/devWallet.ts) and the page (src/wallet/devnet.ts).
// No imports: the page bundle must not pull the plugin or Node code.

/** Where `vite dev` on devnet serves the test accounts. */
export const DEV_WALLET_PATH = "/__dev-wallet";
