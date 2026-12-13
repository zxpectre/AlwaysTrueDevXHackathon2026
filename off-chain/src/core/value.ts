// Multi-asset arithmetic on `AssetList` (the on-chain shape of a value).
//
// The validator accepts `E.amount` only in canonical form (R-PAY-01,
// `on-chain/lib/gcql/value.ak`): policies strictly ascending, each with at
// least one asset; asset names strictly ascending within their policy; no
// quantity equal to 0. ADA is the empty policy with the empty asset name.
// Every function here returns canonical lists, so an `amount` built with them
// is always accepted by the canonical-form check.
import { AssetName, Assets, PolicyId } from "@evolution-sdk/evolution";

import type { AssetList, Hex, TokenList } from "./types.js";

/** The empty policy and asset name under which ADA is listed. */
export const ADA: Hex = "";

/** Byte-wise order of two hex strings (what `less_than_bytearray` does). */
export const compareHex = (a: Hex, b: Hex): number => (a < b ? -1 : a > b ? 1 : 0);

type Flat = Map<string, bigint>;
const key = (policy: Hex, name: Hex) => `${policy}.${name}`;

function flatten(list: AssetList): Flat {
  const flat: Flat = new Map();
  for (const [policy, tokens] of list) {
    for (const [name, qty] of tokens) flat.set(key(policy, name), (flat.get(key(policy, name)) ?? 0n) + qty);
  }
  return flat;
}

function fromFlat(flat: Flat): AssetList {
  const byPolicy = new Map<Hex, Array<readonly [Hex, bigint]>>();
  for (const [k, qty] of flat) {
    if (qty === 0n) continue;
    const [policy, name] = k.split(".") as [Hex, Hex];
    byPolicy.set(policy, [...(byPolicy.get(policy) ?? []), [name, qty] as const]);
  }
  return [...byPolicy.entries()]
    .sort(([a], [b]) => compareHex(a, b))
    .map(([policy, tokens]) => [policy, [...tokens].sort(([a], [b]) => compareHex(a, b))] as const);
}

/** The canonical form of `list`: merged, sorted, without zero quantities. */
export const canonical = (list: AssetList): AssetList => fromFlat(flatten(list));

/** True when `list` is already in canonical form (R-PAY-01). */
export function isCanonical(list: AssetList): boolean {
  for (let i = 0; i < list.length; i++) {
    const [policy, tokens] = list[i]!;
    if (i > 0 && compareHex(list[i - 1]![0], policy) >= 0) return false;
    if (tokens.length === 0) return false;
    for (let j = 0; j < tokens.length; j++) {
      if (tokens[j]![1] === 0n) return false;
      if (j > 0 && compareHex(tokens[j - 1]![0], tokens[j]![0]) >= 0) return false;
    }
  }
  return true;
}

export const lovelace = (amount: bigint): AssetList => canonical([[ADA, [[ADA, amount]]]]);

export const lovelaceOf = (list: AssetList): bigint => flatten(list).get(key(ADA, ADA)) ?? 0n;

export function quantityOf(list: AssetList, policy: Hex, name: Hex): bigint {
  return flatten(list).get(key(policy, name)) ?? 0n;
}

export function add(a: AssetList, b: AssetList): AssetList {
  const flat = flatten(a);
  for (const [k, qty] of flatten(b)) flat.set(k, (flat.get(k) ?? 0n) + qty);
  return fromFlat(flat);
}

export function negate(list: AssetList): AssetList {
  return list.map(([policy, tokens]) => [policy, tokens.map(([name, qty]) => [name, -qty] as const)] as const);
}

export const subtract = (a: AssetList, b: AssetList): AssetList => add(a, negate(b));

export const isEmpty = (list: AssetList): boolean => canonical(list).length === 0;

/** Every quantity is ≥ 0. */
export const allNonNegative = (list: AssetList): boolean => [...flatten(list).values()].every((q) => q >= 0n);

/** R-PAY-01: canonical, every quantity positive and not above `balance`. */
export function isWithin(amount: AssetList, balance: AssetList): boolean {
  if (!isCanonical(amount)) return false;
  const held = flatten(balance);
  for (const [k, qty] of flatten(amount)) {
    if (qty < 0n || qty > (held.get(k) ?? 0n)) return false;
  }
  return true;
}

/** Number of distinct non-ADA assets. */
export function nonAdaAssetCount(list: AssetList): number {
  return [...flatten(list).entries()].filter(([k, qty]) => k !== key(ADA, ADA) && qty !== 0n).length;
}

/** `list` without its ADA. */
export const withoutLovelace = (list: AssetList): AssetList => canonical(list.filter(([policy]) => policy !== ADA));

/** True when two values hold the same quantities. */
export const equals = (a: AssetList, b: AssetList): boolean => isEmpty(subtract(a, b));

/**
 * DEF-VALUE-MATCH: `actual` holds exactly the owed quantity of every non-ADA
 * asset, no other non-ADA asset, and at least the owed ADA.
 */
export function matches(actual: AssetList, owed: AssetList): boolean {
  return equals(withoutLovelace(actual), withoutLovelace(owed)) && lovelaceOf(actual) >= lovelaceOf(owed);
}

// ── Evolution SDK `Assets` ───────────────────────────────────────────────────

export function fromAssets(assets: Assets.Assets): AssetList {
  const flat: Flat = new Map([[key(ADA, ADA), Assets.lovelaceOf(assets)]]);
  for (const [policy, name, qty] of Assets.flatten(Assets.withoutLovelace(assets))) {
    flat.set(key(PolicyId.toHex(policy), AssetName.toHex(name)), qty);
  }
  return fromFlat(flat);
}

export function toAssets(list: AssetList): Assets.Assets {
  let assets = Assets.fromLovelace(lovelaceOf(list));
  for (const [policy, tokens] of list) {
    if (policy === ADA) continue;
    for (const [name, qty] of tokens) assets = Assets.addByHex(assets, policy, name, qty);
  }
  return assets;
}

/** Tokens of `list` under `policy`. */
export const tokensOf = (list: AssetList, policy: Hex): TokenList => canonical(list).find(([p]) => p === policy)?.[1] ?? [];
