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
    expect(translate("en", "cards.counter", { n: 7, upcoming: 4 })).toBe("Card 7 · 4 upcoming");
    expect(translate("es", "cards.counter", { n: 7, upcoming: 4 })).toBe("Tarjeta 7 · 4 siguientes");
    expect(detectLanguage("es-AR")).toBe("es");
    expect(detectLanguage("fr")).toBe("en");
  });
});
