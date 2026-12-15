// What is in progress, Activity (latest operations) and History (filters,
// progressive loading, detail with timeline, explorer link and technical
// details).
import { escrowAddress, lovelaceOf, toBech32, type TrackedPay, txTime } from "gcql";
import { useEffect, useState } from "react";

import { ACTIVITY_LOST_MS, explorerTxUrl, HISTORY_PAGE } from "../config";
import { formatDateTime, formatTime } from "../domain/money";
import { type Activity, type ActivityType, waitingRuns } from "../state/model";
import { useSession } from "../state/session";
import { useMoney, useStore } from "../state/store";
import { runLabel, runWallet } from "../gc/returns";
import { Icon, type IconName } from "../ui/Icon";
import { ActivityRow, type RowTone, Segmented, Sheet, Timeline } from "../ui/widgets";

const ICON: Record<Activity["type"], IconName> = { payment: "arrow-up-right", charge: "arrow-down-left", refund: "rotate-ccw-clock", recover: "atom", fund: "plus", collect: "download" };
const TONE: Record<Activity["status"], RowTone> = { submitted: "confirming", confirmed: "paid", failed: "refunded" };
/** Owner operations are listed per wallet; merchant ones on the Charge screen. */
const MERCHANT: readonly ActivityType[] = ["charge", "collect"];
/** A not-completed transaction stays in "In progress" this long, so the user sees it. */
const SHOW_FAILED_MS = 30 * 60_000;

/** A row of Activity: a transaction of this device, or a payment the network shows for one of the owner's cards. */
type Item = Activity & { readonly pay?: TrackedPay };

const PAY_TONE: Record<TrackedPay["outcome"], RowTone> = { open: "confirming", unknown: "confirming", released: "paid", refunded: "refunded" };

function useRow() {
  const { t, lang } = useStore();
  const money = useMoney();
  return (a: Item) => ({
    icon: ICON[a.type],
    tone: a.pay ? PAY_TONE[a.pay.outcome] : TONE[a.status],
    // In a card wallet, a release is the delivery of the owner's own send, not a collected sale.
    name: t(a.type === "collect" && a.walletId ? "activity.type.deliver" : `activity.type.${a.type}`) + (a.card ? ` · ${t("activity.card", { n: a.card })}` : ""),
    date: formatDateTime(a.at, lang),
    amount: money(a.amount),
    status: a.pay
      ? a.pay.outcome === "released"
        ? t("status.collected")
        : a.pay.outcome === "refunded"
          ? t("status.refunded")
          : t("status.available", { time: formatTime(a.pay.escrow.creditUntil, lang) })
      : t(`status.${a.status}`),
  });
}

/**
 * The owner's activity: this device's transactions plus every payment the
 * network shows from the wallet's cards (made at a shop, so never recorded
 * here). A payment is dated by its block; until that is read, by the end of
 * its validity range, never later than now.
 */
function useItems(walletId: string | undefined): Item[] {
  const { state } = useStore();
  const { scans, net } = useSession();
  const [times, setTimes] = useState<ReadonlyMap<string, number>>(new Map());
  const payHashes = Object.values(scans).flatMap((scan) => scan.cards.flatMap((c) => (c.pay ? [c.pay.txHash] : [])));
  const missing = payHashes.filter((h) => !times.has(h)).join(",");
  useEffect(() => {
    if (net.kind !== "ready" || !missing) return;
    let live = true;
    const hashes = missing.split(",");
    void Promise.all(hashes.map((h) => txTime(net.session.provider, h).catch(() => undefined))).then((found) => {
      if (!live) return;
      setTimes((old) => {
        const next = new Map(old);
        hashes.forEach((h, i) => found[i] !== undefined && next.set(h, found[i]!));
        return next;
      });
    });
    return () => {
      live = false;
    };
  }, [net, missing]);
  const now = Date.now();
  const own: Item[] = state.activity.filter((a) => belongs(a, walletId));
  const known = new Set(own.map((a) => a.txHash));
  const wallets = state.wallets.filter((w) => (walletId ? w.id === walletId : true));
  const pays: Item[] = wallets.flatMap((w) =>
    (scans[w.id]?.cards ?? []).flatMap((c) =>
      c.pay && !known.has(c.pay.txHash)
        ? [{ txHash: c.pay.txHash, type: "payment" as const, amount: lovelaceOf(c.pay.escrow.amount), at: times.get(c.pay.txHash) ?? Math.min(Number(c.pay.escrow.cancelUntil - w.cancelWindow), now), status: "confirmed" as const, walletId: w.id, card: c.number, counterparty: toBech32(c.pay.escrow.merchantAddr, 0), pay: c.pay }]
        : [],
    ),
  );
  return [...own, ...pays].sort((a, b) => b.at - a.at);
}

const belongs = (a: Activity, walletId: string | undefined): boolean => (walletId ? a.walletId === walletId : MERCHANT.includes(a.type) || a.walletId === undefined);

/**
 * What is happening now: actions waiting for GameChanger Wallet, transactions
 * the network has not confirmed yet, and the ones that did not complete. A
 * wallet's result is never shown as confirmed: only the network confirms.
 */
export function InProgress({ walletId }: { walletId?: string }) {
  const { t, state } = useStore();
  const money = useMoney();
  const { active, dismissRun } = useSession();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);
  const runs = waitingRuns(state, now).filter((r) => r.runId !== active?.runId && (r.effect.kind === "activity" || r.effect.kind === "batch") && runWallet(r.effect) === walletId);
  const items = state.activity.filter((a) => belongs(a, walletId) && (a.status === "submitted" || (a.status === "failed" && now - a.at < SHOW_FAILED_MS)));
  if (runs.length === 0 && items.length === 0) return null;
  return (
    <ul className="in-progress" aria-label={t("progress.title")}>
      {runs.map((r) => (
        <li key={r.runId} className="inline-message" role="status">
          <Icon name="wallet" size={16} />
          <span className="grow">
            <strong>{t(`gc.intent.${runLabel(r)}`)}</strong>
            <br />
            {t("progress.wallet")}
          </span>
          {/* A run whose wallet window is gone (a blocked popup, a reload) must not block its action until it expires. */}
          <button type="button" className="text-button" onClick={() => dismissRun(r.runId)}>
            {t("gc.stop")}
          </button>
        </li>
      ))}
      {items.map((a) => (
        <li key={a.txHash} className={`inline-message ${a.status === "failed" ? "danger" : ""}`} role="status">
          <Icon name={a.status === "failed" ? "triangle-exclamation-point" : "loader-circle"} size={16} {...(a.status === "submitted" ? { className: "spinner" } : {})} />
          <span className="grow">
            <strong>
              {t(`activity.type.${a.type}`)} · {money(a.amount)}
              {a.card ? ` · ${t("activity.card", { n: a.card })}` : ""}
            </strong>
            <br />
            {a.status === "failed" ? t("progress.failed") : now - a.at > ACTIVITY_LOST_MS / 2 ? t("progress.slow") : t("progress.network")}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ActivityPanel({ walletId, limit, onSeeAll }: { walletId?: string; limit: number; onSeeAll: () => void }) {
  const { t } = useStore();
  const row = useRow();
  const [detail, setDetail] = useState<Item>();
  const items = useItems(walletId).slice(0, limit);
  return (
    <section className="activity-panel" aria-labelledby="activity-title">
      <div className="panel-heading row" style={{ justifyContent: "space-between" }}>
        <h2 id="activity-title">{t("activity.title")}</h2>
        <button type="button" className="text-button" onClick={onSeeAll}>
          {t("common.seeAll")} <Icon name="arrow-right" size={16} />
        </button>
      </div>
      {items.length === 0 ? (
        <div className="empty-state">
          <span className="operation-icon">
            <Icon name="receipt-text" />
          </span>
          <p className="empty-title">{t("activity.empty")}</p>
        </div>
      ) : (
        <ul className="activity-list">
          {items.map((a) => (
            <li key={a.txHash}>
              <ActivityRow {...row(a)} onClick={() => setDetail(a)} />
            </li>
          ))}
        </ul>
      )}
      {detail ? <ActivityDetail activity={detail} onClose={() => setDetail(undefined)} /> : null}
    </section>
  );
}

type StatusFilter = "all" | "pending" | "done";
type TypeFilter = "all" | ActivityType;
const TYPES: readonly ActivityType[] = ["fund", "payment", "refund", "recover", "charge", "collect"];

export function HistorySheet({ onClose }: { onClose: () => void }) {
  const { t } = useStore();
  const row = useRow();
  const [status, setStatus] = useState<StatusFilter>("all");
  const [type, setType] = useState<TypeFilter>("all");
  const [shown, setShown] = useState(HISTORY_PAGE);
  const [detail, setDetail] = useState<Item>();
  const pending = (a: Item) => (a.pay ? a.pay.outcome === "open" || a.pay.outcome === "unknown" : a.status === "submitted");
  const items = useItems(undefined).filter((a) => (type === "all" || a.type === type) && (status === "all" || (status === "pending" ? pending(a) : !pending(a))));
  return (
    <Sheet title={t("activity.history")} onClose={onClose}>
      <Segmented
        label={t("activity.history")}
        value={status}
        onChange={(f) => (setStatus(f), setShown(HISTORY_PAGE))}
        options={[
          { value: "all", label: t("activity.filter.all") },
          { value: "pending", label: t("activity.filter.pending") },
          { value: "done", label: t("activity.filter.done") },
        ]}
      />
      <label className="setting-row" style={{ marginTop: 10 }}>
        <span>{t("activity.filter.type")}</span>
        <select className="field" style={{ maxWidth: 180 }} value={type} onChange={(e) => (setType(e.target.value as TypeFilter), setShown(HISTORY_PAGE))}>
          <option value="all">{t("activity.filter.all")}</option>
          {TYPES.map((k) => (
            <option key={k} value={k}>
              {t(`activity.type.${k}`)}
            </option>
          ))}
        </select>
      </label>
      {items.length === 0 ? (
        <p className="empty-state">{t("activity.empty")}</p>
      ) : (
        <ul className="activity-list" style={{ marginTop: 10 }}>
          {items.slice(0, shown).map((a) => (
            <li key={a.txHash}>
              <ActivityRow {...row(a)} onClick={() => setDetail(a)} />
            </li>
          ))}
        </ul>
      )}
      {items.length > shown ? (
        <button type="button" className="secondary-button" style={{ width: "100%", marginTop: 10 }} onClick={() => setShown(shown + HISTORY_PAGE)}>
          {t("activity.more")}
        </button>
      ) : null}
      {detail ? <ActivityDetail activity={detail} onClose={() => setDetail(undefined)} /> : null}
    </Sheet>
  );
}

function ActivityDetail({ activity, onClose }: { activity: Item; onClose: () => void }) {
  const { t, config, state } = useStore();
  const row = useRow()(activity);
  const wallet = activity.walletId ? state.wallets.find((w) => w.id === activity.walletId) : undefined;
  const { lang } = useStore();
  const { net } = useSession();
  const scriptHash = net.kind === "ready" ? net.session.reader.scriptHash : undefined;
  const pay = activity.pay;
  const steps = pay
    ? [t("activity.type.payment"), t("confirm.freeUntil") + " " + formatTime(pay.escrow.cancelUntil, lang), pay.outcome === "refunded" ? t("status.refunded") : t("status.available", { time: formatTime(pay.escrow.creditUntil, lang) }), ...(pay.outcome === "refunded" ? [] : [t("status.collected")])]
    : [t("status.submitted"), activity.status === "failed" ? t("status.failed") : t("status.confirmed")];
  const now = BigInt(Date.now());
  const step = pay ? (pay.outcome === "released" ? 4 : pay.outcome === "refunded" ? 3 : now >= pay.escrow.creditUntil ? 3 : now >= pay.escrow.cancelUntil ? 2 : 1) : activity.status === "submitted" ? 1 : 2;
  return (
    <Sheet title={row.name} onClose={onClose}>
      <div className="detail-hero">
        <span className={`operation-icon ${activity.status === "confirmed" ? "success" : ""}`}>
          <Icon name={row.icon} />
        </span>
        <strong>{row.amount}</strong>
        <p>{row.status}</p>
      </div>
      <Timeline steps={steps} current={step} />
      {activity.status === "failed" ? <p className="inline-message danger">{t("progress.failed")}</p> : null}
      <dl className="detail-data">
        <div>
          <dt>{t("activity.date")}</dt>
          <dd>{row.date}</dd>
        </div>
        {wallet ? (
          <div>
            <dt>{t("wallets.name")}</dt>
            <dd>{wallet.name}</dd>
          </div>
        ) : null}
        {activity.counterparty ? (
          <div>
            <dt>{t("activity.merchant", { address: "" })}</dt>
            <dd className="mono">{activity.counterparty}</dd>
          </div>
        ) : null}
      </dl>
      <a className="secondary-button" style={{ width: "100%" }} href={explorerTxUrl(config, activity.txHash)} target="_blank" rel="noreferrer">
        <Icon name="arrow-up-right" /> {t("activity.explorer")}
      </a>
      <details className="more-options">
        <summary>{t("activity.details")}</summary>
        <p className="mono" style={{ wordBreak: "break-all" }}>
          tx {activity.txHash}
          {pay && scriptHash ? (
            <>
              <br />
              escrow {toBech32(escrowAddress(scriptHash, pay.escrow), 0)}
              <br />
              cancelUntil {formatDateTime(pay.escrow.cancelUntil, lang)} · creditUntil {formatDateTime(pay.escrow.creditUntil, lang)}
            </>
          ) : null}
          {activity.card ? (
            <>
              <br />
              position {activity.card - 1}
            </>
          ) : null}
        </p>
      </details>
    </Sheet>
  );
}
