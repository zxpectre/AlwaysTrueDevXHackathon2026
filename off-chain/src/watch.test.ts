// The owner's monitor (R-OFF-16, R-OFF-09, R-OFF-01, R-OFF-18) on the emulator: it
// finds every Pay from the chain alone, refunds the ones it does not
// recognize, and recovers left-out UTxOs only once their escrow ended.
import { describe, expect, it } from "vitest";

import { instrumentAddress } from "./core/address.js";
import type { Approval } from "./core/monitor.js";
import { lovelace } from "./core/value.js";
import { ADA, deployScenario, type Scenario, TEST_POLICY } from "./testing/scenario.test-kit.js";
import { type ChainIndex, escrowRefundLink, newScanCache, recoveryLink, scanInstrument } from "./watch.js";

const TIMEOUT = 60_000;

async function scan(s: Scenario, approvals: Approval[] = []) {
  return scanInstrument({ contract: s.as(s.owner), index: s.em.index, base: s.params(), chain: s.chain, approvals, now: s.now() });
}

/** The owner's approval of a charge of up to `ada` to the merchant from position `i`. */
const approval = (s: Scenario, ada: bigint, i = 0): Approval => ({ lock: s.chain.links[i]!, merchant: s.merchant.address, maxAmount: lovelace(ada * ADA) });

describe("owner monitor", () => {
  it("with a scan cache, reads each confirmed transaction once and keeps a final outcome", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    const pay = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    s.submit(pay);
    s.advance(pay.escrow.creditUntil - s.now() + 2_000n);
    s.submit(await s.as(s.third).release({ escrow: pay.escrow }));
    const reads: string[] = [];
    const counting: ChainIndex = { addressTxs: (a) => s.em.index.addressTxs(a), observedTx: (h) => (reads.push(h), s.em.index.observedTx(h)) };
    const cache = newScanCache();
    const run = () => scanInstrument({ contract: s.as(s.owner), index: counting, base: s.params(), chain: s.chain, approvals: [approval(s, 5n)], now: s.now(), cache });
    const first = await run();
    const firstReads = reads.length;
    expect(firstReads).toBeGreaterThan(0);
    const second = await run();
    expect(reads.length).toBe(firstReads);
    expect(second.pays.map((x) => x.outcome)).toEqual(["released"]);
    expect(second).toEqual(first);
    expect([...cache.outcomes.values()]).toEqual(["released"]);
  }, TIMEOUT);

  it("follows a recognized Pay without acting, and sees it released", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    const pay = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    s.submit(pay);
    let snap = await scan(s, [approval(s, 5n)]);
    expect(snap.pays.map((x) => [x.txHash, x.recognized, x.outcome])).toEqual([[pay.txHash, true, "open"]]);
    expect(snap.pays[0]!.escrow).toEqual(pay.escrow);
    expect(snap.review.actions).toEqual([]);
    s.advance(pay.escrow.creditUntil - s.now() + 2_000n);
    s.submit(await s.as(s.third).release({ escrow: pay.escrow }));
    snap = await scan(s, [approval(s, 5n)]);
    expect(snap.pays[0]!.outcome).toBe("released");
    // The remainder went to the successor locked with x1.
    expect(snap.positions.find((v) => v.position === 1)?.utxos.map((u) => u.value)).toEqual([lovelace(15n * ADA)]);
  }, TIMEOUT);

  it("R-OFF-16: refunds a Pay it does not recognize, with the depth-1 link relative to E.succParams.lock", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    // A third party who learned x1 pays itself.
    const rogue = await s.as(s.third).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.third.address, amount: lovelace(15n * ADA) });
    s.submit(rogue);
    const snap = await scan(s);
    expect(snap.review.actions.map((a) => a.kind)).toEqual(["refund-escrow"]);
    const action = snap.review.actions[0]!;
    if (action.kind !== "refund-escrow") throw new Error("unexpected action");
    const link = escrowRefundLink(s.chain, action.pay.escrow);
    expect(link).toBe(s.chain.links[2]);
    s.submit(await s.as(s.owner).escrowRefundOwner({ pay: action.pay, owned: s.owned, link }));
    const after = await scan(s);
    expect(after.pays[0]!.outcome).toBe("refunded");
    expect(after.review.actions).toEqual([]);
    expect(after.positions.find((v) => v.position === 2)?.utxos.map((u) => u.value)).toEqual([lovelace(20n * ADA)]);
  }, TIMEOUT);

  it("R-OFF-09 / R-OFF-16: a deposit after a Pay waits for the escrow to end, then is recovered with depth 2", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    const pay = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(5n * ADA) });
    s.submit(pay);
    // Someone deposits at the now burned instrument address.
    s.em.fund(instrumentAddress(s.deployment.gcql.scriptHash, p), 3n * ADA);
    let snap = await scan(s, [approval(s, 5n)]);
    expect(snap.review.actions).toEqual([]);
    expect(snap.review.warnings.map((w) => w.anchor).sort()).toEqual(["R-OFF-09", "R-OFF-16"]);
    s.advance(pay.escrow.creditUntil - s.now() + 2_000n);
    s.submit(await s.as(s.third).release({ escrow: pay.escrow }));
    snap = await scan(s, [approval(s, 5n)]);
    expect(snap.review.actions.map((a) => a.kind)).toEqual(["recover-left-out"]);
    const link = recoveryLink(s.chain, p);
    expect(link).toBe(s.chain.links[2]);
    s.submit(await s.as(s.owner).refundOwner({ params: p, link }));
    expect((await scan(s, [approval(s, 5n)])).review.actions).toEqual([]);
  }, TIMEOUT);

  it("R-OFF-16: a Pay above the owner's approval is not recognized and is refunded", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    // The owner approved 5 ADA; the terminal charges 15.
    const over = await s.as(s.merchant).pay({ terminalPolicy: TEST_POLICY, params: p, link: s.chain.links[1]!, merchantAddr: s.merchant.address, amount: lovelace(15n * ADA) });
    s.submit(over);
    const snap = await scan(s, [approval(s, 5n)]);
    expect(snap.pays.map((x) => x.recognized)).toEqual([false]);
    expect(snap.review.actions.map((a) => a.kind)).toEqual(["refund-escrow"]);
  }, TIMEOUT);

  it("R-OFF-16: several UTxOs at an instrument are not a warning", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    s.em.fund(instrumentAddress(s.deployment.gcql.scriptHash, p), 3n * ADA);
    const snap = await scan(s);
    expect(snap.positions[0]!.utxos).toHaveLength(2);
    expect(snap.review.warnings).toEqual([]);
  }, TIMEOUT);

  it("R-OFF-18: an open send to a card that gets burned is refunded, even when approved", async () => {
    const s = await deployScenario();
    const p = await s.fund();
    const card = s.params(10);
    const to = instrumentAddress(s.deployment.gcql.scriptHash, card);
    const send = await s.as(s.owner).pay({ skipTerminalPolicy: true, params: p, link: s.chain.links[1]!, merchantAddr: to, amount: lovelace(5n * ADA) });
    s.submit(send);
    const approved: Approval = { lock: s.chain.links[0]!, merchant: to, maxAmount: lovelace(5n * ADA) };
    let snap = await scan(s, [approved]);
    expect(snap.pays.map((x) => [x.recognized, x.destinationBurned])).toEqual([[true, false]]);
    expect(snap.review.actions).toEqual([]);
    // The card is spent from (burned) while the send is still open.
    s.em.fund(to, 2n * ADA);
    s.submit(await s.as(s.owner).refundOwner({ params: card, link: s.chain.links[12]! }));
    snap = await scan(s, [approved]);
    expect(snap.pays.map((x) => x.destinationBurned)).toEqual([true]);
    expect(snap.review.actions.map((a) => (a.kind === "refund-escrow" ? a.reason : a.kind))).toEqual(["destination-burned"]);
    expect(snap.review.warnings.map((w) => w.anchor)).toEqual(["R-OFF-18"]);
  }, TIMEOUT);
});
