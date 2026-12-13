// The merchant's terminal: price → escrowed amount, card acceptance (R-OFF-12)
// and the status of its own payments (R-OFF-01, §8.4).
import {
  canonical,
  checkTerminalInstrument,
  confirmationsOf,
  escrowOutcome,
  escrowPhase,
  type FeeSettings,
  fromAssets,
  type InstrumentParams,
  lovelace,
  lovelaceOf,
  NEAR_MAX_VALUE_SIZE,
  valueSize,
} from "gcql";

import { MAX_ACCEPTED_CREDIT_WINDOW } from "../config";
import type { CardPayload } from "../domain/payload";
import { paramsOf } from "../domain/payload";
import type { MerchantPayment, PaymentStatus } from "../state/model";
import type { NetworkSession } from "./network";

/** What the customer pays (`E.amount`) and the merchant receives, for a typed price. */
export function priceSplit(price: bigint, releaseFee: bigint, mode: "add" | "deduct"): { total: bigint; receive: bigint; fee: bigint } {
  return mode === "add" ? { total: price + releaseFee, receive: price, fee: releaseFee } : { total: price, receive: price - releaseFee, fee: releaseFee };
}

/** Why a card is refused, in the user's terms. */
export type RefusalReason = "balance" | "split" | "tokens" | "window" | "network" | "unread";

export type CardCheck = { ok: true; params: InstrumentParams } | { ok: false; reason: RefusalReason };

/** The fees the next Pay records (settings or fallback, DEF-FEE-SOURCE). */
export const currentFees = async (s: NetworkSession): Promise<FeeSettings> => (await s.reader.feeSource()).fees;

/**
 * R-OFF-12: accept the card only with one UTxO holding at least `total`
 * ADA, a value far from maxValueSize, and a refund window the terminal
 * accepts.
 */
export async function checkCard(s: NetworkSession, card: CardPayload, total: bigint): Promise<CardCheck> {
  if (card.netId !== s.networkId) return { ok: false, reason: "network" };
  const params = paramsOf(card);
  let utxos;
  try {
    utxos = await s.reader.instrumentUtxos(params);
  } catch {
    return { ok: false, reason: "unread" };
  }
  const held = utxos.map((u) => ({ value: fromAssets(u.assets), valueSize: valueSize(u.assets) }));
  if (checkTerminalInstrument(params, held, { maxCreditWindow: MAX_ACCEPTED_CREDIT_WINDOW, minLovelace: total }).length === 0) return { ok: true, params };
  // The library's verdict is final; the reason shown is read from the same inputs.
  if (held.length > 1) return { ok: false, reason: "split" };
  if (held.some((u) => u.valueSize >= NEAR_MAX_VALUE_SIZE)) return { ok: false, reason: "tokens" };
  if (params.creditWindow > MAX_ACCEPTED_CREDIT_WINDOW) return { ok: false, reason: "window" };
  return { ok: false, reason: "balance" };
}

/** The ADA-only amount of a charge. */
export const chargeAmount = (total: bigint) => canonical(lovelace(total));

/**
 * The current status of a payment the terminal submitted, from the chain:
 * Sent (not on chain) → Confirming (on chain, `k` confirmations pending or
 * still refundable) → Available (after creditUntil) → Collected | Refunded.
 */
export async function paymentStatus(s: NetworkSession, p: MerchantPayment, k: number, now = Date.now()): Promise<PaymentStatus> {
  if (p.status === "collected" || p.status === "refunded") return p.status;
  const confirmations = await confirmationsOf(s.provider, p.txHash);
  if (confirmations === 0) return "sent";
  const outcome = await escrowOutcome(s.reader, s.index, p.escrow, p.escrowRef);
  if (outcome === "released") return "collected";
  if (outcome === "refunded") return "refunded";
  if (confirmations < k) return "confirming";
  return escrowPhase(p.escrow, BigInt(now)) === "payable" ? "available" : "confirming";
}

/** The amount the merchant receives from a payment (`E.amount − releaseFee`). */
export const netReceived = (p: MerchantPayment): bigint => lovelaceOf(p.escrow.amount) - p.escrow.releaseFee;
