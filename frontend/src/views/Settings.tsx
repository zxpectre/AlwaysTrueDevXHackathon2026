// Settings, only what changes how the app behaves: language and theme; how
// cards are carried and written; GameChanger Wallet; privacy (auto-lock,
// hidden balances, alerts); the merchant's service fee; recovery words and
// the activity log.
import { type ReactNode, useState } from "react";

import { PASSCODE_LENGTH } from "../config";
import { wordsOf } from "../domain/secret";
import { toJson } from "../domain/storage";
import { defaultLaunchMode } from "../gc/transport";
import { LANGUAGE_NAMES, LANGUAGES } from "../i18n/strings";
import { hasNfc } from "../services/nfc";
import { mediumOf } from "../state/model";
import { useSession } from "../state/session";
import { useStore } from "../state/store";
import { Segmented, Sheet, Switch } from "../ui/widgets";
import { ExternalWallet } from "./Connect";

const AUTO_LOCK = [5, 15, 60, 0] as const;

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-group" aria-label={title}>
      <h3>{title}</h3>
      <div>{children}</div>
    </section>
  );
}

export function SettingsSheet({ onClose }: { onClose: () => void }) {
  const { t, state, dispatch, config } = useStore();
  const { lockAll } = useSession();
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
      <div className="settings">
        <Group title={t("settings.group.app")}>
          <label className="setting-row">
            <span>{t("settings.language")}</span>
            <select className="field compact" value={prefs.language} onChange={(e) => set({ language: e.target.value as typeof prefs.language })}>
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
          <div className="setting-row">
            <span>{t("settings.sounds")}</span>
            <Switch label={t("settings.sounds")} checked={prefs.sounds} onChange={(sounds) => set({ sounds })} />
          </div>
        </Group>

        <Group title={t("settings.group.cards")}>
          {hasNfc() ? (
            <div className="setting-row">
              <span>{t("settings.medium")}</span>
              <Segmented label={t("settings.medium")} value={mediumOf(prefs)} onChange={(medium) => set({ medium })} options={[{ value: "nfc", label: "NFC" }, { value: "qr", label: "QR" }]} />
            </div>
          ) : null}
          <div className="setting-row">
            <span>
              {t("settings.bulk")}
              <p className="muted">{t("settings.bulkHint")}</p>
            </span>
            <Switch label={t("settings.bulk")} checked={prefs.bulk} onChange={(bulk) => set({ bulk })} />
          </div>
        </Group>

        <Group title="GameChanger Wallet">
          <div className="setting-row">
            <span>{t("settings.launch")}</span>
            <Segmented label={t("settings.launch")} value={prefs.launchMode ?? defaultLaunchMode()} onChange={(launchMode) => set({ launchMode })} options={[{ value: "popup", label: t("settings.launch.popup") }, { value: "redirect", label: t("settings.launch.redirect") }]} />
          </div>
          <div className="setting-block">
            <ExternalWallet />
          </div>
        </Group>

        <Group title={t("settings.group.privacy")}>
          <label className="setting-row">
            <span>{t("settings.autoLock")}</span>
            <select className="field compact" value={prefs.autoLockMinutes} onChange={(e) => set({ autoLockMinutes: Number(e.target.value) })}>
              {AUTO_LOCK.map((m) => (
                <option key={m} value={m}>
                  {m === 0 ? t("settings.autoLock.tab") : t("settings.autoLock.minutes", { n: m })}
                </option>
              ))}
            </select>
          </label>
          <div className="setting-row">
            <span>{t("settings.hideBalances")}</span>
            <Switch label={t("settings.hideBalances")} checked={prefs.hideBalances} onChange={(hideBalances) => set({ hideBalances })} />
          </div>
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
          <button type="button" className="setting-row setting-action" onClick={() => (lockAll(), onClose())}>
            {t("settings.lockNow")}
          </button>
        </Group>

        <Group title={t("settings.group.backup")}>
          <ShowWords onWords={setWords} />
          {words ? (
            <ol className="words-grid" aria-label={t("settings.showWords")}>
              {words.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ol>
          ) : null}
          <button type="button" className="setting-row setting-action" onClick={exportLog}>
            {t("settings.exportLog")}
          </button>
        </Group>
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
    <label className="setting-block stack">
      <span className="field-label">{t("lock.passcode")}</span>
      <input className="field" type="password" inputMode="numeric" maxLength={PASSCODE_LENGTH} value={code} onChange={(e) => (setCode(e.target.value), e.target.value.length === PASSCODE_LENGTH && void reveal(e.target.value))} />
      {error ? <span className="field-error">{t("lock.mismatch")}</span> : null}
    </label>
  ) : (
    <button type="button" className="setting-row setting-action" onClick={() => void start()}>
      {t("settings.showWords")}
    </button>
  );
}
