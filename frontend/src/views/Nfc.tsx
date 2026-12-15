// Write cards (NFC tags or printable QR images) and erase tags. One card at
// a time by default; in bulk mode, card after card with no tap in between
// (NFC: each new tag is checked, then written) or one zip of images (QR).
import { useCallback, useEffect, useRef, useState } from "react";

import { networkIdOf } from "../config";
import { cardOfLink, type CardView, isCurrent, nextWriteBatch, type TagRefusal, tagRefusal } from "../domain/cards";
import { appUrl, cardPayload, qrText } from "../domain/payload";
import { track } from "../services/analytics";
import { eraseTag, readTag, writeCard } from "../services/nfc";
import { codesSvg, printPages, saveFile, sheetPages, svgToPng } from "../services/qrImage";
import { zipStore } from "../services/zip";
import { type CardWallet, mediumOf } from "../state/model";
import type { OpenWallet } from "../state/session";
import { useStore } from "../state/store";
import { Bolt, BOLT_MS, zap } from "../ui/effects";
import { Icon } from "../ui/Icon";
import { Sheet, SlideToConfirm } from "../ui/widgets";

/** The bolt and zap of a tag written; `strike` again for the next one. */
function useStrike(): { bolt: number; strike: () => void } {
  const { state } = useStore();
  const [bolt, setBolt] = useState(0);
  const sounds = state.prefs.sounds;
  const strike = useCallback(() => {
    if (sounds) zap();
    navigator.vibrate?.([20, 40, 30]);
    setBolt((b) => b + 1);
  }, [sounds]);
  useEffect(() => {
    if (!bolt) return;
    const id = window.setTimeout(() => setBolt(0), BOLT_MS);
    return () => window.clearTimeout(id);
  }, [bolt]);
  return { bolt, strike };
}

/** The card being written, with the bolt when it lands. */
function CardPreview({ number, bolt }: { number: number; bolt: number }) {
  return (
    <div className="writer-card">
      {bolt ? <Bolt key={bolt} /> : null}
      <img className="card-art" src="./assets/card.webp" alt="" width={1600} height={900} draggable={false} />
      <span className="card-number">{number}</span>
    </div>
  );
}

/**
 * Write or save cards. `single`: only card `from` (a card's own sheet), even
 * in bulk mode. Erasing asks for a slide first, then erases the tag held,
 * once it shows a card that may be erased.
 */
export function CardWriter({ wallet, open, cards, from, erase = false, single = false, onClose }: { wallet: CardWallet; open: OpenWallet; cards: readonly CardView[]; from?: number; erase?: boolean; single?: boolean; onClose: () => void }) {
  const { t, state, dispatch, config } = useStore();
  const medium = mediumOf(state.prefs);
  const bulk = state.prefs.bulk && !single;
  const batch = nextWriteBatch(cards, new Set(wallet.written), state.prefs.cardsPerWallet);
  const first = from ?? batch.first;
  const [next, setNext] = useState(first);
  const [status, setStatus] = useState<string>();
  /** Why the tag held now is not written (the run keeps waiting for the right one). */
  const [note, setNote] = useState<string>();
  const [running, setRunning] = useState(false);
  const { bolt, strike } = useStrike();
  const abort = useRef<AbortController>();
  const netId = networkIdOf(config.network);

  const stop = () => {
    abort.current?.abort();
    setRunning(false);
  };
  useEffect(() => () => abort.current?.abort(), []);

  const written = (n: number) => {
    dispatch({ type: "wallet/written", id: wallet.id, card: n, written: true });
    track("card_written");
    strike();
  };

  const refusalNote = (r: TagRefusal): string => (r.reason === "other-wallet" ? t("writer.tagOtherWallet") : t(r.reason === "in-use" ? "writer.tagInUse" : "writer.tagWritten", { n: r.number }));

  /**
   * NFC: card `n`, then (bulk) the next ones up to the batch end, with no tap
   * in between. Each tag is read first and written only if it may take the
   * card (`tagRefusal`); the tag just written, still near the phone, is
   * ignored until the next one shows up.
   */
  const writeTags = async (n: number) => {
    const run = new AbortController();
    abort.current = run;
    const writtenNow = new Map<string, number>();
    const last = bulk ? batch.last : n;
    setRunning(true);
    setNote(undefined);
    setStatus(t("nfc.hold", { n, total: last }));
    while (!run.signal.aborted && n <= last) {
      // One reader per step, so no earlier scan keeps listening.
      const step = new AbortController();
      const stop = () => step.abort();
      run.signal.addEventListener("abort", stop);
      setNext(n);
      try {
        const tag = await readTag(step.signal);
        const refusal = tagRefusal(tag, n, { netId, chain: open.chain, cards }, writtenNow);
        if (refusal) {
          // The tag just written is still there: wait quietly for the next one.
          if (!(refusal.reason === "written-now" && refusal.number === n - 1)) setNote(refusalNote(refusal));
          continue;
        }
        setNote(undefined);
        writtenNow.set(await writeCard(appUrl(), cardPayload(open.base, open.chain, n), step.signal), n);
        written(n);
        n++;
        setNext(Math.min(n, last));
        setStatus(n > last ? (bulk && last > first ? t("writer.allWritten", { from: first, to: last }) : t("writer.written", { n: n - 1 })) : t("writer.holdNext", { prev: n - 1, n }));
      } catch {
        if (run.signal.aborted) break;
        setNote(t("nfc.failed"));
        await new Promise((r) => setTimeout(r, 600));
      } finally {
        step.abort();
        run.signal.removeEventListener("abort", stop);
      }
    }
    setRunning(false);
  };

  const eraseLoop = async () => {
    abort.current = new AbortController();
    const signal = abort.current.signal;
    setRunning(true);
    setStatus(t("nfc.waiting"));
    try {
      const tag = await readTag(signal);
      const found = tag.card && tag.card.netId === netId ? cardOfLink(open.chain, cards, tag.card.link) : undefined;
      // Only this wallet's used, skipped or never-funded cards are erased; the active and upcoming ones are locked first.
      if (!tag.empty && !found) setStatus(t(tag.card ? "nfc.anotherWallet" : "nfc.notCard"));
      else if (found && (!found.card || isCurrent(found.card) || found.card.state === "upcoming")) setStatus(t("nfc.lockFirst"));
      else {
        await eraseTag(signal);
        if (found) dispatch({ type: "wallet/written", id: wallet.id, card: found.number, written: false });
        setStatus(t("nfc.erased"));
      }
    } catch {
      if (!signal.aborted) setStatus(t("nfc.failed"));
    }
    setRunning(false);
  };

  // NFC writing starts listening at once (the tap that opened this sheet allows it); erasing waits for the slide.
  useEffect(() => {
    if (medium !== "nfc" || erase) return;
    void writeTags(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** One card's printable image. */
  const cardPng = (n: number): Promise<Blob> => svgToPng(codesSvg([{ text: qrText(appUrl(), cardPayload(open.base, open.chain, n)), caption: `GC Card · ${n}` }], 1));

  /** The cards a QR save or print covers: this one, or (bulk) up to the batch end. */
  const numbers = bulk ? Array.from({ length: Math.max(1, batch.last - next + 1) }, (_, i) => next + i) : [next];
  const marked = (status: string) => {
    for (const n of numbers) dispatch({ type: "wallet/written", id: wallet.id, card: n, written: true });
    setStatus(status);
    setNext(numbers.at(-1)! + 1);
  };

  /** Print the codes, 12 per page. */
  const printCodes = async () => {
    setRunning(true);
    try {
      await printPages(sheetPages(numbers.map((n) => ({ text: qrText(appUrl(), cardPayload(open.base, open.chain, n)), caption: `GC Card · ${n}` }))), "GC Card");
      marked(numbers.length > 1 ? t("writer.printedMany", { from: numbers[0]!, to: numbers.at(-1)! }) : t("writer.printed", { n: next }));
    } catch {
      setStatus(undefined);
    }
    setRunning(false);
  };

  /** QR: one image, or (bulk) one zip with an image per card up to the batch end. */
  const saveCodes = async () => {
    setRunning(true);
    try {
      if (numbers.length === 1) await saveFile(await cardPng(next), `gc-card-${next}.png`);
      else {
        const files = await Promise.all(numbers.map(async (n) => ({ name: `gc-card-${n}.png`, data: new Uint8Array(await (await cardPng(n)).arrayBuffer()) })));
        await saveFile(zipStore(files), `gc-cards-${numbers[0]}-${numbers.at(-1)}.zip`);
      }
      marked(numbers.length > 1 ? t("writer.savedMany", { from: numbers[0]!, to: numbers.at(-1)! }) : t("writer.written", { n: next }));
    } catch {
      setStatus(undefined);
    }
    setRunning(false);
  };

  const title = erase ? t("writer.erase") : medium === "nfc" ? t("writer.titleNfc") : t("writer.titleQr");
  const upcoming = cards.find((c) => c.number === next)?.state !== "active";

  return (
    <Sheet title={title} onClose={() => (stop(), onClose())}>
      <div className="writer">
        {erase ? (
          <div className="nfc-pulse" aria-hidden="true">
            <Icon name="eraser" size={40} />
          </div>
        ) : (
          <CardPreview number={next} bolt={bolt} />
        )}
        <p className="reader-hint" aria-live="polite">
          {status ?? (medium === "nfc" ? t("nfc.hold", { n: next, total: bulk ? batch.last : next }) : bulk ? t("writer.saveZipHint") : t("writer.saveHint"))}
        </p>
        {note ? (
          <p className="reader-note" role="status">
            {note}
          </p>
        ) : null}
        {!erase && wallet.written.length === 0 && medium === "nfc" ? <p className="reader-note">{t("nfc.firstWrite")}</p> : null}
        {!erase && upcoming ? <p className="reader-note">{t("cards.keepStored")}</p> : null}
        {medium === "qr" && !erase ? (
          <>
            <button type="button" className="primary-button wide" disabled={running} onClick={() => void saveCodes()}>
              <Icon name="download" /> {numbers.length > 1 ? t("writer.saveSheet", { from: next, to: numbers.at(-1)! }) : t("writer.save", { n: next })}
            </button>
            <button type="button" className="secondary-button wide" disabled={running} onClick={() => void printCodes()}>
              <Icon name="printer" /> {numbers.length > 1 ? t("writer.printMany", { from: next, to: numbers.at(-1)! }) : t("writer.print", { n: next })}
            </button>
          </>
        ) : erase && !running && status === undefined ? (
          <SlideToConfirm label={t("writer.slideErase")} onConfirm={() => void eraseLoop()} />
        ) : running ? (
          <button type="button" className="secondary-button wide" onClick={stop}>
            {t("nfc.stop")}
          </button>
        ) : (
          <button type="button" className="primary-button wide" onClick={() => void (erase ? eraseLoop() : writeTags(next))}>
            <Icon name="nfc" /> {erase ? t("writer.eraseAnother") : t("writer.writeCard", { n: next })}
          </button>
        )}
      </div>
    </Sheet>
  );
}
