// @ts-check
//
// A PARTIAL buy fill must not retire the entry order from tracking.
//
// Gemini has no order-events WebSocket (src/adapters/gemini/websocket.js
// subscribes to l2 only), so an entry order completing is detected solely by
// order-executor's checkPendingOrderFills polling its in-memory pendingOrders
// map. positionState.pendingEntryOrders is the only persisted mirror of that
// map — it is what restore-on-start replays. Dropping a still-live,
// partially-filled entry from it meant a restart lost the order entirely and
// its remaining tranche was never ingested. That leaked 1.204 ETH across 61
// buy fills on gemini/ETHUSD before an exchange reconciliation caught it.
//
// Disk safety: throwaway pair '__testpartial__' lives under a disposable temp
// root that is removed in after().
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { useVirtualClock } = require('./virtual-clock');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-partial-entry-test');

// The size optimizer persists per-pair into the SHARED data/config.json, so a
// throwaway pair would register itself as a real fund. Neutralize BEFORE
// regime-engine is required — it destructures updateRegimeConfig at load.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

// sync-fills destructures getAdapter at load; stub before anything requires it.
const adapters = require('../src/adapters');
const originalGetAdapter = adapters.getAdapter;
let stubbedExchangeFills = [];
let reconciliationOverride = null;
adapters.getAdapter = () => ({
  getReconciliationFills: async (...args) => (reconciliationOverride ? reconciliationOverride(...args) : stubbedExchangeFills),
});


const { createRegimeEngine } = require('../src/regime/regime-engine');
const { tradeEvents } = require('../src/trade-events');
const { collectBuyBookingBatch, boundRecoveredBuyRows } = require('../src/regime/regime-pure-helpers');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');

const TEST_PAIR = '__testpartial__';
const JUNK_DIR = isolatedData.fundDir('coinbase', TEST_PAIR);

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
  adapters.getAdapter = originalGetAdapter;
});

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

const buyFill = (orderId, tradeId, size, price) => ({
  tradeId,
  orderId,
  side: 'buy',
  price: String(price),
  size: String(size),
  totalCommission: '0.05',
  rebate: '0',
  liquidityIndicator: 'TAKER',
  tradeTime: new Date().toISOString(),
});

const makeExecutor = (over = {}) => ({
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  getPendingCounts: () => ({ total: 0 }),
  getOrderPlacedAt: () => null,
  isLadderOrder: () => false,
  ...over,
});

const makeEngine = (adapter, executor, callbacks = {}) => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, callbacks);
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter(adapter);
  eng._test.setOrderExecutor(makeExecutor(executor));
  engines.push(eng);
  return eng;
};

describe('partially-filled entry orders stay tracked', () => {
  it('revisits an unchanged partial when trade history initially covers only part of it', async (t) => {
    // The executor's fill fallback waits on real timers; run them on virtual time.
    const clock = useVirtualClock(t);
    const orderId = 'poll-delayed-executions';
    const status = { status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01, averageFilledPrice: 2500 };
    const firstFill = buyFill(orderId, 'delayed-a', 0.004, 2500);
    const secondFill = buyFill(orderId, 'delayed-b', 0.006, 2500);
    let fills = [];
    let tpSequence = 0;
    const cancelled = new Set();
    const adapter = {
      getOrder: async id => id === orderId ? status : { status: cancelled.has(id) ? 'CANCELLED' : 'OPEN', side: 'SELL', filledSize: 0 },
      getOrderFills: async () => fills,
      placeLimitSell: async () => ({ success: true, orderId: `delayed-tp-${++tpSequence}` }),
      cancelOrder: async id => { cancelled.add(id); return { success: true }; },
    };
    const eng = makeEngine(adapter);
    const callbacks = [];
    const executor = createOrderExecutor('coinbase', eng._getConfig(), exchangeAdapterFixture(adapter), TEST_PAIR, {
      onFillDetected: (id, orderStatus) => {
        const booking = eng._test.handlePolledFill(id, orderStatus);
        callbacks.push(booking);
        return booking;
      },
    }, TEST_PAIR);
    eng._test.setOrderExecutor(executor);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId, price: 2500, assetQty: 0.03, sizeUsdc: 75 }];
    executor.restorePendingOrder(orderId, { type: 'entry', price: 2500, size: 0.03, sizeUsdc: 75, placedAt: Date.now() });
    const poll = async () => {
      await executor.checkPendingOrderFills();
      await Promise.all(callbacks.splice(0));
    };
    const bookedQty = () => pos.celestialBodies.reduce((sum, body) => sum + body.assetQty, 0);
    try {
      await clock.run(poll());
      assert.equal(bookedQty(), 0, 'an open partial with no execution history must not synthesize a body');
      fills = [firstFill];
      await clock.run(poll());
      assert.ok(Math.abs(bookedQty() - 0.004) < 1e-8, 'only confirmed executions are booked initially');
      fills = [firstFill, secondFill];
      await clock.run(poll()); // The exchange order has not advanced; its history caught up.
      assert.ok(Math.abs(bookedQty() - 0.01) < 1e-8, 'the same cumulative partial must recover its missing execution');
      assert.ok(Math.abs(pos.pendingEntryOrders[0].assetQty - 0.02) < 1e-8);
      assert.equal(pos.cycleBuys, 1, 'retrying one order must not count a second cycle buy');
      await clock.run(poll());
      assert.ok(Math.abs(bookedQty() - 0.01) < 1e-8, 'a fully booked unchanged partial is not counted twice');
      assert.equal(executor.getPendingOrdersList().some(order => order.orderId === orderId), true);
    } finally {
      executor.clearTimers();
    }
  });

  for (const type of ['entry', 'ladder_entry']) {
    for (const terminalStatus of ['FILLED', 'CANCELLED']) {
      it(`keeps real ${type} polling through advancing partials until ${terminalStatus}`, async (t) => {
        const clock = useVirtualClock(t);
        const orderId = `poll-${type}-${terminalStatus}`;
        let orderStatus = {
          status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01,
          averageFilledPrice: 2500,
        };
        let fills = [buyFill(orderId, `${orderId}-a`, 0.01, 2500)];
        let polls = 0;
        let tpSequence = 0;
        const cancelled = new Set();
        const adapter = {
          getOrder: async id => {
            if (id === orderId) { polls++; return orderStatus; }
            return { status: cancelled.has(id) ? 'CANCELLED' : 'OPEN', side: 'SELL', filledSize: 0 };
          },
          getOrderFills: async () => fills,
          placeLimitSell: async () => ({ success: true, orderId: `${orderId}-tp-${++tpSequence}` }),
          cancelOrder: async id => { cancelled.add(id); return { success: true }; },
        };
        const eng = makeEngine(adapter);
        const callbacks = [];
        const executor = createOrderExecutor('coinbase', eng._getConfig(), exchangeAdapterFixture(adapter), TEST_PAIR, {
          onFillDetected: (id, status) => {
            callbacks.push(eng._test.handlePolledFill(id, status));
          },
        }, TEST_PAIR);
        eng._test.setOrderExecutor(executor);
        const pos = eng._getPositionState();
        const pendingKey = type === 'entry' ? 'pendingEntryOrders' : 'pendingLadderOrders';
        pos[pendingKey] = [{ orderId, price: 2500, assetQty: 0.03, sizeUsdc: 75 }];
        executor.restorePendingOrder(orderId, {
          type, price: 2500, size: 0.03, sizeUsdc: 75, placedAt: Date.now(),
        });
        const poll = async () => {
          await executor.checkPendingOrderFills();
          await Promise.all(callbacks.splice(0));
        };
        const isTracked = () => executor.getPendingOrdersList().some(o => o.orderId === orderId);
        try {
          await clock.run(poll());
          assert.equal(isTracked(), true, 'the first partial must remain available to the next real executor poll');
          assert.ok(Math.abs(pos[pendingKey][0].assetQty - 0.02) < 1e-8);

          fills = [...fills, buyFill(orderId, `${orderId}-b`, 0.01, 2500)];
          orderStatus = { ...orderStatus, filledSize: 0.02 };
          await clock.run(poll());
          assert.equal(isTracked(), true, 'an advancing partial still has a resting remainder');
          assert.ok(Math.abs(pos[pendingKey][0].assetQty - 0.01) < 1e-8);

          if (terminalStatus === 'FILLED') {
            fills = [...fills, buyFill(orderId, `${orderId}-c`, 0.01, 2500)];
          }
          orderStatus = {
            ...orderStatus, status: terminalStatus,
            filledSize: terminalStatus === 'FILLED' ? 0.03 : 0.02,
          };
          await clock.run(poll());
          assert.equal(polls, 3, 'the terminal exchange status must actually be polled');
          assert.equal(isTracked(), false, 'terminal orders leave executor tracking');
          assert.deepEqual(pos[pendingKey], [], 'terminal orders leave persisted tracking, including cancelled partials');
          const qty = pos.celestialBodies.reduce((sum, body) => sum + body.assetQty, 0);
          assert.ok(Math.abs(qty - orderStatus.filledSize) < 1e-8, `all filled tranches must belong to bodies, got ${qty}`);
          assert.equal(pos.cycleBuys, 1, 'one exchange order is one cycle buy');
        } finally {
          executor.clearTimers();
        }
      });
    }
  }

  for (const type of ['entry', 'ladder_entry']) {
    it(`books a Coinbase-style OPEN partial on a ${type} once and then only the delta`, async (t) => {
      const clock = useVirtualClock(t);
      const orderId = `open-partial-${type}`;
      let orderStatus = { status: 'OPEN', side: 'BUY', filledSize: 0.01, completionPercentage: 20, averageFilledPrice: 2500 };
      let fills = [buyFill(orderId, `${orderId}-a`, 0.01, 2500)];
      let tpSequence = 0;
      const cancelled = new Set();
      const adapter = {
        getOrder: async id => id === orderId
          ? orderStatus
          : { status: cancelled.has(id) ? 'CANCELLED' : 'OPEN', side: 'SELL', filledSize: 0 },
        getOrderFills: async () => fills,
        placeLimitSell: async () => ({ success: true, orderId: `${orderId}-tp-${++tpSequence}` }),
        cancelOrder: async id => { cancelled.add(id); return { success: true }; },
      };
      const eng = makeEngine(adapter);
      const callbacks = [];
      const executor = createOrderExecutor('coinbase', eng._getConfig(), exchangeAdapterFixture(adapter), TEST_PAIR, {
        onFillDetected: (id, status) => {
          const booking = eng._test.handlePolledFill(id, status);
          callbacks.push(booking);
          return booking;
        },
      }, TEST_PAIR);
      eng._test.setOrderExecutor(executor);
      const pos = eng._getPositionState();
      const pendingKey = type === 'entry' ? 'pendingEntryOrders' : 'pendingLadderOrders';
      pos[pendingKey] = [{ orderId, price: 2500, assetQty: 0.05, sizeUsdc: 125 }];
      executor.restorePendingOrder(orderId, { type, price: 2500, size: 0.05, sizeUsdc: 125, placedAt: Date.now() });
      const poll = async () => {
        await executor.checkPendingOrderFills();
        await Promise.all(callbacks.splice(0));
      };
      const bookedQty = () => pos.celestialBodies.reduce((sum, body) => sum + body.assetQty, 0);
      const isTracked = () => executor.getPendingOrdersList().some(o => o.orderId === orderId);
      try {
        await clock.run(poll());
        assert.ok(Math.abs(bookedQty() - 0.01) < 1e-8, 'the OPEN partial is booked into a body');
        assert.equal(isTracked(), true, 'the resting remainder stays tracked');
        await clock.run(poll());
        assert.ok(Math.abs(bookedQty() - 0.01) < 1e-8, 'a second poll at the same size does not re-book');
        fills = [...fills, buyFill(orderId, `${orderId}-b`, 0.015, 2500)];
        orderStatus = { ...orderStatus, filledSize: 0.025, completionPercentage: 50 };
        await clock.run(poll());
        assert.ok(Math.abs(bookedQty() - 0.025) < 1e-8, 'only the delta is added when the size grows');
        assert.equal(pos.cycleBuys, 1, 'one exchange order is one cycle buy');
        assert.equal(isTracked(), true);
      } finally {
        executor.clearTimers();
      }
    });
  }

  it('keeps a partially-filled entry in pendingEntryOrders, and drops it only when terminal', async () => {
    // The order is placed for 0.079186 and fills 0.049987 first, a real partial
    // fill whose remaining 0.029199 filled 26 minutes later and was never recorded.
    let fills = [buyFill('entry-1', 'tid-a', 0.049987, 2512.43)];
    const eng = makeEngine({
      getOrderFills: async () => fills,
      // Merge pre-check on the second (terminal) pass: the body created by the
      // first tranche is a clean merge target.
      getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
    });
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: 'entry-1', price: 2512.43, assetQty: 0.079186, sizeUsdc: 199 }];

    await eng._test.handleOrderFill({
      orderId: 'entry-1',
      side: 'buy',
      status: 'PARTIALLY_FILLED',
      filledSize: 0.049987,
      averageFilledPrice: 2512.43,
      isPartialFill: true,
    });

    assert.deepEqual(
      pos.pendingEntryOrders.map(e => e.orderId),
      ['entry-1'],
      'a partial fill leaves the order resting on the book — it must stay tracked',
    );

    // ...but SHRUNK to the unfilled remainder. apy-calculator sums
    // pendingEntryOrders' sizeUsdc into deployedInPosition alongside the bodies'
    // costBasis, so leaving the full original size here double-counts the
    // tranche already committed to a body and under-reports availableCapital.
    const resting = pos.pendingEntryOrders[0];
    assert.ok(
      Math.abs(resting.assetQty - (0.079186 - 0.049987)) < 1e-8,
      `tracked qty should be the unfilled remainder, got ${resting.assetQty}`,
    );
    assert.ok(
      resting.sizeUsdc < 199 && resting.sizeUsdc > 0,
      `tracked sizeUsdc should shrink by the filled tranche's cost, got ${resting.sizeUsdc}`,
    );

    // Remaining tranche arrives; the order is now terminal.
    fills = [...fills, buyFill('entry-1', 'tid-b', 0.029199, 2512.43)];
    await eng._test.handleOrderFill({
      orderId: 'entry-1',
      side: 'buy',
      status: 'FILLED',
      filledSize: 0.079186,
      averageFilledPrice: 2512.43,
      isPartialFill: false,
    });

    assert.deepEqual(pos.pendingEntryOrders, [], 'a terminal fill retires the entry');

    const owned = (pos.celestialBodies || []).flatMap(b => b.buyOrders || []).filter(o => o.orderId === 'entry-1');
    assert.ok(owned.length > 0, 'a body owns the entry order');
    const qty = (pos.celestialBodies || []).reduce((sum, b) => sum + b.assetQty, 0);
    assert.ok(Math.abs(qty - 0.079186) < 1e-8, `both tranches are held, got ${qty}`);
  });

  it('keeps a partially-filled ladder rung tracked too', async () => {
    const eng = makeEngine(
      { getOrderFills: async () => [buyFill('rung-1', 'tid-r', 0.004, 2500)] },
      { isLadderOrder: () => true },
    );
    const pos = eng._getPositionState();
    pos.pendingLadderOrders = [{ orderId: 'rung-1', price: 2500, assetQty: 0.01 }];

    await eng._test.handleOrderFill({
      orderId: 'rung-1',
      side: 'buy',
      status: 'PARTIALLY_FILLED',
      filledSize: 0.004,
      averageFilledPrice: 2500,
      isPartialFill: true,
    });

    assert.deepEqual(
      pos.pendingLadderOrders.map(o => o.orderId),
      ['rung-1'],
      'a partially-filled ladder rung is still resting on the book',
    );
    assert.ok(
      Math.abs(pos.pendingLadderOrders[0].assetQty - (0.01 - 0.004)) < 1e-8,
      `tracked rung qty should be the unfilled remainder, got ${pos.pendingLadderOrders[0].assetQty}`,
    );
  });
});

describe('ledger drift sweep', () => {
  it('reports exchange fills the ledger never recorded, and stays silent when clean', async () => {
    const eng = makeEngine({ getOrderFills: async () => [] });
    eng._getPositionState().engineStartTime = Date.now() - 86_400_000;

    stubbedExchangeFills = [];
    await eng._test.sweepLedgerDrift();
    assert.equal(eng._test.getFillDrift().fills, 0, 'a clean ledger reports no drift');

    stubbedExchangeFills = [
      { tradeId: 'missing-1', orderId: 'order-x', side: 'buy', price: 2500, size: 0.02, quoteAmount: 50, fee: 0.05, timestamp: Date.now() },
      { tradeId: 'missing-2', orderId: 'order-x', side: 'buy', price: 2500, size: 0.01, quoteAmount: 25, fee: 0.02, timestamp: Date.now() },
    ];
    await eng._test.sweepLedgerDrift();

    const drift = eng._test.getFillDrift();
    assert.equal(drift.fills, 2, 'both unrecorded fills are counted');
    assert.equal(drift.orders, 1, 'grouped by order');
    assert.ok(Math.abs(drift.netAsset - 0.03) < 1e-8, `net asset drift, got ${drift.netAsset}`);
    assert.deepEqual(drift.orderIds, ['order-x']);
    assert.equal(eng.getStatus().fillDrift.fills, 2, 'drift is surfaced on engine state');
  });

  it('keeps the previous verdict and sends no cleared alert when the history is incomplete (issue #3442)', async (t) => {
    const { markIncomplete } = require('../src/adapters/base-adapter');
    const alerts = [];
    const listener = (event) => { if (event.type === 'ledger_drift') alerts.push(event); };
    tradeEvents.on('trade', listener);
    t.after(() => tradeEvents.removeListener('trade', listener));
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'log', () => {});
    // The onset alert covers the fund's own orders, so tag the missing order.
    const eng = makeEngine({ getOrder: async () => ({ clientOrderId: createEngineClientOrderId('coinbase', TEST_PAIR) }) });
    eng._getPositionState().engineStartTime = Date.now() - 86_400_000;

    stubbedExchangeFills = [{ tradeId: 'missing-3442', orderId: 'order-3442', side: 'buy', price: 2500, size: 0.01, quoteAmount: 25, fee: 0.02, timestamp: Date.now() }];
    await eng._test.sweepLedgerDrift();
    const onset = eng._test.getFillDrift();
    assert.equal(onset.fills, 1);
    assert.equal(alerts.length, 1);

    try {
      // Page two came back malformed: the adapter returns what it has, marked.
      reconciliationOverride = async () => markIncomplete([], 'malformed-page');
      await eng._test.sweepLedgerDrift();
      assert.equal(eng._test.getFillDrift(), onset, 'an incomplete read keeps the previous fillDrift');
      assert.equal(alerts.length, 1, 'an incomplete read sends no drift-cleared alert');
    } finally {
      reconciliationOverride = null;
      stubbedExchangeFills = [];
    }
  });

  it('publishes no verdict from a failed or cancelled history read (issue #966)', async () => {
    const eng = makeEngine({ getOrderFills: async () => [] });
    eng._getPositionState().engineStartTime = Date.now() - 300 * 86_400_000;

    stubbedExchangeFills = [];
    await eng._test.sweepLedgerDrift();
    const clean = eng._test.getFillDrift();
    assert.equal(clean.fills, 0);

    try {
      // A history read that stops part-way rejects — no partial verdict.
      reconciliationOverride = async () => { throw new Error('Crypto.com API network: socket hang up'); };
      await eng._test.sweepLedgerDrift();
      assert.equal(eng._test.getFillDrift(), clean, 'a failed read leaves the previous verdict untouched');

      // The signal reaches the adapter; an aborted sweep publishes nothing even
      // if the read itself resolves afterwards.
      const controller = new AbortController();
      let seenSignal = null;
      reconciliationOverride = async (_pair, _since, options) => {
        seenSignal = options?.signal;
        controller.abort();
        return [{ tradeId: 'late', orderId: 'o-late', side: 'buy', price: 1, size: 1, quoteAmount: 1, fee: 0, timestamp: Date.now() }];
      };
      await eng._test.sweepLedgerDrift(controller.signal);
      assert.equal(seenSignal, controller.signal);
      assert.equal(eng._test.getFillDrift(), clean, 'a cancelled sweep leaves the previous verdict untouched');
    } finally {
      reconciliationOverride = null;
    }
  });
});

describe('ledger drift ownership classification', () => {
  const missingFill = (orderId, side = 'buy') => ({
    tradeId: `t-${orderId}`, orderId, side, price: 2500, size: 0.01, quoteAmount: 25, fee: 0.02, timestamp: Date.now(),
  });
  const ownTag = () => createEngineClientOrderId('coinbase', TEST_PAIR);

  // Captures what the sweep logs; the context logger writes warn to
  // console.warn and everything else to console.log.
  const captureLogs = (t) => {
    const warns = [];
    const infos = [];
    t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')));
    t.mock.method(console, 'log', (...args) => infos.push(args.join(' ')));
    return { warns, infos };
  };

  // A mock adapter with ONLY getOrder: any ledger-write or order-placement call
  // would throw, so a passing sweep proves it stayed read-only.
  const makeSweepEngine = (getOrder, callbacks = {}) => {
    const eng = makeEngine({ getOrder }, {}, callbacks);
    eng._getPositionState().engineStartTime = Date.now() - 86_400_000;
    return eng;
  };

  it('reports an order carrying the fund\'s client order id under fillDrift.own and warns', async (t) => {
    const { warns } = captureLogs(t);
    const eng = makeSweepEngine(async () => ({ clientOrderId: ownTag() }));
    stubbedExchangeFills = [missingFill('own-order-1'), { ...missingFill('own-order-1'), tradeId: 't-own-2' }];

    await eng._test.sweepLedgerDrift();

    const drift = eng._test.getFillDrift();
    assert.equal(drift.own.orders, 1);
    assert.equal(drift.own.fills, 2);
    assert.deepEqual(drift.own.orderIds, ['own-order-1']);
    assert.ok(Math.abs(drift.own.netAsset - 0.02) < 1e-8, `own net asset, got ${drift.own.netAsset}`);
    assert.equal(drift.unknownOrders, 0);
    const warn = warns.find(message => message.includes('own order'));
    assert.ok(warn, 'own missed fills are logged at warn');
    assert.ok(warn.includes('own-order-1'), 'the warning names the order id');
  });

  it('alerts ledger_drift once on onset and once when it clears, not on every sweep (issue #3093)', async (t) => {
    const clock = useVirtualClock(t);
    captureLogs(t);
    const alerts = [];
    const listener = (event) => { if (event.type === 'ledger_drift') alerts.push(event); };
    tradeEvents.on('trade', listener);
    t.after(() => tradeEvents.removeListener('trade', listener));
    const eng = makeSweepEngine(async () => ({ clientOrderId: ownTag() }));
    stubbedExchangeFills = [missingFill('own-order-1')];

    await eng._test.sweepLedgerDrift();
    await eng._test.sweepLedgerDrift();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].message, /missing from the ledger/);
    assert.equal(alerts[0].data.pair, TEST_PAIR);

    // Plain-array history covers only fills strictly before the sweep starts.
    await clock.advance(1);
    stubbedExchangeFills = [];
    await eng._test.sweepLedgerDrift();
    await eng._test.sweepLedgerDrift();
    assert.equal(alerts.length, 2);
    assert.match(alerts[1].message, /cleared/);
  });

  it('treats untagged and other-fund orders as foreign: no warn, nothing under own', async (t) => {
    const { warns, infos } = captureLogs(t);
    const eng = makeSweepEngine(async (id) => ({
      clientOrderId: id === 'other-fund' ? createEngineClientOrderId('coinbase', 'ETH-USDC') : null,
    }));
    stubbedExchangeFills = [missingFill('untagged'), missingFill('other-fund')];

    await eng._test.sweepLedgerDrift();

    const drift = eng._test.getFillDrift();
    assert.equal(drift.orders, 2, 'both still count in the account-wide totals');
    assert.equal(drift.own.orders, 0);
    assert.equal(drift.unknownOrders, 0);
    assert.equal(warns.filter(message => message.includes('own order')).length, 0);
    assert.ok(infos.some(message => message.includes('foreign activity expected')), 'the info line is kept');
  });

  it('stays quiet about foreign orders on an account with outside activity, but still warns on own', async (t) => {
    const { warns, infos } = captureLogs(t);
    const eng = makeSweepEngine(async (id) => ({ clientOrderId: id === 'own-order' ? ownTag() : null }));
    eng.updateConfig({ outsideAccountActivity: true });
    stubbedExchangeFills = [missingFill('manual-trade'), missingFill('own-order')];

    await eng._test.sweepLedgerDrift();

    const drift = eng._test.getFillDrift();
    assert.equal(drift.orders, 2, 'the account-wide totals are still published');
    assert.equal(drift.own.orders, 1);
    assert.ok(warns.some(message => message.includes('own order')), 'own missed fills still warn');
    assert.equal(infos.filter(message => message.includes('foreign activity expected')).length, 0);
  });

  it('does not count an order dismissed in Manual Trades', async () => {
    const lookups = [];
    const eng = makeSweepEngine(
      async (id) => { lookups.push(id); return { clientOrderId: ownTag() }; },
      { getManualTradeStore: () => ({ isFillDismissed: id => id === 'dismissed-1' }) },
    );
    stubbedExchangeFills = [missingFill('dismissed-1')];

    await eng._test.sweepLedgerDrift();

    const drift = eng._test.getFillDrift();
    assert.equal(drift.fills, 0);
    assert.equal(drift.own.orders, 0);
    assert.deepEqual(lookups, [], 'a dismissed order is never fetched');
  });

  it('does not count an order recorded as outside the fund, even when the ledger holds a slice', async () => {
    const lookups = [];
    const eng = makeSweepEngine(
      async (id) => { lookups.push(id); return { clientOrderId: ownTag() }; },
      { getManualTradeStore: () => ({ isFillDismissed: () => false, isExternalOrder: id => id === 'manual-1' }) },
    );
    eng.getFillLedger().ingestFill({
      tradeId: 'manual-slice', orderId: 'manual-1', side: 'buy', size: 0.004, price: 2500,
      quoteAmount: 10, netFee: 0, timestamp: Date.now(),
    });
    stubbedExchangeFills = [missingFill('manual-1')];

    await eng._test.sweepLedgerDrift();

    const drift = eng._test.getFillDrift();
    assert.equal(drift.fills, 0);
    assert.equal(drift.own.orders, 0);
    assert.deepEqual(lookups, [], 'an external order is never fetched');
  });

  it('classifies orders the ledger or fund state already references without an exchange lookup', async () => {
    const lookups = [];
    const eng = makeSweepEngine(async (id) => { lookups.push(id); return { clientOrderId: null }; });
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: 'pending-entry', sizeUsdc: 10 }];
    pos.celestialBodies = [{ bodyId: 'b1', tpOrderId: 'body-tp', buyOrders: [{ orderId: 'body-buy' }] }];
    stubbedExchangeFills = [missingFill('pending-entry'), missingFill('body-tp', 'sell'), missingFill('body-buy')];

    await eng._test.sweepLedgerDrift();

    assert.equal(eng._test.getFillDrift().own.orders, 3);
    assert.deepEqual(lookups, []);
  });

  it('looks up at most 20 uncached orders per sweep and never refetches a classified one', async () => {
    const lookups = [];
    const eng = makeSweepEngine(async (id) => { lookups.push(id); return { clientOrderId: ownTag() }; });
    stubbedExchangeFills = Array.from({ length: 50 }, (_, i) => missingFill(`bulk-${i}`));

    await eng._test.sweepLedgerDrift();
    assert.equal(lookups.length, 20, 'first sweep is capped');
    assert.equal(eng._test.getFillDrift().own.orders, 20);
    assert.equal(eng._test.getFillDrift().unknownOrders, 30);

    await eng._test.sweepLedgerDrift();
    assert.equal(lookups.length, 40);
    await eng._test.sweepLedgerDrift();
    assert.equal(lookups.length, 50);
    assert.equal(eng._test.getFillDrift().own.orders, 50);
    assert.equal(eng._test.getFillDrift().unknownOrders, 0);

    await eng._test.sweepLedgerDrift();
    assert.equal(lookups.length, 50, 'classified orders are cached');
    assert.equal(new Set(lookups).size, 50, 'no order was fetched twice');
  });

  it('lets failing lookups yield their budget so older orders still get classified', async () => {
    const lookups = [];
    const failing = new Set(Array.from({ length: 20 }, (_, i) => `new-${i}`));
    const eng = makeSweepEngine(async (id) => {
      lookups.push(id);
      if (failing.has(id)) throw new Error('lookup failed');
      return { clientOrderId: ownTag() };
    });
    // Pin the relative timestamps so the first sweep sees failing orders first.
    const now = Date.now();
    stubbedExchangeFills = [
      ...Array.from({ length: 20 }, (_, i) => ({ ...missingFill(`new-${i}`), timestamp: now })),
      ...Array.from({ length: 5 }, (_, i) => ({ ...missingFill(`old-${i}`), timestamp: now - 1000 })),
    ];

    await eng._test.sweepLedgerDrift();
    assert.equal(eng._test.getFillDrift().own.orders, 0, 'the first sweep spends its budget on the failing orders');
    await eng._test.sweepLedgerDrift();
    assert.equal(eng._test.getFillDrift().own.orders, 5, 'the next sweep reaches the older orders');
  });

  it('re-reads fund state each sweep, so a cached foreign verdict flips to own once the fund tracks the order', async () => {
    const eng = makeSweepEngine(async () => ({ clientOrderId: null }));
    stubbedExchangeFills = [missingFill('late-tracked')];

    await eng._test.sweepLedgerDrift();
    assert.equal(eng._test.getFillDrift().own.orders, 0);

    eng._getPositionState().pendingEntryOrders = [{ orderId: 'late-tracked', sizeUsdc: 10 }];
    await eng._test.sweepLedgerDrift();
    assert.equal(eng._test.getFillDrift().own.orders, 1);
  });

  it('leaves an order unknown when its lookup fails, and retries it next sweep', async () => {
    let failing = true;
    const eng = makeSweepEngine(async () => {
      if (failing) throw new Error('rate limited');
      return { clientOrderId: ownTag() };
    });
    stubbedExchangeFills = [missingFill('flaky-1')];

    await eng._test.sweepLedgerDrift();
    let drift = eng._test.getFillDrift();
    assert.equal(drift.unknownOrders, 1, 'a failed lookup does not fail the sweep');
    assert.equal(drift.own.orders, 0);
    assert.equal(drift.orders, 1, 'the totals are still published');

    failing = false;
    await eng._test.sweepLedgerDrift();
    drift = eng._test.getFillDrift();
    assert.equal(drift.unknownOrders, 0);
    assert.equal(drift.own.orders, 1);
  });
});

describe('position coverage check', () => {
  // The ledger can be complete while the position model still fails to account
  // for asset the account holds — a buy order only partly sold counts as fully
  // closed, so its unsold remainder sits in no body and gets no TP.
  const coverageEngine = (balanceTotal, bodies) => {
    const eng = makeEngine({
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ total: balanceTotal, available: balanceTotal, hold: 0 }),
    });
    eng._getPositionState().engineStartTime = Date.now() - 86_400_000;
    eng._getPositionState().celestialBodies = bodies;
    eng._getPositionState().realizedAssetPnL = 0.5;
    return eng;
  };

  it('flags base currency the exchange holds that no body or reserve accounts for', async () => {
    stubbedExchangeFills = [];
    const eng = coverageEngine(1.9, [{ id: 'b1', tier: 'satellite', assetQty: 0.25, costBasis: 600, avgPrice: 2400 }]);

    await eng._test.sweepLedgerDrift();

    const cov = eng._test.getPositionCoverage();
    assert.equal(cov.onExchange, 1.9);
    assert.equal(cov.inBodies, 0.25);
    assert.equal(cov.reserves, 0.5);
    assert.ok(Math.abs(cov.unmodelled - 1.15) < 1e-8, `untracked asset, got ${cov.unmodelled}`);
    assert.equal(eng.getStatus().positionCoverage.unmodelled, cov.unmodelled, 'surfaced on engine state');
  });

  it('skips the account balance on a fund with outside account activity', async (t) => {
    const infos = [];
    t.mock.method(console, 'log', (...args) => infos.push(args.join(' ')));
    stubbedExchangeFills = [];
    const eng = coverageEngine(1.9, [{ id: 'b1', tier: 'satellite', assetQty: 0.25, costBasis: 600, avgPrice: 2400 }]);
    let balanceReads = 0;
    eng._test.setAdapter({ getOrderFills: async () => [], getAccountBalance: async () => { balanceReads++; return { total: 1.9 }; } });
    eng.updateConfig({ outsideAccountActivity: true });

    await eng._test.sweepLedgerDrift();

    const cov = eng._test.getPositionCoverage();
    assert.equal(cov.skipped, 'outside account activity');
    assert.equal(cov.onExchange, undefined);
    assert.ok(cov.ledger, 'the ledger-only coverage is still published');
    assert.equal(balanceReads, 0, 'the account balance is not read');
    assert.equal(infos.filter(message => message.includes('Position coverage gap')).length, 0);
  });

  it('reports no gap when bodies plus reserves cover the balance', async () => {
    stubbedExchangeFills = [];
    const eng = coverageEngine(0.75, [{ id: 'b1', tier: 'satellite', assetQty: 0.25, costBasis: 600, avgPrice: 2400 }]);

    await eng._test.sweepLedgerDrift();

    assert.equal(eng._test.getPositionCoverage().unmodelled, 0);
  });
});

describe('advancing buy retries book every unbooked tranche (#1021)', () => {
  const row = (tradeId, size, extra = {}) => ({ tradeId, orderId: 'o', side: 'buy', size, quoteAmount: size * 2000, netFee: 0, ...extra });

  it('unions still-unbooked ledger rows with this pass, each identity once', () => {
    const booked = row('a', 0.01, { bodyId: 'body-1', isBodyOwned: true });
    const retained = row('b', 0.01);
    const fresh = row('c', 0.01);
    const batch = collectBuyBookingBatch([booked, retained, fresh], [fresh]);
    assert.deepEqual(batch.map(f => f.tradeId), ['b', 'c']);
    // A synthetic-coverage allocation shares its covered row's id: an unbooked
    // covered row is booked whole, a booked one is never re-added.
    const covered = row('synthetic-o-0.02', 0.02);
    const allocation = { ...covered, size: 0.01, syntheticCoverageAllocation: true };
    assert.deepEqual(collectBuyBookingBatch([covered], [allocation]).map(f => f.size), [0.02]);
    const sellLinked = row('legacy', 0.01, { sellOrderId: 'tp-1' });
    const keptAllocation = { ...sellLinked, syntheticCoverageAllocation: true };
    assert.deepEqual(collectBuyBookingBatch([sellLinked], [keptAllocation]), [keptAllocation]);
  });

  it('recovers earlier rows of an owned order only when its tranches confirm them missing', () => {
    const body = { buyOrders: [{ orderId: 'o', assetQty: 0.01 }] };
    const batch = [row('b', 0.01), row('c', 0.01)];
    const consumption = (size) => ({ size, consumedQty: undefined });
    // Ledger 0.03, tranches 0.01: 0.02 missing — B and C both book.
    assert.equal(boundRecoveredBuyRows(batch, [batch[1]], [body], 'o', consumption(0.03)).batch.length, 2);
    // Ledger 0.02, tranches 0.01: only C's 0.01 is missing — B is withheld.
    const bounded = boundRecoveredBuyRows(batch, [batch[1]], [body], 'o', consumption(0.02));
    assert.deepEqual(bounded.batch.map(f => f.tradeId), ['c']);
    assert.equal(bounded.withheldQty, 0.01);
    // A body referencing the order without a tranche quantity is unmeasurable.
    const unmeasured = boundRecoveredBuyRows(batch, [batch[1]], [{ sourceOrderIds: ['o'] }], 'o', consumption(0.03));
    assert.deepEqual(unmeasured.batch.map(f => f.tradeId), ['c']);
    // No live owner: nothing to double-count against.
    assert.equal(boundRecoveredBuyRows(batch, [batch[1]], [], 'o', consumption(0.03)).batch.length, 2);
  });

  it('applies the same bound to a replay that ingested nothing (#3165)', () => {
    const body = { buyOrders: [{ orderId: 'o', assetQty: 0.01 }] };
    const rows = [row('b', 0.01)];
    const consumption = (size) => ({ size, consumedQty: undefined });
    // The body already holds the whole order: a saved body whose rows were never annotated.
    const replay = boundRecoveredBuyRows(rows, [], [body], 'o', consumption(0.01));
    assert.deepEqual([replay.batch, replay.withheldQty], [[], 0.01]);
    // Ingested but never booked: the tranches fall short by exactly this row.
    assert.equal(boundRecoveredBuyRows(rows, [], [body], 'o', consumption(0.02)).batch.length, 1);
    assert.equal(boundRecoveredBuyRows(rows, [], [], 'o', consumption(0.01)).batch.length, 1);
  });

  it('shrinks a partially filled ladder rung by the recovered tranche too', async () => {
    const orderId = 'ladder-advancing-retry';
    let failCancel = false;
    let tp = 0;
    const eng = makeEngine({ getOrder: async () => ({ status: 'OPEN', filledSize: 0 }) }, {
      cancelBodyTpOrder: async () => {
        if (failCancel) { failCancel = false; throw new Error('cancel transiently failed'); }
        return { cancelled: true };
      },
      placeBodyTpOrder: async () => ({ success: true, orderId: `${orderId}-tp-${++tp}` }),
      isLadderOrder: id => id === orderId,
    });
    const pos = eng._getPositionState();
    pos.pendingLadderOrders = [{ orderId, ladderIndex: 0, price: 2500, assetQty: 0.04, sizeUsdc: 100.2, placedAt: Date.now() }];
    const fills = ['a', 'b', 'c'].map(id => buyFill(orderId, `${orderId}-${id}`, 0.01, 2500));
    const partial = (count) => ({ orderId, side: 'buy', status: 'PARTIALLY_FILLED', isPartialFill: true,
      filledSize: Number((count * 0.01).toFixed(8)), averageFilledPrice: 2500, confirmedFills: fills.slice(0, count) });

    await eng._test.handleOrderFill(partial(1));
    failCancel = true;
    await assert.rejects(eng._test.handleOrderFill(partial(2)), /cancel transiently failed/);
    await eng._test.handleOrderFill(partial(3));

    const rung = pos.pendingLadderOrders.find(o => o.orderId === orderId);
    assert.ok(Math.abs(rung.assetQty - 0.01) < 1e-8, `rung remainder ${rung.assetQty}`);
    // Three tranches of $25 plus $0.05 commission each.
    assert.ok(Math.abs(rung.sizeUsdc - 25.05) < 1e-8, `rung cost remainder ${rung.sizeUsdc}`);
    const owner = pos.celestialBodies.find(b => b.buyOrders.some(bo => bo.orderId === orderId));
    assert.ok(Math.abs(owner.assetQty - 0.03) < 1e-8, `body quantity ${owner.assetQty}`);
    assert.equal(pos.cycleBuys, 1);
  });
});
