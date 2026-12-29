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

  const sells = [];
  const engine = createRegimeEngine(name, pair, { dryRun: false, productId: 'BTC-USD' }, {});
  engines.push(engine);
  engine._test.setRunning(true);
  engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
  engine._test.setAdapter(adapter);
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
    placeBodyTpOrder: async (...args) => { sells.push(args); return { success: true, orderId: 'tp-new' }; },
  });

  const position = engine._getPositionState();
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
    await engine._test.reconcileTick();
  };
  return { engine, adapter, exchange, position, sells, addBody, passAt };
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
        const { exchange, position, sells, addBody, passAt } = makeFund(name);
        const body = addBody();
        position.pendingEntryOrders = [{ orderId: 'entry-gone', price: 100, assetQty: 1, sizeUsdc: 100, placedAt: Date.now() }];
        exchange.history = history;

        await passAt(0);
        await passAt(11 * MINUTE);

        assert.ok(exchange.historyReads > 0);
        assert.equal(body.tpOrderId, 'tp-old');
        assert.equal(position.pendingEntryOrders.length, 1);
        assert.equal(sells.length, 0);
      });
    }
  });
}
