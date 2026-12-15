import { describe, expect, it } from "vitest";

import { detectLanguage, LANGUAGES, STRINGS, translate } from "./strings";

describe("strings", () => {
  it("every language has every key", () => {
    const keys = Object.keys(STRINGS.en).sort();
    for (const lang of LANGUAGES) expect(Object.keys(STRINGS[lang]).sort()).toEqual(keys);
  });
  it("every language uses the same placeholders", () => {
    for (const key of Object.keys(STRINGS.en) as (keyof typeof STRINGS.en)[]) {
      const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      for (const lang of LANGUAGES) expect(vars(STRINGS[lang][key]), `${lang}:${key}`).toEqual(vars(STRINGS.en[key]));
    }
  });
  it("translates with placeholders and detects the language", () => {
    expect(translate("en", "writer.holdNext", { prev: 7, n: 8 })).toBe("Card 7 written. Hold card 8.");
    expect(translate("es", "writer.holdNext", { prev: 7, n: 8 })).toBe("Tarjeta 7 grabada. Acercá la tarjeta 8.");
    expect(detectLanguage("es-AR")).toBe("es");
    expect(detectLanguage("fr")).toBe("en");
  });
});
