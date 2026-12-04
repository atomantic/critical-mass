// @ts-check
//
// Issue #2572: the old recovery module ran on every boot and every reconcile
// tick. At boot it listed every open order on the product and ingested the
// fills of any with filledSize > 0 (other funds', DCA's, the operator's),
// with no ownership check. Each reconcile tick it read the account balance,
// and when the tracked asset exceeded it (a body TP filled but not yet booked,
// a withdrawal) it copied a ledger rebuild over the live position. With
// bodies, that rebuild reports no entry anchor, so lastEntryTime,
// lastEntryPrice and anchorPrice went to 0 and the entry gate opened at once.
//
// Pins that boot ingests no foreign order's fills, and that a reconcile tick
// neither reads the balance nor touches the anchor; the detect-only coverage
// check still reports the shortfall.
//
// Disk safety: throwaway pairs live under a disposable temp root, removed
// in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-startup-reconcile-foreign-fills-test');

// Neutralize the size optimizer's shared-config write BEFORE regime-engine
// is required (it destructures updateRegimeConfig at load).
const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

// Stub the real WebSocket feed so start() never opens a network connection.
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

// regime-engine and sync-fills destructure getAdapter at load; stub it before
// anything requires them, so the engine is built on the test's adapter.
const adapters = require('../src/adapters');
const originalGetAdapter = adapters.getAdapter;
/** @type {Object} */
let currentAdapter = {};
adapters.getAdapter = () => currentAdapter;

const { createRegimeEngine } = require('../src/regime-engine');
const celestialHierarchy = require('../src/celestial-hierarchy');

const engines = [];
after(async () => {
  for (const eng of engines) {
    await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  adapters.getAdapter = originalGetAdapter;
  isolatedData.cleanup();
});

const PRICE = 50000;
const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' };

/**
 * @param {string} pair
 * @param {Object} adapter - overrides on the stub adapter
 */
const makeEngine = (pair, adapter) => {
  currentAdapter = {
    getReconciliationFills: async () => [],
    getProductIncrements: async () => PRODUCT_DETAILS,
    getCurrentPrice: async () => PRICE,
    getOpenOrders: async () => [],
    getOrder: async (orderId) => ({ orderId, status: 'OPEN', filledSize: 0 }),
    getOrderFills: async () => [],
    cancelOrder: async () => ({ success: true }),
    loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
    ...adapter,
  };
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
  eng._test.setAdapter(currentAdapter);
  let tpSeq = 0;
  eng._test.setOrderExecutor({
    setPriceIncrement: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    restorePendingOrder: () => {},
    restoreBodyTpOrder: () => {},
    markSettled: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    handleOrderFill: () => {},
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: `tp-${++tpSeq}` }),
    removeBodyTracking: () => {},
    exportState: () => ({}),
    cancelAllEntries: async () => {},
    cancelAllLadderOrders: async () => {},
    cancelTpOrder: async () => ({ cancelled: true }),
    handleOrderCancel: () => {},
  });
  engines.push(eng);
  return eng;
};

describe('startup ingests no foreign order fills (issue #2572)', () => {
  it('an untagged open sell with fills on the product adds no ledger rows and its fills are never fetched', async () => {
    const fetched = [];
    const foreignSell = {
      orderId: 'foreign-sell-1', side: 'SELL', status: 'OPEN', price: 52000, size: 0.007, originalSize: 0.01,
      filledSize: 0.003, filledValue: 156, averageFilledPrice: 52000,
      createdTime: new Date(Date.now() - 60000).toISOString(),
    };
    const eng = makeEngine('__teststartupforeign2572__', {
      getOpenOrders: async () => [foreignSell],
      getOrderFills: async (orderId) => {
        fetched.push(orderId);
        return [{ tradeId: 'foreign-sell-1-t1', orderId, side: 'sell', size: 0.003, price: 52000, netFee: 0, tradeTime: new Date().toISOString() }];
      },
    });

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);

    assert.deepEqual(fetched, [], 'no fills fetched for an order the fund does not own');
    const ledger = eng.getFillLedger();
    assert.deepEqual(ledger.getFillsForOrder(foreignSell.orderId), []);
    assert.equal(ledger.getAllFills().length, 0);
    const pos = eng._getPositionState();
    assert.equal(pos.totalAsset, 0);
    assert.equal(pos.cycleBuys, 0);
  });
});

describe('reconcile tick keeps the entry anchor (issue #2572)', () => {
  it('with the balance below the bodies, a tick reads no balance and leaves the anchor; the coverage check reports the shortfall', async () => {
    let balanceReads = 0;
    const eng = makeEngine('__testreconcileanchor2572__', {
      // A body TP filled on the exchange but is not booked yet: the account
      // holds less than the bodies say.
      getAccountBalance: async () => { balanceReads++; return { available: 0.002, hold: 0, total: 0.002 }; },
    });
    eng._test.setRunning(true);
    eng._test.setProductDetails(PRODUCT_DETAILS);
    const pos = eng._getPositionState();
    const body = {
      ...celestialHierarchy.createNewBody({ assetQty: 0.01, costBasis: 0.01 * PRICE, avgPrice: PRICE }, 'buy-1'),
      id: 'body-anchor-2572', tier: 'satellite', tpOrderId: 'tp-anchor', tpPrice: PRICE * 1.02, assetOnOrder: 0.01,
    };
    const ledger = eng.getFillLedger();
    ledger.startNewCycle();
    ledger.ingestFill({ tradeId: 'buy-1-t1', orderId: 'buy-1', side: 'buy', size: 0.01, price: PRICE, netFee: 0, tradeTime: new Date().toISOString() });
    ledger.annotateFillsByOrderId('buy-1', { isBodyOwned: true, bodyId: body.id, sellOrderId: 'tp-anchor' });
    const anchor = { lastEntryTime: Date.now() - 1000, lastEntryPrice: PRICE, anchorPrice: PRICE };
    Object.assign(pos, {
      celestialBodies: [body], totalAsset: 0.01, totalCostBasis: 0.01 * PRICE, avgCostBasis: PRICE,
      cycleBuys: 1, ...anchor,
    });

    await eng._test.reconcileTick();

    assert.equal(balanceReads, 0, 'a reconcile tick makes no account-balance call');
    assert.equal(pos.lastEntryTime, anchor.lastEntryTime);
    assert.equal(pos.lastEntryPrice, anchor.lastEntryPrice);
    assert.equal(pos.anchorPrice, anchor.anchorPrice);
    assert.equal(pos.cycleBuys, 1);
    assert.equal(pos.totalAsset, 0.01);

    pos.engineStartTime = Date.now() - 86_400_000;
    await eng._test.sweepLedgerDrift();
    assert.equal(balanceReads, 1, 'only the coverage check reads the balance');
    const cov = eng._test.getPositionCoverage();
    assert.equal(cov.skipped, undefined);
    assert.equal(cov.onExchange, 0.002);
    assert.equal(cov.inBodies, 0.01);
    assert.ok(Math.abs(cov.unmodelled - -0.008) < 1e-9, `shortfall reported, got ${cov.unmodelled}`);
  });
});
