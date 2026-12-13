import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../config";
import { parseAda } from "../domain/money";
import { SessionProvider } from "../state/session";
import { StoreProvider, useStore } from "../state/store";
import { Onboarding } from "../views/Onboarding";
import { Keypad, SlideToConfirm } from "./widgets";

const config = { ...DEFAULT_CONFIG, network: "preprod" as const };
const wrap = (ui: React.ReactNode) => render(<StoreProvider config={config}>{ui}</StoreProvider>);

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function KeypadProbe() {
  const [text, setText] = useState("");
  return (
    <>
      <Keypad value={text} onChange={setText} decimal="." />
      <output data-testid="value">{text}</output>
    </>
  );
}

describe("keypad", () => {
  it("types an amount in integer lovelace without floats", () => {
    wrap(<KeypadProbe />);
    for (const key of ["1", "2", ".", "3", "4", "5", "6", "7", "8", "9"]) fireEvent.click(screen.getByRole("button", { name: key }));
    const typed = screen.getByTestId("value").textContent!;
    expect(typed).toBe("12.345678");
    expect(parseAda(typed)).toBe(12_345_678n);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByTestId("value").textContent).toBe("12.34567");
  });
});

describe("slide to confirm", () => {
  it("confirms from the keyboard and not while busy", () => {
    const onConfirm = vi.fn();
    const { rerender } = wrap(<SlideToConfirm label="Slide to charge" onConfirm={onConfirm} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Slide to charge" }), { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    rerender(
      <StoreProvider config={config}>
        <SlideToConfirm label="Slide to charge" onConfirm={onConfirm} busy />
      </StoreProvider>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Slide to charge" }), { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

function LanguageProbe() {
  const { t, dispatch } = useStore();
  return (
    <button type="button" onClick={() => dispatch({ type: "prefs", prefs: { language: "es" } })}>
      {t("nav.charge")}
    </button>
  );
}

describe("language and persistence", () => {
  it("switches every text and persists the choice per network", () => {
    wrap(<LanguageProbe />);
    act(() => screen.getByRole("button", { name: "Charge" }).click());
    expect(screen.getByRole("button", { name: "Cobrar" })).toBeTruthy();
    expect(document.documentElement.lang).toBe("es");
    expect(localStorage.getItem("gc.preprod.state")).toContain('"language":"es"');
  });

  it("does not overwrite a stored state of another version", () => {
    localStorage.setItem("gc.preprod.state", JSON.stringify({ version: 999 }));
    wrap(<LanguageProbe />);
    act(() => screen.getByRole("button").click());
    expect(localStorage.getItem("gc.preprod.state")).toBe(JSON.stringify({ version: 999 }));
  });
});

describe("onboarding", () => {
  it("shows the brand hero, then three steps, then the wallet connection", () => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    wrap(
      <SessionProvider>
        <Onboarding />
      </SessionProvider>,
    );
    expect(screen.getByRole("heading", { name: "Your CARD, your rules" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "Time to react. Power to recover." })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(screen.getByRole("heading", { name: "Connect your wallet" })).toBeTruthy();
  });
});
