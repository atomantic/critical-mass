// @ts-check
// Fixture-based tests for the Crypto.com adapter's response-mapping surface:
// balances, open orders, candles, bid/ask, product details and error-code
// translation. Mirrors the structure of gemini-adapter.test.js.
const { fetchFixture, parseFixtureJson } = require('../../helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCryptocomAdapter } = require('../../../src/adapters/cryptocom/api');
const { useVirtualClock } = require('../../virtual-clock');

let keysPath;
let originalFetch;
let adapter;

beforeEach(() => {
  keysPath = path.join(os.tmpdir(), `cryptocom-mapping-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
  originalFetch = global.fetch;
  // No-op sleep: error-path cases would otherwise wait out real 429/network retry backoff.
  adapter = createCryptocomAdapter(keysPath, { sleep: async () => {} });
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(keysPath, { force: true });
});

/**
 * Mock fetch with a fixed reply; records each call.
 * @param {any} body JSON body (stringified into text())
 * @param {{status?: number, statusText?: string}} [shape]
 */
const mockReply = (body, shape = {}) => {
  const calls = [];
  global.fetch = fetchFixture(async (url, options) => {
    calls.push({ url: String(url), body: options?.body ? parseFixtureJson(options.body) : null });
    const status = shape.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: shape.statusText ?? 'OK',
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  });
  return calls;
};

describe('Crypto.com getAccountBalance mapping', () => {
  const balances = (positions) => ({ code: 0, result: { data: [{ position_balances: positions }] } });

  it('maps quantity / max_withdrawal_balance into total / available / hold (case-insensitive instrument)', async () => {
    const calls = mockReply(balances([
      { instrument_name: 'BTC', quantity: '1.5', max_withdrawal_balance: '1.25' },
      { instrument_name: 'USDT', quantity: '1000', max_withdrawal_balance: '1000' },
    ]));
    const btc = await adapter.getAccountBalance('btc');
    assert.deepEqual(btc, { available: 1.25, hold: 0.25, total: 1.5 });
    assert.match(calls[0].url, /private\/user-balance$/);
    assert.equal(calls[0].body.method, 'private/user-balance');
    assert.equal(calls[0].body.api_key, 'test-api-key-123');
    assert.ok(calls[0].body.sig, 'private requests are signed');
  });

  it('getFeeRates reads the rates of the requested pair, not the account-wide rate', async () => {
    const calls = mockReply({ code: 0, result: {
      instrument_name: 'BTC_USD', effective_maker_rate_bps: '20.000', effective_taker_rate_bps: '40.000',
    } });
    assert.deepEqual(await adapter.getFeeRates('BTC-USD'), { makerRate: 0.002, takerRate: 0.004, tier: null });
    assert.equal(calls[0].body.method, 'private/get-instrument-fee-rate');
    assert.deepEqual(calls[0].body.params, { instrument_name: 'BTC_USD' });
    mockReply({ code: 0, result: { instrument_name: 'CRO_USD', effective_maker_rate_bps: '-0.0200000000', effective_taker_rate_bps: '4.0000' } });
    assert.deepEqual(await adapter.getFeeRates('CRO_USD'), { makerRate: 0, takerRate: 0.0004, tier: null }, 'a maker rebate counts as zero');
    mockReply({ code: 0, result: {} });
    await assert.rejects(() => adapter.getFeeRates('CRO_USD'), /Invalid account fee rate/);
  });

  it('treats a missing max_withdrawal_balance as fully available', async () => {
    for (const max_withdrawal_balance of [undefined, null, '']) {
      mockReply(balances([{ instrument_name: 'USDT', quantity: '250.5', max_withdrawal_balance }]));
      assert.deepEqual(await adapter.getAccountBalance('USDT'), { available: 250.5, hold: 0, total: 250.5 });
    }
  });

  it('preserves zero withdrawable balance when all funds are held', async () => {
    mockReply(balances([{ instrument_name: 'USDT', quantity: '250.5', max_withdrawal_balance: 0 }]));
    assert.deepEqual(await adapter.getAccountBalance('USDT'), { available: 0, hold: 250.5, total: 250.5 });
  });

  it('rejects malformed balance results as network errors', async () => {
    for (const result of [undefined, null, 42, []]) {
      mockReply({ code: 0, result });
      await assert.rejects(() => adapter.getAccountBalance('BTC'), {
        status: 'network',
        endpoint: 'private/user-balance',
      });
    }
  });

  it('clamps negative hold to zero', async () => {
    mockReply(balances([{ instrument_name: 'BTC', quantity: '1', max_withdrawal_balance: '1.2' }]));
    const bal = await adapter.getAccountBalance('BTC');
    assert.equal(bal.hold, 0);
    assert.equal(bal.available, 1.2);
    assert.equal(bal.total, 1);
  });

  it('returns zeros for an unknown currency or an empty account payload', async () => {
    mockReply(balances([{ instrument_name: 'BTC', quantity: '1' }]));
    assert.deepEqual(await adapter.getAccountBalance('ETH'), { available: 0, hold: 0, total: 0 });
    mockReply({ code: 0, result: { data: [] } });
    assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 0, hold: 0, total: 0 });
    mockReply({ code: 0, result: { data: [{}] } });
    assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 0, hold: 0, total: 0 });
  });
});

describe('Crypto.com getOpenOrders mapping', () => {
  it('maps open and partially filled orders, with remaining size', async () => {
    const calls = mockReply({
      code: 0,
      result: {
        data: [
          { order_id: '111', instrument_name: 'BTC_USDT', side: 'buy', quantity: '0.5', price: '60000', create_time: 1700000000000 },
          { order_id: 222, instrument_name: 'BTC_USDT', side: 'SELL', quantity: '1', cumulative_quantity: '0.4', price: '70000.5', create_time: 1700000001000 },
        ],
      },
    });
    const orders = await adapter.getOpenOrders('BTC-USDT');
    assert.equal(calls[0].body.params.instrument_name, 'BTC_USDT');
    assert.equal(orders.length, 2);
    assert.deepEqual(orders[0], {
      orderId: '111', productId: 'BTC_USDT', side: 'BUY', status: 'OPEN',
      size: 0.5, originalSize: 0.5, filledSize: 0, price: 60000,
      createdTime: new Date(1700000000000).toISOString(),
      clientOrderId: null,
    });
    assert.equal(orders[1].orderId, '222');
    assert.equal(orders[1].side, 'SELL');
    assert.equal(orders[1].status, 'PARTIALLY_FILLED');
    assert.equal(orders[1].filledSize, 0.4);
    assert.ok(Math.abs(orders[1].size - 0.6) < 1e-12);
    assert.equal(orders[1].price, 70000.5);
  });

  it('never yields NaN or negative sizes for malformed quantities', async () => {
    mockReply({
      code: 0,
      result: { data: [{ order_id: '1', instrument_name: 'BTC_USDT', side: 'BUY', quantity: 'N/A', price: 'x' }] },
    });
    const [order] = await adapter.getOpenOrders('BTC-USDT');
    assert.equal(order.size, 0);
    assert.equal(order.originalSize, 0);
    assert.equal(order.price, 0);
  });

  it('returns an empty list when the exchange returns an empty array', async () => {
    mockReply({ code: 0, result: { data: [] } });
    assert.deepEqual(await adapter.getOpenOrders('BTC-USDT'), []);
  });

  for (const [name, result] of Object.entries({
    'missing result': undefined,
    'null result': null,
    'missing data': {},
    'non-array data': { data: { length: 0 } },
  })) {
    it(`rejects a successful reply with ${name}`, async () => {
      mockReply({ code: 0, result });
      await assert.rejects(adapter.getOpenOrders('BTC-USDT'), {
        message: /expected result\.data to be an array/,
        status: 'network',
        endpoint: 'private/get-open-orders',
      });
    });
  }
});

describe('Crypto.com getOrderFills trade window', () => {
  it('includes a fill when the exchange clock is 60 seconds ahead', async (t) => {
    const clock = useVirtualClock(t);
    const now = Date.now();
    const createTime = now + 30_000;
    const updateTime = now + 60_000;
    const trade = {
      trade_id: 'trade-1', order_id: 'order-1', instrument_name: 'BTC_USDT', side: 'BUY',
      traded_price: '100', traded_quantity: '1', create_time: updateTime,
    };
    const windows = [];
    global.fetch = fetchFixture(async (_url, options) => {
      const { method, params } = parseFixtureJson(options.body);
      let result;
      if (method === 'private/get-order-detail') {
        result = { order_info: {
          instrument_name: 'BTC_USDT', create_time: createTime,
          update_time: updateTime, cumulative_quantity: '1',
        } };
      } else {
        assert.equal(method, 'private/get-trades');
        const start = BigInt(params.start_time) / 1_000_000n;
        const end = BigInt(params.end_time) / 1_000_000n;
        windows.push([start, end]);
        result = { data: start <= updateTime && updateTime <= end ? [trade] : [] };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, result }) };
    });

    const fills = await clock.run(adapter.getOrderFills('order-1'));
    assert.deepEqual(fills.map(fill => fill.tradeId), ['trade-1']);
    assert.deepEqual(windows, [[BigInt(createTime - 60_000), BigInt(updateTime + 60_000)]]);
  });

  const DAY_MS = 86_400_000;
  /**
   * Serve a long-lived order whose trade rows sit at the given ms offsets before update_time.
   * @param {number} spanDays
   * @param {number} cumulative
   * @param {Array<{id: string, qty: string, agoMs: number}>} rows
   */
  const mockLongOrder = (spanDays, cumulative, rows) => {
    const updateTime = Date.now();
    const createTime = updateTime - spanDays * DAY_MS;
    let tradeRequests = 0;
    global.fetch = fetchFixture(async (_url, options) => {
      const { method, params } = parseFixtureJson(options.body);
      let result;
      if (method === 'private/get-order-detail') {
        result = { order_info: {
          instrument_name: 'BTC_USDT', create_time: createTime,
          update_time: updateTime, cumulative_quantity: String(cumulative),
        } };
      } else {
        tradeRequests++;
        const start = BigInt(params.start_time) / 1_000_000n;
        const end = BigInt(params.end_time) / 1_000_000n;
        result = { data: rows
          .map(r => ({
            trade_id: r.id, order_id: 'order-1', instrument_name: 'BTC_USDT', side: 'SELL',
            traded_price: '100', traded_quantity: r.qty, create_time: updateTime - r.agoMs,
          }))
          .filter(r => start <= BigInt(r.create_time) && BigInt(r.create_time) <= end) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, result }) };
    });
    return { requests: () => tradeRequests };
  };

  it('stops after one trades request when the newest window already accounts for the order', async (t) => {
    const clock = useVirtualClock(t);
    // Built after the mock clock so the request throttle paces on virtual time.
    const adapter = createCryptocomAdapter(keysPath, { sleep: async () => {} });
    const served = mockLongOrder(90, 1, [{ id: 't1', qty: '1', agoMs: 1000 }]);
    const fills = await clock.run(adapter.getOrderFills('order-1'));
    assert.deepEqual(fills.map(fill => fill.tradeId), ['t1']);
    assert.equal(served.requests(), 1);
  });

  it('keeps walking until fills on days 1 and 40 are both found, then stops', async (t) => {
    const clock = useVirtualClock(t);
    // Built after the mock clock so the request throttle paces on virtual time.
    const adapter = createCryptocomAdapter(keysPath, { sleep: async () => {} });
    const served = mockLongOrder(90, 2, [
      { id: 'new', qty: '1', agoMs: 1000 },
      { id: 'old', qty: '1', agoMs: 40 * DAY_MS - 1000 },
    ]);
    const fills = await clock.run(adapter.getOrderFills('order-1'));
    assert.deepEqual(fills.map(fill => fill.tradeId).sort(), ['new', 'old']);
    // Window 1 is the pad + 24h bucket; the day-40 row lands in roughly the 41st bucket.
    assert.ok(served.requests() >= 40 && served.requests() <= 42, `requests: ${served.requests()}`);
  });

  it('still fails with incompleteFills when the matched sum stays short of the executed quantity', async (t) => {
    const clock = useVirtualClock(t);
    // Built after the mock clock so the request throttle paces on virtual time.
    const adapter = createCryptocomAdapter(keysPath, { sleep: async () => {} });
    mockLongOrder(10, 2, [{ id: 't1', qty: '1', agoMs: 1000 }]);
    await assert.rejects(clock.run(adapter.getOrderFills('order-1')), (/** @type {any} */ err) => {
      assert.equal(err.incompleteFills, true);
      return true;
    });
  });
});

describe('Crypto.com getCandles mapping', () => {
  it('maps t/o/h/l/c/v into numeric candles and sizes the request window', async () => {
    const calls = mockReply({
      code: 0,
      result: {
        data: [
          { t: 1700000000000, o: '100.5', h: '110', l: '99.25', c: '105', v: '12.5' },
          { t: 1700003600000, o: '105', h: '106', l: '104', c: '104.5', v: '3' },
        ],
      },
    });
    const start = 1700000000;
    const end = start + 3 * 3600;
    const candles = await adapter.getCandles('BTC-USDT', start, end, 'ONE_HOUR');
    assert.deepEqual(candles, [
      { timestamp: 1700000000000, open: 100.5, high: 110, low: 99.25, close: 105, volume: 12.5 },
      { timestamp: 1700003600000, open: 105, high: 106, low: 104, close: 104.5, volume: 3 },
    ]);
    const url = new URL(calls[0].url);
    assert.equal(url.pathname.endsWith('/public/get-candlestick'), true);
    assert.equal(url.searchParams.get('instrument_name'), 'BTC_USDT');
    assert.equal(url.searchParams.get('timeframe'), '1h');
    assert.equal(url.searchParams.get('start_ts'), String(start * 1000));
    assert.equal(url.searchParams.get('end_ts'), String(end * 1000));
    assert.equal(url.searchParams.get('count'), '3');
  });

  it('maps granularities, caps count at 300 and defaults unknown granularity to daily', async () => {
    const calls = mockReply({ code: 0, result: { data: [] } });
    assert.deepEqual(await adapter.getCandles('BTC-USDT', 0, 10_000_000, 'ONE_MINUTE'), []);
    assert.equal(new URL(calls[0].url).searchParams.get('timeframe'), '1m');
    assert.equal(new URL(calls[0].url).searchParams.get('count'), '300');
    await adapter.getCandles('BTC-USDT', 0, 86400 * 2, 'WEIRD');
    assert.equal(new URL(calls[1].url).searchParams.get('timeframe'), '1D');
    assert.equal(new URL(calls[1].url).searchParams.get('count'), '2');
  });
});

describe('Crypto.com getBidAsk and getProductIncrements mapping', () => {
  it('maps b to bid and k to ask, rejecting blanks', async () => {
    mockReply({ code: 0, result: { data: [{ i: 'BTC_USDT', b: '60000.5', k: '60001' }] } });
    assert.deepEqual(await adapter.getBidAsk('BTC-USDT'), { bid: 60000.5, ask: 60001 });
    mockReply({ code: 0, result: { data: [{ i: 'BTC_USDT' }] } });
    await assert.rejects(() => adapter.getBidAsk('BTC-USDT'), { code: 'PRICE_UNAVAILABLE' });
  });

  it('throws when the ticker for the instrument is absent', async () => {
    mockReply({ code: 0, result: { data: [{ i: 'ETH_USDT', b: '1', k: '2' }] } });
    await assert.rejects(() => adapter.getBidAsk('BTC-USDT'), { code: 'PRICE_UNAVAILABLE' });
  });

  it('maps instrument tick sizes and falls back to defaults when absent', async () => {
    global.fetch = fetchFixture(async (url) => {
      const u = String(url);
      assert.ok(u.includes('get-instruments'), 'increments never read the ticker');
      const text = { code: 0, result: { data: [{ symbol: 'BTC_USDT', qty_tick_size: 0.0001, price_tick_size: 0.5, min_quantity: 0.002 }, { symbol: 'ETH_USDT' }] } };
      return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(text) };
    });
    const btc = await adapter.getProductIncrements('BTC-USDT');
    assert.deepEqual(btc, { baseIncrement: '0.0001', quoteIncrement: '0.5', baseMinSize: '0.002' });
    const eth = await adapter.getProductIncrements('ETH-USDT');
    assert.equal(eth.baseIncrement, '0.00000001');
    assert.equal(eth.quoteIncrement, '0.01');
    assert.equal(eth.baseMinSize, '0.00001');
    await assert.rejects(() => adapter.getProductIncrements('DOGE-USDT'), /Instrument not found: DOGE_USDT/);
  });
});

describe('Crypto.com error translation', () => {
  it('turns a non-zero private reply code into an Error carrying code, endpoint and responseData', async () => {
    mockReply({ code: 10002, message: 'UNAUTHORIZED' });
    await assert.rejects(
      () => adapter.getAccountBalance('BTC'),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok('code' in err);
        assert.ok('endpoint' in err);
        assert.ok('responseData' in err);
        assert.ok('orderNotFound' in err);
        assert.equal(err.message, 'Crypto.com API error: UNAUTHORIZED (code: 10002)');
        assert.equal(err.code, 10002);
        assert.equal(err.endpoint, 'private/user-balance');
        assert.deepEqual(err.responseData, { code: 10002, message: 'UNAUTHORIZED' });
        assert.equal(err.orderNotFound, false);
        return true;
      },
    );
  });

  it('classifies rate limit envelopes from both private and public requests', async () => {
    for (const code of [42901, 10006, '42901']) {
      const responseData = { code, message: 'TOO_MANY_REQUESTS' };
      mockReply(responseData);
      await assert.rejects(() => adapter.getAccountBalance('BTC'), {
        status: 429, code, responseData, endpoint: 'private/user-balance', orderNotFound: false,
      });
      await assert.rejects(() => adapter.getBidAsk('BTC-USDT'), {
        status: 429, code, responseData, endpoint: 'public/get-tickers',
      });
    }
  });

  it('uses "Unknown error" when the reply carries no message', async () => {
    mockReply({ code: 50001 });
    await assert.rejects(() => adapter.getAccountBalance('BTC'), /Crypto\.com API error: Unknown error \(code: 50001\)/);
  });

  it('flags the not-found reject codes (316, 40401) as orderNotFound', async () => {
    for (const code of [316, 40401]) {
      mockReply({ code, message: 'NO_ORDER' });
      await assert.rejects(() => adapter.getOpenOrders('BTC-USDT'), (err) => err instanceof Error && 'code' in err && 'orderNotFound' in err && err.code === code && err.orderNotFound === true);
    }
  });

  it('preserves public exchange error messages and attaches HTTP error metadata', async () => {
    mockReply({ code: 10004, message: 'BAD_REQUEST' });
    await assert.rejects(() => adapter.getBidAsk('BTC-USDT'), /Crypto\.com API error: BAD_REQUEST \(code: 10004\)/);
    mockReply({}, { status: 500, statusText: 'Internal Server Error' });
    await assert.rejects(() => adapter.getBidAsk('BTC-USDT'), {
      message: 'Crypto.com API 500: Internal Server Error',
      status: 500,
      endpoint: 'public/get-tickers',
    });
  });

  it('carries status, code and detail from a non-2xx private response', async () => {
    mockReply({ code: 40101, message: 'rate limited' }, { status: 429, statusText: 'Too Many Requests' });
    await assert.rejects(
      () => adapter.getAccountBalance('BTC'),
      { message: 'Crypto.com API 429: Too Many Requests (rate limited)', status: 429, code: 40101, orderNotFound: false },
    );
    mockReply('not json', { status: 404, statusText: 'Not Found' });
    await assert.rejects(() => adapter.getAccountBalance('BTC'), { status: 404, orderNotFound: true });
  });
});

describe('Crypto.com transport failures', () => {
  it('classifies undecodable private and public responses as network errors', async () => {
    mockReply('<html>Bad Gateway</html>');

    for (const [request, endpoint] of /** @type {const} */ ([
      [() => adapter.getAccountBalance('USDT'), 'private/user-balance'],
      [() => adapter.getCurrentPrice('BTC-USDT'), 'public/get-tickers'],
    ])) {
      await assert.rejects(request, (err) => {
        assert.ok(err instanceof Error && 'status' in err && 'endpoint' in err);
        assert.equal(err.status, 'network');
        assert.equal(err.endpoint, endpoint);
        assert.ok(err.cause instanceof SyntaxError);
        return true;
      });
    }
  });

  it('classifies non-object private and public envelopes as network errors', async () => {
    for (const body of [null, 42, true, '"unexpected"', []]) {
      mockReply(body);
      await assert.rejects(() => adapter.getAccountBalance('USDT'), {
        status: 'network', endpoint: 'private/user-balance',
      });
      await assert.rejects(() => adapter.getCurrentPrice('BTC-USDT'), {
        status: 'network', endpoint: 'public/get-tickers',
      });
    }
  });

  it('preserves the fetch cause and endpoint for private and public requests', async () => {
    const cause = Object.assign(new Error('connection timed out'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    const failure = new TypeError('fetch failed', { cause });
    global.fetch = async () => { throw failure; };

    for (const [request, endpoint] of /** @type {const} */ ([
      [() => adapter.getAccountBalance('USDT'), 'private/user-balance'],
      [() => adapter.getCurrentPrice('BTC-USDT'), 'public/get-tickers'],
    ])) {
      await assert.rejects(request, (err) => {
        assert.ok(err instanceof Error && 'status' in err && 'endpoint' in err);
        assert.equal(err.status, 'network');
        assert.equal(err.endpoint, endpoint);
        assert.equal(err.cause, failure);
        assert.match(err.message, /fetch failed: UND_ERR_CONNECT_TIMEOUT: connection timed out$/);
        return true;
      });
    }
  });
});

describe('Crypto.com getOrderFills executed-quantity guard', () => {
  const detailOnly = (orderInfo) => {
    global.fetch = fetchFixture(async (_url, options) => {
      const { method } = parseFixtureJson(options.body);
      const result = method === 'private/get-order-detail'
        ? { order_info: { instrument_name: 'BTC_USDT', create_time: Date.now() - 1000, update_time: Date.now() - 1000, ...orderInfo } }
        : { data: [] };
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, result }) };
    });
  };

  const bad = [
    ['omits both quantity fields', {}],
    ['empty cumulative_quantity', { cumulative_quantity: '' }],
    ['null cumulative_quantity', { cumulative_quantity: null }],
    ['non-numeric cumulative_quantity', { cumulative_quantity: 'abc' }],
    ['negative cumulative_quantity', { cumulative_quantity: '-1' }],
    ['empty filled_quantity fallback', { filled_quantity: '' }],
  ];
  for (const [label, orderInfo] of bad) {
    it(`fails closed with incompleteFills when ${label}`, async (t) => {
      const clock = useVirtualClock(t);
      const adapter = createCryptocomAdapter(keysPath, { sleep: async () => {} });
      detailOnly(orderInfo);
      await assert.rejects(clock.run(adapter.getOrderFills('order-1')), { incompleteFills: true });
    });
  }

  it('resolves an empty fill set when the executed quantity is a valid zero', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createCryptocomAdapter(keysPath, { sleep: async () => {} });
    detailOnly({ cumulative_quantity: '0' });
    assert.deepEqual(await clock.run(adapter.getOrderFills('order-1')), []);
  });
});

describe('Crypto.com getOrderFills fill-scan pacing', () => {
  it('waits between incomplete scans on the injected sleep', async (t) => {
    const clock = useVirtualClock(t);
    const waits = [];
    const paced = createCryptocomAdapter(keysPath, { sleep: async (ms) => { waits.push(ms); } });
    mockReply({ code: 0, result: { order_id: 'o1', instrument_name: 'CRO_USDT', cumulative_quantity: '1', create_time: clock.now(), data: [] } });
    await assert.rejects(clock.run(paced.getOrderFills('o1')), { incompleteFills: true });
    assert.deepEqual(waits.filter(ms => ms === 750), [750, 750]);
  });
});
