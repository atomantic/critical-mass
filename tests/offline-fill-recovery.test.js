// @ts-check
//
// Characterization tests for #367: checkOfflineOrderFills must route offline
// fills through the SAME canonical fill pipeline (handleOrderFill) that live
// WS/polling fills use, instead of duplicating fill accounting inline.
//
// Covers:
//  - full celestial body TP fill discovered offline (routes through
//    handleOrderFill; body removed, capital credited, no premature reset
//    while other bodies remain)
//  - partial celestial body TP fill discovered offline (pre-existing
//    cancelled-with-partials branch, unchanged by #367 — characterized here
//    for completeness per the issue's acceptance criteria)
//  - offline entry buy fill (creates/merges a celestial body + places its
//    dynamic TP, instead of the old flat totalAsset mutation with no body)
//  - final-body-fills-offline -> resetCycle() runs (the #367 core defect:
//    the old inline body-TP-fill path never checked
//    celestialBodies.length === 0 and never reset the cycle)
//  - error containment (#316): one order whose offline-fill accounting
//    can't be confirmed must not abort recovery of the bodies/entries behind
//    it
//
// Disk safety: throwaway pair '__test367__' -> data/coinbase/__test367__/,
// deleted in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// The size optimizer persists per-pair into the SHARED data/config.json;
// neutralize the write before regime-engine is required (it destructures
// updateRegimeConfig at load time), mirroring the other engine-level suites.
const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

const { useVirtualClock } = require('./virtual-clock');
const { createRegimeEngine } = require('../src/regime-engine');

const TEST_PAIR = '__test367__';
const JUNK_DIR = path.join(require('../src/paths').DATA_DIR, 'coinbase', TEST_PAIR);

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  fs.rmSync(JUNK_DIR, { recursive: true, force: true });
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
});

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

const makeAdapter = (over = {}) => ({
  getOpenOrders: async () => [],
  getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
  getOrderFills: async () => [],
  cancelOrder: async () => ({ success: false }),
  getPositions: async () => [],
  ...over,
});

let tpCounter = 0;
const makeExecutor = (over = {}) => ({
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: `tp-new-${++tpCounter}` }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  cancelAllLadderOrders: async () => ({ cancelled: 0 }),
  getPendingLadderOrders: () => [],
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  getPendingCounts: () => ({ total: 0 }),
  getPendingEntries: () => new Map(),
  getOrderPlacedAt: () => null,
  isLadderOrder: () => false,
  ...over,
});

const makeBody = (id, avgPrice, qty, tpOrderId = null) => ({
  id,
  tier: 'ASTEROID',
  assetQty: qty,
  costBasis: qty * avgPrice,
  avgPrice,
  tpPrice: tpOrderId ? avgPrice * 1.02 : 0,
  tpOrderId,
  assetOnOrder: tpOrderId ? qty : 0,
  buyOrders: [{ orderId: `buy-${id}` }],
  sourceOrderIds: [`buy-${id}`],
});

/** A sell fill for an offline body/legacy TP, shaped for adapter.getOrderFills. */
const sellFill = (orderId, size, price) => [{
  tradeId: `${orderId}-t1`,
  orderId,
  side: 'sell',
  price: String(price),
  size: String(size),
  totalCommission: '0',
  rebate: '0',
  tradeTime: new Date().toISOString(),
}];

/** A buy fill for an offline entry order, shaped for adapter.getOrderFills. */
const buyFill = (orderId, size, price) => [{
  tradeId: `${orderId}-t1`,
  orderId,
  side: 'buy',
  price: String(price),
  size: String(size),
  totalCommission: '0',
  rebate: '0',
  tradeTime: new Date().toISOString(),
}];

const makeEngine = ({ bodies = [], adapter, executor } = {}) => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter(makeAdapter(adapter || {}));
  eng._test.setOrderExecutor(makeExecutor(executor || {}));
  const pos = eng._getPositionState();
  pos.celestialBodies = bodies;
  pos.totalAsset = bodies.reduce((s, b) => s + b.assetQty, 0);
  pos.totalCostBasis = bodies.reduce((s, b) => s + b.costBasis, 0);
  engines.push(eng);
  return eng;
};

describe('#367 offline recovery — full celestial body TP fill', () => {
  it('routes through handleOrderFill: removes the body, credits capital, and does NOT reset the cycle while a sibling body remains', async () => {
    const filled = makeBody('filled', 50000, 0.01, 'tp-filled');
    const sibling = makeBody('sibling', 50000, 0.01, 'tp-sibling');

    const eng = makeEngine({
      bodies: [filled, sibling],
      adapter: {
        // Only 'tp-filled' is gone from the book; 'tp-sibling' still rests.
        getOpenOrders: async () => [{ orderId: 'tp-sibling' }],
        getOrder: async (orderId) => (orderId === 'tp-filled'
          ? { status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000 }
          : { status: 'OPEN' }),
        getOrderFills: async (orderId) => (orderId === 'tp-filled' ? sellFill('tp-filled', 0.01, 51000) : []),
      },
    });
    const configBefore = eng._getConfig().maxUsdcDeployed;

    const result = await eng._test.checkOfflineOrderFills();

    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 1, 'the filled body is removed, the sibling remains');
    assert.equal(pos.celestialBodies[0].id, 'sibling');
    assert.equal(pos.cyclesCompleted, 0, 'cycle must NOT reset while a body is still active');
    assert.equal(pos.celestialState.bodiesCompleted, 1, 'canonical pipeline recorded the completed body');

    // proceeds(510) - costBasis(500) = 10 credited to capital
    assert.ok(Math.abs((eng._getConfig().maxUsdcDeployed - configBefore) - 10) < 1e-6, 'capital growth credited via the canonical pipeline');
    assert.equal(result.tpFilled, false, 'tpFilled only tracks the legacy activeTpOrderId path');
  });
});

describe('#367 offline recovery — partial celestial body TP fill (pre-existing branch, unchanged)', () => {
  it('reduces the body and re-places a TP for the remainder, without removing the body', async () => {
    const body = makeBody('partial', 50000, 0.01, 'tp-partial');
    let placedCount = 0;

    const eng = makeEngine({
      bodies: [body],
      adapter: {
        getOpenOrders: async () => [],
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, averageFilledPrice: 51000 }),
        getOrderFills: async () => sellFill('tp-partial', 0.004, 51000),
      },
      executor: {
        placeBodyTpOrder: async () => { placedCount++; return { success: true, orderId: 'tp-partial-replacement' }; },
      },
    });

    await eng._test.checkOfflineOrderFills();

    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 1, 'body remains active on a partial fill');
    assert.ok(Math.abs(pos.celestialBodies[0].assetQty - 0.006) < 1e-9, 'remaining qty reflects the partial sell');
    assert.equal(placedCount, 1, 'a fresh TP was placed for the remaining size');
  });
});

describe('#367 offline recovery — offline entry buy fill', () => {
  it('books a later expired partial buy when the previous entry status lookup fails', async () => {
    const orderId = 'expired-offline-buy';
    const eng = makeEngine({
      adapter: {
        getOrder: async id => {
          if (id === 'unreadable-entry') throw new Error('temporary outage');
          return { status: 'EXPIRED', filledSize: 0.005, averageFilledPrice: 50000 };
        },
        getOrderFills: async () => buyFill(orderId, 0.005, 50000),
      },
      executor: { getPendingEntries: () => new Map([['unreadable-entry', {}], [orderId, {}]]) },
    });
    assert.equal((await eng._test.checkOfflineOrderFills()).entriesFilled, 1);
    const body = eng._getPositionState().celestialBodies.find(b => b.sourceOrderIds.includes(orderId));
    assert.equal(body?.assetQty, 0.005);
  });

  it('retires an expired WebSocket ladder rung and preserves other resting orders', async () => {
    const cancelled = [];
    const eng = makeEngine({ executor: { handleOrderCancel: id => cancelled.push(id) } });
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: 'other-entry' }];
    pos.pendingLadderOrders = [{ orderId: 'dead-rung' }, { orderId: 'live-rung' }];
    eng._test.handleWsOrderUpdate({ orderId: 'dead-rung', side: 'buy', status: 'EXPIRED', filledSize: 0 });
    await require('../src/pending-writes').drainPendingWrites(5_000);
    assert.deepEqual(cancelled, ['dead-rung']);
    assert.deepEqual(pos.pendingLadderOrders, [{ orderId: 'live-rung' }]);
    assert.deepEqual(pos.pendingEntryOrders, [{ orderId: 'other-entry' }]);
  });

  it('creates a celestial body and places its dynamic TP instead of mutating flat totalAsset', async () => {
    let tpPlacements = 0;
    const eng = makeEngine({
      bodies: [],
      adapter: {
        getOpenOrders: async () => [],
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: 50000 }),
        getOrderFills: async () => buyFill('buy-offline', 0.02, 50000),
      },
      executor: {
        getPendingEntries: () => new Map([['buy-offline', { type: 'entry', placedAt: Date.now() - 5000 }]]),
        placeBodyTpOrder: async () => { tpPlacements++; return { success: true, orderId: 'tp-new-offline' }; },
      },
    });

    const result = await eng._test.checkOfflineOrderFills();

    const pos = eng._getPositionState();
    assert.equal(result.entriesFilled, 1);
    assert.equal(pos.celestialBodies.length, 1, 'a celestial body was created for the offline entry fill');
    const body = pos.celestialBodies[0];
    assert.ok(
      (body.sourceOrderIds || []).includes('buy-offline') || (body.buyOrders || []).some(b => b.orderId === 'buy-offline'),
      'the new body owns the offline entry buy order',
    );
    assert.equal(tpPlacements, 1, 'a dynamic TP was placed for the new body (not the legacy monolithic TP)');
  });
});

describe('#367 offline recovery — final body fills offline triggers a full cycle reset', () => {
  it('resets cycle state when the last celestial body fills while offline', async () => {
    const onlyBody = makeBody('only', 50000, 0.01, 'tp-only');
    const eng = makeEngine({
      bodies: [onlyBody],
      adapter: {
        getOpenOrders: async () => [],
        // Only 'tp-only' (the body TP) reports FILLED. The pre-existing
        // legacy activeTpOrderId branch (untouched by #367) must see its own
        // stale pointer as still OPEN so this test isolates the body-TP path
        // — otherwise both branches would detect a fill and double-reset.
        getOrder: async (orderId) => (orderId === 'tp-only'
          ? { status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000 }
          : { status: 'OPEN' }),
        getOrderFills: async () => sellFill('tp-only', 0.01, 51000),
      },
    });
    const pos = eng._getPositionState();
    Object.assign(eng._getConfig(), { tpAutoManaged: true, sizeAutoManaged: true });
    pos.cycleBuys = 3;
    pos.activeTpOrderId = 'stale-legacy-tp';

    await eng._test.checkOfflineOrderFills();

    assert.equal(pos.celestialBodies.length, 0, 'last body removed');
    assert.equal(pos.cyclesCompleted, 1, 'resetCycle() incremented cyclesCompleted — the #367 defect left this at 0');
    assert.equal(pos.cycleBuys, 0, 'resetCycle() zeroed cycleBuys');
    assert.equal(pos.activeTpOrderId, null, 'resetCycle() cleared the stale legacy TP pointer');
    assert.equal(eng.getStatus().tpOptimizer.sampleCount, 1);
    assert.equal(eng.getStatus().sizeOptimizer.totalCycleCount, 1);
  });
});

describe('#367 offline recovery — error containment (#316)', () => {
  it('an unconfirmed offline body-TP fill does not abort recovery of the body behind it', async () => {
    const stuck = makeBody('stuck', 50000, 0.01, 'tp-stuck');
    const later = makeBody('later', 50000, 0.01, 'tp-later');

    let getOpenOrdersCalls = 0;
    const eng = makeEngine({
      bodies: [stuck, later],
      adapter: {
        // Call 1: checkOfflineOrderFills' snapshot (neither TP open -> both offline).
        // Call 2: cancelPartialFillOrder's cross-check for 'tp-stuck' -> fails,
        //   leaving that cancellation unresolved (issue #316).
        // Call 3: cancelPartialFillOrder's cross-check for 'tp-later' -> succeeds.
        getOpenOrders: async () => {
          getOpenOrdersCalls++;
          if (getOpenOrdersCalls === 2) throw new Error('open-order lookup unavailable');
          return [];
        },
        getOrder: async (orderId) => ({
          status: 'FILLED',
          filledSize: 0.01,
          filledValue: orderId === 'tp-stuck' ? 510 : 520,
          averageFilledPrice: orderId === 'tp-stuck' ? 51000 : 52000,
        }),
        getOrderFills: async (orderId) => (orderId === 'tp-later' ? sellFill('tp-later', 0.01, 52000) : []),
      },
    });

    // Must not throw out of checkOfflineOrderFills itself.
    await eng._test.checkOfflineOrderFills();

    const pos = eng._getPositionState();
    assert.ok(pos.celestialBodies.some(b => b.id === 'stuck'), 'the unconfirmed body is retained for the next reconcile');
    assert.equal(pos.celestialBodies.some(b => b.id === 'later'), false, 'the body BEHIND the stuck one was still recovered');
    assert.equal(pos.celestialBodies.length, 1);
  });

  it('an offline entry whose fill lookup fails still recovers via the order-status fallback (issue #679 follow-up)', async (t) => {
    // The failed lookup waits out the engine's 2s re-read delay; run it on virtual time.
    const clock = useVirtualClock(t);
    // getOrderFills now REJECTS (issue #679) instead of silently returning a
    // partial/empty set when the trade-level scan fails or comes up short.
    // handleOrderFillImpl's own order-status synthetic-fill fallback (built
    // for exactly this "we know the order filled but can't confirm the
    // trade-level detail" situation) absorbs that rejection when the order
    // status it already has (filledSize + averageFilledPrice, from a
    // SEPARATE, already-succeeded adapter.getOrder call) is usable — so this
    // entry is no longer lost; it recovers same as the one behind it.
    const eng = makeEngine({
      bodies: [],
      adapter: {
        getOpenOrders: async () => [],
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000 }),
        getOrderFills: async (orderId) => {
          if (orderId === 'buy-fail') throw new Error('exchange fills lookup down');
          return buyFill('buy-ok', 0.01, 50000);
        },
      },
      executor: {
        getPendingEntries: () => new Map([
          ['buy-fail', { type: 'entry', placedAt: Date.now() - 5000 }],
          ['buy-ok', { type: 'entry', placedAt: Date.now() - 4000 }],
        ]),
      },
    });

    await clock.run(eng._test.checkOfflineOrderFills());

    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 2, 'both entries produced a body — the failing lookup fell back to order-status data instead of losing the fill');
    const sourceIds = pos.celestialBodies.flatMap(b => b.sourceOrderIds || []);
    assert.ok(sourceIds.includes('buy-fail'), 'the entry whose fill lookup failed still recovered via the fallback');
    assert.ok(sourceIds.includes('buy-ok'), 'the entry BEHIND it was still recovered');
  });
});

const setupLegacyTp = (eng, orderId) => {
  Object.assign(eng._getPositionState(), {
    activeTpOrderId: orderId,
    totalAsset: 0.01,
    totalCostBasis: 500,
    avgCostBasis: 50000,
    assetOnOrder: 0.009,
    cycleBuys: 3,
    ladderActive: true,
    pendingLadderOrders: [{ orderId: 'resting-ladder' }],
  });
};

const readClosedTrade = (orderId) => JSON.parse(
  fs.readFileSync(path.join(JUNK_DIR, 'closed-trades.json'), 'utf8'),
).find(t => t.sellOrderId === orderId);

describe('#367 offline recovery — legacy TP', () => {
  it('preserves legacy closed-trade fees, cost basis, holdback, and execution time', async () => {
    const orderId = 'legacy-audit';
    const fills = sellFill(orderId, 0.009, 51000);
    fills[0].totalCommission = '1';
    fills[0].tradeTime = '2026-09-01T12:00:00.000Z';
    const eng = makeEngine({
      adapter: {
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.009, averageFilledPrice: 51000 }),
        getOrderFills: async () => fills,
      },
      executor: { cancelAllLadderOrders: async () => ({ cancelled: 1 }) },
    });
    setupLegacyTp(eng, orderId);
    assert.equal((await eng._test.checkOfflineOrderFills()).tpFilled, true);
    const trade = readClosedTrade(orderId);
    assert.equal(trade.qtySold, 0.009);
    assert.equal(trade.sellFees, 1);
    assert.equal(trade.sellProceeds, 458);
    assert.equal(trade.costBasis, 450);
    assert.equal(trade.buyAvgPrice, 50000);
    assert.equal(trade.pnl, 8);
    assert.equal(trade.holdbackAsset, 0.001);
    assert.equal(trade.timestamp, Date.parse(fills[0].tradeTime));
    assert.equal(trade.source, 'offline');
    assert.equal(eng._getPositionState().cyclesCompleted, 1);
  });

  it('uses canonical capital, buy linkage, optimizers, ladder cleanup, and live-fill dedup', async () => {
    const orderId = 'legacy-lifecycle';
    let cancellations = 0;
    const eng = makeEngine({
      adapter: {
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.009, averageFilledPrice: 51000 }),
        getOrderFills: async () => sellFill(orderId, 0.009, 51000),
      },
      executor: { cancelAllLadderOrders: async () => { cancellations++; return { cancelled: 1 }; } },
    });
    setupLegacyTp(eng, orderId);
    Object.assign(eng._getConfig(), { tpAutoManaged: true, sizeAutoManaged: true });
    const ledger = eng.getFillLedger();
    ledger.startNewCycle();
    ledger.ingestFill(buyFill('legacy-source-buy', 0.01, 50000)[0]);
    const beforeCapital = eng._getConfig().maxUsdcDeployed;
    await eng._test.checkOfflineOrderFills();
    await eng._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });
    const state = eng.getStatus();
    assert.equal(eng._getConfig().maxUsdcDeployed - beforeCapital, 9);
    assert.equal(state.position.cyclesCompleted, 1);
    assert.equal(state.position.activeTpOrderId, null);
    assert.equal(state.position.cycleBuys, 0);
    assert.equal(state.tpOptimizer.sampleCount, 1);
    assert.equal(state.sizeOptimizer.totalCycleCount, 1);
    assert.equal(cancellations, 1);
    assert.equal(state.closedTradesSummary.count, 1);
    assert.equal(ledger.getFillsForOrder('legacy-source-buy')[0].sellOrderId, orderId);
    assert.deepEqual(readClosedTrade(orderId).buyOrderIds, ['legacy-source-buy']);
  });

  for (const failure of ['status', 'fills']) {
    it(`contains legacy ${failure} lookup failure and recovers the next entry`, async () => {
      // Per-iteration order id: both iterations share TEST_PAIR's ledger, and
      // reusing one trade would hand the second iteration only a row the first
      // already booked into a (since discarded) body — which handleOrderFill
      // rightly refuses to rebook (issue #671).
      const nextEntry = `entry-after-legacy-${failure}`;
      const eng = makeEngine({
        adapter: {
          getOrder: async (id) => {
            if (id === 'legacy-failed' && failure === 'status') throw new Error('status unavailable');
            return { status: 'FILLED', filledSize: 0.01, averageFilledPrice: 50000 };
          },
          getOrderFills: async (id) => {
            if (id === 'legacy-failed') throw new Error('fills unavailable');
            return buyFill(nextEntry, 0.01, 50000);
          },
        },
        executor: { getPendingEntries: () => new Map([[nextEntry, {}]]) },
      });
      setupLegacyTp(eng, 'legacy-failed');
      const result = await eng._test.checkOfflineOrderFills();
      assert.equal(result.tpFilled, false);
      assert.equal(result.entriesFilled, 1);
      assert.equal(eng._getPositionState().activeTpOrderId, 'legacy-failed');
      assert.equal(eng._getPositionState().cyclesCompleted, 0);
      assert.equal(eng._getPositionState().celestialBodies.length, 1);
    });
  }
});


describe('#367 canonical legacy sell audit', () => {
  it('records a live legacy sell and excludes unrelated body-owned buys', async () => {
    const orderId = 'legacy-live';
    const eng = makeEngine({
      adapter: { getOrderFills: async () => sellFill(orderId, 0.009, 51000) },
      executor: { cancelAllLadderOrders: async () => ({ cancelled: 1 }) },
    });
    setupLegacyTp(eng, orderId);
    const ledger = eng.getFillLedger();
    ledger.startNewCycle();
    ledger.ingestFill(buyFill('unrelated-body-buy', 0.01, 50000)[0]);
    ledger.annotateFillsByOrderId('unrelated-body-buy', { isBodyOwned: true, bodyId: 'other-body' });
    await eng._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });
    assert.equal(readClosedTrade(orderId).source, 'live');
    assert.deepEqual(readClosedTrade(orderId).buyOrderIds, []);
    assert.equal(ledger.getFillsForOrder('unrelated-body-buy')[0].sellOrderId, undefined);
  });

  it('does not record or reset an untracked sell while celestial bodies remain', async () => {
    const eng = makeEngine({
      bodies: [makeBody('still-active', 50000, 0.01)],
      adapter: { getOrderFills: async () => sellFill('untracked-with-body', 0.009, 51000) },
    });
    await eng._test.handleOrderFill({ orderId: 'untracked-with-body', side: 'sell', isPartialFill: false });
    assert.equal(eng.getStatus().closedTradesSummary.count, 0);
    assert.equal(eng._getPositionState().cyclesCompleted, 0);
    assert.equal(eng._getPositionState().celestialBodies.length, 1);
  });

  it('does not double-credit capital on a retry after the claim was already made, but still completes the cycle close (codex convergence review, round 4)', async () => {
    // handleOrderFill's wrapper clears the outer sell dedup key on ANY
    // throw (so a genuine failure can retry), and this engine's own
    // bounded incompleteFills retry (issue #679 follow-up) can also
    // re-invoke a terminal fill callback. Two invariants must both hold on
    // a retry that finds the capital credit already claimed (e.g. a prior
    // attempt got past claimCapitalCredit but then resetCycle()'s network
    // cancel call threw):
    //   1. cyclesCompleted/capital must NOT be re-applied a second time
    //      (claim-gated, tested directly against fillLedger.claimCapitalCredit
    //      below).
    //   2. resetCycle() and the closed-trade record must NOT be stranded —
    //      an earlier round of this fix gated the WHOLE block on the same
    //      claim, so a retry that found it already claimed skipped
    //      resetCycle entirely and the cycle never actually finished
    //      closing. Verify the cycle boundary (fillLedger's current cycle
    //      id) actually advances even when the claim was pre-made.
    const orderId = 'legacy-retry';
    const eng = makeEngine({
      bodies: [],
      adapter: { getOrderFills: async () => sellFill(orderId, 0.009, 51000) },
      executor: { cancelAllLadderOrders: async () => ({ cancelled: 1 }) },
    });
    setupLegacyTp(eng, orderId);
    const ledger = eng.getFillLedger();
    ledger.startNewCycle();
    // Pre-ingest the sell's own fill so claimCapitalCredit has a matching
    // row to mark (mirrors what the ingest loop inside handleOrderFillImpl
    // would already have done on the earlier, throwing attempt), then
    // claim it directly — standing in for "an earlier attempt already got
    // this far before resetCycle threw".
    ledger.ingestFill(sellFill(orderId, 0.009, 51000)[0]);
    assert.equal(ledger.claimCapitalCredit(orderId), true, 'the simulated earlier attempt successfully claims it once');

    const cyclesBefore = eng._getPositionState().cyclesCompleted;
    const capitalBefore = eng._getConfig().maxUsdcDeployed;
    const cycleIdBefore = ledger.getCurrentCycleId();
    await eng._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });

    assert.equal(eng._getPositionState().cyclesCompleted, cyclesBefore, 'a retry past the claim point must not re-increment cyclesCompleted');
    assert.equal(eng._getConfig().maxUsdcDeployed, capitalBefore, 'a retry past the claim point must not re-credit capital');
    assert.equal(eng.getStatus().closedTradesSummary.count, 1, 'the closed-trade record is NOT gated by the capital claim — it must still be written (dedupes on its own)');
    assert.notEqual(ledger.getCurrentCycleId(), cycleIdBefore, 'resetCycle must still run (and actually start a new cycle) even when the capital claim was already made — the close must not be stranded');
  });
});
