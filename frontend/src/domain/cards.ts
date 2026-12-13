// The owner's cards, derived from the chain only (never from a tap).
//
// Card k carries x_k, the depth-1 link of position k-1 (lock x_(k-1)). A Pay
// with card k moves the balance into an escrow whose successor is position k
// (lock x_k), which card k+1 pays from. An owner refund of that escrow reveals
// x_(k+1) and lands at position k+1, so card k+1 is skipped; an owner refund
// or recovery with depth 2 skips one card the same way.
//
// So the active position is the newest position the chain reached; every
// earlier card was either used (a Pay spent from its position) or skipped.
import { ADA, type AssetList, balance, type HashChain, type Hex, NEAR_MAX_VALUE_SIZE, type OwnerSnapshot, type TrackedPay } from "gcql";

/** States of a card in the stack. */
export type CardState = "not-written" | "upcoming" | "active" | "paying" | "used" | "skipped";

/** What the owner must act on, shown as "Recover now" on the card. */
export type CardAlert =
  /** A Pay the owner did not mark as theirs: refund before `creditUntil`. */
  | { readonly kind: "refund"; readonly pay: TrackedPay }
  /** Value left at a used position: recover it with depth 2 (disabled while its Pay is open). */
  | { readonly kind: "recover"; readonly position: number; readonly available: boolean };

/** R-OFF-16: what makes a card's value worth a warning (the same conditions a terminal refuses, R-OFF-12). */
export type CardWarning = "split" | "large" | "tokens";

/** The warnings for the UTxOs at a card's position. */
export function cardWarnings(utxos: readonly { readonly value: AssetList; readonly valueSize: number }[]): CardWarning[] {
  const out: CardWarning[] = [];
  if (utxos.length > 1) out.push("split");
  if (utxos.some((u) => u.valueSize >= NEAR_MAX_VALUE_SIZE)) out.push("large");
  if (utxos.some((u) => u.value.some(([policy]) => policy !== ADA))) out.push("tokens");
  return out;
}

export type CardView = {
  /** 1-based card number. */
  readonly number: number;
  /** The chain position the card pays from (number − 1). */
  readonly position: number;
  readonly state: CardState;
  readonly written: boolean;
  /** Value at the card's position (undefined when the chain was not read). */
  readonly balance?: AssetList;
  /** Value held by the open Pay of this card. */
  readonly pending?: AssetList;
  /** The Pay made with this card, if any. */
  readonly pay?: TrackedPay;
  readonly alert?: CardAlert;
  readonly warnings: readonly CardWarning[];
};

/** A Pay that is open, or whose outcome the indexer does not show yet, still holds its card. */
const isOpen = (pay: TrackedPay | undefined): pay is TrackedPay => pay !== undefined && (pay.outcome === "open" || pay.outcome === "unknown");

/** The position whose depth-1 link (card position+1) pays next. */
export function activePosition(snapshot: OwnerSnapshot, chain: HashChain): number {
  const reached = snapshot.positions.filter((p) => p.position === 0 || p.history.length > 0 || p.utxos.length > 0);
  const last = reached.reduce((max, p) => Math.max(max, p.position), 0);
  const at = snapshot.positions.find((p) => p.position === last);
  if (!at?.burned) return last;
  const pay = snapshot.pays.find((p) => p.params.lock === chain.links[last]);
  // An open (or not yet resolved) Pay keeps the card paying; once it ended
  // without a remainder, the next card is the active one.
  return isOpen(pay) ? last : last + 1;
}

/**
 * Every card of the wallet, from card 1 to the furthest written or reached
 * one. `written` are the card numbers written to tags.
 */
export function deriveCards(input: { snapshot: OwnerSnapshot; chain: HashChain; written: ReadonlySet<number> }): CardView[] {
  const { snapshot, chain, written } = input;
  const active = activePosition(snapshot, chain);
  const payAt = new Map<Hex, TrackedPay>(snapshot.pays.map((p) => [p.params.lock, p]));
  const refundable = new Map<Hex, TrackedPay>();
  const recoverable = new Set<Hex>();
  for (const action of snapshot.review.actions) {
    if (action.kind === "refund-escrow") refundable.set(action.pay.params.lock, action.pay);
    else recoverable.add(action.instrument.params.lock);
  }
  const last = Math.max(active + 1, ...written);
  const cards: CardView[] = [];
  for (let number = 1; number <= last; number++) {
    const position = number - 1;
    const lock = chain.links[position]!;
    const view = snapshot.positions.find((p) => p.position === position);
    const pay = payAt.get(lock);
    const open = isOpen(pay);
    let state: CardState;
    if (position === active) state = open ? "paying" : "active";
    else if (position < active) state = pay ? "used" : "skipped";
    else state = written.has(number) ? "upcoming" : "not-written";
    const held = view ? balance(view.utxos.map((u) => u.value)) : position > active ? [] : undefined;
    let alert: CardAlert | undefined;
    const unrecognized = refundable.get(lock);
    if (unrecognized) alert = { kind: "refund", pay: unrecognized };
    else if (view && view.burned && view.utxos.length > 0) alert = { kind: "recover", position, available: recoverable.has(lock) };
    cards.push({
      number,
      position,
      state,
      written: written.has(number),
      ...(held ? { balance: held } : {}),
      ...(open ? { pending: pay.escrowValue } : {}),
      ...(pay ? { pay } : {}),
      ...(alert ? { alert } : {}),
      warnings: view ? cardWarnings(view.utxos) : [],
    });
  }
  return cards;
}

/** True for the card that pays next (active, or paying while its Pay is open). */
export const isCurrent = (c: CardView): boolean => c.state === "active" || c.state === "paying";

/** The card that pays next. */
export const activeCard = (cards: readonly CardView[]): CardView | undefined => cards.find(isCurrent);

/** The card that carries `link`, if it is one of this wallet's cards. */
export function cardOfLink(chain: HashChain, cards: readonly CardView[], link: Hex): { number: number; card?: CardView } | undefined {
  const number = chain.indexOf(link);
  if (number === undefined) return undefined;
  const card = cards.find((c) => c.number === number);
  return card ? { number, card } : { number };
}

/**
 * The next cards to write: `size` card numbers from the first one after the
 * current or a used card that is not written yet.
 */
export function nextWriteBatch(cards: readonly CardView[], written: ReadonlySet<number>, size: number): { first: number; last: number } {
  let first = Math.max(1, ...cards.filter((c) => c.state !== "not-written" && c.state !== "upcoming").map((c) => c.number));
  while (written.has(first)) first++;
  return { first, last: first + size - 1 };
}
