// Entry point: read config.js, then mount the app.
import "./styles/app.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app/App";
import { getConfig } from "./config";
import { initAnalytics } from "./services/analytics";
import { SessionProvider } from "./state/session";
import { StoreProvider } from "./state/store";

const config = await getConfig();
initAnalytics(config.gaToken);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StoreProvider config={config}>
      <SessionProvider>
        <App />
      </SessionProvider>
    </StoreProvider>
  </StrictMode>,
);
