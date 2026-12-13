// Activity (latest operations) and History (filters, progressive loading,
// detail with explorer link and technical details).
import { useState } from "react";

import { explorerTxUrl, HISTORY_PAGE } from "../config";
import { ada, formatDateTime } from "../domain/money";
import type { Activity } from "../state/model";
import { useStore } from "../state/store";
import { Icon, type IconName } from "../ui/Icon";
import { ActivityRow, type RowTone, Segmented, Sheet } from "../ui/widgets";

const ICON: Record<Activity["type"], IconName> = { payment: "arrow-up-right", charge: "arrow-down-left", refund: "rotate-ccw-clock", recover: "rotate-ccw-clock", fund: "plus", collect: "download" };
const TONE: Record<Activity["status"], RowTone> = { submitted: "confirming", confirmed: "paid", failed: "refunded" };

function useRow() {
  const { t, lang } = useStore();
  return (a: Activity) => ({
    icon: ICON[a.type],
    tone: TONE[a.status],
    name: t(`activity.type.${a.type}`) + (a.card ? ` · ${t("activity.card", { n: a.card })}` : ""),
    date: formatDateTime(a.at, lang),
    amount: ada(a.amount, lang),
    status: t(`status.${a.status}`),
  });
}

export function ActivityPanel({ walletId, limit, onSeeAll }: { walletId?: string; limit: number; onSeeAll: () => void }) {
  const { t, state } = useStore();
  const row = useRow();
  const [detail, setDetail] = useState<Activity>();
  const items = state.activity.filter((a) => !walletId || a.walletId === walletId || a.type === "charge" || a.type === "collect").slice(0, limit);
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

type Filter = "all" | "pending" | "done";

export function HistorySheet({ onClose }: { onClose: () => void }) {
  const { t, state } = useStore();
  const row = useRow();
  const [filter, setFilter] = useState<Filter>("all");
  const [shown, setShown] = useState(HISTORY_PAGE);
  const [detail, setDetail] = useState<Activity>();
  const items = state.activity.filter((a) => filter === "all" || (filter === "pending" ? a.status === "submitted" : a.status !== "submitted"));
  return (
    <Sheet title={t("activity.history")} onClose={onClose}>
      <Segmented
        label={t("activity.history")}
        value={filter}
        onChange={(f) => (setFilter(f), setShown(HISTORY_PAGE))}
        options={[
          { value: "all", label: t("activity.filter.all") },
          { value: "pending", label: t("activity.filter.pending") },
          { value: "done", label: t("activity.filter.done") },
        ]}
      />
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

function ActivityDetail({ activity, onClose }: { activity: Activity; onClose: () => void }) {
  const { t, lang, config } = useStore();
  const row = useRow()(activity);
  return (
    <Sheet title={row.name} onClose={onClose}>
      <div className="detail-hero">
        <span className={`operation-icon ${activity.status === "confirmed" ? "success" : ""}`}>
          <Icon name={row.icon} />
        </span>
        <strong>{ada(activity.amount, lang)}</strong>
        <p>{row.status}</p>
      </div>
      <dl className="detail-data">
        <div>
          <dt>{t("activity.title")}</dt>
          <dd>{row.date}</dd>
        </div>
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
        <p className="mono">tx {activity.txHash}</p>
      </details>
    </Sheet>
  );
}
