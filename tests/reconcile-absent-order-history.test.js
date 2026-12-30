// @ts-check
//
// Issue #3529: Gemini and Crypto.com start `getOrderFills` with the same order
// lookup that just answered "not found", so for an order they no longer
// recognise the fills can only come from the trade history. Both real adapters
// run here over a stubbed `fetch`, against a real engine and disk ledger.
//
// Disk safety: throwaway pairs live under a disposable temp root.
const { describe, it, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const isolatedData = createIsolatedDataDir('cm-absent-order-history-test');

// The size optimizer persists per-pair into the shared data/config.json.
// Neutralize before regime-engine loads: it destructures updateRegimeConfig.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

const MINUTE = 60_000;
const realNow = Date.now;
const originalFetch = global.fetch;

let elapsed = 0;
/** @type {Array<ReturnType<typeof createRegimeEngine>>} */
const engines = [];

beforeEach(() => {
  elapsed = 0;
  mock.method(Date, 'now', () => realNow() + elapsed);
});
afterEach(() => {
  for (const engine of engines.splice(0)) engine._test.clearTimers();
  global.fetch = originalFetch;
  mock.restoreAll();
});
after(() => {
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

/**
 * @typedef {{orderId: string, tradeId: string, price: number, size: number, fee: number, time: number, side?: 'Buy'|'Sell'}} Trade
 * @typedef {'ok'|'incomplete'|'failed'} HistoryMode `incomplete` is Gemini only: Crypto.com rejects instead
 * @typedef {{trades: Trade[], history: HistoryMode, historyReads: number}} Exchange
 */

const reply = (status, body) => ({
  ok: status < 300, status, statusText: status < 300 ? 'OK' : 'Error',
  text: async () => JSON.stringify(body),
});

/** Every order lookup answers not-found; the trade history answers from `exchange`. */
const EXCHANGES = {
  gemini: {
    create: createGeminiAdapter,
    fetch: (/** @type {Exchange} */ exchange) => fetchFixture((_url, options) => {
      const headers = /** @type {Record<string, string>} */ (options?.headers);
      // Step past the adapter's REST spacing instead of sleeping it out.
      elapsed += 200;
      const { request } = JSON.parse(Buffer.from(headers['X-GEMINI-PAYLOAD'], 'base64').toString());
      if (request === '/v1/order/status') return reply(404, { result: 'error', reason: 'OrderNotFound' });
      if (request === '/v1/orders') return reply(200, []);
      assert.equal(request, '/v1/mytrades');
      exchange.historyReads++;
      if (exchange.history === 'failed') return reply(400, { result: 'error', reason: 'InvalidSignature' });
      if (exchange.history === 'incomplete') return reply(200, { result: 'unexpected' });
      return reply(200, exchange.trades.map(trade => ({
        tid: trade.tradeId, order_id: trade.orderId, symbol: 'BTCUSD', type: trade.side ?? 'Sell',
        price: String(trade.price), amount: String(trade.size), fee_amount: String(trade.fee),
        fee_currency: 'USD', timestampms: trade.time,
      })));
    }),
  },
  cryptocom: {
    create: createCryptocomAdapter,
    fetch: (/** @type {Exchange} */ exchange) => fetchFixture((_url, options) => {
      const { method } = parseFixtureJson(options?.body);
      if (method === 'private/get-order-detail') return reply(200, { code: 40401, message: 'NOT_FOUND' });
      if (method === 'private/get-open-orders') return reply(200, { code: 0, result: { data: [] } });
      assert.equal(method, 'private/get-trades');
      exchange.historyReads++;
      if (exchange.history === 'failed') return reply(200, { code: 10002, message: 'UNAUTHORIZED' });
      return reply(200, { code: 0, result: { data: exchange.trades.map(trade => ({
        trade_id: trade.tradeId, order_id: trade.orderId, instrument_name: 'BTC_USD', side: (trade.side ?? 'Sell').toUpperCase(),
        traded_price: String(trade.price), traded_quantity: String(trade.size),
        // `fees` is a cash flow: a charge is negative, a rebate positive.
        fees: String(-trade.fee), fee_instrument_name: 'USD', create_time: trade.time,
      })) } });
    }),
  },
};

let sequence = 0;

/** @param {keyof typeof EXCHANGES} name */
const makeFund = (name) => {
  const pair = `__testabsent${name}${++sequence}__`;
  /** @type {Exchange} */
  const exchange = { trades: [], history: 'ok', historyReads: 0 };
  const keysPath = path.join(isolatedData.root, `${pair}-keys.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'fixture', apiSecret: 'fixture' }));
  const adapter = EXCHANGES[name].create(keysPath);
  global.fetch = EXCHANGES[name].fetch(exchange);

  const calls = {
    openOrders: 0,
    orderFills: 0,
    reconciliationFills: 0,
    /** @type {number[]} */
    reconciliationStarts: [],
  };
  const origGetOpenOrders = adapter.getOpenOrders.bind(adapter);
  adapter.getOpenOrders = (...args) => {
    calls.openOrders++;
    return origGetOpenOrders(...args);
  };
  const origGetOrderFills = adapter.getOrderFills.bind(adapter);
  adapter.getOrderFills = (...args) => {
    calls.orderFills++;
    return origGetOrderFills(...args);
  };
  const origGetReconciliationFills = adapter.getReconciliationFills.bind(adapter);
  adapter.getReconciliationFills = (productId, startMs, ...rest) => {
    calls.reconciliationFills++;
    calls.reconciliationStarts.push(startMs);
    return origGetReconciliationFills(productId, startMs, ...rest);
  };
  const resetCalls = () => {
    calls.openOrders = 0;
    calls.orderFills = 0;
    calls.reconciliationFills = 0;
    calls.reconciliationStarts.length = 0;
  };

  const sells = [];
  const wireEngine = (eng) => {
    engines.push(eng);
    eng._test.setRunning(true);
    eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
    eng._test.setAdapter(adapter);
    eng._test.setOrderExecutor({
      capabilities: { liveReconciliation: true },
      checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
      getPendingOrdersList: () => [],
      getPendingCounts: () => ({ total: 0 }),
      getPendingEntries: () => new Map(),
      getOrderPlacedAt: () => null,
      isLadderOrder: () => false,
      restorePendingOrder: () => {},
      markSettled: () => {},
      removeBodyTracking: () => {},
      handleOrderFill: () => {},
      getPendingLadderOrders: () => [],
      cancelBodyTpOrder: async () => ({ cancelled: true }),
      placeBodyTpOrder: async (...args) => { sells.push(args); return { success: true, orderId: 'tp-new' }; },
    });
    return eng;
  };
  let activeEngine = wireEngine(createRegimeEngine(name, pair, { dryRun: false, productId: 'BTC-USD' }, {}));
  const engine = activeEngine;

  const position = activeEngine._getPositionState();
  const addBody = () => {
    const body = {
      id: 'body-absent', tier: 'ASTEROID', assetQty: 1, costBasis: 100, avgPrice: 100,
      tpOrderId: 'tp-old', tpPrice: 110, assetOnOrder: 1, createdAt: Date.now() - 60 * MINUTE,
      buyOrders: [{ orderId: 'buy-1', price: 100, assetQty: 1, sizeUsdc: 100, filledAt: Date.now() - 60 * MINUTE }],
      sourceOrderIds: ['buy-1'],
    };
    position.celestialBodies = [body];
    position.totalAsset = 1;
    position.totalCostBasis = 100;
    return body;
  };
  const passAt = async (ms) => {
    elapsed = ms;
    await activeEngine._test.reconcileTick();
  };
  const restart = () => {
    activeEngine._test.clearTimers();
    activeEngine = wireEngine(createRegimeEngine(name, pair, { dryRun: false, productId: 'BTC-USD' }, {}));
    activeEngine._test.loadLiveState();
    return { engine: activeEngine, position: activeEngine._getPositionState() };
  };
  return { engine, adapter, exchange, position, sells, addBody, passAt, restart, calls, resetCalls };
};

for (const name of /** @type {Array<keyof typeof EXCHANGES>} */ (['gemini', 'cryptocom'])) {
  describe(`${name}: an order the exchange no longer recognises (#3529)`, () => {
    it('clears and re-places a take-profit with no trades, only after 10 minutes not found', async () => {
      const { exchange, sells, addBody, passAt } = makeFund(name);
      const body = addBody();

      await passAt(0);
      await passAt(9 * MINUTE);
      assert.equal(body.tpOrderId, 'tp-old');
      assert.equal(sells.length, 0);
      assert.equal(exchange.historyReads, 0, 'the history is not read before the settle time');

      await passAt(11 * MINUTE);
      assert.equal(sells.length, 1);
      assert.equal(body.tpOrderId, 'tp-new');
    });

    it('purges a saved entry and a ladder rung that never filled', async () => {
      const { position, passAt } = makeFund(name);
      const row = (orderId) => ({ orderId, price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() });
      position.pendingEntryOrders = [row('entry-gone')];
      position.pendingLadderOrders = [{ ...row('rung-gone'), ladderIndex: 0 }];

      await passAt(0);
      assert.equal(position.pendingEntryOrders.length, 1);
      assert.equal(position.pendingLadderOrders.length, 1);

      await passAt(11 * MINUTE);
      assert.deepEqual(position.pendingEntryOrders, []);
      assert.deepEqual(position.pendingLadderOrders, []);
    });

    for (const [list, label] of /** @type {const} */ ([['pendingEntryOrders', 'entry'], ['pendingLadderOrders', 'ladder rung']])) {
      for (const [feeLabel, fee] of /** @type {const} */ ([['a fee', 0.11], ['a rebate', -0.11]])) {
        it(`books a filled ${label} from the history with its own time and ${feeLabel}, and removes the row`, async () => {
          const { engine, exchange, position, sells, passAt } = makeFund(name);
          position[list] = [{ orderId: 'buy-gone', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now(), ladderIndex: 0 }];
          const time = Date.now() + MINUTE;
          exchange.trades = [{ orderId: 'buy-gone', tradeId: 'trade-1', side: 'Buy', price: 100, size: 1, fee, time }];

          await passAt(0);
          await passAt(11 * MINUTE);

          const rows = engine.getFillLedger().getFillsForOrder('buy-gone');
          assert.equal(rows.length, 1);
          assert.equal(rows[0].timestamp, time);
          assert.equal(rows[0].netFee, fee);
          assert.equal(position.celestialBodies.length, 1);
          assert.equal(position.celestialBodies[0].assetQty, 1);
          assert.ok(Math.abs(position.celestialBodies[0].costBasis - (100 + fee)) < 1e-9);
          assert.equal(sells.length, 1, 'the new body gets its take-profit');
          assert.deepEqual(position[list], []);
        });
      }
    }

    it('books only once the history covers the size already known to have filled', async () => {
      const { exchange, position, passAt } = makeFund(name);
      position.pendingEntryOrders = [{
        orderId: 'buy-gone', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now(), knownFilledSize: 1,
      }];
      const trade = (tradeId, size) => ({ orderId: 'buy-gone', tradeId, side: /** @type {const} */ ('Buy'), price: 100, size, fee: 0, time: Date.now() });
      exchange.trades = [trade('trade-1', 0.4)];

      await passAt(0);
      await passAt(11 * MINUTE);
      assert.equal(position.pendingEntryOrders.length, 1);
      assert.deepEqual(position.celestialBodies ?? [], []);

      exchange.trades = [trade('trade-1', 0.4), trade('trade-2', 0.6)];
      await passAt(22 * MINUTE);
      assert.deepEqual(position.pendingEntryOrders, []);
      assert.equal(position.celestialBodies[0].assetQty, 1);
    });

    it('judges the trades against a known size raised while they were being read', async () => {
      const { adapter, position, passAt } = makeFund(name);
      position.pendingEntryOrders = [{ orderId: 'buy-gone', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() }];
      const read = adapter.getReconciliationFills;
      adapter.getReconciliationFills = async (...args) => {
        const fills = await read(...args);
        position.pendingEntryOrders[0].knownFilledSize = 1;
        return fills;
      };

      await passAt(0);
      await passAt(11 * MINUTE);

      assert.equal(position.pendingEntryOrders.length, 1);
    });

    it('keeps the row and retries, without re-arming tracking, when booking fails', async () => {
      const { engine, exchange, position, passAt } = makeFund(name);
      const rearmed = [];
      engine._test.getOrderExecutor().restorePendingOrder = (orderId) => rearmed.push(orderId);
      position.pendingEntryOrders = [{ orderId: 'buy-gone', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() }];
      exchange.trades = [{ orderId: 'buy-gone', tradeId: 'trade-1', side: 'Buy', price: 100, size: 1, fee: 0, time: Date.now() }];
      const ledger = engine.getFillLedger();
      const failing = mock.method(ledger, 'aggregateFills', () => { throw new Error('booking failed'); });

      await passAt(0);
      await passAt(11 * MINUTE);
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 1);
      assert.deepEqual(rearmed, []);

      failing.mock.restore();
      await passAt(12 * MINUTE);
      assert.deepEqual(position.pendingEntryOrders, []);
      assert.equal(position.celestialBodies.length, 1);
    });

    it('keeps a partly sold take-profit parked, even once the history stops returning the trade', async () => {
      const { exchange, sells, addBody, passAt } = makeFund(name);
      const body = addBody();
      exchange.trades = [{ orderId: 'tp-old', tradeId: 'trade-1', price: 110, size: 0.4, fee: 0, time: Date.now() }];

      await passAt(0);
      await passAt(11 * MINUTE);
      await passAt(12 * MINUTE);
      assert.equal(exchange.historyReads, 1, 'a parked order is not re-read every pass');

      exchange.trades = [];
      await passAt(22 * MINUTE);
      assert.equal(exchange.historyReads, 2);
      assert.equal(body.tpOrderId, 'tp-old');
      assert.equal(sells.length, 0);
    });

    for (const [label, fee] of [['a fee', 0.11], ['a rebate', -0.11]]) {
      it(`books a sale found in the history with its own time and ${label}, placing no sell`, async () => {
        const { engine, exchange, position, sells, addBody, passAt } = makeFund(name);
        addBody();
        const time = Date.now() - 30 * MINUTE;
        exchange.trades = [
          { orderId: 'tp-old', tradeId: 'trade-1', price: 110, size: 1, fee: Number(fee), time },
          { orderId: 'another-order', tradeId: 'trade-2', price: 110, size: 1, fee: 0, time },
        ];

        await passAt(0);
        await passAt(11 * MINUTE);

        const rows = engine.getFillLedger().getFillsForOrder('tp-old');
        assert.equal(rows.length, 1);
        assert.equal(rows[0].timestamp, time);
        assert.equal(rows[0].netFee, fee);
        assert.equal(sells.length, 0);
        assert.deepEqual(position.celestialBodies, []);
      });
    }

    for (const history of /** @type {HistoryMode[]} */ (name === 'gemini' ? ['incomplete', 'failed'] : ['failed'])) {
      it(`keeps the take-profit and the saved row while the history read is ${history}`, async () => {
        const { exchange, position, sells, addBody, passAt, calls, resetCalls } = makeFund(name);
        const body = addBody();
        position.pendingEntryOrders = [{ orderId: 'entry-gone', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() }];
        exchange.history = history;

        await passAt(0);
        resetCalls();
        await passAt(11 * MINUTE);

        assert.equal(calls.openOrders, 1);
        assert.equal(calls.orderFills, 0);
        assert.equal(calls.reconciliationFills, 1);
        assert.ok(exchange.historyReads > 0);
        assert.equal(body.tpOrderId, 'tp-old');
        assert.equal(position.pendingEntryOrders.length, 1);
        assert.equal(sells.length, 0);
      });
    }

    it('shares one open-order snapshot and one history scan across 5 absent TPs and 5 parked orphaned entries, skipping repeat getOrderFills probes', async () => {
      const { exchange, position, sells, passAt, calls, resetCalls } = makeFund(name);
      const baseNow = Date.now();
      const HOUR = 60 * MINUTE;

      // 5 absent body TPs with older timestamps (3-7 hours ago), each partly filled so they stay parked.
      position.celestialBodies = Array.from({ length: 5 }, (_, i) => ({
        id: `body-absent-${i}`,
        tier: 'ASTEROID',
        assetQty: 1,
        costBasis: 100,
        avgPrice: 100,
        tpOrderId: `tp-absent-${i}`,
        tpPrice: 110,
        assetOnOrder: 1,
        createdAt: baseNow - (i + 3) * HOUR,
        buyOrders: [{ orderId: `buy-src-${i}`, price: 100, assetQty: 1, sizeUsdc: 100, filledAt: baseNow - (i + 3) * HOUR }],
        sourceOrderIds: [`buy-src-${i}`],
      }));
      position.totalAsset = 5;
      position.totalCostBasis = 500;

      // 5 parked orphaned entries (3 entries + 2 ladder rungs) with newer timestamps (1-2 hours ago)
      // and knownFilledSize = 1 with only 0.4 in history so they stay parked across ticks.
      position.pendingEntryOrders = Array.from({ length: 3 }, (_, i) => ({
        orderId: `entry-parked-${i}`,
        price: 100,
        assetQty: 1,
        sizeUsdc: 100,
        placedAt: baseNow - (i + 1) * 30 * MINUTE,
        knownFilledSize: 1,
      }));
      position.pendingLadderOrders = Array.from({ length: 2 }, (_, i) => ({
        orderId: `ladder-parked-${i}`,
        price: 95,
        assetQty: 1,
        sizeUsdc: 95,
        placedAt: baseNow - (i + 1) * 45 * MINUTE,
        ladderIndex: i,
        knownFilledSize: 1,
      }));

      exchange.trades = [
        ...Array.from({ length: 5 }, (_, i) => ({
          orderId: `tp-absent-${i}`, tradeId: `tp-trade-${i}`, side: /** @type {const} */ ('Sell'),
          price: 110, size: 0.4, fee: 0, time: baseNow - HOUR,
        })),
        ...Array.from({ length: 3 }, (_, i) => ({
          orderId: `entry-parked-${i}`, tradeId: `entry-trade-${i}`, side: /** @type {const} */ ('Buy'),
          price: 100, size: 0.4, fee: 0, time: baseNow - 15 * MINUTE,
        })),
        ...Array.from({ length: 2 }, (_, i) => ({
          orderId: `ladder-parked-${i}`, tradeId: `ladder-trade-${i}`, side: /** @type {const} */ ('Buy'),
          price: 95, size: 0.4, fee: 0, time: baseNow - 15 * MINUTE,
        })),
      ];

      // Tick 1: first not-found tick — 1 shared open-orders read, 10 initial getOrderFills probes, 0 history scans.
      await passAt(0);
      assert.equal(calls.openOrders, 1, 'tick 1 shares one getOpenOrders call across all 10 absent orders');
      assert.equal(calls.orderFills, 10, 'tick 1 probes getOrderFills once per newly absent order');
      assert.equal(calls.reconciliationFills, 0, 'tick 1 does not scan history before settle window');

      // Tick 2: still within settle window — 1 open-orders read, 0 repeat getOrderFills probes, 0 history scans.
      resetCalls();
      await passAt(5 * MINUTE);
      assert.equal(calls.openOrders, 1, 'tick 2 shares one getOpenOrders call');
      assert.equal(calls.orderFills, 0, 'tick 2 skips repeat getOrderFills for known not-found orders');
      assert.equal(calls.reconciliationFills, 0, 'tick 2 still waits out settle window');

      // Tick 3: past settle window — 1 open-orders read, 5 partial-TP direct re-probes (0 for parked entries), 1 shared history scan covering the oldest TP.
      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.openOrders, 1, 'tick 3 shares one getOpenOrders call');
      assert.equal(calls.orderFills, 5, 'tick 3 re-probes direct getOrderFills once per positive partial TP and skips parked entries');
      assert.equal(calls.reconciliationFills, 1, 'tick 3 runs at most one getReconciliationFills scan across all 10 orders');
      const oldestTpStart = baseNow - 7 * HOUR;
      assert.ok(calls.reconciliationStarts[0] <= oldestTpStart, 'shared scan starts at or before the oldest settled absent order');
      assert.equal(position.pendingEntryOrders.length, 3);
      assert.equal(position.pendingLadderOrders.length, 2);
      assert.equal(sells.length, 0);

      // Tick 4: within historyFills TTL & partial-TP direct backoff — 1 open-orders read, 0 getOrderFills, 0 history scans.
      resetCalls();
      await passAt(12 * MINUTE);
      assert.equal(calls.openOrders, 1, 'tick 4 shares one getOpenOrders call');
      assert.equal(calls.orderFills, 0, 'tick 4 skips getOrderFills while partial-TP backoff is active');
      assert.equal(calls.reconciliationFills, 0, 'tick 4 serves all 10 parked orders from fresh historyFills');

      // Tick 5: after historyFills TTL and 10min partial-TP backoff expire — 1 open-orders read, 5 partial-TP direct probes (backoff doubles to 20min), 1 shared history scan.
      resetCalls();
      await passAt(22 * MINUTE);
      assert.equal(calls.openOrders, 1, 'tick 5 shares one getOpenOrders call');
      assert.equal(calls.orderFills, 5, 'tick 5 re-probes partial TPs after 10min backoff and skips parked entries');
      assert.equal(calls.reconciliationFills, 1, 'tick 5 shares one fresh history scan across all 10 orders');

      // Tick 6: after historyFills TTL expires again (11min later), still inside doubled 20min partial-TP direct backoff — 0 getOrderFills.
      resetCalls();
      await passAt(33 * MINUTE);
      assert.equal(calls.openOrders, 1, 'tick 6 shares one getOpenOrders call');
      assert.equal(calls.orderFills, 0, 'tick 6 skips getOrderFills while doubled 20min partial-TP backoff is active');
      assert.equal(calls.reconciliationFills, 1, 'tick 6 shares one fresh history scan across all 10 orders');
    });

    it('issues a wider history scan when a later caller in the same pass needs an earlier lookback timestamp', async () => {
      const { engine, adapter, exchange, position, passAt, calls, resetCalls } = makeFund(name);
      const baseNow = Date.now();
      const HOUR = 60 * MINUTE;

      // Entry 1 is discovered not-found on tick 1 (placed 1 hour ago).
      position.pendingEntryOrders = [
        { orderId: 'entry-newer', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: baseNow - HOUR },
      ];
      await passAt(0);

      // Entry 2 (placed 5 hours ago) is discovered not-found 2 minutes later.
      position.pendingEntryOrders.push({
        orderId: 'entry-older', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: baseNow - 5 * HOUR,
      });
      await passAt(2 * MINUTE);

      // Both orders have fills at their respective times; the older fill is only returned when startMs reaches it.
      exchange.trades = [
        { orderId: 'entry-newer', tradeId: 'trade-newer', side: 'Buy', price: 100, size: 1, fee: 0, time: baseNow - 30 * MINUTE },
        { orderId: 'entry-older', tradeId: 'trade-older', side: 'Buy', price: 100, size: 1, fee: 0, time: baseNow - 4 * HOUR },
      ];
      const wrappedRead = adapter.getReconciliationFills;
      let firstScan = true;
      adapter.getReconciliationFills = async (productId, startMs, ...rest) => {
        const rows = await wrappedRead(productId, startMs, ...rest);
        // Simulate clock advancing past entry-older's settle window mid-pass so entry-older
        // requests an earlier lookback timestamp after entry-newer's narrower scan was cached.
        if (firstScan) {
          firstScan = false;
          elapsed = 13 * MINUTE;
        }
        return rows.filter(row => row.timestamp >= startMs);
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.openOrders, 3, 'initial shared read plus fresh open-order confirmation after awaits for each retiring entry');
      assert.equal(calls.reconciliationFills, 2, 'earlier lookback window triggers a fresh scan instead of reusing the narrower one');
      assert.ok(calls.reconciliationStarts[1] < calls.reconciliationStarts[0], 'second scan starts earlier than the first');
      assert.deepEqual(position.pendingEntryOrders, [], 'both entries book their fills without missing the older trade');
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-newer').length, 1);
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-older').length, 1);
      assert.equal(position.totalAsset, 2);
    });

    it('re-probes direct getOrderFills before purging a saved entry when history is empty at 11min', async () => {
      const { adapter, position, passAt, calls, resetCalls } = makeFund(name);
      position.pendingEntryOrders = [
        { orderId: 'entry-recover', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() },
      ];

      // Tick 1 (t=0): direct getOrderFills returns 404 -> populates notFoundSince.
      await passAt(0);
      assert.equal(calls.orderFills, 1);
      assert.equal(position.pendingEntryOrders.length, 1);

      // Before tick 2 (t=11min): direct getOrderFills recovers with valid executed fills,
      // while trade history remains empty.
      const recoveredTime = new Date(Date.now() + MINUTE).toISOString();
      adapter.getOrderFills = async (orderId) => {
        calls.orderFills++;
        assert.equal(orderId, 'entry-recover');
        return [{
          tradeId: 'direct-buy-1', orderId, productId: 'BTC-USD', side: 'BUY',
          price: 100, size: 1, sizeInQuote: 100, commission: 0, totalCommission: 0,
          rebate: 0, fee: 0, netFee: 0, feeCurrency: 'USD', liquidityIndicator: 'M',
          tradeTime: recoveredTime,
        }];
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.orderFills, 1, 're-probes direct getOrderFills before destructive purge');
      assert.equal(position.pendingEntryOrders.length, 1, 'retains saved entry when direct lookup recovers fills');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 1);
    });

    it('re-probes direct getOrderFills before auto-booking a saved entry when broad history shows a partial fill and direct recovers full fills at 11min', async () => {
      const { engine, adapter, exchange, position, passAt, calls, resetCalls } = makeFund(name);
      const placedAt = Date.now();
      position.pendingEntryOrders = [
        { orderId: 'entry-partial-recover', price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
      ];

      // Tick 1 (t=0): direct getOrderFills returns 404 -> populates notFoundSince.
      await passAt(0);
      assert.equal(calls.orderFills, 1);
      assert.equal(position.pendingEntryOrders.length, 1);

      // Before tick 2 (t=11min): broad history shows only a partial 0.4 fill,
      // while authoritative direct getOrderFills has recovered both 0.4 and 0.6 fills.
      exchange.trades = [
        { orderId: 'entry-partial-recover', tradeId: 'hist-buy-1', side: 'Buy', price: 100, size: 0.4, fee: 0, time: placedAt + MINUTE },
      ];
      const t1 = new Date(placedAt + MINUTE).toISOString();
      const t2 = new Date(placedAt + 2 * MINUTE).toISOString();
      adapter.getOrderFills = async (orderId) => {
        calls.orderFills++;
        assert.equal(orderId, 'entry-partial-recover');
        return [
          {
            tradeId: 'hist-buy-1', orderId, productId: 'BTC-USD', side: 'BUY',
            price: 100, size: 0.4, sizeInQuote: 40, commission: 0, totalCommission: 0,
            rebate: 0, fee: 0, netFee: 0, feeCurrency: 'USD', liquidityIndicator: 'M',
            tradeTime: t1,
          },
          {
            tradeId: 'direct-buy-2', orderId, productId: 'BTC-USD', side: 'BUY',
            price: 100, size: 0.6, sizeInQuote: 60, commission: 0, totalCommission: 0,
            rebate: 0, fee: 0, netFee: 0, feeCurrency: 'USD', liquidityIndicator: 'M',
            tradeTime: t2,
          },
        ];
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.orderFills, 1, 're-probes authoritative direct getOrderFills before auto-booking from history');
      assert.equal(position.pendingEntryOrders.length, 1, 'retains saved entry for Manual Trades instead of auto-retiring on partial history');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 1, 'stamps full recovered direct fill size (0.4 + 0.6)');
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-partial-recover').length, 0, 'does not auto-book partial 0.4 history fill');
      assert.equal(position.totalAsset, 0, 'does not mutate position with partial history fill');
    });

    it('conservatively holds on transient direct failure with positive partial history, then recovers full direct fills on the next tick', async () => {
      const { engine, adapter, exchange, position, passAt, calls, resetCalls } = makeFund(name);
      const placedAt = Date.now();
      position.pendingEntryOrders = [
        { orderId: 'entry-partial-retry', price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
      ];

      await passAt(0);
      exchange.trades = [
        { orderId: 'entry-partial-retry', tradeId: 'hist-retry-1', side: 'Buy', price: 100, size: 0.4, fee: 0, time: placedAt + MINUTE },
      ];
      adapter.getOrderFills = async () => {
        calls.orderFills++;
        throw new Error('transient 503');
      };

      // Tick 2 (t=11min): direct re-probe fails -> conservatively holds instead of auto-booking 0.4.
      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.orderFills, 1, 're-probes direct getOrderFills before auto-booking');
      assert.equal(position.pendingEntryOrders.length, 1, 'conservatively holds entry when direct re-probe fails');
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-partial-retry').length, 0);

      // Tick 3 (t=12min, within historyFills TTL): direct recovers full 0.4 + 0.6 -> must still probe direct, not auto-book from cached historyFills.
      const t1 = new Date(placedAt + MINUTE).toISOString();
      const t2 = new Date(placedAt + 2 * MINUTE).toISOString();
      adapter.getOrderFills = async (orderId) => {
        calls.orderFills++;
        return [
          {
            tradeId: 'hist-retry-1', orderId, productId: 'BTC-USD', side: 'BUY',
            price: 100, size: 0.4, sizeInQuote: 40, commission: 0, totalCommission: 0,
            rebate: 0, fee: 0, netFee: 0, feeCurrency: 'USD', liquidityIndicator: 'M',
            tradeTime: t1,
          },
          {
            tradeId: 'direct-retry-2', orderId, productId: 'BTC-USD', side: 'BUY',
            price: 100, size: 0.6, sizeInQuote: 60, commission: 0, totalCommission: 0,
            rebate: 0, fee: 0, netFee: 0, feeCurrency: 'USD', liquidityIndicator: 'M',
            tradeTime: t2,
          },
        ];
      };

      resetCalls();
      await passAt(12 * MINUTE);
      assert.equal(calls.orderFills, 1, 'still probes direct getOrderFills even while historyFills is fresh');
      assert.equal(position.pendingEntryOrders.length, 1, 'retains entry for Manual Trades');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 1);
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-partial-retry').length, 0);
    });

    it('refreshes open orders before auto-booking a second absent entry with positive partial history that becomes visible mid-pass', async () => {
      const { engine, adapter, exchange, position, passAt, calls, resetCalls } = makeFund(name);
      const placedAt = Date.now();
      position.pendingEntryOrders = [
        { orderId: 'entry-book-1', price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
        { orderId: 'entry-book-2', price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
      ];

      await passAt(0);
      exchange.trades = [
        { orderId: 'entry-book-1', tradeId: 't-book-1', side: 'Buy', price: 100, size: 0.4, fee: 0, time: placedAt + MINUTE },
        { orderId: 'entry-book-2', tradeId: 't-book-2', side: 'Buy', price: 100, size: 0.4, fee: 0, time: placedAt + MINUTE },
      ];
      let openOrderReads = 0;
      adapter.getOpenOrders = async () => {
        calls.openOrders++;
        openOrderReads++;
        if (openOrderReads === 1) return [];
        return [{
          orderId: 'entry-book-2', productId: 'BTC-USD', side: 'BUY', status: 'OPEN',
          price: 100, size: 1, originalSize: 1, filledSize: 0.4, createdTime: new Date(placedAt).toISOString(),
        }];
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.openOrders, 2, 'refreshes open orders before auto-booking the second entry');
      assert.deepEqual(position.pendingEntryOrders.map(row => row.orderId), ['entry-book-2'], 'retires first entry and keeps still-open second entry');
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-book-1').length, 1);
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-book-2').length, 0);
    });

    it('re-probes direct getOrderFills for a fully executed TP when history is empty at 11min, booking one ledger row and placing no replacement', async () => {
      const { engine, adapter, position, sells, addBody, passAt, calls, resetCalls } = makeFund(name);
      addBody();

      // Tick 1 (t=0): direct getOrderFills returns 404 -> populates notFoundSince.
      await passAt(0);
      assert.equal(calls.orderFills, 1);
      assert.equal(sells.length, 0);

      // Before tick 2 (t=11min): direct getOrderFills recovers with the full sell execution,
      // while trade history remains empty.
      const fillTime = Date.now() - 30 * MINUTE;
      adapter.getOrderFills = async (orderId) => {
        calls.orderFills++;
        assert.equal(orderId, 'tp-old');
        return [{
          tradeId: 'direct-tp-1', orderId, productId: 'BTC-USD', side: 'SELL',
          price: 110, size: 1, sizeInQuote: 110, commission: 0, totalCommission: 0,
          rebate: 0, fee: 0, netFee: 0, feeCurrency: 'USD', liquidityIndicator: 'M',
          tradeTime: new Date(fillTime).toISOString(),
        }];
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.orderFills, 1, 're-probes direct getOrderFills before clearing/replacing TP');
      assert.equal(engine.getFillLedger().getFillsForOrder('tp-old').length, 1, 'books one ledger row from recovered direct fill');
      assert.equal(sells.length, 0, 'places no replacement TP');
      assert.deepEqual(position.celestialBodies, []);
    });

    it('conservatively holds entry and TP when direct getOrderFills fails on empty history at 11min', async () => {
      const { adapter, position, sells, addBody, passAt, calls, resetCalls } = makeFund(name);
      const body = addBody();
      position.pendingEntryOrders = [
        { orderId: 'entry-direct-err', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() },
      ];

      await passAt(0);
      adapter.getOrderFills = async () => {
        calls.orderFills++;
        throw new Error('transient 503');
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.orderFills, 2, 're-probes direct getOrderFills for both entry and TP');
      assert.equal(position.pendingEntryOrders.length, 1, 'keeps entry when direct re-probe fails');
      assert.equal(body.tpOrderId, 'tp-old', 'keeps TP when direct re-probe fails');
      assert.equal(sells.length, 0, 'places no replacement TP when direct re-probe fails');
    });

    it('refreshes open orders before purging a second absent entry that becomes visible mid-pass', async () => {
      const { adapter, position, passAt, calls, resetCalls } = makeFund(name);
      const placedAt = Date.now();
      position.pendingEntryOrders = [
        { orderId: 'entry-first', price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
        { orderId: 'entry-second', price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
      ];

      // Tick 1 (t=0): both absent, populate notFoundSince.
      await passAt(0);
      assert.equal(position.pendingEntryOrders.length, 2);

      // Tick 2 (t=11min): first getOpenOrders returns [] (entry-first absent),
      // then entry-second becomes visible on subsequent getOpenOrders calls.
      let openOrderReads = 0;
      adapter.getOpenOrders = async () => {
        calls.openOrders++;
        openOrderReads++;
        if (openOrderReads === 1) return [];
        return [{
          orderId: 'entry-second', productId: 'BTC-USD', side: 'BUY', status: 'OPEN',
          price: 100, size: 1, originalSize: 1, filledSize: 0, createdTime: new Date(placedAt).toISOString(),
        }];
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.openOrders, 2, 'refreshes open-order snapshot before purging the second entry');
      assert.deepEqual(
        position.pendingEntryOrders.map(row => row.orderId),
        ['entry-second'],
        'purges first absent entry and keeps second entry that became visible'
      );
    });

    it('refreshes open orders before replacing a second absent body TP that becomes visible mid-pass', async () => {
      const { adapter, position, sells, passAt, calls, resetCalls } = makeFund(name);
      const createdAt = Date.now() - 60 * MINUTE;
      position.celestialBodies = [
        {
          id: 'body-1', tier: 'ASTEROID', assetQty: 1, costBasis: 100, avgPrice: 100,
          tpOrderId: 'tp-1', tpPrice: 110, assetOnOrder: 1, createdAt,
          buyOrders: [{ orderId: 'buy-1', price: 100, assetQty: 1, sizeUsdc: 100, filledAt: createdAt }],
          sourceOrderIds: ['buy-1'],
        },
        {
          id: 'body-2', tier: 'ASTEROID', assetQty: 1, costBasis: 100, avgPrice: 100,
          tpOrderId: 'tp-2', tpPrice: 110, assetOnOrder: 1, createdAt,
          buyOrders: [{ orderId: 'buy-2', price: 100, assetQty: 1, sizeUsdc: 100, filledAt: createdAt }],
          sourceOrderIds: ['buy-2'],
        },
      ];
      position.totalAsset = 2;
      position.totalCostBasis = 200;

      // Tick 1 (t=0): both absent, populate notFoundSince.
      await passAt(0);
      assert.equal(sells.length, 0);

      // Tick 2 (t=11min): first getOpenOrders returns [], subsequent calls show tp-2 open.
      let openOrderReads = 0;
      adapter.getOpenOrders = async () => {
        calls.openOrders++;
        openOrderReads++;
        if (openOrderReads === 1) return [];
        return [{
          orderId: 'tp-2', productId: 'BTC-USD', side: 'SELL', status: 'OPEN',
          price: 110, size: 1, originalSize: 1, filledSize: 0, createdTime: new Date(createdAt).toISOString(),
        }];
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.openOrders, 3, 'initial shared read plus fresh post-await open-order checks before replacing TPs');
      assert.equal(sells.length, 1, 'replaces only the truly absent TP');
      assert.equal(position.celestialBodies[0].tpOrderId, 'tp-new');
      assert.equal(position.celestialBodies[1].tpOrderId, 'tp-2', 'retains second TP that became visible');
    });

    it('refreshes open orders before replacing a second cancelled body TP that becomes visible mid-pass', async () => {
      const { adapter, position, sells, passAt, calls, resetCalls } = makeFund(name);
      const createdAt = Date.now() - 60 * MINUTE;
      position.celestialBodies = [
        {
          id: 'body-c1', tier: 'ASTEROID', assetQty: 1, costBasis: 100, avgPrice: 100,
          tpOrderId: 'tp-c1', tpPrice: 110, assetOnOrder: 1, createdAt,
          buyOrders: [{ orderId: 'buy-c1', price: 100, assetQty: 1, sizeUsdc: 100, filledAt: createdAt }],
          sourceOrderIds: ['buy-c1'],
        },
        {
          id: 'body-c2', tier: 'ASTEROID', assetQty: 1, costBasis: 100, avgPrice: 100,
          tpOrderId: 'tp-c2', tpPrice: 110, assetOnOrder: 1, createdAt,
          buyOrders: [{ orderId: 'buy-c2', price: 100, assetQty: 1, sizeUsdc: 100, filledAt: createdAt }],
          sourceOrderIds: ['buy-c2'],
        },
      ];
      position.totalAsset = 2;
      position.totalCostBasis = 200;

      adapter.getOrder = async (orderId) => ({
        orderId, productId: 'BTC-USD', status: 'CANCELLED', filledSize: 0, filledValue: 0,
        averageFilledPrice: 0, completionPercentage: 0, fee: 0, side: 'SELL',
        createdTime: new Date(createdAt).toISOString(),
      });
      let openOrderReads = 0;
      adapter.getOpenOrders = async () => {
        calls.openOrders++;
        openOrderReads++;
        if (openOrderReads === 1) return [];
        return [{
          orderId: 'tp-c2', productId: 'BTC-USD', side: 'SELL', status: 'OPEN',
          price: 110, size: 1, originalSize: 1, filledSize: 0, createdTime: new Date(createdAt).toISOString(),
        }];
      };

      resetCalls();
      await passAt(0);
      assert.equal(calls.openOrders, 2, 'refreshes open-order snapshot before replacing the second cancelled TP');
      assert.equal(sells.length, 1, 'replaces only the first cancelled TP');
      assert.equal(position.celestialBodies[0].tpOrderId, 'tp-new');
      assert.equal(position.celestialBodies[1].tpOrderId, 'tp-c2', 'retains second TP that became visible');
    });

    it('preserves durable entry high-water across contradictory empty/reduced direct fills on next tick and after restart', async () => {
      const { engine, adapter, exchange, position, passAt, restart } = makeFund(name);
      const placedAt = Date.now();
      position.pendingEntryOrders = [
        { orderId: 'entry-contradict', price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
      ];

      // t=0: direct getOrderFills 404 -> populates notFoundSince.
      await passAt(0);
      assert.equal(position.pendingEntryOrders.length, 1);

      // t=11min: broad history reports 0.4, but direct getOrderFills returns complete [].
      exchange.trades = [
        { orderId: 'entry-contradict', tradeId: 'hist-04', side: 'Buy', price: 100, size: 0.4, fee: 0, time: placedAt + MINUTE },
      ];
      /** @type {import('../src/types').OrderFill[]} */
      let directFills = [];
      adapter.getOrderFills = async () => directFills;

      await passAt(11 * MINUTE);
      assert.equal(position.pendingEntryOrders.length, 1, 'holds entry on contradictory empty direct result');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 0.4, 'persists positive high-water mark from history');
      assert.equal(engine.getFillLedger().getFillsForOrder('entry-contradict').length, 0);

      // t=12min (next tick, same process): direct still [] + open-list absent must NOT purge.
      await passAt(12 * MINUTE);
      assert.equal(position.pendingEntryOrders.length, 1, 'does not purge entry on next tick with direct []');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 0.4);

      // Contradictory reduced direct [0.2] must also hold and preserve 0.4 high-water.
      directFills = [{
        tradeId: 'direct-02', orderId: 'entry-contradict', productId: 'BTC-USD', side: 'BUY',
        price: 100, size: 0.2, sizeInQuote: 20, commission: 0, totalCommission: 0,
        rebate: 0, netFee: 0, liquidityIndicator: 'M',
        tradeTime: new Date(placedAt + MINUTE).toISOString(),
      }];
      await passAt(13 * MINUTE);
      assert.equal(position.pendingEntryOrders.length, 1, 'holds entry on reduced direct fills');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 0.4, 'does not downgrade knownFilledSize to reduced direct size');

      // After restart (fresh engine loaded from disk, empty in-memory maps):
      // direct [] and reduced [0.2] + absent open-list must STILL hold the entry.
      const restarted = restart();
      assert.equal(restarted.position.pendingEntryOrders.length, 1);
      assert.equal(restarted.position.pendingEntryOrders[0].knownFilledSize, 0.4, 'durable knownFilledSize survives restart');

      directFills = [];
      await passAt(14 * MINUTE);
      assert.equal(restarted.position.pendingEntryOrders.length, 1, 'does not purge entry after restart on direct []');
      assert.equal(restarted.position.pendingEntryOrders[0].knownFilledSize, 0.4);

      // Once direct reconciles with full 0.4 + 0.6 = 1.0, high-water advances and row stays for Manual Trades.
      directFills = [
        {
          tradeId: 'direct-04', orderId: 'entry-contradict', productId: 'BTC-USD', side: 'BUY',
          price: 100, size: 0.4, sizeInQuote: 40, commission: 0, totalCommission: 0,
          rebate: 0, netFee: 0, liquidityIndicator: 'M',
          tradeTime: new Date(placedAt + MINUTE).toISOString(),
        },
        {
          tradeId: 'direct-06', orderId: 'entry-contradict', productId: 'BTC-USD', side: 'BUY',
          price: 100, size: 0.6, sizeInQuote: 60, commission: 0, totalCommission: 0,
          rebate: 0, netFee: 0, liquidityIndicator: 'M',
          tradeTime: new Date(placedAt + 2 * MINUTE).toISOString(),
        },
      ];
      await passAt(15 * MINUTE);
      assert.equal(restarted.position.pendingEntryOrders.length, 1);
      assert.equal(restarted.position.pendingEntryOrders[0].knownFilledSize, 1);
    });

    it('preserves durable TP high-water across contradictory empty/reduced direct fills on next tick and after restart', async () => {
      const { adapter, exchange, sells, addBody, passAt, restart } = makeFund(name);
      const body = addBody();
      const fillTime = Date.now() - 30 * MINUTE;

      // t=0: direct getOrderFills 404 -> populates notFoundSince.
      await passAt(0);
      assert.equal(body.tpOrderId, 'tp-old');
      assert.equal(sells.length, 0);

      // t=11min: broad history reports full TP (1.0), but direct getOrderFills returns complete [].
      exchange.trades = [
        { orderId: 'tp-old', tradeId: 'hist-tp-1', side: 'Sell', price: 110, size: 1, fee: 0, time: fillTime },
      ];
      /** @type {import('../src/types').OrderFill[]} */
      let directFills = [];
      adapter.getOrderFills = async () => directFills;

      await passAt(11 * MINUTE);
      assert.equal(body.tpOrderId, 'tp-old', 'retains TP on contradictory empty direct result');
      assert.equal(sells.length, 0, 'does not replace TP');
      assert.deepEqual(body.knownTpFilled, { orderId: 'tp-old', filledSize: 1 }, 'persists durable TP high-water');

      // t=12min (next tick, same process): direct still [] + absent open-list must NOT replace TP.
      await passAt(12 * MINUTE);
      assert.equal(body.tpOrderId, 'tp-old', 'does not replace full TP on next tick with direct []');
      assert.equal(sells.length, 0);

      // Contradictory reduced direct [0.4] must also hold and NOT downgrade or replace TP.
      directFills = [{
        tradeId: 'direct-tp-04', orderId: 'tp-old', productId: 'BTC-USD', side: 'SELL',
        price: 110, size: 0.4, sizeInQuote: 44, commission: 0, totalCommission: 0,
        rebate: 0, netFee: 0, liquidityIndicator: 'M',
        tradeTime: new Date(fillTime).toISOString(),
      }];
      await passAt(13 * MINUTE);
      assert.equal(body.tpOrderId, 'tp-old', 'retains TP on reduced direct fills');
      assert.equal(sells.length, 0);
      assert.deepEqual(body.knownTpFilled, { orderId: 'tp-old', filledSize: 1 });

      // After restart (fresh engine loaded from disk, empty in-memory maps):
      // direct [] + absent open-list must STILL hold TP and never replace it.
      const restarted = restart();
      assert.equal(restarted.position.celestialBodies.length, 1);
      assert.deepEqual(restarted.position.celestialBodies[0].knownTpFilled, { orderId: 'tp-old', filledSize: 1 });

      directFills = [];
      await passAt(14 * MINUTE);
      assert.equal(restarted.position.celestialBodies.length, 1);
      assert.equal(restarted.position.celestialBodies[0].tpOrderId, 'tp-old', 'does not replace TP after restart on direct []');
      assert.equal(sells.length, 0);

      // Once direct recovers the full 1.0 fill, TP books cleanly with 0 replacements.
      directFills = [{
        tradeId: 'direct-tp-full', orderId: 'tp-old', productId: 'BTC-USD', side: 'SELL',
        price: 110, size: 1, sizeInQuote: 110, commission: 0, totalCommission: 0,
        rebate: 0, netFee: 0, liquidityIndicator: 'M',
        tradeTime: new Date(fillTime).toISOString(),
      }];
      await passAt(15 * MINUTE);
      assert.equal(restarted.engine.getFillLedger().getFillsForOrder('tp-old').length, 1);
      assert.deepEqual(restarted.position.celestialBodies, [], 'closes body once full TP direct fill reconciles');
      assert.equal(sells.length, 0, 'places no replacement TP');
    });

    it('persists positive entry history before an intervening OPEN response can forget it, including after restart', async () => {
      const { engine, adapter, exchange, position, passAt, restart } = makeFund(name);
      const placedAt = Date.now();
      const orderId = 'entry-open-contradiction';
      position.pendingEntryOrders = [
        { orderId, price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
      ];
      await passAt(0);
      exchange.trades = [
        { orderId, tradeId: 'entry-history', side: 'Buy', price: 100, size: 0.4, fee: 0, time: placedAt + MINUTE },
      ];
      let openReads = 0;
      adapter.getOpenOrders = async () => ++openReads === 1 ? [] : [{
        orderId, productId: 'BTC-USD', side: 'BUY', status: 'OPEN',
        price: 100, size: 1, originalSize: 1, filledSize: 0.4,
        createdTime: new Date(placedAt).toISOString(),
      }];
      await passAt(11 * MINUTE);
      assert.equal(openReads, 2, 'fresh OPEN response prevents auto-booking');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 0.4, 'history is durable before OPEN forgets the cache');
      assert.equal(engine.getFillLedger().getFillsForOrder(orderId).length, 0);

      // The next complete direct/open/history reads contradict the observed fill.
      adapter.getOpenOrders = async () => [];
      adapter.getOrderFills = async () => [];
      exchange.trades = [];
      await passAt(12 * MINUTE);
      assert.equal(position.pendingEntryOrders.length, 1, 'never purge the observed execution');
      assert.equal(position.pendingEntryOrders[0].knownFilledSize, 0.4);

      const restarted = restart();
      assert.equal(restarted.position.pendingEntryOrders[0].knownFilledSize, 0.4);
      await passAt(13 * MINUTE);
      assert.equal(restarted.position.pendingEntryOrders.length, 1);
      assert.equal(restarted.position.pendingEntryOrders[0].knownFilledSize, 0.4);
      assert.equal(restarted.engine.getFillLedger().getFillsForOrder(orderId).length, 0);
    });

    it('persists positive TP history before an intervening OPEN response can forget it, including after restart', async () => {
      const { engine, adapter, exchange, position, sells, addBody, passAt, restart } = makeFund(name);
      const body = addBody();
      const fillTime = Date.now() - 30 * MINUTE;
      const orderId = 'tp-old';
      await passAt(0);
      exchange.trades = [
        { orderId, tradeId: 'tp-history', side: 'Sell', price: 110, size: 1, fee: 0, time: fillTime },
      ];
      let openReads = 0;
      adapter.getOpenOrders = async () => ++openReads === 1 ? [] : [{
        orderId, productId: 'BTC-USD', side: 'SELL', status: 'OPEN',
        price: 110, size: 1, originalSize: 1, filledSize: 0,
        createdTime: new Date(body.createdAt).toISOString(),
      }];
      await passAt(11 * MINUTE);
      assert.equal(openReads, 2, 'fresh OPEN response prevents auto-booking');
      assert.deepEqual(body.knownTpFilled, { orderId, filledSize: 1 }, 'history is durable before OPEN forgets the cache');
      assert.equal(engine.getFillLedger().getFillsForOrder(orderId).length, 0);
      assert.equal(sells.length, 0);

      // A later empty snapshot cannot authorize a duplicate TP.
      adapter.getOpenOrders = async () => [];
      adapter.getOrderFills = async () => [];
      exchange.trades = [];
      await passAt(12 * MINUTE);
      assert.equal(position.celestialBodies[0].tpOrderId, orderId);
      assert.equal(sells.length, 0);

      const restarted = restart();
      assert.deepEqual(restarted.position.celestialBodies[0].knownTpFilled, { orderId, filledSize: 1 });
      await passAt(13 * MINUTE);
      assert.equal(restarted.position.celestialBodies[0].tpOrderId, orderId);
      assert.equal(sells.length, 0);
      assert.equal(restarted.engine.getFillLedger().getFillsForOrder(orderId).length, 0);
    });

    it('rechecks current TP identity and positive high-water after a fresh negative open-order read', async () => {
      for (const change of /** @type {const} */ (['positive', 'replaced'])) {
        const { adapter, position, sells, addBody, passAt } = makeFund(name);
        const body = addBody();
        await passAt(0);
        let openReads = 0;
        adapter.getOpenOrders = async () => {
          if (++openReads === 2) {
            // A separate fill/replacement callback runs while the fresh
            // negative proof is in flight; never clear its newer state.
            if (change === 'positive') {
              body.knownTpFilled = { orderId: 'tp-old', filledSize: 0.4 };
            } else {
              position.celestialBodies = [{ ...body, tpOrderId: 'tp-other' }];
            }
          }
          return [];
        };
        await passAt(11 * MINUTE);
        assert.equal(openReads, 2);
        assert.equal(sells.length, 0, 'stale destructive replacement is forbidden');
        assert.equal(position.celestialBodies[0].tpOrderId, change === 'positive' ? 'tp-old' : 'tp-other');
      }
    });

    it('verifies actual second open-order freshness for the same owner after direct/history awaits before purging or auto-booking a single entry', async () => {
      for (const mode of /** @type {const} */ (['purge', 'auto-book'])) {
        const { engine, adapter, exchange, position, passAt, calls, resetCalls } = makeFund(name);
        const placedAt = Date.now();
        const orderId = `entry-same-owner-${mode}`;
        position.pendingEntryOrders = [
          { orderId, price: 100, assetQty: 1, sizeUsdc: 100, placedAt },
        ];

        await passAt(0);
        if (mode === 'auto-book') {
          exchange.trades = [
            { orderId, tradeId: `t-${mode}`, side: 'Buy', price: 100, size: 0.4, fee: 0, time: placedAt + MINUTE },
          ];
        }
        let openOrderReads = 0;
        adapter.getOpenOrders = async () => {
          calls.openOrders++;
          openOrderReads++;
          // First read (before history/direct awaits) says absent; second read (after awaits) shows order open.
          if (openOrderReads === 1) return [];
          return [{
            orderId, productId: 'BTC-USD', side: 'BUY', status: 'OPEN',
            price: 100, size: 1, originalSize: 1, filledSize: mode === 'auto-book' ? 0.4 : 0,
            createdTime: new Date(placedAt).toISOString(),
          }];
        };

        resetCalls();
        await passAt(11 * MINUTE);
        assert.equal(calls.openOrders, 2, `${mode}: performs a second fresh getOpenOrders after awaits for the same owner`);
        assert.deepEqual(position.pendingEntryOrders.map(row => row.orderId), [orderId], `${mode}: keeps entry that became visible during awaits`);
        assert.equal(engine.getFillLedger().getFillsForOrder(orderId).length, 0);
      }
    });

    it('verifies actual second open-order freshness for the same owner after direct/history awaits before replacing or auto-booking a single body TP', async () => {
      for (const mode of /** @type {const} */ (['replace', 'auto-book'])) {
        const { engine, adapter, exchange, position, sells, addBody, passAt, calls, resetCalls } = makeFund(name);
        const body = addBody();
        const fillTime = Date.now() - 30 * MINUTE;

        await passAt(0);
        if (mode === 'auto-book') {
          exchange.trades = [
            { orderId: 'tp-old', tradeId: `tp-${mode}`, side: 'Sell', price: 110, size: 1, fee: 0, time: fillTime },
          ];
        }
        let openOrderReads = 0;
        adapter.getOpenOrders = async () => {
          calls.openOrders++;
          openOrderReads++;
          // First read (before history/direct awaits) says absent; second read (after awaits) shows TP open.
          if (openOrderReads === 1) return [];
          return [{
            orderId: 'tp-old', productId: 'BTC-USD', side: 'SELL', status: 'OPEN',
            price: 110, size: 1, originalSize: 1, filledSize: 0,
            createdTime: new Date(body.createdAt).toISOString(),
          }];
        };

        resetCalls();
        await passAt(11 * MINUTE);
        assert.equal(calls.openOrders, 2, `${mode}: performs a second fresh getOpenOrders after awaits for the same TP owner`);
        assert.equal(body.tpOrderId, 'tp-old', `${mode}: retains TP that became visible during awaits`);
        assert.equal(sells.length, 0, `${mode}: places no replacement TP`);
        assert.equal(position.celestialBodies.length, 1);
        assert.equal(engine.getFillLedger().getFillsForOrder('tp-old').length, 0);
      }
    });

    it('re-probes direct getOrderFills when broad history shows a partial 0.4 TP fill after direct 404 and direct recovered full 0.4 + 0.6', async () => {
      const { engine, adapter, exchange, position, sells, addBody, passAt, calls, resetCalls } = makeFund(name);
      addBody();
      const fillTime = Date.now() - 30 * MINUTE;

      // t=0: direct getOrderFills returns 404 -> populates notFoundSince.
      await passAt(0);
      assert.equal(calls.orderFills, 1);
      assert.equal(sells.length, 0);

      // t=11min: broad history only shows partial 0.4, while authoritative direct getOrderFills
      // recovered the full 0.4 + 0.6 execution.
      exchange.trades = [
        { orderId: 'tp-old', tradeId: 'hist-tp-04', side: 'Sell', price: 110, size: 0.4, fee: 0, time: fillTime },
      ];
      adapter.getOrderFills = async (orderId) => {
        calls.orderFills++;
        assert.equal(orderId, 'tp-old');
        return [
          {
            tradeId: 'hist-tp-04', orderId, productId: 'BTC-USD', side: 'SELL',
            price: 110, size: 0.4, sizeInQuote: 44, commission: 0, totalCommission: 0,
            rebate: 0, netFee: 0, liquidityIndicator: 'M',
            tradeTime: new Date(fillTime).toISOString(),
          },
          {
            tradeId: 'direct-tp-06', orderId, productId: 'BTC-USD', side: 'SELL',
            price: 110, size: 0.6, sizeInQuote: 66, commission: 0, totalCommission: 0,
            rebate: 0, netFee: 0, liquidityIndicator: 'M',
            tradeTime: new Date(fillTime + MINUTE).toISOString(),
          },
        ];
      };

      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.orderFills, 1, 're-probes authoritative direct getOrderFills for positive partial TP');
      const rows = engine.getFillLedger().getFillsForOrder('tp-old');
      assert.equal(rows.length, 2, 'books full 0.4 + 0.6 TP execution to ledger');
      assert.equal(rows.reduce((sum, row) => sum + Number(row.size), 0), 1);
      assert.deepEqual(position.celestialBodies, [], 'closes body once full TP is booked');
      assert.equal(sells.length, 0, 'places no replacement TP');
    });

    it('re-probes a parked partial 0.4 TP after bounded backoff and books full 0.4 + 0.6 once direct recovers', async () => {
      const { engine, adapter, exchange, position, sells, addBody, passAt, calls, resetCalls } = makeFund(name);
      const body = addBody();
      const fillTime = Date.now() - 30 * MINUTE;

      // t=0: direct 404.
      await passAt(0);

      // t=11min: broad history shows 0.4, direct still 404 -> parks with durable knownTpFilled = 0.4 and sets 10min backoff.
      exchange.trades = [
        { orderId: 'tp-old', tradeId: 'hist-tp-04', side: 'Sell', price: 110, size: 0.4, fee: 0, time: fillTime },
      ];
      resetCalls();
      await passAt(11 * MINUTE);
      assert.equal(calls.orderFills, 1, 'probes direct at t=11min');
      assert.equal(body.tpOrderId, 'tp-old', 'keeps TP parked when direct is still 404');
      assert.deepEqual(body.knownTpFilled, { orderId: 'tp-old', filledSize: 0.4 });
      assert.equal(sells.length, 0, 'places no replacement TP');

      // t=12min: within 10min backoff -> skips direct probe, preserves parked partial TP.
      resetCalls();
      await passAt(12 * MINUTE);
      assert.equal(calls.orderFills, 0, 'respects bounded backoff on parked partial TP');
      assert.equal(body.tpOrderId, 'tp-old');
      assert.equal(sells.length, 0);

      // t=22min: backoff elapsed and direct recovered full 0.4 + 0.6 -> re-probes and books full TP.
      adapter.getOrderFills = async (orderId) => {
        calls.orderFills++;
        return [
          {
            tradeId: 'hist-tp-04', orderId, productId: 'BTC-USD', side: 'SELL',
            price: 110, size: 0.4, sizeInQuote: 44, commission: 0, totalCommission: 0,
            rebate: 0, netFee: 0, liquidityIndicator: 'M',
            tradeTime: new Date(fillTime).toISOString(),
          },
          {
            tradeId: 'direct-tp-06', orderId, productId: 'BTC-USD', side: 'SELL',
            price: 110, size: 0.6, sizeInQuote: 66, commission: 0, totalCommission: 0,
            rebate: 0, netFee: 0, liquidityIndicator: 'M',
            tradeTime: new Date(fillTime + MINUTE).toISOString(),
          },
        ];
      };
      resetCalls();
      await passAt(22 * MINUTE);
      assert.equal(calls.orderFills, 1, 're-probes direct once bounded backoff elapses');
      const rows = engine.getFillLedger().getFillsForOrder('tp-old');
      assert.equal(rows.length, 2, 'books full 0.4 + 0.6 TP execution after backoff recovery');
      assert.deepEqual(position.celestialBodies, [], 'closes body once full TP is booked');
      assert.equal(sells.length, 0, 'places no replacement TP');
    });

    it('preserves durable partial 0.4 TP evidence across direct errors, contradictory empty/reduced results, and restart until full 0.4 + 0.6 recovers', async () => {
      const { adapter, exchange, sells, addBody, passAt, restart } = makeFund(name);
      const body = addBody();
      const fillTime = Date.now() - 30 * MINUTE;

      await passAt(0);
      exchange.trades = [
        { orderId: 'tp-old', tradeId: 'hist-tp-04', side: 'Sell', price: 110, size: 0.4, fee: 0, time: fillTime },
      ];

      // t=11min: transient direct failure -> preserves knownTpFilled = 0.4, no replacement.
      let directMode = /** @type {'error'|'empty'|'reduced'|'full'} */ ('error');
      adapter.getOrderFills = async (orderId) => {
        if (directMode === 'error') throw new Error('transient 503');
        if (directMode === 'empty') return [];
        if (directMode === 'reduced') {
          return [{
            tradeId: 'direct-tp-02', orderId, productId: 'BTC-USD', side: 'SELL',
            price: 110, size: 0.2, sizeInQuote: 22, commission: 0, totalCommission: 0,
            rebate: 0, netFee: 0, liquidityIndicator: 'M',
            tradeTime: new Date(fillTime).toISOString(),
          }];
        }
        return [
          {
            tradeId: 'hist-tp-04', orderId, productId: 'BTC-USD', side: 'SELL',
            price: 110, size: 0.4, sizeInQuote: 44, commission: 0, totalCommission: 0,
            rebate: 0, netFee: 0, liquidityIndicator: 'M',
            tradeTime: new Date(fillTime).toISOString(),
          },
          {
            tradeId: 'direct-tp-06', orderId, productId: 'BTC-USD', side: 'SELL',
            price: 110, size: 0.6, sizeInQuote: 66, commission: 0, totalCommission: 0,
            rebate: 0, netFee: 0, liquidityIndicator: 'M',
            tradeTime: new Date(fillTime + MINUTE).toISOString(),
          },
        ];
      };

      await passAt(11 * MINUTE);
      assert.equal(body.tpOrderId, 'tp-old', 'retains TP on transient direct error');
      assert.deepEqual(body.knownTpFilled, { orderId: 'tp-old', filledSize: 0.4 });
      assert.equal(sells.length, 0);

      // t=12min: contradictory empty [] direct -> retains TP and durable 0.4 high-water.
      directMode = 'empty';
      await passAt(12 * MINUTE);
      assert.equal(body.tpOrderId, 'tp-old', 'retains TP on contradictory empty direct result');
      assert.deepEqual(body.knownTpFilled, { orderId: 'tp-old', filledSize: 0.4 });
      assert.equal(sells.length, 0);

      // t=13min: contradictory reduced [0.2] direct -> retains TP and durable 0.4 high-water.
      directMode = 'reduced';
      await passAt(13 * MINUTE);
      assert.equal(body.tpOrderId, 'tp-old', 'retains TP on reduced direct fills');
      assert.deepEqual(body.knownTpFilled, { orderId: 'tp-old', filledSize: 0.4 });
      assert.equal(sells.length, 0);

      // Restart from disk: direct [] must still hold TP with 0 replacements.
      const restarted = restart();
      assert.deepEqual(restarted.position.celestialBodies[0].knownTpFilled, { orderId: 'tp-old', filledSize: 0.4 });
      directMode = 'empty';
      await passAt(14 * MINUTE);
      assert.equal(restarted.position.celestialBodies[0].tpOrderId, 'tp-old', 'does not replace partial TP after restart on direct []');
      assert.equal(sells.length, 0);

      // Direct recovers full 0.4 + 0.6 -> books full TP cleanly, closes body, 0 replacements.
      directMode = 'full';
      await passAt(15 * MINUTE);
      assert.equal(restarted.engine.getFillLedger().getFillsForOrder('tp-old').length, 2);
      assert.deepEqual(restarted.position.celestialBodies, [], 'closes body once full TP recovers');
      assert.equal(sells.length, 0, 'places no replacement TP');
    });
  });
}

describe('coinbase: direct getOrderFills stays enabled while getOpenOrders is memoized per pass', () => {
  it('shares one getOpenOrders call per pass and preserves direct getOrderFills routing to Manual Trades', async () => {
    const pair = `__testabsentcoinbase${++sequence}__`;
    const engine = createRegimeEngine('coinbase', pair, { dryRun: false, productId: 'BTC-USD' }, {});
    engines.push(engine);
    engine._test.setRunning(true);
    engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });

    const counts = { openOrders: 0, orderFills: 0, reconciliationFills: 0 };
    const notFoundErr = Object.assign(new Error('Order not found'), { orderNotFound: true });
    engine._test.setAdapter({
      getOrder: async () => { throw notFoundErr; },
      getOpenOrders: async () => { counts.openOrders++; return []; },
      getOrderFills: async (orderId) => {
        counts.orderFills++;
        if (orderId.startsWith('cb-entry-')) {
          return [{ tradeId: `t-${orderId}`, orderId, side: 'buy', price: 100, size: 1, fee: 0, tradeTime: new Date().toISOString() }];
        }
        return [];
      },
      getReconciliationFills: async () => { counts.reconciliationFills++; return []; },
    });
    engine._test.setOrderExecutor({
      capabilities: { liveReconciliation: true },
      checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
      getPendingOrdersList: () => [],
      getPendingCounts: () => ({ total: 0 }),
      getPendingEntries: () => new Map(),
      getOrderPlacedAt: () => null,
      isLadderOrder: () => false,
      restorePendingOrder: () => {},
      markSettled: () => {},
      removeBodyTracking: () => {},
      handleOrderFill: () => {},
      getPendingLadderOrders: () => [],
      cancelBodyTpOrder: async () => ({ cancelled: true }),
      placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-new' }),
    });

    const position = engine._getPositionState();
    position.pendingEntryOrders = [
      { orderId: 'cb-entry-1', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() - MINUTE },
      { orderId: 'cb-entry-2', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() - MINUTE },
    ];

    // Tick 1: 1 shared getOpenOrders, 2 direct getOrderFills, 0 history scans, entries kept for Manual Trades.
    await engine._test.reconcileTick();
    assert.equal(counts.openOrders, 1);
    assert.equal(counts.orderFills, 2);
    assert.equal(counts.reconciliationFills, 0);
    assert.equal(position.pendingEntryOrders.length, 2);
    assert.equal(position.pendingEntryOrders[0].knownFilledSize, 1);
    assert.equal(position.pendingEntryOrders[1].knownFilledSize, 1);

    // Tick 2 (past settle window): notFoundSince was never set, so direct getOrderFills still runs and history is untouched.
    counts.openOrders = 0;
    counts.orderFills = 0;
    elapsed = 11 * MINUTE;
    await engine._test.reconcileTick();
    assert.equal(counts.openOrders, 1);
    assert.equal(counts.orderFills, 2);
    assert.equal(counts.reconciliationFills, 0);
    assert.equal(position.pendingEntryOrders.length, 2);
  });
});
