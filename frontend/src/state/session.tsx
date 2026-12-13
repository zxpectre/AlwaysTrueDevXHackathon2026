// The runtime session (never persisted in clear): the network connection,
// the external wallets authorized in this tab, the master secrets opened from
// the vault, the latest chain scans and the owner/merchant monitor.
import { type HashChain, type Hex, type InstrumentParams, newScanCache, type ScanCache } from "gcql";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { MONITOR_INTERVAL_MS, networkIdOf, storagePrefix } from "../config";
import { ada, formatTime } from "../domain/money";
import { KeyValueDb } from "../domain/storage";
import { walletChainAsync } from "../domain/secret";
import { afterFailure, isLocked, type Lockout, NO_LOCKOUT, openWithPasscode, openWithPrf, type SealedSecret, evaluatePrf } from "../domain/vault";
import { confirmedActivity, dueNotices, paymentChanges, scanWallet, type WalletScan } from "../services/monitor";
import { type NetworkSession, openNetwork, ServiceUnavailable } from "../services/network";
import { baseParams, userError } from "../services/ops";
import { findProvider } from "../wallet/registry";
import { type ConnectedWallet, WalletError, type WalletProvider } from "../wallet/types";
import type { ActivityType, CardWallet } from "./model";
import { useStore } from "./store";

export type NetStatus = { kind: "loading" } | { kind: "ready"; session: NetworkSession } | { kind: "unavailable"; reason: string } | { kind: "offline" };
export type Role = "funding" | "payout";

/** An opened wallet: its secret-derived chain, base parameters and what its scans keep. */
export type OpenWallet = { readonly chain: HashChain; readonly base: InstrumentParams; readonly cache: ScanCache };

type Session = {
  readonly net: NetStatus;
  readonly external: Partial<Record<Role, ConnectedWallet>>;
  readonly scans: Readonly<Record<string, WalletScan>>;
  readonly toast?: string;
  showToast(message: string): void;
  connect(role: Role, provider: WalletProvider): Promise<ConnectedWallet>;
  /** The connected wallet of `role`, reconnecting the remembered one if needed. */
  walletFor(role: Role): Promise<ConnectedWallet | undefined>;
  vault: KeyValueDb;
  opened(walletId: string): OpenWallet | undefined;
  /** Decrypt a wallet's secret with its passcode (or PRF when `passcode` is undefined), applying the lockout. */
  openSecret(wallet: CardWallet, passcode?: string): Promise<{ ok: true; secret: Hex } | { ok: false; lockout: Lockout }>;
  /** Open a wallet for this session (`openSecret` + derive its chain). */
  unlock(wallet: CardWallet, passcode?: string): Promise<{ ok: true } | { ok: false; lockout: Lockout }>;
  /** Keep a freshly created or imported secret open for this session (`chain` when already derived). */
  adopt(wallet: CardWallet, secret: Hex, chain?: HashChain): Promise<void>;
  /** Scan the opened wallets (or one) and follow payments and activity; concurrent calls share the running refresh. */
  refresh(walletId?: string): Promise<void>;
  /** Follow only the merchant payments and this device's transactions. */
  refreshPayments(): Promise<void>;
  /**
   * Run a transaction paid by the wallet of `meta.role`: record it and report
   * errors in one line. Without a connected wallet, `onNoWallet` runs (default:
   * a "connect your wallet" message). Returns the tx hash or undefined.
   */
  runTx(meta: TxMeta, submit: (s: NetworkSession, wallet: ConnectedWallet) => Promise<Hex>, onNoWallet?: () => void): Promise<Hex | undefined>;
};

export type TxMeta = { role: Role; type: ActivityType; amount: bigint; walletId?: string; card?: number; counterparty?: string };

const SessionContext = createContext<Session | undefined>(undefined);

export function SessionProvider({ children }: { children: ReactNode }) {
  const { config, state, dispatch, t, lang } = useStore();
  const [net, setNet] = useState<NetStatus>({ kind: "loading" });
  const [external, setExternal] = useState<Partial<Record<Role, ConnectedWallet>>>({});
  const [scans, setScans] = useState<Record<string, WalletScan>>({});
  const [toast, setToast] = useState<string>();
  const [openWallets, setOpenWallets] = useState<Record<string, OpenWallet>>({});
  const vault = useMemo(() => new KeyValueDb(`${storagePrefix(config.network)}vault`), [config.network]);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    let cancelled = false;
    openNetwork(config)
      .then((session) => !cancelled && setNet({ kind: "ready", session }))
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ServiceUnavailable) setNet({ kind: "unavailable", reason: error.message });
        else setNet({ kind: "offline" });
      });
    return () => {
      cancelled = true;
    };
  }, [config]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((current) => (current === message ? undefined : current)), 4_000);
  }, []);

  const connect = useCallback(
    async (role: Role, provider: WalletProvider) => {
      if (net.kind !== "ready") throw new WalletError("unavailable", "network not ready");
      const wallet = await provider.connect(net.session.read, net.session.networkId);
      setExternal((e) => ({ ...e, [role]: wallet }));
      dispatch({ type: "external", role, wallet: { providerId: wallet.providerId, name: wallet.name, address: wallet.address } });
      return wallet;
    },
    [net, dispatch],
  );

  const walletFor = useCallback(
    async (role: Role) => {
      if (external[role]) return external[role];
      const ref = stateRef.current[role];
      const provider = ref && findProvider(config.network, ref.providerId);
      return provider ? connect(role, provider).catch(() => undefined) : undefined;
    },
    [external, connect, config.network],
  );

  const adopt = useCallback(
    async (wallet: CardWallet, secret: Hex, derived?: HashChain) => {
      const netId = networkIdOf(config.network);
      const chain = derived ?? (await walletChainAsync(secret, wallet.index, netId));
      setOpenWallets((o) => ({ ...o, [wallet.id]: { chain, base: baseParams(wallet, netId, chain), cache: newScanCache() } }));
    },
    [config.network],
  );

  const openSecret = useCallback(
    async (wallet: CardWallet, passcode?: string): Promise<{ ok: true; secret: Hex } | { ok: false; lockout: Lockout }> => {
      const sealed = await vault.get<SealedSecret>(`secret.${wallet.id}`);
      const lockout = (await vault.get<Lockout>(`lockout.${wallet.id}`)) ?? NO_LOCKOUT;
      const now = Date.now();
      if (!sealed || isLocked(lockout, now)) return { ok: false, lockout };
      let secret: string | undefined;
      if (sealed.kind === "prf") {
        const output = await evaluatePrf(sealed.credentialId, sealed.prfSalt);
        secret = output && (await openWithPrf(sealed, output));
      } else if (passcode !== undefined) {
        secret = await openWithPasscode(sealed, passcode);
      }
      if (!secret) {
        const next = sealed.kind === "passcode" && passcode !== undefined ? afterFailure(lockout, now) : lockout;
        await vault.set(`lockout.${wallet.id}`, next);
        return { ok: false, lockout: next };
      }
      await vault.set(`lockout.${wallet.id}`, NO_LOCKOUT);
      return { ok: true, secret };
    },
    [vault],
  );

  const unlock = useCallback(
    async (wallet: CardWallet, passcode?: string) => {
      const result = await openSecret(wallet, passcode);
      if (!result.ok) return result;
      await adopt(wallet, result.secret);
      return { ok: true as const };
    },
    [openSecret, adopt],
  );

  const opened = useCallback((walletId: string) => openWallets[walletId], [openWallets]);

  const notify = useCallback(
    (title: string) => {
      showToast(title);
      if (stateRef.current.prefs.notifications && typeof Notification !== "undefined" && Notification.permission === "granted") new Notification("GC Card", { body: title });
    },
    [showToast],
  );

  // The monitor reads the latest wallets, texts and opened secrets through refs,
  // so `refresh` stays the same function and the 30 s timer is never reset.
  const live = useRef({ openWallets, t, lang });
  live.current = { openWallets, t, lang };
  const running = useRef(new Map<string, Promise<void>>());

  /** Run `task` once per `key`: callers arriving while it runs share it. */
  const once = useCallback((key: string, task: () => Promise<void>) => {
    const current = running.current.get(key);
    if (current) return current;
    const started = task().finally(() => running.current.delete(key));
    running.current.set(key, started);
    return started;
  }, []);

  const refreshPayments = useCallback(
    () =>
      once("payments", async () => {
        if (net.kind !== "ready") return;
        const s = net.session;
        const { payments, activity, prefs } = stateRef.current;
        const [changes, confirmed] = await Promise.all([paymentChanges(s, payments, prefs.confirmations), confirmedActivity(s, activity, prefs.confirmations)]);
        for (const c of changes) dispatch({ type: "payment/update", txHash: c.txHash, patch: { status: c.status } });
        for (const txHash of confirmed) dispatch({ type: "activity/status", txHash, status: "confirmed" });
      }),
    [net, once, dispatch],
  );

  const scan = useCallback(
    (w: CardWallet) =>
      once(`scan.${w.id}`, async () => {
        const open = live.current.openWallets[w.id];
        if (net.kind !== "ready" || !open) return;
        try {
          const result = await scanWallet(net.session, w, open.chain, open.base, open.cache);
          setScans((all) => ({ ...all, [w.id]: result }));
          const { t, lang } = live.current;
          for (const n of dueNotices(result, new Set(stateRef.current.notified))) {
            const time = formatTime(n.until, lang);
            notify(n.kind === "paid" ? t("notify.paid", { amount: ada(n.amount, lang), n: n.card, time }) : t("notify.reminder", { time }));
            dispatch({ type: "notified", key: n.key });
          }
        } catch (error) {
          dispatch({ type: "log", at: Date.now(), message: `scan ${w.name}: ${error instanceof Error ? error.message : String(error)}` });
        }
      }),
    [net, once, notify, dispatch],
  );

  const refresh = useCallback(
    async (walletId?: string) => {
      const targets = stateRef.current.wallets.filter((w) => !w.archived && (walletId ? w.id === walletId : true) && live.current.openWallets[w.id]);
      await Promise.all([...targets.map(scan), refreshPayments()]);
    },
    [scan, refreshPayments],
  );

  // The monitor: on open, every 30 s while visible, and when the tab returns.
  useEffect(() => {
    if (net.kind !== "ready") return;
    void refresh();
    const tick = () => document.visibilityState === "visible" && void refresh();
    const id = window.setInterval(tick, MONITOR_INTERVAL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [net, refresh]);

  // A wallet opened in this session is scanned at once.
  const openedIds = Object.keys(openWallets).join(",");
  useEffect(() => {
    for (const w of stateRef.current.wallets) if (openedIds.split(",").includes(w.id)) void scan(w);
  }, [openedIds, scan]);

  const runTx = useCallback<Session["runTx"]>(
    async (meta, submit, onNoWallet) => {
      if (net.kind !== "ready") {
        showToast(t("service.offline"));
        return undefined;
      }
      const wallet = await walletFor(meta.role);
      if (!wallet) {
        if (onNoWallet) onNoWallet();
        else showToast(t("connect.title"));
        return undefined;
      }
      try {
        const txHash = await submit(net.session, wallet);
        dispatch({ type: "activity/add", activity: { txHash, type: meta.type, amount: meta.amount, at: Date.now(), status: "submitted", ...(meta.walletId ? { walletId: meta.walletId } : {}), ...(meta.card ? { card: meta.card } : {}), ...(meta.counterparty ? { counterparty: meta.counterparty } : {}) } });
        showToast(t("status.submitted"));
        return txHash;
      } catch (error) {
        const key = userError(error);
        showToast(t(key, { network: config.network }));
        dispatch({ type: "log", at: Date.now(), message: `${meta.type}: ${error instanceof Error ? error.message : String(error)}` });
        return undefined;
      }
    },
    [net, walletFor, dispatch, showToast, t, config.network],
  );

  const value = useMemo<Session>(
    () => ({ net, external, scans, ...(toast ? { toast } : {}), showToast, connect, walletFor, vault, opened, openSecret, unlock, adopt, refresh, refreshPayments, runTx }),
    [net, external, scans, toast, showToast, connect, walletFor, vault, opened, openSecret, unlock, adopt, refresh, refreshPayments, runTx],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside SessionProvider");
  return session;
}
