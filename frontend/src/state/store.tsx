// The app store: the persisted state of the configured network, the language
// and the theme. Persistence pauses when the stored state is of another
// version until the user resets it (the chain rebuilds everything else).
import { createContext, type Dispatch, type ReactNode, useCallback, useContext, useEffect, useMemo, useReducer, useState } from "react";

import { type AppConfig, DEFAULT_CONFIRMATIONS, storagePrefix } from "../config";
import { fromJson, toJson } from "../domain/storage";
import { detectLanguage, type Language, type StringKey, translate } from "../i18n/strings";
import { type Action, type AppState, initialState, migrate, reducer } from "./model";

export type Translate = (key: StringKey, vars?: Record<string, string | number>) => string;

type Store = {
  readonly config: AppConfig;
  readonly state: AppState;
  readonly dispatch: Dispatch<Action>;
  readonly t: Translate;
  readonly lang: Language;
  /** A stored state of another version was found and is not being overwritten. */
  readonly staleState: boolean;
  resetState(): void;
};

const StoreContext = createContext<Store | undefined>(undefined);

const stateKey = (config: AppConfig) => `${storagePrefix(config.network)}state`;

function freshState(): AppState {
  const prefersLight = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches;
  return initialState(detectLanguage(typeof navigator === "undefined" ? undefined : navigator.language), DEFAULT_CONFIRMATIONS, prefersLight ? "light" : "dark");
}

function loadState(config: AppConfig): { state: AppState; stale: boolean } {
  const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(stateKey(config));
  if (raw === null) return { state: freshState(), stale: false };
  // An unreadable or older state is kept on disk (persistence pauses) until the user resets it.
  let stored: unknown;
  try {
    stored = fromJson(raw);
  } catch {
    return { state: freshState(), stale: true };
  }
  const state = migrate(stored);
  return state ? { state, stale: false } : { state: freshState(), stale: true };
}

export function StoreProvider({ config, children }: { config: AppConfig; children: ReactNode }) {
  const [boot] = useState(() => loadState(config));
  const [state, dispatch] = useReducer(reducer, boot.state);
  const [staleState, setStale] = useState(boot.stale);

  useEffect(() => {
    if (!staleState) localStorage.setItem(stateKey(config), toJson(state));
  }, [config, state, staleState]);

  useEffect(() => {
    document.documentElement.dataset.bsTheme = state.prefs.theme;
    document.documentElement.lang = state.prefs.language;
  }, [state.prefs.theme, state.prefs.language]);

  const lang = state.prefs.language;
  const t = useCallback<Translate>((key, vars) => translate(lang, key, vars), [lang]);
  const resetState = useCallback(() => {
    dispatch({ type: "reset", state: freshState() });
    setStale(false);
  }, [config]);

  const value = useMemo<Store>(() => ({ config, state, dispatch, t, lang, staleState, resetState }), [config, state, t, lang, staleState, resetState]);
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore outside StoreProvider");
  return store;
}
