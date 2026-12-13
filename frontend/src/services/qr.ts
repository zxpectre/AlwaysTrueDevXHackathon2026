// QR codes: render the active card's code, and scan a card's code with the
// camera (BarcodeDetector when available, jsQR otherwise).
import jsQR from "jsqr";
import { renderSVG } from "uqr";

/** An SVG QR code, black on white. */
export const qrSvg = (text: string): string => renderSVG(text, { ecc: "M", border: 2, whiteColor: "#ffffff", blackColor: "#000000" });

type Detector = { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> };
type DetectorCtor = new (opts: { formats: string[] }) => Detector;

/** Decode the QR codes visible in one video frame. */
export async function decodeFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement): Promise<string | undefined> {
  const Native = (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
  if (Native) {
    const found = await new Native({ formats: ["qr_code"] }).detect(video).catch(() => []);
    if (found[0]) return found[0].rawValue;
  }
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return undefined;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return undefined;
  ctx.drawImage(video, 0, 0, w, h);
  return jsQR(ctx.getImageData(0, 0, w, h).data, w, h)?.data;
}
