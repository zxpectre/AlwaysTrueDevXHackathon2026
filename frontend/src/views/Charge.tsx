// The merchant's screen, built for one charge after another: type a price,
// read the card (NFC or camera), it is checked (R-OFF-12), slide to charge
// and approve in GameChanger Wallet. The keypad is ready for the next sale
// right away; each payment is followed in the list until it is collected.
import { lovelaceOf, toBech32 } from "gcql";
import { useEffect, useState } from "react";

import { ada, formatAda, formatDateTime, formatTime, parseAda, shortAddress } from "../domain/money";
import { type CardPayload, paramsOf } from "../domain/payload";
import { track } from "../services/analytics";
import { chargeCard, collect, collectAll, PAY_TTL_SLOTS, refundAsMerchant } from "../services/ops";
import { checkCard, currentFees, netReceived, priceSplit, type RefusalReason } from "../services/terminal";
import { chargesOf, type MerchantPayment, type PaymentStatus } from "../state/model";
import { useSession } from "../state/session";
import { type Translate, useStore } from "../state/store";
import { readFeedback } from "../ui/effects";
import { Icon } from "../ui/Icon";
import { ActivityRow, Keypad, Sheet, SlideToConfirm, Timeline } from "../ui/widgets";
import { InProgress } from "./History";
import { CardReader } from "./Reader";

type Stage = { kind: "idle" } | { kind: "reading" } | { kind: "checking" } | { kind: "refused"; reason: RefusalReason } | { kind: "confirm"; card: CardPayload; readId: string };

const STEP: Record<PaymentStatus, number> = { sent: 0, confirming: 1, available: 2, collected: 3, refunded: 2, failed: 0 };

/** A card read before a price was typed (the scan button of the tab bar). */
export function ChargeScreen({ onConnect, card: scanned, onCardUsed }: { onConnect: () => void; card?: CardPayload; onCardUsed: () => void }) {
  const { t, state, lang } = useStore();
  const { net, launch, refreshPayments, showToast } = useSession();
  const [text, setText] = useState("");
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [releaseFee, setReleaseFee] = useState<bigint>();
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<string>();
  const [waiting, setWaiting] = useState<{ readId: string; amount: bigint }>();

  useEffect(() => {
    if (net.kind === "ready") setReleaseFee(currentFees(net.session).releaseFee);
  }, [net]);

  const price = parseAda(text);
  const split = price !== undefined && releaseFee !== undefined ? priceSplit(price, releaseFee) : undefined;
  const valid = split !== undefined && split.receive > 0n;
  const decimal = lang === "es" ? "," : ".";

  const accept = async (card: CardPayload) => {
    if (net.kind !== "ready" || !split) return;
    setStage({ kind: "checking" });
    const check = await checkCard(net.session, card, split.total);
    if (!check.ok) readFeedback("no", state.prefs.sounds);
    setStage(check.ok ? { kind: "confirm", card, readId: crypto.randomUUID() } : { kind: "refused", reason: check.reason });
  };

  const start = () => {
    if (!valid) return;
    if (!state.external) return onConnect();
    track("payment_started");
    if (scanned) {
      onCardUsed();
      return void accept(scanned);
    }
    setStage({ kind: "reading" });
  };

  /** Launch the charge; the keypad is cleared for the next sale at once. */
  const charge = async (card: CardPayload, readId: string) => {
    if (!split) return;
    setBusy(true);
    const started = await launch((s, ctx) => chargeCard(s, ctx, { params: paramsOf(card), link: card.link, amount: split.total, readId }), onConnect);
    setBusy(false);
    if (!started) return;
    setWaiting({ readId, amount: split.total });
    setText("");
    setStage({ kind: "idle" });
  };

  // Sent once the wallet reports its transaction (or the chain shows its escrow).
  const sent = waiting ? state.payments.find((p) => p.readId === waiting.readId) : undefined;
  useEffect(() => {
    if (!sent || !waiting) return;
    track("payment_completed");
    showToast(t("charge.sent", { amount: ada(waiting.amount, lang) }));
    setWaiting(undefined);
  }, [sent, waiting, showToast, t, lang]);

  // Available payments without a reported closing transaction (the chain decides those first).
  // The terminal's own charges (sends from the owner's cards are delivered from Cards).
  const charges = chargesOf(state);
  const collectable = charges.filter((p) => p.status === "available" && !p.closingTx);

  return (
    <section className="screen-merchant" aria-labelledby="charge-title">
      <div className="page-heading">
        <h1 id="charge-title">{t("charge.title")}</h1>
      </div>
      <div className="cashier-panel">
        <div className="amount-display" {...(text.length > 9 ? { "data-long": "" } : {})}>
          <output aria-live="polite">{text ? text.replace(".", decimal) : "0"}</output>
          <span>ADA</span>
        </div>
        <p className="cashier-line" aria-live="polite">
          {!state.external ? (
            <button type="button" className="text-button" onClick={onConnect}>
              {t("charge.connectFirst")}
            </button>
          ) : split && valid ? (
            // The service fee is always in sight: what the merchant receives once a price is typed.
            <span className={scanned ? "card-ready" : undefined}>
              {scanned ? <Icon name="circle-check" size={16} /> : null} {t("charge.receive", { amount: ada(split.receive, lang), fee: ada(split.fee, lang) })}
            </span>
          ) : split ? (
            <span className="danger-text">{t("charge.belowFee", { fee: ada(split.fee, lang) })}</span>
          ) : scanned ? (
            <span className="card-ready">
              <Icon name="circle-check" size={16} /> {t("charge.cardReady")}
            </span>
          ) : waiting ? (
            <span>
              <Icon name="loader-circle" size={14} className="spinner" /> {t("charge.waitingFor", { amount: ada(waiting.amount, lang) })}
            </span>
          ) : releaseFee !== undefined ? (
            t("charge.feeEach", { fee: ada(releaseFee, lang) })
          ) : null}
        </p>
        <div className="cashier-controls">
          <Keypad value={text} onChange={setText} decimal={decimal} />
          <div className="cashier-actions">
            <button type="button" className="secondary-button clean-button" disabled={!text} onClick={() => setText("")}>
              {t("charge.clear")}
            </button>
            <button type="button" className="primary-button charge-button" disabled={!valid || net.kind !== "ready"} onClick={start}>
              {valid ? t("charge.buttonAmount", { amount: formatAda(split!.total, lang) }) : t("charge.button")}
            </button>
          </div>
        </div>
      </div>

      <InProgress />
      <section className="activity-panel" aria-labelledby="payments-title">
        <div className="panel-heading row" style={{ justifyContent: "space-between" }}>
          <h2 id="payments-title">{t("charge.history")}</h2>
          {collectable.length > 1 ? (
            <button type="button" className="text-button" onClick={() => void launch((s, ctx) => collectAll(s, ctx, collectable), onConnect)}>
              {t("charge.collectAll", { count: collectable.length, amount: ada(collectable.reduce((s, p) => s + netReceived(p), 0n), lang) })}
            </button>
          ) : null}
        </div>
        {charges.length === 0 ? (
          <p className="empty-state">{t("activity.empty")}</p>
        ) : (
          <ul className="activity-list">
            {charges.slice(0, 20).map((p) => (
              <li key={p.txHash}>
                <ActivityRow
                  icon="arrow-down-left"
                  tone={p.status === "collected" ? "paid" : p.status === "refunded" ? "refunded" : "confirming"}
                  name={t("activity.type.charge")}
                  date={formatDateTime(p.submittedAt, lang)}
                  amount={ada(lovelaceOf(p.escrow.amount), lang)}
                  status={statusLabel(p, t, lang)}
                  onClick={() => setDetail(p.txHash)}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      {stage.kind === "reading" && split ? (
        <CardReader
          title={`${t("charge.title")} · ${formatAda(split.total, lang)} ADA`}
          onClose={() => setStage({ kind: "idle" })}
          onCard={(card) => {
            void accept(card);
          }}
        />
      ) : stage.kind === "checking" ? (
        <Sheet title={t("charge.title")} onClose={() => setStage({ kind: "idle" })}>
          <div className="reader">
            <Icon name="loader-circle" size={36} className="spinner" />
            <p className="reader-hint">{t("status.checking")}</p>
          </div>
        </Sheet>
      ) : stage.kind === "refused" ? (
        <Sheet title={t("charge.title")} onClose={() => setStage({ kind: "idle" })}>
          <p className="inline-message danger" role="alert">
            {t("charge.notAccepted", { reason: t(`charge.reason.${stage.reason}`) })}
          </p>
          <button type="button" className="primary-button wide" onClick={() => setStage({ kind: "reading" })}>
            {t("charge.readAnother")}
          </button>
        </Sheet>
      ) : stage.kind === "confirm" && split ? (
        <Sheet title={t("charge.title")} onClose={() => setStage({ kind: "idle" })}>
          <div className="detail-hero">
            <strong>
              {formatAda(split.total, lang)} <span>ADA</span>
            </strong>
            <p>{t("charge.receive", { amount: ada(split.receive, lang), fee: ada(split.fee, lang) })}</p>
            {net.kind === "ready" ? (
              // The escrow's credit window starts at the Pay's validity end, at most PAY_TTL_SLOTS from now.
              <p>{t("charge.availableBy", { time: formatTime(BigInt(Date.now()) + PAY_TTL_SLOTS * BigInt(net.session.slotTiming.slotLength) + stage.card.creditWindow, lang) })}</p>
            ) : null}
          </div>
          <SlideToConfirm label={t("charge.slide")} busy={busy} onConfirm={() => void charge(stage.card, stage.readId)} />
        </Sheet>
      ) : null}
      {detail ? <PaymentSheet txHash={detail} onClose={() => setDetail(undefined)} onConnect={onConnect} /> : null}
      {/* Keep the merchant's list fresh while this screen is open. */}
      <RefreshOnMount refresh={refreshPayments} />
    </section>
  );
}

function RefreshOnMount({ refresh }: { refresh: () => Promise<void> }) {
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return null;
}

function statusLabel(p: MerchantPayment, t: Translate, lang: string): string {
  // A settlement was sent and the network has not shown it yet.
  if (p.closingTx !== undefined && (p.status === "available" || p.status === "confirming")) return t("status.settling");
  if (p.status === "confirming") return t("status.available", { time: formatTime(p.escrow.creditUntil, lang) });
  if (p.status === "available") return t("status.availableNow");
  return t(`status.${p.status}`);
}

/** One payment: its timeline and the Collect / Refund actions. */
function PaymentSheet({ txHash, onClose, onConnect }: { txHash: string; onClose: () => void; onConnect: () => void }) {
  const { t, state, lang } = useStore();
  const { launch } = useSession();
  const [busy, setBusy] = useState(false);
  const p = state.payments.find((x) => x.txHash === txHash);
  if (!p) return null;
  // A merchant refund is signed by the key that charged; collecting can run from any wallet (it pays the address recorded in the payment).
  const merchant = p.escrow.merchantAddr.payment;
  const canRefund = merchant.type === "key" && merchant.hash === state.external?.paymentKeyHash;
  const final = p.status === "collected" || p.status === "refunded";
  // A closing transaction was reported: the chain decides before another one is offered.
  const closing = !final && p.closingTx !== undefined;
  const act = async (kind: "collect" | "refund") => {
    setBusy(true);
    await launch((s, ctx) => (kind === "collect" ? collect(s, ctx, p) : refundAsMerchant(s, ctx, p)), onConnect);
    setBusy(false);
  };
  return (
    <Sheet title={t("activity.type.charge")} onClose={onClose}>
      <div className="detail-hero">
        <strong>{ada(lovelaceOf(p.escrow.amount), lang)}</strong>
        <p>{final ? t(`status.${p.status}`) : p.status === "available" ? t("charge.ready") : t("charge.deliver")}</p>
      </div>
      {/* A refunded payment was never available to collect, so its timeline skips that step. */}
      <Timeline
        current={STEP[p.status]}
        steps={p.status === "refunded" ? [t("status.sent"), t("status.confirming"), t("status.refunded")] : [t("status.sent"), t("status.confirming"), t("status.available", { time: formatTime(p.escrow.creditUntil, lang) }), t("status.collected")]}
      />
      <dl className="detail-data">
        <div>
          <dt>{t("charge.youReceive")}</dt>
          <dd>{ada(netReceived(p), lang)}</dd>
        </div>
        <div>
          <dt>{t("charge.serviceFee")}</dt>
          <dd>{ada(p.escrow.releaseFee, lang)}</dd>
        </div>
        <div>
          <dt>{t("charge.paidTo")}</dt>
          <dd className="mono">{shortAddress(toBech32(p.escrow.merchantAddr, 0))}</dd>
        </div>
      </dl>
      {!final && !closing && !canRefund && p.status !== "available" ? <p className="inline-message">{t("charge.refundNeedsWallet")}</p> : null}
      {closing ? (
        <p className="inline-message" role="status">
          {t("charge.closing")}
        </p>
      ) : !final ? (
        <div className="wallet-actions">
          <button type="button" className="secondary-button" disabled={busy || p.status === "available" || !canRefund} onClick={() => void act("refund")}>
            {t("charge.refund")}
          </button>
          <button type="button" className="primary-button" disabled={busy || p.status !== "available"} onClick={() => void act("collect")}>
            {t("charge.collect")}
          </button>
        </div>
      ) : null}
    </Sheet>
  );
}
