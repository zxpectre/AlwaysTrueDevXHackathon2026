// The owner's screen: the wallet's cards as an elastic carousel that always
// settles back on the active card, one next step, and recent activity. A tap
// on a card opens its sheet: balance, what happens next and its actions.
// Codes stay hidden until the user asks, full screen and for a minute.
import { ADA, FALLBACK_RELEASE_FEE, instrumentAddress, lovelaceOf, MAX_UTXOS_PER_TX, merchantMinAda, toBech32, type TrackedPay, withLock } from "gcql";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { ACTIVITY_PREVIEW, QR_TIMEOUT_MS } from "../config";
import { activeCard, cardLook, type CardView, isCurrent, rescuesSafely } from "../domain/cards";
import { ada, formatAda, formatDateTime, formatTime, parseAda, shortAddress } from "../domain/money";
import { appUrl, cardPayload, qrText } from "../domain/payload";
import { isDestination, MIN_REMAINDER, MIN_SLOTS_LEFT } from "../gc/plan";
import { track } from "../services/analytics";
import { collect, fundCard, moveForward, positionParams, refundPayment, sendFromCard } from "../services/ops";
import { currentFees, priceSplit } from "../services/terminal";
import { hasNfc } from "../services/nfc";
import { qrSvg } from "../services/qr";
import { type CardWallet, type Medium, type MerchantPayment, mediumOf, sendsOf, unconfirmedFor } from "../state/model";
import { type OpenWallet, useSession } from "../state/session";
import { type Translate, useMoney, useStore } from "../state/store";
import { BurnOverlay, burnMask } from "../ui/burn";
import { Icon, type IconName } from "../ui/Icon";
import { Keypad, Sheet, SlideToConfirm, useEscape } from "../ui/widgets";
import { DestinationPicker } from "./DestinationPicker";
import { ActivityPanel, InProgress } from "./History";
import { CardWriter } from "./Nfc";

/** Typical `coinsPerUtxoByte`; the exact minimum is checked again when the deposit is built. */
const COINS_PER_UTXO_BYTE = 4_310n;
export const FUND_MINIMUM = FALLBACK_RELEASE_FEE + merchantMinAda(COINS_PER_UTXO_BYTE);

/** After the user leaves the carousel on another card, it slides back to the active one. */
const SETTLE_MS = 2_500;

/** The current time, refreshed every `ms` so relative times stay true. */
function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

/** Colour of a card's balance: green on the current card, grey when empty, red when value waits at a used card. */
function balanceTone(c: CardView): "positive" | "zero" | "danger" | "neutral" {
  const amount = lovelaceOf(c.balance ?? []);
  if (isCurrent(c)) return amount > 0n ? "positive" : "zero";
  if (c.state === "used" || c.state === "skipped") return amount > 0n ? "danger" : "zero";
  return "neutral";
}

type Pending =
  | { kind: "fund" }
  | { kind: "leap" }
  /** Refund a Pay: one the owner does not recognize, or its own send to a card burned since (R-OFF-18). */
  | { kind: "refund"; pay: TrackedPay; card: number; reason: "unrecognized" | "destination-burned" }
  | { kind: "recover"; position: number; amount: bigint; card: number }
  /** Send from a card: the active one (any amount) or an endangered one (all it holds). */
  | { kind: "send"; card: CardView; all: boolean };
type Overlay = { kind: "card"; number: number } | { kind: "code"; number: number } | { kind: "address" } | { kind: "write"; from?: number; erase?: boolean; single?: boolean } | { kind: "action"; pending: Pending };

/** The one next step of the wallet, by priority; undefined when nothing is due. */
type Step = { key: "busy" | "danger" | "deliver" | "warn" | "paying" | "fund" | "write"; text: string; tone?: "warn" | "danger"; action?: { label: string; icon: IconName; run: () => void } };

export function CardsScreen({ onWallets, onHistory, onUnlock, onConnect, autoFund, onAutoFund, focus, onFocused }: { onWallets: () => void; onHistory: () => void; onUnlock: (w: CardWallet) => void; onConnect: () => void; autoFund: boolean; onAutoFund: () => void; focus?: { number: number; at: number }; onFocused: () => void }) {
  const { t, state, lang } = useStore();
  const { scans, opened, refresh, restoring, launch } = useSession();
  const wallet = state.wallets.find((w) => w.id === state.currentWalletId && !w.archived) ?? state.wallets.find((w) => !w.archived);
  const open = wallet && opened(wallet.id);
  const scan = wallet && scans[wallet.id];
  const cards = scan?.cards ?? [];
  const active = activeCard(cards);
  const [overlay, setOverlay] = useState<Overlay>();
  const now = useNow(30_000);
  const medium = mediumOf(state.prefs);
  // Any transaction of this wallet still waiting for the network: the balance is about to change.
  const busy = wallet ? unconfirmedFor(state, wallet.id).length > 0 : false;
  // Add funds starts an empty card (one first deposit, R-OFF-05); more deposits can arrive at its address.
  const funded = active !== undefined && (active.balance === undefined || active.balance.length > 0);
  const canFund = active?.state === "active" && !funded && !busy;
  const fresh = active?.number === 1 && canFund;

  // A new wallet opens Add funds for Card 1 once the network shows it empty.
  useEffect(() => {
    if (autoFund && fresh) {
      setOverlay({ kind: "action", pending: { kind: "fund" } });
      onAutoFund();
    }
  }, [autoFund, fresh, onAutoFund]);

  const close = () => setOverlay(undefined);
  const act = (pending: Pending) => setOverlay({ kind: "action", pending });
  // Value on a burned card: moved to the next card when that lands it safely, else sent out whole.
  const alertOf = (c: CardView): Pending | undefined =>
    c.alert?.kind === "refund"
      ? { kind: "refund", pay: c.alert.pay, card: c.number, reason: c.alert.reason }
      : c.alert
        ? active && !rescuesSafely(c, active.position)
          ? { kind: "send", card: c, all: true }
          : { kind: "recover", position: c.position, amount: lovelaceOf(c.balance ?? []), card: c.number }
        : undefined;

  const money = useMoney();
  // Sends from this wallet, delivered by this app once available (nobody else will).
  const sends = wallet ? sendsOf(state, wallet.id) : [];
  const canDeliver = (p: MerchantPayment) => p.status === "available" && !p.closingTx;
  const deliverable = sends.find(canDeliver);
  const deliver = (p: MerchantPayment) => void launch((s, ctx) => collect(s, ctx, p), onConnect);
  // The send made with the card whose sheet is open, once it can be delivered (reachable even while another step comes first).
  const sheetPay = overlay?.kind === "card" ? cards.find((c) => c.number === overlay.number)?.pay : undefined;
  const sheetSend = sheetPay ? sends.find((p) => canDeliver(p) && p.txHash === sheetPay.txHash) : undefined;
  const sending = active?.pay ? sends.find((p) => p.txHash === active.pay!.txHash) : undefined;
  // The card after the active one, backed up ahead of time: the next payment never waits for a writer.
  const spare = active ? cards.find((c) => c.number === active.number + 1) : undefined;
  const writeStep = (c: CardView, text: string): Step => ({ key: "write", text, action: { ...writeAction(t, medium, c.number), run: () => setOverlay({ kind: "write", from: c.number, single: true }) } });
  const paid = active?.pay ? money(lovelaceOf(active.pay.escrow.amount)) : "";

  // The first card in danger (an unrecognized payment, or value left on a burned card) comes before anything else.
  const danger = cards.find((c) => c.alert && (c.alert.kind === "refund" || c.alert.available));
  const dangerPending = danger ? alertOf(danger) : undefined;
  const step: Step | undefined = !active
    ? undefined
    : busy
      ? { key: "busy", text: t("cards.busy") }
      : danger && dangerPending
        ? {
            key: "danger",
            tone: "danger",
            text: danger.alert!.kind === "refund" ? t(danger.alert!.reason === "destination-burned" ? "notify.destinationBurned" : "cards.unrecognizedNotice", { n: danger.number, amount: money(lovelaceOf(danger.alert!.pay.escrow.amount)), time: formatTime(danger.alert!.pay.escrow.creditUntil, lang) }) : t("cards.dangerNotice", { n: danger.number, amount: money(lovelaceOf(danger.balance ?? [])) }),
            action: { label: dangerPending.kind === "refund" ? t("activity.type.refund") : dangerPending.kind === "send" ? t("cards.sendAll") : t("cards.rescueNow"), icon: dangerPending.kind === "send" ? "send" : "life-buoy", run: () => act(dangerPending) },
          }
        : deliverable
        ? { key: "deliver", text: t("cards.deliverNotice", { amount: money(lovelaceOf(deliverable.escrow.amount)) }), action: { label: t("cards.deliver", { amount: money(lovelaceOf(deliverable.escrow.amount)) }), icon: "send", run: () => deliver(deliverable) } }
        : active.warnings.length > 0
          ? { key: "warn", tone: "warn", text: t(`cards.warn.${active.warnings[0]!}`), action: { label: t("cards.leap"), icon: "atom", run: () => act({ kind: "leap" }) } }
          : active.state === "paying" && active.pay
            ? {
                key: "paying",
                text: t(sending ? "cards.sendingNotice" : BigInt(now) >= active.pay.escrow.creditUntil ? "cards.payingNoticeNow" : "cards.payingNotice", { amount: paid, time: formatTime(active.pay.escrow.creditUntil, lang) }),
              }
            : canFund
              ? { key: "fund", text: t("cards.fundFirst", { amount: ada(FUND_MINIMUM, lang) }), action: { label: t("cards.addFunds"), icon: "plus", run: () => act({ kind: "fund" }) } }
              : !active.written
                ? writeStep(active, t("cards.writeActive"))
                : spare && !spare.written
                  ? writeStep(spare, t("cards.writeSpare", { n: spare.number }))
                  : undefined;

  return (
    <section className="screen-owner" aria-labelledby="cards-title">
      <h1 id="cards-title" className="sr-only">
        {t("nav.cards")}
      </h1>
      {wallet ? (
        <div className="owner-top">
          <button type="button" className="wallet-title" onClick={onWallets}>
            <span>{wallet.name}</span>
            <Icon name="chevron-down" size={20} />
          </button>
        </div>
      ) : null}

      {!wallet ? (
        <div className="empty-state">
          <img className="card-art" src="./assets/card.webp" alt="" width={1600} height={900} />
          <h2 className="hero-title">
            {t("hero.title1")}
            <small>{t("hero.title2")}</small>
          </h2>
          <button type="button" className="primary-button wide" onClick={onWallets}>
            <Icon name="plus" /> {t("wallets.new")}
          </button>
        </div>
      ) : !open ? (
        <div className="empty-state">
          <img className="card-art ghost" src="./assets/card.webp" alt="" width={1600} height={900} />
          {restoring ? (
            <Icon name="loader-circle" className="spinner" />
          ) : (
            <button type="button" className="primary-button wide" onClick={() => onUnlock(wallet)}>
              <Icon name="lock" /> {t("lock.unlock")}
            </button>
          )}
        </div>
      ) : (
        <>
          <Carousel cards={cards} loading={!scan} paused={overlay !== undefined} focus={focus} onFocused={onFocused} onTap={(c) => setOverlay({ kind: "card", number: c.number })} onAlert={(c) => { const p = alertOf(c); if (p) act(p); }} onRetry={() => void refresh(wallet.id)} />
          {step ? (
            <div className="next-step" data-tone={step.tone}>
              <p>{step.text}</p>
              {step.action ? (
                <button type="button" className="primary-button wide" onClick={step.action.run}>
                  <Icon name={step.action.icon} /> {step.action.label}
                </button>
              ) : null}
            </div>
          ) : null}
          <InProgress walletId={wallet.id} />
          <ActivityPanel walletId={wallet.id} limit={ACTIVITY_PREVIEW} onSeeAll={onHistory} />

          {overlay?.kind === "card" ? (
            <CardSheet
              card={cards.find((c) => c.number === overlay.number)!}
              busy={busy}
              canFund={canFund && active?.number === overlay.number}
              onClose={close}
              onAct={act}
              onAlert={alertOf}
              {...(sheetSend ? { delivering: sheetSend } : {})}
              onDeliver={deliver}
              onCode={() => setOverlay({ kind: "code", number: overlay.number })}
              onAddress={() => setOverlay({ kind: "address" })}
              onWrite={(erase) => setOverlay({ kind: "write", from: overlay.number, erase, single: true })}
            />
          ) : null}
          {overlay?.kind === "code" ? <FullscreenCode label={t("activity.card", { n: overlay.number })} text={qrText(appUrl(), cardPayload(open.base, open.chain, overlay.number))} onClose={close} /> : null}
          {overlay?.kind === "address" && active ? <FullscreenAddress card={active} open={open} onClose={close} /> : null}
          {overlay?.kind === "write" ? <CardWriter wallet={wallet} open={open} cards={cards} {...(overlay.from ? { from: overlay.from } : {})} {...(overlay.erase ? { erase: true } : {})} {...(overlay.single ? { single: true } : {})} onClose={close} /> : null}
          {overlay?.kind === "action" && active ? <OwnerAction pending={overlay.pending} wallet={wallet} open={open} card={active} busy={busy} onClose={close} onConnect={onConnect} /> : null}
        </>
      )}
    </section>
  );
}

/** A drag shorter than this is a tap; a release this far from where it started moves at least one card. */
const DRAG_SLOP_PX = 6;
const FLICK_PX = 40;

/**
 * The cards, one per slide. Touch swipes natively; a mouse or pen drags
 * (the browser does not scroll a snap container with them), then snaps to
 * the nearest card, or the next one on a flick. Once the user lets go on
 * another card, the carousel settles back on the active one (paused while
 * a sheet is open). `focus` slides to a card just read.
 */
function Carousel({ cards, loading, paused, focus, onFocused, onTap, onAlert, onRetry }: { cards: CardView[]; loading: boolean; paused: boolean; focus: { number: number; at: number } | undefined; onFocused: () => void; onTap: (c: CardView) => void; onAlert: (c: CardView) => void; onRetry: () => void }) {
  const { t, lang } = useStore();
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(0);
  const activeIndex = cards.findIndex(isCurrent);
  const home = activeIndex >= 0 ? activeIndex : 0;
  const settle = useRef<number>();
  const drag = useRef<{ x: number; left: number; from: number; moved: boolean }>();
  /** The click that ends a drag must not open the card. */
  const swallowClick = useRef(false);

  const slideTo = (i: number, smooth = true) => {
    const el = ref.current;
    const child = el?.children[i] as HTMLElement | undefined;
    if (!el || !child) return;
    el.scrollTo({ left: child.offsetLeft - (el.clientWidth - child.clientWidth) / 2, behavior: smooth ? "smooth" : "auto" });
  };

  // Start on the active card.
  useEffect(() => {
    slideTo(home, false);
    setShown(home);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home, cards.length]);

  // A card just read: slide to it (the elastic return brings the active one back).
  useEffect(() => {
    if (!focus) return;
    const i = cards.findIndex((c) => c.number === focus.number);
    if (i >= 0) slideTo(i);
    onFocused();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.at]);

  // Elastic return: after the user lets go on another card, slide home.
  useEffect(() => {
    window.clearTimeout(settle.current);
    if (paused || shown === home) return;
    settle.current = window.setTimeout(() => !drag.current && slideTo(home), SETTLE_MS);
    return () => window.clearTimeout(settle.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, home, paused]);

  if (cards.length === 0)
    return (
      <div className="card-stage">
        <div className="card-placeholder">{loading ? <Icon name="loader-circle" className="spinner" /> : t("cards.empty")}</div>
      </div>
    );

  return (
    <div className="carousel-wrap">
      <div
        ref={ref}
        className="card-carousel"
        tabIndex={0}
        aria-label={t("nav.cards")}
        onPointerDown={(e) => {
          window.clearTimeout(settle.current);
          if (e.pointerType === "touch" || e.button !== 0) return;
          drag.current = { x: e.clientX, left: e.currentTarget.scrollLeft, from: shown, moved: false };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          if (!d.moved) {
            if (Math.abs(dx) < DRAG_SLOP_PX) return;
            d.moved = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            e.currentTarget.dataset.dragging = "";
          }
          e.currentTarget.scrollLeft = d.left - dx;
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = undefined;
          if (!d?.moved) return;
          delete e.currentTarget.dataset.dragging;
          swallowClick.current = true;
          window.setTimeout(() => (swallowClick.current = false), 0);
          const dx = e.clientX - d.x;
          // The nearest card, but a flick always moves at least one.
          const target = shown !== d.from || Math.abs(dx) < FLICK_PX ? shown : d.from + (dx < 0 ? 1 : -1);
          slideTo(Math.max(0, Math.min(cards.length - 1, target)));
        }}
        onPointerCancel={(e) => {
          drag.current = undefined;
          delete e.currentTarget.dataset.dragging;
          slideTo(shown);
        }}
        onClickCapture={(e) => {
          if (!swallowClick.current) return;
          e.preventDefault();
          e.stopPropagation();
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const center = el.scrollLeft + el.clientWidth / 2;
          let best = 0;
          let distance = Infinity;
          Array.from(el.children).forEach((child, i) => {
            const c = child as HTMLElement;
            const d = Math.abs(c.offsetLeft + c.clientWidth / 2 - center);
            if (d < distance) [best, distance] = [i, d];
          });
          if (best !== shown) setShown(best);
          // Keep the timer from firing while the user is still swiping.
          window.clearTimeout(settle.current);
          if (!paused && best !== home) settle.current = window.setTimeout(() => !drag.current && slideTo(home), SETTLE_MS);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") slideTo(Math.min(cards.length - 1, shown + 1));
          if (e.key === "ArrowLeft") slideTo(Math.max(0, shown - 1));
        }}
      >
        {cards.map((c, i) => {
          const look = cardLook(c);
          const label = `${t("activity.card", { n: c.number })} · ${t(`cards.look.${look}`)}`;
          const burned = look === "burned" || look === "endangered";
          return (
            <div key={c.number} className="card-slide-item" data-look={look} {...(i === shown ? { "data-shown": "" } : {})}>
              <button type="button" className="card-front" aria-label={label} onClick={() => (i === shown ? onTap(c) : slideTo(i))} {...(burned ? { style: { "--burn-mask": burnMask(c.number, look === "endangered") } as CSSProperties } : {})}>
                <img className="card-art" src="./assets/card.webp" alt="" width={1600} height={900} draggable={false} />
                {burned ? <BurnOverlay seed={c.number} hot={look === "endangered"} /> : null}
              </button>
              <span className="card-number">{c.number}</span>
              <span className="card-tag" data-look={look}>
                {look === "upcoming" ? (c.written ? t("cards.backedUp") : t("cards.notBackedUp")) : t(`cards.look.${look}`)}
              </span>
              <BalanceOverlay card={c} onRetry={onRetry} />
              {c.alert ? (
                <button type="button" className="alert-button" disabled={c.alert.kind === "recover" && !c.alert.available} onClick={() => onAlert(c)}>
                  {c.alert.kind === "recover" && !c.alert.available && c.pay ? (
                    t("cards.availableAt", { time: formatTime(c.pay.escrow.creditUntil, lang) })
                  ) : (
                    <>
                      <Icon name="life-buoy" size={16} /> {t("cards.rescueNow")}
                    </>
                  )}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {cards.length > 1 ? (
        <div className="carousel-dots" aria-hidden="true">
          {cards.length <= 12 ? cards.map((c, i) => <button key={c.number} type="button" tabIndex={-1} {...(i === shown ? { "aria-current": "true" as const } : {})} onClick={() => slideTo(i)} />) : <span className="carousel-count">{shown + 1}/{cards.length}</span>}
        </div>
      ) : null}
    </div>
  );
}

/** The balance on the card's face: value, "Pending", "—" (tap to read again), or masked when balances are hidden. */
function BalanceOverlay({ card, onRetry }: { card: CardView; onRetry: () => void }) {
  const { t, state, lang } = useStore();
  const money = useMoney();
  if (card.state === "not-written" || card.state === "upcoming") return null;
  if (!card.balance)
    return (
      <button type="button" className="card-balance-overlay" data-tone="neutral" aria-label={t("common.retry")} onClick={onRetry}>
        —
      </button>
    );
  const amount = lovelaceOf(card.balance);
  const tokens = card.balance.filter(([policy]) => policy !== ADA).length;
  if (!isCurrent(card) && amount === 0n && !card.pending) return null;
  if (state.prefs.hideBalances) return <span className="card-balance-overlay" data-tone="neutral">{money(amount)}</span>;
  return (
    <span className="card-balance-overlay" data-tone={balanceTone(card)}>
      {ada(amount, lang)}
      {tokens > 0 ? <small>{t("cards.tokens", { n: tokens })}</small> : null}
      {card.pending ? <small>{t("common.pending", { amount: ada(lovelaceOf(card.pending), lang) })}</small> : null}
    </span>
  );
}

/** The action that backs up card `n` on the chosen medium: write its tag, or save its code. */
const writeAction = (t: Translate, medium: Medium, n: number): { label: string; icon: IconName } =>
  medium === "nfc" ? { label: t("writer.writeCard", { n }), icon: "nfc" } : { label: t("writer.save", { n }), icon: "download" };

/** One row of a sheet's action list. */
function ActionRow({ icon, label, hint, tone, disabled, onClick }: { icon: IconName; label: string; hint?: string; tone?: "danger"; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="action-row" data-tone={tone} disabled={disabled} onClick={onClick}>
      <span className="operation-icon">
        <Icon name={icon} size={18} />
      </span>
      <span className="grow">
        <strong>{label}</strong>
        {hint ? <small>{hint}</small> : null}
      </span>
      <Icon name="chevron-right" size={18} className="row-chevron" />
    </button>
  );
}

/**
 * A card's sheet: balance, what the card is now, and only the actions that
 * apply to it. The basic ones are always within reach: the active card sends
 * or takes the Quantum Leap; an endangered one is rescued or sent away whole;
 * an upcoming one is backed up ahead of time.
 */
function CardSheet({ card: c, busy, canFund, onClose, onAct, onAlert, delivering, onDeliver, onCode, onAddress, onWrite }: { card: CardView; busy: boolean; canFund: boolean; onClose: () => void; onAct: (p: Pending) => void; onAlert: (c: CardView) => Pending | undefined; delivering?: MerchantPayment; onDeliver: (p: MerchantPayment) => void; onCode: () => void; onAddress: () => void; onWrite: (erase: boolean) => void }) {
  const { t, state, lang } = useStore();
  const money = useMoney();
  const medium = mediumOf(state.prefs);
  const look = cardLook(c);
  const amount = c.balance ? lovelaceOf(c.balance) : undefined;
  const tokens = c.balance ? c.balance.filter(([policy]) => policy !== ADA).length : 0;
  const alert = onAlert(c);
  const blocked = c.alert?.kind === "recover" && !c.alert.available;
  const holds = amount !== undefined && amount > 0n;
  const rows: ReactNode[] = [];
  if (delivering) rows.push(<ActionRow key="deliver" icon="send" label={t("cards.deliver", { amount: money(lovelaceOf(delivering.escrow.amount)) })} hint={t("cards.deliverNotice", { amount: money(lovelaceOf(delivering.escrow.amount)) })} disabled={busy} onClick={() => onDeliver(delivering)} />);
  if (alert?.kind === "refund") rows.push(<ActionRow key="alert" icon="life-buoy" tone="danger" label={t("confirm.refundTitle")} hint={t("cards.refundBefore", { time: formatTime(alert.pay.escrow.creditUntil, lang) })} onClick={() => onAct(alert)} />);
  else if (alert?.kind === "recover") rows.push(<ActionRow key="alert" icon="life-buoy" tone="danger" label={t("cards.rescueNow")} hint={t("confirm.toNext")} disabled={blocked} onClick={() => onAct(alert)} />);
  // Send is the rescue when the next card is no safe place (danger tone), and an alternative otherwise.
  if (look === "endangered" && c.alert?.kind !== "refund" && holds) rows.push(<ActionRow key="send" icon="send" {...(alert?.kind === "send" ? { tone: "danger" as const } : {})} label={alert?.kind === "send" ? t("cards.sendAll") : t("cards.send")} hint={t("cards.sendAllHint")} disabled={busy || blocked} onClick={() => onAct({ kind: "send", card: c, all: true })} />);
  if (canFund) {
    rows.push(<ActionRow key="fund" icon="plus" label={t("cards.addFunds")} hint={t("fund.minimum", { amount: ada(FUND_MINIMUM, lang) })} onClick={() => onAct({ kind: "fund" })} />);
    rows.push(<ActionRow key="receive" icon="arrow-down-left" label={t("cards.receive")} hint={t("cards.receiveHint")} onClick={onAddress} />);
  }
  if (c.state === "active" && holds) {
    rows.push(<ActionRow key="send" icon="send" label={t("cards.send")} hint={t("cards.sendHint")} disabled={busy} onClick={() => onAct({ kind: "send", card: c, all: false })} />);
    rows.push(<ActionRow key="sendAll" icon="send" label={t("send.all")} hint={t("cards.sendAllHint")} disabled={busy} onClick={() => onAct({ kind: "send", card: c, all: true })} />);
    rows.push(<ActionRow key="leap" icon="atom" label={t("cards.leap")} hint={t("cards.leapHint")} disabled={busy} onClick={() => onAct({ kind: "leap" })} />);
  }
  if (look === "active") rows.push(<ActionRow key="code" icon="qr-code" label={t("cards.showCode")} hint={t("cards.showCodeHint")} onClick={onCode} />);
  if (c.state === "active" || look === "upcoming")
    rows.push(<ActionRow key="write" {...writeAction(t, medium, c.number)} {...(c.written ? { hint: t("cards.writtenAlready") } : {})} onClick={() => onWrite(false)} />);
  if (medium === "nfc" && hasNfc() && look === "burned") rows.push(<ActionRow key="erase" icon="eraser" label={t("writer.erase")} onClick={() => onWrite(true)} />);
  const note = look === "burned" ? t("cards.burnedHint") : look === "endangered" ? t("cards.endangeredHint") : look === "upcoming" ? t(c.written ? "cards.upcomingSaved" : "cards.upcomingNotSaved") : undefined;

  return (
    <Sheet title={`${t("activity.card", { n: c.number })} · ${t(isCurrent(c) ? `cards.state.${c.state}` : `cards.look.${look}`)}`} onClose={onClose}>
      <div className="detail-hero">
        <strong data-tone={balanceTone(c)}>{amount === undefined ? "—" : money(amount)}</strong>
        {tokens > 0 ? <p>{t("cards.tokens", { n: tokens })}</p> : null}
        {c.pending ? <p>{t("common.pending", { amount: ada(lovelaceOf(c.pending), lang) })}</p> : null}
        {c.pay && (c.pay.outcome === "open" || c.pay.outcome === "unknown") ? <p>{t("cards.availableAt", { time: formatDateTime(c.pay.escrow.creditUntil, lang) })}</p> : null}
      </div>
      {note ? (
        <p className={`inline-message ${look === "endangered" ? "danger" : ""}`} data-look={look}>
          {note}
        </p>
      ) : null}
      {c.warnings.map((w) => (
        <p key={w} className="inline-message warn">
          {t(`cards.warn.${w}`)}
        </p>
      ))}
      {rows.length > 0 ? <div className="action-list">{rows}</div> : null}
    </Sheet>
  );
}

/**
 * A code on screen: full screen, white on black, for one minute. It hides
 * as soon as the app goes to the background; a tap anywhere closes it.
 */
function Fullscreen({ label, text, children, onClose }: { label: string; text: string; children?: ReactNode; onClose: () => void }) {
  const { t } = useStore();
  const [left, setLeft] = useState(Math.round(QR_TIMEOUT_MS / 1000));
  useEffect(() => {
    const id = window.setInterval(() => setLeft((s) => s - 1), 1_000);
    const hide = () => document.visibilityState === "hidden" && onClose();
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [onClose]);
  useEscape(onClose);
  useEffect(() => {
    if (left <= 0) onClose();
  }, [left, onClose]);
  return (
    <div className="fullscreen-code" role="dialog" aria-modal="true" aria-label={label} onClick={onClose}>
      <p className="fullscreen-label">{label}</p>
      <span className="qr-image" dangerouslySetInnerHTML={{ __html: qrSvg(text) }} />
      <div onClick={(e) => e.stopPropagation()}>{children}</div>
      <p className="fullscreen-timer">{t("cards.hidesIn", { s: Math.max(0, left) })}</p>
      <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}>
        <Icon name="x" />
      </button>
    </div>
  );
}

function FullscreenCode({ label, text, onClose }: { label: string; text: string; onClose: () => void }) {
  return <Fullscreen label={label} text={text} onClose={onClose} />;
}

/**
 * The active card's address, to receive its one deposit from any wallet.
 * Only an empty active card offers it: a second deposit would split it.
 */
function FullscreenAddress({ card, open, onClose }: { card: CardView; open: OpenWallet; onClose: () => void }) {
  const { t, lang } = useStore();
  const { net, showToast } = useSession();
  if (net.kind !== "ready") return null;
  const address = toBech32(instrumentAddress(net.session.reader.scriptHash, positionParams(open.base, open.chain, card.position)), 0);
  return (
    <Fullscreen label={`${t("cards.receive")} · ${t("activity.card", { n: card.number })}`} text={address} onClose={onClose}>
      <p className="fullscreen-warn">{t("cards.receiveRule", { amount: ada(FUND_MINIMUM, lang) })}</p>
      <button type="button" className="fullscreen-address mono" onClick={() => void navigator.clipboard?.writeText(address).then(() => showToast(t("common.copied")))}>
        {shortAddress(address)} <Icon name="copy" size={16} />
      </button>
    </Fullscreen>
  );
}

/** Confirmation sheets for the owner's transactions. */
function OwnerAction({ pending, wallet, open, card, busy: waiting, onClose, onConnect }: { pending: Pending; wallet: CardWallet; open: OpenWallet; card: CardView; busy: boolean; onClose: () => void; onConnect: () => void }) {
  const { t, dispatch, lang } = useStore();
  const { launch, refresh, net } = useSession();
  const now = useNow(5_000);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const devWindows = wallet.preset === "quick";
  const funded = lovelaceOf(card.balance ?? []) > 0n || card.state !== "active";
  const fundLovelace = parseAda(amount);
  const decimal = lang === "es" ? "," : ".";

  /** Prepare the action for the external wallet and open GameChanger Wallet (call from the click itself). */
  const run = async (prepare: Parameters<typeof launch>[0], refund = false) => {
    setBusy(true);
    const started = await launch(prepare, onConnect);
    setBusy(false);
    if (started) {
      if (refund) track("refund_completed");
      onClose();
    }
    return started !== undefined;
  };
  const ids = { walletId: wallet.id, card: pending.kind === "refund" || pending.kind === "recover" ? pending.card : pending.kind === "send" ? pending.card.number : card.number };

  if (pending.kind === "send") return <SendSheet from={pending.card} all={pending.all} wallet={wallet} open={open} waiting={waiting} onClose={onClose} run={run} />;

  const title = pending.kind === "fund" ? t("fund.title", { n: card.number }) : pending.kind === "leap" ? t("confirm.leapTitle") : pending.kind === "refund" ? t("confirm.refundTitle") : t("confirm.rescueTitle");
  // Once the free refund window is (about to be) over, the refund pays the sweep fee to the treasury.
  const margin = net.kind === "ready" ? MIN_SLOTS_LEFT * BigInt(net.session.slotTiming.slotLength) : 0n;
  const lateFee = pending.kind === "refund" && BigInt(now) + margin >= pending.pay.escrow.cancelUntil ? pending.pay.escrow.sweepFee : 0n;
  const value = (pending.kind === "refund" ? lovelaceOf(pending.pay.escrowValue) : pending.kind === "recover" ? pending.amount : lovelaceOf(card.balance ?? [])) - lateFee;

  return (
    <Sheet title={title} onClose={onClose}>
      {waiting ? (
        <p className="inline-message warn" role="status">
          {t("cards.busy")}
        </p>
      ) : pending.kind === "fund" ? (
        funded ? (
          <p className="inline-message">{t("fund.funded")}</p>
        ) : (
          <div className="stack">
            <div className="amount-display">
              <output aria-live="polite">{amount ? amount.replace(".", decimal) : "0"}</output>
              <span>ADA</span>
            </div>
            <p className={fundLovelace !== undefined && fundLovelace > 0n && fundLovelace < FUND_MINIMUM ? "field-error" : "muted"} style={{ textAlign: "center" }}>
              {t("fund.minimum", { amount: ada(FUND_MINIMUM, lang) })}
            </p>
            <Keypad value={amount} onChange={setAmount} decimal={decimal} />
            <button
              type="button"
              className="primary-button wide"
              disabled={busy || fundLovelace === undefined || fundLovelace < FUND_MINIMUM}
              onClick={() => void run((s, ctx) => fundCard(s, ctx, { params: positionParams(open.base, open.chain, card.position), amount: fundLovelace!, devWindows, ...ids }))}
            >
              {busy ? <Icon name="loader-circle" className="spinner" /> : <Icon name="wallet" />} {t("fund.continue")}
            </button>
          </div>
        )
      ) : (
        <div className="stack">
          <div className="detail-hero">
            <strong>{ada(value, lang)}</strong>
            <p>{pending.kind === "leap" ? t("confirm.leapBody") : t("confirm.toNext")}</p>
          </div>
          {pending.kind === "refund" ? (
            <>
              <dl className="detail-data">
                <div>
                  <dt>{t("activity.merchant", { address: "" })}</dt>
                  <dd className="mono">{shortAddress(toBech32(pending.pay.escrow.merchantAddr, 0))}</dd>
                </div>
                <div>
                  <dt>{t("activity.card", { n: pending.card })}</dt>
                  <dd>{t("cards.refundBefore", { time: formatTime(pending.pay.escrow.creditUntil, lang) })}</dd>
                </div>
                <div>
                  <dt>{t("confirm.freeUntil")}</dt>
                  <dd>{formatTime(pending.pay.escrow.cancelUntil, lang)}</dd>
                </div>
                {lateFee > 0n ? (
                  <div>
                    <dt>{t("confirm.lateFee")}</dt>
                    <dd>{ada(lateFee, lang)}</dd>
                  </div>
                ) : null}
              </dl>
              {pending.reason === "destination-burned" ? (
                <p className="inline-message danger">{t("picker.burned")}</p>
              ) : (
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
              )}
            </>
          ) : null}
          <p className="muted">{t("confirm.networkFee")}</p>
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

/**
 * Send from a card to an address or another card (`DestinationPicker`):
 * an ADA amount, or everything the card holds (Send all: every deposit and
 * every token; also the only way out of an endangered card). The send is a
 * Pay to the destination: the owner can cancel it until it arrives, and this
 * app delivers it then. A card with more deposits than one transaction
 * spends is sent all at once, in several transactions approved once.
 */
function SendSheet({ from, all: allAtFirst, wallet, open, waiting, onClose, run }: { from: CardView; all: boolean; wallet: CardWallet; open: OpenWallet; waiting: boolean; onClose: () => void; run: (prepare: Parameters<ReturnType<typeof useSession>["launch"]>[0]) => Promise<boolean> }) {
  const { t, lang } = useStore();
  const { net, scans } = useSession();
  const [all, setAll] = useState(allAtFirst);
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const decimal = lang === "es" ? "," : ".";
  const held = from.balance ?? [];
  const balance = lovelaceOf(held);
  const tokens = held.filter(([policy]) => policy !== ADA).length;
  const deposits = scans[wallet.id]?.snapshot.positions.find((p) => p.position === from.position)?.utxos.length ?? 1;
  const transactions = Math.max(1, Math.ceil(deposits / MAX_UTXOS_PER_TX));
  const lovelace = all ? balance : parseAda(amount);
  // The service fee the escrow will record (the deployment's fee source).
  const fee = net.kind === "ready" ? currentFees(net.session).releaseFee : FALLBACK_RELEASE_FEE;
  const split = lovelace !== undefined && lovelace > fee ? priceSplit(lovelace, fee) : undefined;
  const destination = to.trim();
  const params = positionParams(open.base, open.chain, from.position);
  const link = open.chain.links[from.number]!;
  const scriptHash = net.kind === "ready" ? net.session.reader.scriptHash : undefined;
  // A2: the send's own escrow refunds to the source card's next card; sending there is allowed, Quantum Leap is better.
  const successor = useMemo(() => (scriptHash ? toBech32(instrumentAddress(scriptHash, withLock(params, link)), 0) : undefined), [scriptHash, params, link]);
  const badAddress = destination !== "" && (!scriptHash || !isDestination(destination, scriptHash));
  const remainder = lovelace === undefined ? 0n : balance - lovelace;
  const amountError =
    lovelace === undefined || lovelace === 0n
      ? undefined
      : !all && transactions > 1
        ? t("error.tooManyDeposits")
        : lovelace < FUND_MINIMUM
          ? t("send.tooLow", { amount: ada(FUND_MINIMUM, lang) })
          : lovelace > balance
            ? t("send.tooHigh")
            : !all && (remainder !== 0n || tokens > 0) && remainder < MIN_REMAINDER
              ? t("send.remainder")
              : undefined;
  const ready = !waiting && scriptHash !== undefined && lovelace !== undefined && lovelace > 0n && !amountError && destination !== "" && !badAddress;
  const nowMs = Date.now();

  const send = async () => {
    setBusy(true);
    await run((s, ctx) => sendFromCard(s, ctx, { params, link, amount: all ? "all" : { lovelace: lovelace! }, to: destination, walletId: wallet.id, card: from.number }));
    setBusy(false);
  };

  return (
    <Sheet title={t("send.title", { n: from.number })} onClose={onClose}>
      {waiting ? (
        <p className="inline-message warn" role="status">
          {t("cards.busy")}
        </p>
      ) : (
        <div className="stack">
          <div className="amount-display">
            <output aria-live="polite">{all ? formatAda(balance, lang) : amount ? amount.replace(".", decimal) : "0"}</output>
            <span>ADA</span>
          </div>
          <p className={amountError ? "field-error" : "muted"} style={{ textAlign: "center" }}>
            {amountError ?? `${t("send.receives")} ${split ? ada(split.receive, lang) : "—"} · ${t("charge.serviceFee")} ${ada(fee, lang)}`}
          </p>
          {all && tokens > 0 ? <p className="inline-message">{t("send.allTokens", { amount: ada(balance, lang), n: tokens })}</p> : null}
          {all && transactions > 1 ? <p className="inline-message">{t("send.split", { n: transactions })}</p> : null}
          {all ? null : (
            <>
              <Keypad value={amount} onChange={setAmount} decimal={decimal} />
              {/* Max is Send all: everything on the card, tokens included. */}
              <button type="button" className="text-button" onClick={() => setAll(true)}>
                {t("send.max")}
              </button>
            </>
          )}
          {scriptHash ? <DestinationPicker value={to} onChange={setTo} scriptHash={scriptHash} source={{ walletId: wallet.id, position: from.position }} {...(successor ? { successor } : {})} /> : null}
          <dl className="detail-data">
            <div>
              <dt>{t("send.cancelUntil")}</dt>
              <dd>{formatTime(nowMs + Number(wallet.cancelWindow), lang)}</dd>
            </div>
            <div>
              <dt>{t("send.arrives")}</dt>
              <dd>{formatDateTime(nowMs + Number(wallet.creditWindow), lang)}</dd>
            </div>
          </dl>
          <p className="muted">{t("confirm.networkFee")}</p>
          <SlideToConfirm label={t("confirm.slide")} busy={busy} disabled={!ready} onConfirm={() => void send()} />
        </div>
      )}
    </Sheet>
  );
}
