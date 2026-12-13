// The runtime session (never persisted in clear): the network connection,
// the master secrets opened from the vault, the latest chain scans, the
// owner/merchant monitor and GameChanger Wallet runs. Wallets are linked to a
// role by the `connect` intent; every transaction is an intent the wallet
// builds, signs and submits. A run is persisted before the wallet opens and
// its result, an untrusted callback, is validated and correlated before
// anything is recorded; the chain monitor confirms what it reports.
import { escrowAddress, type HashChain, type Hex, type InstrumentParams, newScanCache, outRefOf, type ScanCache, toBech32 } from "gcql";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { MONITOR_INTERVAL_MS, networkIdOf, storagePrefix } from "../config";
import { ada, formatTime } from "../domain/money";
import { KeyValueDb } from "../domain/storage";
import { walletChainAsync } from "../domain/secret";
import { afterFailure, isLocked, type Lockout, NO_LOCKOUT, openWithPasscode, openWithPrf, type SealedSecret, evaluatePrf } from "../domain/vault";
import type { PlanContext } from "../gc/plan";
import { checkResult, type GcRun, pendingRun, type Role } from "../gc/returns";
import { decodeResult, handOver, intentUrl, listenForResults, returnUrl, takeResult } from "../gc/transport";
import { confirmedActivity, dueNotices, paymentChanges, scanWallet, type WalletScan } from "../services/monitor";
import { type NetworkSession, openNetwork, ServiceUnavailable } from "../services/network";
import { baseParams, connectWallet, type Prepared, userError } from "../services/ops";
import type { CardWallet } from "./model";
import { useStore } from "./store";

export type { Role };
export type NetStatus = { kind: "loading" } | { kind: "ready"; session: NetworkSession } | { kind: "unavailable"; reason: string } | { kind: "offline" };

/** An opened wallet: its secret-derived chain, base parameters and what its scans keep. */
export type OpenWallet = { readonly chain: HashChain; readonly base: InstrumentParams; readonly cache: ScanCache };

/** The run being launched: its wallet URL lives only in memory (it carries the intent's arguments). */
export type ActiveLaunch = { readonly runId: string; readonly url: string };

/** An unanswered run is reconciled against the chain this long after it expires. */
const RUN_GRACE_MS = 5 * 60_000;

type Session = {
  readonly net: NetStatus;
  readonly scans: Readonly<Record<string, WalletScan>>;
  readonly toast?: string;
  /** The run waiting for the user to open GameChanger Wallet, or for its result. */
  readonly active?: ActiveLaunch;
  /** This tab only received a result for another GC Card tab: it can be closed. */
  readonly handedOver: boolean;
  showToast(message: string): void;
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
  /** Link GameChanger Wallet to `roles` (the `connect` intent). */
  linkWallet(roles: readonly Role[]): Promise<GcRun | undefined>;
  /**
   * Prepare an action for the wallet linked to `role` and persist its run;
   * the launch sheet then opens GameChanger Wallet. Without a linked wallet,
   * `onNoWallet` runs (default: a "connect your wallet" message). Errors are
   * reported in one line.
   */
  launch(role: Role, prepare: (s: NetworkSession, ctx: PlanContext) => Prepared | Promise<Prepared>, onNoWallet?: () => void): Promise<GcRun | undefined>;
  /** Stop waiting for a run (the chain still decides whether its transaction landed). */
  dismissRun(runId: string): void;
};

const SessionContext = createContext<Session | undefined>(undefined);

export function SessionProvider({ children }: { children: ReactNode }) {
  const { config, state, dispatch, t, lang } = useStore();
  const [net, setNet] = useState<NetStatus>({ kind: "loading" });
  const [active, setActive] = useState<ActiveLaunch>();
  const [handedOver, setHandedOver] = useState(false);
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

  const report = useCallback(
    (what: string, error: unknown) => {
      showToast(t(userError(error)));
      dispatch({ type: "log", at: Date.now(), message: `${what}: ${error instanceof Error ? error.message : String(error)}` });
    },
    [showToast, t, dispatch],
  );

  /** Persist the run, then keep its wallet URL in memory for the launch sheet. */
  const start = useCallback(
    async (prepared: Prepared, runId: string, wallet: string | undefined): Promise<GcRun | undefined> => {
      const now = Date.now();
      const pending = pendingRun(stateRef.current.runs, prepared.key, now);
      if (pending) {
        showToast(t("gc.pending"));
        if (active?.runId !== pending.runId) setActive(undefined);
        return undefined;
      }
      const url = await intentUrl(prepared.script, returnUrl());
      const run: GcRun = { runId, intent: prepared.intent, key: prepared.key, ...(wallet ? { wallet } : {}), createdAt: now, expiresAt: prepared.expiresAt, status: "launched", effect: prepared.effect };
      dispatch({ type: "run/add", run });
      setActive({ runId, url });
      return run;
    },
    [active, dispatch, showToast, t],
  );

  const linkWallet = useCallback<Session["linkWallet"]>(
    async (roles) => {
      const runId = crypto.randomUUID();
      try {
        return await start(connectWallet(runId, roles, Date.now()), runId, undefined);
      } catch (error) {
        report("connect", error);
        return undefined;
      }
    },
    [start, report],
  );

  const launch = useCallback<Session["launch"]>(
    async (role, prepare, onNoWallet) => {
      if (net.kind !== "ready") {
        showToast(t("service.offline"));
        return undefined;
      }
      const wallet = stateRef.current[role];
      if (!wallet) {
        if (onNoWallet) onNoWallet();
        else showToast(t("connect.title"));
        return undefined;
      }
      const runId = crypto.randomUUID();
      const s = net.session;
      try {
        const prepared = await prepare(s, { gc: s.gc, timing: s.slotTiming, now: BigInt(Date.now()), wallet: wallet.address, runId });
        return await start(prepared, runId, wallet.address);
      } catch (error) {
        report(role, error);
        return undefined;
      }
    },
    [net, start, report, showToast, t],
  );

  const dismissRun = useCallback(
    (runId: string) => {
      const run = stateRef.current.runs.find((r) => r.runId === runId);
      if (run?.status === "launched") dispatch({ type: "run/update", runId, patch: { status: "dismissed" } });
      setActive((a) => (a?.runId === runId ? undefined : a));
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
          if (run.effect.kind === "connect") for (const role of run.effect.roles) dispatch({ type: "linked", role, wallet: { address: verdict.address, paymentKeyHash: verdict.paymentKeyHash, connectedAt: at } });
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
        case "submitted": {
          const { run, txHash } = verdict;
          dispatch({ type: "run/update", runId: run.runId, patch: { status: "done", txHash } });
          const e = run.effect;
          if (e.kind === "activity") {
            dispatch({ type: "activity/add", activity: { txHash, type: e.type, amount: e.amount, at, status: "submitted", ...(e.walletId ? { walletId: e.walletId } : {}), ...(e.card ? { card: e.card } : {}) } });
            if (e.payment) dispatch({ type: "payment/add", payment: { txHash, readId: e.payment.readId, escrow: e.payment.escrow, escrowRef: { txHash, outputIndex: verdict.indexMap.protocol! }, status: "sent", submittedAt: at } });
            // The payment is closed when the chain shows it; until then it only records the closing transaction.
            if (e.closes) dispatch({ type: "payment/update", txHash: e.closes, patch: { closingTx: txHash } });
          }
          showToast(t("status.submitted"));
          break;
        }
      }
      setActive((a) => (a?.runId === verdict.run.runId ? undefined : a));
      return true;
    },
    [dispatch, report, showToast, t],
  );

  // A result in this page's URL: hand it to the GC Card tab that launched the
  // run (this tab then closes), or apply it here. Then listen for results
  // that land in other tabs.
  const applyRef = useRef(applyResult);
  applyRef.current = applyResult;
  useEffect(() => {
    let stop = () => undefined as void;
    let cancelled = false;
    void (async () => {
      const raw = takeResult();
      if (raw !== undefined) {
        if (await handOver(raw)) {
          setHandedOver(true);
          window.close();
          return;
        }
        await applyRef.current(raw, true);
      }
      if (!cancelled) stop = listenForResults((r) => applyRef.current(r, false));
    })();
    return () => {
      cancelled = true;
      stop();
    };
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
      if (e.kind === "activity" && e.payment) {
        const utxo = (await s.reader.escrowUtxos(e.payment.escrow).catch(() => [])).at(0);
        if (utxo) {
          const ref = outRefOf(utxo);
          dispatch({ type: "payment/add", payment: { txHash: ref.txHash, readId: e.payment.readId, escrow: e.payment.escrow, escrowRef: ref, status: "sent", submittedAt: now } });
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
    () => ({ net, scans, ...(toast ? { toast } : {}), ...(active ? { active } : {}), handedOver, showToast, vault, opened, openSecret, unlock, adopt, refresh, refreshPayments, linkWallet, launch, dismissRun }),
    [net, scans, toast, active, handedOver, showToast, vault, opened, openSecret, unlock, adopt, refresh, refreshPayments, linkWallet, launch, dismissRun],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside SessionProvider");
  return session;
}
