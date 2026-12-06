// @ts-check
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

// Public market-data reads retry brief exchange errors through the shared
// requester. fetch is stubbed and sleep injected, so no test waits on backoff.

let tempDir;
let originalFetch;
let stdKeys;
let cbKeys;
let sleeps;
let calls;

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? 'OK' : 'Bad Gateway',
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const adapterOptions = () => ({ sleep: async (ms) => { sleeps.push(ms); }, random: () => 0 });

const ADAPTERS = {
  coinbase: {
    create: () => createCoinbaseAdapter(cbKeys, adapterOptions()),
    productId: 'BTC-USDC',
    ok: () => response(200, { price: '50000.5' }),
    price: 50000.5,
  },
  gemini: {
    create: () => createGeminiAdapter(stdKeys, adapterOptions()),
    productId: 'ETH-USD',
    ok: () => response(200, { last: '2500.25' }),
    price: 2500.25,
  },
  cryptocom: {
    create: () => createCryptocomAdapter(stdKeys, adapterOptions()),
    productId: 'BTC-USDT',
    ok: () => response(200, { code: 0, result: { data: [{ i: 'BTC_USDT', a: '61000.5', b: '60000' }] } }),
    price: 61000.5,
  },
};

const FAILURES = {
  '502 then 200': { fail: () => response(502, {}), delay: 1000 },
  'ECONNRESET then 200': {
    fail: () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }); },
    delay: 1000,
  },
  '429 with Retry-After then 200': { fail: () => response(429, {}, { 'retry-after': '3' }), delay: 3000 },
};

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-public-retry-'));
  originalFetch = global.fetch;
  sleeps = [];
  calls = [];
  const { privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  cbKeys = path.join(tempDir, 'coinbase.json');
  fs.writeFileSync(cbKeys, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
  stdKeys = path.join(tempDir, 'std.json');
  fs.writeFileSync(stdKeys, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('public getCurrentPrice retries', () => {
  for (const [name, spec] of Object.entries(ADAPTERS)) {
    for (const [failName, failure] of Object.entries(FAILURES)) {
      it(`${name}: ${failName}`, async () => {
        global.fetch = fetchFixture(async (url) => {
          calls.push(String(url));
          if (calls.length === 1) return failure.fail();
          return spec.ok();
        });
        assert.equal(await spec.create().getCurrentPrice(spec.productId), spec.price);
        assert.equal(calls.length, 2);
        assert.deepEqual(sleeps, [failure.delay]);
      });
    }
  }
});

describe('public read failure modes', () => {
  const abortError = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

  for (const [name, endpoint] of [['gemini', '/v1/pubticker/ethusd'], ['cryptocom', 'public/get-tickers']]) {
    it(`${name}: a deadline abort is not retried`, async () => {
      global.fetch = async () => { calls.push('x'); throw abortError(); };
      const spec = ADAPTERS[name];
      await assert.rejects(
        () => spec.create().getCurrentPrice(spec.productId),
        { message: `${name === 'gemini' ? 'Gemini' : 'Crypto.com'} public request timed out for ${endpoint}`, status: 'network', endpoint },
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(sleeps, []);
    });
  }

  it('gemini: retries are bounded and the last HTTP error is thrown', async () => {
    global.fetch = fetchFixture(async () => { calls.push('x'); return response(502, {}); });
    await assert.rejects(
      () => ADAPTERS.gemini.create().getCurrentPrice('ETH-USD'),
      { message: 'Gemini API 502: Bad Gateway', status: 502, endpoint: '/v1/pubticker/ethusd' },
    );
    assert.equal(calls.length, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
  });

  for (const code of [42901, 10006]) {
    it(`cryptocom: persistent envelope code ${code} is retried then rejects with status 429`, async () => {
      global.fetch = fetchFixture(async () => { calls.push('x'); return response(200, { code, message: 'rate limited' }); });
      await assert.rejects(
        () => ADAPTERS.cryptocom.create().getCurrentPrice('BTC-USDT'),
        { status: 429, code, endpoint: 'public/get-tickers' },
      );
      assert.equal(calls.length, 3);
      assert.equal(sleeps.length, 2);
    });
  }

  it('cryptocom: a malformed envelope keeps the public-request wording', async () => {
    global.fetch = fetchFixture(async () => response(200, [1]));
    await assert.rejects(
      () => ADAPTERS.cryptocom.create().getCurrentPrice('BTC-USDT'),
      { message: 'Crypto.com public request failed for public/get-tickers: Malformed response envelope', status: 'network' },
    );
  });

  it('gemini public reads never wait on the private throttle', async () => {
    global.fetch = fetchFixture(async () => response(200, { last: '1' }));
    const gemini = ADAPTERS.gemini.create();
    await Promise.all([1, 2, 3, 4, 5].map(() => gemini.getCurrentPrice('ETH-USD')));
    assert.deepEqual(sleeps, []);
  });
});
