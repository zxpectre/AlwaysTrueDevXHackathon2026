// Printable card codes: one card as a PNG, or a sheet of cards to print and
// cut. The images carry only the card's code and number.
import { qrSvg } from "./qr";

const CELL = 600;
const CAPTION = 64;

/** One code at (`x`, `y`) with its caption below, as SVG markup. */
function cell(text: string, caption: string, x: number, y: number): string {
  const inner = qrSvg(text).replace(/^<svg /, `<svg x="${x}" y="${y}" width="${CELL}" height="${CELL}" `);
  return `${inner}<text x="${x + CELL / 2}" y="${y + CELL + 44}" text-anchor="middle" font-family="system-ui,sans-serif" font-size="34" font-weight="700" fill="#14121b">${caption}</text>`;
}

/** Codes in a grid of `columns` (and `rows`, by default as many as they need), white background. */
export function codesSvg(items: readonly { text: string; caption: string }[], columns: number, rows = Math.ceil(items.length / columns)): string {
  const gap = 60;
  const width = columns * CELL + (columns + 1) * gap;
  const height = rows * (CELL + CAPTION) + (rows + 1) * gap;
  const body = items.map((it, i) => cell(it.text, it.caption, gap + (i % columns) * (CELL + gap), gap + Math.floor(i / columns) * (CELL + CAPTION + gap))).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff"/>${body}</svg>`;
}

/** Codes per printed page: a 3 × 4 grid. */
export const SHEET_COLUMNS = 3;
export const SHEET_ROWS = 4;

/**
 * Printable pages of codes, 12 per page. Every page keeps the full 3 × 4
 * geometry, so codes print at the same size on a short last page too.
 */
export function sheetPages(items: readonly { text: string; caption: string }[]): string[] {
  const size = SHEET_COLUMNS * SHEET_ROWS;
  const pages: string[] = [];
  for (let i = 0; i < items.length; i += size) pages.push(codesSvg(items.slice(i, i + size), SHEET_COLUMNS, SHEET_ROWS));
  return pages;
}

/** Print pages of codes from a hidden frame (the browser's print dialog), one page per sheet. */
export async function printPages(pages: readonly string[], title: string): Promise<void> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;opacity:0";
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    doc.title = title;
    doc.head.innerHTML = "<style>@page{margin:10mm}html,body{margin:0;background:#fff}img{display:block;width:100%;height:auto;max-height:100vh;object-fit:contain;break-after:page}img:last-child{break-after:auto}</style>";
    for (const svg of pages) {
      const img = doc.createElement("img");
      img.alt = title;
      img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
      doc.body.append(img);
    }
    await Promise.all(Array.from(doc.images, (img) => img.decode()));
    // Some browsers return from print() before the dialog closes: remove the frame once it does.
    frame.contentWindow!.addEventListener("afterprint", () => frame.remove(), { once: true });
    frame.contentWindow!.print();
  } catch (error) {
    frame.remove();
    throw error;
  }
}

/** Render SVG markup to a PNG blob. */
export async function svgToPng(svg: string): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d")!.drawImage(img, 0, 0);
    return await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("png"))), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Save a file: the share sheet on phones that offer it, a download otherwise. */
export async function saveFile(blob: Blob, name: string): Promise<void> {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1_000);
}
