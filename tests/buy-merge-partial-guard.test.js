// @ts-check
//
// Integration tests for #201: the buy-fill merge path must NOT fold a new buy
// into a merge target whose TP has already partially filled. Folding onto the
// target's stale assetQty/costBasis (which still include the sold tranche) would
// leave the body claiming asset the account no longer holds and double-attribute
// the sold tranche's cost. The guard mirrors batchRollupBodies' filledSize>0 check.
//
// Disk safety: throwaway pair '__test201__' lives under a disposable temp root
// that is removed in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-buy-merge-test');

// The size optimizer persists its output per-pair into the SHARED
// data/config.json, so constructing an engine on a throwaway pair would
// register that pair as a real fund in a production install (and race a
// running engine's own config writes). Neutralize the write BEFORE
// regime-engine is required — it destructures updateRegimeConfig at load.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { computeRealizedFromCyclePairs } = require('../src/ledger/fill-ledger-realized');

const TEST_PAIR = '__test201__';
const JUNK_DIR = isolatedData.fundDir('coinbase', TEST_PAIR);

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

// Every test shares TEST_PAIR's persisted fill ledger. Scope trade ids per
// engine so a later test's buy is a NEW trade, not a duplicate of the row an
// earlier test already booked into a (since discarded) body — handleOrderFill
// refuses to rebook such settled rows (issue #671).
let engineSeq = 0;

/** One buy fill for the incoming order, returned by getOrderFills. */
const buyFills = (orderId, size, price) => [{
  tradeId: `${orderId}-t1-e${engineSeq}`,
  orderId,
  side: 'buy',
  price: String(price),
  size: String(size),
  totalCommission: '0.05',
  rebate: '0',
  liquidityIndicator: 'TAKER',
  tradeTime: new Date().toISOString(),
}];

const makeExecutor = (over = {}) => {
  let tp = 0;
  return {
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: `tp-new-${++tp}` }),
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    markSettled: () => {},
    removeBodyTracking: () => {},
    handleOrderFill: () => {},
    // Force findMergeTarget down the "order budget full" branch so the single
    // existing body is deterministically selected as the merge target.
    getPendingCounts: () => ({ total: 1_000_000 }),
    getPendingLadderOrders: () => [],
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    ...over,
  };
};

const makeBody = (id, avgPrice, qty, tpOrderId) => ({
  id,
  tier: 'ASTEROID',
  assetQty: qty,
  costBasis: qty * avgPrice,
  avgPrice,
  tpPrice: avgPrice * 1.01,
  tpOrderId,
  assetOnOrder: qty * 0.9,
  buyOrders: [{ orderId: `seed-${id}` }],
  sourceOrderIds: [`seed-${id}`],
});

const makeEngine = ({ bodies, adapter, executor = {} }) => {
  engineSeq++;
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter(adapter);
  eng._test.setOrderExecutor(makeExecutor(executor || {}));
  const pos = eng._getPositionState();
  pos.celestialBodies = bodies;
  pos.totalAsset = bodies.reduce((s, b) => s + b.assetQty, 0);
  pos.totalCostBasis = bodies.reduce((s, b) => s + b.costBasis, 0);
  engines.push(eng);
  return eng;
};

describe('#201 buy-fill merge — partial-fill pre-check', () => {
  it('does NOT merge into a target whose TP partially filled; routes buy to its own body', async () => {
    let getOrderCalls = 0;
    let cancelCalls = 0;
    const target = makeBody('target', 50000, 0.01, 'tp-target');
    const eng = makeEngine({
      bodies: [target],
      adapter: {
        // Target TP has partially filled 0.003 — the exact #201 hazard.
        getOrder: async (orderId) => {
          getOrderCalls++;
          assert.equal(orderId, 'tp-target', 'pre-check must query the target TP');
          return { filledSize: 0.003, status: 'OPEN' };
        },
        getOrderFills: async () => buyFills('buy-new', 0.01, 50000),
      },
      executor: { cancelBodyTpOrder: async () => { cancelCalls++; return { cancelled: true }; } },
    });

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(getOrderCalls, 1, 'the partial-fill pre-check ran');
    assert.equal(cancelCalls, 0, 'a partially-filled target TP must never be cancelled for merge');

    const liveTarget = bodies.find(b => b.id === 'target');
    assert.ok(liveTarget, 'target body survives');
    assert.ok(Math.abs(liveTarget.assetQty - 0.01) < 1e-9, `target qty unchanged (not merged), got ${liveTarget.assetQty}`);

    assert.equal(bodies.length, 2, 'the new buy became its own body instead of merging');
    const newBody = bodies.find(b => b.id !== 'target');
    assert.ok(
      (newBody.sourceOrderIds || []).includes('buy-new') || (newBody.buyOrders || []).some(o => o.orderId === 'buy-new'),
      'the new body owns the incoming buy order',
    );
  });

  it('routes buy to its own body AND immediately books the sold tranche when the target TP partially fills DURING the cancel (issue #227 follow-up)', async () => {
    // The pre-check sees the target TP clean, so the merge proceeds to cancel it —
    // but the TP partially fills in the cancel race. safeCancelOrder now surfaces
    // that sold qty (plus value/price/fees) via cancelResult, so the merge path
    // reacts twice: (1) does NOT fold the buy onto the target's stale qty — routes
    // it to its own body; (2) books the sold tranche itself immediately, rather
    // than deferring to a future WS/poll event that may never arrive once
    // cancelBodyTpOrder has already removed the order from executor tracking.
    const calls = [];
    let getOrderCalls = 0;
    let cancelCalls = 0;
    const target = makeBody('target', 50000, 0.01, 'tp-target');
    const eng = makeEngine({
      bodies: [target],
      adapter: {
        // Pre-check is clean — the partial only surfaces from the cancel result.
        getOrder: async () => {
          calls.push('status:tp-target');
          getOrderCalls++;
          return getOrderCalls === 1
            ? { filledSize: 0, status: 'OPEN' }
            : { filledSize: 0.004, status: 'CANCELLED', averageFilledPrice: 50500 };
        },
        getOpenOrders: async () => { calls.push('open-orders'); return []; },
        // Fills are keyed by orderId: the buy's own fill for 'buy-new', and the
        // target TP's partial sell fill for 'tp-target' (the immediate booking).
        getOrderFills: async (orderId) => {
          calls.push(`fills:${orderId}`);
          if (orderId === 'tp-target') {
            const snapshots = eng._test.getMergeTpSnapshots();
            assert.equal(snapshots.pending.has(orderId), false);
            assert.equal(snapshots.completed.get(orderId).assetQty, 0.01);
            const saved = JSON.parse(fs.readFileSync(path.join(JUNK_DIR, 'regime-state.json'), 'utf8'));
            const persisted = saved.position.celestialBodies.find(body => body.id === target.id);
            assert.equal(persisted.tpOrderId, orderId);
            assert.equal(persisted.pendingTpCancelExecution.filledSize, 0.004);
            return [{
              tradeId: 'tp-target-t1',
              orderId: 'tp-target',
              side: 'sell',
              price: '50500',
              size: '0.004',
              totalCommission: '0.02',
              rebate: '0',
              liquidityIndicator: 'MAKER',
              tradeTime: new Date().toISOString(),
            }];
          }
          return buyFills('buy-new', 0.01, 50000);
        },
      },
      executor: {
        placeBodyTpOrder: async () => { calls.push('place'); return { success: true, orderId: `tp-new-${calls.length}` }; },
        cancelBodyTpOrder: async () => {
          calls.push('cancel:tp-target');
          cancelCalls++;
          return { cancelled: true, filled: false, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
        },
      },
    });

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    assert.deepEqual(calls, ['fills:buy-new', 'status:tp-target', 'cancel:tp-target', 'status:tp-target', 'open-orders', 'fills:tp-target', 'place', 'place']);
    assert.equal(eng._test.getMergeTpSnapshots().completed.has('tp-target'), true);
    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(getOrderCalls, 2, 'pre-check saw a clean target, then terminal status was verified');
    assert.equal(cancelCalls, 1, 'the merge proceeded to cancel the clean target TP');

    assert.equal(bodies.length, 2, 'the buy became its own body instead of folding onto the partially-sold target');
    const liveTarget = bodies.find(b => b.id === 'target');
    assert.ok(liveTarget, 'target body survives');
    // 0.01 - 0.004 sold = 0.006 remaining — deducted immediately, not deferred.
    assert.ok(Math.abs(liveTarget.assetQty - 0.006) < 1e-9, `sold tranche deducted immediately, got ${liveTarget.assetQty}`);
    assert.ok(liveTarget.tpOrderId && liveTarget.tpOrderId !== 'tp-target', 'a fresh, correctly-sized TP was re-placed on the deducted body');
    assert.equal(liveTarget.costBasis, 300, 'sold tranche cost is deducted immediately');
    const ledger = JSON.parse(fs.readFileSync(path.join(JUNK_DIR, 'fill-ledger.json'), 'utf8'));
    const sell = ledger.find(fill => fill.orderId === 'tp-target');
    assert.equal(sell.price, 50500);
    assert.equal(sell.size, 0.004);
    assert.equal(sell.fee, 0.02);
    assert.ok(Math.abs(sell.bodyPnl - 1.98) < 1e-9, 'value and fees reach the booked sale');

    // Issue #617: the body is still LIVE (liveTarget survives with 0.006 held) —
    // the unsold remainder must NOT also be booked as zero-cost reserves, or
    // realizedAssetPnL double-counts it (once as reserves, once still inside the
    // live body's assetQty, and again when the body's replacement TP later fills).
    assert.equal(sell.bodyHoldbackAsset, 0, 'no reserves booked — the remainder stays in the live body, not as holdback');
    assert.equal(sell.partialFill, true, 'annotated as a partial fill, same as the normal body-TP partial path');
    const cs = eng._getPositionState().celestialState;
    assert.equal(cs.bodiesCompleted, 0, 'the body is still open — this sell did not complete a cycle');
    assert.equal(eng._getPositionState().realizedAssetPnL, 0, 'realizedAssetPnL must not count the still-held remainder as reserves');
    // No fold-in occurred in this scenario — mergeSnapshot.assetQty (0.01) equals
    // the live body's pre-deduction assetQty, so consumedCostFraction should
    // equal the plain sold/total ratio: 0.004/0.01 = 0.4.
    assert.ok(Math.abs(liveTarget.consumedCostFraction - 0.4) < 1e-9, `consumedCostFraction tracks the sold fraction, got ${liveTarget.consumedCostFraction}`);

    const newBody = bodies.find(b => b.id !== 'target');
    assert.ok(
      (newBody.sourceOrderIds || []).includes('buy-new') || (newBody.buyOrders || []).some(o => o.orderId === 'buy-new'),
      'the new body owns the incoming buy order',
    );
  });

  it('persists the cancelled target TP until reconcile can book its missing fills', async () => {
    const orderId = 'tp-buy-merge-retry';
    const target = makeBody('target-retry', 50000, 0.01, orderId);
    const execution = { orderId, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
    const placements = [];
    let cancelled = false;
    let indexed = false;
    const eng = makeEngine({
      bodies: [target],
      adapter: {
        getOrder: async (id) => ({ status: id === orderId && cancelled ? 'CANCELLED' : 'OPEN' }),
        getOpenOrders: async () => [],
        getOrderFills: async (id) => {
          if (id !== orderId) return buyFills(id, 0.01, 50000);
          if (!indexed) throw Object.assign(new Error('fills still indexing'), { incompleteFills: true });
          return [{ ...buyFills(id, 0.004, 50500)[0], side: 'sell', totalCommission: '0.02' }];
        },
      },
      executor: {
        cancelBodyTpOrder: async () => { cancelled = true; return { cancelled: true, ...execution }; },
        placeBodyTpOrder: async (size, price, bodyId) => {
          placements.push({ bodyId, size });
          return { success: true, orderId: `buy-merge-replaced-${placements.length}` };
        },
      },
    });

    await eng._test.handleOrderFill({ orderId: 'buy-merge-retry', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
    const state = JSON.parse(fs.readFileSync(path.join(JUNK_DIR, 'regime-state.json'), 'utf8'));
    const persisted = state.position.celestialBodies.find(body => body.id === target.id);
    for (const body of [target, persisted]) {
      assert.equal(body.tpOrderId, orderId);
      assert.equal(body.tpPrice, 50500);
      assert.equal(body.assetOnOrder, 0.01 * 0.9);
      assert.equal(body.assetQty, 0.01);
      assert.deepEqual(body.pendingTpCancelExecution, execution);
    }
    assert.equal(eng._test.getMergeTpSnapshots().completed.has(orderId), false);
    await eng._test.ensureTakeProfitPlaced();
    assert.equal(placements.filter(p => p.bodyId === target.id).length, 0);
    assert.equal(state.position.celestialBodies.length, 2, 'incoming buy has its own body');

    indexed = true;
    await Promise.all(eng._test.reconcileBodyTps());
    const replacements = placements.filter(p => p.bodyId === target.id);
    assert.equal(replacements.length, 1);
    assert.ok(replacements[0].size > 0 && replacements[0].size <= 0.006);
    assert.equal(target.assetQty, 0.006);
    assert.equal(target.costBasis, 300);
    assert.equal(target.pendingTpCancelExecution, undefined);
    const booking = eng.getFillLedger().getSellBooking(orderId);
    assert.equal(booking.bookedSize, 0.004);
    assert.ok(Math.abs(booking.bodyPnl - 1.98) < 1e-9);
  });

  it('books reserves and completes the cycle (does NOT treat as partial) when the target TP fills its FULL planned size during the cancel race (codex review finding on #669)', async () => {
    // Same shape as the #227-follow-up test above, except the cancel-race fill
    // is for the TP's ENTIRE planned assetOnOrder (0.009 of the 0.01 body —
    // the other 0.001 is the body's DESIGNED holdback, per makeBody's
    // assetOnOrder: qty*0.9), not a true partial. A healthy 100%-of-assetOnOrder
    // fill must be booked as a completed cycle — full reserves, bodiesCompleted
    // incremented — exactly like the normal body-TP path, NOT as a partial fill
    // just because the live body still holds its designed holdback afterward
    // (summary.totalSize === body.assetQty is never true on a healthy fill;
    // checking "does liveMerged still hold qty" would misclassify this).
    const target = makeBody('target', 50000, 0.01, 'tp-target-full'); // assetOnOrder = 0.009
    let getOrderCalls = 0;
    const eng = makeEngine({
      bodies: [target],
      adapter: {
        // Pre-check (1st call) is clean; the terminal-confirm call (2nd,
        // inside cancelPartialFillOrder) reports the healthy full execution —
        // same two-call shape the #227-follow-up test above uses.
        getOrder: async () => {
          getOrderCalls++;
          return getOrderCalls === 1
            ? { filledSize: 0, status: 'OPEN' }
            : { filledSize: 0.009, status: 'CANCELLED', averageFilledPrice: 50500 };
        },
        getOpenOrders: async () => [],
        getOrderFills: async (orderId) => {
          if (orderId === 'tp-target-full') {
            return [{
              tradeId: 'tp-target-full-t1', orderId: 'tp-target-full', side: 'sell', price: '50500', size: '0.009',
              totalCommission: '0.045', rebate: '0', liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString(),
            }];
          }
          return buyFills('buy-new', 0.01, 50000);
        },
      },
      executor: {
        placeBodyTpOrder: async () => ({ success: true, orderId: `tp-new-${Math.random()}` }),
        // Fills the FULL planned assetOnOrder (0.009), not less — a healthy
        // complete execution that merely raced the cancel, not a true partial.
        cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0.009, filledValue: 454.5, averageFilledPrice: 50500, totalFees: 0.045 }),
      },
    });

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const ledger = JSON.parse(fs.readFileSync(path.join(JUNK_DIR, 'fill-ledger.json'), 'utf8'));
    const sell = ledger.find(fill => fill.orderId === 'tp-target-full');
    assert.ok(sell, 'the executed tranche was booked to the fill ledger');
    assert.equal(sell.partialFill, undefined, 'a healthy full-of-assetOnOrder fill is NOT annotated as a partial fill');
    // holdback = 0.01 - 0.009 = 0.001, booked as reserves (not withheld to 0).
    assert.ok(Math.abs(sell.bodyHoldbackAsset - 0.001) < 1e-9, `full holdback is booked as reserves, got ${sell.bodyHoldbackAsset}`);
    // The sale closed the snapshot body, so it pays back the whole $500 cost;
    // the 0.001 holdback is zero-cost reserves (issue #3052).
    assert.ok(Math.abs(sell.bodyCostBasis - 500) < 1e-6, `bodyCostBasis is the whole snapshot cost, got ${sell.bodyCostBasis}`);
    assert.equal(sell.holdbackCostCharged, true);
    assert.ok(Math.abs(sell.bodyPnl - (454.5 - 0.045 - 500)) < 0.01, `bodyPnl is the cash gained, got ${sell.bodyPnl}`);
    assert.equal(eng._getPositionState().celestialState.bodiesCompleted, 1, 'a healthy complete-of-assetOnOrder fill completes the cycle');
  });

  it('prices consumedCostFraction off the DOLLAR cost actually removed, not a quantity ratio, when a fold-in buy prices differently than the body (issue #669 review finding)', async () => {
    // Same #227-follow-up shape as above, except a SECOND buy successfully
    // folds onto the SAME live target body (via the ordinary merge path,
    // simulated directly here) — AT A DIFFERENT PRICE than the original body
    // — while this buy's own merge attempt is awaiting the target TP cancel.
    // mergeSnapshot.assetQty/costBasis are frozen scalars (0.01 BTC / $500,
    // as of snapshot time) but mergeSnapshot.sourceOrderIds/buyOrders are the
    // SAME array references as the live body's (celestial-hierarchy.js pushes
    // in place), so the fold-in buy is indistinguishable from the original
    // buys by the time the merge-snapshot sell is booked.
    //
    // A QUANTITY ratio (sold-size / live-qty = 0.004/0.016 = 0.25) would
    // overstate/understate consumedCostFraction whenever the fold-in's price
    // differs from the original body's avg price, because the DOLLAR amount
    // actually deducted from costBasis (proratedCostBasis, below) is priced
    // off the frozen snapshot, not the live pool. consumedCostFraction must
    // instead be priced as proratedCostBasis / pre-deduction liveMerged.costBasis
    // so that Σ buy.cost*(1-consumedCostFraction) reconciles EXACTLY to the
    // live body's post-deduction costBasis regardless of the price mix:
    //   original: 0.01 BTC @ $50,000 = $500 cost
    //   fold-in:  0.006 BTC @ $55,000 = $330 cost  (pool: 0.016 BTC / $830)
    //   sold 0.004 BTC — proratedCostBasis = $500 * (0.004/0.01) = $200 (frozen-snapshot-priced)
    //   liveConsumedRatio = $200 / $830 = 0.2409638...  (NOT 0.004/0.016 = 0.25)
    //   post-deduction costBasis = $830 - $200 = $630 = $830 * (1 - 0.2409638...)
    const target = makeBody('target', 50000, 0.01, 'tp-target');
    let getOrderCalls = 0;
    const eng = makeEngine({
      bodies: [target],
      adapter: {
        getOrder: async () => {
          getOrderCalls++;
          return getOrderCalls === 1
            ? { filledSize: 0, status: 'OPEN' }
            : { filledSize: 0.004, status: 'CANCELLED', averageFilledPrice: 50500 };
        },
        getOpenOrders: async () => [],
        getOrderFills: async (orderId) => {
          if (orderId === 'tp-target') {
            // handleOrderFillImpl awaits getOrderFills to build the sell's
            // `summary` BEFORE it looks up `liveMerged` from
            // positionState.celestialBodies — this is the genuine async gap a
            // real concurrent fold-in interleaves through (the buy-merge path
            // has already frozen mergeSnapshot into completedMergeTpOrders by
            // this point, synchronously, right after cancelBodyTpOrder
            // resolved). Mutate the live body's asset/cost HERE, AT A
            // DIFFERENT PRICE than the original body, to simulate that
            // fold-in landing after the snapshot was taken — mutates in place
            // exactly as celestial-hierarchy.js's real fold-in does
            // (target.sourceOrderIds.push).
            target.assetQty = target.assetQty + 0.006;
            target.costBasis += 0.006 * 55000;
            target.sourceOrderIds.push('buy-foldin');
            return [{
              tradeId: 'tp-target-t1', orderId: 'tp-target', side: 'sell', price: '50500', size: '0.004',
              totalCommission: '0.02', rebate: '0', liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString(),
            }];
          }
          return buyFills('buy-new', 0.01, 50000);
        },
      },
      executor: {
        placeBodyTpOrder: async () => ({ success: true, orderId: `tp-new-${Math.random()}` }),
        cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 }),
      },
    });

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const liveTarget = eng._getPositionState().celestialBodies.find(b => b.id === 'target');
    assert.ok(liveTarget, 'target body survives');
    assert.ok(Math.abs(liveTarget.costBasis - 630) < 1e-6, `post-deduction costBasis is the dollar remainder, got ${liveTarget.costBasis}`);
    const expectedRatio = 200 / 830;
    assert.ok(
      Math.abs(liveTarget.consumedCostFraction - expectedRatio) < 1e-9,
      `consumedCostFraction must be the dollar-cost ratio (${expectedRatio}), not the quantity ratio (0.25), got ${liveTarget.consumedCostFraction}`,
    );
    // The reconciliation invariant this ratio exists to preserve: the total
    // pool cost times (1 - consumedCostFraction) must equal the live body's
    // actual post-deduction costBasis, regardless of the fold-in's price.
    assert.ok(
      Math.abs(830 * (1 - liveTarget.consumedCostFraction) - liveTarget.costBasis) < 1e-6,
      'Σ buy.cost*(1-consumedCostFraction) must reconcile to the live body costBasis',
    );
  });

  it('DOES merge when the target TP has no partial fill (guard is specific)', async () => {
    const target = makeBody('target', 50000, 0.01, 'tp-target');
    const eng = makeEngine({
      bodies: [target],
      adapter: {
        getOrder: async () => ({ filledSize: 0, status: 'OPEN' }), // clean target
        getOrderFills: async () => buyFills('buy-new', 0.01, 50000),
      },
    });

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.length, 1, 'clean target absorbs the buy (one merged body)');
    assert.ok(bodies[0].assetQty > 0.019, `merged qty ~0.02, got ${bodies[0].assetQty}`);
  });
});

describe('buy-merge into a stranded body (recovery targets)', () => {
  it('a buy folded into a stranded body keeps it stranded at its cap', async () => {
    const target = {
      ...makeBody('stranded-target', 64577, 0.01, 'tp-stranded'),
      recovery: { source: 'ema50d', targetPrice: 70000, strandedAt: 5, updatedAt: 5 },
    };
    const placed = [];
    const eng = makeEngine({
      bodies: [target],
      adapter: {
        getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
        getOrderFills: async () => buyFills('buy-stranded', 0.01, 64577),
      },
      executor: {
        placeBodyTpOrder: async (qty, price) => {
          placed.push(price);
          return { success: true, orderId: `tp-stranded-new-${placed.length}` };
        },
      },
    });
    eng._getConfig().recoveryTargetsEnabled = true;

    await eng._test.handleOrderFill({ orderId: 'buy-stranded', side: 'buy', filledSize: 0.01, averageFilledPrice: 64577 });

    const [body] = eng._getPositionState().celestialBodies;
    assert.equal(body.recovery.reshapePending, true);
    assert.equal(body.recovery.targetPrice, 70000);
    assert.equal(placed.length, 1);
    // No macro levels: the pending cap prices the TP. The cap sits above the
    // body's fee/holdback floor (about 68370 for this merged body).
    assert.equal(placed[0], 70000, 'no macro levels, so the TP goes out at the cap');
  });
});

describe('buy-merge TP sizing (issue #2710)', () => {
  for (const minimumIncreases of [false, true]) {
    const scenario = minimumIncreases ? 'becomes dust during placement' : 'uses the full-quantity fallback';
    it(`places one TP and cancels no orders when the merged body ${scenario}`, async () => {
      const buyOrderId = 'buy-merge-tp-sizing';
      const qty = 0.000502;
      const price = 50000;
      const target = { ...makeBody('tp-sizing-target', price, qty, null), assetOnOrder: 0, tpPrice: 0 };
      const placements = [];
      const cancellations = [];
      const eng = makeEngine({
        bodies: [target],
        adapter: { getOrderFills: async () => buyFills(buyOrderId, qty, price) },
        executor: {
          cancelBodyTpOrder: async (_bodyId, orderId) => {
            // The existing merge path also asks the executor to cancel when it has no order.
            if (orderId) cancellations.push(orderId);
            return { cancelled: true };
          },
          placeBodyTpOrder: async (sellQty) => {
            placements.push(sellQty);
            if (minimumIncreases) {
              eng._test.setProductDetails({ ...PRODUCT_DETAILS, baseMinSize: '0.0011' });
            }
            return { success: true, orderId: `tp-merged-${placements.length}` };
          },
        },
      });
      eng._test.setProductDetails({ ...PRODUCT_DETAILS, baseMinSize: '0.001' });

      await eng._test.handleOrderFill({ orderId: buyOrderId, side: 'buy', filledSize: qty, averageFilledPrice: price });

      const bodies = eng._getPositionState().celestialBodies;
      assert.deepEqual(bodies.map(b => b.id), [target.id]);
      assert.equal(target.assetQty, 0.001004);
      assert.deepEqual(cancellations, []);
      assert.deepEqual(placements, [target.assetQty]);
      assert.equal(target.tpOrderId, 'tp-merged-1');
      assert.equal(target.assetOnOrder, target.assetQty);
    });
  }
});

describe('buy-merge cancellation outcomes — characterization (#331)', () => {
  for (const [name, result, merges] of [
    ['clean', { cancelled: true, filled: false, filledSize: 0 }, true],
    ['fully filled', { cancelled: false, filled: true, filledSize: 0.009 }, false],
    ['unresolved', { cancelled: false, filled: false, filledSize: 0 }, false],
    ['rejected', null, false],
  ]) {
    it(`preserves ordered effects for ${name} cancellation`, async () => {
      const calls = [];
      const target = makeBody('target', 50000, 0.01, 'tp-target');
      const before = structuredClone(target);
      const eng = makeEngine({
        bodies: [target],
        adapter: {
          getOrderFills: async (id) => { calls.push(`fills:${id}`); return buyFills(id, 0.01, 50000); },
          getOrder: async (id) => { calls.push(`status:${id}`); return { filledSize: 0, status: 'OPEN' }; },
        },
        executor: {
          handleOrderFill: (id) => { calls.push(`ack:${id}`); },
          cancelBodyTpOrder: async (bodyId, id) => {
            calls.push(`cancel:${id}`);
            assert.equal(bodyId, 'target');
            assert.deepEqual(eng._test.getMergeTpSnapshots().pending.get(id), before);
            if (!result) throw new Error('cancel rejected');
            return result;
          },
          placeBodyTpOrder: async () => {
            calls.push('place');
            const snapshots = eng._test.getMergeTpSnapshots();
            assert.equal(snapshots.pending.has('tp-target'), false);
            assert.equal(snapshots.completed.has('tp-target'), merges);
            if (merges) {
              const snapshot = snapshots.completed.get('tp-target');
              assert.equal(snapshot.assetQty, before.assetQty);
              assert.equal(snapshot.costBasis, before.costBasis);
              assert.equal(snapshot.tpOrderId, 'tp-target');
              // Existing snapshots are shallow: merge appends to the shared order arrays.
              assert.ok(snapshot.sourceOrderIds.includes('buy-new'));
            }
            return { success: true, orderId: 'tp-replacement' };
          },
        },
      });
      const fill = { orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 };
      if (!result) await assert.rejects(eng._test.handleOrderFill(fill), /cancel rejected/);
      else await eng._test.handleOrderFill(fill);
      assert.deepEqual(calls, ['fills:buy-new', 'status:tp-target', 'cancel:tp-target', ...(result ? ['place', 'ack:buy-new'] : [])]);
      const bodies = eng._getPositionState().celestialBodies;
      assert.equal(bodies.length, merges || !result ? 1 : 2);
      if (merges) {
        assert.ok(Math.abs(bodies[0].assetQty - 0.02) < 1e-9);
        assert.equal(bodies[0].tpOrderId, 'tp-replacement');
      } else assert.deepEqual(target, before);
      const snapshots = eng._test.getMergeTpSnapshots();
      assert.equal(snapshots.pending.has('tp-target'), false);
      assert.equal(snapshots.completed.has('tp-target'), merges);
    });
  }
});

const sellFills = (orderId, size, price) => [{
  tradeId: `${orderId}-t1`,
  orderId,
  side: 'sell',
  price: String(price),
  size: String(size),
  totalCommission: '0.5',
  rebate: '0',
  liquidityIndicator: 'MAKER',
  tradeTime: new Date().toISOString(),
}];

it('closes the last body cycle when its TP fills after a rejected buy-merge cancellation', async () => {
  const orderId = 'tp-after-cancel-rejection';
  const target = makeBody('target', 50000, 0.01, orderId);
  const eng = makeEngine({
    bodies: [target],
    adapter: {
      getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
      getOrderFills: async (id) => id === orderId
        ? sellFills(id, target.assetOnOrder, 50500)
        : buyFills(id, 0.01, 50000),
    },
    executor: { cancelBodyTpOrder: async () => { throw new Error('cancel rejected'); } },
  });
  const pos = eng._getPositionState();
  pos.cycleBuys = 1;
  const cyclesBefore = pos.cyclesCompleted;

  await assert.rejects(eng._test.handleOrderFill({
    orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000,
  }), /cancel rejected/);
  await eng._test.handleOrderFill({
    orderId, side: 'sell', status: 'FILLED', filledSize: target.assetOnOrder, averageFilledPrice: 50500,
  });

  assert.ok(Number.isFinite(eng.getFillLedger().getSellBooking(orderId)?.bodyPnl), 'the full body TP is booked as a body sale');
  assert.equal(pos.cyclesCompleted, cyclesBefore + 1);
  assert.equal(pos.celestialBodies.length, 0);
  assert.equal(pos.cycleBuys, 0, 'the cycle resets after the last body closes');
});

describe('untracked sell with no bodies — no body owns it, so it never closes a cycle (issues #672, #2576)', () => {
  /** @param {{orderId?: string, executor?: object}} [options] */
  const makeCoreEngine = ({ orderId, executor } = {}) => {
    const acknowledged = [];
    const eng = makeEngine({
      bodies: [],
      adapter: { getOrderFills: async (id) => sellFills(id, 0.01, 50000) },
      executor: { handleOrderFill: (id) => acknowledged.push(id), ...executor },
    });
    const pos = eng._getPositionState();
    pos.totalAsset = 0.0105;
    pos.avgCostBasis = 49000;
    pos.totalCostBasis = 0.0105 * 49000;
    eng._getConfig().maxUsdcDeployed = 10000;
    return { eng, pos, acknowledged, fill: { orderId, side: 'sell', status: 'FILLED', filledSize: 0.01, averageFilledPrice: 50000 } };
  };

  it('a foreign (manual) sell is annotated untrackedSell and never credits capital or bumps cycles', async () => {
    const { eng, pos, acknowledged, fill } = makeCoreEngine({ orderId: 'manual-672' });
    const pnlBefore = computeRealizedFromCyclePairs(eng.getFillLedger().getAllFills()).realizedPnL;
    await eng._test.handleOrderFill(fill);
    assert.deepEqual(acknowledged, [fill.orderId], 'a completed booking acknowledges the executor once');
    assert.equal(eng._getConfig().maxUsdcDeployed, 10000, 'maxUsdcDeployed unchanged');
    assert.equal(pos.cyclesCompleted || 0, 0, 'cyclesCompleted unchanged');
    assert.equal(pos.realizedPnL, pnlBefore, 'realizedPnL unchanged');
    const fills = eng.getFillLedger().getFillsForOrder('manual-672');
    assert.ok(fills.length > 0 && fills.every(f => f.untrackedSell === true), 'fill carries untrackedSell');
    assert.ok(fills.every(f => !f.capitalCredited), 'no capital claim stamped');
    assert.equal(pos.avgCostBasis, 49000, 'cycle not reset');
  });

  it('a sell carrying a retired core-TP id is untracked too: no capital, P&L or cycle (#2576)', async () => {
    // Before #2576 the engine's own single take-profit closed the cycle here.
    // Every sell now needs a body owner; the load-time migration hands a saved
    // core TP to its migrated body, so a sell with zero bodies is never ours.
    const { eng, pos, acknowledged, fill } = makeCoreEngine({ orderId: 'tp-core-672' });
    const pnlBefore = computeRealizedFromCyclePairs(eng.getFillLedger().getAllFills()).realizedPnL;
    await eng._test.handleOrderFill(fill);
    assert.deepEqual(acknowledged, [fill.orderId], 'a completed booking acknowledges the executor once');
    assert.equal(eng._getConfig().maxUsdcDeployed, 10000, 'maxUsdcDeployed unchanged');
    assert.equal(pos.realizedPnL, pnlBefore, 'realizedPnL unchanged');
    assert.equal(pos.cyclesCompleted || 0, 0, 'cyclesCompleted unchanged');
    assert.ok(eng.getFillLedger().getFillsForOrder('tp-core-672').every(f => f.untrackedSell === true), 'fill carries untrackedSell');
    assert.equal('activeTpOrderId' in pos, false, 'no legacy TP field is reintroduced');
  });

  it('a sell whose capital was already claimed before upgrade is never credited again', async () => {
    const { eng, pos, fill } = makeCoreEngine({ orderId: 'tp-retry-672' });
    const ledger = eng.getFillLedger();
    for (const f of sellFills('tp-retry-672', 0.01, 50000)) ledger.ingestFill(f, null);
    assert.equal(ledger.claimCapitalCredit('tp-retry-672'), true);
    const pnlBefore = computeRealizedFromCyclePairs(eng.getFillLedger().getAllFills()).realizedPnL;
    await eng._test.handleOrderFill(fill);
    assert.equal(eng._getConfig().maxUsdcDeployed, 10000, 'capital not credited a second time');
    assert.equal(pos.cyclesCompleted || 0, 0, 'cycle counter not bumped');
    assert.equal(pos.realizedPnL, pnlBefore, 'realizedPnL unchanged');
  });

  for (const pendingReset of [false, true]) {
    it(`does not acknowledge a body-TP replay${pendingReset ? ' after finishing its owed reset' : ''}`, async () => {
      const orderId = `tp-replay-672-${pendingReset}`;
      const { eng, pos, acknowledged, fill } = makeCoreEngine({ orderId });
      const ledger = eng.getFillLedger();
      for (const row of sellFills(orderId, 0.01, 50000)) ledger.ingestFill(row, null);
      ledger.annotateFillsByOrderId(orderId, { isBodyOwned: true });
      if (pendingReset) pos.pendingCycleResetFor = orderId;

      await eng._test.handleOrderFill(fill);

      assert.deepEqual(acknowledged, [], 'the replay guard skips executor acknowledgement');
      assert.equal(eng._getConfig().maxUsdcDeployed, 10000, 'replay never credits capital');
      assert.equal(pos.cyclesCompleted || 0, 0, 'replay never counts a second cycle');
      if (pendingReset) {
        assert.equal(pos.pendingCycleResetFor, null, 'the owed reset is completed');
        assert.equal(pos.avgCostBasis, 0, 'the old position was reset');
      } else {
        assert.equal(pos.avgCostBasis, 49000, 'a replay with no owed reset leaves the position untouched');
      }
    });
  }
});

describe('merge pre-check lookup failure is logged, not swallowed', () => {
  it('a rejecting getOrder keeps the null (unknown) control flow and warns once with the error text', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (line) => { warnings.push(String(line)); };
    let cancelCalls = 0;
    try {
      const target = makeBody('target', 50000, 0.01, 'tp-lookup-fail');
      const eng = makeEngine({
        bodies: [target],
        adapter: {
          getOrder: async () => { throw new Error('HTTP 429 rate limited'); },
          getOpenOrders: async () => [],
          getOrderFills: async () => buyFills('buy-lookup-fail', 0.01, 50000),
        },
        executor: { cancelBodyTpOrder: async () => { cancelCalls++; return { cancelled: true }; } },
      });

      await eng._test.handleOrderFill({ orderId: 'buy-lookup-fail', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(cancelCalls, 1, 'an unknown pre-check does not block the merge (null semantics unchanged)');
    const lookupWarnings = warnings.filter(w => w.includes('getOrder(tp-lookup-fail) failed'));
    assert.equal(lookupWarnings.length, 1, `rate-limited to one warning, got ${lookupWarnings.length}`);
    assert.match(lookupWarnings[0], /HTTP 429 rate limited/);
    assert.match(lookupWarnings[0], /coinbase/);
    assert.match(lookupWarnings[0], new RegExp(TEST_PAIR));
  });
});

describe('#3808 buy-fill merge skips a target with a known TP fill', () => {
  for (const [label, stampedDuringLookup] of [['before the buy fills', false], ['during the pre-check', true]]) {
    it(`routes the buy to its own body when the fill is recorded ${label}`, async () => {
      let cancelCalls = 0;
      const target = makeBody('target', 50000, 0.01, 'tp-target');
      const known = { orderId: 'tp-target', filledSize: 0.004 };
      if (!stampedDuringLookup) target.knownTpFilled = known;
      const eng = makeEngine({
        bodies: [target],
        adapter: {
          getOrder: async () => {
            if (stampedDuringLookup) target.knownTpFilled = known;
            return { filledSize: 0, status: 'CANCELLED' };
          },
          getOpenOrders: async () => [],
          getOrderFills: async () => buyFills(`buy-known-${stampedDuringLookup}`, 0.01, 50000),
        },
        executor: { cancelBodyTpOrder: async () => { cancelCalls++; return { cancelled: true }; } },
      });

      await eng._test.handleOrderFill({ orderId: `buy-known-${stampedDuringLookup}`, side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

      assert.equal(cancelCalls, 0);
      assert.equal(target.tpOrderId, 'tp-target');
      assert.equal(target.assetQty, 0.01);
      assert.equal(eng._getPositionState().celestialBodies.length, 2);
    });
  }
});
