// The runtime session (never persisted in clear): the network connection,
// the master secrets opened from the vault, the latest chain scans, the
// owner/merchant monitor and GameChanger Wallet runs. The external wallet is
// linked by the `connect` intent; every transaction is an intent the wallet
// builds, signs and submits. A run is persisted before the wallet opens and
// its result, an untrusted callback, is validated and correlated before
// anything is recorded; the chain monitor confirms what it reports.
import { escrowAddress, type HashChain, type Hex, type InstrumentParams, newScanCache, outRefOf, type ScanCache, toBech32 } from "gcql";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { FAST_MONITOR_MS, MONITOR_INTERVAL_MS, networkIdOf, storagePrefix } from "../config";
import { TabKeeper } from "../domain/keep";
import { KeyValueDb } from "../domain/storage";
import { walletChainAsync } from "../domain/secret";
import { afterFailure, isLocked, type Lockout, NO_LOCKOUT, openWithPasscode, openWithPrf, type SealedSecret, evaluatePrf } from "../domain/vault";
import type { PlanContext } from "../gc/plan";
import { type ActivityEffect, checkResult, type GcRun, pendingRun } from "../gc/returns";
import { decodeResult, defaultLaunchMode, intentUrl, listenForResults, redirectTo, reservePopup, returnUrl, takeResult } from "../gc/transport";
import { activityChanges, dueNotices, paymentChanges, scanWallet, type WalletScan } from "../services/monitor";
import { type NetworkSession, openNetwork, ServiceUnavailable } from "../services/network";
import { baseParams, connectWallet, type Prepared, userError } from "../services/ops";
import { type Action, type CardWallet, type Notice, noticeText } from "./model";
import { useStore } from "./store";

export type NetStatus = { kind: "loading" } | { kind: "ready"; session: NetworkSession } | { kind: "unavailable"; reason: string } | { kind: "offline" };

/** An opened wallet: its secret-derived chain, base parameters and what its scans keep. */
export type OpenWallet = { readonly chain: HashChain; readonly base: InstrumentParams; readonly cache: ScanCache };

/**
 * The run waiting for GameChanger Wallet: in a popup window, or behind a
 * link when the browser blocked the popup. Its URL lives only in memory (it
 * carries the intent's arguments).
 */
export type ActiveLaunch = { readonly runId: string; readonly url: string; readonly via: "popup" | "link" };

/** After the popup closes, a result handed over just before is still applied within this time. */
const POPUP_CLOSE_GRACE_MS = 2_000;

/** An unanswered run is reconciled against the chain this long after it expires. */
const RUN_GRACE_MS = 5 * 60_000;

type Session = {
  readonly net: NetStatus;
  readonly scans: Readonly<Record<string, WalletScan>>;
  readonly toast?: string;
  /** The run waiting for the user to open GameChanger Wallet, or for its result. */
  readonly active?: ActiveLaunch;
  /** The opened wallets restored after a reload are being read. */
  readonly restoring: boolean;
  showToast(message: string): void;
  /** Bring the wallet popup to the front. */
  focusWallet(): void;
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
  /** Link GameChanger Wallet as the external wallet (the `connect` intent). Call it from the click itself. */
  linkWallet(): Promise<GcRun | undefined>;
  /** Forget the external wallet. Card wallets, payments and history stay. */
  disconnect(): void;
  /** Close every opened wallet in this tab. */
  lockAll(): void;
  /**
   * Prepare an action for the external wallet, persist its run and open
   * GameChanger Wallet (popup or this tab, per settings). Call it from the
   * click itself: a popup opens only during the user's gesture. Without a
   * linked wallet, `onNoWallet` runs (default: a "connect your wallet"
   * message). Errors are reported in one line.
   */
  launch(prepare: (s: NetworkSession, ctx: PlanContext) => Prepared | Promise<Prepared>, onNoWallet?: () => void): Promise<GcRun | undefined>;
  /** Stop waiting for a run (the chain still decides whether its transaction landed). */
  dismissRun(runId: string): void;
};

const SessionContext = createContext<Session | undefined>(undefined);

/** Record what one reported transaction did: its activity, the Pay it created, the owner's approval, the payment it closes. */
function recordActivity(dispatch: (a: Action) => void, e: ActivityEffect, txHash: Hex, indexMap: Readonly<Record<string, number>>, at: number): void {
  dispatch({ type: "activity/add", activity: { txHash, type: e.type, amount: e.amount, at, status: "submitted", ...(e.walletId ? { walletId: e.walletId } : {}), ...(e.card ? { card: e.card } : {}) } });
  if (e.payment && indexMap.protocol !== undefined) {
    dispatch({ type: "payment/add", payment: { txHash, readId: e.payment.readId, escrow: e.payment.escrow, escrowRef: { txHash, outputIndex: indexMap.protocol }, status: "sent", submittedAt: at, ...(e.payment.walletId ? { walletId: e.payment.walletId } : {}) } });
  }
  if (e.approval && e.walletId) dispatch({ type: "wallet/approve", id: e.walletId, approval: e.approval });
  // The payment is closed when the chain shows it; until then it only records the closing transaction.
  if (e.closes) dispatch({ type: "payment/update", txHash: e.closes, patch: { closingTx: txHash } });
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { config, state, dispatch, t, lang } = useStore();
  const [net, setNet] = useState<NetStatus>({ kind: "loading" });
  const [active, setActive] = useState<ActiveLaunch>();
  const [restoring, setRestoring] = useState(true);
  const popup = useRef<Window>();
  const [scans, setScans] = useState<Record<string, WalletScan>>({});
  const [toast, setToast] = useState<string>();
  const [openWallets, setOpenWallets] = useState<Record<string, OpenWallet>>({});
  const vault = useMemo(() => new KeyValueDb(`${storagePrefix(config.network)}vault`), [config.network]);
  const keeper = useMemo(() => new TabKeeper(vault, storagePrefix(config.network)), [vault, config.network]);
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

  const adopt = useCallback(
    async (wallet: CardWallet, secret: Hex, derived?: HashChain) => {
      const netId = networkIdOf(config.network);
      const chain = derived ?? (await walletChainAsync(secret, wallet.index, netId));
      setOpenWallets((o) => ({ ...o, [wallet.id]: { chain, base: baseParams(wallet, netId, chain), cache: newScanCache() } }));
      await keeper.keep(wallet.id, secret);
      // Wallets saved before the lock was recorded learn it the first time they open.
      if (wallet.lock0 !== chain.lock0) dispatch({ type: "wallet/update", id: wallet.id, patch: { lock0: chain.lock0 } });
    },
    [config.network, dispatch, keeper],
  );

  // Wallets this tab kept open survive a reload and the wallet's return.
  useEffect(() => {
    let cancelled = false;
    const wallets = stateRef.current.wallets.filter((w) => !w.archived);
    void keeper
      .restore(wallets.map((w) => w.id))
      .then(async (secrets) => {
        for (const w of wallets) if (!cancelled && secrets[w.id]) await adopt(w, secrets[w.id]!);
      })
      .catch(() => keeper.forgetAll())
      .finally(() => !cancelled && setRestoring(false));
    return () => {
      cancelled = true;
    };
  }, [keeper, adopt]);

  const lockAll = useCallback(() => {
    keeper.forgetAll();
    setOpenWallets({});
    setScans({});
  }, [keeper]);

  // Auto-lock after the chosen idle time (0: only when the tab closes).
  const idleMinutes = state.prefs.autoLockMinutes;
  const anyOpen = Object.keys(openWallets).length > 0;
  useEffect(() => {
    if (!anyOpen || idleMinutes <= 0) return;
    let last = Date.now();
    const touch = () => {
      last = Date.now();
    };
    const events = ["pointerdown", "keydown"] as const;
    for (const e of events) window.addEventListener(e, touch, { passive: true });
    const id = window.setInterval(() => Date.now() - last > idleMinutes * 60_000 && lockAll(), 15_000);
    return () => {
      for (const e of events) window.removeEventListener(e, touch);
      window.clearInterval(id);
    };
  }, [anyOpen, idleMinutes, lockAll]);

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
  /** Wallets with a transaction the network just settled: their next scan must start after it. */
  const settled = useRef(new Set<string>());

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
        const [changes, statuses] = await Promise.all([paymentChanges(s, payments, prefs.confirmations), activityChanges(s, activity, prefs.confirmations)]);
        for (const c of changes) dispatch({ type: "payment/update", txHash: c.txHash, patch: { status: c.status } });
        for (const a of statuses) {
          dispatch({ type: "activity/status", txHash: a.txHash, status: a.status });
          const walletId = activity.find((x) => x.txHash === a.txHash)?.walletId;
          if (walletId) settled.current.add(walletId);
        }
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
          const at = Date.now();
          for (const n of dueNotices(result, new Set(stateRef.current.notified), at, w.id)) {
            const notice: Notice = { key: n.key, kind: n.kind === "paid" && n.recognized ? "sent" : n.kind, walletId: w.id, card: n.card, amount: n.amount, ...(n.until !== undefined ? { until: n.until } : {}), at, read: false };
            notify(noticeText(t, lang, notice));
            dispatch({ type: "inbox/add", notice });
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
      // Settlements first: a card is never shown with a balance older than a
      // transaction already reported as confirmed (it would offer Add funds again).
      await refreshPayments();
      const after = new Set(settled.current);
      settled.current.clear();
      await Promise.all(
        targets.map(async (w) => {
          // A scan that started before the settlement is stale: wait for it, then scan again.
          if (after.has(w.id)) await running.current.get(`scan.${w.id}`)?.catch(() => undefined);
          await scan(w);
        }),
      );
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

  // While a transaction of this device waits for the network, follow it closely.
  const awaiting = state.activity.some((a) => a.status === "submitted") || state.payments.some((p) => p.status === "sent" || (p.closingTx !== undefined && p.status !== "collected" && p.status !== "refunded"));
  useEffect(() => {
    if (net.kind !== "ready" || !awaiting) return;
    const id = window.setInterval(() => document.visibilityState === "visible" && void refresh(), FAST_MONITOR_MS);
    return () => window.clearInterval(id);
  }, [net, awaiting, refresh]);

  // A wallet opened in this session is scanned at once.
  const openedIds = Object.keys(openWallets).join(",");
  useEffect(() => {
    for (const w of stateRef.current.wallets) if (openedIds.split(",").includes(w.id)) void scan(w);
  }, [openedIds, scan]);

  const report = useCallback(
    (what: string, error: unknown) => {
      showToast(t(userError(error)));
      dispatch({ type: "log", at: Date.now(), message: `${what}: ${error instanceof Error ? error.message : String(error)}` });
    },
    [showToast, t, dispatch],
  );

  /**
   * Open the wallet for a prepared run. The popup window is reserved during
   * the click (before any await), then sent to the intent once it is built;
   * in this-tab mode the run is already on disk when the tab leaves.
   */
  const start = useCallback(
    async (build: (runId: string) => Promise<{ prepared: Prepared; wallet?: string }>): Promise<GcRun | undefined> => {
      const mode = stateRef.current.prefs.launchMode ?? defaultLaunchMode();
      const win = mode === "popup" ? reservePopup(t("gc.opening")) : undefined;
      const runId = crypto.randomUUID();
      try {
        const { prepared, wallet } = await build(runId);
        const now = Date.now();
        if (pendingRun(stateRef.current.runs, prepared.key, now)) {
          win?.close();
          showToast(t("gc.pending"));
          return undefined;
        }
        const url = await intentUrl(prepared.script, returnUrl());
        const run: GcRun = { runId, intent: prepared.intent, key: prepared.key, ...(wallet ? { wallet } : {}), createdAt: now, expiresAt: prepared.expiresAt, status: "launched", effect: prepared.effect };
        dispatch({ type: "run/add", run });
        if (mode === "redirect") {
          redirectTo(url);
          return run;
        }
        if (win && !win.closed) {
          win.location.replace(url);
          popup.current = win;
          setActive({ runId, url, via: "popup" });
        } else setActive({ runId, url, via: "link" });
        return run;
      } catch (error) {
        win?.close();
        report("launch", error);
        return undefined;
      }
    },
    [dispatch, report, showToast, t],
  );

  const linkWallet = useCallback<Session["linkWallet"]>(() => start(async (runId) => ({ prepared: connectWallet(runId, Date.now()) })), [start]);

  const disconnect = useCallback(() => dispatch({ type: "linked", wallet: undefined }), [dispatch]);

  const launch = useCallback<Session["launch"]>(
    (prepare, onNoWallet) => {
      if (net.kind !== "ready") {
        showToast(t("service.offline"));
        return Promise.resolve(undefined);
      }
      const wallet = stateRef.current.external;
      if (!wallet) {
        if (onNoWallet) onNoWallet();
        else showToast(t("connect.title"));
        return Promise.resolve(undefined);
      }
      const s = net.session;
      return start(async (runId) => ({ prepared: await prepare(s, { gc: s.gc, timing: s.slotTiming, now: BigInt(Date.now()), wallet: wallet.address, runId }), wallet: wallet.address }));
    },
    [net, start, showToast, t],
  );

  const focusWallet = useCallback(() => popup.current?.focus(), []);

  // The popup was closed without a result: stop waiting (the run stays, and the chain decides).
  const activeRun = active?.via === "popup" ? active.runId : undefined;
  useEffect(() => {
    if (!activeRun) return;
    let grace: number | undefined;
    const id = window.setInterval(() => {
      if (!popup.current?.closed || grace !== undefined) return;
      grace = window.setTimeout(() => {
        const run = stateRef.current.runs.find((r) => r.runId === activeRun);
        setActive((a) => (a?.runId === activeRun ? undefined : a));
        if (run?.status !== "launched") return;
        // Nothing was signed unless it was a transaction intent; those wait for the chain.
        if (run.intent === "connect" || run.intent === "prepareWallet") dispatch({ type: "run/update", runId: run.runId, patch: { status: "dismissed" } });
        showToast(t("gc.closed"));
      }, POPUP_CLOSE_GRACE_MS);
    }, 500);
    return () => {
      window.clearInterval(id);
      if (grace !== undefined) window.clearTimeout(grace);
    };
  }, [activeRun, dispatch, showToast, t]);

  const dismissRun = useCallback(
    (runId: string) => {
      const run = stateRef.current.runs.find((r) => r.runId === runId);
      if (run?.status === "launched") dispatch({ type: "run/update", runId, patch: { status: "dismissed" } });
      setActive((a) => (a?.runId === runId ? undefined : a));
      if (popup.current && !popup.current.closed) popup.current.close();
    },
    [dispatch],
  );

  /**
   * Apply a wallet result. Resolves true when it belongs to a run of this tab
   * (applied now or already), false when it is not ours or unreadable.
   */
  const applyResult = useCallback(
    async (raw: string, announce: boolean): Promise<boolean> => {
      let decoded: unknown;
      try {
        decoded = await decodeResult(raw);
      } catch {
        if (announce) showToast(t("gc.noResult"));
        return false;
      }
      const verdict = checkResult(decoded, stateRef.current.runs);
      const at = Date.now();
      switch (verdict.kind) {
        case "ignored":
          if (verdict.reason === "duplicate") return true;
          if (announce) showToast(t("gc.noResult"));
          dispatch({ type: "log", at, message: `wallet result ignored: ${verdict.reason}` });
          return false;
        case "connected": {
          const { run } = verdict;
          dispatch({ type: "linked", wallet: { address: verdict.address, paymentKeyHash: verdict.paymentKeyHash, connectedAt: at } });
          dispatch({ type: "run/update", runId: run.runId, patch: { status: "done" } });
          showToast(t("gc.linked"));
          break;
        }
        case "failed": {
          const { run } = verdict;
          dispatch({ type: "run/update", runId: run.runId, patch: { status: "failed", error: verdict.message, ...(verdict.txHash ? { txHash: verdict.txHash } : {}) } });
          report(run.intent, new Error(verdict.message));
          break;
        }
        case "batch": {
          const { run, items } = verdict;
          const failed = items.filter((i) => !i.ok);
          dispatch({ type: "run/update", runId: run.runId, patch: failed.length === items.length ? { status: "failed", error: "no transaction was submitted" } : { status: "done" } });
          if (run.effect.kind === "batch") {
            run.effect.items.forEach((e, i) => {
              const item = items[i]!;
              if (item.ok) recordActivity(dispatch, e, item.txHash, item.indexMap, at);
              else dispatch({ type: "log", at, message: `${run.intent} item ${i}: ${item.message}` });
            });
          }
          showToast(failed.length === 0 ? t("status.submitted") : t("gc.batchPartial", { done: items.length - failed.length, total: items.length }));
          break;
        }
        case "submitted": {
          const { run, txHash } = verdict;
          dispatch({ type: "run/update", runId: run.runId, patch: { status: "done", txHash } });
          if (run.effect.kind === "activity") recordActivity(dispatch, run.effect, txHash, verdict.indexMap, at);
          showToast(t("status.submitted"));
          break;
        }
      }
      setActive((a) => (a?.runId === verdict.run.runId ? undefined : a));
      if (popup.current && !popup.current.closed) popup.current.close();
      return true;
    },
    [dispatch, report, showToast, t],
  );

  // A result left in this page's URL (another tab did not take it before the
  // app started) is applied here. Then listen for results that land in
  // other tabs or in the wallet popup.
  const applyRef = useRef(applyResult);
  applyRef.current = applyResult;
  useEffect(() => {
    const raw = takeResult();
    if (raw !== undefined) void applyRef.current(raw, true);
    return listenForResults((r) => applyRef.current(r, false));
  }, []);

  /**
   * Runs that never reported back: a Pay is found by its escrow address (the
   * charge is recorded from the chain); any other run is closed as unanswered
   * and the scans show what the chain holds.
   */
  const reconcileRuns = useCallback(async () => {
    if (net.kind !== "ready") return;
    const s = net.session;
    const now = Date.now();
    for (const run of stateRef.current.runs) {
      if (run.status !== "launched" || run.expiresAt + RUN_GRACE_MS > now) continue;
      const e = run.effect;
      // A batch's Pays are found by the owner's scans of the card; only a single Pay is looked up here.
      if (e.kind === "activity" && e.payment) {
        const utxo = (await s.reader.escrowUtxos(e.payment.escrow).catch(() => [])).at(0);
        if (utxo) {
          const ref = outRefOf(utxo);
          dispatch({ type: "payment/add", payment: { txHash: ref.txHash, readId: e.payment.readId, escrow: e.payment.escrow, escrowRef: ref, status: "sent", submittedAt: now, ...(e.payment.walletId ? { walletId: e.payment.walletId } : {}) } });
          if (e.approval && e.walletId) dispatch({ type: "wallet/approve", id: e.walletId, approval: e.approval });
          dispatch({ type: "run/update", runId: run.runId, patch: { status: "done", txHash: ref.txHash } });
          dispatch({ type: "log", at: now, message: `charge recovered from the chain at ${toBech32(escrowAddress(s.reader.scriptHash, e.payment.escrow), 0)}` });
          continue;
        }
      }
      dispatch({ type: "run/update", runId: run.runId, patch: { status: "failed", error: "no result from the wallet" } });
    }
  }, [net, dispatch]);

  useEffect(() => {
    if (net.kind !== "ready") return;
    void reconcileRuns();
    const id = window.setInterval(() => void reconcileRuns(), MONITOR_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [net, reconcileRuns]);

  const value = useMemo<Session>(
    () => ({ net, scans, ...(toast ? { toast } : {}), ...(active ? { active } : {}), restoring, showToast, focusWallet, vault, opened, openSecret, unlock, adopt, refresh, refreshPayments, linkWallet, disconnect, lockAll, launch, dismissRun }),
    [net, scans, toast, active, restoring, showToast, focusWallet, vault, opened, openSecret, unlock, adopt, refresh, refreshPayments, linkWallet, disconnect, lockAll, launch, dismissRun],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside SessionProvider");
  return session;
}
