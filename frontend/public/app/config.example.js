// Template of config.js, which build-config.mjs writes from the environment.
// Without config.js the app uses these same defaults.
window.GC_CONFIG = {
  network: "preview",
  apiUrl: "/.netlify/functions/chain",
  deploymentUrl: "./deployment.preview.json",
  gaToken: "",
  walletUrl: "https://wallet.gamechanger.finance",
  explorerUrl: "",
};
