// One card reader for the whole app: NFC where this browser reads tags (and
// the user allowed it), the camera or a photo otherwise. It reads until a GC
// Card shows up, then hands it over; anything else is reported and reading
// goes on. In bulk mode the last card read shows right in the reader, so
// checking card after card needs no tap.
import { type ReactNode, useEffect, useRef, useState } from "react";

import { type CardPayload, payloadFromQr } from "../domain/payload";
import { hasNfc, readTag } from "../services/nfc";
import { decodeFrame, decodePicture } from "../services/qr";
import { mediumOf } from "../state/model";
import { useStore } from "../state/store";
import { readFeedback } from "../ui/effects";
import { Icon } from "../ui/Icon";
import { Segmented, Sheet } from "../ui/widgets";

type Via = "nfc" | "camera";

/**
 * Read cards. `onCard` returns true to keep reading (bulk verification);
 * `result` is the last card read, shown under the viewfinder.
 */
export function CardReader({ title, result, onCard, onClose }: { title: string; result?: ReactNode; onCard: (card: CardPayload) => boolean | void; onClose: () => void }) {
  const { t, state } = useStore();
  const nfc = hasNfc();
  const [via, setVia] = useState<Via>(nfc && mediumOf(state.prefs) === "nfc" ? "nfc" : "camera");
  const [note, setNote] = useState<string>();
  const sounds = state.prefs.sounds;
  /** Every card read beeps (and anything that is not a card buzzes low) here, wherever the reader is used. */
  const handler = useRef((card: CardPayload) => (readFeedback("ok", sounds), onCard(card)));
  handler.current = (card: CardPayload) => (readFeedback("ok", sounds), onCard(card));
  const refuse = (message: string) => (readFeedback("no", sounds), setNote(message));

  // NFC: one tag at a time; a refused permission falls back to the camera.
  useEffect(() => {
    if (via !== "nfc") return;
    const abort = new AbortController();
    // The same tag left near the phone is read once.
    let last = "";
    void (async () => {
      while (!abort.signal.aborted) {
        try {
          const tag = await readTag(abort.signal);
          if (tag.serial === last) continue;
          last = tag.serial;
          if (tag.card) {
            setNote(undefined);
            if (!handler.current(tag.card)) return;
          } else refuse(t(tag.empty ? "nfc.empty" : "nfc.notCard"));
        } catch (error) {
          if (abort.signal.aborted) return;
          if (error instanceof DOMException && error.name === "NotAllowedError") {
            setNote(t("reader.nfcDenied"));
            setVia("camera");
            return;
          }
          setNote(t("charge.reason.unread"));
          await new Promise((r) => setTimeout(r, 600));
        }
      }
    })();
    return () => abort.abort();
  }, [via, t]);

  /** A code read by the camera or from a picture; true to keep reading. */
  const onText = (text: string): boolean => {
    const card = payloadFromQr(text);
    if (!card) {
      refuse(t("nfc.notCard"));
      return true;
    }
    setNote(undefined);
    return handler.current(card) === true;
  };

  return (
    <Sheet title={title} onClose={onClose}>
      <div className="reader">
        {via === "nfc" ? (
          <div className="nfc-pulse" aria-hidden="true">
            <Icon name="nfc" size={44} />
          </div>
        ) : (
          <Camera onText={onText} />
        )}
        {result}
        <p className="reader-hint">{t(via === "nfc" ? "charge.hold" : "charge.scan")}</p>
        {note ? <p className="reader-note" role="status">{note}</p> : null}
        {via === "camera" ? (
          <label className="text-button picture-button">
            <Icon name="image-up" size={18} /> {t("reader.picture")}
            <input
              type="file"
              accept="image/*"
              className="sr-only"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (!file) return;
                void decodePicture(file).then((text) => (text === undefined ? refuse(t("reader.noCode")) : onText(text)));
              }}
            />
          </label>
        ) : null}
        {nfc ? <Segmented label={t("reader.via")} value={via} onChange={(v) => (setNote(undefined), setVia(v))} options={[{ value: "nfc", label: "NFC" }, { value: "camera", label: t("reader.camera") }]} /> : null}
      </div>
    </Sheet>
  );
}

/** The camera viewfinder: decodes QR codes until `onText` returns false. */
function Camera({ onText }: { onText: (text: string) => boolean }) {
  const { t } = useStore();
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState(false);
  const handler = useRef(onText);
  handler.current = onText;
  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer = 0;
    let done = false;
    let last = "";
    if (!navigator.mediaDevices) {
      setError(true);
      return;
    }
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then(async (s) => {
        stream = s;
        if (done || !video.current) return;
        video.current.srcObject = s;
        await video.current.play();
        const scan = async () => {
          if (done || !video.current || !canvas.current) return;
          const text = await decodeFrame(video.current, canvas.current);
          // The same code held in front of the camera is read once.
          if (text && text !== last) {
            last = text;
            if (!handler.current(text)) return;
          }
          timer = window.setTimeout(() => void scan(), 200);
        };
        void scan();
      })
      .catch(() => setError(true));
    return () => {
      done = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, []);
  return (
    <>
      <div className="scanner-frame" data-status={error ? "error" : "scanning"}>
        <video ref={video} muted playsInline />
        {error ? (
          <span className="scanner-note">
            <Icon name="camera" size={28} />
            {t("reader.noCamera")}
          </span>
        ) : (
          <span className="scanner-target" />
        )}
      </div>
      <canvas ref={canvas} hidden />
    </>
  );
}

/**
 * The card just read, under the viewfinder: the card itself (its art, number
 * and state, as in the carousel) and one line saying whose it is. `action` is
 * the one thing to do with it, if any.
 */
export function ReadResult({ number, state, title, detail, action }: { number?: number; state?: string; title: string; detail?: string; action?: ReactNode }) {
  return (
    <div className="read-result" role="status" aria-live="polite">
      <span className="read-result-card" data-state={state}>
        <img className="card-art" src="./assets/card.webp" alt="" width={1600} height={900} draggable={false} />
        {number !== undefined ? <span className="card-number">{number}</span> : null}
      </span>
      <span className="read-result-text">
        <strong>{title}</strong>
        {detail ? <span>{detail}</span> : null}
      </span>
      {action}
    </div>
  );
}
