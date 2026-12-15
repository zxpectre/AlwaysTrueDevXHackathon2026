// GC Card wallets: list, create (24 words, confirmation, protection), import,
// rename, archive, delete, and the unlock prompt.
import { checkOwnerWindows, type Hex, instrumentAddress, toBech32 } from "gcql";
import { useEffect, useMemo, useRef, useState } from "react";

import { LOCKOUT_ATTEMPTS, NAME_MAX, networkIdOf, PASSCODE_LENGTH, WINDOW_PRESETS, type WindowPreset } from "../config";
import { formatTime } from "../domain/money";
import { generateSecret, secretOf, walletChainAsync, wordsOf } from "../domain/secret";
import { createPrfCredential, hasWebAuthn, sealWithPasscode, sealWithPrf } from "../domain/vault";
import type { CardWallet } from "../state/model";
import { useSession } from "../state/session";
import { useStore } from "../state/store";
import { baseParams } from "../services/ops";
import { Icon } from "../ui/Icon";
import { Segmented, Sheet, useEscape } from "../ui/widgets";

type Windows = { preset: WindowPreset; cancelWindow: bigint; creditWindow: bigint };
const MINUTE = 60_000n;

/** Valid wallet names: 1–32 characters, unique among the wallets. */
export const validName = (name: string, others: readonly CardWallet[]): boolean => {
  const n = name.trim();
  return n.length >= 1 && n.length <= NAME_MAX && !others.some((w) => w.name.toLowerCase() === n.toLowerCase());
};

/** Refund windows: a preset or custom minutes, checked against R-OFF-11 unless the quick test preset is used (Preprod only). */
function WindowPicker({ value, onChange }: { value: Windows; onChange: (w: Windows) => void }) {
  const { t } = useStore();
  const [free, setFree] = useState(String(value.cancelWindow / MINUTE));
  const [available, setAvailable] = useState(String(value.creditWindow / MINUTE));
  const presets: { value: WindowPreset; label: string }[] = [
    { value: "standard", label: t("wallets.window.standard") },
    { value: "quick", label: t("wallets.window.quick") },
    { value: "custom", label: t("wallets.window.custom") },
  ];
  const custom = (f: string, a: string) => {
    setFree(f);
    setAvailable(a);
    if (/^\d+$/.test(f) && /^\d+$/.test(a)) onChange({ preset: "custom", cancelWindow: BigInt(f) * MINUTE, creditWindow: BigInt(a) * MINUTE });
  };
  return (
    <div className="stack">
      <span className="field-label">{t("wallets.window")}</span>
      <Segmented label={t("wallets.window")} value={value.preset} options={presets} onChange={(p) => (p === "custom" ? custom(free, available) : onChange({ preset: p, ...WINDOW_PRESETS[p] }))} />
      {value.preset === "custom" ? (
        <div className="row">
          <label className="grow">
            <span className="field-label">{t("wallets.window.freeMinutes")}</span>
            <input className="field" inputMode="numeric" value={free} onChange={(e) => custom(e.target.value, available)} />
          </label>
          <label className="grow">
            <span className="field-label">{t("wallets.window.availableMinutes")}</span>
            <input className="field" inputMode="numeric" value={available} onChange={(e) => custom(free, e.target.value)} />
          </label>
        </div>
      ) : (
        <p className="muted">{value.preset === "quick" ? t("wallets.window.quickHint") : t("wallets.window.standardHint")}</p>
      )}
    </div>
  );
}

const windowsValid = (w: Windows): boolean => checkOwnerWindows(w, { devWindows: w.preset === "quick" }).length === 0;

/** A 6-digit passcode typed twice. */
function PasscodeSetup({ onDone }: { onDone: (passcode: string) => void }) {
  const { t } = useStore();
  const [first, setFirst] = useState<string>();
  const [code, setCode] = useState("");
  const [error, setError] = useState(false);
  const submit = (value: string) => {
    if (first === undefined) {
      setFirst(value);
      setCode("");
    } else if (first === value) onDone(value);
    else {
      setError(true);
      setFirst(undefined);
      setCode("");
    }
  };
  return (
    <PasscodeInput
      label={first === undefined ? t("lock.newPasscode") : t("lock.repeatPasscode")}
      value={code}
      onChange={(v) => {
        setError(false);
        setCode(v);
        if (v.length === PASSCODE_LENGTH) submit(v);
      }}
      error={error ? t("lock.mismatch") : undefined}
    />
  );
}

function PasscodeInput({ label, value, onChange, error }: { label: string; value: string; onChange: (v: string) => void; error?: string | undefined }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  return (
    <label className="stack">
      <span className="field-label">{label}</span>
      <input
        className="field"
        type="password"
        inputMode="numeric"
        autoComplete="off"
        maxLength={PASSCODE_LENGTH}
        value={value}
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, PASSCODE_LENGTH))}
        ref={input}
      />
      <span className="passcode-dots" aria-hidden="true">
        {Array.from({ length: PASSCODE_LENGTH }, (_, i) => (
          <span key={i} {...(i < value.length ? { "data-on": "" } : {})} />
        ))}
      </span>
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : null}
    </label>
  );
}

/** Seal `secret`, add the wallet and keep it open for this session. */
function useSaveWallet() {
  const { dispatch } = useStore();
  const { vault, adopt } = useSession();
  return async (wallet: CardWallet, secret: Hex, protection: { passcode: string } | { prf: true }) => {
    let sealed;
    if ("prf" in protection) {
      const credential = await createPrfCredential(`GC Card · ${wallet.name}`);
      if (!credential) return false;
      sealed = await sealWithPrf(secret, credential.credentialId, credential.prfSalt, credential.output);
    } else sealed = await sealWithPasscode(secret, protection.passcode);
    await vault.set(`secret.${wallet.id}`, sealed);
    dispatch({ type: "wallet/add", wallet });
    await adopt(wallet, secret);
    return true;
  };
}

/** Choose how the secret is protected: biometrics (PRF) when available, else a passcode. */
function Protect({ onPasscode, onBiometric }: { onPasscode: (p: string) => void; onBiometric: () => Promise<boolean> }) {
  const { t } = useStore();
  const [failed, setFailed] = useState(!hasWebAuthn());
  return (
    <div className="stack">
      {!failed ? (
        <button type="button" className="primary-button" onClick={async () => setFailed(!(await onBiometric()))}>
          <Icon name="shield-check" /> {t("lock.biometric")}
        </button>
      ) : null}
      <PasscodeSetup onDone={onPasscode} />
    </div>
  );
}

const newId = () => crypto.randomUUID();

export function NewWallet({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { t, state } = useStore();
  const save = useSaveWallet();
  const [step, setStep] = useState<"form" | "words" | "confirm" | "protect">("form");
  const [name, setName] = useState("");
  const [windows, setWindows] = useState<Windows>({ preset: "standard", ...WINDOW_PRESETS.standard });
  const secret = useMemo(() => generateSecret(), []);
  const words = useMemo(() => wordsOf(secret), [secret]);
  const asked = useMemo(() => {
    const picks = new Set<number>();
    while (picks.size < 3) picks.add(crypto.getRandomValues(new Uint32Array(1))[0]! % words.length);
    return [...picks].sort((a, b) => a - b);
  }, [words]);
  const [answers, setAnswers] = useState<string[]>(["", "", ""]);
  const [wrong, setWrong] = useState(false);
  const nameOk = validName(name, state.wallets);
  const wallet: CardWallet = { id: useMemo(newId, []), name: name.trim(), index: 0, ...windows, written: [], approvals: [], archived: false, createdAt: Date.now() };

  return (
    <Sheet title={t("wallets.new")} onClose={onClose}>
      {step === "form" ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (nameOk && windowsValid(windows)) setStep("words");
          }}
        >
          <label>
            <span className="field-label">{t("wallets.name")}</span>
            <input className="field" value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} aria-invalid={name !== "" && !nameOk} />
            {name !== "" && !nameOk ? <span className="field-error">{t("wallets.nameInvalid")}</span> : null}
          </label>
          <WindowPicker value={windows} onChange={setWindows} />
          {!windowsValid(windows) ? <p className="field-error">{t("wallets.window.invalid")}</p> : null}
          <button type="submit" className="primary-button" disabled={!nameOk || !windowsValid(windows)}>
            {t("common.continue")}
          </button>
        </form>
      ) : step === "words" ? (
        <div>
          <p className="empty-title">{t("backup.title")}</p>
          <p className="muted">{t("backup.body")}</p>
          <ol className="words-grid">
            {words.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ol>
          <button type="button" className="primary-button" style={{ width: "100%" }} onClick={() => setStep("confirm")}>
            {t("common.continue")}
          </button>
        </div>
      ) : step === "confirm" ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (asked.every((i, k) => answers[k]!.trim().toLowerCase() === words[i])) setStep("protect");
            else setWrong(true);
          }}
        >
          {asked.map((i, k) => (
            <label key={i}>
              <span className="field-label">{t("backup.confirm", { n: i + 1 })}</span>
              <input className="field" autoCapitalize="none" autoComplete="off" value={answers[k]} onChange={(e) => setAnswers(answers.map((a, j) => (j === k ? e.target.value : a)))} />
            </label>
          ))}
          {wrong ? <p className="field-error">{t("backup.wrong")}</p> : null}
          <div className="wallet-actions">
            <button type="button" className="secondary-button" onClick={() => setStep("words")}>
              {t("common.back")}
            </button>
            <button type="submit" className="primary-button">
              {t("common.continue")}
            </button>
          </div>
        </form>
      ) : (
        <Protect onPasscode={async (passcode) => (await save(wallet, secret, { passcode })) && onCreated()} onBiometric={async () => (await save(wallet, secret, { prf: true })) && (onCreated(), true)} />
      )}
    </Sheet>
  );
}

export function ImportWallet({ onClose }: { onClose: () => void }) {
  const { t, state, config } = useStore();
  const { net } = useSession();
  const save = useSaveWallet();
  const [step, setStep] = useState<"form" | "windows" | "protect">("form");
  const [text, setText] = useState("");
  const [index, setIndex] = useState("0");
  const [name, setName] = useState("");
  const [windows, setWindows] = useState<Windows>({ preset: "standard", ...WINDOW_PRESETS.standard });
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState<string>();
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const secret = words.length === 24 ? secretOf(words) : undefined;
  const nameOk = validName(name, state.wallets);
  const idx = /^\d{1,6}$/.test(index) ? Number(index) : undefined;
  const [id] = useState(newId);
  const wallet: CardWallet = { id, name: name.trim(), index: idx ?? 0, ...windows, written: [], approvals: [], archived: false, createdAt: Date.now() };

  /**
   * The windows are part of the address, so they cannot be read from the chain:
   * try the chosen windows and the presets against card 1's address. When none
   * has activity, ask the user to confirm the windows instead of guessing.
   */
  const detect = async () => {
    if (!secret || idx === undefined || net.kind !== "ready") return;
    setBusy(true);
    const netId = networkIdOf(config.network);
    const chain = await walletChainAsync(secret, idx, netId);
    // The same words and number already in the app: a second copy would share its locks.
    const twin = state.wallets.find((w) => w.lock0 === chain.lock0);
    setDuplicate(twin?.name);
    if (twin) return setBusy(false);
    const candidates: Windows[] = [windows, ...(["standard", "quick"] as const).map((preset) => ({ preset, ...WINDOW_PRESETS[preset] }))];
    let found: Windows | undefined;
    for (const w of candidates) {
      const used = await net.session.index.addressTxs(toBech32(instrumentAddress(net.session.reader.scriptHash, baseParams(w, netId, chain)), netId)).catch(() => []);
      if (used.length > 0) {
        found = w;
        break;
      }
    }
    setBusy(false);
    if (found) {
      setWindows(found);
      setStep("protect");
    } else setStep("windows");
  };

  return (
    <Sheet title={t("wallets.import")} onClose={onClose}>
      {step === "form" ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void detect();
          }}
        >
          <label>
            <span className="field-label">{t("backup.import")}</span>
            <textarea className="field" rows={4} autoCapitalize="none" autoComplete="off" spellCheck={false} value={text} onChange={(e) => (setText(e.target.value), setDuplicate(undefined))} />
            {words.length === 24 && !secret ? <span className="field-error">{t("backup.invalid")}</span> : null}
          </label>
          <label>
            <span className="field-label">{t("wallets.index")}</span>
            <input className="field" inputMode="numeric" value={index} onChange={(e) => (setIndex(e.target.value), setDuplicate(undefined))} />
          </label>
          <label>
            <span className="field-label">{t("wallets.name")}</span>
            <input className="field" value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} />
            {name !== "" && !nameOk ? <span className="field-error">{t("wallets.nameInvalid")}</span> : null}
          </label>
          <WindowPicker value={windows} onChange={setWindows} />
          {duplicate !== undefined ? (
            <p className="inline-message danger" role="alert">
              {t("wallets.alreadyImported", { name: duplicate })}
            </p>
          ) : null}
          <button type="submit" className="primary-button" disabled={!secret || !nameOk || idx === undefined || !windowsValid(windows) || busy}>
            {busy ? <Icon name="loader-circle" className="spinner" /> : null} {t("common.continue")}
          </button>
        </form>
      ) : step === "windows" ? (
        <div className="stack">
          <p className="inline-message warn">{t("wallets.windowsUnknown")}</p>
          <WindowPicker value={windows} onChange={setWindows} />
          <button type="button" className="secondary-button" disabled={!windowsValid(windows) || busy} onClick={() => void detect()}>
            {busy ? <Icon name="loader-circle" className="spinner" /> : null} {t("wallets.searchAgain")}
          </button>
          <button type="button" className="primary-button" disabled={!windowsValid(windows)} onClick={() => setStep("protect")}>
            {t("wallets.useWindows")}
          </button>
        </div>
      ) : (
        <Protect onPasscode={async (passcode) => (await save(wallet, secret!, { passcode })) && onClose()} onBiometric={async () => (await save(wallet, secret!, { prf: true })) && (onClose(), true)} />
      )}
    </Sheet>
  );
}

/**
 * The lock: a splash with the app's logo over everything. It never traps
 * the user: another wallet (or a new one) and "Not now" are always there.
 */
export function Unlock({ wallet, onClose, onWallets }: { wallet: CardWallet; onClose: () => void; onWallets: () => void }) {
  const { t, lang } = useStore();
  const { unlock, vault } = useSession();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [kind, setKind] = useState<"prf" | "passcode" | undefined>();
  useEffect(() => {
    void vault.get<{ kind: "prf" | "passcode" }>(`secret.${wallet.id}`).then((s) => setKind(s?.kind));
  }, [vault, wallet.id]);
  useEscape(onClose);

  const attempt = async (passcode?: string) => {
    const result = await unlock(wallet, passcode);
    if (result.ok) return onClose();
    setCode("");
    if (result.lockout.lockedUntil > Date.now()) setError(t("lock.locked", { time: formatTime(result.lockout.lockedUntil, lang) }));
    else setError(t("lock.wrong", { n: LOCKOUT_ATTEMPTS - (result.lockout.failures % LOCKOUT_ATTEMPTS) }));
  };
  return (
    <div className="lock-splash" role="dialog" aria-modal="true" aria-labelledby="lock-title">
      <img className="lock-logo" src="./assets/logo.webp" alt={t("app.title")} width={720} height={252} />
      <h1 id="lock-title" className="lock-wallet">{wallet.name}</h1>
      <div className="lock-body">
        {kind === "prf" ? (
          <>
            {error ? <p className="inline-message danger">{error}</p> : null}
            <button type="button" className="primary-button wide" onClick={() => void attempt()}>
              <Icon name="shield-check" /> {t("lock.biometric")}
            </button>
          </>
        ) : (
          <PasscodeInput
            label={t("lock.passcode")}
            value={code}
            error={error}
            onChange={(v) => {
              setCode(v);
              setError(undefined);
              if (v.length === PASSCODE_LENGTH) void attempt(v);
            }}
          />
        )}
      </div>
      <div className="lock-escapes">
        <button type="button" className="text-button" onClick={onWallets}>
          {t("lock.otherWallet")}
        </button>
        <button type="button" className="text-button" onClick={onClose}>
          {t("lock.notNow")}
        </button>
      </div>
    </div>
  );
}

/** The wallet list: select, create, import, rename, archive, delete. */
export function WalletsSheet({ onClose, onNew, onImport }: { onClose: () => void; onNew: () => void; onImport: () => void }) {
  const { t, state, dispatch } = useStore();
  const { scans } = useSession();
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState("");
  const [deleting, setDeleting] = useState<string>();
  const [confirmName, setConfirmName] = useState("");
  // A wallet is deleted only when a fresh read of the network shows it empty:
  // an unread wallet (locked or archived) may still hold funds.
  const deletable = (id: string) => {
    const scan = scans[id];
    return scan !== undefined && !scan.snapshot.positions.some((p) => p.utxos.length > 0) && !scan.cards.some((c) => c.pending || c.alert);
  };

  return (
    <Sheet title={t("wallets.title")} onClose={onClose}>
      <ul className="wallet-list">
        {state.wallets.map((w) => (
          <li key={w.id}>
            {editing === w.id ? (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (validName(draft, state.wallets.filter((o) => o.id !== w.id))) {
                    dispatch({ type: "wallet/update", id: w.id, patch: { name: draft.trim() } });
                    setEditing(undefined);
                  }
                }}
              >
                <input className="field grow" value={draft} maxLength={NAME_MAX} onChange={(e) => setDraft(e.target.value)} aria-label={t("wallets.name")} autoFocus />
                <button type="submit" className="icon-button" aria-label={t("common.save")}>
                  <Icon name="check" />
                </button>
              </form>
            ) : deleting === w.id ? (
              <div className="stack">
                {!deletable(w.id) ? <p className="inline-message warn">{t(scans[w.id] ? "wallets.deleteBlocked" : "wallets.deleteUnlock")}</p> : null}
                <label>
                  <span className="field-label">{t("wallets.deleteConfirm", { name: w.name })}</span>
                  <input className="field" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} />
                </label>
                <div className="wallet-actions">
                  <button type="button" className="secondary-button" onClick={() => setDeleting(undefined)}>
                    {t("common.cancel")}
                  </button>
                  <button type="button" className="primary-button" disabled={confirmName !== w.name || !deletable(w.id)} onClick={() => dispatch({ type: "wallet/remove", id: w.id })}>
                    {t("wallets.delete")}
                  </button>
                </div>
              </div>
            ) : (
              <div className="stack">
                <button type="button" className="wallet-option" aria-pressed={state.currentWalletId === w.id} onClick={() => (dispatch({ type: "wallet/select", id: w.id }), onClose())}>
                  <span className="wallet-button-icon">
                    <Icon name="credit-card" size={16} />
                  </span>
                  <span>
                    <strong>{w.name}</strong>
                    <small>{w.archived ? t("wallets.archive") : w.preset === "quick" ? t("wallets.window.quick") : t("wallets.window.standard")}</small>
                  </span>
                  {state.currentWalletId === w.id ? <Icon name="check" className="selected-check" /> : <span />}
                </button>
                <div className="row">
                  <button type="button" className="text-button" onClick={() => (setEditing(w.id), setDraft(w.name))}>
                    {t("wallets.rename")}
                  </button>
                  <button type="button" className="text-button" onClick={() => dispatch({ type: "wallet/update", id: w.id, patch: { archived: !w.archived } })}>
                    {t("wallets.archive")}
                  </button>
                  <button type="button" className="text-button" onClick={() => (setDeleting(w.id), setConfirmName(""))}>
                    {t("wallets.delete")}
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      <div className="wallet-actions">
        <button type="button" className="primary-button" onClick={onNew}>
          <Icon name="plus" /> {t("wallets.new")}
        </button>
        <button type="button" className="secondary-button" onClick={onImport}>
          <Icon name="download" /> {t("wallets.import")}
        </button>
      </div>
    </Sheet>
  );
}
