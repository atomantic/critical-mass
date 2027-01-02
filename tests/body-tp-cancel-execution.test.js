// @ts-check
//
// Regression tests for #670: TP cancel/replace paths (operator TP edit,
// reconcile stale-size, post-merge stale-size, startup reprice) must book a
// tranche the TP sold DURING the cancel before re-placing. cancelBodyTpOrder
// reports that race as `{cancelled: true, filledSize > 0}` and has already
// dropped executor tracking, so ignoring filledSize loses the sale (no
// bodyPnl, no consumption record) and re-lists asset the body no longer holds.
//
// Disk safety: throwaway pair '__test670__' lives under a disposable temp root
// that is removed in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-tp-cancel-exec-test');

// Neutralize the size optimizer's shared-config write BEFORE regime-engine is
// required (it destructures updateRegimeConfig at load).
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

// start() connects a REAL websocket feed — stub it BEFORE regime-engine is
// required (it destructures createWebSocketFeed at load).
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime/regime-engine');

const TEST_PAIR = '__test670__';

const engines = [];
/** Engines that ran start() and so own production intervals only stop() clears. */
const started = new Set();
after(async () => {
  // stop() clears the production intervals start() schedules.
  for (const eng of engines) {
    if (started.has(eng)) await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolatedData.cleanup();
});

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

const EXECUTION = { cancelled: true, filled: false, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };

const sellFill = (orderId, size = '0.004') => [{
  tradeId: `${orderId}-t1`,
  orderId,
  side: 'sell',
  price: '50500',
  size,
  totalCommission: '0.02',
  rebate: '0',
  liquidityIndicator: 'MAKER',
  tradeTime: new Date().toISOString(),
}];

const makeBody = (tpOrderId) => ({
  id: 'b1',
  tier: 'ASTEROID',
  assetQty: 0.01,
  costBasis: 500,
  avgPrice: 50000,
  tpPrice: 50500,
  tpOrderId,
  // Deliberately stale vs. what calculateTakeProfitSize wants, so the
  // reconcile stale-size branch fires.
  assetOnOrder: 0.005,
  buyOrders: [{ orderId: 'seed-b1', price: 50000, assetQty: 0.01, sizeUsdc: 500, filledAt: 1 }],
  sourceOrderIds: ['seed-b1'],
});

/**
 * @param {{cancelResult: Object, adapter?: Object, executor?: Object, productDetails?: typeof PRODUCT_DETAILS, pair?: string}} opts
 */
const makeEngine = ({ cancelResult, adapter = {}, executor = {}, productDetails = PRODUCT_DETAILS, pair = TEST_PAIR }) => {
  const placed = [];
  const cancels = [];
  let n = 0;
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(productDetails);
  eng._test.setAdapter({
    // Terminal-confirm lookups made by the partial-sell freeze.
    getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 }),
    getOpenOrders: async () => [],
    cancelOrder: async () => ({ success: false }),
    getOrderFills: async (orderId) => sellFill(orderId),
    ...adapter,
  });
  const liveExecutor = eng._test.getOrderExecutor();
  eng._test.setOrderExecutor({
    cancelBodyTpOrder: async (bodyId, orderId) => { cancels.push(orderId); return cancelResult; },
    placeBodyTpOrder: async (size, price) => { placed.push([size, price]); return { success: true, orderId: `tp-new-${++n}` }; },
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    markSettled: () => {},
    removeBodyTracking: () => {},
    handleOrderFill: () => {},
    getPendingCounts: () => ({ total: 0 }), getPendingLadderOrders: () => [],
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    ...executor,
  });
  const pos = eng._getPositionState();
  pos.celestialBodies = [makeBody('tp-old')];
  pos.totalAsset = 0.01;
  pos.totalCostBasis = 500;
  engines.push(eng);
  return { eng, placed, cancels, liveExecutor };
};

/** Seed the source buy's ledger row so the sale's consumption can be recorded. */
const seedBuy = (eng) => {
  eng.getFillLedger().ingestFill({
    tradeId: 'seed-b1-t1', orderId: 'seed-b1', side: 'buy', price: '50000', size: '0.01',
    totalCommission: '0', rebate: '0', liquidityIndicator: 'TAKER', tradeTime: new Date().toISOString(),
  });
};

const readSellRow = (orderId, pair = TEST_PAIR) => {
  const ledger = JSON.parse(fs.readFileSync(path.join(isolatedData.fundDir('coinbase', pair), 'fill-ledger.json'), 'utf8'));
  return ledger.find(f => f.orderId === orderId);
};

const assertBookedAndResized = (eng, placed, orderId, pair = TEST_PAIR) => {
  const body = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
  assert.ok(body, 'body survives a partial sale');
  assert.ok(Math.abs(body.assetQty - 0.006) < 1e-9, `sold tranche deducted, got ${body.assetQty}`);
  assert.ok(Math.abs(body.costBasis - 300) < 1e-6, `prorated cost deducted, got ${body.costBasis}`);
  assert.notEqual(body.tpOrderId, orderId, 'body no longer points at the cancelled TP');

  const sell = readSellRow(orderId, pair);
  assert.ok(sell, 'the sale reached the fill ledger');
  assert.ok(Math.abs(sell.bodyPnl - 1.98) < 1e-9, `sale carries bodyPnl, got ${sell.bodyPnl}`);
  assert.equal(sell.bodyHoldbackAsset, 0, 'a partial sale books no reserves');

  // Per-buy consumption record (issue #607) written by the partial-sell path.
  const consumption = eng.getFillLedger().getBuyOrderConsumption('seed-b1');
  assert.ok(consumption?.consumedBy, 'the source buy records what the sale consumed');

  assert.ok(placed.length >= 1, 'a replacement TP was placed');
  for (const [size] of placed) {
    assert.ok(size <= 0.006 + 1e-12, `replacement TP ${size} must not exceed the 0.006 the body still holds`);
  }
};

describe('#670 TP cancel-for-replace books executions during cancel', () => {
  it('setBodyTpPercent books the sold tranche and never re-lists it', async () => {
    const { eng, placed, cancels } = makeEngine({ cancelResult: EXECUTION });
    seedBuy(eng);

    const result = await eng.setBodyTpPercent('b1', 2);

    assert.deepEqual(cancels, ['tp-old']);
    assert.equal(result.success, false, 'the edit is not applied over a mid-cancel sale');
    assert.match(result.message, /sold during cancel/);
    assertBookedAndResized(eng, placed, 'tp-old');
    assert.equal(placed.length, 1, 'only the booking path re-placed — the full-size edit TP was not');
  });

  it('reconcile stale-size re-place books the sold tranche instead of re-listing it', async () => {
    const { eng, placed, cancels } = makeEngine({
      cancelResult: EXECUTION,
      adapter: {
        // Reconcile sees an OPEN, unfilled TP whose size is stale.
        getOrder: async () => (cancels.length === 0
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 }),
      },
    });
    seedBuy(eng);

    await eng._test.reconcileTick();

    assert.deepEqual(cancels, ['tp-old'], 'stale-size branch cancelled the TP');
    assertBookedAndResized(eng, placed, 'tp-old');
    assert.equal(placed.length, 1, 'the stale-size branch did not also re-place a full-size TP');
  });

  it('keeps the TP identity for reconciliation when booking the execution fails', async () => {
    const { eng, placed } = makeEngine({
      cancelResult: EXECUTION,
      // The freeze cannot confirm the order terminal → booking throws.
      adapter: { getOpenOrders: async () => [{ orderId: 'tp-old' }] },
    });

    const result = await eng.setBodyTpPercent('b1', 2);

    assert.equal(result.success, false);
    assert.match(result.message, /deferred to reconciliation/);
    const body = eng._getPositionState().celestialBodies[0];
    assert.equal(body.tpOrderId, 'tp-old', 'reconcile can still find the CANCELLED partial');
    assert.equal(body.assetQty, 0.01, 'nothing booked yet');
    assert.equal(placed.length, 0, 'no replacement TP over un-booked asset');
  });

  for (const [name, cancelResult, message] of /** @type {const} */ ([
    ['filled', { cancelled: false, filled: true, filledSize: 0.005 }, /already filled/],
    ['unresolved', { cancelled: false, filled: false, filledSize: 0 }, /cancel failed/],
  ])) {
    it(`setBodyTpPercent leaves the TP untouched when the cancel is ${name}`, async () => {
      const { eng, placed } = makeEngine({ cancelResult });
      const result = await eng.setBodyTpPercent('b1', 2);
      assert.equal(result.success, false);
      assert.match(result.message, message);
      const body = eng._getPositionState().celestialBodies[0];
      assert.equal(body.tpOrderId, 'tp-old');
      assert.equal(body.assetQty, 0.01);
      assert.equal(placed.length, 0);
    });
  }

  it('setBodyTpPercent still re-places on a clean cancel', async () => {
    const { eng, placed } = makeEngine({ cancelResult: { cancelled: true, filled: false, filledSize: 0 } });
    const result = await eng.setBodyTpPercent('b1', 2);
    assert.equal(result.success, true, result.message);
    const body = eng._getPositionState().celestialBodies[0];
    assert.equal(body.assetQty, 0.01);
    assert.equal(body.tpOrderId, 'tp-new-1');
    assert.equal(placed.length, 1);
  });
  it('post-merge stale-size re-place books the sold tranche instead of re-listing it', async () => {
    // The original minimum requires a full-quantity sell. Once the minimum
    // drops during placement, holdback fits and the new TP is genuinely stale.
    // Its cancellation races a 0.004 fill.
    let cancelCalls = 0;
    const { eng, placed } = makeEngine({
      cancelResult: null,
      productDetails: { baseMinSize: '0.0197', baseIncrement: '0.00000001' },
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old'
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 }),
        getOrderFills: async (orderId) => (orderId === 'buy-new'
          ? [{ tradeId: 'buy-new-t1', orderId, side: 'buy', price: '50000', size: '0.01', totalCommission: '0.05', rebate: '0', tradeTime: new Date().toISOString() }]
          : sellFill(orderId)),
      },
      executor: {
        // First cancel: the merge target's own TP (clean). Second: the
        // post-merge stale-size re-place, which sold 0.004 during the cancel.
        cancelBodyTpOrder: async () => (++cancelCalls === 1 ? { cancelled: true, filled: false, filledSize: 0 } : EXECUTION),
        placeBodyTpOrder: async (size, price) => {
          placed.push([size, price]);
          eng._test.setProductDetails(PRODUCT_DETAILS);
          return { success: true, orderId: `tp-new-${placed.length}` };
        },
        // Force findMergeTarget to pick the single existing body.
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    });

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    assert.equal(cancelCalls, 2, 'merge cancel + post-merge stale-size cancel');
    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
    assert.ok(Math.abs(body.assetQty - 0.016) < 1e-9, `sold tranche deducted from the merged body, got ${body.assetQty}`);
    assert.notEqual(body.tpOrderId, 'tp-new-1', 'body no longer points at the cancelled post-merge TP');
    const sell = readSellRow('tp-new-1');
    assert.ok(sell && Number.isFinite(sell.bodyPnl), 'the sale was booked with bodyPnl');
    assert.equal(placed[0][0], 0.02, 'the first (merge) placement sold the full body');
    for (const [size] of placed.slice(1)) {
      assert.ok(size <= 0.016 + 1e-12, `re-placed TP ${size} must not exceed the 0.016 the body still holds`);
    }
  });

  it('startup overpriced-TP reprice books the sold tranche instead of re-listing it', async () => {
    const restored = [];
    // Own pair: start() reloads persisted state, which earlier tests wrote
    // for TEST_PAIR.
    const pair = '__test670startup__';
    const { eng, placed, cancels } = makeEngine({
      pair,
      cancelResult: EXECUTION,
      adapter: {
        getProductIncrements: async () => ({ ...PRODUCT_DETAILS, quoteIncrement: '0.01' }),
        getCurrentPrice: async () => 50000,
        getAccountBalance: async () => ({ available: 0, hold: 0 }),
        loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
        // Live and unfilled at restore time; CANCELLED with the tranche once
        // the reprice has cancelled it.
        getOrder: async () => (cancels.length === 0
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 }),
      },
      executor: {
        setPriceIncrement: () => {},
        restorePendingOrder: () => {},
        restoreBodyTpOrder: (...args) => restored.push(args),
        exportState: () => ({}),
        cancelAllEntries: async () => {},
        cancelAllLadderOrders: async () => {},
        handleOrderCancel: () => {},
      },
    });
    eng._test.setRunning(false);
    // Far above any tier's TP cap → the startup reprice fires.
    eng._getPositionState().celestialBodies[0].tpPrice = 75000;
    seedBuy(eng);

    started.add(eng);
    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);

    assert.ok(restored.some(([bodyId, orderId]) => bodyId === 'b1' && orderId === 'tp-old'), 'tracking restored before the reprice');
    assert.deepEqual(cancels, ['tp-old'], 'reprice cancelled through the executor');
    assertBookedAndResized(eng, placed, 'tp-old', pair);
    assert.equal(placed.length, 1, 'the reprice did not also re-place a full-size TP');
  });
  it('closes the cycle if the last TP sells its planned size during a split', async () => {
    const pair = '__testsplitfull__';
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: { ...EXECUTION, filledSize: 0.005, filledValue: 252.5 },
      adapter: {
        getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
        getOrderFills: async orderId => sellFill(orderId, '0.005'),
      },
    });
    const pos = eng._getPositionState();
    const body = pos.celestialBodies[0];
    pos.cycleBuys = 2;
    body.sourceOrderIds = ['seed-b1', 'seed-b2'];
    body.buyOrders = body.sourceOrderIds.map(orderId => ({
      orderId, price: 50000, assetQty: 0.005, sizeUsdc: 250, filledAt: 1,
    }));

    const result = await eng.splitBody('b1', { movedOrderIds: ['seed-b1'] });
    assert.match(result.message, /filled during cancel/);
    assert.equal(pos.celestialBodies.length, 0);
    assert.equal(pos.cycleBuys, 0);
    assert.equal(placed.length, 0);
    assert.ok(Math.abs(readSellRow('tp-old', pair).bodyHoldbackAsset - 0.005) < 1e-9);
  });

  it('books a TP that executed its full planned size during the cancel as a completed cycle, not a partial', async () => {
    // Cancel-after-full-fill: the whole assetOnOrder (0.005) sold; the other
    // 0.005 of the body is designed holdback and must become reserves, not a
    // re-listed "remainder".
    const { eng, placed } = makeEngine({
      cancelResult: { cancelled: true, filled: false, filledSize: 0.005, filledValue: 252.5, averageFilledPrice: 50500, totalFees: 0.025 },
      adapter: {
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.005, filledValue: 252.5, averageFilledPrice: 50500 }),
        getOrderFills: async (orderId) => sellFill(orderId, '0.005'),
      },
      pair: '__test670full__',
    });

    const result = await eng.setBodyTpPercent('b1', 2);

    assert.equal(result.success, false);
    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 0, 'the completed TP closed its body');
    assert.equal(placed.length, 0, 'the designed holdback is not re-listed');
    const sell = readSellRow('tp-old', '__test670full__');
    assert.ok(Math.abs(sell.bodyHoldbackAsset - 0.005) < 1e-9, `holdback booked as reserves, got ${sell.bodyHoldbackAsset}`);
    assert.equal(sell.partialFill, undefined, 'not annotated as a partial fill');
  });
  it('books the sale when the exchange omits filledSize from the CANCELLED status', async () => {
    // cancelBodyTpOrder knows 0.004 sold (its polled high-water mark), but the
    // exchange's CANCELLED status carries no cumulative size.
    const { eng, placed } = makeEngine({
      cancelResult: EXECUTION,
      adapter: { getOrder: async () => ({ status: 'CANCELLED' }) },
      pair: '__test670nosize__',
    });
    seedBuy(eng);

    const result = await eng.setBodyTpPercent('b1', 2);

    assert.match(result.message, /sold during cancel — sale booked/);
    assertBookedAndResized(eng, placed, 'tp-old', '__test670nosize__');
  });
  it('reconcile retries a failed booking with the known execution even when the status omits filledSize', async () => {
    let openOrders = [{ orderId: 'tp-old' }];
    const { eng, placed } = makeEngine({
      cancelResult: EXECUTION,
      adapter: {
        // The first booking cannot confirm the order terminal; afterwards the
        // exchange reports CANCELLED with no cumulative size at all.
        getOpenOrders: async () => openOrders,
        getOrder: async () => ({ status: 'CANCELLED' }),
      },
      pair: '__test670retry__',
    });
    seedBuy(eng);

    const first = await eng.setBodyTpPercent('b1', 2);
    assert.match(first.message, /deferred to reconciliation/);
    const body = eng._getPositionState().celestialBodies[0];
    assert.equal(body.tpOrderId, 'tp-old');
    assert.equal(body.pendingTpCancelExecution.filledSize, 0.004, 'the known execution is kept for the retry');

    openOrders = [];
    await eng._test.reconcileTick();

    assertBookedAndResized(eng, placed, 'tp-old', '__test670retry__');
    assert.equal(body.pendingTpCancelExecution, undefined, 'marker cleared once booked');
  });

  it('keeps the known execution when the retry is skipped as a duplicate (#3809)', async () => {
    let openOrders = [{ orderId: 'tp-old' }];
    const pair = '__test3809skip__';
    const { eng, placed } = makeEngine({
      cancelResult: EXECUTION,
      adapter: { getOpenOrders: async () => openOrders, getOrder: async () => ({ status: 'CANCELLED' }) },
      pair,
    });
    seedBuy(eng);
    await eng.setBodyTpPercent('b1', 2);
    const body = eng._getPositionState().celestialBodies[0];
    openOrders = [];

    // Another delivery of the same sale holds its dedup key but has booked nothing yet.
    eng._test.expiringStores.sell.add('tp-old:0.00400000');
    await eng._test.reconcileTick();
    assert.equal(body.tpOrderId, 'tp-old');
    assert.equal(body.pendingTpCancelExecution?.filledSize, 0.004, 'a skipped retry keeps the execution');
    assert.equal(placed.length, 0, 'nothing is listed for the unreduced body');

    eng._test.expiringStores.sell.clear();
    await eng._test.reconcileTick();
    assertBookedAndResized(eng, placed, 'tp-old', pair);
    assert.equal(body.pendingTpCancelExecution, undefined);
  });

  it('reconcile keeps a known execution when the exchange can no longer find the TP', async () => {
    let orderMissing = true;
    const settled = [];
    const pair = '__test2326reconcile__';
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: EXECUTION,
      adapter: {
        getOrder: async () => {
          if (orderMissing) throw Object.assign(new Error('historical order unavailable'), { orderNotFound: true });
          return { status: 'CANCELLED' };
        },
      },
      executor: { markSettled: orderId => settled.push(orderId) },
    });
    seedBuy(eng);

    const first = await eng.setBodyTpPercent('b1', 2);
    assert.match(first.message, /deferred to reconciliation/);
    await Promise.all(eng._test.reconcileBodyTps());

    const body = eng._getPositionState().celestialBodies[0];
    assert.deepEqual(settled, ['tp-old'], 'the missing order was routed to execution booking');
    assert.equal(placed.length, 0, 'unconfirmed booking cannot place another TP');
    assert.equal(body.tpOrderId, 'tp-old');
    assert.equal(body.pendingTpCancelExecution?.filledSize, EXECUTION.filledSize);

    orderMissing = false;
    await Promise.all(eng._test.reconcileBodyTps());

    assertBookedAndResized(eng, placed, 'tp-old', pair);
    assert.equal(body.pendingTpCancelExecution, undefined);
  });

  it('classifies a full execution on a legacy body with no assetOnOrder as a completed TP', async () => {
    const { eng, placed } = makeEngine({
      cancelResult: { cancelled: true, filled: false, filledSize: 0.0099, filledValue: 499.95, averageFilledPrice: 50500, totalFees: 0.05 },
      adapter: {
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.0099 }),
        getOrderFills: async (orderId) => sellFill(orderId, '0.0099'),
      },
      pair: '__test670legacy__',
    });
    eng._getPositionState().celestialBodies[0].assetOnOrder = 0;

    await eng.setBodyTpPercent('b1', 2);

    assert.equal(eng._getPositionState().celestialBodies.length, 0, 'the completed TP closed its body');
    assert.equal(placed.length, 0);
  });
  for (const { slug, label, status, remainsMissingAtStartup = false } of [
    { slug: 'omits', label: 'omits filledSize', status: { status: 'CANCELLED' } },
    {
      slug: 'understates',
      label: 'understates filledSize',
      status: { status: 'CANCELLED', filledSize: 0.002, filledValue: 101, averageFilledPrice: 50500 },
    },
    { slug: 'temporarily-missing', label: 'temporarily loses the order', status: null },
    { slug: 'persistently-missing', label: 'persistently loses the order', status: null, remainsMissingAtStartup: true },
  ]) {
    it(`startup recovery handles a persisted cancel execution when the exchange ${label}`, async () => {
      // A cancel-for-replace booking failed before a restart: the body still
      // points at the cancelled TP and carries the known 0.004 sale.
      const pair = `__test670restart_${slug}__`;
      let orderMissing = status === null;
      const { eng, placed, cancels } = makeEngine({
        pair,
        cancelResult: { cancelled: true, filled: false, filledSize: 0 },
        adapter: {
          getProductIncrements: async () => ({ ...PRODUCT_DETAILS, quoteIncrement: '0.01' }),
          getCurrentPrice: async () => 50000,
          getAccountBalance: async () => ({ available: 0, hold: 0 }),
          loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
          getOpenOrders: async () => [],
          getOrder: async (orderId) => {
            if (orderId === 'tp-old' && orderMissing) {
              orderMissing = remainsMissingAtStartup;
              throw Object.assign(new Error('historical order unavailable'), { orderNotFound: true });
            }
            return status ?? { status: orderId === 'tp-old' ? 'CANCELLED' : 'OPEN' };
          },
        },
        executor: {
          setPriceIncrement: () => {},
          getPendingEntries: () => new Map(),
          restorePendingOrder: () => {},
          restoreBodyTpOrder: () => {},
          exportState: () => ({}),
          cancelAllEntries: async () => {},
          cancelAllLadderOrders: async () => {},
          handleOrderCancel: () => {},
        },
      });
      eng._test.setRunning(false);
      const body = eng._getPositionState().celestialBodies[0];
      body.pendingTpCancelExecution = { orderId: 'tp-old', filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
      if (remainsMissingAtStartup) body.needsTpReprice = true;
      seedBuy(eng);

      started.add(eng);
      const result = await eng.start();
      assert.equal(result.success, true, `start() must succeed: ${result.error}`);

      if (remainsMissingAtStartup) {
        assert.equal(placed.length, 0, 'startup must not replace an unbooked sale');
        assert.equal(cancels.length, 0, 'startup repricing must leave the pending booking alone');
        const persisted = JSON.parse(fs.readFileSync(path.join(isolatedData.fundDir('coinbase', pair), 'regime-state.json'), 'utf8'));
        const savedBody = persisted.position.celestialBodies.find(b => b.id === 'b1');
        assert.ok(savedBody, 'startup persisted the body');
        assert.equal(savedBody.tpOrderId, 'tp-old');
        assert.equal(savedBody.needsTpReprice, true);
        assert.equal(savedBody.pendingTpCancelExecution?.filledSize, EXECUTION.filledSize);

        orderMissing = false;
        await Promise.all(eng._test.reconcileBodyTps());
      }

      assertBookedAndResized(eng, placed, 'tp-old', pair);
      const live = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
      assert.equal(live.pendingTpCancelExecution, undefined, 'marker cleared once booked');
    });
  }

  it('accepts the final trade-level fills over a stale high-water size when the CANCELLED status omits filledSize', async () => {
    // The executor's polled high-water mark (0.004) lags the true final fill
    // (0.0045); the exchange's CANCELLED status carries no size.
    const { eng, placed } = makeEngine({
      cancelResult: EXECUTION,
      adapter: {
        getOrder: async () => ({ status: 'CANCELLED' }),
        getOrderFills: async (orderId) => sellFill(orderId, '0.0045'),
      },
      pair: '__test670stale__',
    });
    seedBuy(eng);

    const result = await eng.setBodyTpPercent('b1', 2);

    assert.match(result.message, /sold during cancel — sale booked/);
    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
    assert.ok(Math.abs(body.assetQty - 0.0055) < 1e-9, `the true final fill is deducted, got ${body.assetQty}`);
    assert.equal(body.pendingTpCancelExecution, undefined, 'booked, not left for an endless retry');
    assert.ok(readSellRow('tp-old', '__test670stale__'), 'the sale reached the fill ledger');
    for (const [size] of placed) assert.ok(size <= 0.0055 + 1e-12, `re-placed TP ${size} fits the remaining body`);
  });
});

// ---------------------------------------------------------------------------
// #744 follow-ups: the merge-snapshot stale-TP cancel, reconcile's partial
// routes on a full planned-size execution, and the stale cancel-execution
// marker.
// ---------------------------------------------------------------------------

const { isFullTpExecution, pruneStaleTpCancelMarkers } = require('../src/regime/regime-pure-helpers');

const buyFill = (orderId, size = '0.01') => [{
  tradeId: `${orderId}-t1`, orderId, side: 'buy', price: '50000', size,
  totalCommission: '0.05', rebate: '0', liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString(),
}];

/**
 * Drive a buy that merges into b1 (clean cancel of tp-old → Race-3 snapshot,
 * merged body re-armed on tp-new-1), then deliver the snapshot's late 0.002
 * fill. The merge-snapshot branch deducts it and cancels the live body's
 * now-oversized tp-new-1 — the cancel under test.
 */
const runMergeSnapshotStaleCancel = async ({ pair, staleCancel, adapter = {}, executor = {} }) => {
  let cancelCalls = 0;
  const { eng, placed } = makeEngine({
    pair,
    cancelResult: null,
    adapter: {
      getOrder: async (orderId) => (orderId === 'tp-old'
        ? { status: 'OPEN', filledSize: 0 }
        : { status: 'CANCELLED', filledSize: staleCancel.filledSize, filledValue: staleCancel.filledValue, averageFilledPrice: 50500, totalFees: staleCancel.totalFees }),
      getOrderFills: async (orderId) => {
        if (orderId === 'buy-new') return buyFill(orderId);
        if (orderId === 'tp-old') return sellFill(orderId, '0.002');
        return sellFill(orderId, String(staleCancel.filledSize));
      },
      ...adapter,
    },
    executor: {
      cancelBodyTpOrder: async () => (++cancelCalls === 1 ? { cancelled: true, filled: false, filledSize: 0 } : staleCancel),
      // Force findMergeTarget to pick the single existing body.
      getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      ...executor,
    },
  });
  seedBuy(eng);

  await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
  const merged = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
  assert.equal(merged.tpOrderId, 'tp-new-1', 'merged body re-armed on a fresh TP');
  assert.ok(eng._test.getMergeTpSnapshots().completed.has('tp-old'), 'the cancelled TP left a Race-3 snapshot');
  const placedBeforeSnapshot = placed.length;

  // The snapshot TP's late fill: a true partial (0.002 of its 0.005).
  await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', status: 'CANCELLED', filledSize: 0.002, filledValue: 101, averageFilledPrice: 50500 });

  return { eng, placed, placedAfter: placed.slice(placedBeforeSnapshot), cancelCalls: () => cancelCalls };
};

describe('#744 merge-snapshot stale-TP cancel books an execution during the cancel', () => {
  it('books the stale TP tranche and re-lists only what the live body still holds', async () => {
    const pair = '__test744snap__';
    const staleCancel = { cancelled: true, filled: false, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
    const { eng, placedAfter, cancelCalls } = await runMergeSnapshotStaleCancel({ pair, staleCancel });

    assert.equal(cancelCalls(), 2, 'merge cancel + merge-snapshot stale-TP cancel');
    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
    assert.ok(body, 'a partial sale keeps the live body');
    // 0.02 merged − 0.002 snapshot tranche − 0.004 sold during the stale cancel.
    assert.ok(Math.abs(body.assetQty - 0.014) < 1e-9, `both tranches deducted, got ${body.assetQty}`);
    assert.ok(body.tpOrderId && body.tpOrderId !== 'tp-new-1', 'body no longer points at the cancelled stale TP');
    assert.equal(body.pendingTpCancelExecution, undefined, 'booked, no retry marker left behind');

    const staleSell = readSellRow('tp-new-1', pair);
    assert.ok(staleSell && Number.isFinite(staleSell.bodyPnl), 'the stale TP sale reached the ledger with bodyPnl');
    assert.equal(staleSell.partialFill, true, 'booked as a partial of the live body');
    assert.equal(staleSell.bodyHoldbackAsset, 0, 'a partial sale books no reserves');
    assert.ok(readSellRow('tp-old', pair)?.mergeSnapshot, 'the snapshot sale itself was still booked');

    assert.equal(placedAfter.length, 1, 'exactly one replacement TP — the booking path re-armed it, the snapshot branch did not add another');
    assert.ok(placedAfter[0][0] <= 0.014 + 1e-12, `replacement TP ${placedAfter[0][0]} must not exceed the 0.014 the body still holds`);
  });

  it('closes the live body when the oversized stale TP sold more than the body still holds', async () => {
    // tp-new-1 was sized for the pre-deduction 0.02 body; after the 0.002
    // snapshot tranche the body holds 0.018, and the stale TP sold 0.019 of
    // its larger order before the cancel landed.
    const pair = '__test744snapover__';
    const staleCancel = { cancelled: true, filled: false, filledSize: 0.019, filledValue: 959.5, averageFilledPrice: 50500, totalFees: 0.1 };
    const { eng, placedAfter } = await runMergeSnapshotStaleCancel({
      pair,
      staleCancel,
      executor: { cancelAllLadderOrders: async () => {}, cancelAllEntries: async () => {} },
    });

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.find(b => b.id === 'b1'), undefined, 'the body is closed, not left with a negative quantity');
    for (const b of bodies) assert.ok(b.assetQty >= 0, `no negative body, got ${b.assetQty}`);
    assert.equal(placedAfter.length, 0, 'nothing is re-listed for a closed body');
    const staleSell = readSellRow('tp-new-1', pair);
    assert.ok(staleSell && Number.isFinite(staleSell.bodyPnl), 'the sale was booked');
    assert.equal(staleSell.partialFill, undefined, 'booked as the body-closing sale, not a partial');

    // Issue #770 decision: the 0.001 sold beyond the body came out of the
    // account's zero-cost reserves. Its proceeds are already in bodyPnl (the
    // whole remaining body cost is charged, nothing more), so reserves must
    // shrink by 0.001 or it counts twice (as USD and as reserves still held).
    // It is booked as an explicit reserves drawdown, not a negative holdback:
    // the pairing clamps negative holdback annotations to 0 (which silently
    // double-counted it) and the startup repair re-pairs sells carrying one.
    assert.equal(staleSell.bodyHoldbackAsset, 0, 'no reserves booked by a sale that exceeded its body');
    assert.ok(Math.abs(staleSell.bodyReservesSoldAsset - 0.001) < 1e-12, `reserves drawn down by the oversold 0.001, got ${staleSell.bodyReservesSoldAsset}`);
    // proceeds (0.019 × 50500 − 0.02 fee) − the 0.018 body's whole remaining cost (1000.05 − 100).
    assert.ok(Math.abs(staleSell.bodyPnl - (959.48 - 900.05)) < 1e-6, `bodyPnl charges only the body's cost, got ${staleSell.bodyPnl}`);
    const derived = eng.getFillLedger().getDerivedRealizedPnL();
    assert.ok(Math.abs(derived.realizedAssetPnL - (-0.001)) < 1e-12, `realizedAssetPnL nets the reserves sold, got ${derived.realizedAssetPnL}`);
    // Position-coverage identity: every buy is consumed, and the ledger is
    // 0.001 short (0.02 bought, 0.021 sold) — exactly the reserves drawn down.
    assert.ok(Math.abs(derived.heldOpenAssetQty) < 1e-12, `nothing left held open, got ${derived.heldOpenAssetQty}`);
    assert.ok(Math.abs(derived.ledgerNetAsset - (derived.heldOpenAssetQty + derived.realizedAssetPnL)) < 1e-12,
      `ledgerNetAsset ${derived.ledgerNetAsset} == held ${derived.heldOpenAssetQty} + reserves ${derived.realizedAssetPnL}`);
  });

  for (const { label, sold, status, firstCancel, secondCancel, expectedTotal } of [
    {
      // A partial (0.002 of its 0.005): the merge then goes ahead.
      label: 'cancelled with execution',
      sold: 0.002,
      status: 'CANCELLED',
      firstCancel: { cancelled: true, filled: false, filledSize: 0 },
      secondCancel: { cancelled: true, filled: false, filledSize: 0.002, filledValue: 101, averageFilledPrice: 50500, totalFees: 0.01 },
      expectedTotal: 0.018, // 0.01 seed − 0.002 sold once + 0.01 new buy
    },
    {
      // The whole planned size: the body closes and the buy gets its own body.
      label: 'already filled',
      sold: 0.005,
      status: 'FILLED',
      firstCancel: { cancelled: false, filled: true, filledSize: 0.005 },
      secondCancel: { cancelled: false, filled: true, filledSize: 0.005 },
      expectedTotal: 0.01, // only the new buy's body
    },
  ]) it(`does not book the snapshot TP twice when its fill lands during the merge cancel of that same order (${label})`, async () => {
    // The buy-merge snapshots tp-old and cancels it; before that cancel
    // returns, tp-old's own fill is delivered. The body still points at
    // tp-old, so the merge-snapshot branch sees it as the live "stale" TP and
    // its cancel reports that same execution.
    const pair = `__test744snapself_${label.split(' ')[0]}__`;
    const orderStatus = { status, filledSize: sold, filledValue: sold * 50500, averageFilledPrice: 50500 };
    let cancelCalls = 0;
    let eng;
    let placed;
    ({ eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old' && cancelCalls === 0 ? { status: 'OPEN', filledSize: 0 } : orderStatus),
        getOrderFills: async (orderId) => (orderId === 'buy-new' ? buyFill(orderId) : sellFill(orderId, String(sold))),
      },
      executor: {
        cancelBodyTpOrder: async () => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', ...orderStatus });
            return firstCancel;
          }
          return secondCancel;
        },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    }));
    seedBuy(eng);

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const ledger = JSON.parse(fs.readFileSync(path.join(isolatedData.fundDir('coinbase', pair), 'fill-ledger.json'), 'utf8'));
    assert.equal(ledger.filter(f => f.orderId === 'tp-old').length, 1, 'one sell row for tp-old');
    const bodies = eng._getPositionState().celestialBodies;
    for (const b of bodies) {
      assert.ok(b.assetQty > 0, `no drained or double-deducted body left behind, got ${b.id}=${b.assetQty}`);
      assert.notEqual(b.tpOrderId, 'tp-old', 'no body is left pointing at the already-booked order');
    }
    const total = bodies.reduce((sum, b) => sum + b.assetQty, 0);
    assert.ok(Math.abs(total - expectedTotal) < 1e-9, `the ${sold} sale is deducted exactly once, got ${total}`);
    assert.equal(cancelCalls, 1, 'the in-flight merge cancel owns the order — the snapshot handler does not cancel it again');
    assert.equal(placed.length, 1, 'exactly one TP is placed — no orphaned second TP next to the merge continuation\'s');
    assert.equal(bodies.filter(b => b.tpOrderId).length, 1, 'one live TP, on the one surviving body');
  });

  it('keeps the stale TP identity and a retry marker when booking the execution fails', async () => {
    const pair = '__test744snapfail__';
    const staleCancel = { cancelled: true, filled: false, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
    const { eng, placedAfter } = await runMergeSnapshotStaleCancel({
      pair,
      staleCancel,
      // The freeze cannot confirm tp-new-1 terminal → the nested booking throws.
      adapter: { getOpenOrders: async () => [{ orderId: 'tp-new-1' }] },
    });

    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
    assert.equal(body.tpOrderId, 'tp-new-1', 'reconcile can still find the CANCELLED partial');
    assert.equal(body.pendingTpCancelExecution?.orderId, 'tp-new-1');
    assert.equal(body.pendingTpCancelExecution?.filledSize, 0.004, 'the known execution is kept for the retry');
    assert.ok(Math.abs(body.assetQty - 0.018) < 1e-9, `only the snapshot tranche is deducted so far, got ${body.assetQty}`);
    assert.equal(placedAfter.length, 0, 'no replacement TP over un-booked asset');
  });
});

describe('#744 reconcile classifies a full planned-size execution as a completed TP', () => {
  for (const [label, first, frozen] of /** @type {const} */ ([
    ['CANCELLED status with no completionPercentage',
      { status: 'CANCELLED', filledSize: 0.005, filledValue: 252.5, averageFilledPrice: 50500 },
      { status: 'CANCELLED', filledSize: 0.005, filledValue: 252.5, averageFilledPrice: 50500 }],
    ['OPEN status within 1% of the planned size',
      { status: 'OPEN', filledSize: 0.00496, filledValue: 250.48, averageFilledPrice: 50500 },
      { status: 'CANCELLED', filledSize: 0.00496, filledValue: 250.48, averageFilledPrice: 50500 }],
  ])) {
    it(`closes the body and books the holdback as reserves (${label})`, async () => {
      const pair = `__test744rec_${first.status}__`;
      let reads = 0;
      const { eng, placed } = makeEngine({
        pair,
        cancelResult: null,
        adapter: {
          getOrder: async () => (++reads === 1 ? first : frozen),
          getOrderFills: async (orderId) => sellFill(orderId, String(first.filledSize)),
        },
      });
      seedBuy(eng);

      await eng._test.reconcileTick();

      assert.equal(eng._getPositionState().celestialBodies.length, 0, 'the completed TP closed its body');
      assert.equal(placed.length, 0, 'the designed holdback is not re-listed');
      const sell = readSellRow('tp-old', pair);
      assert.ok(sell, 'the sale reached the fill ledger');
      assert.ok(Math.abs(sell.bodyHoldbackAsset - (0.01 - first.filledSize)) < 1e-9, `holdback booked as reserves, got ${sell.bodyHoldbackAsset}`);
      assert.equal(sell.partialFill, undefined, 'not annotated as a partial fill');
    });
  }

  it('still books a genuine partial as a partial', async () => {
    const pair = '__test744recpartial__';
    const { eng, placed } = makeEngine({ pair, cancelResult: null });
    seedBuy(eng);

    await eng._test.reconcileTick();

    assertBookedAndResized(eng, placed, 'tp-old', pair);
  });
});

describe('#2992 reconcile books a not-found TP that filled instead of re-placing it', () => {
  it('closes the body from the exchange fills and places no second sell', async () => {
    const pair = '__test2992notfound__';
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async () => { throw Object.assign(new Error('order aged out'), { orderNotFound: true }); },
        getOrderFills: async (orderId) => sellFill(orderId, '0.005'),
      },
    });
    seedBuy(eng);

    await eng._test.reconcileTick();

    assert.equal(eng._getPositionState().celestialBodies.length, 0, 'the filled TP closed its body');
    assert.equal(placed.length, 0, 'no replacement sell for inventory already sold');
    const sell = readSellRow('tp-old', pair);
    assert.ok(sell, 'the sale reached the fill ledger');
    assert.ok(Math.abs(sell.bodyHoldbackAsset - 0.005) < 1e-9, `holdback booked as reserves, got ${sell.bodyHoldbackAsset}`);
  });

  it('books from the ledger rows when the exchange no longer reports the fills', async () => {
    const pair = '__test2992ledger__';
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async () => { throw Object.assign(new Error('order aged out'), { orderNotFound: true }); },
        getOrderFills: async () => [],
      },
    });
    seedBuy(eng);
    // The sale reached the ledger, but its booking never committed.
    const [sale] = sellFill('tp-old', '0.005');
    eng.getFillLedger().ingestFill(sale);

    await eng._test.reconcileTick();

    assert.equal(eng._getPositionState().celestialBodies.length, 0, 'the filled TP closed its body');
    assert.equal(placed.length, 0, 'no replacement sell for inventory already sold');
    const sell = readSellRow('tp-old', pair);
    assert.ok(Math.abs(sell.bodyHoldbackAsset - 0.005) < 1e-9, `holdback booked as reserves, got ${sell.bodyHoldbackAsset}`);
  });

  it('books trades split between the ledger and the exchange as one completed TP', async () => {
    const pair = '__test2992split__';
    const [remoteTrade] = sellFill('tp-old', '0.002');
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async () => { throw Object.assign(new Error('order aged out'), { orderNotFound: true }); },
        getOrderFills: async () => [{ ...remoteTrade, tradeId: 'tp-old-t2' }],
      },
    });
    seedBuy(eng);
    const [ledgerTrade] = sellFill('tp-old', '0.003');
    eng.getFillLedger().ingestFill(ledgerTrade);

    await eng._test.reconcileTick();

    assert.equal(eng._getPositionState().celestialBodies.length, 0, 'the filled TP closed its body');
    assert.equal(placed.length, 0, 'no replacement sell for inventory already sold');
    const sell = readSellRow('tp-old', pair);
    assert.ok(Math.abs(sell.bodyHoldbackAsset - 0.005) < 1e-9, `holdback booked as reserves, got ${sell.bodyHoldbackAsset}`);
  });

  it('keeps the TP and places nothing while the fills cannot be read', async () => {
    const pair = '__test2992unknown__';
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async () => { throw Object.assign(new Error('order aged out'), { orderNotFound: true }); },
        getOrderFills: async () => { throw new Error('503 Service Unavailable'); },
      },
    });
    seedBuy(eng);

    await eng._test.reconcileTick();

    const [body] = eng._getPositionState().celestialBodies;
    assert.equal(body.tpOrderId, 'tp-old');
    assert.equal(placed.length, 0);
  });
});

describe('#744 stale pendingTpCancelExecution marker', () => {
  it('is dropped once reconcile books the sale through the plain status branch', async () => {
    const pair = '__test744marker__';
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      // The exchange reports MORE than the marker knew, so reconcile books
      // from the status and the marker is never consumed by the retry path.
      adapter: {
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.0045, filledValue: 227.25, averageFilledPrice: 50500, totalFees: 0.02 }),
        getOrderFills: async (orderId) => sellFill(orderId, '0.0045'),
      },
    });
    const body = eng._getPositionState().celestialBodies[0];
    body.pendingTpCancelExecution = { orderId: 'tp-old', filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
    seedBuy(eng);

    await eng._test.reconcileTick();

    const live = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
    assert.ok(Math.abs(live.assetQty - 0.0055) < 1e-9, `status-reported sale booked, got ${live.assetQty}`);
    assert.notEqual(live.tpOrderId, 'tp-old');
    assert.ok(placed.length >= 1);
    assert.equal(live.pendingTpCancelExecution, undefined, 'marker for the old order is gone');
    const persisted = JSON.parse(fs.readFileSync(path.join(isolatedData.fundDir('coinbase', pair), 'regime-state.json'), 'utf8'));
    const persistedBody = (persisted.position?.celestialBodies || persisted.celestialBodies || []).find(b => b.id === 'b1');
    assert.ok(persistedBody, 'the body was persisted');
    assert.equal(persistedBody.pendingTpCancelExecution, undefined, 'and is not persisted');
  });

  it('pruneStaleTpCancelMarkers keeps only markers for the current TP', () => {
    const current = { tpOrderId: 'a', pendingTpCancelExecution: { orderId: 'a', filledSize: 1 } };
    const moved = { tpOrderId: 'b', pendingTpCancelExecution: { orderId: 'a', filledSize: 1 } };
    const cleared = { tpOrderId: null, pendingTpCancelExecution: { orderId: 'a', filledSize: 1 } };
    const none = { tpOrderId: 'c' };
    assert.equal(pruneStaleTpCancelMarkers([current, moved, cleared, none]), 2);
    assert.ok(current.pendingTpCancelExecution);
    assert.equal(moved.pendingTpCancelExecution, undefined);
    assert.equal(cleared.pendingTpCancelExecution, undefined);
    assert.equal(pruneStaleTpCancelMarkers(null), 0);
  });

  it('isFullTpExecution mirrors the sell handler classification', () => {
    assert.equal(isFullTpExecution({ assetOnOrder: 0.005, assetQty: 0.01 }, 0.00495), true);
    assert.equal(isFullTpExecution({ assetOnOrder: 0.005, assetQty: 0.01 }, 0.0049), false);
    assert.equal(isFullTpExecution({ assetOnOrder: 0, assetQty: 0.01 }, 0.0095), true, 'legacy fallback');
    assert.equal(isFullTpExecution({ assetOnOrder: 0, assetQty: 0.01 }, 0.009), false);
    assert.equal(isFullTpExecution(undefined, 1), false);
    assert.equal(isFullTpExecution({ assetOnOrder: 0.005 }, 0), false);
  });
});

describe('#770 buy-merge #227 cancel-with-execution after an in-flight snapshot fill', () => {
  // The buy-merge snapshots tp-old and cancels it. While that cancel is in
  // flight, tp-old's own fill is delivered and handled by the merge-snapshot
  // branch (it consumes the pending snapshot and deducts the tranche). The
  // cancel then returns cancelled_with_execution for that SAME cumulative
  // size, and the #227 branch books it immediately. The two deliveries only
  // share a dedup key when both are partial events of the same size.
  for (const { label, event } of [
    { label: 'terminal CANCELLED event', event: { status: 'CANCELLED' } },
    { label: 'partial event of the same size', event: { status: 'OPEN', isPartialFill: true } },
  ]) it(`books the sale once (${label})`, async () => {
    const pair = `__test770race_${event.status}__`;
    const sold = 0.002;
    const execution = { status: 'CANCELLED', filledSize: sold, filledValue: sold * 50500, averageFilledPrice: 50500, totalFees: 0.01 };
    let cancelCalls = 0;
    let eng;
    let placed;
    ({ eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old' && cancelCalls === 0 ? { status: 'OPEN', filledSize: 0 } : execution),
        getOrderFills: async (orderId) => (orderId === 'buy-new' ? buyFill(orderId) : sellFill(orderId, String(sold))),
      },
      executor: {
        cancelBodyTpOrder: async () => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', ...execution, ...event });
            return { cancelled: true, filled: false, filledSize: sold, filledValue: sold * 50500, averageFilledPrice: 50500, totalFees: 0.01 };
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    }));
    seedBuy(eng);

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const bodies = eng._getPositionState().celestialBodies;
    const b1 = bodies.find(b => b.id === 'b1');
    assert.ok(b1, 'a partial sale keeps the seed body');
    assert.ok(Math.abs(b1.assetQty - 0.008) < 1e-9, `the ${sold} sale is deducted once, got ${b1.assetQty}`);
    assert.ok(Math.abs(b1.costBasis - 400) < 1e-6, `prorated cost deducted once, got ${b1.costBasis}`);
    const total = bodies.reduce((sum, b) => sum + b.assetQty, 0);
    assert.ok(Math.abs(total - 0.018) < 1e-9, `seed remainder + the buy's own body, got ${total}`);
    const ledger = JSON.parse(fs.readFileSync(path.join(isolatedData.fundDir('coinbase', pair), 'fill-ledger.json'), 'utf8'));
    const sells = ledger.filter(f => f.orderId === 'tp-old');
    assert.equal(sells.length, 1, 'one sell row for tp-old');
    // bodyPnl = proceeds (101 − 0.02 ledger fee) − prorated cost (500 × 0.2 = 100).
    assert.ok(Math.abs(sells[0].bodyPnl - 0.98) < 1e-6, `bodyPnl reflects one booking, got ${sells[0].bodyPnl}`);
    assert.equal(cancelCalls, 1, 'only the buy-merge cancel ran');
    assert.ok(b1.tpOrderId && b1.tpOrderId !== 'tp-old', `the deducted seed body is re-armed, got ${b1.tpOrderId}`);
    for (const b of bodies) assert.ok(b.tpOrderId, `every body has a live TP, ${b.id} has none`);
    assert.equal(placed.length, bodies.length, 'one TP per body, no orphan');
    assert.ok(placed.find(([size]) => size <= 0.008 + 1e-12), 'the seed body TP never lists more than it holds');
  });

  it('books an attached polled partial once and only the additional tranche when the merge cancel returns', async (t) => {
    const pair = '__test2713pollcancel__';
    let cancels = 0;
    let cancelReturning = false;
    let detectedSize;
    let bookedBeforeCancel;
    const first = sellFill('tp-old', '0.002');
    const second = { ...sellFill('tp-old', '0.001')[0], tradeId: 'tp-old-t2' };
    const adapter = {
      getOrder: async () => {
        if (!cancels) return { status: 'OPEN', filledSize: 0 }; // Buy-merge pre-check.
        if (cancels === 1) return { status: 'PARTIALLY_FILLED', filledSize: 0.002, side: 'sell' };
        return cancelReturning ? { status: 'CANCELLED', filledSize: 0.003 } : { status: 'CANCELLED' };
      },
      getOrderFills: async id => id === 'buy-new' ? buyFill(id) : cancelReturning ? [...first, second] : first,
      cancelOrder: async () => {
        if (++cancels === 1) {
          // The buy-merge's cancel is in flight when this tick detects the first tranche.
          await eng._test.reconcileTick();
          bookedBeforeCancel = eng.getFillLedger().getSellBooking('tp-old')?.bookedSize;
          cancelReturning = true;
        } else if (cancels === 2) {
          // Reconciliation is freezing the partial, before booking or retiring the TP.
          detectedSize = liveExecutor.getPendingOrdersList().find(o => o.orderId === 'tp-old')?.filledSize;
        }
        return { success: false }; // Already cancelled: read the final exchange status.
      },
    };
    const cachedAdapter = require('../src/adapters').getAdapter('coinbase');
    t.mock.method(cachedAdapter, 'getOrder', adapter.getOrder);
    t.mock.method(cachedAdapter, 'cancelOrder', adapter.cancelOrder);
    const { eng, liveExecutor } = makeEngine({ pair, adapter, cancelResult: null });
    const { placeBodyTpOrder } = eng._test.getOrderExecutor();
    eng._test.setOrderExecutor({ ...liveExecutor, placeBodyTpOrder, getPendingCounts: () => ({ total: 1_000_000 }) });
    liveExecutor.restoreBodyTpOrder('b1', 'tp-old', 0.005, 50500);
    seedBuy(eng);

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    assert.equal(detectedSize, 0.002, 'cancel and pending-order readers see the detected high-water mark');
    assert.equal(bookedBeforeCancel, 0.002);
    const ledger = eng.getFillLedger();
    assert.equal(ledger.getFillsForOrder('tp-old').length, 2);
    assert.equal(ledger.getSellBooking('tp-old').bookedSize, 0.003);
    assert.equal(ledger.getBuyOrderConsumption('seed-b1').consumedBy['tp-old'], 0.003);
    const body = eng._getPositionState().celestialBodies.find(body => body.id === 'b1');
    assert.ok(Math.abs(body.assetQty - 0.007) < 1e-9);
  });

  it('still books execution beyond what the in-flight fill booked', async () => {
    // The in-flight event saw 0.002; another 0.001 traded before the cancel
    // landed, so the cancel reports 0.003 cumulative. Only the 0.001 is new.
    const pair = '__test770delta__';
    const first = { status: 'CANCELLED', filledSize: 0.002, filledValue: 101, averageFilledPrice: 50500 };
    const t2 = { ...sellFill('tp-old', '0.001')[0], tradeId: 'tp-old-t2' };
    let cancelCalls = 0;
    let eng;
    let placed;
    ({ eng, placed } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old' && cancelCalls === 0
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0.003, filledValue: 151.5, averageFilledPrice: 50500 }),
        getOrderFills: async (orderId) => {
          if (orderId === 'buy-new') return buyFill(orderId);
          return cancelCalls === 1 && !eng._test.getMergeTpSnapshots().pending.has('tp-old')
            ? [...sellFill(orderId, '0.002'), t2]
            : sellFill(orderId, '0.002');
        },
      },
      executor: {
        cancelBodyTpOrder: async () => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', ...first });
            return { cancelled: true, filled: false, filledSize: 0.003, filledValue: 151.5, averageFilledPrice: 50500, totalFees: 0.03 };
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    }));
    seedBuy(eng);
    eng._getConfig().maxUsdcDeployed = 1000;

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const bodies = eng._getPositionState().celestialBodies;
    const b1 = bodies.find(b => b.id === 'b1');
    assert.ok(b1, 'a partial sale keeps the seed body');
    assert.ok(Math.abs(b1.assetQty - 0.007) < 1e-9, `both tranches deducted exactly once, got ${b1.assetQty}`);
    const ledger = JSON.parse(fs.readFileSync(path.join(isolatedData.fundDir('coinbase', pair), 'fill-ledger.json'), 'utf8'));
    const sellRows = ledger.filter(f => f.orderId === 'tp-old');
    assert.equal(sellRows.length, 2, 'both trades reached the ledger once');
    assert.ok(b1.tpOrderId && b1.tpOrderId !== 'tp-old', 'the seed body is re-armed');
    assert.ok(placed.every(([size]) => size > 0), 'no empty TP placed');

    // The second booking ADDS to the first (issue #777). Tranche 1: 0.002 for
    // 101 − 0.02 fee against 100 of the 500 body cost = 0.98. Tranche 2: 0.001
    // for 50.5 − 0.02 against 50 of the remaining 400 = 0.48.
    const expectedPnl = 0.98 + 0.48;
    for (const row of sellRows) {
      assert.ok(Math.abs(row.bodyPnl - expectedPnl) < 1e-6, `bodyPnl sums both tranches on every row, got ${row.bodyPnl}`);
      assert.ok(Math.abs(row.bodyCostBasis - 150) < 1e-6, `bodyCostBasis sums both tranches, got ${row.bodyCostBasis}`);
      assert.ok(Math.abs(row.bodyBtcQty - 0.003) < 1e-12, `bodyBtcQty is the order's total, got ${row.bodyBtcQty}`);
      assert.ok(Math.abs(row.bodyBookedSize - 0.003) < 1e-12, `commit marker covers both tranches, got ${row.bodyBookedSize}`);
      assert.equal(row.partialFill, true, 'still a partial of the live body');
    }
    const seedRow = ledger.find(f => f.orderId === 'seed-b1');
    assert.ok(Math.abs(seedRow.consumedBy['tp-old'] - 0.003) < 1e-12, `consumedBy adds both tranches, got ${JSON.stringify(seedRow.consumedBy)}`);
    assert.ok(Math.abs(eng._getConfig().maxUsdcDeployed - (1000 + expectedPnl)) < 1e-2,
      `both tranches' P&L credited, got ${eng._getConfig().maxUsdcDeployed}`);
    const realized = eng.getFillLedger().computeRealizedFromCyclePairs();
    assert.ok(Math.abs(realized.realizedPnL - expectedPnl) < 1e-6, `realizedPnL counts both tranches, got ${realized.realizedPnL}`);
  });

  it('books execution another path already put in the ledger as new, not as a replay of the whole order', async () => {
    // Same race as above, but the second trade reached the ledger through
    // another path (startup recovery, a dedup-skipped delivery) before the
    // #227 booking ran, so that booking ingests nothing new. It must book
    // only the row no booking covered, adding to the first (issue #777).
    const pair = '__test777recovered__';
    const first = { status: 'CANCELLED', filledSize: 0.002, filledValue: 101, averageFilledPrice: 50500 };
    const t2 = { ...sellFill('tp-old', '0.001')[0], tradeId: 'tp-old-t2' };
    let cancelCalls = 0;
    let eng;
    ({ eng } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old' && cancelCalls === 0
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0.003, filledValue: 151.5, averageFilledPrice: 50500 }),
        getOrderFills: async (orderId) => {
          if (orderId === 'buy-new') return buyFill(orderId);
          return cancelCalls === 1 && !eng._test.getMergeTpSnapshots().pending.has('tp-old')
            ? [...sellFill(orderId, '0.002'), t2]
            : sellFill(orderId, '0.002');
        },
      },
      executor: {
        cancelBodyTpOrder: async () => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', ...first });
            eng.getFillLedger().ingestFill(t2);
            return { cancelled: true, filled: false, filledSize: 0.003, filledValue: 151.5, averageFilledPrice: 50500, totalFees: 0.03 };
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    }));
    seedBuy(eng);
    eng._getConfig().maxUsdcDeployed = 1000;

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const b1 = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
    assert.ok(b1 && Math.abs(b1.assetQty - 0.007) < 1e-9, `both tranches deducted exactly once, got ${b1 && b1.assetQty}`);
    const rows = eng.getFillLedger().getFillsForOrder('tp-old');
    assert.equal(rows.length, 2);
    const expectedPnl = 0.98 + 0.48;
    for (const row of rows) {
      assert.ok(Math.abs(row.bodyPnl - expectedPnl) < 1e-6, `bodyPnl sums both tranches, got ${row.bodyPnl}`);
      assert.ok(Math.abs(row.bodyBookedSize - 0.003) < 1e-12, `commit marker covers both tranches, got ${row.bodyBookedSize}`);
      assert.equal(row.bodyBooked, true, 'every row is covered by a booking');
    }
    const seed = eng.getFillLedger().getBuyOrderConsumption('seed-b1');
    assert.ok(Math.abs(seed.consumedBy['tp-old'] - 0.003) < 1e-12, `consumedBy adds both tranches, got ${JSON.stringify(seed.consumedBy)}`);
    assert.ok(Math.abs(eng._getConfig().maxUsdcDeployed - (1000 + expectedPnl)) < 1e-2,
      `both tranches' P&L credited, got ${eng._getConfig().maxUsdcDeployed}`);
  });

  it('does not treat a consumed snapshot as booked when the in-flight handler never committed the sale', async () => {
    // The in-flight handler consumed the snapshot but (simulated) threw before
    // its booking-commit marker, so nothing was booked: the #227 booking must run.
    const pair = '__test770unbooked__';
    const sold = 0.002;
    const execution = { status: 'CANCELLED', filledSize: sold, filledValue: sold * 50500, averageFilledPrice: 50500, totalFees: 0.01 };
    let cancelCalls = 0;
    let eng;
    ({ eng } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old' && cancelCalls === 0 ? { status: 'OPEN', filledSize: 0 } : execution),
        getOrderFills: async (orderId) => (orderId === 'buy-new' ? buyFill(orderId) : sellFill(orderId, String(sold))),
      },
      executor: {
        cancelBodyTpOrder: async () => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', ...execution });
            // No booking-commit marker (issue #777): the booking never committed.
            for (const f of eng.getFillLedger().getFillsForOrder('tp-old')) delete f.bodyBookedSize;
            return { cancelled: true, filled: false, filledSize: sold, filledValue: sold * 50500, averageFilledPrice: 50500, totalFees: 0.01 };
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    }));
    seedBuy(eng);

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });

    const rows = eng.getFillLedger().getFillsForOrder('tp-old');
    assert.ok(rows.length > 0 && rows.every(f => Number.isFinite(f.bodyPnl)), 'the #227 booking ran and annotated the sale');
    assert.ok(rows.every(f => Math.abs(f.bodyBookedSize - sold) < 1e-12), 'the #227 booking committed its marker');
  });
});

describe('#770 a stale TP that sells the whole body is never booked as a partial', () => {
  it('closes the body and books the excess as reserves sold when the sale is below the stale order size', async () => {
    // assetOnOrder (0.02) is stale — larger than the 0.01 body. The TP sold
    // 0.012: under 99% of its order, but more than the body holds.
    const pair = '__test770partialover__';
    const execution = { cancelled: true, filled: false, filledSize: 0.012, filledValue: 606, averageFilledPrice: 50500, totalFees: 0.02 };
    const { eng, placed } = makeEngine({
      pair,
      cancelResult: execution,
      adapter: {
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.012, filledValue: 606, averageFilledPrice: 50500, totalFees: 0.02 }),
        getOrderFills: async (orderId) => sellFill(orderId, '0.012'),
      },
    });
    eng._getPositionState().celestialBodies[0].assetOnOrder = 0.02;
    seedBuy(eng);

    await eng.setBodyTpPercent('b1', 2);

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.find(b => b.id === 'b1'), undefined, 'the body is closed, not left with a negative quantity');
    assert.equal(placed.length, 0, 'nothing is re-listed');
    const row = readSellRow('tp-old', pair);
    assert.equal(row.partialFill, undefined, 'booked as the body-closing sale');
    assert.equal(row.bodyHoldbackAsset, 0);
    assert.ok(Math.abs(row.bodyReservesSoldAsset - 0.002) < 1e-12, `0.002 drawn from reserves, got ${row.bodyReservesSoldAsset}`);
  });

  it('a late snapshot sale beyond the snapshot draws only on reserves, leaving the fold-in intact', async () => {
    // A clean merge folds buy-new (0.01) onto b1 and leaves tp-old's snapshot
    // (b1 at 0.01). tp-old then turns out to have sold 0.012: the snapshot
    // closes, the extra 0.002 came from reserves, and the fold-in keeps 0.01.
    const pair = '__test770snapfold__';
    let cancelCalls = 0;
    const { eng } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old' && cancelCalls === 0
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0.012, filledValue: 606, averageFilledPrice: 50500, totalFees: 0.02 }),
        getOrderFills: async (orderId) => (orderId === 'buy-new' ? buyFill(orderId) : sellFill(orderId, '0.012')),
      },
      executor: {
        cancelBodyTpOrder: async () => { cancelCalls += 1; return { cancelled: true, filled: false, filledSize: 0 }; },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    });
    seedBuy(eng);
    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
    assert.ok(eng._test.getMergeTpSnapshots().completed.has('tp-old'));

    await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', status: 'CANCELLED', filledSize: 0.012, filledValue: 606, averageFilledPrice: 50500 });

    const b1 = eng._getPositionState().celestialBodies.find(b => b.id === 'b1');
    assert.ok(b1, 'the fold-in keeps the live body');
    assert.ok(Math.abs(b1.assetQty - 0.01) < 1e-9, `only the snapshot's 0.01 leaves the body, got ${b1.assetQty}`);
    const row = readSellRow('tp-old', pair);
    assert.ok(Math.abs(row.bodyReservesSoldAsset - 0.002) < 1e-12, `0.002 drawn from reserves, got ${row.bodyReservesSoldAsset}`);
    const derived = eng.getFillLedger().getDerivedRealizedPnL();
    assert.ok(Math.abs(derived.ledgerNetAsset - (derived.heldOpenAssetQty + derived.realizedAssetPnL)) < 1e-12,
      `ledgerNetAsset ${derived.ledgerNetAsset} == held ${derived.heldOpenAssetQty} + reserves ${derived.realizedAssetPnL}`);
  });
});

const { tradeEvents } = require('../src/trade-events');

describe('#1123 merge-snapshot sell settlement is complete before stale-TP recovery awaits', () => {
  it('has deducted the live body, consumed the buy, credited capital and committed the booking when the stale cancel begins', async () => {
    const pair = '__test1123settle__';
    const staleCancel = { cancelled: true, filled: false, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
    let cancelCalls = 0;
    let engRef;
    let atStaleCancel = null;
    const { eng } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old'
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: staleCancel.filledSize, filledValue: staleCancel.filledValue, averageFilledPrice: 50500, totalFees: staleCancel.totalFees }),
        getOrderFills: async (orderId) => {
          if (orderId === 'buy-new') return buyFill(orderId);
          if (orderId === 'tp-old') return sellFill(orderId, '0.002');
          return sellFill(orderId, String(staleCancel.filledSize));
        },
      },
      executor: {
        cancelBodyTpOrder: async () => {
          if (++cancelCalls === 1) return { cancelled: true, filled: false, filledSize: 0 };
          // The merge-snapshot branch's stale-TP cancel: everything the
          // snapshot sale settles must already be visible here.
          const live = engRef._getPositionState().celestialBodies.find(b => b.id === 'b1');
          const ledger = engRef.getFillLedger();
          atStaleCancel = {
            assetQty: live.assetQty,
            costBasis: live.costBasis,
            staleTpOrderId: live.tpOrderId,
            consumption: ledger.getBuyOrderConsumption('seed-b1'),
            maxUsdcDeployed: engRef._getConfig().maxUsdcDeployed,
            booking: ledger.getSellBooking('tp-old'),
          };
          return staleCancel;
        },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
      },
    });
    engRef = eng;
    seedBuy(eng);
    eng._getConfig().maxUsdcDeployed = 1000;

    await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
    assert.ok(eng._test.getMergeTpSnapshots().completed.has('tp-old'), 'the cancelled TP left a Race-3 snapshot');
    await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', status: 'CANCELLED', filledSize: 0.002, filledValue: 101, averageFilledPrice: 50500 });

    assert.ok(atStaleCancel, 'the merge-snapshot stale-TP cancel ran');
    assert.equal(atStaleCancel.staleTpOrderId, 'tp-new-1', 'the live body still carried the stale TP when its cancel began');
    // 0.02 merged − the 0.002 snapshot tranche; 1000.05 merged cost − its 100 prorated cost.
    assert.ok(Math.abs(atStaleCancel.assetQty - 0.018) < 1e-9, `snapshot tranche already deducted, got ${atStaleCancel.assetQty}`);
    assert.ok(Math.abs(atStaleCancel.costBasis - 900.05) < 1e-6, `prorated cost already deducted, got ${atStaleCancel.costBasis}`);
    assert.ok(atStaleCancel.consumption?.consumedBy?.['tp-old'], 'the source buy already records the snapshot sale as consumer');
    assert.ok(atStaleCancel.booking?.hasMarker, 'the booking-commit marker is already written');
    assert.ok(Math.abs(atStaleCancel.booking.bookedSize - 0.002) < 1e-12, `marker covers the snapshot sale, got ${atStaleCancel.booking.bookedSize}`);
    assert.ok(Math.abs(atStaleCancel.maxUsdcDeployed - (1000 + atStaleCancel.booking.bodyPnl)) < 1e-6,
      `capital already credited with the snapshot pnl, got ${atStaleCancel.maxUsdcDeployed}`);
  });

  it('emits the fill event, then persists the ledger, then acknowledges the executor when no stale TP needs repair', async () => {
    // The fill lands while the merge cancel of that same order is in flight,
    // so the live body still points at it: the handler settles and finishes
    // without cancelling or re-placing anything.
    const pair = '__test1123noop__';
    const orderStatus = { status: 'FILLED', filledSize: 0.005, filledValue: 0.005 * 50500, averageFilledPrice: 50500 };
    const log = [];
    let cancelCalls = 0;
    let eng;
    ({ eng } = makeEngine({
      pair,
      cancelResult: null,
      adapter: {
        getOrder: async (orderId) => (orderId === 'tp-old' && cancelCalls === 0 ? { status: 'OPEN', filledSize: 0 } : orderStatus),
        getOrderFills: async (orderId) => (orderId === 'buy-new' ? buyFill(orderId) : sellFill(orderId, '0.005')),
      },
      executor: {
        cancelBodyTpOrder: async () => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            await eng._test.handleOrderFill({ orderId: 'tp-old', side: 'sell', ...orderStatus });
            return { cancelled: false, filled: true, filledSize: 0.005 };
          }
          return { cancelled: false, filled: true, filledSize: 0.005 };
        },
        getPendingCounts: () => ({ total: 1_000_000 }), getPendingLadderOrders: () => [],
        handleOrderFill: (orderId) => log.push(`ack:${orderId}`),
      },
    }));
    seedBuy(eng);

    const ledger = eng.getFillLedger();
    const originalPersist = ledger.persist;
    ledger.persist = (...args) => { log.push('persist'); return originalPersist.apply(ledger, args); };
    const originalEmit = tradeEvents.emitTradeEvent;
    tradeEvents.emitTradeEvent = function (type, exchange, message, data) {
      if (type === 'body_tp_filled' && data?.mergeSnapshot) {
        log.push(`event:${ledger.getSellBooking('tp-old')?.hasMarker ? 'booked' : 'unbooked'}`);
      }
      return originalEmit.apply(this, arguments);
    };
    try {
      await eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
    } finally {
      tradeEvents.emitTradeEvent = originalEmit;
      ledger.persist = originalPersist;
    }

    const eventIdx = log.indexOf('event:booked');
    assert.ok(eventIdx !== -1, `the merge-snapshot fill event fired after the booking committed, log=${log}`);
    assert.equal(log.includes('event:unbooked'), false, 'no event precedes the booking commit');
    const persistIdx = log.indexOf('persist', eventIdx);
    const ackIdx = log.indexOf('ack:tp-old', persistIdx);
    assert.ok(persistIdx !== -1, `the ledger persists after the event, log=${log}`);
    assert.ok(ackIdx !== -1, `the executor is acknowledged after the persist, log=${log}`);
    assert.equal(cancelCalls, 1, 'no stale-TP cancel: the in-flight merge cancel owns the order');
  });
});

describe('#3808 cancel-for-replace leaves a TP with an unbooked sale alone', () => {
  const { createFillHandler } = require('../src/regime/regime-fill-handler');

  for (const marker of ['knownTpFilled', 'pendingTpCancelExecution']) {
    it(`neither cancels nor clears a TP carrying ${marker}`, async () => {
      const { cancelBodyTpForReplace } = createFillHandler(/** @type {any} */ ({
        ctx: { getOrderExecutor: () => assert.fail('must not reach the executor') },
      }));
      const body = { id: 'body-1', tpOrderId: 'tp-1', tpPrice: 101, assetOnOrder: 1, [marker]: { orderId: 'tp-1', filledSize: 0.4 } };
      const before = structuredClone(body);
      assert.equal(await cancelBodyTpForReplace(/** @type {any} */ (body), 'test'), 'unresolved');
      assert.deepEqual(body, before);
    });
  }

  it('keeps the TP when a fill is recorded while the cancel is in flight', async () => {
    const body = { id: 'body-1', tpOrderId: 'tp-1', tpPrice: 101, assetOnOrder: 1 };
    const { cancelBodyTpForReplace } = createFillHandler(/** @type {any} */ ({
      ctx: {
        getOrderExecutor: () => ({
          cancelBodyTpOrder: async () => {
            Object.assign(body, { knownTpFilled: { orderId: 'tp-1', filledSize: 0.4 } });
            return { cancelled: true, filled: false, filledSize: 0 };
          },
          removeBodyTracking: () => assert.fail('must keep tracking'),
        }),
      },
    }));
    assert.equal(await cancelBodyTpForReplace(/** @type {any} */ (body), 'test'), 'unresolved');
    assert.equal(body.tpOrderId, 'tp-1');
  });
});
