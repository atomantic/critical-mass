// @ts-check
// Issue #3163: the adapters throw definite rejections instead of returning
// them. Drives the real adapters, executor and health wrapper over a stubbed
// fetch: a definite rejection pauses entries, anything else is rethrown.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createIsolatedDataDir } = require('./test-data-dir');
require('./virtual-clock').skipRealDelays();
const isolated = createIsolatedDataDir('cm-entry-thrown-rejection');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { instrumentAdapterForHealth, isDefiniteRejectionError } = require('../src/engine/health-monitor');

const originalFetch = global.fetch;
const cleanups = [];
let keysPath = '';
before(() => {
  keysPath = path.join(isolated.root, 'test-keys.json');
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'k', apiSecret: 's' }));
});
after(() => {
  global.fetch = originalFetch;
  for (const cleanup of cleanups) cleanup();
  isolated.cleanup();
});

let seq = 0;
/** @param {{exchange?: 'cryptocom'|'gemini', respond: () => Response}} options */
const make = ({ exchange = 'cryptocom', respond }) => {
  const pair = `T3163X${++seq}-USD`;
  const eng = createRegimeEngine(exchange, pair, { dryRun: false, productId: 'BTC-USD' }, {});
  const health = eng._test.healthMonitor;
  const raw = exchange === 'gemini' ? createGeminiAdapter(keysPath) : createCryptocomAdapter(keysPath);
  const posts = { count: 0 };
  global.fetch = async (input) => {
    const url = String(input);
    if (!url.includes('create-order') && !url.includes('/v1/order/new')) throw new Error(`unexpected request ${url}`);
    posts.count++;
    return respond();
  };
  raw.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.01' });
  raw.getAccountBalance = async () => ({ available: 1000, hold: 0, total: 1000 });
  raw.getBidAsk = async () => ({ bid: 99.99, ask: 100.01 });
  const adapter = instrumentAdapterForHealth(raw, health);
  eng._test.setAdapter(adapter);
  Object.assign(eng._getConfig(), {
    entryMode: 'reactive', ladderAutoSwitch: false, macroEnabled: false, maxUsdcDeployed: 1000, depositedCapital: 1000,
    baseSizeUsdc: 50, minOrderSizeUsdc: 5, maxAssetExposure: 0, maxCycleBuys: 100, minIntervalMs: 0, maxIntervalMs: 0, maxOpenOrders: 50,
  });
  const executor = createOrderExecutor(exchange, eng._getConfig(), adapter, 'BTC-USD', {}, pair);
  eng._test.setOrderExecutor(executor);
  Object.assign(eng._getMarketState(), { lastPrice: 100, bid: 99.99, ask: 100.01, atr1m: 0.5 });
  Object.assign(eng._test.getHealth(), { mode: 'ACTIVE', reason: null });
  eng._test.setRunning(true);
  cleanups.push(() => { executor.clearTimers(); eng._test.clearTimers(); });
  return { eng, posts, evaluate: () => eng._test.evaluateEntryTrigger(), rejectedUntil: () => eng.getStatus().entryGate.rejectedUntil };
};
const json = (status, body) => () => new Response(JSON.stringify(body), { status });

describe('a thrown definite rejection pauses entries (#3163)', () => {
  for (const [label, respond] of /** @type {const} */ ([
    ['HTTP 400 code 415', json(400, { code: 415, message: 'INSTRUMENT_NOT_TRADABLE' })],
    ['an error code in an HTTP 200 envelope', json(200, { code: 415, message: 'INSTRUMENT_NOT_TRADABLE' })],
    // Thrown today; returned as a plain rejection once the executor converts it.
    ['a post-only rejection', json(400, { code: 43005, message: 'POST_ONLY_REJ' })],
  ])) {
    it(`Crypto.com: ${label}`, async () => {
      const { posts, evaluate, rejectedUntil } = make({ respond });
      await evaluate();
      const sent = posts.count;
      assert.ok(sent >= 1);
      for (let i = 0; i < 9; i++) await evaluate();
      assert.equal(posts.count, sent);
      assert.ok(rejectedUntil() > Date.now());
    });
  }

  it('Gemini: HTTP 400 on a market that takes no orders', async () => {
    const { posts, evaluate, rejectedUntil } = make({ exchange: 'gemini', respond: json(400, { result: 'error', reason: 'MarketNotOpen', message: 'Market is not open' }) });
    for (let i = 0; i < 10; i++) await evaluate();
    assert.equal(posts.count, 1);
    assert.ok(rejectedUntil() > Date.now());
  });

  it('keeps the insufficient-funds pause for a thrown insufficient-balance rejection', async () => {
    const { eng, evaluate, rejectedUntil } = make({ respond: json(200, { code: 306, message: 'INSUFFICIENT_AVAILABLE_BALANCE' }) });
    await evaluate();
    assert.equal(rejectedUntil(), null);
    assert.ok(eng.getStatus().entryGate.insufficientFundsUntil > Date.now());
  });
});

describe('other thrown errors are rethrown and start no pause (#3163)', () => {
  for (const [label, respond, mode] of /** @type {const} */ ([
    ['an auth denial', json(401, { code: 40101, message: 'UNAUTHORIZED' }), 'AUTH_DENIED'],
    ['an IP denial in an HTTP 400', json(400, { code: 40103, message: 'IP_ILLEGAL' }), 'AUTH_DENIED'],
    ['a rate limit', json(429, { code: 42901, message: 'TOO_MANY_REQUESTS' }), 'ACTIVE'],
    ['a rate limit in an HTTP 400', json(400, { code: 42901, message: 'TOO_MANY_REQUESTS' }), 'ACTIVE'],
    ['a rate limit in an HTTP 200 envelope', json(200, { code: 10006, message: 'TOO_MANY_REQUESTS' }), 'ACTIVE'],
  ])) {
    it(`Crypto.com: ${label}`, async () => {
      const { eng, evaluate, rejectedUntil } = make({ respond });
      await assert.rejects(evaluate());
      assert.equal(rejectedUntil(), null);
      assert.equal(eng._test.getHealth().mode, mode);
    });
  }

  it('counts only an answer from the exchange as a definite rejection', () => {
    const error = (fields) => Object.assign(new Error('x'), fields);
    assert.equal(isDefiniteRejectionError(error({ status: 400 })), true);
    for (const fields of [
      {}, { status: 'network' }, { status: 'unknown', unknownOutcome: true }, { status: 408 }, { status: 503 },
      { code: 'ECONNRESET' }, { code: 23 }, { status: 400, responseData: { code: 50001 } },
    ]) assert.equal(isDefiniteRejectionError(error(fields)), false, JSON.stringify(fields));
    assert.equal(isDefiniteRejectionError(undefined), false);
  });
});
