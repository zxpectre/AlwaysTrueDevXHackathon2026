// The app shell: header (logo, network, notifications, settings), the Cards and Charge
// screens, the tab bar with the card scanner in its centre, banners, sheets
// and the toast. On wide screens the tab bar becomes a side rail.
import { useEffect, useState } from "react";

import { networkIdOf } from "../config";
import { cardOfLink } from "../domain/cards";
import { type CardPayload, payloadFromFragment } from "../domain/payload";
import type { CardWallet } from "../state/model";
import { useSession } from "../state/session";
import { useStore } from "../state/store";
import { Icon } from "../ui/Icon";
import { CardsScreen } from "../views/Cards";
import { ChargeScreen } from "../views/Charge";
import { ConnectSheet, LaunchBar } from "../views/Connect";
import { HistorySheet } from "../views/History";
import { NotificationBell, NotificationsSheet } from "../views/Notifications";
import { CardReader, ReadResult } from "../views/Reader";
import { SettingsSheet } from "../views/Settings";
import { ImportWallet, NewWallet, Unlock, WalletsSheet } from "../views/Wallets";

type Tab = "cards" | "charge";
type SheetState = { kind: "settings" } | { kind: "wallets" } | { kind: "new" } | { kind: "import" } | { kind: "history" } | { kind: "connect" } | { kind: "unlock"; wallet: CardWallet } | { kind: "scan" } | { kind: "notifications" } | undefined;

const TAB_KEY = "gc.tab";
/**
 * The screen to show: `?mode=charge` or a card in the fragment (a card's
 * code opened by the phone's camera), else the screen this tab was on
 * before the wallet's round trip.
 */
const tabFromUrl = (): Tab => {
  if (new URLSearchParams(location.search).get("mode") === "charge" || payloadFromFragment(location.hash)) return "charge";
  return sessionStorage.getItem(TAB_KEY) === "charge" ? "charge" : "cards";
};

/** Take a card from the URL fragment, and clear the fragment (the card's link is not kept in the address bar or history). */
function takeFragmentCard(): CardPayload | undefined {
  const card = payloadFromFragment(location.hash);
  if (card) history.replaceState(history.state, "", location.pathname + location.search);
  return card;
}

export function App() {
  const { t, state, dispatch, config, staleState, resetState } = useStore();
  const { net, toast, opened, scans, restoring, showToast } = useSession();
  const [tab, setTab] = useState<Tab>(tabFromUrl);
  const [sheet, setSheet] = useState<SheetState>();
  const [fundNew, setFundNew] = useState(false);
  const [scanned, setScanned] = useState<CardPayload | undefined>(takeFragmentCard);
  const [focus, setFocus] = useState<{ number: number; at: number }>();
  /** Bulk mode: the last card read, shown in the reader itself. */
  const [lastRead, setLastRead] = useState<{ at: number; number?: number; state?: string; title: string; detail?: string; foreign?: CardPayload }>();

  // The address keeps `?mode=charge`, and this tab's session remembers the screen across the wallet's round trip.
  useEffect(() => {
    sessionStorage.setItem(TAB_KEY, tab);
    const url = new URL(location.href);
    if (tab === "charge") url.searchParams.set("mode", "charge");
    else url.searchParams.delete("mode");
    history.replaceState(history.state, "", url);
    // Unlocking a card wallet belongs to Cards: it never covers the merchant's screen.
    if (tab === "charge") setSheet((s) => (s?.kind === "unlock" ? undefined : s));
  }, [tab]);

  // A card's code scanned while the app is open (only the fragment changes) goes to Charge.
  useEffect(() => {
    const onHash = () => {
      const card = takeFragmentCard();
      if (card) (setScanned(card), setTab("charge"));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Ask to open the current wallet once per session (after the tab's kept wallets are restored).
  const current = state.wallets.find((w) => w.id === state.currentWalletId && !w.archived);
  useEffect(() => {
    if (!restoring && current && !opened(current.id) && tab === "cards") setSheet((s) => s ?? { kind: "unlock", wallet: current });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, restoring]);

  /**
   * A card read by the scanner: one of the opened wallets' cards is shown
   * (verification); any other card is charged. In bulk mode the reader stays
   * open and shows each card as it is read.
   */
  const onScanned = (card: CardPayload) => {
    const netId = networkIdOf(config.network);
    for (const w of state.wallets) {
      const open = opened(w.id);
      const found = open && card.netId === netId ? cardOfLink(open.chain, scans[w.id]?.cards ?? [], card.link) : undefined;
      if (!found) continue;
      if (w.id !== state.currentWalletId) dispatch({ type: "wallet/select", id: w.id });
      setTab("cards");
      setFocus({ number: found.number, at: Date.now() });
      const cardState = found.card?.state ?? "not-written";
      const line = t("nfc.verified", { n: found.number, state: t(`cards.state.${cardState}`) });
      if (state.prefs.bulk) {
        setLastRead({ at: Date.now(), number: found.number, state: cardState, title: line, detail: w.name });
        return true;
      }
      showToast(`${w.name} · ${line}`);
      setSheet(undefined);
      return false;
    }
    if (state.prefs.bulk) {
      setLastRead({ at: Date.now(), title: t("reader.notYours"), foreign: card });
      return true;
    }
    setScanned(card);
    setTab("charge");
    setSheet(undefined);
    return false;
  };

  const close = () => setSheet(undefined);
  const connect = () => setSheet({ kind: "connect" });

  return (
    <div className="app-shell" data-tab={tab}>
      <a className="skip-link" href="#main">
        {t("common.skipToContent")}
      </a>
      <header className="app-header">
        <span className="brand">
          <img src="./assets/logo.webp" alt={t("app.title")} width={720} height={252} />
        </span>
        <span className="header-tools">
          <span className="network-pill" data-network={config.network} title={config.network}>
            <span /> {t(`header.network.${config.network}`)}
          </span>
          <NotificationBell onOpen={() => setSheet({ kind: "notifications" })} />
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

        {tab === "cards" ? (
          <CardsScreen
            autoFund={fundNew}
            onAutoFund={() => setFundNew(false)}
            onWallets={() => setSheet({ kind: state.wallets.some((w) => !w.archived) ? "wallets" : "new" })}
            onHistory={() => setSheet({ kind: "history" })}
            onUnlock={(wallet) => setSheet({ kind: "unlock", wallet })}
            onConnect={connect}
            {...(focus ? { focus } : {})}
            onFocused={() => setFocus(undefined)}
          />
        ) : (
          <ChargeScreen onConnect={connect} {...(scanned ? { card: scanned } : {})} onCardUsed={() => setScanned(undefined)} />
        )}
      </main>

      <nav className="main-nav" aria-label={t("app.title")}>
          <a href="./" {...(tab === "cards" ? { "aria-current": "page" as const } : {})} onClick={(e) => (e.preventDefault(), setTab("cards"))}>
            <span className="tab-icon">
              <Icon name="credit-card" />
            </span>
            {t("nav.cards")}
          </a>
          <button type="button" className="scan-tab" onClick={() => setSheet({ kind: "scan" })}>
            <span className="tab-icon">
              <Icon name="scan-line" />
            </span>
            {t("nav.scan")}
          </button>
          <a href="?mode=charge" {...(tab === "charge" ? { "aria-current": "page" as const } : {})} onClick={(e) => (e.preventDefault(), setTab("charge"))}>
            <span className="tab-icon">
              <Icon name="receipt-text" />
            </span>
            {t("nav.charge")}
          </a>
        </nav>

      {sheet?.kind === "settings" ? <SettingsSheet onClose={close} /> : null}
      {sheet?.kind === "wallets" ? <WalletsSheet onClose={close} onNew={() => setSheet({ kind: "new" })} onImport={() => setSheet({ kind: "import" })} /> : null}
      {sheet?.kind === "new" ? <NewWallet onClose={close} onCreated={() => (close(), setFundNew(true))} /> : null}
      {sheet?.kind === "import" ? <ImportWallet onClose={close} /> : null}
      {sheet?.kind === "history" ? <HistorySheet onClose={close} /> : null}
      {sheet?.kind === "notifications" ? (
        <NotificationsSheet
          onClose={close}
          onCard={(walletId, card) => {
            if (walletId !== state.currentWalletId) dispatch({ type: "wallet/select", id: walletId });
            setTab("cards");
            setFocus({ number: card, at: Date.now() });
            const wallet = state.wallets.find((w) => w.id === walletId);
            setSheet(wallet && !opened(walletId) ? { kind: "unlock", wallet } : undefined);
          }}
        />
      ) : null}
      {sheet?.kind === "connect" ? <ConnectSheet onClose={close} /> : null}
      {sheet?.kind === "unlock" ? <Unlock wallet={sheet.wallet} onClose={close} onWallets={() => setSheet({ kind: "wallets" })} /> : null}
      {sheet?.kind === "scan" ? (
        <CardReader
          title={t("nav.scan")}
          onClose={() => (close(), setLastRead(undefined))}
          onCard={onScanned}
          result={
            lastRead ? (
              <ReadResult
                key={lastRead.at}
                {...(lastRead.number !== undefined ? { number: lastRead.number } : {})}
                {...(lastRead.state ? { state: lastRead.state } : {})}
                title={lastRead.title}
                {...(lastRead.detail ? { detail: lastRead.detail } : {})}
                action={
                  lastRead.foreign ? (
                    <button type="button" className="text-button" onClick={() => (setScanned(lastRead.foreign), setTab("charge"), close(), setLastRead(undefined))}>
                      {t("reader.chargeIt")}
                    </button>
                  ) : undefined
                }
              />
            ) : undefined
          }
        />
      ) : null}
      <LaunchBar />

      {toast ? (
        <div className="toast" role="status" aria-live="polite">
          <div>{toast}</div>
        </div>
      ) : null}
    </div>
  );
}
