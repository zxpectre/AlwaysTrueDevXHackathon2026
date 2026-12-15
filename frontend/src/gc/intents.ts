// The GCScript intents the app launches in GameChanger Wallet. Each export is
// named exactly like the intent and returns the strict JSON script; its
// arguments come from `plan.ts`. The wallet builds, balances (fees and
// collateral), signs and submits; the app never holds the user's keys.
//
// Shared shape of a transaction intent:
//   network → preprod guard → current slot/address → argument checks →
//   Plutus Data (redeemer, settlement marker) → protocol address → buildTx →
//   signTxs (detailedPermissions: false) → submitTxs (noWait, extras, noFail) → receipt.
// The wallet submits and returns at once (`noWait`): the app follows each
// transaction on chain until it is confirmed (or reported not completed).
//
// Protocol notes kept by every intent:
// - Protocol outputs carry neither datum nor reference script; merchant and
//   treasury settlements carry the inline marker Constr0[spentTxHash, index]
//   of the lowest spent input (a merchant that is a card is paid the same
//   way: R-OUT-02 allows exactly that datum there).
// - Every protocol UTxO of the spent address is an input (R-OFF-07), each
//   with its own redeemer entry; more than fit in one transaction are spent
//   by several child transactions revealing the same link, signed and
//   submitted together (`payAll`, `refundOwnerAll`).
// - Values are whole asset lists (ADA and tokens), never ADA alone.
// - The gcql reference script is declared once, in the Plutus witness, with
//   its `scriptSize` (the wallet needs it; repeating the same input in
//   `referenceInputs` makes the wallet report two different script sizes).
// - Output positions are read from `build.indexMap`, never assumed.
import type { DataJson } from "./data";

/** A strict GCScript program (JSON). */
export type Gcscript = { readonly type: "script"; readonly exportAs: string; readonly args: object; readonly run: object; readonly [key: string]: unknown };

/** Identifies the app's argument layout; every intent checks it. */
export const PREPARED_BY = "gc-card-web-v1";

/** Where the gcql validator lives on chain, as the intents need it. */
export type DeploymentArgs = {
  readonly network: "preprod";
  readonly gcqlHash: string;
  readonly reference: { readonly txHash: string; readonly index: number; readonly scriptSize: number };
  /** Bech32 fallback treasury (fee source of new Pays and rescues, R-SET-02). */
  readonly treasury: string;
};

/** One asset of an output, as the wallet reads it (ADA is policy "ada", asset "ada"). */
export type AssetArgs = { readonly policyId: string; readonly assetName?: string; readonly assetNameHex?: string; readonly quantity: string };
/** A protocol output: the address's stake credential, its lovelace and every asset it holds. */
export type StateArgs = { readonly stakeHash: string; readonly balance: string; readonly assets: readonly AssetArgs[] };
export type OutRefArgs = { readonly txHash: string; readonly index: number };
/** A payment to an address: its lovelace and every asset it receives. */
export type PayoutArgs = { readonly address: string; readonly lovelace: string; readonly assets: readonly AssetArgs[] };

type Common = { readonly preparedBy: string; readonly runId: string; readonly wallet: string; readonly deployment: DeploymentArgs };
type Spend = Common & { readonly sources: readonly OutRefArgs[]; readonly redeemerData: DataJson; readonly markerData: DataJson; readonly successor: StateArgs };
type Timed = { readonly fromSlot: string; readonly untilSlot: string };

export type FundArgs = Common & { readonly state: StateArgs & { readonly paramsData: DataJson; readonly paramsCbor: string }; readonly windows: { readonly cancel: string; readonly credit: string }; readonly devWindows: boolean };
export type PayArgs = Spend & Timed;
export type RefundOwnerArgs = Spend;
export type RefundRescueArgs = Spend & { readonly fee: PayoutArgs };
export type ReleaseArgs = Spend & Timed & { readonly merchant: PayoutArgs; readonly treasury: PayoutArgs; readonly emptySuccessor: boolean };
export type EscrowRefundArgs = Spend & Timed;
export type EscrowRefundLateArgs = Spend & Timed & { readonly fee: PayoutArgs };
export type MerchantRefundArgs = EscrowRefundArgs & { readonly merchantKeyHash: string };
export type MerchantRefundLateArgs = EscrowRefundLateArgs & { readonly merchantKeyHash: string };
export type PrepareWalletArgs = { readonly preparedBy: string; readonly runId: string; readonly collateralLovelace: string; readonly workingLovelace: string };
export type ConnectArgs = { readonly preparedBy: string; readonly runId: string };

const REGENERATE = "These arguments are missing or inconsistent. Start the action again from GC Card.";
const EXPIRED = "This plan has expired. Start the action again from GC Card.";
const TOO_EARLY = "This action is not valid yet. Wait until it becomes available in GC Card.";

const ada = (quantity: string) => [{ policyId: "ada", assetName: "ada", quantity }];
/** The asset list at `path` (`AssetArgs[]`). */
const assetsAt = (path: string) => `{get('${path}.assets')}`;

/** Network guard, slot and current address: the first nodes of every intent. */
const context = {
  network: { type: "getNetworkInfo" },
  preprod: { type: "macro", run: "{assert(eq(get('cache.network.networkTag'),'preprod'),'GC Card runs on Cardano Pre-Production Testnet. Select it in GameChanger Wallet.')}" },
  slot: { type: "getCurrentSlot" },
  address: { type: "getCurrentAddress" },
};

/** The arguments were prepared by this app for this wallet (the role's wallet must run the intent). */
const checkArgs = {
  type: "macro",
  run: `{assert(and(eq(get('args.preparedBy'),'${PREPARED_BY}'),eq(get('args.deployment.network'),'preprod'),not(isEmptyString(get('args.deployment.gcqlHash'))),eq(get('cache.address'),get('args.wallet'))),'${REGENERATE} Use the wallet connected to GC Card.')}`,
};

const notExpired = { type: "macro", run: `{assert(cmpBigNum('lt',get('cache.slot'),subBigNum(get('args.untilSlot'),'30')),'${EXPIRED}')}` };
const phase = { type: "macro", run: `{assert(cmpBigNum('gte',get('cache.slot'),get('args.fromSlot')),'${TOO_EARLY}')}` };

const plutusData = (path: string) => ({ type: "plutusData", data: { fromJSON: { schema: 1, obj: `{get('${path}')}` } } });

const protocolAddress = (name: string, stakePath: string) => ({
  type: "buildAddress",
  name,
  addr: { spendScriptHashHex: "{get('args.deployment.gcqlHash')}", stakeScriptHashHex: `{get('${stakePath}')}` },
});

/** The item ID of the `i`-th spent protocol UTxO: its input and the redeemer entry that consumes it share it. */
export const sourceKey = (i: number): string => `source${i}`;

/** How many protocol UTxOs `args` spends (none when the shape is sampled without arguments). */
const sourceCount = (args: object): number => {
  const sources = (args as { sources?: unknown }).sources;
  return Array.isArray(sources) ? sources.length : 0;
};

/**
 * The gcql reference script, declared once with its size, and one redeemer
 * entry per spent protocol UTxO (each consumes exactly its own input ID).
 */
const gcqlWitness = (count: number) => ({
  plutus: {
    scripts: [
      {
        input: { txHash: "{get('args.deployment.reference.txHash')}", index: "{get('args.deployment.reference.index')}" },
        scriptHashHex: "{get('args.deployment.gcqlHash')}",
        lang: "plutus_v3",
        scriptSize: "{get('args.deployment.reference.scriptSize')}",
      },
    ],
    consumers: Array.from({ length: count }, (_, i) => ({ scriptHashHex: "{get('args.deployment.gcqlHash')}", redeemer: { type: "spend", itemIdPattern: sourceKey(i), dataHex: "{get('cache.redeemer.dataHex')}" } })),
  },
});

/** Every spent protocol UTxO, each with its own item ID. */
const sourceInputs = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [sourceKey(i), { txHash: `{get('args.sources.${i}.txHash')}`, index: `{get('args.sources.${i}.index')}`, idPattern: sourceKey(i) }]));

/** Inputs and witnesses of a transaction spending the protocol UTxOs of `args`. */
const spending = (args: object) => {
  const count = sourceCount(args);
  return { inputs: sourceInputs(count), witnesses: gcqlWitness(count) };
};
const ttl = { from: "{get('args.fromSlot')}", until: "{get('args.untilSlot')}" };
const options = { collateralCoinSelection: "LASLAD", autoProvision: { workspaceNativeScript: true }, autoOptionalSigners: { nativeScript: true } };

/** A protocol output with every asset of `path`: no datum, no reference script. */
const protocolOutput = (path: string, disabled?: string) => ({ idPattern: "protocol", address: "{get('cache.protocol')}", assets: assetsAt(path), ...(disabled ? { disabled } : {}) });
/** A settlement to a merchant (an address or a card) or a treasury, carrying the marker of the spent input. */
const settlement = (path: string) => ({ address: `{get('${path}.address')}`, assets: assetsAt(path), datum: { datumHex: "{get('cache.marker.dataHex')}" } });

/** Submit without waiting for confirmations, keeping each transaction's submission error in the report. */
const submit = { type: "submitTxs", txs: "{get('cache.sign')}", mode: "noWait", extras: true, noFail: true };

/** Sign, submit and export the receipt. */
const finish = {
  sign: { type: "signTxs", detailedPermissions: false, txs: { transaction: "{get('cache.build.txHex')}" } },
  submit,
  receipt: {
    type: "macro",
    run: {
      runId: "{get('args.runId')}",
      address: "{get('cache.address')}",
      txHash: "{get('cache.build.txHash')}",
      indexMap: "{get('cache.build.indexMap.output')}",
      transactions: "{get('cache.submit.txsExtended')}",
    },
  },
};

const script = (exportAs: string, title: string, args: object, run: object): Gcscript => ({
  type: "script",
  title,
  description: "GC Card on Cardano Preprod. Review the amounts, addresses and fees before approving.",
  args,
  exportAs,
  return: { mode: "last" },
  isolateCache: true,
  run,
});

// ── Wallet ───────────────────────────────────────────────────────────────────

/** Read the wallet's network, address and payment key (a key wallet on Preprod). */
export const connect = (args: ConnectArgs): Gcscript =>
  script("connect", "GC Card · Connect wallet", args, {
    ...context,
    info: { type: "macro", run: "{getAddressInfo(get('cache.address'))}" },
    key: { type: "macro", run: "{assert(and(eq(get('cache.info.isPaymentKey'),true),eq(get('cache.info.networkId'),0)),'GC Card needs a Preprod wallet with a payment key.')}" },
    receipt: {
      type: "macro",
      run: { runId: "{get('args.runId')}", network: "preprod", address: "{get('cache.address')}", paymentKeyHash: "{get('cache.info.paymentKeyHash')}", slot: "{get('cache.slot')}" },
    },
  });

/** Split own ADA into a collateral UTxO and a working UTxO: Plutus spends need a separate collateral input. */
export const prepareWallet = (args: PrepareWalletArgs): Gcscript =>
  script("prepareWallet", "GC Card · Prepare wallet", args, {
    ...context,
    validate: { type: "macro", run: "{assert(and(cmpBigNum('gte',get('args.collateralLovelace'),'5000000'),cmpBigNum('gte',get('args.workingLovelace'),'5000000')),'Allocate at least 5 ADA to each UTxO.')}" },
    build: {
      type: "buildTx",
      tx: {
        outputs: {
          collateral: { idPattern: "collateral", address: "{get('cache.address')}", assets: ada("{get('args.collateralLovelace')}") },
          working: { idPattern: "working", address: "{get('cache.address')}", assets: ada("{get('args.workingLovelace')}") },
        },
        options: { autoProvision: { workspaceNativeScript: true }, autoOptionalSigners: { nativeScript: true } },
      },
    },
    ...finish,
  });

// ── Owner ────────────────────────────────────────────────────────────────────

/** Fund a card: one deposit to the instrument address (R-OFF-05), owner windows checked (R-OFF-11). */
export const fund = (args: FundArgs): Gcscript =>
  script("fund", "GC Card · Add funds", args, {
    ...context,
    validate: checkArgs,
    ownerWindows: {
      type: "macro",
      run: "{assert(or(and(cmpBigNum('gte',get('args.windows.credit'),'3600000'),cmpBigNum('gte',subBigNum(get('args.windows.credit'),get('args.windows.cancel')),'1800000')),and(eq(get('args.devWindows'),true),eq(get('cache.network.networkTag'),'preprod'))),'Refund windows: at least 1 hour, 30 minutes apart (short test windows only on Preprod).')}",
    },
    params: plutusData("args.state.paramsData"),
    cbor: { type: "macro", run: `{assert(eq(get('cache.params.dataHex'),get('args.state.paramsCbor')),'${REGENERATE}')}` },
    protocol: protocolAddress("GC Card", "args.state.stakeHash"),
    build: { type: "buildTx", tx: { outputs: { protocol: protocolOutput("args.state") }, options } },
    ...finish,
  });

/** Lock card / Recover (OP-REFUND-OWNER): depth-2 link, the whole balance to the successor. */
export const refundOwner = (args: RefundOwnerArgs): Gcscript =>
  script("refundOwner", "GC Card · Move card balance forward", args, {
    ...context,
    validate: checkArgs,
    redeemer: plutusData("args.redeemerData"),
    protocol: protocolAddress("GC Card successor", "args.successor.stakeHash"),
    build: { type: "buildTx", tx: { ...spending(args), outputs: { protocol: protocolOutput("args.successor") }, options } },
    ...finish,
  });

/** OP-REFUND-RESCUE: depth-1 link; the submitter pays the sweep fee to the fallback treasury. */
export const refundRescue = (args: RefundRescueArgs): Gcscript =>
  script("refundRescue", "GC Card · Rescue card balance", args, {
    ...context,
    validate: checkArgs,
    redeemer: plutusData("args.redeemerData"),
    marker: plutusData("args.markerData"),
    protocol: protocolAddress("GC Card successor", "args.successor.stakeHash"),
    build: {
      type: "buildTx",
      tx: { ...spending(args), outputs: { protocol: protocolOutput("args.successor"), treasury: settlement("args.fee") }, options },
    },
    ...finish,
  });

// ── Merchant ─────────────────────────────────────────────────────────────────

/**
 * OP-PAY: the terminal moves the whole balance into the escrow (fallback fee
 * source). `title` names it in the wallet: a charge, or the owner's send.
 */
export const pay = (args: PayArgs, title = "GC Card · Charge card"): Gcscript =>
  script("pay", title, args, {
    ...context,
    validate: checkArgs,
    notExpired,
    redeemer: plutusData("args.redeemerData"),
    protocol: protocolAddress("GC Card escrow", "args.successor.stakeHash"),
    build: { type: "buildTx", tx: { ...spending(args), ttl, outputs: { protocol: protocolOutput("args.successor") }, options } },
    ...finish,
  });

/** OP-RELEASE after creditUntil: merchant and treasury settlements, remainder (if any) to the successor. */
export const release = (args: ReleaseArgs, title = "GC Card · Collect payment"): Gcscript => script("release", title, args, { ...releaseRun(args), ...finish });

/** `items` is keyed by `batchKey(i)`, so each child reads its own arguments by name. */
export type BatchArgs<T> = Common & { readonly items: Readonly<Record<string, T>> };
export type ReleaseAllArgs = BatchArgs<ReleaseArgs>;
export type PayAllArgs = BatchArgs<PayArgs>;
export type RefundOwnerAllArgs = BatchArgs<RefundOwnerArgs>;

/** The key of the `i`-th transaction of a batch run (in the script, its signature and its receipt). */
export const batchKey = (i: number): string => `p${i}`;

/**
 * Several transactions with one approval: each is built by an isolated child
 * script with its own arguments, then one signature and one submission for
 * all of them. The receipt reports each transaction separately: one may fail
 * while the others land. `child` is the run of one transaction.
 */
function batch<T extends object>(exportAs: string, title: string, args: BatchArgs<T>, child: (itemArgs: T) => object): Gcscript {
  const items = args.items ?? {};
  const keys = Object.keys(items);
  const children = Object.fromEntries(keys.map((k) => [k, { type: "script", isolateCache: true, args: `{get('args.items.${k}')}`, return: { mode: "last" }, run: child(items[k]!) }]));
  return script(exportAs, title, args, {
    ...context,
    validate: checkArgs,
    ...children,
    sign: { type: "signTxs", detailedPermissions: false, txs: Object.fromEntries(keys.map((k) => [k, `{get('cache.${k}.txHex')}`])) },
    submit,
    receipt: {
      type: "macro",
      run: {
        runId: "{get('args.runId')}",
        address: "{get('cache.address')}",
        items: Object.fromEntries(keys.map((k) => [k, { txHash: `{get('cache.${k}.txHash')}`, indexMap: `{get('cache.${k}.indexMap.output')}` }])),
        transactions: "{get('cache.submit.txsExtended')}",
      },
    },
  });
}

/** The run of one OP-RELEASE (also each child of Collect all). */
const releaseRun = (args: object) => ({
  ...context,
  validate: checkArgs,
  phase,
  notExpired,
  redeemer: plutusData("args.redeemerData"),
  marker: plutusData("args.markerData"),
  protocol: protocolAddress("GC Card successor", "args.successor.stakeHash"),
  build: {
    type: "buildTx",
    tx: {
      ...spending(args),
      ttl,
      outputs: { merchant: settlement("args.merchant"), treasury: settlement("args.treasury"), protocol: protocolOutput("args.successor", "{get('args.emptySuccessor')}") },
      options,
    },
  },
});

/** Collect all: one OP-RELEASE transaction per payment (an escrow spend has exactly one script input, R-INP-02). */
export const releaseAll = (args: ReleaseAllArgs): Gcscript => batch("releaseAll", "GC Card · Collect all payments", args, releaseRun);

/**
 * OP-PAY of a card whose UTxOs do not fit in one transaction (R-OFF-07): one
 * Pay per group of UTxOs, each revealing the same link (so each escrow has
 * the same successor and destination), signed and submitted together.
 */
export const payAll = (args: PayAllArgs, title = "GC Card · Send from your card"): Gcscript =>
  batch("payAll", title, args, (item) => ({
    ...context,
    validate: checkArgs,
    notExpired,
    redeemer: plutusData("args.redeemerData"),
    protocol: protocolAddress("GC Card escrow", "args.successor.stakeHash"),
    build: { type: "buildTx", tx: { ...spending(item), ttl, outputs: { protocol: protocolOutput("args.successor") }, options } },
  }));

/** OP-REFUND-OWNER of a card whose UTxOs do not fit in one transaction (R-OFF-07): one move per group, same link, one approval. */
export const refundOwnerAll = (args: RefundOwnerAllArgs): Gcscript =>
  batch("refundOwnerAll", "GC Card · Move card balance forward", args, (item) => ({
    ...context,
    validate: checkArgs,
    redeemer: plutusData("args.redeemerData"),
    protocol: protocolAddress("GC Card successor", "args.successor.stakeHash"),
    build: { type: "buildTx", tx: { ...spending(item), outputs: { protocol: protocolOutput("args.successor") }, options } },
  }));

// ── Escrow refunds ───────────────────────────────────────────────────────────

type RefundShape = { exportAs: string; title: string; late: boolean; merchant: boolean };

/** One escrow refund: the balance to the successor; late (and third-party) refunds pay the recorded sweep fee. */
function escrowRefund(shape: RefundShape, args: object): Gcscript {
  const fee = shape.late || shape.exportAs === "escrowRefundThird";
  return script(shape.exportAs, shape.title, args, {
    ...context,
    validate: checkArgs,
    phase,
    notExpired,
    redeemer: plutusData("args.redeemerData"),
    marker: plutusData("args.markerData"),
    protocol: protocolAddress("GC Card successor", "args.successor.stakeHash"),
    build: {
      type: "buildTx",
      tx: {
        ...spending(args),
        ttl,
        ...(shape.merchant ? { requiredSigners: ["{get('args.merchantKeyHash')}"] } : {}),
        outputs: { protocol: protocolOutput("args.successor"), ...(fee ? { treasury: settlement("args.fee") } : {}) },
        options,
      },
    },
    ...finish,
  });
}

export const escrowRefundOwnerEarly = (args: EscrowRefundArgs): Gcscript =>
  escrowRefund({ exportAs: "escrowRefundOwnerEarly", title: "GC Card · Refund a payment (free)", late: false, merchant: false }, args);
export const escrowRefundOwnerLate = (args: EscrowRefundLateArgs): Gcscript =>
  escrowRefund({ exportAs: "escrowRefundOwnerLate", title: "GC Card · Refund a payment", late: true, merchant: false }, args);
export const escrowRefundMerchantEarly = (args: MerchantRefundArgs): Gcscript =>
  escrowRefund({ exportAs: "escrowRefundMerchantEarly", title: "GC Card · Refund the customer (free)", late: false, merchant: true }, args);
export const escrowRefundMerchantLate = (args: MerchantRefundLateArgs): Gcscript =>
  escrowRefund({ exportAs: "escrowRefundMerchantLate", title: "GC Card · Refund the customer", late: true, merchant: true }, args);
export const escrowRefundThird = (args: EscrowRefundLateArgs): Gcscript =>
  escrowRefund({ exportAs: "escrowRefundThird", title: "GC Card · Return a payment to its card", late: false, merchant: false }, args);

/** Every intent the app launches for users, by name. */
export const USER_INTENTS = {
  connect,
  prepareWallet,
  fund,
  pay,
  release,
  releaseAll,
  payAll,
  refundOwner,
  refundOwnerAll,
  refundRescue,
  escrowRefundOwnerEarly,
  escrowRefundOwnerLate,
  escrowRefundMerchantEarly,
  escrowRefundMerchantLate,
  escrowRefundThird,
} as const;
export type UserIntent = keyof typeof USER_INTENTS;
