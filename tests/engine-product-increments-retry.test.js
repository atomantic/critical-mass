// @ts-check
const { it, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-product-increments-retry');
const configUtils = require('../src/config/config-utils');
const oldUpdate = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const feedModule = require('../src/websocket-feed');
const oldFeed = feedModule.createWebSocketFeed;
feedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });
const dryRunState = require('../src/engine/dry-run-state');
const oldForceSave = dryRunState.forceSave;
const oldSaveState = dryRunState.saveState;
// Stub both writers: saveState's second call inside the 5 s window arms a
// debounce timer that would otherwise keep the worker alive for 5 s after the
// tests finish.
dryRunState.forceSave = () => {};
dryRunState.saveState = () => {};
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

const METRICS_INTERVAL_MS = 60_000;
const INCREMENTS = { baseIncrement: '0.01', quoteIncrement: '0.00001', baseMinSize: '1' };

after(() => {
  configUtils.updateRegimeConfig = oldUpdate;
  feedModule.createWebSocketFeed = oldFeed;
  dryRunState.forceSave = oldForceSave;
  dryRunState.saveState = oldSaveState;
  isolated.cleanup();
});

/** @type {Array<() => Promise<void>|void>} */
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

/**
 * Start a dry-run engine on the given adapter and record every price tick the
 * executor is handed afterwards.
 * @param {string} pair
 * @param {any} adapter
 * @param {string} [productId]
 */
const startEngine = async (pair, adapter, productId = pair) => {
  const engine = createRegimeEngine('coinbase', pair, { dryRun: true, productId }, {});
  engine._test.setAdapter({ loadCredentials: () => ({}), getCurrentPrice: async () => 0.1, getCandles: async () => [], ...adapter });
  const ticks = /** @type {number[]} */ ([]);
  const executor = engine._test.getOrderExecutor();
  const setPriceIncrement = executor.setPriceIncrement;
  executor.setPriceIncrement = (/** @type {number} */ tick) => { ticks.push(tick); return setPriceIncrement(tick); };
  const result = await engine.start();
  assert.equal(result.success, true);
  cleanups.push(async () => { await engine.stop(); engine._test.clearTimers(); });
  return { engine, ticks };
};

it('retries missing product increments on the next metrics tick, applies the real tick once, then stops refetching', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  let failing = true;
  const adapter = {
    getProductIncrements: async () => {
      calls++;
      if (failing) throw new Error('ticker 503');
      return INCREMENTS;
    },
  };
  const { ticks } = await startEngine('__test2596_retry__', adapter);
  assert.equal(calls, 1, 'start fetched once and failed');
  assert.deepEqual(ticks, [0.01], 'start fell back to the 0.01 default tick');

  // A tick while the exchange is still failing retries and stays on the default.
  t.mock.timers.tick(METRICS_INTERVAL_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.deepEqual(ticks, [0.01]);

  failing = false;
  t.mock.timers.tick(METRICS_INTERVAL_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 3);
  assert.deepEqual(ticks, [0.01, 0.00001], 'the recovered quote increment reaches the executor exactly once');

  t.mock.timers.tick(METRICS_INTERVAL_MS * 3);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 3, 'later ticks do not refetch once increments are loaded');
  assert.deepEqual(ticks, [0.01, 0.00001]);
});

it('does not stack retries while a previous one is still outstanding', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  /** @type {() => void} */
  let release = () => {};
  const adapter = {
    getProductIncrements: () => {
      calls++;
      if (calls === 1) return Promise.reject(new Error('down'));
      const { promise, resolve } = Promise.withResolvers();
      release = () => resolve(INCREMENTS);
      return promise;
    },
  };
  const { ticks } = await startEngine('__test2596_inflight__', adapter);
  t.mock.timers.tick(METRICS_INTERVAL_MS);
  t.mock.timers.tick(METRICS_INTERVAL_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2, 'the second tick skips while the first retry is in flight');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ticks, [0.01, 0.00001]);
});

// With the public ticker down, the increments (and so the price tick) must
// still load at engine start: they never read the ticker.
const keysFile = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-increments-keys-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'keys.json');
  fs.writeFileSync(file, JSON.stringify({ apiKey: 'k', apiSecret: 's' }));
  return file;
};
const okJson = (/** @type {any} */ body) => ({ ok: true, status: 200, statusText: 'OK', json: async () => body, text: async () => JSON.stringify(body) });

for (const [name, create, route] of /** @type {Array<[string, any, (u: string) => any]>} */ ([
  ['Gemini', createGeminiAdapter, (u) => {
    if (u.includes('/v1/symbols/details/')) return okJson({ tick_size: 0.01, quote_increment: 0.00001, min_order_size: '1' });
    return null;
  }],
  ['Crypto.com', createCryptocomAdapter, (u) => {
    if (u.includes('public/get-instruments')) {
      return okJson({ code: 0, result: { data: [{ symbol: 'CRO_USD', qty_tick_size: '0.01', price_tick_size: '0.00001', min_quantity: '1' }] } });
    }
    return null;
  }],
])) {
  it(`${name}: engine start still takes the price tick from quoteIncrement while the ticker fails`, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const originalFetch = global.fetch;
    cleanups.push(() => { global.fetch = originalFetch; });
    global.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
      const response = route(String(url));
      if (response) return response;
      throw new Error('ticker 503');
    });
    const adapter = create(keysFile());
    const { ticks } = await startEngine(`__test2596_${name.replace(/\W/g, '')}__`, {
      getProductIncrements: adapter.getProductIncrements,
    }, 'CRO-USD');
    assert.deepEqual(ticks, [0.00001]);
  });
}
