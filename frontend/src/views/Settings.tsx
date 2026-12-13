// Settings: language, theme, cards per wallet, wallets used for funding and
// payouts, service fee mode, confirmations, alerts, recovery words, log export.
import { useState } from "react";

import { CARDS_MAX, CARDS_MIN, CONFIRMATIONS_MAX, CONFIRMATIONS_MIN, isTestnet, PASSCODE_LENGTH } from "../config";
import { shortAddress } from "../domain/money";
import { wordsOf } from "../domain/secret";
import { toJson } from "../domain/storage";
import { LANGUAGE_NAMES, LANGUAGES } from "../i18n/strings";
import { type Role, useSession } from "../state/session";
import { useStore } from "../state/store";
import { Segmented, Sheet, Switch } from "../ui/widgets";

export function SettingsSheet({ onClose, onConnect }: { onClose: () => void; onConnect: (roles: Role[]) => void }) {
  const { t, state, dispatch, config } = useStore();
  const prefs = state.prefs;
  const set = (p: Partial<typeof prefs>) => dispatch({ type: "prefs", prefs: p });
  const [words, setWords] = useState<string[]>();

  const exportLog = () => {
    const blob = new Blob([toJson({ network: config.network, log: state.log, activity: state.activity })], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `gc-card-log-${config.network}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <Sheet title={t("settings.title")} onClose={onClose}>
      <div className="stack">
        <label className="setting-row">
          <span>{t("settings.language")}</span>
          <select className="field" style={{ maxWidth: 160 }} value={prefs.language} onChange={(e) => set({ language: e.target.value as typeof prefs.language })}>
            {LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {LANGUAGE_NAMES[l]}
              </option>
            ))}
          </select>
        </label>
        <div className="setting-row">
          <span>{t("settings.theme")}</span>
          <Segmented label={t("settings.theme")} value={prefs.theme} onChange={(theme) => set({ theme })} options={[{ value: "dark", label: t("settings.theme.dark") }, { value: "light", label: t("settings.theme.light") }]} />
        </div>
        <label className="setting-row">
          <span>{t("settings.cardsPerWallet")}</span>
          <input className="field" style={{ maxWidth: 100 }} type="number" min={CARDS_MIN} max={CARDS_MAX} value={prefs.cardsPerWallet} onChange={(e) => set({ cardsPerWallet: Math.min(CARDS_MAX, Math.max(CARDS_MIN, Number(e.target.value) || CARDS_MIN)) })} />
        </label>
        {(["funding", "payout"] as const).map((role) => (
          <div key={role} className="setting-row">
            <span>
              {t(role === "funding" ? "settings.funding" : "settings.payout")}
              <p className="muted mono">{state[role] ? `${state[role]!.name} · ${shortAddress(state[role]!.address)}` : "—"}</p>
            </span>
            <button type="button" className="text-button" onClick={() => onConnect([role])}>
              {t("settings.changeWallet")}
            </button>
          </div>
        ))}
        <div className="setting-row">
          <span>{t("settings.serviceFee")}</span>
          <Segmented label={t("settings.serviceFee")} value={prefs.serviceFee} onChange={(serviceFee) => set({ serviceFee })} options={[{ value: "add", label: t("settings.serviceFee.add") }, { value: "deduct", label: t("settings.serviceFee.deduct") }]} />
        </div>
        <label className="setting-row">
          <span>{t("settings.confirmations")}</span>
          <input className="field" style={{ maxWidth: 100 }} type="number" min={CONFIRMATIONS_MIN} max={CONFIRMATIONS_MAX} value={prefs.confirmations} onChange={(e) => set({ confirmations: Math.min(CONFIRMATIONS_MAX, Math.max(CONFIRMATIONS_MIN, Number(e.target.value) || CONFIRMATIONS_MIN)) })} />
        </label>
        <div className="setting-row">
          <span>{t("settings.notifications")}</span>
          <Switch
            label={t("settings.notifications")}
            checked={prefs.notifications}
            onChange={async (on) => {
              if (on && typeof Notification !== "undefined" && Notification.permission !== "granted") await Notification.requestPermission();
              set({ notifications: on && (typeof Notification === "undefined" || Notification.permission === "granted") });
            }}
          />
        </div>
        <div className="setting-row">
          <span>{t("settings.erase")}</span>
          <Switch label={t("settings.erase")} checked={prefs.showErase} onChange={(showErase) => set({ showErase })} />
        </div>
        <ShowWords onWords={setWords} />
        {words ? (
          <ol className="words-grid" aria-label={t("settings.showWords")}>
            {words.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ol>
        ) : null}
        <button type="button" className="secondary-button" onClick={exportLog}>
          {t("settings.exportLog")}
        </button>
        {isTestnet(config.network) ? <p className="muted mono">{config.network}</p> : null}
      </div>
    </Sheet>
  );
}

/** Show the current wallet's recovery words after opening its secret again (same lockout as unlocking). */
function ShowWords({ onWords }: { onWords: (w: string[]) => void }) {
  const { t, state } = useStore();
  const { vault, openSecret } = useSession();
  const [code, setCode] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState(false);
  const wallet = state.wallets.find((w) => w.id === state.currentWalletId);
  if (!wallet) return null;
  const reveal = async (passcode?: string) => {
    const result = await openSecret(wallet, passcode);
    setCode("");
    setError(!result.ok);
    if (result.ok) {
      onWords(wordsOf(result.secret));
      setAsking(false);
    }
  };
  const start = async () => {
    const sealed = await vault.get<{ kind: string }>(`secret.${wallet.id}`);
    if (sealed?.kind === "prf") await reveal();
    else setAsking(true);
  };
  return asking ? (
    <label className="stack">
      <span className="field-label">{t("lock.passcode")}</span>
      <input className="field" type="password" inputMode="numeric" maxLength={PASSCODE_LENGTH} value={code} onChange={(e) => (setCode(e.target.value), e.target.value.length === PASSCODE_LENGTH && void reveal(e.target.value))} />
      {error ? <span className="field-error">{t("lock.mismatch")}</span> : null}
    </label>
  ) : (
    <button type="button" className="secondary-button" onClick={() => void start()}>
      {t("settings.showWords")}
    </button>
  );
}
