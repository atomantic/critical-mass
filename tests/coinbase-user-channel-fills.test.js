// @ts-check
/**
 * Issue #3157: Coinbase user-channel order events, in the documented frame
 * shape, from the socket through the real parser, engine and order executor.
 * Real-time updates run beside REST polling, so every fill here is also seen
 * by polling and must be booked once. Only the socket and REST calls are fake.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');

const { createIsolatedDataDir } = require('./test-data-dir');
const { useVirtualClock } = require('./virtual-clock');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');
const isolatedData = createIsolatedDataDir('cm-coinbase-user-channel');
const restoreWebSocket = installFakeWebSocket();

const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { getAdapter } = require('../src/adapters');
const { createWebSocketFeed } = require('../src/websocket-feed');
const { createMarketDataService } = require('../src/engine/market-data-service');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { drainPendingWrites } = require('../src/storage/pending-writes');

/** @type {any[]} */
const engines = [];
after(() => {
  for (const eng of engines) { eng._test.setRunning(false); eng._test.clearTimers(); }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  restoreWebSocket();
  isolatedData.cleanup();
});

/** One order as https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/websocket/user documents it. */
const userOrder = (productId, over = {}) => ({
  avg_price: '0', cancel_reason: '', client_order_id: 'client-1', completion_percentage: '0',
  contract_expiry_type: 'UNKNOWN_CONTRACT_EXPIRY_TYPE', cumulative_quantity: '0', filled_value: '0',
  leaves_quantity: '1', limit_price: '100', number_of_fills: '0', order_id: 'order-1', order_side: 'BUY',
  order_type: 'Limit', outstanding_hold_amount: '0', post_only: 'true', product_id: productId,
  product_type: 'SPOT', reject_reason: '', status: 'OPEN', stop_price: '', time_in_force: 'GOOD_UNTIL_CANCELLED',
  total_fees: '0', total_value_after_fees: '0', trigger_status: 'INVALID_ORDER_TYPE',
  creation_time: '2026-12-01T12:00:00.000Z', end_time: '0001-01-01T00:00:00Z', start_time: '0001-01-01T00:00:00Z',
  ...over,
});
const userFrame = (orders, type = 'update') => JSON.stringify({
  channel: 'user', client_id: '', timestamp: '2026-12-01T12:00:01Z', sequence_num: 0,
  events: [{ type, orders, positions: { perpetual_futures_positions: [], expiring_futures_positions: [] } }],
});

const apiSecret = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem' }).toString();

/** Feed the engine would open, with its socket already up. */
const openFeed = (productId, onOrderUpdate) => {
  FakeWebSocket.reset();
  const feed = createWebSocketFeed('coinbase', { productId, apiKey: 'test-key', apiSecret, onOrderUpdate });
  feed.connect();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  return { feed, socket };
};

/**
 * A live fund whose exchange state is `orders` (REST getOrder) and `rows`
 * (REST getOrderFills). `book` sets both from one cumulative fill.
 */
const setup = (t, productId) => {
  const clock = useVirtualClock(t);
  /** @type {Record<string, any>} */
  const orders = {};
  /** @type {Record<string, any[]>} */
  const rows = {};
  /** @type {string[]} */
  const cancels = [];
  const hooks = { onCancel: (/** @type {string} */ _id) => {} };
  let tps = 0;
  const adapter = getAdapter('coinbase');
  const fakes = {
    getOrder: async (/** @type {string} */ id) => ({ orderId: id, productId, side: 'BUY', status: 'OPEN', filledSize: 0, ...orders[id] }),
    getOrderFills: async (/** @type {string} */ id) => rows[id] || [],
    getOpenOrders: async () => [],
    cancelOrder: async (/** @type {string} */ id) => { cancels.push(id); hooks.onCancel(id); return { success: true }; },
    placeLimitSell: async () => ({ success: true, orderId: `tp-${++tps}` }),
  };
  for (const [name, fake] of Object.entries(fakes)) t.mock.method(adapter, /** @type {any} */ (name), fake);

  const eng = /** @type {any} */ (createRegimeEngine('coinbase', productId, { dryRun: false, productId }, {}));
  engines.push(eng);
  eng._test.setRunning(true);
  eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' });
  const exec = eng._test.getOrderExecutor();
  const pos = eng._getPositionState();
  pos.celestialBodies = [];
  const { feed, socket } = openFeed(productId, eng._test.handleWsOrderUpdate);
  t.after(() => { feed.disconnect(); exec.clearTimers(); });

  const settle = async () => assert.equal((await clock.run(drainPendingWrites(30_000))).drained, true);
  return {
    eng, exec, pos, orders, rows, cancels, hooks, settle, clock,
    placedTps: () => tps,
    trackEntry: (/** @type {string} */ orderId, type = 'entry') => {
      const row = { orderId, price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() };
      (type === 'entry' ? pos.pendingEntryOrders : pos.pendingLadderOrders).push(row);
      exec.restorePendingOrder(orderId, { type, price: 100, size: 1, sizeUsdc: 100, placedAt: Date.now(), staleMs: 600_000 });
    },
    trackTp: (/** @type {string} */ orderId) => {
      pos.celestialBodies = ['sold', 'other'].map((id) => ({
        id, tier: 'ASTEROID', assetQty: 1, costBasis: 100, avgPrice: 100, buyOrders: [], sourceOrderIds: [],
        // 'other' rests at exactly the size the engine would place, so polling leaves it alone.
        tpOrderId: id === 'sold' ? orderId : 'tp-other', tpPrice: 110, assetOnOrder: id === 'sold' ? 1 : 0.95454545, createdAt: 1,
      }));
      for (const b of pos.celestialBodies) exec.restoreBodyTpOrder(b.id, b.tpOrderId, 1, 110);
    },
    /** REST view of an order: `sizes` are its executions so far. */
    book: (/** @type {string} */ orderId, /** @type {string} */ side, /** @type {string} */ status, /** @type {number[]} */ sizes, price = 100) => {
      const filled = sizes.reduce((a, b) => a + b, 0);
      orders[orderId] = { side, status, filledSize: filled, filledValue: filled * price, averageFilledPrice: price,
        totalFees: filled * 0.1, completionPercentage: filled * 100 };
      rows[orderId] = sizes.map((size, i) => ({ tradeId: `${orderId}-t${i}`, orderId, productId, side: side.toLowerCase(), size, price,
        commission: size * 0.1, totalCommission: size * 0.1, rebate: 0, netFee: size * 0.1, tradeTime: '2026-12-01T12:00:00.000Z' }));
    },
    /** Deliver the same order state over the socket. */
    push: (/** @type {string} */ orderId, /** @type {string} */ side, /** @type {string} */ status, /** @type {number} */ filled, price = 100) =>
      socket.receive(userFrame([userOrder(productId, { order_id: orderId, order_side: side, status,
        cumulative_quantity: String(filled), avg_price: String(filled ? price : 0), filled_value: String(filled * price),
        total_fees: String(filled * 0.1), completion_percentage: String(filled * 100) })])),
    snapshot: (/** @type {any[]} */ list) => socket.receive(userFrame(list, 'snapshot')),
    poll: async () => { await clock.run(eng._test.reconcileTick()); await settle(); },
    heldFor: (/** @type {string} */ orderId) => pos.celestialBodies
      .flatMap((/** @type {any} */ b) => b.buyOrders).filter((/** @type {any} */ o) => o.orderId === orderId)
      .reduce((/** @type {number} */ sum, /** @type {any} */ o) => sum + o.assetQty, 0),
    ledger: (/** @type {string} */ orderId) => eng.getFillLedger().getRecordedSizeForOrder(orderId),
  };
};
const near = (/** @type {number} */ actual, /** @type {number} */ expected, message = '') =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message} expected ${expected}, got ${actual}`);

describe('Coinbase user channel parsing (#3157)', () => {
  it('reads the documented field names', () => {
    /** @type {any[]} */
    const seen = [];
    const { feed, socket } = openFeed('BTC-USDC', (/** @type {any} */ o) => seen.push(o));
    socket.receive(userFrame([userOrder('BTC-USDC', { order_side: 'SELL', status: 'FILLED', cumulative_quantity: '0.5',
      avg_price: '101.5', filled_value: '50.75', total_fees: '0.05', completion_percentage: '100.00' })]));
    feed.disconnect();
    assert.deepEqual(seen, [{ orderId: 'order-1', clientOrderId: 'client-1', productId: 'BTC-USDC', side: 'sell', status: 'FILLED',
      orderType: 'Limit', filledSize: 0.5, filledValue: 50.75, averageFilledPrice: 101.5, totalFees: 0.05,
      createdTime: '2026-12-01T12:00:00.000Z', completionPercentage: 100 }]);
  });

  it('closes a stopped fund\'s order on a terminal status only', () => {
    const svc = createMarketDataService('coinbase', 'BTC-USDC');
    svc._test.trackPersistedOrders({ pendingEntryOrders: [{ orderId: 'order-1', price: 100, assetQty: 1 }] });
    const { feed, socket } = openFeed('BTC-USDC', svc._test.onOrderUpdate);
    for (const status of ['PENDING', 'OPEN', 'CANCEL_QUEUED']) {
      socket.receive(userFrame([userOrder('BTC-USDC', { status })]));
      assert.equal(svc.getOrderStatus('order-1'), 'open', status);
    }
    socket.receive(userFrame([userOrder('BTC-USDC', { status: 'CANCELLED' })]));
    feed.disconnect();
    assert.equal(svc.getOrderStatus('order-1'), 'cancelled');
  });
});

describe('Coinbase fill seen by the WebSocket and polling (#3157)', () => {
  /** @type {Array<[string, (push: () => void, poll: () => Promise<void>, settle: () => Promise<void>, assertBooked: () => void) => Promise<void>]>} */
  const orderings = [
    ['WebSocket first', async (push, poll, settle, assertBooked) => { push(); await settle(); assertBooked(); await poll(); }],
    ['polling first', async (push, poll, settle) => { await poll(); push(); await settle(); }],
    ['the event while polling runs', async (push, poll) => { const polling = poll(); push(); await polling; }],
    ['both at once, then a repeated frame', async (push, poll, settle) => { push(); await poll(); push(); await settle(); }],
  ];
  orderings.forEach(([name, run], i) => {
    it(`books an entry once: ${name}`, async (t) => {
      const f = setup(t, `WSBUY${i}-USDC`);
      f.trackEntry('entry');
      f.book('entry', 'BUY', 'FILLED', [0.4, 0.6]);
      await run(() => f.push('entry', 'BUY', 'FILLED', 1), f.poll, f.settle,
        () => near(f.ledger('entry'), 1, 'booked without polling'));
      assert.equal(f.pos.celestialBodies.length, 1);
      near(f.pos.celestialBodies[0].assetQty, 1, 'body');
      near(f.ledger('entry'), 1, 'ledger');
      assert.equal(f.pos.cycleBuys, 1);
      assert.equal(f.placedTps(), 1, 'one take-profit');
      assert.deepEqual(f.pos.pendingEntryOrders, []);
      assert.equal(f.exec.getPendingCounts().entries, 0);
    });

    it(`books a take-profit once: ${name}`, async (t) => {
      const f = setup(t, `WSSELL${i}-USDC`);
      f.trackTp('tp-sold');
      const capital = f.eng._getConfig().maxUsdcDeployed;
      f.book('tp-sold', 'SELL', 'FILLED', [0.4, 0.6], 110);
      await run(() => f.push('tp-sold', 'SELL', 'FILLED', 1, 110), f.poll, f.settle,
        () => near(f.ledger('tp-sold'), 1, 'booked without polling'));
      assert.deepEqual(f.pos.celestialBodies.map((/** @type {any} */ b) => b.id), ['other']);
      near(f.ledger('tp-sold'), 1, 'ledger');
      assert.equal(f.pos.celestialState.bodiesCompleted, 1);
      const sell = f.eng.getFillLedger().getFillsForOrder('tp-sold')[0];
      near(sell.bodyPnl, 9.9, 'net proceeds less cost');
      near(f.eng._getConfig().maxUsdcDeployed - capital, 9.9, 'capital credited once');
      assert.ok(!sell.untrackedSell);
    });

    it(`books a partly filled, cancelled entry once: ${name}`, async (t) => {
      const f = setup(t, `WSPART${i}-USDC`);
      f.trackEntry('entry');
      f.book('entry', 'BUY', 'OPEN', [0.3]);
      f.push('entry', 'BUY', 'OPEN', 0.3);
      await f.poll();
      near(f.heldFor('entry'), 0.3, 'first tranche');
      f.book('entry', 'BUY', 'CANCELLED', [0.3, 0.1]);
      await run(() => f.push('entry', 'BUY', 'CANCELLED', 0.4), f.poll, f.settle,
        () => near(f.ledger('entry'), 0.4, 'booked without polling'));
      near(f.heldFor('entry'), 0.4, 'held');
      near(f.ledger('entry'), 0.4, 'ledger');
      assert.equal(f.pos.cycleBuys, 1);
      assert.deepEqual(f.pos.pendingEntryOrders, []);
      assert.equal(f.exec.getPendingCounts().entries, 0);
    });

    it(`books a partly filled, cancelled take-profit once: ${name}`, async (t) => {
      const f = setup(t, `WSTPPART${i}-USDC`);
      f.trackTp('tp-sold');
      f.book('tp-sold', 'SELL', 'CANCELLED', [0.4], 110);
      await run(() => f.push('tp-sold', 'SELL', 'CANCELLED', 0.4, 110), f.poll, f.settle,
        () => near(f.ledger('tp-sold'), 0.4, 'booked without polling'));
      const body = f.pos.celestialBodies.find((/** @type {any} */ b) => b.id === 'sold');
      near(body.assetQty, 0.6, 'remainder');
      near(body.costBasis, 60, 'remaining cost');
      near(f.ledger('tp-sold'), 0.4, 'ledger');
      assert.notEqual(body.tpOrderId, 'tp-sold');
      assert.equal(f.placedTps(), 1, 'one replacement take-profit');
    });
  });
});

describe('Coinbase cancel event while the engine cancels the same order (#3157)', () => {
  it('books the partial of a ladder rung once, before the sweep returns', async (t) => {
    const f = setup(t, 'WSSWEEP-USDC');
    f.trackEntry('rung', 'ladder_entry');
    f.book('rung', 'BUY', 'CANCELLED', [0.4]);
    const sweep = f.exec.cancelAllLadderOrders();
    f.push('rung', 'BUY', 'CANCELLED', 0.4);
    await f.clock.run(sweep);
    near(f.ledger('rung'), 0.4, 'in the ledger when the sweep returns');
    await f.settle();
    near(f.heldFor('rung'), 0.4, 'held');
    assert.equal(f.pos.cycleBuys, 1);
    assert.equal(f.exec.getPendingCounts().total, 1, 'only the new body\'s take-profit');
  });

  for (const filled of [0, 0.4]) {
    it(`re-places a take-profit once when ${filled} sold before the cancel`, async (t) => {
      const f = setup(t, `WSREPLACE${filled * 10}-USDC`);
      f.trackTp('tp-sold');
      const body = f.pos.celestialBodies[0];
      body.assetOnOrder = 0.5; // stale size: the next poll cancels and re-places it
      f.orders['tp-sold'] = { side: 'SELL', status: 'OPEN', filledSize: 0 };
      f.hooks.onCancel = (id) => {
        f.book(id, 'SELL', 'CANCELLED', filled ? [filled] : [], 110);
        f.push(id, 'SELL', 'CANCELLED', filled, 110);
      };
      await f.poll();
      near(body.assetQty, 1 - filled, 'body');
      near(f.ledger('tp-sold'), filled, 'ledger');
      assert.notEqual(body.tpOrderId, 'tp-sold');
      assert.ok(body.tpOrderId);
      assert.equal(f.placedTps(), 1, 'one replacement');
    });
  }
});

describe('Coinbase user events that must not lose or invent a fill (#3157)', () => {
  it('books a fill whose trade rows are not on the fills endpoint yet, and not again when they appear', async (t) => {
    const f = setup(t, 'WSLAG-USDC');
    f.trackEntry('entry');
    f.book('entry', 'BUY', 'FILLED', [1]);
    const late = f.rows.entry;
    f.rows.entry = [];
    f.push('entry', 'BUY', 'FILLED', 1);
    await f.settle();
    near(f.heldFor('entry'), 1, 'held');
    f.rows.entry = late;
    await f.poll();
    f.push('entry', 'BUY', 'FILLED', 1);
    await f.settle();
    near(f.heldFor('entry'), 1, 'held after the rows appear');
    near(f.ledger('entry'), 1, 'ledger');
    near(f.pos.celestialBodies[0].costBasis, 100.1, 'cost includes the fee');
  });

  it('leaves a fill it cannot book yet for polling', async (t) => {
    const f = setup(t, 'WSRETRY-USDC');
    f.trackEntry('entry');
    f.push('entry', 'BUY', 'FILLED', 0); // no size and no rows: nothing to book from
    await f.settle();
    assert.equal(f.pos.celestialBodies.length, 0);
    assert.equal(f.exec.getPendingCounts().entries, 1, 'still tracked');
    f.book('entry', 'BUY', 'FILLED', [1]);
    await f.poll();
    near(f.heldFor('entry'), 1, 'held');
  });

  it('does nothing for a batched open-order snapshot, on connect or again on reconnect', async (t) => {
    const productId = 'WSSNAP-USDC';
    const f = setup(t, productId);
    f.trackTp('tp-sold');
    f.trackEntry('entry');
    f.trackEntry('rung', 'ladder_entry');
    const before = JSON.stringify(f.pos);
    const ids = ['tp-sold', 'tp-other', 'entry', 'rung', ...Array.from({ length: 70 }, (_, i) => `foreign-${i}`)];
    const list = ids.map((order_id) => userOrder(productId, { order_id, order_side: order_id.startsWith('tp') ? 'SELL' : 'BUY',
      cumulative_quantity: '0.2', avg_price: '100', filled_value: '20', completion_percentage: '20' }));
    for (let connect = 0; connect < 2; connect++) {
      f.snapshot(list.slice(0, 50));
      f.snapshot(list.slice(50));
      await f.settle();
    }
    assert.equal(JSON.stringify(f.pos), before);
    assert.deepEqual(f.cancels, []);
    assert.equal(f.eng.getFillLedger().getAllFills().length, 0);
    assert.equal(f.exec.getPendingCounts().total, 4);
  });

  it('does not treat PENDING or CANCEL_QUEUED as terminal', async (t) => {
    const f = setup(t, 'WSQUEUED-USDC');
    f.trackEntry('entry');
    f.push('entry', 'BUY', 'PENDING', 0);
    f.push('entry', 'BUY', 'CANCEL_QUEUED', 0.4);
    await f.settle();
    assert.equal(f.ledger('entry'), 0);
    assert.equal(f.pos.pendingEntryOrders.length, 1);
    assert.equal(f.exec.getPendingCounts().entries, 1);
  });

  it('ends the ladder when its last rung is cancelled empty', async (t) => {
    const f = setup(t, 'WSLADDER-USDC');
    f.trackEntry('rung', 'ladder_entry');
    f.pos.ladderActive = true;
    f.push('rung', 'BUY', 'EXPIRED', 0);
    await f.settle();
    assert.deepEqual(f.pos.pendingLadderOrders, []);
    assert.equal(f.pos.ladderActive, false);
  });

  it('keeps tracking a cancelled order when the event reports less than polling already saw, or no size', async (t) => {
    const f = setup(t, 'WSLESS-USDC');
    f.trackEntry('entry');
    f.pos.pendingEntryOrders[0].knownFilledSize = 0.4;
    f.push('entry', 'BUY', 'CANCELLED', 0);
    f.trackEntry('sizeless');
    f.eng._test.handleWsOrderUpdate({ orderId: 'sizeless', side: 'buy', status: 'CANCELLED', filledSize: NaN });
    await f.settle();
    assert.equal(f.pos.pendingEntryOrders.length, 2);
    assert.equal(f.exec.getPendingCounts().entries, 2);
  });

  it('ignores orders the fund does not track', async (t) => {
    const f = setup(t, 'WSFOREIGN-USDC');
    f.book('manual-buy', 'BUY', 'FILLED', [1]);
    f.book('manual-sell', 'SELL', 'FILLED', [1], 110);
    f.push('manual-buy', 'BUY', 'FILLED', 1);
    f.push('manual-sell', 'SELL', 'FILLED', 1, 110);
    await f.settle();
    assert.equal(f.pos.celestialBodies.length, 0, 'a manual buy does not become a body');
    assert.equal(f.placedTps(), 0);
    assert.equal(f.eng.getFillLedger().getAllFills().length, 0);
  });

  it('books a take-profit that fills before its placement is recorded', async (t) => {
    const f = setup(t, 'WSEARLY-USDC');
    f.trackTp('tp-old');
    const body = f.pos.celestialBodies[0];
    body.tpOrderId = null;
    f.book('tp-early', 'SELL', 'FILLED', [1], 110);
    f.push('tp-early', 'SELL', 'FILLED', 1, 110);
    await f.settle();
    body.tpOrderId = 'tp-early';
    await f.poll();
    assert.deepEqual(f.pos.celestialBodies.map((/** @type {any} */ b) => b.id), ['other']);
    near(f.eng.getFillLedger().getFillsForOrder('tp-early')[0].bodyPnl, 9.9, 'pnl');
  });
});
