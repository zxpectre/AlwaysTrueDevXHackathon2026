// The app shell: header (logo, network, theme, settings), the Cards and
// Charge screens, the bottom tab bar, banners, sheets and the toast.
import { useEffect, useState } from "react";

import type { CardWallet } from "../state/model";
import { type Role, useSession } from "../state/session";
import { useStore } from "../state/store";
import { Icon } from "../ui/Icon";
import { CardsScreen as CardsScreenRoot } from "../views/Cards";
import { ChargeScreen } from "../views/Charge";
import { ConnectSheet, HandedOver, LaunchSheet } from "../views/Connect";
import { HistorySheet } from "../views/History";
import { Onboarding } from "../views/Onboarding";
import { SettingsSheet } from "../views/Settings";
import { ImportWallet, NewWallet, Unlock, WalletsSheet } from "../views/Wallets";

type Tab = "cards" | "charge";
type SheetState = { kind: "settings" } | { kind: "wallets" } | { kind: "new" } | { kind: "import" } | { kind: "history" } | { kind: "connect"; roles: Role[] } | { kind: "unlock"; wallet: CardWallet } | undefined;

const tabFromUrl = (): Tab => (new URLSearchParams(location.search).get("mode") === "charge" ? "charge" : "cards");

export function App() {
  const { t, state, dispatch, config, staleState, resetState } = useStore();
  const { net, toast, opened, handedOver } = useSession();
  const [tab, setTab] = useState<Tab>(tabFromUrl);
  const [sheet, setSheet] = useState<SheetState>();

  const go = (next: Tab) => {
    setTab(next);
    const url = new URL(location.href);
    if (next === "charge") url.searchParams.set("mode", "charge");
    else url.searchParams.delete("mode");
    history.replaceState(null, "", url);
  };

  // Ask to open the current wallet once per session.
  const current = state.wallets.find((w) => w.id === state.currentWalletId && !w.archived);
  useEffect(() => {
    if (current && !opened(current.id) && tab === "cards" && state.prefs.onboarded) setSheet((s) => s ?? { kind: "unlock", wallet: current });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, state.prefs.onboarded]);

  const close = () => setSheet(undefined);

  return (
    <div className="phone-shell">
      <a className="skip-link" href="#main">
        {t("common.skipToContent")}
      </a>
      <header className="app-header">
        <span className="brand">
          <img src="./assets/logo.webp" alt={t("app.title")} width={194} height={42} />
        </span>
        <span className="header-tools">
          <span className="network-indicator" title={config.network}>
            <span className="network-pill" data-network={config.network}>
              <span /> {t(`header.network.${config.network}`)}
            </span>
          </span>
          <button type="button" className="icon-button" aria-label={t("header.theme")} onClick={() => dispatch({ type: "prefs", prefs: { theme: state.prefs.theme === "dark" ? "light" : "dark" } })}>
            <Icon name={state.prefs.theme === "dark" ? "sun" : "moon"} />
          </button>
          <button type="button" className="icon-button" aria-label={t("header.settings")} onClick={() => setSheet({ kind: "settings" })}>
            <Icon name="settings" />
          </button>
        </span>
      </header>

      <main id="main" className="main-content" tabIndex={-1}>
        {staleState ? (
          <div className="inline-message warn service-banner" role="status">
            <span className="grow">{t("service.updating")}</span>
            <button type="button" className="text-button" onClick={resetState}>
              {t("common.retry")}
            </button>
          </div>
        ) : null}
        {net.kind === "unavailable" ? (
          <p className="inline-message warn service-banner" role="status">
            {t("service.updating")} · {t("service.updatingHint")}
          </p>
        ) : net.kind === "offline" ? (
          <p className="inline-message danger service-banner" role="status">
            {t("service.offline")}
          </p>
        ) : null}

        {handedOver ? (
          <HandedOver />
        ) : !state.prefs.onboarded ? (
          <Onboarding />
        ) : tab === "cards" ? (
          <CardsScreenRoot onWallets={() => setSheet({ kind: state.wallets.length === 0 ? "new" : "wallets" })} onHistory={() => setSheet({ kind: "history" })} onUnlock={(wallet) => setSheet({ kind: "unlock", wallet })} />
        ) : (
          <ChargeScreen onConnect={() => setSheet({ kind: "connect", roles: ["payout"] })} />
        )}
      </main>

      {state.prefs.onboarded ? (
        <nav className="main-nav" aria-label={t("app.title")}>
          {(["cards", "charge"] as const).map((name) => (
            <a
              key={name}
              href={name === "charge" ? "?mode=charge" : "./"}
              {...(tab === name ? { "aria-current": "page" as const } : {})}
              onClick={(e) => {
                e.preventDefault();
                go(name);
              }}
            >
              <span className="tab-icon">
                <Icon name={name === "cards" ? "credit-card" : "receipt-text"} />
              </span>
              {t(name === "cards" ? "nav.cards" : "nav.charge")}
            </a>
          ))}
        </nav>
      ) : null}

      {sheet?.kind === "settings" ? <SettingsSheet onClose={close} onConnect={(roles) => setSheet({ kind: "connect", roles })} /> : null}
      {sheet?.kind === "wallets" ? <WalletsSheet onClose={close} onNew={() => setSheet({ kind: "new" })} onImport={() => setSheet({ kind: "import" })} /> : null}
      {sheet?.kind === "new" ? <NewWallet onClose={close} /> : null}
      {sheet?.kind === "import" ? <ImportWallet onClose={close} /> : null}
      {sheet?.kind === "history" ? <HistorySheet onClose={close} /> : null}
      {sheet?.kind === "connect" ? <ConnectSheet roles={sheet.roles} onClose={close} /> : null}
      {sheet?.kind === "unlock" ? <Unlock wallet={sheet.wallet} onClose={close} /> : null}
      <LaunchSheet />

      {toast ? (
        <div className="toast" role="status" aria-live="polite">
          <div>{toast}</div>
        </div>
      ) : null}
    </div>
  );
}
