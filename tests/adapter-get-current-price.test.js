// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

// getCurrentPrice feeds safety gates (DCA maxBuyPrice, post-only sell
// adjustment) whose comparisons are false for NaN/0, so a blank ticker must
// throw rather than return a value that silently bypasses them.

let tempDir;
let originalFetch;
let coinbase;
let gemini;
let cryptocom;

const okJson = (body) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => body,
  text: async () => JSON.stringify(body),
});

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-price-'));
  originalFetch = global.fetch;

  const { privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const cbKeys = path.join(tempDir, 'coinbase.json');
  fs.writeFileSync(cbKeys, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
  const stdKeys = path.join(tempDir, 'std.json');
  fs.writeFileSync(stdKeys, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));

  coinbase = createCoinbaseAdapter(cbKeys);
  gemini = createGeminiAdapter(stdKeys);
  cryptocom = createCryptocomAdapter(stdKeys);
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Coinbase getCurrentPrice', () => {
  it('returns a valid price', async () => {
    global.fetch = async () => okJson({ price: '50000.5' });
    assert.equal(await coinbase.getCurrentPrice('BTC-USDC'), 50000.5);
  });

  for (const [label, body] of [['empty payload', {}], ['blank price', { price: '' }], ['zero price', { price: '0' }], ['negative price', { price: '-1' }], ['null payload', null]]) {
    it(`throws on ${label}`, async () => {
      global.fetch = async () => okJson(body);
      await assert.rejects(() => coinbase.getCurrentPrice('BTC-USDC'), { code: 'PRICE_UNAVAILABLE', message: /^Price temporarily unavailable from coinbase for BTC-USDC/ });
    });
  }
});

describe('Gemini getCurrentPrice', () => {
  it('returns a valid price', async () => {
    global.fetch = async () => okJson({ last: '2500.25' });
    assert.equal(await gemini.getCurrentPrice('ETH-USD'), 2500.25);
  });

  for (const [label, body] of [['empty payload', {}], ['blank last', { last: '' }], ['zero last', { last: '0.00' }], ['non-numeric last', { last: 'n/a' }]]) {
    it(`throws on ${label}`, async () => {
      global.fetch = async () => okJson(body);
      await assert.rejects(() => gemini.getCurrentPrice('ETH-USD'), { code: 'PRICE_UNAVAILABLE', message: /^Price temporarily unavailable from gemini for ETH-USD/ });
    });
  }
});

describe('Crypto.com getCurrentPrice', () => {
  const tickers = (t) => okJson({ code: 0, result: { data: [{ i: 'BTC_USDT', ...t }] } });

  it('returns the last price, falling back to bid when blank', async () => {
    global.fetch = async () => tickers({ a: '61000.5', b: '60000' });
    assert.equal(await cryptocom.getCurrentPrice('BTC-USDT'), 61000.5);
    global.fetch = async () => tickers({ b: '60000' });
    assert.equal(await cryptocom.getCurrentPrice('BTC-USDT'), 60000);
  });

  for (const [label, t] of [['no price fields', {}], ['blank price fields', { a: '', b: '' }], ['zero price', { a: '0', b: '0' }]]) {
    it(`throws on ${label} instead of returning 0`, async () => {
      global.fetch = async () => tickers(t);
      await assert.rejects(() => cryptocom.getCurrentPrice('BTC-USDT'), { code: 'PRICE_UNAVAILABLE', message: /^Price temporarily unavailable from cryptocom for BTC-USDT/ });
    });
  }
});

// getProductIncrements is the one product-metadata method: it never reads the
// ticker, so a failing ticker cannot block rounding. The one caller that prices
// off the ticker, placeMarketBuy, reads increments and then the price (the same
// two endpoints, in that order) and must refuse with PRICE_UNAVAILABLE without
// touching the order endpoint.
describe('getProductIncrements shape and market buys', () => {
  const adapters = {
    coinbase: {
      productId: 'BTC-USDC',
      expected: { baseIncrement: '0.00000001', quoteIncrement: '0.01', baseMinSize: '0.00000001' },
      // Coinbase's product payload also carries quote_min_size and a price; neither may leak out.
      route: () => async () => okJson({
        base_increment: '0.00000001', quote_increment: '0.01', base_min_size: '0.00000001', quote_min_size: '1', price: '50000',
      }),
    },
    gemini: {
      productId: 'ETH-USD',
      expected: { baseIncrement: '0.0001', quoteIncrement: '0.01', baseMinSize: '0.001' },
      route: (ticker, calls = []) => async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/v1/symbols/details/')) return okJson({ tick_size: 0.0001, quote_increment: 0.01, min_order_size: '0.001' });
        if (u.includes('/v1/pubticker/')) return okJson(ticker);
        if (u.includes('/v1/order/new')) return okJson({ order_id: '1', executed_amount: '0', original_amount: '0.04', is_cancelled: true });
        throw new Error(`unexpected endpoint ${u}`);
      },
      usable: { last: '2500.25' },
      unusable: [['blank last', { last: '' }], ['zero last', { last: '0.00' }]],
    },
    cryptocom: {
      productId: 'BTC-USDT',
      expected: { baseIncrement: '0.0001', quoteIncrement: '0.1', baseMinSize: '0.001' },
      route: (ticker, calls = []) => async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('public/get-instruments')) {
          return okJson({ code: 0, result: { data: [{ symbol: 'BTC_USDT', qty_tick_size: '0.0001', price_tick_size: '0.1', min_quantity: '0.001' }] } });
        }
        if (u.includes('public/get-tickers')) return okJson({ code: 0, result: { data: [{ i: 'BTC_USDT', ...ticker }] } });
        if (u.includes('private/create-order')) return okJson({ code: 0, result: { order_id: '1' } });
        throw new Error(`unexpected endpoint ${u}`);
      },
      usable: { a: '61000.5' },
      unusable: [['no price fields', {}], ['zero price', { a: '0', b: '0' }]],
    },
  };
  const byName = () => ({ coinbase, gemini, cryptocom });

  for (const [name, spec] of Object.entries(adapters)) {
    it(`${name} returns exactly {baseIncrement, quoteIncrement, baseMinSize} and no longer defines getProductDetails`, async () => {
      const adapter = byName()[name];
      global.fetch = spec.route({ last: '1', a: '1' });
      assert.deepEqual(await adapter.getProductIncrements(spec.productId), spec.expected);
      assert.equal(adapter.getProductDetails, undefined);
    });
  }

  for (const name of ['gemini', 'cryptocom']) {
    const spec = adapters[name];

    it(`${name} getProductIncrements never reads the ticker, so a failing ticker cannot block it`, async () => {
      const calls = [];
      const inner = spec.route(spec.usable, calls);
      global.fetch = async (url) => {
        if (String(url).includes('pubticker') || String(url).includes('get-tickers')) throw new Error('ticker 503');
        return inner(url);
      };
      assert.deepEqual(await byName()[name].getProductIncrements(spec.productId), spec.expected);
      assert.equal(calls.length, 1, 'only the instrument endpoint is requested');
    });

    it(`${name} placeMarketBuy requests the increments then the ticker, then the order`, async () => {
      const calls = [];
      global.fetch = spec.route(spec.usable, calls);
      await byName()[name].placeMarketBuy(spec.productId, 100);
      const order = (u) => (name === 'gemini'
        ? ['/v1/symbols/details/', '/v1/pubticker/', '/v1/order/new']
        : ['public/get-instruments', 'public/get-tickers', 'private/create-order']).findIndex((needle) => u.includes(needle));
      assert.deepEqual(calls.map(order), [0, 1, 2]);
    });

    for (const [label, ticker] of spec.unusable) {
      it(`${name} placeMarketBuy throws PRICE_UNAVAILABLE on ${label} without sending an order`, async () => {
        const calls = [];
        global.fetch = spec.route(ticker, calls);
        await assert.rejects(() => byName()[name].placeMarketBuy(spec.productId, 100), { code: 'PRICE_UNAVAILABLE' });
        assert.ok(!calls.some((u) => u.includes('order/new') || u.includes('create-order')), 'no order may be sent without a price');
      });
    }
  }
});
