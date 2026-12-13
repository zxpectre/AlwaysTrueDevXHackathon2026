// What a card carries: the depth-1 link of the position that pays with it and
// the instrument parameters a terminal needs to find that position.
//
// Binary payload, version 1 (51 bytes):
//
//   0      version (1)
//   1      netId (0 testnets, 1 mainnet)
//   2..33  link: x_k, the depth-1 link of position k-1 (32 bytes)
//   34     ver (instrument parameter version)
//   35..42 cancelWindow, ms, big-endian u64
//   43..50 creditWindow, ms, big-endian u64
//
// The terminal rebuilds the parameters P with `lock = blake2b_256(link)`
// (DEF-DEPTH, k = 1) and derives the address from them (R-ADDR-01).
//
// Carriers:
// - NFC: an NDEF message with two records, in this order: a URI that opens the
//   Charge view (no card data), then a MIME record `application/vnd.gccard.v1`
//   with the payload.
// - QR: the Charge URL with the payload in the fragment, which browsers never
//   send to a server: `<app>/?mode=charge#v1.<base64url(payload)>`.
import { type HashChain, hashTimes, type Hex, type InstrumentParams, toBytes, toHex } from "gcql";

export const PAYLOAD_VERSION = 1;
export const PAYLOAD_LENGTH = 51;
export const PAYLOAD_MIME = "application/vnd.gccard.v1";
const FRAGMENT_PREFIX = "v1.";

/** A decoded card. */
export type CardPayload = {
  readonly netId: 0 | 1;
  /** The depth-1 link the card reveals when it pays. */
  readonly link: Hex;
  readonly ver: bigint;
  readonly cancelWindow: bigint;
  readonly creditWindow: bigint;
};

const U64_MAX = (1n << 64n) - 1n;

function writeU64(view: DataView, offset: number, value: bigint): void {
  if (value < 0n || value > U64_MAX) throw new RangeError("window out of range");
  view.setBigUint64(offset, value, false);
}

/** Encode a card payload. */
export function encodePayload(p: CardPayload): Uint8Array {
  const link = toBytes(p.link);
  if (link.length !== 32) throw new RangeError("a card carries a 32-byte link");
  if (p.ver < 0n || p.ver > 255n) throw new RangeError("ver out of range");
  const out = new Uint8Array(PAYLOAD_LENGTH);
  const view = new DataView(out.buffer);
  out[0] = PAYLOAD_VERSION;
  out[1] = p.netId;
  out.set(link, 2);
  out[34] = Number(p.ver);
  writeU64(view, 35, p.cancelWindow);
  writeU64(view, 43, p.creditWindow);
  return out;
}

/** Decode a card payload, or undefined when the bytes are not a version-1 card. */
export function decodePayload(bytes: Uint8Array): CardPayload | undefined {
  if (bytes.length !== PAYLOAD_LENGTH || bytes[0] !== PAYLOAD_VERSION) return undefined;
  const netId = bytes[1];
  if (netId !== 0 && netId !== 1) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    netId,
    link: toHex(bytes.slice(2, 34)),
    ver: BigInt(bytes[34]!),
    cancelWindow: view.getBigUint64(35, false),
    creditWindow: view.getBigUint64(43, false),
  };
}

/** The parameters of the position the card pays from: `lock = H(link)` (DEF-DEPTH 1). */
export function paramsOf(p: CardPayload): InstrumentParams {
  return { ver: p.ver, netId: BigInt(p.netId), lock: hashTimes(p.link, 1), cancelWindow: p.cancelWindow, creditWindow: p.creditWindow };
}

/** The payload written to card `n` of an opened wallet (it reveals link x_n). */
export const cardPayload = (base: InstrumentParams, chain: HashChain, n: number): CardPayload => ({
  netId: base.netId === 1n ? 1 : 0,
  link: chain.links[n]!,
  ver: base.ver,
  cancelWindow: base.cancelWindow,
  creditWindow: base.creditWindow,
});

/** Where this app is served (the base of every card URL). */
export const appUrl = (): string => new URL(".", location.href).href;

// ── base64url ────────────────────────────────────────────────────────────────

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const s = text.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

// ── Carriers ─────────────────────────────────────────────────────────────────

/** The Charge view URL of the app at `appUrl` (e.g. https://site/app/). */
export const chargeUrl = (appUrl: string): string => `${appUrl.replace(/[?#].*$/, "")}?mode=charge`;

/** The QR text of a card: the Charge URL with the payload in the fragment. */
export const qrText = (appUrl: string, p: CardPayload): string => `${chargeUrl(appUrl)}#${FRAGMENT_PREFIX}${toBase64Url(encodePayload(p))}`;

/** The card in a URL fragment (`#v1.…`), if any. */
export function payloadFromFragment(hash: string): CardPayload | undefined {
  const body = hash.replace(/^#/, "");
  if (!body.startsWith(FRAGMENT_PREFIX)) return undefined;
  const bytes = fromBase64Url(body.slice(FRAGMENT_PREFIX.length));
  return bytes ? decodePayload(bytes) : undefined;
}

/** The card in a scanned QR text, accepting only a Charge URL with a fragment. */
export function payloadFromQr(text: string): CardPayload | undefined {
  const at = text.indexOf("#");
  return at < 0 ? undefined : payloadFromFragment(text.slice(at));
}

/** The NDEF records a card tag holds, in order. */
export function ndefRecords(appUrl: string, p: CardPayload): { recordType: string; mediaType?: string; data: string | Uint8Array }[] {
  return [
    { recordType: "url", data: chargeUrl(appUrl) },
    { recordType: "mime", mediaType: PAYLOAD_MIME, data: encodePayload(p) },
  ];
}

/** The card in a read NDEF message (its MIME record), if any. */
export function payloadFromNdef(records: readonly { recordType: string; mediaType?: string; data?: DataView | null }[]): CardPayload | undefined {
  const rec = records.find((r) => r.recordType === "mime" && r.mediaType === PAYLOAD_MIME && r.data);
  if (!rec?.data) return undefined;
  return decodePayload(new Uint8Array(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength).slice());
}
