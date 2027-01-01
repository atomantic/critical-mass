// @ts-check
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createIncrementsCache } = require('../src/adapters/increments-cache');
const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

// Static instrument increments are cached per product for an hour, with
// in-flight deduplication. Limit placement must read only those increments:
// a failing public ticker must never block a limit buy or take-profit sell.

let tempDir;
let originalFetch;

const okJson = (body) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const badGateway = () => ({
  ok: false,
  status: 502,
  statusText: 'Bad Gateway',
  json: async () => ({ message: 'bad gateway' }),
  text: async () => 'bad gateway',
});

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'increments-cache-'));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const writeKeys = () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const cbKeys = path.join(tempDir, 'coinbase.json');
  fs.writeFileSync(cbKeys, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
  const stdKeys = path.join(tempDir, 'std.json');
  fs.writeFileSync(stdKeys, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
  return { cbKeys, stdKeys };
};

describe('createIncrementsCache', () => {
  it('reuses a loaded value until the TTL expires', async () => {
    let clock = 1000;
    const cached = createIncrementsCache({ ttlMs: 100, now: () => clock });
    let loads = 0;
    const load = async () => ({ loads: ++loads });

    assert.deepEqual(await cached('BTC-USD', load), { loads: 1 });
    clock += 99;
    assert.deepEqual(await cached('BTC-USD', load), { loads: 1 });
    clock += 1;
    assert.deepEqual(await cached('BTC-USD', load), { loads: 2 });
  });

  it('shares one in-flight load between concurrent callers', async () => {
    const cached = createIncrementsCache();
    let loads = 0;
    /** @type {PromiseWithResolvers<void>} */
    const { promise: gate, resolve: release } = Promise.withResolvers();
    const load = async () => { loads += 1; await gate; return { v: 1 }; };

    const first = cached('ETH-USD', load);
    const second = cached('ETH-USD', load);
    release();
    assert.deepEqual(await Promise.all([first, second]), [{ v: 1 }, { v: 1 }]);
    assert.equal(loads, 1);
  });

  it('evicts a failed load so the next call retries', async () => {
    const cached = createIncrementsCache();
    let attempts = 0;
    const load = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient');
      return { ok: true };
    };

    await assert.rejects(() => cached('SOL-USD', load), /transient/);
    assert.deepEqual(await cached('SOL-USD', load), { ok: true });
    assert.equal(attempts, 2);
  });

  it('keeps products separate and returns frozen values', async () => {
    const cached = createIncrementsCache();
    const a = await cached('BTC-USD', async () => ({ baseIncrement: '0.001' }));
    const b = await cached('ETH-USD', async () => ({ baseIncrement: '0.01' }));
    assert.equal(a.baseIncrement, '0.001');
    assert.equal(b.baseIncrement, '0.01');
    assert.equal(Object.isFrozen(a), true, 'shared cached values must not be mutable by callers');
  });
});

describe('Coinbase limit placement increments', () => {
  const productBody = {
    base_increment: '0.00000001', quote_increment: '0.01', base_min_size: '0.00001', quote_min_size: '1', price: '50000',
  };

  it('fetches the product once across a ladder of limit orders and never reads the ticker separately', async () => {
    const { cbKeys } = writeKeys();
    const adapter = createCoinbaseAdapter(cbKeys);
    const calls = [];
    global.fetch = fetchFixture(async (url, init) => {
      const u = String(url);
      calls.push(`${init?.method || 'GET'} ${u}`);
      if (u.includes('/api/v3/brokerage/products/')) return okJson(productBody);
      if (u.includes('/api/v3/brokerage/orders')) return okJson({ success: true, success_response: { order_id: `cb-${calls.length}` } });
      throw new Error(`unexpected ${u}`);
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await adapter.placeLimitBuy('BTC-USDC', 0.01, 50000);
      assert.equal(res.success, true);
    }

    const productGets = calls.filter((c) => c.startsWith('GET ') && c.includes('/products/'));
    const orderPosts = calls.filter((c) => c.startsWith('POST '));
    assert.equal(productGets.length, 1, 'increments fetched once per TTL window');
    assert.equal(orderPosts.length, 5);
  });
});

describe('Gemini limit placement resilience', () => {
  const symbolDetails = { tick_size: 0.0001, quote_increment: 0.01, min_order_size: '0.001' };

  it('places limit buys and sells with the public ticker down (zero ticker calls)', async () => {
    const adapter = createGeminiAdapter(writeKeys().stdKeys);
    const tickerCalls = [];
    let detailsCalls = 0;
    global.fetch = fetchFixture(async (url) => {
      const u = String(url);
      if (u.includes('/v1/symbols/details/')) { detailsCalls += 1; return okJson(symbolDetails); }
      if (u.includes('/v1/pubticker/')) { tickerCalls.push(u); return badGateway(); }
      if (u.includes('/v1/order/new')) return okJson({ order_id: '777', is_cancelled: false, executed_amount: '0' });
      throw new Error(`unexpected ${u}`);
    });

    const buy = await adapter.placeLimitBuy('ETH-USD', 0.5, 2500);
    const sell = await adapter.placeLimitSell('ETH-USD', 0.5, 2600);
    assert.equal(buy.success, true);
    assert.equal(sell.success, true);
    assert.equal(detailsCalls, 1, 'symbol details fetched once and reused');
    assert.deepEqual(tickerCalls, [], 'limit placement never calls the public ticker');
  });
});

describe('Crypto.com limit placement resilience', () => {
  const instruments = { code: 0, result: { data: [{ symbol: 'BTC_USDT', qty_tick_size: '0.0001', price_tick_size: '0.1', min_quantity: '0.001' }] } };

  it('ladders five limit buys with one catalog fetch and zero ticker calls, even when the ticker fails', async () => {
    const adapter = createCryptocomAdapter(writeKeys().stdKeys);
    const calls = [];
    global.fetch = fetchFixture(async (url) => {
      const u = String(url);
      if (u.includes('public/get-instruments')) { calls.push('instruments'); return okJson(instruments); }
      if (u.includes('public/get-tickers')) { calls.push('ticker'); return badGateway(); }
      if (u.includes('private/create-order')) { calls.push('order'); return okJson({ code: 0, result: { order_id: '42' } }); }
      throw new Error(`unexpected ${u}`);
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await adapter.placeLimitBuy('BTC-USDT', 0.01, 60000);
      assert.equal(res.success, true);
    }

    assert.equal(calls.filter((c) => c === 'instruments').length, 1);
    assert.equal(calls.filter((c) => c === 'order').length, 5);
    assert.equal(calls.filter((c) => c === 'ticker').length, 0);
  });
});

describe('malformed product increments are not cached', () => {
  const cases = [
    {
      name: 'coinbase',
      create: () => createCoinbaseAdapter(writeKeys().cbKeys),
      bad: [{}, { base_increment: '0.001', quote_increment: '0' }, { base_increment: 'x', quote_increment: '0.01' }],
      good: { base_increment: '0.001', quote_increment: '0.01', base_min_size: '0.001' },
      expected: { baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001' },
    },
    {
      name: 'gemini',
      create: () => createGeminiAdapter(writeKeys().stdKeys),
      bad: [{}, { result: 'error', tick_size: 0.001, quote_increment: 0.01 }, { tick_size: 0.001 }],
      good: { tick_size: 1e-8, quote_increment: 0.01, min_order_size: '0.001' },
      expected: { baseIncrement: '1e-8', quoteIncrement: '0.01', baseMinSize: '0.001' },
    },
    {
      name: 'cryptocom',
      create: () => createCryptocomAdapter(writeKeys().stdKeys),
      bad: [{ code: 0 }, { code: 0, result: { data: [{ symbol: 'BTC_USDT', qty_tick_size: '0.001' }] } }],
      good: { code: 0, result: { data: [{ symbol: 'BTC_USDT', qty_tick_size: '0.001', price_tick_size: '0.1' }] } },
      expected: { baseIncrement: '0.001', quoteIncrement: '0.1', baseMinSize: '0.00001' },
    },
  ];

  for (const { name, create, bad, good, expected } of cases) {
    it(`${name} rejects each malformed payload and retries on the next call`, async () => {
      const adapter = create();
      const bodies = [...bad, good];
      global.fetch = fetchFixture(async () => okJson(bodies.shift()));

      for (let i = 0; i < bad.length; i += 1) {
        await assert.rejects(() => adapter.getProductIncrements('BTC-USDT'));
      }
      assert.deepEqual(await adapter.getProductIncrements('BTC-USDT'), expected);
      assert.equal(bodies.length, 0);
    });
  }
});
