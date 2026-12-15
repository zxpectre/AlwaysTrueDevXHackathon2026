// The burned look of a card, drawn as vectors: a ragged, charred outline cut
// by a CSS mask, a soot band along that outline and, while the card still
// holds value, live embers on the edge. Every card burns differently (the
// shape comes from its number) and the same card always looks the same.
import { useId, useMemo } from "react";

const W = 1600;
const H = 900;

/** A small deterministic generator (mulberry32), seeded by the card number. */
function random(seed: number): () => number {
  let a = (seed * 0x9e3779b1) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The card's remaining paper (white) as SVG markup: a rounded card with a
 * corner and some edge bites burned away and a few holes. `hot` bites deeper.
 */
function paper(seed: number, hot: boolean, id: string): string {
  const r = random(seed);
  const corners: [number, number][] = [[0, 0], [W, 0], [W, H], [0, H]];
  const [cx, cy] = corners[Math.floor(r() * 4)]!;
  const bites = [`<circle cx="${cx}" cy="${cy}" r="${(hot ? 230 : 170) + r() * 90}"/>`];
  for (let i = 0; i < 2; i++) {
    const side = Math.floor(r() * 4);
    const along = 0.15 + r() * 0.7;
    const [x, y] = side === 0 ? [along * W, 0] : side === 1 ? [W, along * H] : side === 2 ? [along * W, H] : [0, along * H];
    bites.push(`<circle cx="${x}" cy="${y}" r="${(hot ? 70 : 50) + r() * 60}"/>`);
  }
  for (let i = 0; i < 3; i++) {
    const near = r() < 0.5;
    const x = near ? 90 + r() * 260 : W - 350 + r() * 260;
    bites.push(`<circle cx="${x}" cy="${80 + r() * (H - 160)}" r="${10 + r() * 22}"/>`);
  }
  return `<mask id="${id}h"><rect width="${W}" height="${H}" fill="#fff"/><g fill="#000">${bites.join("")}</g></mask><rect x="18" y="18" width="${W - 36}" height="${H - 36}" rx="64" fill="#fff" mask="url(#${id}h)"/>`;
}

/** Turbulence that frays the outline: the mask and the soot use the same one, so their edges match. */
const fray = (seed: number, id: string) =>
  `<feTurbulence type="fractalNoise" baseFrequency="0.0065 0.009" numOctaves="5" seed="${seed}" result="${id}n"/><feDisplacementMap in="SourceGraphic" in2="${id}n" scale="78" xChannelSelector="R" yChannelSelector="G" result="${id}s"/>`;

const masks = new Map<string, string>();

/** The CSS mask of a burned card (`mask-image`): its ragged outline and holes (built once per card look). */
export function burnMask(seed: number, hot: boolean): string {
  const key = `${seed}:${hot}`;
  let mask = masks.get(key);
  if (!mask) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><filter id="f" filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}">${fray(seed, "m")}</filter><g filter="url(#f)">${paper(seed, hot, "m")}</g></svg>`;
    mask = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    masks.set(key, mask);
  }
  return mask;
}

/** Soot along the burned edge and, when `hot`, embers still glowing on it, as two SVG layers. */
function layers(seed: number, hot: boolean, id: string): { soot: string; embers?: string } {
  const soot = `<filter id="${id}c" filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}" color-interpolation-filters="sRGB">${fray(seed, id)}
<feGaussianBlur in="${id}s" stdDeviation="16" result="${id}b1"/><feComposite in="${id}s" in2="${id}b1" operator="out" result="${id}e1"/>
<feGaussianBlur in="${id}s" stdDeviation="58" result="${id}b2"/><feComposite in="${id}s" in2="${id}b2" operator="out" result="${id}e2"/>
<feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="3" seed="${seed + 7}" result="${id}g"/>
<feColorMatrix in="${id}g" type="matrix" values="0 0 0 0 .3 0 0 0 0 .17 0 0 0 0 .08 0 0 0 2.6 -.45" result="${id}t"/>
<feComposite in="${id}t" in2="${id}e2" operator="in" result="${id}brown"/>
<feFlood flood-color="#0b0604"/><feComposite in2="${id}e1" operator="in"/><feComponentTransfer result="${id}rim"><feFuncA type="gamma" amplitude="1.9" exponent=".7"/></feComponentTransfer>
<feMerge><feMergeNode in="${id}brown"/><feMergeNode in="${id}rim"/></feMerge></filter>`;
  const embers = hot
    ? `<filter id="${id}f" filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}" color-interpolation-filters="sRGB">${fray(seed, id)}
<feGaussianBlur in="${id}s" stdDeviation="9" result="${id}b"/><feComposite in="${id}s" in2="${id}b" operator="out" result="${id}r"/>
<feTurbulence type="fractalNoise" baseFrequency="0.05" numOctaves="2" seed="${seed + 3}" result="${id}k"/>
<feComponentTransfer in="${id}k" result="${id}spots"><feFuncA type="discrete" tableValues="0 0 0 0 .6 1 1"/></feComponentTransfer>
<feComposite in="${id}r" in2="${id}spots" operator="in" result="${id}hot"/>
<feComponentTransfer in="${id}hot" result="${id}core"><feFuncA type="gamma" amplitude="2.4" exponent=".8"/></feComponentTransfer>
<feFlood flood-color="#ff6a1a"/><feComposite in2="${id}core" operator="in" result="${id}orange"/>
<feGaussianBlur in="${id}orange" stdDeviation="10" result="${id}glow"/>
<feFlood flood-color="#ffd27a"/><feComposite in2="${id}core" operator="in"/><feComponentTransfer result="${id}white"><feFuncA type="linear" slope=".55"/></feComponentTransfer>
<feMerge><feMergeNode in="${id}glow"/><feMergeNode in="${id}glow"/><feMergeNode in="${id}orange"/><feMergeNode in="${id}white"/></feMerge></filter>`
    : "";
  const svg = (defs: string, filter: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><defs><g id="${id}${filter}p">${paper(seed, hot, `${id}${filter}`)}</g>${defs}</defs><g filter="url(#${id}${filter})"><use href="#${id}${filter}p"/></g></svg>`;
  return { soot: svg(soot, "c"), ...(hot ? { embers: svg(embers, "f") } : {}) };
}

/**
 * The soot (and embers) over a burned card's art; the card itself is cut by
 * `burnMask`. The embers are their own element, so their flicker is an
 * opacity change the compositor animates without filtering again.
 */
export function BurnOverlay({ seed, hot }: { seed: number; hot: boolean }) {
  const id = `b${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const { soot, embers } = useMemo(() => layers(seed, hot, id), [seed, hot, id]);
  return (
    <>
      <span className="burn-overlay" aria-hidden="true" dangerouslySetInnerHTML={{ __html: soot }} />
      {embers ? <span className="burn-overlay burn-embers" aria-hidden="true" dangerouslySetInnerHTML={{ __html: embers }} /> : null}
    </>
  );
}
