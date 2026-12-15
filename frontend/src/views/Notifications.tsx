// The owner's notifications (the bell): every payment and send from a card,
// refund reminders, and what needs the owner now — a send whose destination
// card was used since (R-OFF-18) and value that reached a used card. Nothing
// is refunded or moved automatically: each notification opens its card,
// where the owner acts.
import { useEffect } from "react";

import { formatDateTime } from "../domain/money";
import { type Notice, noticeText } from "../state/model";
import { useStore } from "../state/store";
import { Icon, type IconName } from "../ui/Icon";
import { Sheet } from "../ui/widgets";

const ICON: Record<Notice["kind"], IconName> = { paid: "receipt-text", sent: "send", reminder: "rotate-ccw-clock", "destination-burned": "triangle-exclamation-point", "value-at-burned": "life-buoy" };
const URGENT: ReadonlySet<Notice["kind"]> = new Set(["destination-burned", "value-at-burned", "reminder"]);

/** The bell: opens the notifications, with the number of unread ones. */
export function NotificationBell({ onOpen }: { onOpen: () => void }) {
  const { t, state } = useStore();
  const unread = state.inbox.filter((n) => !n.read).length;
  return (
    <button type="button" className="icon-button bell" aria-label={unread > 0 ? t("notifications.open", { n: unread }) : t("notifications.title")} onClick={onOpen}>
      <Icon name="bell" />
      {unread > 0 ? (
        <span className="bell-count" aria-hidden="true">
          {unread > 9 ? "9+" : unread}
        </span>
      ) : null}
    </button>
  );
}

/** The notifications, newest first; opening them marks them read. `onCard` shows a card of a wallet. */
export function NotificationsSheet({ onClose, onCard }: { onClose: () => void; onCard: (walletId: string, card: number) => void }) {
  const { t, state, dispatch, lang } = useStore();
  useEffect(() => {
    dispatch({ type: "inbox/read" });
  }, [dispatch]);
  const names = new Map(state.wallets.map((w) => [w.id, w.name]));
  return (
    <Sheet title={t("notifications.title")} onClose={onClose}>
      {state.inbox.length === 0 ? (
        <p className="inline-message">{t("notifications.empty")}</p>
      ) : (
        <div className="stack">
          <div className="action-list">
            {state.inbox.map((n) => {
              const wallet = names.get(n.walletId);
              return (
                <button key={n.key} type="button" className="action-row notice-row" data-tone={URGENT.has(n.kind) ? "danger" : undefined} disabled={wallet === undefined} aria-label={`${noticeText(t, lang, n)} · ${t("notifications.act", { n: n.card })}`} onClick={() => onCard(n.walletId, n.card)}>
                  <span className="operation-icon">
                    <Icon name={ICON[n.kind]} size={18} />
                  </span>
                  <span className="grow">
                    <strong>{noticeText(t, lang, n)}</strong>
                    <small>
                      {wallet ? `${wallet} · ` : ""}
                      {formatDateTime(n.at, lang)}
                    </small>
                  </span>
                  <Icon name="chevron-right" size={18} className="row-chevron" />
                </button>
              );
            })}
          </div>
          <button type="button" className="text-button" onClick={() => dispatch({ type: "inbox/clear" })}>
            {t("notifications.clear")}
          </button>
        </div>
      )}
    </Sheet>
  );
}
