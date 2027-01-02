// @ts-check
//
// Recovery of a retired take-profit's late fill when a write or a lookup fails
// (follow-up to #3191 and #3192).
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-late-tp-recovery-test');
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const websocketFeed = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeed.createWebSocketFeed;
websocketFeed.createWebSocketFeed = /** @type {any} */ (() => ({ connect() {}, disconnect() {} }));

const { createRegimeEngine } = require('../src/regime/regime-engine');

/** @type {any[]} */
const engines = [];
after(async () => {
  for (const eng of engines) {
    await eng.stop();
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeed.createWebSocketFeed = originalCreateWebSocketFeed;
  isolatedData.cleanup();
});

const near = (/** @type {number} */ actual, /** @type {number} */ expected, /** @type {string} */ label) =>
  assert.ok(Math.abs(actual - expected) < 1e-7, `${label}: expected ${expected}, got ${actual}`);

/** An exchange book shared by every engine (restart) of one fund. */
const createExchange = () => {
  /** @type {Map<string, any>} */
  const orders = new Map();
  /** @type {Record<string, any[]>} */
  const fills = {};
  /** @type {Map<string, number>} sell quantity a cancel reports */
  const onCancel = new Map();
  let seq = 0;
  const view = (/** @type {string} */ id) => {
    const o = orders.get(id);
    const filledSize = (fills[id] || []).reduce((sum, f) => sum + Number(f.size), 0);
    return { orderId: id, status: o?.status || 'OPEN', filledSize, filledValue: filledSize * 52000, averageFilledPrice: 52000, totalFees: 0 };
  };
  /** Record a new execution on `orderId` without telling the engine. */
  const execute = (/** @type {string} */ orderId, /** @type {number} */ size, side = 'sell', price = 52000) => {
    const rows = (fills[orderId] ||= []);
    rows.push({ tradeId: `${orderId}-t${rows.length}`, orderId, side, price: String(price), size: String(size), totalCommission: '0', rebate: '0', liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString() });
  };
  const adapter = {
    getOrder: async (/** @type {string} */ id) => view(id),
    getOpenOrders: async () => [...orders].filter(([, o]) => o.status === 'OPEN').map(([id, o]) => ({ ...view(id), side: 'SELL', size: o.size, price: o.price })),
    getOrderFills: async (/** @type {string} */ id) => fills[id] || [],
    getProductIncrements: async () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
    getCurrentPrice: async () => 50000,
    getCandles: async () => { throw new Error('no candles'); },
    getAccountBalance: async () => ({ available: 0, hold: 0, total: 0 }),
    loadCredentials: () => ({}),
    findOrderByClientOrderId: async () => null,
    getReconciliationFills: async () => [],
  };
  const executor = {
    cancelBodyTpOrder: async (/** @type {string} */ _bodyId, /** @type {string} */ id) => {
      const size = onCancel.get(id) || 0;
      if (size) execute(id, size);
      orders.get(id).status = 'CANCELLED';
      return { cancelled: true, filled: false, filledSize: size, filledValue: size * 52000, averageFilledPrice: size ? 52000 : 0, totalFees: 0 };
    },
    placeBodyTpOrder: async (/** @type {number} */ size, /** @type {number} */ price) => {
      const orderId = `tp-${++seq}`;
      orders.set(orderId, { size, price, status: 'OPEN' });
      return { success: true, orderId };
    },
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0, statuses: new Map() }),
    markSettled() {}, removeBodyTracking() {}, handleOrderFill() {}, restoreBodyTpOrder() {}, restorePendingOrder() {},
    cancelAllEntries: async () => {}, setProductIncrements() {}, setPriceIncrement() {}, clearTimers() {},
    getPendingCounts: () => ({ total: 0, entries: 0, ladderEntries: 0 }), getPendingLadderOrders: () => [], getPendingOrdersList: () => [], getPendingEntries: () => [],
    getOrderPlacedAt: () => null, isLadderOrder: () => false,
  };
  return { orders, fills, onCancel, execute, view, adapter, executor };
};

let funds = 0;

/** Two 0.01 buys, each in its own body with a resting take-profit. */
const setupFund = async () => {
  const pair = `__testlatetp${String.fromCharCode(97 + funds++)}__`;
  const ex = createExchange();
  const build = () => {
    /** @type {any} */
    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
    engines.push(eng);
    eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
    eng._test.setAdapter(ex.adapter);
    eng._test.setOrderExecutor(ex.executor);
    return eng;
  };
  /** @type {any} */
  const fund = { ex, pair, eng: build() };
  fund.eng._test.setRunning(true);
  fund.pos = () => fund.eng._getPositionState();
  fund.ledger = () => fund.eng.getFillLedger();
  fund.ledger().startNewCycle();
  for (const [id, price] of /** @type {Array<[string, number]>} */ ([['buy-a', 50000], ['buy-b', 51500]])) {
    ex.execute(id, 0.01, 'buy', price);
    ex.orders.set(id, { status: 'FILLED', size: 0.01, price });
    await fund.eng._test.handleOrderFill({ orderId: id, side: 'buy', status: 'FILLED', filledSize: 0.01, averageFilledPrice: price, filledValue: 0.01 * price });
  }
  fund.bodies = () => fund.pos().celestialBodies;
  fund.held = () => fund.bodies().reduce((/** @type {number} */ sum, /** @type {any} */ b) => sum + b.assetQty, 0);
  fund.sorted = () => [...fund.bodies()].sort((a, b) => a.tpPrice - b.tpPrice);
  /** Deliver the order's current cumulative status, as polling or the WebSocket would. */
  fund.deliver = (/** @type {string} */ id) => {
    fund.eng._test.expiringStores.sell.clear();
    const status = ex.view(id);
    return fund.eng._test.handleOrderFill({ ...status, side: 'sell', isPartialFill: status.status === 'CANCELLED' });
  };
  /** Stop the process and start a new engine from the files on disk. */
  fund.restart = async () => {
    fund.eng._test.setRunning(false);
    fund.eng._test.clearTimers();
    fund.eng = build();
    const started = await fund.eng.start();
    assert.equal(started.success, true, started.error);
  };
  fund.assertOneSale = (/** @type {number} */ sold) => {
    near(fund.held(), 0.02 - sold, 'bodies hold what was not sold');
    const derived = fund.ledger().getDerivedRealizedPnL();
    near(derived.heldOpenAssetQty, 0.02 - sold, 'ledger open quantity');
  };
  return fund;
};

/** Manual merge, leaving the absorbed body's cancelled take-profit id. */
const merge = async (/** @type {any} */ fund) => {
  const source = fund.sorted()[0];
  const old = source.tpOrderId;
  const result = await fund.eng.manualMergeBody(source.id);
  assert.equal(result.success, true, result.message);
  return old;
};

describe('late fill of a retired take-profit after a restart', () => {
  it('never books twice when the state was saved and the ledger booking was lost', async () => {
    const fund = await setupFund();
    const old = await merge(fund);
    fund.ex.execute(old, 0.004);
    await fund.deliver(old);
    // As if the process died between the state write and the ledger write.
    const file = path.join(isolatedData.fundDir('coinbase', fund.pair), 'fill-ledger.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const row of (Array.isArray(saved) ? saved : Object.values(saved.fills || saved)).filter((/** @type {any} */ r) => r.orderId === old)) {
      for (const key of ['isBodyOwned', 'bodyPnl', 'bodyBookedSize', 'bodyBooked']) delete row[key];
    }
    fs.writeFileSync(file, JSON.stringify(saved));
    await fund.restart();
    near(fund.held(), 0.016, 'the saved bodies already reflect the sale');
    await fund.deliver(old);
    fund.ex.execute(old, 0.002);
    await fund.deliver(old);
    near(fund.held(), 0.016, 'nothing is booked over a lost booking');
  });

  it('retries a startup lookup that failed', async () => {
    const fund = await setupFund();
    const old = await merge(fund);
    fund.ex.execute(old, 0.009);
    const getOrder = fund.ex.adapter.getOrder;
    fund.ex.adapter.getOrder = async (/** @type {string} */ id) => {
      if (id === old) throw new Error('exchange unavailable');
      return getOrder(id);
    };
    await fund.restart();
    near(fund.held(), 0.02, 'not booked yet');
    fund.ex.adapter.getOrder = getOrder;
    await fund.eng._test.reconcileTick();
    fund.assertOneSale(0.009);
  });
});
