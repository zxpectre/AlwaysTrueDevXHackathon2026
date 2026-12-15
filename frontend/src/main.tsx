// Entry point: read config.js, then mount the app.
import "./styles/app.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app/App";
import { getConfig } from "./config";
import { handOver, peekResult, returnedFromRedirect, takeResult } from "./gc/transport";
import { detectLanguage, translate } from "./i18n/strings";
import { initAnalytics } from "./services/analytics";
import { SessionProvider } from "./state/session";
import { StoreProvider } from "./state/store";

const root = document.getElementById("root")!;

/**
 * A page that GameChanger Wallet returned to (a popup, or a new tab) hands
 * the result to the GC Card tab that launched the run and closes, without
 * starting the app (no unlock, no scans). This tab applies it itself when it
 * launched the run (it left for the wallet), or when no tab takes it.
 */
const raw = peekResult();
if (raw !== undefined && !returnedFromRedirect()) {
  const lang = detectLanguage(navigator.language);
  root.innerHTML = `<div class="app-shell"><section class="boot-status" role="status"><p class="muted"></p></section></div>`;
  const note = root.querySelector("p")!;
  note.textContent = translate(lang, "gc.returning");
  if (await handOver(raw)) {
    takeResult();
    window.close();
    // Browsers keep tabs the user opened: say it is done.
    note.textContent = translate(lang, "gc.handedOver");
    await new Promise(() => undefined);
  }
}

const config = await getConfig();
initAnalytics(config.gaToken);

createRoot(root).render(
  <StrictMode>
    <StoreProvider config={config}>
      <SessionProvider>
        <App />
      </SessionProvider>
    </StoreProvider>
  </StrictMode>,
);
