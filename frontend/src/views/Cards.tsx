// The owner's screen: the wallet's card stack, its actions and recent activity.
import { FALLBACK_RELEASE_FEE, lovelaceOf, merchantMinAda, type TrackedPay } from "gcql";
import { useEffect, useRef, useState } from "react";

import { networkIdOf, QR_TIMEOUT_MS } from "../config";
import { activeCard, type CardView, isCurrent } from "../domain/cards";
import { ada, formatDateTime, parseAda } from "../domain/money";
import { appUrl, cardPayload, qrText } from "../domain/payload";
import { fundCard, moveForward, positionParams, refundPayment } from "../services/ops";
import { hasNfc } from "../services/nfc";
import { qrSvg } from "../services/qr";
import { track } from "../services/analytics";
import type { CardWallet } from "../state/model";
import { type OpenWallet, useSession } from "../state/session";
import { useStore } from "../state/store";
import { Icon } from "../ui/Icon";
import { Sheet, SlideToConfirm } from "../ui/widgets";
import { ActivityPanel } from "./History";
import { NfcSheet } from "./Nfc";

/** Typical `coinsPerUtxoByte`; the exact minimum is checked again when the deposit is built. */
const COINS_PER_UTXO_BYTE = 4_310n;
export const FUND_MINIMUM = FALLBACK_RELEASE_FEE + merchantMinAda(COINS_PER_UTXO_BYTE);

/** Design-system state of a slide. */
const SLIDE_STATE: Record<CardView["state"], string> = { "not-written": "pending", upcoming: "recorded", active: "active", paying: "active", used: "used", skipped: "erased" };

/** The current time, refreshed every `ms` so relative times stay true. */
function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

const minutesAgo = (at: number, now: number): number => Math.max(0, Math.floor((now - at) / 60_000));

type Pending = { kind: "fund" } | { kind: "lock" } | { kind: "refund"; pay: TrackedPay } | { kind: "recover"; position: number; amount: bigint };

export function CardsScreen({ onWallets, onHistory, onUnlock }: { onWallets: () => void; onHistory: () => void; onUnlock: (w: CardWallet) => void }) {
  const { t, state, config, lang } = useStore();
  const { scans, opened } = useSession();
  const wallet = state.wallets.find((w) => w.id === state.currentWalletId && !w.archived) ?? state.wallets.find((w) => !w.archived);
  const open = wallet && opened(wallet.id);
  const scan = wallet && scans[wallet.id];
  const cards = scan?.cards ?? [];
  const active = activeCard(cards);
  const [shown, setShown] = useState(0);
  const [pending, setPending] = useState<Pending>();
  const now = useNow(30_000);
  const [nfc, setNfc] = useState<"write" | "verify" | "erase">();
  const netId = networkIdOf(config.network);

  return (
    <section className="screen-owner" aria-labelledby="cards-title">
      <div className="page-heading">
        <h1 id="cards-title">{t("nav.cards")}</h1>
        <button type="button" className="history-button" onClick={onHistory}>
          <Icon name="rotate-ccw-clock" size={17} /> {t("activity.history")}
        </button>
      </div>
      <div className="wallet-heading">
        <button type="button" className="wallet-button" onClick={onWallets}>
          <span className="wallet-button-icon">
            <Icon name="wallet" size={16} />
          </span>
          <span className="wallet-button-name">{wallet?.name ?? t("wallets.new")}</span>
          <Icon name="chevron-down" size={18} />
        </button>
      </div>

      {!wallet ? (
        <div className="empty-state">
          <span className="operation-icon">
            <Icon name="credit-card" />
          </span>
          <p className="empty-title">{t("cards.empty")}</p>
          <button type="button" className="primary-button" onClick={onWallets}>
            <Icon name="plus" /> {t("wallets.new")}
          </button>
        </div>
      ) : !open ? (
        <div className="empty-state">
          <span className="operation-icon">
            <Icon name="lock" />
          </span>
          <button type="button" className="primary-button" onClick={() => onUnlock(wallet)}>
            {t("lock.unlock")}
          </button>
        </div>
      ) : (
        <>
          <CardStack cards={cards} wallet={wallet} open={open} netId={netId} shown={shown} onShown={setShown} loading={!scan} onAlert={(c) => setPending(c.alert?.kind === "refund" ? { kind: "refund", pay: c.alert.pay } : c.alert ? { kind: "recover", position: c.position, amount: lovelaceOf(c.balance ?? []) } : undefined)} />
          <div className="stack-meta row">
            {active ? (
              <span className="active-label">
                <span /> {t("cards.counter", { n: active.number, upcoming: cards.filter((c) => c.state === "upcoming").length })}
              </span>
            ) : null}
            <span className="stack-remaining grow">{scan ? t("common.updated", { ago: minutesAgo(scan.at, now) === 0 ? t("common.justNow") : t("common.minutesAgo", { n: minutesAgo(scan.at, now) }) }) : t("common.loading")}</span>
          </div>
          {active && active.state === "active" && !active.written ? <p className="inline-message warn">{t("cards.writeNext")}</p> : null}
          {active?.warnings.map((w) => (
            <p key={w} className="inline-message warn">
              {t(`cards.warn.${w}`)}
            </p>
          ))}
          <div className="wallet-actions">
            <button type="button" className="primary-button" disabled={!active || active.state !== "active"} onClick={() => setPending({ kind: "fund" })}>
              <Icon name="plus" /> {t("cards.addFunds")}
            </button>
            <button type="button" className="secondary-button" disabled={!active || lovelaceOf(active.balance ?? []) === 0n || active.state !== "active"} onClick={() => setPending({ kind: "lock" })}>
              <Icon name="lock" /> {t("cards.lock")}
            </button>
            {hasNfc() ? (
              <>
                <button type="button" className="secondary-button" onClick={() => setNfc("write")}>
                  <Icon name="nfc" /> {t("cards.mode.write")}
                </button>
                <button type="button" className="secondary-button" onClick={() => setNfc("verify")}>
                  <Icon name="scan-line" /> {t("nfc.verify")}
                </button>
                {state.prefs.showErase ? (
                  <button type="button" className="secondary-button erase-button" onClick={() => setNfc("erase")}>
                    <Icon name="eraser" /> {t("cards.mode.erase")}
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
          <p className="muted" style={{ marginTop: 10, fontSize: ".8rem" }}>
            {t("cards.keepStored")}
          </p>
          <ActivityPanel walletId={wallet.id} limit={5} onSeeAll={onHistory} />
          {pending && active ? <OwnerAction pending={pending} wallet={wallet} open={open} card={active} onClose={() => setPending(undefined)} lang={lang} /> : null}
          {nfc ? <NfcSheet mode={nfc} wallet={wallet} open={open} cards={cards} onClose={() => setNfc(undefined)} /> : null}
        </>
      )}
    </section>
  );
}

function CardStack(props: { cards: CardView[]; wallet: CardWallet; open: OpenWallet; netId: 0 | 1; shown: number; onShown: (i: number) => void; loading: boolean; onAlert: (c: CardView) => void }) {
  const { t, lang } = useStore();
  const { cards, shown, onShown } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [flipped, setFlipped] = useState<number>();
  const [qrUntil, setQrUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const activeIndex = cards.findIndex(isCurrent);

  // Center the active card once the stack is known.
  useEffect(() => {
    if (activeIndex >= 0) {
      onShown(activeIndex);
      ref.current?.children[activeIndex]?.scrollIntoView({ inline: "center", block: "nearest" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex]);

  // The QR code hides itself after 60 s.
  useEffect(() => {
    if (qrUntil <= Date.now()) return;
    const id = window.setTimeout(() => setNow(Date.now()), qrUntil - Date.now());
    return () => window.clearTimeout(id);
  }, [qrUntil]);
  const qrVisible = qrUntil > now;

  if (cards.length === 0)
    return (
      <div className="card-stage">
        <div className="card-placeholder">{props.loading ? <Icon name="loader-circle" className="spinner" /> : t("cards.empty")}</div>
      </div>
    );

  return (
    <>
      <div
        ref={ref}
        className="card-carousel"
        tabIndex={0}
        aria-label={t("nav.cards")}
        onScroll={(e) => {
          const el = e.currentTarget;
          const i = Math.round(el.scrollLeft / Math.max(1, el.clientWidth - 32));
          if (i !== shown && i >= 0 && i < cards.length) onShown(i);
        }}
      >
        {cards.map((c, i) => {
          const isActive = isCurrent(c);
          const showQr = isActive && qrVisible && i === shown;
          return (
            <div key={c.number} className="card-slide-item" data-state={SLIDE_STATE[c.state]} {...(i === shown ? { "data-shown": "" } : {})} {...(isActive ? { "data-current": "" } : {})}>
              {flipped === c.number ? (
                <button type="button" className="card-back" style={{ width: "100%", color: "inherit", textAlign: "start" }} onClick={() => setFlipped(undefined)}>
                  <span className="muted">
                    {t("activity.card", { n: c.number })} · {t(`cards.state.${c.state}`)}
                  </span>
                  <strong>{c.balance ? ada(lovelaceOf(c.balance), lang) : "—"}</strong>
                  {c.pending ? <span className="payment-status status-confirming">{t("common.pending", { amount: ada(lovelaceOf(c.pending), lang) })}</span> : null}
                  {c.pay && c.pay.outcome === "open" ? <span className="muted">{t("cards.availableAt", { time: formatDateTime(c.pay.escrow.creditUntil, lang) })}</span> : null}
                </button>
              ) : showQr ? (
                <div className="card-art card-qr-view" role="img" aria-label={t("cards.mode.qr")}>
                  <span className="qr-image" dangerouslySetInnerHTML={{ __html: qrSvg(qrText(appUrl(), cardPayload(props.open.base, props.open.chain, c.number))) }} />
                </div>
              ) : (
                <button type="button" style={{ all: "unset", display: "block", width: "100%", cursor: "pointer" }} aria-label={`${t("activity.card", { n: c.number })} · ${t(`cards.state.${c.state}`)} · ${t("cards.flipHint")}`} onClick={() => setFlipped(c.number)}>
                  <img className="card-art" src="./assets/card.webp" alt="" width={1600} height={900} draggable={false} />
                  {c.state === "used" || c.state === "skipped" ? <span className="burned-texture" /> : null}
                </button>
              )}
              {isActive ? <span className="card-current-badge">{t("cards.active")}</span> : null}
              {c.balance && !showQr && flipped !== c.number && !((c.state === "used" || c.state === "skipped") && lovelaceOf(c.balance) === 0n) ? <span className="card-balance-overlay">{ada(lovelaceOf(c.balance), lang)}</span> : null}
              {c.alert ? (
                <button type="button" className="alert-button" disabled={c.alert.kind === "recover" && !c.alert.available} onClick={() => props.onAlert(c)}>
                  {t("cards.recoverNow")}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="carousel-count">
          {shown + 1}/{cards.length}
        </span>
        {cards.length <= 12 ? (
          <span className="carousel-dots">
            {cards.map((c, i) => (
              <button key={c.number} type="button" aria-label={t("activity.card", { n: c.number })} {...(i === shown ? { "aria-current": "true" as const } : {})} onClick={() => ref.current?.children[i]?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" })} />
            ))}
          </span>
        ) : null}
        {activeIndex >= 0 ? (
          <span className="stack-tools">
            <button type="button" className="icon-button qr-button" aria-pressed={qrVisible} aria-label={qrVisible ? t("cards.mode.card") : t("cards.mode.qr")} onClick={() => (qrVisible ? setQrUntil(0) : (setQrUntil(Date.now() + QR_TIMEOUT_MS), setNow(Date.now()), onShown(activeIndex)))}>
              <Icon name="qr-code" size={18} />
            </button>
          </span>
        ) : null}
      </div>
    </>
  );
}

/** Confirmation sheets for the owner's transactions. */
function OwnerAction({ pending, wallet, open, card, onClose, lang }: { pending: Pending; wallet: CardWallet; open: OpenWallet; card: CardView; onClose: () => void; lang: string }) {
  const { t, dispatch } = useStore();
  const { launch, refresh } = useSession();
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const devWindows = wallet.preset === "quick";
  const funded = lovelaceOf(card.balance ?? []) > 0n;
  const fundLovelace = parseAda(amount);

  /** Prepare the action for the funding wallet; the launch sheet opens GameChanger Wallet. */
  const run = async (prepare: Parameters<typeof launch>[1], refund = false) => {
    setBusy(true);
    const started = await launch("funding", prepare);
    setBusy(false);
    if (started) {
      if (refund) track("refund_completed");
      onClose();
    }
  };
  const ids = { walletId: wallet.id, card: card.number };

  const title = pending.kind === "fund" ? t("fund.title", { n: card.number }) : pending.kind === "lock" ? t("confirm.lockTitle") : pending.kind === "refund" ? t("confirm.refundTitle") : t("confirm.recoverTitle");
  const value = pending.kind === "refund" ? lovelaceOf(pending.pay.escrow.amount) : pending.kind === "recover" ? pending.amount : lovelaceOf(card.balance ?? []);

  return (
    <Sheet title={title} onClose={onClose}>
      {pending.kind === "fund" ? (
        funded ? (
          <p className="inline-message">{t("fund.funded")}</p>
        ) : (
          <div className="stack">
            <label>
              <span className="field-label">{t("fund.minimum", { amount: ada(FUND_MINIMUM, lang) })}</span>
              <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(",", "."))} placeholder="0" />
            </label>
            {fundLovelace !== undefined && fundLovelace < FUND_MINIMUM ? <p className="field-error">{t("fund.tooLow")}</p> : null}
            <SlideToConfirm
              label={t("fund.continue")}
              busy={busy}
              disabled={fundLovelace === undefined || fundLovelace < FUND_MINIMUM}
              onConfirm={() => void run((_s, ctx) => fundCard(ctx, { params: positionParams(open.base, open.chain, card.position), amount: fundLovelace!, devWindows, ...ids }))}
            />
          </div>
        )
      ) : (
        <div className="stack">
          <div className="detail-hero">
            <strong>
              {ada(value, lang)}
            </strong>
            <p>{pending.kind === "lock" ? t("confirm.lockBody") : t("confirm.toNext")}</p>
          </div>
          {pending.kind === "refund" ? (
            <>
              <dl className="detail-data">
                <div>
                  <dt>{t("activity.card", { n: card.number })}</dt>
                  <dd>{t("cards.refundBefore", { time: formatDateTime(pending.pay.escrow.creditUntil, lang) })}</dd>
                </div>
              </dl>
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  dispatch({ type: "wallet/approve", id: wallet.id, approval: { lock: pending.pay.params.lock, merchant: pending.pay.escrow.merchantAddr, maxAmount: pending.pay.escrow.amount } });
                  onClose();
                  void refresh(wallet.id);
                }}
              >
                <Icon name="circle-check" /> {t("cards.mine")}
              </button>
            </>
          ) : null}
          <SlideToConfirm
            label={t("confirm.slide")}
            busy={busy}
            onConfirm={() =>
              void (pending.kind === "refund"
                ? run((s, ctx) => refundPayment(s, ctx, { chain: open.chain, base: open.base, pay: pending.pay, ...ids }), true)
                : run((s, ctx) => moveForward(s, ctx, { chain: open.chain, base: open.base, position: pending.kind === "recover" ? pending.position : card.position, ...ids })))
            }
          />
        </div>
      )}
    </Sheet>
  );
}
