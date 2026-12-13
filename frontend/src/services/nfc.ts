// Web NFC (Chrome on Android): write, read and erase card tags. The controls
// that use it appear only when the browser exposes `NDEFReader`.
import { type CardPayload, ndefRecords, payloadFromNdef } from "../domain/payload";

type NdefRecord = { recordType: string; mediaType?: string; data?: DataView | null };
type NdefReadingEvent = Event & { serialNumber: string; message: { records: NdefRecord[] } };
type NdefReaderLike = EventTarget & {
  scan(options?: { signal?: AbortSignal }): Promise<void>;
  write(message: { records: unknown[] }, options?: { overwrite?: boolean; signal?: AbortSignal }): Promise<void>;
};
type NdefReaderCtor = new () => NdefReaderLike;

const ctor = (): NdefReaderCtor | undefined => (typeof window !== "undefined" ? (window as unknown as { NDEFReader?: NdefReaderCtor }).NDEFReader : undefined);

/** True when this browser can read and write NFC tags. */
export const hasNfc = (): boolean => ctor() !== undefined;

/** A tag read: its serial number and the card it carries, if any. */
export type TagRead = { serial: string; card?: CardPayload; empty: boolean };

/** Wait for the next tag (resolves once; abort with `signal`). */
export function readTag(signal: AbortSignal): Promise<TagRead> {
  const Reader = ctor();
  if (!Reader) return Promise.reject(new Error("nfc"));
  const reader = new Reader();
  return new Promise((resolve, reject) => {
    const onRead = (event: Event) => {
      const e = event as NdefReadingEvent;
      const card = payloadFromNdef(e.message.records);
      resolve({ serial: e.serialNumber, ...(card ? { card } : {}), empty: e.message.records.length === 0 || e.message.records.every((r) => r.recordType === "empty") });
    };
    reader.addEventListener("reading", onRead, { once: true });
    reader.addEventListener("readingerror", () => reject(new Error("read")), { once: true });
    reader.scan({ signal }).catch(reject);
  });
}

/** Write a card to the next tag, then read it back to verify. */
export async function writeCard(appUrl: string, card: CardPayload, signal: AbortSignal): Promise<string> {
  const Reader = ctor();
  if (!Reader) throw new Error("nfc");
  await new Reader().write({ records: ndefRecords(appUrl, card) }, { overwrite: true, signal });
  const back = await readTag(signal);
  if (!back.card || back.card.link !== card.link) throw new Error("verify");
  return back.serial;
}

/** Erase the next tag (an empty record). */
export async function eraseTag(signal: AbortSignal): Promise<void> {
  const Reader = ctor();
  if (!Reader) throw new Error("nfc");
  await new Reader().write({ records: [{ recordType: "empty" }] }, { overwrite: true, signal });
}
