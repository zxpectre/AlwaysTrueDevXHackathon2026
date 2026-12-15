// QR codes: render the active card's code, and scan a card's code with the
// camera (BarcodeDetector when available, jsQR otherwise).
import jsQR from "jsqr";
import { renderSVG } from "uqr";

/** An SVG QR code, black on white. */
export const qrSvg = (text: string): string => renderSVG(text, { ecc: "M", border: 2, whiteColor: "#ffffff", blackColor: "#000000" });

type Detector = { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> };
type DetectorCtor = new (opts: { formats: string[] }) => Detector;

/** Decode the QR code in one video frame or picture (`width` × `height`). */
async function decode(source: HTMLVideoElement | ImageBitmap, width: number, height: number, canvas: HTMLCanvasElement): Promise<string | undefined> {
  const Native = (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
  if (Native) {
    const found = await new Native({ formats: ["qr_code"] }).detect(source).catch(() => []);
    if (found[0]) return found[0].rawValue;
  }
  if (!width || !height) return undefined;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return undefined;
  ctx.drawImage(source, 0, 0, width, height);
  return jsQR(ctx.getImageData(0, 0, width, height).data, width, height)?.data;
}

/** Decode the QR code visible in one video frame. */
export const decodeFrame = (video: HTMLVideoElement, canvas: HTMLCanvasElement): Promise<string | undefined> => decode(video, video.videoWidth, video.videoHeight, canvas);

/** Largest side a picture is scaled to before decoding (phone photos are far bigger than a code needs). */
const PICTURE_MAX_PX = 1600;

/** Decode the QR code in a picture file; undefined when it has none or is not an image. */
export async function decodePicture(file: Blob): Promise<string | undefined> {
  const probe = await createImageBitmap(file).catch(() => undefined);
  if (!probe) return undefined;
  const scale = Math.min(1, PICTURE_MAX_PX / Math.max(probe.width, probe.height));
  const width = Math.round(probe.width * scale);
  const height = Math.round(probe.height * scale);
  const bitmap = scale < 1 ? await createImageBitmap(probe, { resizeWidth: width, resizeHeight: height, resizeQuality: "high" }) : probe;
  try {
    return await decode(bitmap, width, height, document.createElement("canvas"));
  } finally {
    bitmap.close();
    probe.close();
  }
}
