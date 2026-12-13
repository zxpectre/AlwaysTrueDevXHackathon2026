// Write, verify and erase card tags (Web NFC).
import { useEffect, useRef, useState } from "react";

import { networkIdOf } from "../config";
import { cardOfLink, type CardView, isCurrent, nextWriteBatch } from "../domain/cards";
import { appUrl, cardPayload } from "../domain/payload";
import { eraseTag, readTag, writeCard } from "../services/nfc";
import { track } from "../services/analytics";
import type { CardWallet } from "../state/model";
import type { OpenWallet } from "../state/session";
import { useStore } from "../state/store";
import { Icon } from "../ui/Icon";
import { Segmented, Sheet } from "../ui/widgets";

type Mode = "write" | "verify" | "erase";

export function NfcSheet({ mode: initial, wallet, open, cards, onClose }: { mode: Mode; wallet: CardWallet; open: OpenWallet; cards: readonly CardView[]; onClose: () => void }) {
  const { t, state, dispatch, config } = useStore();
  const [mode, setMode] = useState<Mode>(initial);
  const [auto, setAuto] = useState(true);
  const [status, setStatus] = useState<string>(t("nfc.waiting"));
  const [running, setRunning] = useState(false);
  const abort = useRef<AbortController>();
  const netId = networkIdOf(config.network);

  const { first: firstFree, last: batchEnd } = nextWriteBatch(cards, new Set(wallet.written), state.prefs.cardsPerWallet);
  const [next, setNext] = useState(firstFree);

  useEffect(() => () => abort.current?.abort(), []);

  const stop = () => {
    abort.current?.abort();
    setRunning(false);
  };

  const writeLoop = async (from: number) => {
    let n = from;
    setRunning(true);
    while (n <= batchEnd) {
      abort.current = new AbortController();
      setNext(n);
      setStatus(t("nfc.hold", { n, total: batchEnd }));
      try {
        await writeCard(appUrl(), cardPayload(open.base, open.chain, n), abort.current.signal);
        dispatch({ type: "wallet/written", id: wallet.id, card: n, written: true });
        track("card_written");
        setStatus(`${t("nfc.written")} · ${t("nfc.remove")}`);
        n++;
        if (!auto) break;
      } catch {
        if (abort.current.signal.aborted) break;
        setStatus(t("nfc.failed"));
        break;
      }
    }
    setNext(n);
    setRunning(false);
  };

  const verify = async () => {
    abort.current = new AbortController();
    setRunning(true);
    setStatus(t("nfc.waiting"));
    try {
      const tag = await readTag(abort.current.signal);
      if (tag.empty) setStatus(t("nfc.empty"));
      else if (!tag.card) setStatus(t("nfc.notCard"));
      else {
        const found = cardOfLink(open.chain, cards, tag.card.link);
        setStatus(!found || tag.card.netId !== netId ? t("nfc.anotherWallet") : t("nfc.verified", { n: found.number, state: t(`cards.state.${found.card?.state ?? "not-written"}`) }));
      }
    } catch {
      if (!abort.current.signal.aborted) setStatus(t("nfc.failed"));
    }
    setRunning(false);
  };

  const erase = async () => {
    abort.current = new AbortController();
    setRunning(true);
    setStatus(t("nfc.waiting"));
    try {
      const tag = await readTag(abort.current.signal);
      const found = tag.card ? cardOfLink(open.chain, cards, tag.card.link) : undefined;
      if (found?.card && isCurrent(found.card)) setStatus(t("nfc.lockFirst"));
      else if (window.confirm(t("nfc.eraseConfirm"))) {
        await eraseTag(abort.current.signal);
        if (found) dispatch({ type: "wallet/written", id: wallet.id, card: found.number, written: false });
        setStatus(t("nfc.erased"));
      }
    } catch {
      if (!abort.current.signal.aborted) setStatus(t("nfc.failed"));
    }
    setRunning(false);
  };

  const modes: { value: Mode; label: string }[] = [
    { value: "write", label: t("nfc.write") },
    { value: "verify", label: t("nfc.verify") },
    ...(state.prefs.showErase ? [{ value: "erase" as const, label: t("cards.mode.erase") }] : []),
  ];

  return (
    <Sheet
      title={t("cards.mode.write")}
      onClose={() => {
        stop();
        onClose();
      }}
    >
      <Segmented label={t("cards.mode.write")} value={mode} options={modes} onChange={(m) => (stop(), setMode(m), setStatus(t("nfc.waiting")))} />
      {mode === "write" && wallet.written.length === 0 ? <p className="inline-message warn" style={{ marginTop: 12 }}>{t("nfc.firstWrite")}</p> : null}
      <div className="prepare-feedback">
        <Icon name={running ? "loader-circle" : "nfc"} size={28} className={running ? "spinner" : undefined} />
        <div>
          <strong aria-live="polite">{status}</strong>
          {mode === "write" ? <p>{t("nfc.hold", { n: next, total: batchEnd })}</p> : null}
        </div>
        {mode === "write" ? (
          <button type="button" className="auto-toggle" aria-pressed={auto} onClick={() => setAuto(!auto)}>
            <span /> {t("nfc.auto")}
          </button>
        ) : null}
      </div>
      {mode === "write" ? <div className="progress-track"><span style={{ width: `${Math.min(100, ((next - firstFree) / Math.max(1, batchEnd - firstFree + 1)) * 100)}%` }} /></div> : null}
      {running ? (
        <button type="button" className="secondary-button" style={{ width: "100%" }} onClick={stop}>
          {t("nfc.stop")}
        </button>
      ) : (
        <button type="button" className="primary-button" style={{ width: "100%" }} disabled={mode === "write" && next > batchEnd} onClick={() => void (mode === "write" ? writeLoop(next) : mode === "verify" ? verify() : erase())}>
          {mode === "write" ? t("nfc.write") : mode === "verify" ? t("nfc.verify") : t("cards.mode.erase")}
        </button>
      )}
    </Sheet>
  );
}
