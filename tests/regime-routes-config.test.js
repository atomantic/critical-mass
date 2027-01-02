// @ts-check
/**
 * Tests for the regime config read and the regime engine command proxies.
 *
 * GET /api/:exchange/regime/config is the regime dashboard's read: regime
 * values merged with the fund-level dryRun/productId. Fund config writes go
 * through PUT /api/:exchange/config only (tests/exchange-routes-config.test.js).
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('node:path');

const configUtils = require('../src/config/config-utils');
const registerRegimeRoutes = require('../src/routes/regime-routes');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');
const { createFakeApp, invoke } = require('./helpers/route-harness');

// Fund in nested form with dryRun enabled at the fund level (mirrors live config).
const BASE_CONFIG = {
  exchanges: {
    cryptocom: {
      pairs: {
        CRO_USD: {
          productId: 'CRO_USD',
          enabled: true,
          dryRun: true,
          regime: { enabled: true, baseSizeUsdc: 10 },
        },
      },
    },
  },
};

const setupFsMocks = (base) => {
  let writtenData = base;
  configUtils._resetConfigCacheForTests();

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return writtenData !== null;
    return false;
  });
  mock.method(fs, 'readFileSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && writtenData !== null) return JSON.stringify(writtenData);
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    throw new Error(`ENOENT: ${filePath}`);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && writtenData !== null) return { mtimeMs: ++mtime };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime };
    const err = Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
    throw err;
  });
  mock.method(fs, 'writeFileSync', (filePath, data) => {
    if (filePath === USER_CONFIG_FILE || String(filePath).startsWith(USER_CONFIG_FILE + '.')) {
      writtenData = JSON.parse(data);
      configUtils._resetConfigCacheForTests();
    }
  });
  mock.method(fs, 'renameSync', () => {});
  mock.method(fs, 'mkdirSync', () => {});
  supportConfigDescriptors(USER_CONFIG_FILE);
  mock.method(fs, 'rmdirSync', () => {}); // paired with the synthetic lock-directory creation
};

describe('GET /api/:exchange/regime/config', () => {
  afterEach(() => mock.restoreAll());

  const reqFor = (body) => ({ params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' }, body });

  it('answers the merged regime view with the fund-level dryRun and productId', async () => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerRegimeRoutes(app, { exchangeIPCMap: { cryptocom: { request: () => Promise.resolve({ success: true }) } } });

    const res = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body), ['success', 'exchange', 'pair', 'config']);
    assert.equal(res.body.success, true);
    assert.equal(res.body.exchange, 'cryptocom');
    assert.equal(res.body.pair, 'CRO_USD');
    assert.deepEqual(res.body.config, {
      ...configUtils.getRegimeConfig('cryptocom', 'CRO_USD'), dryRun: true, productId: 'CRO_USD',
    });
    assert.equal(res.body.config.baseSizeUsdc, 10);
  });

  it('registers no regime config write route', () => {
    const app = createFakeApp();
    registerRegimeRoutes(app, { exchangeIPCMap: {} });
    assert.deepEqual(Object.keys(app.handlers).filter(key => key.endsWith(' /api/:exchange/regime/config')),
      ['GET /api/:exchange/regime/config']);
  });
});

describe('POST /api/:exchange/regime/reset-cycle (#232)', () => {
  afterEach(() => mock.restoreAll());

  const setupWithIPC = (request) => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerRegimeRoutes(app, { exchangeIPCMap: { cryptocom: { request } } });
    return app;
  };

  const req = { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' } };

  it('forwards to the regime:reset-cycle IPC op with the resolved pair', async () => {
    let seen = null;
    const app = setupWithIPC((op, payload, exchange, pair) => {
      seen = { op, payload, exchange, pair };
      return Promise.resolve({ success: true, message: 'Cycle reset — buying re-enabled', status: { position: { cycleBuys: 0 } } });
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/reset-cycle', req);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.status.position.cycleBuys, 0, 'resumed cycle reported as 0 buys');
    assert.equal(seen.op, 'regime:reset-cycle');
    assert.equal(seen.exchange, 'cryptocom');
    assert.equal(seen.pair, 'CRO_USD');
  });

  it('propagates an engine-refusal (merge in progress) as a 400', async () => {
    const app = setupWithIPC(() => Promise.resolve({ success: false, message: 'A merge or reconcile is in progress — try again' }));

    const res = await invoke(app, 'POST /api/:exchange/regime/reset-cycle', req);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /merge or reconcile/i);
  });

  it('maps an IPC outage to a 503', async () => {
    const app = setupWithIPC(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'POST /api/:exchange/regime/reset-cycle', req);

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
  });
});

describe('regime pair validation', () => {
  afterEach(() => mock.restoreAll());

  it('rejects traversal before forwarding a regime command over IPC', async () => {
    setupFsMocks(BASE_CONFIG);
    let ipcCalls = 0;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: () => { ipcCalls += 1; return Promise.resolve({ success: true }); } } },
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/start', {
      params: { exchange: 'cryptocom' }, query: { pair: '../keys' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /invalid pair/i);
    assert.equal(ipcCalls, 0);
  });
});
