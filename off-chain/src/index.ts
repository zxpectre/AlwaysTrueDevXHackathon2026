// Library entry point: everything here runs in a browser as well as in
// Node.js (no `node:*` imports, the blueprint is bundled at build time).
//
//   import { GcqlContract, HashChain, instrumentAddress } from "AlwaysTrueDevXHackathon2026-off-chain";
//
// - core/*: the protocol itself (types, Plutus Data codec, hash chains,
//   protocol addresses, time windows, pre-checks named by PROTOCOL.md anchor,
//   owner-side monitoring). Pure functions, no network.
// - contract: transaction builders for every operation; they return unsigned
//   CBOR, so a backend can build with a read-only client and leave signing to
//   the user's wallet (`.withCip30(api)` in a browser).
// - deployment, blueprint, txview, evaluator: deployment records and checks
//   (R-OFF-03, R-OFF-06), script derivation, transaction decoding, and the
//   node-faithful local evaluator (R-OFF-08).
//
// Node-only helpers (environment, wallets from a mnemonic, local state) live
// behind the "AlwaysTrueDevXHackathon2026-off-chain/node" subpath.
export * from "./core/address.js";
export * from "./core/chain.js";
export * from "./core/codec.js";
export * from "./core/errors.js";
export * from "./core/hash.js";
export * from "./core/inputs.js";
export * from "./core/monitor.js";
export * from "./core/protocol.js";
export * from "./core/rules.js";
export * from "./core/time.js";
export * from "./core/types.js";
export * from "./core/value.js";
export * from "./blueprint.js";
export * from "./budget.js";
export * from "./contract.js";
export * from "./deployment.js";
export * from "./evaluator.js";
export * from "./indexer.js";
export * from "./txview.js";
export * from "./watch.js";
