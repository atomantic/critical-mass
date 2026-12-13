// @ts-check
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ORDER_STATUS, normalizeOrderStatus, isOpenStatus, isTerminalStatus } = require('../src/engine/order-status');
const { useVirtualClock } = require('./virtual-clock');
const { createCoinbaseAdapter, RECONCILIATION_MAX_PAGES } = require('../src/adapters/coinbase/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { retryBudgetsFor } = require('../src/engine/stopped-fund-order-tracker');
const { validateAdapter } = require('../src/adapters/base-adapter');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

let originalFetch;
let originalDateNow;
let tempDir;

const jsonResponse = (body) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => body,
  text: async () => JSON.stringify(body),
});

beforeEach(() => {
  originalFetch = global.fetch;
  originalDateNow = Date.now;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconciliation-contract-'));
});

afterEach(() => {
  global.fetch = originalFetch;
  Date.now = originalDateNow;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const writeKeys = (exchange) => {
  const keysPath = path.join(tempDir, `${exchange}.json`);
  if (exchange === 'coinbase') {
    const { privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
  } else {
    fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key', apiSecret: 'test-api-secret' }));
  }
  return keysPath;
};

const cases = /** @type {const} */ ([
  {
    name: 'coinbase',
    pair: 'ETH-USDC',
    create: createCoinbaseAdapter,
    response: {
      fills: [{
        trade_id: 'cb-trade', order_id: 'cb-order', side: 'BUY', price: '2000',
        size: '400', size_in_quote: true, commission: '1.25',
        trade_time: '2026-08-23T00:00:00.000Z', liquidity_indicator: 'MAKER',
      }],
      has_next: false,
    },
    expected: {
      tradeId: 'cb-trade', orderId: 'cb-order', side: 'buy', price: 2000,
      size: 0.2, quoteAmount: 400, fee: 1.25, feeCurrency: 'USDC',
      timestamp: Date.parse('2026-08-23T00:00:00.000Z'), liquidityIndicator: 'MAKER',
    },
  },
  {
    name: 'gemini',
    pair: 'ETHUSD',
    create: createGeminiAdapter,
    response: [{
      tid: 'gem-trade', order_id: 'gem-order', type: 'Sell', price: '2000', amount: '0.2',
      fee_amount: '1.50', fee_currency: 'USD', timestampms: Date.parse('2026-08-23T00:00:00.000Z'),
      is_maker: false,
    }],
    expected: {
      tradeId: 'gem-trade', orderId: 'gem-order', side: 'sell', price: 2000,
      size: 0.2, quoteAmount: 400, fee: 1.5, feeCurrency: 'USD',
      timestamp: Date.parse('2026-08-23T00:00:00.000Z'), liquidityIndicator: 'TAKER',
    },
  },
  {
    name: 'cryptocom',
    pair: 'CRO-USDT',
    create: createCryptocomAdapter,
    response: { code: 0, result: { data: [{
      trade_id: 'cdc-trade', order_id: 'cdc-order', side: 'BUY', traded_price: '0.08',
      traded_quantity: '5000', fees: '-2.5', fee_instrument_name: 'USDT',
      create_time: Date.parse('2026-08-23T00:00:00.000Z'), taker_side: 'MAKER',
    }] } },
    expected: {
      tradeId: 'cdc-trade', orderId: 'cdc-order', side: 'buy', price: 0.08,
      size: 5000, quoteAmount: 400, fee: 2.5, feeCurrency: 'USDT',
      timestamp: Date.parse('2026-08-23T00:00:00.000Z'), liquidityIndicator: 'MAKER',
    },
  },
]);

const mockCryptocomTradeReads = (now, trades) => {
  global.fetch = fetchFixture(async (_url, options) => {
    const { method } = parseFixtureJson(options.body);
    if (method === 'private/get-order-detail') {
      return jsonResponse({ code: 0, result: { order_info: {
        order_id: trades[0].order_id,
        instrument_name: 'CRO_USDT',
        cumulative_quantity: String(5000 * trades.length),
        create_time: now - 2000,
      } } });
    }
    assert.equal(method, 'private/get-trades');
    return jsonResponse({ code: 0, result: { data: trades } });
  });
};

describe('adapter fill reconciliation contract (issue #252)', () => {
  for (const testCase of cases) {
    it(`${testCase.name} returns normalized fills and reports whether order fills are durable`, async () => {
      const calls = [];
      global.fetch = fetchFixture(async (url, options = {}) => {
        calls.push({ url: String(url), options });
        return jsonResponse(testCase.response);
      });

      const adapter = testCase.create(writeKeys(testCase.name));
      assert.equal(adapter.capabilities.durableOrderFills, testCase.name === 'coinbase');

      const fills = await adapter.getReconciliationFills(testCase.pair, Date.now() - 1000);
      assert.deepEqual(fills, [testCase.expected]);
      assert.equal(calls.length, 1);

      if (testCase.name === 'coinbase') assert.match(calls[0].url, /product_id=ETH-USDC/);
      if (testCase.name === 'gemini') {
        const payload = JSON.parse(Buffer.from(calls[0].options.headers['X-GEMINI-PAYLOAD'], 'base64').toString());
        assert.equal(payload.symbol, 'ethusd');
      }
      if (testCase.name === 'cryptocom') {
        const body = JSON.parse(calls[0].options.body);
        assert.equal(body.params.instrument_name, 'CRO_USDT');
      }
    });
  }

  it('shares timestamp parsing between order fills and reconciliation fills', async (t) => {
    const now = Date.parse('2026-08-23T00:00:00Z');
    const clock = useVirtualClock(t, { now });
    const timestamp = now - 1000;
    const [, geminiCase, cryptocomCase] = cases;

    const geminiTrade = { ...geminiCase.response[0], timestampms: 'invalid', timestamp: String(timestamp / 1000) };
    global.fetch = fetchFixture(async (url) => jsonResponse(String(url).endsWith('/v1/order/status')
      ? { order_id: geminiTrade.order_id, symbol: 'ETHUSD', executed_amount: '0.2', timestampms: now - 2000 }
      : [geminiTrade]));

    const gemini = createGeminiAdapter(writeKeys('gemini'));
    const [geminiFill] = await clock.run(gemini.getOrderFills(geminiTrade.order_id));
    const [geminiReconciled] = await clock.run(gemini.getReconciliationFills(geminiCase.pair, now - 3000));
    assert.equal(Date.parse(geminiFill.tradeTime), timestamp);
    assert.equal(geminiReconciled.timestamp, timestamp);

    const cryptocomTrade = { ...cryptocomCase.response.result.data[0], instrument_name: 'CRO_USDT', create_time: String(timestamp) };
    mockCryptocomTradeReads(now, [cryptocomTrade]);
    const cryptocom = createCryptocomAdapter(writeKeys('cryptocom'));
    const [cryptocomFill] = await clock.run(cryptocom.getOrderFills(cryptocomTrade.order_id));
    const [cryptocomReconciled] = await clock.run(cryptocom.getReconciliationFills(cryptocomCase.pair, now - 3000));
    assert.equal(Date.parse(cryptocomFill.tradeTime), timestamp);
    assert.equal(cryptocomReconciled.timestamp, timestamp);
  });

  it('prefers the Crypto.com v1 maker/taker field in both fill readers', async (t) => {
    const now = Date.parse('2026-08-23T00:00:00Z');
    const clock = useVirtualClock(t, { now });
    const [, , cryptocomCase] = cases;
    const trade = {
      ...cryptocomCase.response.result.data[0], instrument_name: 'CRO_USDT', create_time: now - 1000,
    };
    mockCryptocomTradeReads(now, [
      { ...trade, taker_side: 'MAKER', liquidity_indicator: 'TAKER' },
      { ...trade, trade_id: 'legacy', taker_side: undefined, liquidity_indicator: 'MAKER' },
      { ...trade, trade_id: 'default', taker_side: undefined },
    ]);
    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));
    const orderFills = await clock.run(adapter.getOrderFills(trade.order_id));
    const reconciled = await clock.run(adapter.getReconciliationFills(cryptocomCase.pair, now - 3000));
    for (const fills of [orderFills, reconciled]) {
      assert.deepEqual(fills.map(fill => fill.liquidityIndicator), ['MAKER', 'MAKER', 'TAKER']);
      assert.ok(fills.every(fill => fill.side.toLowerCase() === 'buy'));
    }
  });

  it('coinbase stops reconciliation between pages when aborted', async () => {
    const controller = new AbortController();
    let calls = 0;
    global.fetch = fetchFixture(async () => {
      calls++;
      controller.abort();
      return jsonResponse({ fills: [], cursor: 'next', has_next: true });
    });

    const adapter = createCoinbaseAdapter(writeKeys('coinbase'));
    await assert.rejects(
      adapter.getReconciliationFills('BTC-USDC', Date.now() - 1000, { signal: controller.signal }),
      { name: 'AbortError' },
    );
    assert.equal(calls, 1);
  });

  for (const [name, create, pair] of /** @type {const} */ ([
    ['coinbase', createCoinbaseAdapter, 'BTC-USDC'],
    ['gemini', createGeminiAdapter, 'BTC-USD'],
    ['cryptocom', createCryptocomAdapter, 'CRO-USDT'],
  ])) {
    it(`${name} cancels the in-flight reconciliation request when aborted`, async () => {
      const controller = new AbortController();
      let forwarded = false;
      global.fetch = fetchFixture((_url, options) => new Promise((_, reject) => {
        setImmediate(() => {
          controller.abort();
          // Read before any timeout can fire, so only a forwarded signal counts.
          forwarded = options?.signal?.aborted === true;
          reject(controller.signal.reason);
        });
      }));
      const adapter = create(writeKeys(name));
      await assert.rejects(
        adapter.getReconciliationFills(pair, Date.now() - 1000, { signal: controller.signal }),
        { name: 'AbortError' },
      );
      assert.equal(forwarded, true);
    });
  }

  it('coalesces equivalent Coinbase fills and rejects conflicts in both readers', async () => {
    const [coinbaseCase] = cases;
    const [trade] = coinbaseCase.response.fills;
    let copy = { ...trade, commission: String(trade.commission), size: '0.2', size_in_quote: false };
    global.fetch = fetchFixture(async (url) => jsonResponse(new URL(String(url)).searchParams.has('cursor')
      ? { fills: [copy], has_next: false }
      : { fills: [trade], cursor: 'next', has_next: true }));

    const adapter = createCoinbaseAdapter(writeKeys('coinbase'));
    const readers = [
      () => adapter.getOrderFills(trade.order_id),
      () => adapter.getReconciliationFills(coinbaseCase.pair, Date.now() - 1000),
    ];
    for (const read of readers) {
      const fills = await read();
      assert.equal(fills.length, 1);
      assert.equal(fills[0].size, 0.2);
    }
    copy = { ...copy, commission: '2.50' };
    for (const read of readers) {
      await assert.rejects(read(), /Conflicting Coinbase fill data for trade cb-trade/);
    }
  });

  it('gemini stops reconciliation between pages when aborted', async (t) => {
    const clock = useVirtualClock(t);
    const controller = new AbortController();
    let calls = 0;
    global.fetch = fetchFixture(async () => {
      calls++;
      if (calls > 1) return jsonResponse([]);
      controller.abort();
      return jsonResponse(Array.from({ length: 500 }, (_, tid) => ({
        tid: String(tid), timestampms: clock.now(),
      })));
    });

    const adapter = createGeminiAdapter(writeKeys('gemini'));
    await assert.rejects(
      clock.run(adapter.getReconciliationFills('BTC-USD', clock.now() - 1000, { signal: controller.signal })),
      { name: 'AbortError' },
    );
    assert.equal(calls, 1);
  });

  it('coinbase follows more than 50 cursors without silently truncating', async () => {
    let page = 0;
    global.fetch = fetchFixture(async () => {
      page++;
      return jsonResponse({
        fills: [{
          trade_id: `trade-${page}`, order_id: `order-${page}`, side: 'BUY',
          price: '1', size: '1', commission: '0', trade_time: '2026-08-23T00:00:00Z',
        }],
        cursor: page < 51 ? `cursor-${page}` : '',
        has_next: page < 51,
      });
    });

    const adapter = createCoinbaseAdapter(writeKeys('coinbase'));
    const fills = await adapter.getReconciliationFills('BTC-USDC', Date.now() - 1000);
    assert.equal(page, 51);
    assert.equal(fills.length, 51);
  });

  it('coinbase scans up to 10000 pages by default', () => {
    assert.equal(RECONCILIATION_MAX_PAGES, 10000);
  });

  for (const hasMore of [true, false]) {
    it(`coinbase reports the page cap as ${hasMore ? 'incomplete' : 'complete when history ends there'}`, async () => {
      const maxPages = 5;
      let calls = 0;
      global.fetch = fetchFixture(async () => {
        calls++;
        return jsonResponse({
          fills: calls === 1 ? cases[0].response.fills : [],
          cursor: `cursor-${calls}`,
          has_next: calls < maxPages || (calls === maxPages && hasMore),
        });
      });

      const adapter = createCoinbaseAdapter(writeKeys('coinbase'));
      const fills = await adapter.getReconciliationFills('ETH-USDC', Date.now() - 1000, { maxPages });
      assert.equal(calls, maxPages);
      assert.equal(fills.incomplete, hasMore ? true : undefined);
      assert.deepEqual(fills, [cases[0].expected]);
    });
  }

  it('coinbase accepts a page that claims more results without supplying a cursor', async () => {
    let calls = 0;
    global.fetch = fetchFixture(async () => {
      calls++;
      return jsonResponse({
        fills: [{
          trade_id: 'cursorless-trade', order_id: 'cursorless-order', side: 'BUY',
          price: '1', size: '1', commission: '0', trade_time: '2026-08-23T00:00:00Z',
        }],
        has_next: true,
      });
    });

    const adapter = createCoinbaseAdapter(writeKeys('coinbase'));
    const fills = await adapter.getReconciliationFills('BTC-USDC', Date.now() - 1000);

    assert.equal(calls, 1);
    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, 'cursorless-trade');
    assert.equal(fills.incomplete, true, 'the early stop is reported so absence checks can refuse it');
  });

  it('coinbase rejects a repeated cursor instead of returning incomplete fills', async () => {
    let page = 0;
    global.fetch = fetchFixture(async () => {
      page++;
      return jsonResponse({
        fills: [],
        cursor: 'stuck-cursor',
        has_next: true,
      });
    });

    const adapter = createCoinbaseAdapter(writeKeys('coinbase'));
    await assert.rejects(
      adapter.getReconciliationFills('BTC-USDC', Date.now() - 1000),
      /cursor repeated/,
    );
    assert.equal(page, 2);
  });

  it('cryptocom splits saturated windows until every response is below the API cap', async (t) => {
    const now = Date.parse('2026-08-23T02:00:00.000Z');
    // The adapter paces its scan requests with real timers; run them on virtual time.
    const clock = useVirtualClock(t, { now });
    let call = 0;
    global.fetch = fetchFixture(async (_url, options = {}) => {
      call++;
      const body = parseFixtureJson(options.body);
      const spanNs = BigInt(body.params.end_time) - BigInt(body.params.start_time);
      const hourNs = 60n * 60n * 1000n * 1_000_000n;
      const data = spanNs >= hourNs
        ? Array.from({ length: 100 }, (_, index) => ({ trade_id: `saturated-${call}-${index}` }))
        : [{
          trade_id: `trade-${body.params.start_time}`, order_id: `order-${call}`, side: 'SELL',
          traded_price: '2', traded_quantity: '3', fees: '-0.25', fee_instrument_name: 'USDT',
          create_time: now, taker_side: 'TAKER',
        }];
      return jsonResponse({ code: 0, result: { data } });
    });

    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));
    const fills = await clock.run(adapter.getReconciliationFills('CRO-USDT', now - 2 * 60 * 60 * 1000));
    assert.ok(call > 2, 'the saturated range should be subdivided');
    assert.ok(fills.length > 1);
    assert.ok(fills.every(fill => fill.fee === 0.25));
  });
});

describe('adapter order status contract', () => {
  it('normalizes only known order states and keeps unknown states nonterminal', () => {
    for (const status of Object.values(ORDER_STATUS)) {
      assert.equal(normalizeOrderStatus(status.toLowerCase()), status);
    }
    assert.equal(normalizeOrderStatus('canceled'), ORDER_STATUS.CANCELLED);
    for (const raw of [undefined, null, 'FUTURE_STATUS', {}, 1]) {
      const status = normalizeOrderStatus(raw);
      assert.equal(status, ORDER_STATUS.UNKNOWN);
      assert.equal(isOpenStatus({ status }), false);
      assert.equal(isTerminalStatus({ status, completionPercentage: 100 }), false);
    }
  });

  const fixtures = {
    coinbase: {
      order: { order_id: 'matched', client_order_id: 'client-id', filled_size: '0.25', status: 'canceled' },
      detail: row => ({ order: row }), lookup: row => ({ orders: [row], has_next: false }),
      listing: row => ({ orders: [row], has_next: false }),
      placement: { success: true, success_response: { order_id: 'matched' } }, placedStatus: 'UNKNOWN',
    },
    gemini: {
      order: { order_id: 'matched', client_order_id: 'client-id', symbol: 'ethusd', executed_amount: '0.25',
        original_amount: '1', is_live: false, is_cancelled: true },
      detail: row => row, lookup: row => [row], listing: row => [row],
      placement: { order_id: 'matched', is_cancelled: true, executed_amount: '0.25' }, placedStatus: 'CANCELLED',
    },
    cryptocom: {
      order: { order_id: 'matched', client_oid: 'client-id', cumulative_quantity: '0.25', status: 'CANCELED' },
      detail: row => ({ code: 0, result: { order_info: row } }), lookup: row => ({ code: 0, result: { order_info: row } }),
      listing: row => ({ code: 0, result: { data: [row] } }),
      placement: { code: 0, result: { order_id: 'matched' } }, placedStatus: 'UNKNOWN',
    },
  };

  for (const { name, pair, create } of cases) {
    it(`${name} returns canonical statuses for detail, lookup, listing and every placement`, async (t) => {
      const clock = useVirtualClock(t);
      const fixture = fixtures[name];
      let payload;
      global.fetch = fetchFixture(async () => jsonResponse(payload));
      const adapter = create(writeKeys(name));
      adapter.getProductIncrements = async () => ({
        baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001',
      });
      adapter.getCurrentPrice = async () => 100;
      payload = fixture.detail(fixture.order);
      const detail = await clock.run(adapter.getOrder('matched'));
      payload = fixture.lookup(fixture.order);
      const lookup = await clock.run(adapter.findOrderByClientOrderId('client-id', pair));
      payload = fixture.listing(fixture.order);
      const [listed] = await clock.run(adapter.getOpenOrders(pair));
      for (const row of [detail, lookup, listed]) {
        assert.equal(row.status, ORDER_STATUS.CANCELLED);
        assert.equal(row.filledSize, 0.25);
      }
      payload = fixture.placement;
      const placements = [
        () => adapter.placeLimitBuy(pair, 1, 100),
        () => adapter.placeLimitSell(pair, 1, 100),
      ];
      for (const place of placements) {
        const placed = await clock.run(place());
        assert.equal(placed.success, true);
        assert.ok(Object.values(ORDER_STATUS).includes(placed.status));
        assert.equal(placed.status, fixture.placedStatus);
      }
    });
  }

  it('keeps the stopped-fund retry budgets: unbounded for Coinbase, 6 hours for Gemini and Crypto.com', () => {
    const SIX_HOURS = 6 * 60 * 60 * 1000;
    const budgets = Object.fromEntries(cases.map(c => [c.name, retryBudgetsFor(c.create(writeKeys(c.name)))]));
    assert.deepEqual(budgets.coinbase, { filledMs: Infinity, cancelMs: Infinity });
    assert.deepEqual(budgets.gemini, { filledMs: SIX_HOURS, cancelMs: SIX_HOURS });
    assert.deepEqual(budgets.cryptocom, { filledMs: SIX_HOURS, cancelMs: SIX_HOURS });
  });

  it('validateAdapter requires every order and market-data method on all three adapters', () => {
    const methods = [
      'loadCredentials', 'hasValidKeys', 'getAccountBalance', 'getCurrentPrice', 'getProductIncrements',
      'getBidAsk', 'placeLimitBuy', 'placeLimitSell', 'getOrder', 'findOrderByClientOrderId',
      'getOpenOrders', 'cancelOrder', 'getOrderFills', 'getReconciliationFills', 'getCandles',
    ];
    for (const c of cases) {
      const adapter = c.create(writeKeys(c.name));
      assert.doesNotThrow(() => validateAdapter(adapter, c.name));
      for (const method of methods) {
        assert.throws(() => validateAdapter({ ...adapter, [method]: undefined }, c.name), new RegExp(method));
      }
    }
  });
});
