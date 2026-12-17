// @ts-check
//
// A hard kill while a buy is being booked must restart to one body per
// purchase, one live take-profit per body and no blocking placement intent
// (#3165). Every durable write of the booking, and every order the exchange
// accepts, is a kill point: the fund's files and the exchange book are copied
// there, and a fresh engine is started on each copy.
const { describe, it, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-buy-crash');

const fundPaths = require('../src/config/fund-paths');
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');
const { describePlacementIntents } = require('../src/storage/placement-intent-storage');

const PAIR = 'CRSH-USD';
const near = (a, b) => Math.abs(a - b) < 1e-7;
const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);

// Each run reads and writes its own copy of the fund directory.
let dataRoot = isolated.root;
fundPaths.getExchangeDataDir = (exchange) => path.join(dataRoot, exchange);

const cleanups = [];
after(() => {
  for (const cleanup of cleanups) cleanup();
  mock.restoreAll();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolated.cleanup();
});

const statusOf = (o) => ({
  orderId: o.orderId, clientOrderId: o.clientOrderId, side: o.side, status: o.status, price: o.price,
  originalSize: o.size, size: o.size - o.filledSize, filledSize: o.filledSize, filledValue: o.filledSize * o.price,
  averageFilledPrice: o.price, totalFees: 0, completionPercentage: (o.filledSize / o.size) * 100,
});

const fillOrder = (order, size) => {
  order.filledSize += size;
  order.fills.push({
    tradeId: `${order.orderId}-t${order.fills.length + 1}`, orderId: order.orderId, side: order.side.toLowerCase(),
    price: String(order.price), size: String(size), totalCommission: '0', rebate: '0',
    liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString(),
  });
  if (near(order.filledSize, order.size)) order.status = 'FILLED';
};

const buyOrder = (orderId, size, price) => ({
  orderId, side: 'BUY', status: 'OPEN', size, price, filledSize: 0, fills: [],
  clientOrderId: createEngineClientOrderId('coinbase', PAIR),
});

/** An engine on `dataRoot`, trading against the in-memory exchange `book`. */
const openFund = (book, onAccepted = () => {}) => {
  const find = (id) => book.find((o) => o.orderId === id);
  const adapter = /** @type {any} */ ({
    name: 'coinbase',
    getOrder: async (id) => { const o = find(id); return o ? statusOf(o) : null; },
    getOpenOrders: async () => book.filter((o) => o.status === 'OPEN').map(statusOf),
    findOrderByClientOrderId: async (id) => { const o = book.find((x) => x.clientOrderId === id); return o ? statusOf(o) : null; },
    cancelOrder: async (id) => { find(id).status = 'CANCELLED'; return { success: true }; },
    placeLimitSell: async (_pair, size, price, { clientOrderId }) => {
      const orderId = `tp-${book.length}`;
      book.push({ orderId, side: 'SELL', status: 'OPEN', size, price, filledSize: 0, fills: [], clientOrderId });
      onAccepted();
      return { success: true, orderId, baseSize: size, limitPrice: price };
    },
    getOrderFills: async (id) => find(id).fills,
    getFills: async () => [],
    getReconciliationFills: async () => [],
    getAllFills: async () => [],
    getCurrentPrice: async () => 50000,
    getCandles: async () => { throw new Error('offline'); },
    getAccountBalance: async () => ({ available: 100000, hold: 0, total: 100000 }),
    getProductIncrements: async () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
    loadCredentials: () => ({}),
  });
  const engine = createRegimeEngine('coinbase', PAIR, { dryRun: false, productId: PAIR }, {});
  const position = engine._getPositionState();
  const executor = createOrderExecutor('coinbase', { orderStaleMs: 1e9, entryOffsetBps: 5 }, adapter, PAIR, {
    isAttachedBodyTp: (id) => (position.celestialBodies || []).some((b) => b.tpOrderId === id),
    onFillDetected: (id, status) => engine._test.handlePolledFill(id, status),
    onEntryCancelled: (id, info) => engine._test.handleEntryCancelled(id, info),
  });
  engine._test.setAdapter(adapter);
  engine._test.setOrderExecutor(executor);
  cleanups.push(() => { engine._test.clearTimers(); executor.clearTimers(); });
  return { engine, position };
};

/**
 * Book `passes` in order and copy the fund at every kill point
 * of the last pass.
 * @returns {Promise<{killPoints: {label: string, root: string, book: any[]}[], position: any}>}
 */
const bookAndCopyAtEveryStep = async (name, book, passes) => {
  const liveRoot = path.join(isolated.root, name, 'live');
  dataRoot = liveRoot;
  const killPoints = [];
  let copying = false;
  const copyFund = (label) => {
    if (!copying) return;
    const root = path.join(isolated.root, name, `kill-${killPoints.length}`);
    fs.cpSync(liveRoot, root, { recursive: true, filter: (src) => !src.includes('.lock') });
    // The restarted process is another instance, so the dead one's dispatch blocks.
    const intents = path.join(root, 'coinbase', PAIR, 'placement-intents.json');
    if (fs.existsSync(intents)) {
      fs.writeFileSync(intents, fs.readFileSync(intents, 'utf8').replace(/("instanceId":\s*")[^"]*/g, '$1dead-process'));
    }
    killPoints.push({ label, root, book: structuredClone(book) });
  };
  const { engine, position } = openFund(book, () => copyFund('exchange accepted the take-profit'));
  engine._test.setRunning(true);
  engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });

  const originalRename = fs.renameSync;
  const rename = mock.method(fs, 'renameSync', (from, to) => {
    originalRename(from, to);
    if (String(to).endsWith('.json')) copyFund(`wrote ${path.basename(String(to))}`);
  });
  for (const [index, { order, size }] of passes.entries()) {
    if (!position.pendingEntryOrders?.some((e) => e.orderId === order.orderId)) {
      position.pendingEntryOrders = [...(position.pendingEntryOrders || []), {
        orderId: order.orderId, price: order.price, assetQty: order.size, sizeUsdc: order.size * order.price, placedAt: Date.now(),
      }];
    }
    engine._test.saveLiveStateGuarded('seed');
    fillOrder(order, size);
    copying = index === passes.length - 1;
    await engine._test.handleOrderFill({ ...statusOf(order), side: 'buy', isPartialFill: order.status === 'OPEN' });
  }
  rename.mock.restore();
  engine._test.clearTimers();
  return { killPoints, position };
};

/** Restart on a copied fund and let reconciliation settle any dead placement. */
const restart = async ({ root, book }) => {
  dataRoot = root;
  const { engine, position } = openFund(book);
  let offset = 0;
  const realNow = Date.now;
  const clock = mock.method(Date, 'now', () => realNow() + offset);
  try {
    assert.equal((await engine.start()).success, true);
    for (let pass = 0; pass < 6; pass++) {
      offset += 6 * 60_000;
      await engine._test.reconcileThenEnsureTp();
    }
  } finally {
    clock.mock.restore();
    await engine.stop();
  }
  return position;
};

const assertBookedOnce = (position, book, label) => {
  const buys = book.filter((o) => o.side === 'BUY');
  const bodies = position.celestialBodies;
  const openSells = book.filter((o) => o.side === 'SELL' && o.status === 'OPEN');
  const bought = sum(buys, (o) => o.filledSize);
  assert.ok(near(sum(bodies, (b) => b.assetQty), bought), `${label}: bodies hold ${sum(bodies, (b) => b.assetQty)}, bought ${bought}`);
  assert.ok(Math.abs(sum(bodies, (b) => b.costBasis) - sum(buys, (o) => o.filledSize * o.price)) < 0.011, `${label}: cost booked once`);
  assert.deepEqual(openSells.map((o) => o.orderId).sort(), bodies.map((b) => b.tpOrderId).sort(), `${label}: one live take-profit per body`);
  for (const body of bodies) {
    const tp = openSells.find((o) => o.orderId === body.tpOrderId);
    assert.ok(tp && tp.size <= body.assetQty + 1e-9 && tp.size > body.assetQty * 0.9, `${label}: take-profit covers its body`);
  }
  assert.deepEqual(describePlacementIntents('coinbase', PAIR), [], `${label}: no placement intent left`);
  assert.deepEqual(position.pendingEntryOrders ?? [], [], `${label}: entry retired`);
};

describe('a kill at any step of a buy booking restarts to one body and one take-profit (#3165)', () => {
  it('new body from a filled buy', async () => {
    const buy = buyOrder('buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('new', [buy], [{ order: buy, size: 0.01 }]);
    const labels = killPoints.map((k) => k.label);
    assert.ok(labels.indexOf('wrote regime-state.json') < labels.indexOf('wrote placement-intents.json'),
      `the body is saved before its take-profit is dispatched: ${labels.join(', ')}`);
    assert.ok(labels.includes('exchange accepted the take-profit'));
    for (const [i, kill] of killPoints.entries()) {
      const position = await restart(kill);
      assertBookedOnce(position, kill.book, `kill ${i} (${kill.label})`);
      assert.equal(position.celestialBodies.length, 1, `kill ${i} (${kill.label})`);
    }
  });

  it('a partly filled buy that fills further while the engine is down', async () => {
    const buy = buyOrder('buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('partial', [buy], [{ order: buy, size: 0.004 }]);
    for (const [i, kill] of killPoints.entries()) {
      fillOrder(kill.book[0], 0.006);
      assertBookedOnce(await restart(kill), kill.book, `kill ${i} (${kill.label})`);
    }
  });

  it('a take-profit that sells while the engine is down', async () => {
    const buy = buyOrder('buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('sold', [buy], [{ order: buy, size: 0.01 }]);
    const sold = killPoints.filter((k) => k.book.length > 1);
    assert.ok(sold.length > 0);
    for (const kill of sold) {
      const tp = kill.book[1];
      fillOrder(tp, tp.size);
      const position = await restart(kill);
      assert.deepEqual(position.celestialBodies, [], `${kill.label}: the sold body closes and is not rebuilt`);
      assert.deepEqual(kill.book.filter((o) => o.side === 'SELL').map((o) => o.orderId), [tp.orderId], `${kill.label}: nothing is sold twice`);
      assert.deepEqual(describePlacementIntents('coinbase', PAIR), [], kill.label);
    }
  });

  it('the second tranche of a buy a body already holds', async () => {
    const buy = buyOrder('buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('advance', [buy], [{ order: buy, size: 0.004 }, { order: buy, size: 0.006 }]);
    for (const [i, kill] of killPoints.entries()) {
      assertBookedOnce(await restart(kill), kill.book, `kill ${i} (${kill.label})`);
    }
  });

  it('a buy merged into an existing body', async () => {
    const first = buyOrder('buy-1', 0.01, 50000);
    const second = buyOrder('buy-2', 0.01, 50000);
    const book = [first, second];
    const { killPoints, position } = await bookAndCopyAtEveryStep('merge', book, [{ order: first, size: 0.01 }, { order: second, size: 0.01 }]);
    assert.equal(position.celestialBodies.length, 1, 'the scenario merges');
    for (const [i, kill] of killPoints.entries()) {
      assertBookedOnce(await restart(kill), kill.book, `kill ${i} (${kill.label})`);
    }
  });
});
