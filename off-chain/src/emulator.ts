// An in-memory ledger: a Provider over a UTxO map, and read-only clients for
// named parties. `submit` applies a built transaction (spends its inputs,
// adds its outputs) without checking signatures or the validity interval;
// phase 2 runs for real when the builder evaluates the scripts with the local
// UPLC evaluator, under the given protocol parameters' cost models.
//
// Used by the offline tests and by `measureBudget` (R-OFF-02 at deploy time,
// against the live parameters of the target network). Browser-safe.
import { Address, Assets, Bytes, type Client, Script, Transaction, TransactionHash, UTxO } from "@evolution-sdk/evolution";
import { makeTxBuilder } from "@evolution-sdk/evolution/sdk/builders/TransactionBuilder";
import { preview } from "@evolution-sdk/evolution/sdk/client/Chain";
import type { ProtocolParameters } from "@evolution-sdk/evolution/sdk/provider/Provider";
import { Effect } from "effect";

import { toAddress } from "./core/address.js";
import { blake2b224, toHex } from "./core/hash.js";
import type { Hex, OutRef, PlutusAddress } from "./core/types.js";
import { observeTx, txHashOf } from "./txview.js";

export const CHAIN = preview;

/** A key-hash party: deterministic 28-byte key hash and enterprise address. */
export type Party = { readonly name: string; readonly keyHash: Hex; readonly address: PlutusAddress };

export const party = (name: string): Party => {
  const keyHash = toHex(blake2b224(new TextEncoder().encode(name)));
  return { name, keyHash, address: { payment: { type: "key", hash: keyHash } } };
};

const keyOf = (txHash: string, index: bigint | number) => `${txHash}#${index}`;

export class Emulator {
  constructor(readonly protocolParams: ProtocolParameters) {}

  readonly utxos = new Map<string, UTxO.UTxO>();
  /** Every applied transaction, and the transactions that touched each address (bech32). */
  readonly txs = new Map<string, Hex>();
  readonly history = new Map<string, Hex[]>();
  private genesisCount = 0;

  /** An independent copy of this ledger (UTxOs are immutable, so the maps are copied shallowly). */
  clone(): Emulator {
    const copy = new Emulator(this.protocolParams);
    for (const [k, v] of this.utxos) copy.utxos.set(k, v);
    for (const [k, v] of this.txs) copy.txs.set(k, v);
    for (const [k, v] of this.history) copy.history.set(k, [...v]);
    copy.genesisCount = this.genesisCount;
    return copy;
  }

  /** Credit `lovelace` to `address` from a synthetic genesis transaction. */
  fund(address: PlutusAddress, lovelace: bigint, assets?: Assets.Assets, datumOption?: UTxO.UTxO["datumOption"]): OutRef {
    const txHash = toHex(blake2b224(new TextEncoder().encode(`genesis-${this.genesisCount++}`))).padEnd(64, "0");
    const utxo = new UTxO.UTxO({
      transactionId: TransactionHash.fromHex(txHash),
      index: 0n,
      address: toAddress(address, CHAIN.id),
      assets: assets ? Assets.merge(Assets.fromLovelace(lovelace), assets) : Assets.fromLovelace(lovelace),
      datumOption,
    });
    this.utxos.set(keyOf(txHash, 0), utxo);
    return { txHash, outputIndex: 0 };
  }

  /** Credit `lovelace` to `address` at a chosen output reference (to rebuild a real deployment's seed). */
  place(ref: OutRef, address: PlutusAddress, lovelace: bigint): void {
    const utxo = new UTxO.UTxO({ transactionId: TransactionHash.fromHex(ref.txHash), index: BigInt(ref.outputIndex), address: toAddress(address, CHAIN.id), assets: Assets.fromLovelace(lovelace) });
    this.utxos.set(keyOf(ref.txHash, ref.outputIndex), utxo);
  }

  at(address: PlutusAddress): UTxO.UTxO[] {
    const target = Address.toBech32(toAddress(address, CHAIN.id));
    return [...this.utxos.values()].filter((u) => Address.toBech32(u.address) === target);
  }

  /** Apply a built transaction to the ledger. Returns its id. */
  submit(txCbor: Hex): Hex {
    const tx = Transaction.fromCBORHex(txCbor);
    const txHash = txHashOf(txCbor);
    const touched = new Set<string>();
    for (const input of tx.body.inputs) {
      const key = keyOf(TransactionHash.toHex(input.transactionId), input.index);
      const spent = this.utxos.get(key);
      if (!spent || !this.utxos.delete(key)) throw new Error(`Input ${key} is not in the ledger (double spend?)`);
      touched.add(Address.toBech32(spent.address));
    }
    for (const o of tx.body.outputs) touched.add(Address.toBech32(o.address));
    for (const bech of touched) this.history.set(bech, [...(this.history.get(bech) ?? []), txHash]);
    this.txs.set(txHash, txCbor);
    tx.body.outputs.forEach((o, index) => {
      this.utxos.set(
        keyOf(txHash, index),
        new UTxO.UTxO({
          transactionId: TransactionHash.fromHex(txHash),
          index: BigInt(index),
          address: o.address,
          assets: o.assets,
          datumOption: o.datumOption,
          scriptRef: o.scriptRef ? Script.fromCBOR(o.scriptRef.bytes) : undefined,
        }),
      );
    });
    return txHash;
  }

  /** A chain index over the applied transactions (watch.ts). */
  readonly index = {
    observedTx: async (txHash: Hex) => {
      const cbor = this.txs.get(txHash);
      return cbor ? observeTx(cbor) : undefined;
    },
    addressTxs: async (bech32: string) => this.history.get(bech32) ?? [],
  };

  private readonly provider = (() => {
    const getUtxos = (target: Address.Address | { hash: Uint8Array }) => {
      if (target instanceof Address.Address) {
        const bech = Address.toBech32(target);
        return [...this.utxos.values()].filter((u) => Address.toBech32(u.address) === bech);
      }
      const hex = Bytes.toHex(target.hash);
      return [...this.utxos.values()].filter((u) => Bytes.toHex(u.address.paymentCredential.hash) === hex);
    };
    const unitOf = (u: UTxO.UTxO, unit: string) => Assets.flatten(u.assets).some(([p, n, q]) => q > 0n && toHex(p.hash) + toHex(n.bytes) === unit);
    const effect = {
      getProtocolParameters: () => Effect.succeed(this.protocolParams),
      getUtxos: (target: Address.Address) => Effect.succeed(getUtxos(target)),
      getUtxosWithUnit: (target: Address.Address, unit: string) => Effect.succeed(getUtxos(target).filter((u) => unitOf(u, unit))),
      getUtxoByUnit: (unit: string) => {
        const found = [...this.utxos.values()].find((u) => unitOf(u, unit));
        return found ? Effect.succeed(found) : Effect.die(new Error(`No UTxO holds ${unit}`));
      },
      getUtxosByOutRef: (inputs: ReadonlyArray<{ transactionId: TransactionHash.TransactionHash; index: bigint }>) =>
        Effect.succeed(inputs.map((i) => this.utxos.get(keyOf(TransactionHash.toHex(i.transactionId), i.index))).filter((u): u is UTxO.UTxO => u !== undefined)),
      getDelegation: () => Effect.succeed({ poolId: null, rewards: 0n }),
      getDatum: () => Effect.die(new Error("datum hashes are not supported")),
      awaitTx: () => Effect.succeed(true),
      submitTx: (tx: Transaction.Transaction) => Effect.succeed(TransactionHash.fromHex(this.submit(Transaction.toCBORHex(tx)))),
      evaluateTx: () => Effect.die(new Error("the emulator evaluates locally")),
    };
    const promises = Object.fromEntries(Object.entries(effect).map(([k, f]) => [k, (...args: unknown[]) => Effect.runPromise((f as (...a: unknown[]) => Effect.Effect<unknown>)(...args))]));
    return { ...promises, effect } as unknown as Client.ReadOnlyClient;
  })();

  /** A read-only client whose wallet is `who`'s address (enough to build; the emulator does not check signatures). */
  client(who: Party): Client.ReadOnlyClient {
    const address = toAddress(who.address, CHAIN.id);
    const wallet = {
      type: "read-only" as const,
      address: async () => address,
      rewardAddress: async () => null,
      effect: { address: () => Effect.succeed(address), rewardAddress: () => Effect.succeed(null) },
    };
    const provider = this.provider;
    return {
      ...provider,
      chain: CHAIN,
      address: wallet.address,
      rewardAddress: wallet.rewardAddress,
      getWalletUtxos: async () => this.at(who.address),
      getWalletDelegation: async () => ({ poolId: null, rewards: 0n }),
      newTx: () => makeTxBuilder({ wallet, provider, chain: CHAIN } as never),
      effect: { ...provider.effect, ...wallet.effect, getWalletUtxos: () => Effect.succeed(this.at(who.address)) },
    } as unknown as Client.ReadOnlyClient;
  }
}
