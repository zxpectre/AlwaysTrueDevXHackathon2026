// Every transaction the app submits, built and evaluated locally by the
// protocol library (R-OFF-08) with the user's external wallet paying the
// network fee, then signed and submitted by that wallet.
//
// Owner side: fund a card, refund a Pay it does not recognize, recover value
// left at a used card, lock a card. Merchant side: charge a card, collect,
// refund. Each returns the submitted tx hash; errors are mapped to one line
// for the user (`userError`).
import {
  type AssetList,
  type EscrowParams,
  type HashChain,
  type Hex,
  type InstrumentParams,
  lovelace,
  type ObservedPay,
  ProtocolError,
  recoveryLink,
  escrowRefundLink,
  type TerminalPolicy,
  withLock,
  PARAMS_VERSION,
} from "gcql";

import type { StringKey } from "../i18n/strings";
import { WalletError, type ConnectedWallet } from "../wallet/types";
import { contractFor, type NetworkSession } from "./network";

/** The base parameters of a wallet's chain (the lock varies per position). */
export const baseParams = (w: { cancelWindow: bigint; creditWindow: bigint }, netId: 0 | 1, chain: HashChain): InstrumentParams => ({
  ver: PARAMS_VERSION,
  netId: BigInt(netId),
  lock: chain.lock0,
  cancelWindow: w.cancelWindow,
  creditWindow: w.creditWindow,
});

/** Parameters of `position` of a wallet's chain. */
export const positionParams = (base: InstrumentParams, chain: HashChain, position: number): InstrumentParams => withLock(base, chain.links[position]!);

async function submit(wallet: ConnectedWallet, build: Promise<{ txCbor: Hex }>): Promise<Hex> {
  const built = await build;
  return wallet.signAndSubmit(built.txCbor);
}

// ── Owner ────────────────────────────────────────────────────────────────────

/** Add funds to the card of `position` in a single deposit (R-OFF-05, R-OFF-09: only the active card is offered). */
export function fundCard(s: NetworkSession, wallet: ConnectedWallet, params: InstrumentParams, amount: bigint, devWindows: boolean): Promise<Hex> {
  return submit(wallet, contractFor(s, wallet).createInstrument({ params, deposit: lovelace(amount), devWindows }));
}

/** Refund a Pay the owner did not make (OP-REFUND-ESCROW-EARLY/LATE with the owner's link, R-OFF-01). */
export function refundPayment(s: NetworkSession, wallet: ConnectedWallet, chain: HashChain, base: InstrumentParams, pay: ObservedPay): Promise<Hex> {
  // Only the position the Pay spent is offered as the owner's (R-OFF-01); a foreign lock offers none and the library refuses.
  const position = chain.indexOf(pay.params.lock);
  const owned = position === undefined ? [] : [positionParams(base, chain, position)];
  return submit(wallet, contractFor(s, wallet).escrowRefundOwner({ pay, owned, link: escrowRefundLink(chain, pay.escrow) }));
}

/** Move the balance of `position` two cards ahead with the depth-2 link (OP-REFUND-OWNER): Lock card and Recover. */
export function moveForward(s: NetworkSession, wallet: ConnectedWallet, chain: HashChain, base: InstrumentParams, position: number): Promise<Hex> {
  const params = positionParams(base, chain, position);
  return submit(wallet, contractFor(s, wallet).refundOwner({ params, link: recoveryLink(chain, params) }));
}

// ── Merchant ─────────────────────────────────────────────────────────────────

export type ChargeResult = { txHash: Hex; escrow: EscrowParams; escrowRef: { txHash: Hex; outputIndex: number } };

/** Charge a card (OP-PAY) after the terminal checks (R-OFF-12). */
export async function chargeCard(
  s: NetworkSession,
  wallet: ConnectedWallet,
  input: { params: InstrumentParams; link: Hex; amount: AssetList; policy: TerminalPolicy },
): Promise<ChargeResult> {
  const built = await contractFor(s, wallet).pay({ params: input.params, link: input.link, merchantAddr: wallet.plutusAddress, amount: input.amount, terminalPolicy: input.policy });
  const txHash = await wallet.signAndSubmit(built.txCbor);
  return { txHash, escrow: built.escrow, escrowRef: { txHash, outputIndex: built.escrowRef.outputIndex } };
}

/** Collect a payment after it is available (OP-RELEASE). */
export const collect = (s: NetworkSession, wallet: ConnectedWallet, escrow: EscrowParams): Promise<Hex> => submit(wallet, contractFor(s, wallet).release({ escrow }));

/** Refund a payment as the merchant (OP-REFUND-ESCROW-EARLY/LATE, signed by the merchant key). */
export const refundAsMerchant = (s: NetworkSession, wallet: ConnectedWallet, escrow: EscrowParams): Promise<Hex> => submit(wallet, contractFor(s, wallet).escrowRefundMerchant({ escrow }));

// ── Errors ───────────────────────────────────────────────────────────────────

/** The one-line message for a failed operation. */
export function userError(error: unknown): StringKey {
  if (error instanceof WalletError) return error.reason === "refused" ? "error.walletRefused" : error.reason === "wrong-network" ? "connect.wrongNetwork" : "error.generic";
  // Refund and validity windows are the protocol's R-TIME rules.
  if (error instanceof ProtocolError && error.anchor.startsWith("R-TIME")) return "error.expired";
  // Coin selection and wallet refusals come from the SDK and from each CIP-30 wallet, as text only.
  const text = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (/insufficient|not enough|balance|coin selection|utxo.*select/.test(text)) return "error.insufficient";
  if (/refus|declin|reject|user cancel/.test(text)) return "error.walletRefused";
  return "error.generic";
}
