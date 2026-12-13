// The merchant's screen: type a price, read a card (NFC or QR), check it
// (R-OFF-12), slide to charge, then follow the payment until it is collected.
import { lovelaceOf } from "gcql";
import { useEffect, useRef, useState } from "react";

import { MAX_ACCEPTED_CREDIT_WINDOW } from "../config";
import { ada, formatAda, formatDateTime, formatTime, parseAda, shortAddress } from "../domain/money";
import { type CardPayload, paramsOf, payloadFromFragment, payloadFromQr } from "../domain/payload";
import { track } from "../services/analytics";
import { hasNfc, readTag } from "../services/nfc";
import { chargeCard, collect, refundAsMerchant } from "../services/ops";
import { decodeFrame } from "../services/qr";
import { chargeAmount, checkCard, currentFees, netReceived, priceSplit, type RefusalReason } from "../services/terminal";
import type { MerchantPayment, PaymentStatus } from "../state/model";
import { useSession } from "../state/session";
import { type Translate, useStore } from "../state/store";
import { Icon } from "../ui/Icon";
import { ActivityRow, Keypad, Sheet, SlideToConfirm, Timeline } from "../ui/widgets";

type Stage = { kind: "idle" } | { kind: "reading" } | { kind: "scanning" } | { kind: "checking" } | { kind: "refused"; reason: RefusalReason } | { kind: "confirm"; card: CardPayload; readId: string } | { kind: "sent"; txHash: string };

const STEP: Record<PaymentStatus, number> = { sent: 0, confirming: 1, available: 2, collected: 3, refunded: 2, failed: 0 };

export function ChargeScreen({ onConnect }: { onConnect: () => void }) {
  const { t, state, lang, dispatch } = useStore();
  const { net, walletFor, runTx, refreshPayments } = useSession();
  const [text, setText] = useState("");
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [releaseFee, setReleaseFee] = useState<bigint>();
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<string>();
  const abort = useRef<AbortController>();
  const preset = useRef<CardPayload | undefined>(payloadFromFragment(location.hash));

  useEffect(() => {
    if (net.kind === "ready") void currentFees(net.session).then((f) => setReleaseFee(f.releaseFee)).catch(() => undefined);
  }, [net]);
  useEffect(() => () => abort.current?.abort(), []);

  const price = parseAda(text);
  const split = price !== undefined && releaseFee !== undefined ? priceSplit(price, releaseFee, state.prefs.serviceFee) : undefined;
  const valid = split !== undefined && split.receive > 0n;
  const decimal = lang === "es" ? "," : ".";

  const accept = async (card: CardPayload) => {
    if (net.kind !== "ready" || !split) return;
    setStage({ kind: "checking" });
    const check = await checkCard(net.session, card, split.total);
    setStage(check.ok ? { kind: "confirm", card, readId: crypto.randomUUID() } : { kind: "refused", reason: check.reason });
  };

  const start = async () => {
    if (!valid) return;
    if (!(await walletFor("payout"))) return onConnect();
    track("payment_started");
    if (preset.current) {
      const card = preset.current;
      preset.current = undefined;
      history.replaceState(null, "", location.pathname + location.search);
      return accept(card);
    }
    if (!hasNfc()) return setStage({ kind: "scanning" });
    setStage({ kind: "reading" });
    abort.current = new AbortController();
    try {
      const tag = await readTag(abort.current.signal);
      if (tag.card) await accept(tag.card);
      else setStage({ kind: "refused", reason: "unread" });
    } catch {
      if (!abort.current.signal.aborted) setStage({ kind: "refused", reason: "unread" });
    }
  };

  const charge = async (card: CardPayload, readId: string) => {
    if (!split) return;
    setBusy(true);
    let result: Awaited<ReturnType<typeof chargeCard>> | undefined;
    const txHash = await runTx(
      { role: "payout", type: "charge", amount: split.total },
      async (s, wallet) => {
        result = await chargeCard(s, wallet, { params: paramsOf(card), link: card.link, amount: chargeAmount(split.total), policy: { maxCreditWindow: MAX_ACCEPTED_CREDIT_WINDOW, minLovelace: split.total } });
        return result.txHash;
      },
      onConnect,
    );
    setBusy(false);
    if (txHash && result) {
      dispatch({ type: "payment/add", payment: { txHash, readId, escrow: result.escrow, escrowRef: result.escrowRef, status: "sent", submittedAt: Date.now() } });
      track("payment_completed");
      setText("");
      setStage({ kind: "sent", txHash });
    }
  };

  const available = state.payments.filter((p) => p.status === "available");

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
        {split && valid ? (
          <p className="muted" style={{ textAlign: "center", fontSize: ".83rem" }}>
            {t("charge.receive", { amount: ada(split.receive, lang), fee: ada(split.fee, lang) })}
          </p>
        ) : null}
        {state.payout ? (
          <p className="muted" style={{ textAlign: "center", fontSize: ".75rem" }}>
            {t("charge.payout", { address: shortAddress(state.payout.address) })}
          </p>
        ) : (
          <p className="cashier-error">{t("charge.connectFirst")}</p>
        )}
        <div className="cashier-controls">
          <Keypad value={text} onChange={setText} decimal={decimal} />
          <div className="cashier-actions">
            <button type="button" className="secondary-button scan-button" aria-label={t("charge.scan")} disabled={!valid} onClick={() => valid && setStage({ kind: "scanning" })}>
              <Icon name="scan-qr-code" />
            </button>
            <button type="button" className="secondary-button clean-button" onClick={() => setText("")}>
              {t("common.cancel")}
            </button>
            <button type="button" className="primary-button charge-button" disabled={!valid || net.kind !== "ready"} onClick={() => void start()}>
              {t("charge.button")}
            </button>
          </div>
        </div>
      </div>

      <section className="activity-panel" aria-labelledby="payments-title">
        <div className="panel-heading row" style={{ justifyContent: "space-between" }}>
          <h2 id="payments-title">{t("charge.history")}</h2>
          {available.length > 1 ? (
            <button
              type="button"
              className="text-button"
              onClick={async () => {
                for (const p of available) {
                  const tx = await runTx({ role: "payout", type: "collect", amount: netReceived(p) }, (s, wallet) => collect(s, wallet, p.escrow), onConnect);
                  if (tx) dispatch({ type: "payment/update", txHash: p.txHash, patch: { status: "collected", closingTx: tx } });
                }
              }}
            >
              {t("charge.collectAll", { count: available.length, amount: ada(available.reduce((s, p) => s + netReceived(p), 0n), lang) })}
            </button>
          ) : null}
        </div>
        {state.payments.length === 0 ? (
          <p className="empty-state">{t("activity.empty")}</p>
        ) : (
          <ul className="activity-list">
            {state.payments.slice(0, 20).map((p) => (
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

      {stage.kind === "reading" || stage.kind === "checking" ? (
        <Sheet title={t("charge.title")} onClose={() => (abort.current?.abort(), setStage({ kind: "idle" }))}>
          <div className="prepare-feedback">
            <Icon name={stage.kind === "reading" ? "nfc" : "loader-circle"} size={28} className={stage.kind === "checking" ? "spinner" : undefined} />
            <div>
              <strong>{stage.kind === "reading" ? t("charge.hold") : t("status.checking")}</strong>
            </div>
          </div>
          <button type="button" className="secondary-button" style={{ width: "100%" }} onClick={() => (abort.current?.abort(), setStage({ kind: "scanning" }))}>
            <Icon name="scan-qr-code" /> {t("charge.scan")}
          </button>
        </Sheet>
      ) : stage.kind === "scanning" ? (
        <ScanSheet onClose={() => setStage({ kind: "idle" })} onCard={(c) => void accept(c)} />
      ) : stage.kind === "refused" ? (
        <Sheet title={t("charge.title")} onClose={() => setStage({ kind: "idle" })}>
          <p className="inline-message danger" role="alert">
            {t("charge.notAccepted", { reason: t(`charge.reason.${stage.reason}`) })}
          </p>
          <button type="button" className="primary-button" style={{ width: "100%" }} onClick={() => setStage({ kind: "idle" })}>
            {t("common.retry")}
          </button>
        </Sheet>
      ) : stage.kind === "confirm" && split ? (
        <Sheet title={t("charge.title")} onClose={() => setStage({ kind: "idle" })}>
          <div className="detail-hero">
            <strong>
              {formatAda(split.total, lang)} <span>ADA</span>
            </strong>
            <p>{t("charge.receive", { amount: ada(split.receive, lang), fee: ada(split.fee, lang) })}</p>
          </div>
          <SlideToConfirm label={t("charge.slide")} busy={busy} onConfirm={() => void charge(stage.card, stage.readId)} />
        </Sheet>
      ) : stage.kind === "sent" ? (
        <PaymentSheet txHash={stage.txHash} onClose={() => setStage({ kind: "idle" })} onConnect={onConnect} />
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
  if (p.status === "confirming") return t("status.available", { time: formatTime(p.escrow.creditUntil, lang) });
  if (p.status === "available") return t("status.availableNow");
  return t(`status.${p.status}`);
}

/** One payment: its timeline and the Collect / Refund actions. */
function PaymentSheet({ txHash, onClose, onConnect }: { txHash: string; onClose: () => void; onConnect: () => void }) {
  const { t, state, lang, dispatch } = useStore();
  const { runTx } = useSession();
  const [busy, setBusy] = useState(false);
  const p = state.payments.find((x) => x.txHash === txHash);
  if (!p) return null;
  const final = p.status === "collected" || p.status === "refunded";
  const act = async (kind: "collect" | "refund") => {
    setBusy(true);
    const tx = await runTx(
      { role: "payout", type: kind, amount: kind === "collect" ? netReceived(p) : lovelaceOf(p.escrow.amount) },
      (s, wallet) => (kind === "collect" ? collect(s, wallet, p.escrow) : refundAsMerchant(s, wallet, p.escrow)),
      onConnect,
    );
    setBusy(false);
    if (tx) dispatch({ type: "payment/update", txHash: p.txHash, patch: { status: kind === "collect" ? "collected" : "refunded", closingTx: tx } });
  };
  return (
    <Sheet title={t("charge.lastCharge")} onClose={onClose}>
      <div className="detail-hero">
        <strong>{ada(lovelaceOf(p.escrow.amount), lang)}</strong>
        <p>{final ? t(`status.${p.status}`) : t("charge.deliver")}</p>
      </div>
      {/* A refunded payment was never available to collect, so its timeline skips that step. */}
      <Timeline
        current={STEP[p.status]}
        steps={p.status === "refunded" ? [t("status.sent"), t("status.confirming"), t("status.refunded")] : [t("status.sent"), t("status.confirming"), t("status.available", { time: formatTime(p.escrow.creditUntil, lang) }), t("status.collected")]}
      />
      {!final ? (
        <div className="wallet-actions">
          <button type="button" className="secondary-button" disabled={busy || p.status === "available"} onClick={() => void act("refund")}>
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

/** Camera scanner for the card's QR code. */
function ScanSheet({ onClose, onCard }: { onClose: () => void; onCard: (c: CardPayload) => void }) {
  const { t } = useStore();
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer = 0;
    let done = false;
    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: "environment" } })
      .then(async (s) => {
        stream = s;
        if (!video.current) return;
        video.current.srcObject = s;
        await video.current.play();
        const scan = async () => {
          if (done || !video.current || !canvas.current) return;
          const text = await decodeFrame(video.current, canvas.current);
          const card = text ? payloadFromQr(text) : undefined;
          if (card) {
            done = true;
            onCard(card);
          } else timer = window.setTimeout(() => void scan(), 250);
        };
        void scan();
      })
      .catch(() => setError(true));
    if (!navigator.mediaDevices) setError(true);
    return () => {
      done = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, [onCard]);
  return (
    <Sheet title={t("charge.scan")} onClose={onClose}>
      <div className="scanner-frame" data-status={error ? "error" : "scanning"}>
        <video ref={video} muted playsInline />
        <span className="scanner-target" />
      </div>
      <canvas ref={canvas} hidden />
      {error ? <p className="inline-message danger" style={{ marginTop: 10 }}>{t("charge.reason.unread")}</p> : null}
    </Sheet>
  );
}
