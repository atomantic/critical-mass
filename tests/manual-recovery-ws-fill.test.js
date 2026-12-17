// @ts-check
/**
 * Issue #3128: Coinbase's user channel reports every order on the fund's
 * product, so a manual recovery buy placed from Manual Trades reaches the
 * running engine's WebSocket handler. The engine must not book it as a new
 * body with its own take-profit: `checkPendingBuy` settles it against the
 * manual sell, and the same asset must not also count as an open position.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const { useVirtualClock } = require('./virtual-clock');
const isolatedData = createIsolatedDataDir('cm-manual-recovery-ws-fill-test');

const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createManualTradeStore, STATUS } = require('../src/ledger/manual-trade-store');
const { createManualTradeImporter } = require('../src/ledger/manual-trade-import');
const { drainPendingWrites } = require('../src/storage/pending-writes');

const engines = [];
after(() => {
  for (const eng of engines.splice(0)) {
    eng._test.setRunning(false);
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

const buyFill = (orderId, productId, tradeId, size, price) => ({
  tradeId, orderId, productId, side: 'buy', price, size,
  commission: 0.1, totalCommission: 0.1, rebate: 0, liquidityIndicator: 'MAKER',
  tradeTime: '2026-12-01T12:00:00.000Z',
});

/**
 * A live Coinbase engine wired to a real manual-trade store, with the adapter
 * reporting `orders` and their `fills`.
 */
const makeFund = (productId, { orders = {}, fills = {} } = {}) => {
  const store = createManualTradeStore('coinbase', productId);
  store.load();
  const placedTps = [];
  const adapter = {
    getOpenOrders: async () => [],
    getOrder: async (orderId) => orders[orderId] || { orderId, productId, side: 'buy', status: 'OPEN', filledSize: 0 },
    getOrderFills: async (orderId) => fills[orderId] || [],
    cancelOrder: async () => ({ success: true }),
  };
  const eng = createRegimeEngine('coinbase', productId, { dryRun: false, productId }, {
    getManualTradeStore: () => store,
  });
  eng._test.setRunning(true);
  eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' });
  eng._test.setAdapter(adapter);
  eng._test.setOrderExecutor({
    capabilities: { liveReconciliation: true },
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async (...args) => { placedTps.push(args); return { success: true, orderId: `tp-${placedTps.length}` }; },
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    cancelAllLadderOrders: async () => ({ cancelled: 0 }),
    getPendingLadderOrders: () => [],
    getPendingOrdersList: () => [],
    getPendingEntries: () => new Map(),
    markSettled: () => {},
    removeBodyTracking: () => {},
    handleOrderFill: () => {},
    handleOrderCancel: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    restorePendingOrder: () => {},
  });
  eng._getPositionState().celestialBodies = [];
  engines.push(eng);
  const importer = createManualTradeImporter({
    exchange: 'coinbase', pair: productId, adapter, fillLedger: eng.getFillLedger(), store,
    fundConfig: { productId }, logger: silentLogger(),
  });
  return { eng, store, importer, placedTps };
};

/** A sell-first manual trade waiting on its recovery buy. */
const recordManualSell = (store, sellOrderId) => store.addManualSell({
  sellOrderId, sellPrice: 101000, sellSize: 0.002, sellQuoteAmount: 202,
  sellTimestamp: Date.now(), sellFillTradeIds: [`${sellOrderId}-t1`], note: '',
});

/**
 * Deliver a WS order event and wait for its handler to finish: the engine
 * registers the whole fenced handler as a pending write, so a completed drain
 * means booking (or the decision not to book) is done.
 */
const deliverWsEvent = async (clock, eng, event) => {
  eng._test.handleWsOrderUpdate(event);
  const { drained } = await clock.run(drainPendingWrites(5_000));
  assert.equal(drained, true, 'WS fill handler completed');
};

const filledEvent = (orderId, clientOrderId, size, price) => ({
  orderId, clientOrderId, side: 'buy', status: 'FILLED',
  filledSize: size, filledValue: size * price, averageFilledPrice: price, totalFees: 0.2,
  completionPercentage: 100,
});

describe('WS fill of a manual recovery buy (#3128)', () => {
  it('books no body or take-profit, and checkPendingBuy settles the trade with each fill once', async (t) => {
    const clock = useVirtualClock(t);
    const productId = 'BTC-USDC';
    const orderId = 'recovery-buy-1';
    const fills = {
      [orderId]: [buyFill(orderId, productId, 'rb-t1', 0.001, 100000), buyFill(orderId, productId, 'rb-t2', 0.001, 100000)],
    };
    const orders = { [orderId]: { orderId, productId, side: 'buy', status: 'FILLED', filledSize: 0.002, completionPercentage: 100 } };
    const { eng, store, importer, placedTps } = makeFund(productId, { orders, fills });
    const trade = recordManualSell(store, 'manual-sell-1');
    store.recordRecoveryIntent(trade.id, { productId, size: 0.002, price: 100000 });
    store.recordRecoveryBuy(trade.id, orderId, 100000, 0.002);

    await deliverWsEvent(clock, eng, filledEvent(orderId, 'not-an-engine-id', 0.002, 100000));

    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 0, 'no body for the recovery buy');
    assert.equal(placedTps.length, 0, 'no take-profit for the recovery buy');

    const result = await clock.run(importer.checkPendingBuy({ tradeId: trade.id }));
    assert.equal(result.success, true, result.error);
    assert.equal(store.getById(trade.id).status, STATUS.COMPLETED);

    const rows = eng.getFillLedger().getFillsForOrder(orderId);
    assert.deepEqual(rows.map(r => r.tradeId).sort(), ['rb-t1', 'rb-t2'], 'each fill held once');
    for (const row of rows) {
      assert.equal(row.sellOrderId, 'manual-sell-1', 'paired to the manual sell');
      assert.ok(!row.bodyId, 'not owned by a body');
      assert.equal(row.cycleId ?? null, null, 'kept out of the live cycle');
    }
    assert.equal(eng._getPositionState().celestialBodies.length, 0);
  });

  it('recognizes a recovery buy whose placement is still in flight by its client order id', async (t) => {
    const clock = useVirtualClock(t);
    const productId = 'ETH-USDC';
    const orderId = 'recovery-buy-inflight';
    const fills = { [orderId]: [buyFill(orderId, productId, 'rbi-t1', 0.5, 3000)] };
    const { eng, store, placedTps } = makeFund(productId, { fills });
    const trade = recordManualSell(store, 'manual-sell-2');
    const intent = store.recordRecoveryIntent(trade.id, { productId, size: 0.5, price: 3000 });

    await deliverWsEvent(clock, eng, filledEvent(orderId, intent.clientOrderId, 0.5, 3000));

    assert.equal(eng._getPositionState().celestialBodies.length, 0, 'no body for the in-flight recovery buy');
    assert.equal(placedTps.length, 0);
    assert.equal(eng.getFillLedger().getFillsForOrder(orderId).length, 0, 'settlement is left to checkPendingBuy');
  });

  it('still books the fund\'s own entry while a manual recovery is pending', async (t) => {
    const clock = useVirtualClock(t);
    const productId = 'SOL-USDC';
    const orderId = 'engine-entry';
    const fills = { [orderId]: [buyFill(orderId, productId, 'ub-t1', 2, 150)] };
    const { eng, store } = makeFund(productId, { fills });
    // A pending recovery on another order must not capture this one.
    const trade = recordManualSell(store, 'manual-sell-3');
    store.recordRecoveryIntent(trade.id, { productId, size: 2, price: 150 });
    store.recordRecoveryBuy(trade.id, 'some-other-recovery', 150, 2);

    eng._getPositionState().pendingEntryOrders = [{ orderId, price: 150, assetQty: 2, sizeUsdc: 300 }];

    await deliverWsEvent(clock, eng, filledEvent(orderId, 'another-client-id', 2, 150));

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.length, 1, 'the fund\'s own entry books a body');
    assert.ok(bodies[0].sourceOrderIds.includes(orderId));
    assert.equal(eng.getFillLedger().getFillsForOrder(orderId).length, 1);
  });
});
