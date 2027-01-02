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
const fs = require('node:fs');
const path = require('node:path');

// The size optimizer persists per-pair into the SHARED data/config.json;
// neutralize the write before regime-engine is required (it destructures
// updateRegimeConfig at load time), mirroring the other engine-level suites.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { useVirtualClock } = require('./virtual-clock');
const { createRegimeEngine } = require('../src/regime/regime-engine');

const TEST_PAIR = '__test367__';
const JUNK_DIR = path.join(require('../src/config/paths').DATA_DIR, 'coinbase', TEST_PAIR);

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
  getAccountBalance: async () => ({ total: 0 }),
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
  getPendingOrdersList: () => [],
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

/** A sell fill for an offline body TP, shaped for adapter.getOrderFills. */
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

/** @param {{bodies?: ReturnType<typeof makeBody>[], adapter?: Record<string, Function>,
 *   executor?: Record<string, Function>}} [options] */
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
  it('routes through handleOrderFill: removes the body, credits capital, does not freeze/cancel, and does NOT reset the cycle while a sibling body remains', async () => {
    const filled = makeBody('filled', 50000, 0.01, 'tp-filled');
    const sibling = makeBody('sibling', 50000, 0.01, 'tp-sibling');
    let cancelCalls = 0;
    let getOpenOrdersCalls = 0;

    const eng = makeEngine({
      bodies: [filled, sibling],
      adapter: {
        // Only 'tp-filled' is gone from the book; 'tp-sibling' still rests.
        getOpenOrders: async () => { getOpenOrdersCalls++; return [{ orderId: 'tp-sibling' }]; },
        cancelOrder: async () => { cancelCalls++; return { success: true }; },
        getOrder: async (orderId) => (orderId === 'tp-filled'
          ? { status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000 }
          : { status: 'OPEN' }),
        getOrderFills: async (orderId) => (orderId === 'tp-filled' ? sellFill('tp-filled', 0.01, 51000) : []),
      },
    });
    const configBefore = eng._getConfig().maxUsdcDeployed;

    const result = await eng._test.checkOfflineOrderFills();

    assert.equal(cancelCalls, 0, 'offline FILLED body TP must not invoke freezePartialSellFill / cancelOrder');
    assert.equal(getOpenOrdersCalls, 1, 'offline FILLED body TP must not re-query open orders for cancel verification');
    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 1, 'the filled body is removed, the sibling remains');
    assert.equal(pos.celestialBodies[0].id, 'sibling');
    assert.equal(pos.cyclesCompleted, 0, 'cycle must NOT reset while a body is still active');
    assert.equal(pos.celestialState.bodiesCompleted, 1, 'canonical pipeline recorded the completed body');

    // proceeds(510) - costBasis(500) = 10 credited to capital
    assert.ok(Math.abs((eng._getConfig().maxUsdcDeployed - configBefore) - 10) < 1e-6, 'capital growth credited via the canonical pipeline');
    assert.deepEqual(Object.keys(result), ['entriesFilled'], 'offline recovery reports entries only; body TPs book through handleOrderFill');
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
    await require('../src/storage/pending-writes').drainPendingWrites(5_000);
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
        getOrder: async (orderId) => (orderId === 'tp-only'
          ? { status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000 }
          : { status: 'OPEN' }),
        getOrderFills: async () => sellFill('tp-only', 0.01, 51000),
      },
    });
    const pos = eng._getPositionState();
    Object.assign(eng._getConfig(), { tpAutoManaged: true, sizeAutoManaged: true });
    pos.cycleBuys = 3;

    await eng._test.checkOfflineOrderFills();

    assert.equal(pos.celestialBodies.length, 0, 'last body removed');
    assert.equal(pos.cyclesCompleted, 1, 'resetCycle() incremented cyclesCompleted — the #367 defect left this at 0');
    assert.equal(pos.cycleBuys, 0, 'resetCycle() zeroed cycleBuys');
    assert.equal(eng.getStatus().tpOptimizer.sampleCount, 1);
    assert.equal(eng.getStatus().sizeOptimizer.totalCycleCount, 1);
  });
});

describe('#367 offline recovery — error containment (#316)', () => {
  it('an unconfirmed offline partial body-TP fill does not abort recovery of the body behind it', async () => {
    const stuck = makeBody('stuck', 50000, 0.01, 'tp-stuck');
    const later = makeBody('later', 50000, 0.01, 'tp-later');

    let getOpenOrdersCalls = 0;
    const eng = makeEngine({
      bodies: [stuck, later],
      adapter: {
        // Call 1: checkOfflineOrderFills' snapshot (neither TP open -> both offline).
        // Call 2: cancelPartialFillOrder's cross-check for cancelled-partial 'tp-stuck' -> fails,
        //   leaving that cancellation unresolved (issue #316).
        // Call 3: cancelPartialFillOrder's cross-check for 'tp-later' -> not needed for FILLED.
        getOpenOrders: async () => {
          getOpenOrdersCalls++;
          if (getOpenOrdersCalls === 2) throw new Error('open-order lookup unavailable');
          return [];
        },
        getOrder: async (orderId) => (orderId === 'tp-stuck'
          ? { status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000 }
          : { status: 'FILLED', filledSize: 0.01, filledValue: 520, averageFilledPrice: 52000 }),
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

  it('a failing offline full body-TP fill does not abort recovery of the body behind it', async (t) => {
    const clock = useVirtualClock(t);
    const stuck = makeBody('stuck-full', 50000, 0.01, 'tp-stuck-full');
    const later = makeBody('later-full', 50000, 0.01, 'tp-later-full');
    let cancelCalls = 0;

    const eng = makeEngine({
      bodies: [stuck, later],
      adapter: {
        getOpenOrders: async () => [],
        cancelOrder: async () => { cancelCalls++; return { success: true }; },
        getOrder: async (orderId) => (orderId === 'tp-stuck-full'
          // Invalid cumulative quote with empty fills forces handleOrderFill to reject.
          ? { status: 'FILLED', filledSize: 0.01, filledValue: 0, averageFilledPrice: 51000 }
          : { status: 'FILLED', filledSize: 0.01, filledValue: 520, averageFilledPrice: 52000 }),
        getOrderFills: async (orderId) => (orderId === 'tp-later-full' ? sellFill('tp-later-full', 0.01, 52000) : []),
      },
    });

    await clock.run(eng._test.checkOfflineOrderFills());

    assert.equal(cancelCalls, 0, 'full FILLED body TPs must not invoke cancelOrder');
    const pos = eng._getPositionState();
    assert.ok(pos.celestialBodies.some(b => b.id === 'stuck-full'), 'the failed full-fill body is retained for reconcile');
    assert.equal(pos.celestialBodies.some(b => b.id === 'later-full'), false, 'the body BEHIND it was still recovered');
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

describe('#2576 offline recovery — no legacy single take-profit', () => {
  it('with zero bodies it looks up only the pending entries and books no sell', async () => {
    const queried = [];
    const eng = makeEngine({
      adapter: {
        getOrder: async (id) => { queried.push(id); return { status: 'FILLED', filledSize: 0.01, averageFilledPrice: 50000 }; },
        getOrderFills: async (id) => { queried.push(id); return buyFill('entry-offline', 0.01, 50000); },
      },
      executor: { getPendingEntries: () => new Map([['entry-offline', {}]]) },
    });
    Object.assign(eng._getPositionState(), { totalAsset: 0.02, totalCostBasis: 1000, avgCostBasis: 50000, cycleBuys: 2 });
    const result = await eng._test.checkOfflineOrderFills();
    assert.deepEqual(result, { entriesFilled: 1 });
    assert.deepEqual([...new Set(queried)], ['entry-offline']);
    assert.equal(eng._getPositionState().cyclesCompleted, 0);
  });
});

describe('#367 canonical untracked sell audit', () => {
  it('does not reset the cycle on an untracked sell while celestial bodies remain', async () => {
    const eng = makeEngine({
      bodies: [makeBody('still-active', 50000, 0.01)],
      adapter: { getOrderFills: async () => sellFill('untracked-with-body', 0.009, 51000) },
    });
    await eng._test.handleOrderFill({ orderId: 'untracked-with-body', side: 'sell', isPartialFill: false });
    assert.equal(eng._getPositionState().cyclesCompleted, 0);
    assert.equal(eng._getPositionState().celestialBodies.length, 1);
  });
});
