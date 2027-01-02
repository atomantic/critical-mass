// @ts-check
/**
 * Route tests for the regime engine's operational control endpoints
 * (issue #407): lifecycle start/close/reopen and set-body-tp
 * parameter validation, and the GET /status offline fallback.
 *
 * These mock the IPC boundary (`exchangeIPCMap[exchange].request`) rather
 * than starting a real engine, mirroring tests/regime-routes-config.test.js.
 * The offline-status tests additionally mock `buildStoppedRegimeStatus`
 * (src/regime/regime-status.js) at the module boundary — that function's own
 * derivation logic (fill-ledger P&L re-derivation, disk-state fallback) is
 * already covered by tests/regime-status.test.js; here we only verify the
 * route wires the IPC-down branch to it correctly.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('node:path');

const configUtils = require('../src/config/config-utils');
const regimeStatusModule = require('../src/regime/regime-status');
const placementIntents = require('../src/storage/placement-intent-storage');
const { IPC_CHANNELS, IPC_ERROR_CODE } = require('../src/ipc/ipc-protocol');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { createStoppedFundWriteFence } = require('../src/engine/stopped-fund-write-fence');
const ROUTES_PATH = require.resolve('../src/routes/regime-routes');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');
const { createFakeApp, invoke } = require('./helpers/route-harness');

// Fund in nested form (mirrors live config); mirrors regime-routes-config.test.js.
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
    throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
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

const reqFor = (body) => ({ params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' }, body });

// Re-requires regime-routes.js with a clean module cache so it re-destructures
// `buildStoppedRegimeStatus` from src/regime/regime-status.js at its *current*
// (possibly mocked) value. Needed because regime-routes.js destructures that
// import once at module-load time, so a mock applied after the module was
// already loaded would never be observed otherwise.
const requireFreshRoutes = () => {
  delete require.cache[ROUTES_PATH];
  return require('../src/routes/regime-routes');
};

const setupApp = (request) => {
  // Re-require BEFORE mocking fs: module loading itself goes through
  // fs.readFileSync, so it must happen while fs is still real.
  const registerRegimeRoutes = requireFreshRoutes();
  setupFsMocks(BASE_CONFIG);
  const app = createFakeApp();
  registerRegimeRoutes(app, { exchangeIPCMap: { cryptocom: { request } } });
  return app;
};

describe('GET /api/:exchange/regime/status', () => {
  afterEach(() => mock.restoreAll());

  it('passes through a live IPC status response unchanged', async () => {
    const liveStatus = { success: true, status: { isRunning: true, health: { mode: 'RUNNING' } } };
    const app = setupApp(() => Promise.resolve(liveStatus));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.deepStrictEqual(res.body, liveStatus);
  });

  it('falls back to buildStoppedRegimeStatus (engineDown: true) when IPC connection fails', async () => {
    const offlineStatus = { isRunning: false, health: { mode: 'ENGINE_DOWN' }, position: null };
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => offlineStatus);
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.engineDown, true);
    assert.deepStrictEqual(res.body.status, offlineStatus);
    assert.match(res.body.engineError, /ECONNREFUSED/);

    // Verify the route asked for the engine-down synthesis, not a clean stop.
    assert.equal(statusMock.mock.calls.length, 1);
    const [exchange, pair, options] = statusMock.mock.calls[0].arguments;
    assert.equal(exchange, 'cryptocom');
    assert.equal(pair, 'CRO_USD');
    assert.equal(options.mode, 'ENGINE_DOWN');
    assert.equal(options.requireExistingState, true);
  });

  it('returns 503 when IPC connection fails and there is no persisted state to synthesize from', async () => {
    mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => null);
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /ECONNREFUSED/);
  });

  for (const [name, error] of /** @type {const} */ ([
    ['typed', Object.assign(new Error('deadline exceeded'), { code: 'timeout' })],
    ['legacy', new Error('request timeout')],
  ])) {
    it(`returns 503 without synthesizing offline status on a ${name} timeout`, async () => {
      const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
      const app = setupApp(() => Promise.reject(error));

      const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

      assert.equal(res.statusCode, 503);
      assert.equal(res.body.success, false);
      assert.equal(res.body.error, `Engine unavailable: ${error.message}`);
      assert.equal(res.body.engineDown, undefined);
      assert.equal(statusMock.mock.calls.length, 0);
    });
  }

  it('preserves a connected engine state error without reading offline state', async () => {
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
    const reply = { success: false, status: null, error: 'Failed to load regime state' };
    const app = setupApp(() => Promise.resolve(reply));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, reply);
    assert.equal(statusMock.mock.calls.length, 0);
  });
});

describe('GET /api/:exchange/regime/chart-data', () => {
  afterEach(() => mock.restoreAll());

  const route = 'GET /api/:exchange/regime/chart-data';

  for (const code of ['transport', 'timeout']) {
    it(`returns 503 for an IPC ${code} rejection`, async () => {
      const error = Object.assign(new Error('cache request failed'), { code });
      const app = setupApp(() => Promise.reject(error));

      const res = await invoke(app, route, reqFor({}));

      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.body, { success: false, error: 'Engine unavailable: cache request failed' });
    });
  }

  it('returns 500 for an engine handler error', async () => {
    const error = Object.assign(new Error('cache handler crashed'), { code: 'handler' });
    const app = setupApp(() => Promise.reject(error));

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error, 'Engine error: cache handler crashed');
  });

  it('returns a structured 503 refusal unchanged with its HTTP status', async () => {
    const reply = { success: false, code: 'engine-initializing', statusCode: 503, error: 'Engine is starting' };
    const app = setupApp(() => Promise.resolve(reply));

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, reply);
  });

  it('returns 500 for a malformed successful IPC reply', async () => {
    const app = setupApp(() => Promise.resolve({ priceHistory: [] }));

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
  });

  it('returns chart history in the existing success envelope', async () => {
    const data = {
      priceHistory: [{ timestamp: 1000, price: 100 }],
      atrHistory: [],
      regimeHistory: [],
    };
    const request = mock.fn(async () => data);
    const app = setupApp(request);

    const res = await invoke(app, route, reqFor({}));

    assert.deepEqual(request.mock.calls.map(({ arguments: args }) => args),
      [['regime:chart-data', {}, 'cryptocom', 'CRO_USD']]);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, exchange: 'cryptocom', pair: 'CRO_USD', data });
  });
});

describe('POST /api/:exchange/regime/close', () => {
  afterEach(() => mock.restoreAll());

  it('forwards the reason to the regime:close IPC op and passes the response through', async () => {
    let seen;
    const app = setupApp((op, payload, exchange, pair) => {
      seen = { op, payload, exchange, pair };
      return Promise.resolve({ success: true, message: 'Draining — new entries blocked' });
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/close', reqFor({ reason: 'operator requested' }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(seen.op, 'regime:close');
    assert.equal(seen.payload.reason, 'operator requested');
    assert.equal(seen.exchange, 'cryptocom');
    assert.equal(seen.pair, 'CRO_USD');
  });

  it('omits a non-string reason rather than forwarding a bad value', async () => {
    let seen;
    const app = setupApp((op, payload) => {
      seen = payload;
      return Promise.resolve({ success: true });
    });

    await invoke(app, 'POST /api/:exchange/regime/close', reqFor({ reason: 12345 }));

    assert.equal(seen.reason, undefined);
  });

  it('maps an IPC outage to a 503', async () => {
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'POST /api/:exchange/regime/close', reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
  });
});

describe('POST /api/:exchange/regime/reopen', () => {
  afterEach(() => mock.restoreAll());

  it('forwards to the regime:reopen IPC op with the resolved pair', async () => {
    let seen;
    const app = setupApp((op, payload, exchange, pair) => {
      seen = { op, exchange, pair };
      return Promise.resolve({ success: true, message: 'Fund reopened' });
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/reopen', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(seen.op, 'regime:reopen');
    assert.equal(seen.exchange, 'cryptocom');
    assert.equal(seen.pair, 'CRO_USD');
  });

  it('maps an IPC outage to a 503', async () => {
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'POST /api/:exchange/regime/reopen', reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
  });
});

describe('Body TP and roll-up routes', () => {
  afterEach(() => mock.restoreAll());

  for (const [action, input] of /** @type {const} */ ([
    ['rollup-body', {}],
    ['set-body-tp', { tpPct: 12.5 }],
    ['set-body-tp', { limitPrice: 0.045 }],
  ])) {
    it(`rejects missing, non-string and blank body IDs on ${action} without calling IPC`, async () => {
      const app = setupApp(() => assert.fail('invalid body ID reached IPC'));

      for (const bodyId of [undefined, null, 123, {}, '   ']) {
        const res = await invoke(app, `POST /api/:exchange/regime/${action}`, reqFor({ ...input, bodyId }));

        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /bodyId is required/);
      }
    });
  }

  it('forwards a tpPct above 50 to IPC (no upper cap)', async () => {
    const request = mock.fn(async () => ({ success: true }));
    const app = setupApp(request);

    const res = await invoke(app, 'POST /api/:exchange/regime/set-body-tp', reqFor({ bodyId: 'body-1', tpPct: 75 }));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(request.mock.calls.map(call => call.arguments), [
      ['regime:set-body-tp', { bodyId: 'body-1', tpPct: 75 }, 'cryptocom', 'CRO_USD', 60_000],
    ]);
  });

  it('trims the roll-up body ID before forwarding to IPC', async () => {
    const request = mock.fn(async () => ({ success: true }));
    const app = setupApp(request);

    const res = await invoke(app, 'POST /api/:exchange/regime/rollup-body', reqFor({ bodyId: ' body-1 ' }));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(request.mock.calls.map(call => call.arguments), [
      ['regime:rollup-body', { bodyId: 'body-1' }, 'cryptocom', 'CRO_USD', 60_000],
    ]);
  });

  const invalidNumbers = [0, -5, Infinity, NaN, 'Infinity', '12.5abc', [12.5], true, '', '   '];

  for (const { field, invalid, valid, expected, error } of [
    {
      field: 'tpPct',
      invalid: invalidNumbers,
      valid: [12.5, ' 12.5 '],
      expected: 12.5,
      error: /tpPct must be a positive number/,
    },
    {
      field: 'limitPrice',
      invalid: invalidNumbers,
      valid: [0.045, ' 0.045 '],
      expected: 0.045,
      error: /limitPrice must be a positive number/,
    },
  ]) {
    const route = 'POST /api/:exchange/regime/set-body-tp';

    it(`rejects invalid ${field} values without calling IPC`, async () => {
      const app = setupApp(() => assert.fail('invalid TP value reached IPC'));

      for (const value of invalid) {
        const res = await invoke(app, route, reqFor({ bodyId: 'body-1', [field]: value }));

        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, error);
      }
    });

    it(`forwards numeric ${field} values and a 60-second timeout to IPC`, async () => {
      const request = mock.fn(async () => ({ success: true }));
      const app = setupApp(request);

      for (const value of valid) {
        const res = await invoke(app, route, reqFor({ bodyId: ' body-1 ', [field]: value }));

        assert.equal(res.statusCode, 200);
      }
      const expectedCall = ['regime:set-body-tp', { bodyId: 'body-1', [field]: expected }, 'cryptocom', 'CRO_USD', 60_000];
      assert.deepEqual(request.mock.calls.map(call => call.arguments), [expectedCall, expectedCall]);
    });
  }

  it('forwards clear-body-tp with a trimmed bodyId and a 60-second timeout', async () => {
    const request = mock.fn(async () => ({ success: true }));
    const app = setupApp(request);

    const res = await invoke(app, 'POST /api/:exchange/regime/clear-body-tp', reqFor({ bodyId: ' body-1 ' }));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(request.mock.calls.map(call => call.arguments), [
      ['regime:clear-body-tp', { bodyId: 'body-1' }, 'cryptocom', 'CRO_USD', 60_000],
    ]);
  });

  it('rejects clear-body-tp without a bodyId', async () => {
    const app = setupApp(() => assert.fail('bodyId-less request reached IPC'));

    const res = await invoke(app, 'POST /api/:exchange/regime/clear-body-tp', reqFor({}));

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /bodyId is required/);
  });

  it('rejects set-body-tp with both or neither of tpPct and limitPrice without calling IPC', async () => {
    const app = setupApp(() => assert.fail('ambiguous TP request reached IPC'));

    for (const body of [{ tpPct: 5, limitPrice: 0.045 }, {}, { tpPct: null, limitPrice: null }]) {
      const res = await invoke(app, 'POST /api/:exchange/regime/set-body-tp', reqFor({ bodyId: 'body-1', ...body }));

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /Provide exactly one of tpPct or limitPrice/);
    }
  });
});

// Issue #454: apply/preview/merge/createBody are read-only-vs-mutating
// selectors. A malformed value (string "false", number, array, object, null)
// must be rejected with zero IPC forwarding — not truthiness-coerced into the
// mutating branch.
const NON_BOOLEAN_FLAG_VALUES = ['false', 'true', 0, 1, [], {}, null];

describe('POST /api/:exchange/regime/recalculate', () => {
  afterEach(() => mock.restoreAll());

  for (const apply of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean apply (${JSON.stringify(apply)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/recalculate', reqFor({ apply }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /apply must be a boolean/);
      assert.equal(called, false, 'IPC must not be reached for a rejected flag');
    });
  }

  it('defaults omitted apply to false (preview)', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/recalculate', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.apply, false);
  });

  it('forwards a literal true apply', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/recalculate', reqFor({ apply: true }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.apply, true);
  });
});

describe('POST /api/:exchange/regime/convert-dca', () => {
  afterEach(() => mock.restoreAll());

  for (const preview of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean preview (${JSON.stringify(preview)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /preview must be a boolean/);
      assert.equal(called, false);
    });
  }

  for (const merge of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean merge (${JSON.stringify(merge)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false, merge }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /merge must be a boolean/);
      assert.equal(called, false);
    });
  }

  it('defaults omitted flags to preview=true, merge=false', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.preview, true);
    assert.equal(seen.merge, false);
  });

  it('forwards literal preview=false, merge=true', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false, merge: true }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.preview, false);
    assert.equal(seen.merge, true);
  });
});

describe('POST /api/:exchange/regime/convert-dca import admission and deadlines', () => {
  afterEach(() => mock.restoreAll());

  it('runs an import through the real engine handler and relays its result', async () => {
    const { fundKey, fundLabel, readBooleanFlag } = require('../src/shared-utils');
    const dcaConverter = require('../src/dca-legacy/dca-converter');
    const handlers = new Map();
    const execute = mock.method(dcaConverter, 'executeConversion', () => ({ imported: 1 }));
    const deps = {
      fundKey, fundLabel,
      regimeEngines: new Map(),
      logger: () => ({ warn() {}, error() {} }),
      isStartInFlight: () => false,
      isDcaImportPending: () => false,
      invalidateStandaloneLedger() {},
    };
    const stoppedFundWrites = createStoppedFundWriteFence({ ...deps, isStopInFlight: () => false });
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      readBooleanFlag, stoppedFundWrites, ...deps,
    });
    const app = setupApp((channel, payload, exchange, pair) => handlers.get(channel)(payload, exchange, pair));

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false }));

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { success: true, preview: false, exchange: 'cryptocom', pair: 'CRO_USD', imported: 1 });
    assert.equal(execute.mock.callCount(), 1);
  });

  it('gives the engine an import deadline earlier than the IPC timeout', async () => {
    let seen;
    const app = setupApp((op, payload, exchange, pair, timeoutMs) => {
      seen = { payload, timeoutMs };
      return Promise.resolve({ success: true, preview: false });
    });

    const before = Date.now();
    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false, merge: true }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.payload.preview, false);
    assert.equal(seen.payload.merge, true);
    assert.equal(seen.timeoutMs, 50_000);
    assert.ok(seen.payload.deadlineAt >= before + 40_000);
    assert.ok(seen.payload.deadlineAt <= Date.now() + 40_000);
  });

  it('returns 503 when the IPC import request times out', async () => {
    const app = setupApp(() => Promise.reject(Object.assign(new Error('IPC request timeout: regime:convert-dca (cryptocom)'), { code: IPC_ERROR_CODE.TIMEOUT })));

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false }));

    assert.equal(res.statusCode, 503);
    assert.match(res.body.error, /Engine unavailable/);
  });

  it('uses the default IPC timeout and sends no deadline for a preview', async () => {
    let seen;
    const app = setupApp((op, payload, exchange, pair, timeoutMs) => { seen = { payload, timeoutMs }; return Promise.resolve({ success: true, preview: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: true, merge: true }));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen.payload, { preview: true, merge: true });
    assert.equal(seen.timeoutMs, undefined);
  });
});

describe('POST /api/:exchange/regime/manual-trade-buy', () => {
  afterEach(() => mock.restoreAll());

  for (const createBody of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean createBody (${JSON.stringify(createBody)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade-buy', reqFor({ buyOrderId: 'buy-1', createBody }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /createBody must be a boolean/);
      assert.equal(called, false, 'IPC must not be reached for a rejected flag — no body/TP is created');
    });
  }

  it('defaults omitted createBody to true and forwards the order ID and note', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade-buy', reqFor({ buyOrderId: 'buy-1', note: 'n' }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.buyOrderId, 'buy-1');
    assert.equal(seen.note, 'n');
    assert.equal(seen.createBody, true);
  });

  it('forwards a literal false createBody (ledger-only import)', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade-buy', reqFor({ buyOrderId: 'buy-1', createBody: false }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.createBody, false);
  });
});

describe('long-running manual trade IPC deadlines (#2294)', () => {
  afterEach(() => mock.restoreAll());

  it('uses the 60-second deadline for all manual trade and placement adoption routes', async () => {
    const calls = [];
    const app = setupApp((...args) => {
      calls.push(args);
      return Promise.resolve({ success: true });
    });

    await invoke(app, 'POST /api/:exchange/regime/manual-trade', reqFor({ sellOrderId: 'sell-1' }));
    await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/retry', {
      ...reqFor({ recoveryBuyPrice: 100 }), params: { exchange: 'cryptocom', tradeId: 'trade-1' },
    });
    await invoke(app, 'POST /api/:exchange/regime/manual-trade-buy', reqFor({ buyOrderId: 'buy-1' }));
    await invoke(app, 'POST /api/:exchange/regime/reconcile-placement-intent', reqFor({ intentId: 'intent-1', action: 'discard' }));

    assert.equal(calls.length, 4);
    assert.deepEqual(calls.map((args) => args[4]), [60_000, 60_000, 60_000, 60_000]);
  });

  it('uses the 60-second deadline for manual-trade check, resume, and pair', async () => {
    const calls = [];
    const app = setupApp((...args) => {
      calls.push(args);
      return Promise.resolve({ success: true });
    });
    const tradeParams = { exchange: 'cryptocom', tradeId: 'trade-1' };

    await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/check', { ...reqFor({}), params: tradeParams });
    await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...reqFor({}), params: tradeParams });
    await invoke(app, 'POST /api/:exchange/regime/manual-trade-pair', reqFor({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' }));

    assert.deepEqual(calls.map((args) => args[0]), [
      'regime:manual-trade-check', 'regime:manual-trade-resume', 'regime:manual-trade-pair',
    ]);
    assert.deepEqual(calls.map((args) => args[4]), [60_000, 60_000, 60_000]);
  });
});

describe('manual-trade write payloads', () => {
  afterEach(() => mock.restoreAll());

  const sell = { sellOrderId: 'sell-1' };
  const buy = { buyOrderId: 'buy-1' };
  const pair = { ...buy, ...sell };
  const dismiss = { orderIds: ['order-1'] };
  /** @type {Array<[string, object]>} */
  const endpoints = [
    ['manual-trade', sell],
    ['manual-trade-buy', buy],
    ['manual-trade-pair', pair],
    ['dismiss-fills', dismiss],
  ];
  const post = (app, endpoint, body) => invoke(app, `POST /api/:exchange/regime/${endpoint}`, reqFor(body));

  it('rejects malformed bodies before IPC', async () => {
    const app = setupApp(() => assert.fail('invalid body reached IPC'));
    const check = async (endpoint, body, error) => {
      const res = await post(app, endpoint, body);
      assert.equal(res.statusCode, 400, endpoint);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, error);
    };
    for (const [endpoint] of endpoints) {
      for (const body of [null, [], 'body', 1, new Date()]) {
        await check(endpoint, body, /plain object/);
      }
      await check(endpoint, undefined, endpoint === 'dismiss-fills' ? /orderIds/ : /plain object/);
    }
    for (const [endpoint, body] of endpoints.slice(0, 3)) {
      for (const note of [null, 42, {}, [], 'a'.repeat(501)]) {
        await check(endpoint, { ...body, note }, /note/);
      }
      for (const field of Object.keys(body)) {
        for (const id of [undefined, null, 123, {}, [], '', '   ']) {
          await check(endpoint, { ...body, [field]: id }, new RegExp(field));
        }
      }
    }
    for (const existingBuyOrderId of [null, 123, {}, [], '', '   ']) {
      await check('manual-trade', { ...sell, existingBuyOrderId }, /existingBuyOrderId/);
    }
    for (const recoveryBuyPrice of [0, false, true, -1, NaN, Infinity, 'Infinity', '95000abc', ' ', [95000], {}]) {
      await check('manual-trade', { ...sell, recoveryBuyPrice }, /Invalid recoveryBuyPrice/);
    }
    await check('manual-trade', { ...sell, recoveryBuyPrice: 95000, existingBuyOrderId: 'buy-1' }, /only one/);
    await check('manual-trade-pair', { ...pair, buyOrderId: ' sell-1 ' }, /must be different/);
    for (const orderIds of [undefined, 'order-1', [], ['ok', null], [123], [{}], [''], ['   '], Array(501).fill('id')]) {
      await check('dismiss-fills', { orderIds }, /orderIds/);
    }
  });

  it('forwards only normalized, route-specific fields to IPC', async () => {
    const forwarded = [];
    const app = setupApp((op, payload, exchange, fundPair) => {
      forwarded.push({ op, payload, exchange, fundPair });
      return Promise.resolve({ success: true });
    });
    const cases = /** @type {const} */ ([
      ['manual-trade', { sellOrderId: ' sell-1 ', recoveryBuyPrice: ' 9.5e4 ', createBody: false },
        { ...sell, recoveryBuyPrice: 95000 }],
      ['manual-trade', { ...sell, existingBuyOrderId: ' buy-1 ', recoveryBuyPrice: null },
        { ...sell, existingBuyOrderId: 'buy-1' }],
      ['manual-trade', { ...sell, recoveryBuyPrice: '', note: '' }, { ...sell, note: '' }],
      ['manual-trade-buy', { buyOrderId: ' buy-1 ', note: 'a'.repeat(500), ...sell },
        { ...buy, note: 'a'.repeat(500), createBody: true }],
      ['manual-trade-pair', { ...sell, buyOrderId: ' buy-1 ', recoveryBuyPrice: 95000 }, pair],
      ['dismiss-fills', { orderIds: [' order-1 '], ...sell }, dismiss],
    ]);
    for (const [endpoint, input, payload] of cases) {
      const res = await post(app, endpoint, { ...input, extra: true });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(forwarded.pop(), { op: `regime:${endpoint}`, payload, exchange: 'cryptocom', fundPair: 'CRO_USD' });
    }
  });
});

describe('POST /api/:exchange/regime/manual-trade/:tradeId/resume', () => {
  afterEach(() => mock.restoreAll());

  it('resumes only the route trade id in the selected fund and returns its authoritative record', async () => {
    let seen;
    const result = { success: true, trade: { id: 't-1', bodyIntent: { phase: 'committed' } } };
    const app = setupApp((op, payload, exchange, pair) => {
      seen = { op, payload, exchange, pair };
      return Promise.resolve(result);
    });
    const req = reqFor({ tradeId: 'other-trade', buyOrderId: 'ignored', createBody: true });
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...req, params: { ...req.params, tradeId: 't-1' } });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, result);
    assert.deepEqual(seen, { op: 'regime:manual-trade-resume', payload: { tradeId: 't-1' }, exchange: 'cryptocom', pair: 'CRO_USD' });
  });

  it('trims the route trade id before IPC', async () => {
    let seen;
    const app = setupApp((op, payload) => {
      seen = { op, payload };
      return Promise.resolve({ success: true });
    });
    const req = reqFor({});
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...req, params: { ...req.params, tradeId: ' t-1 ' } });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen, { op: 'regime:manual-trade-resume', payload: { tradeId: 't-1' } });
  });

  it('rejects an invalid id before IPC and preserves recovery refusal messages', async () => {
    let calls = 0;
    const app = setupApp(() => { calls++; return Promise.resolve({ success: false, error: 'No position state; retry after repair' }); });
    const req = reqFor({});
    for (const tradeId of [undefined, '', ' ', 42]) {
      const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...req, params: { ...req.params, tradeId } });
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /tradeId/);
    }
    assert.equal(calls, 0);
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...req, params: { ...req.params, tradeId: 't-1' } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /retry after repair/);
  });

  it('reaches the registered IPC handler without sweeping other recovery work', async () => {
    const handlers = new Map();
    const result = { success: true, trade: { id: 't-1' } };
    const resumeBodyImport = mock.fn(async () => result);
    const createManualTradeImporter = mock.fn((_options) => ({
      resumeBodyImport,
      recoverPendingBodyIntents: () => assert.fail('must not resume another body import'),
      recoverPendingRecoveryIntents: () => assert.fail('must not reconcile unrelated buys'),
    }));
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}/${pair}`,
      regimeEngines: new Map(),
      getAdapter: () => ({}),
      getActiveLedger: () => ({}),
      getManualTradeStore: () => ({}),
      getFundConfig: () => ({}),
      logger: () => ({}),
      createManualTradeImporter,
      stoppedFundWrites: { run: async (_exchange, _pair, _action, write) => write() },
    });
    const app = setupApp((channel, ...args) => handlers.get(channel)(...args));
    const req = reqFor({});
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', {
      ...req, params: { ...req.params, tradeId: 't-1' },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, result);
    assert.deepEqual(resumeBodyImport.mock.calls.map((call) => call.arguments), [[{ tradeId: 't-1' }]]);
    assert.equal(createManualTradeImporter.mock.callCount(), 1);
    const [created] = createManualTradeImporter.mock.calls;
    assert.ok(created);
    const [options] = created.arguments;
    assert.equal(options.exchange, 'cryptocom');
    assert.equal(options.pair, 'CRO_USD');
  });
});

describe('POST /api/:exchange/regime/manual-trade/:tradeId/retry (#1034)', () => {
  afterEach(() => mock.restoreAll());

  it('forwards only the trade id and recovery fields to the retry channel', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = { op, payload }; return Promise.resolve({ success: true, placed: true }); });

    const route = 'POST /api/:exchange/regime/manual-trade/:tradeId/retry';
    for (const [body, expected] of [
      [{ recoveryBuyPrice: 95000 }, { recoveryBuyPrice: 95000 }],
      [{ recoveryBuyPrice: ' 95000.5 ' }, { recoveryBuyPrice: 95000.5 }],
      [{ existingBuyOrderId: ' b-2 ' }, { existingBuyOrderId: 'b-2' }],
    ]) {
      const req = reqFor({ ...body, tradeId: 'ignored', sellOrderId: 'ignored', status: 'completed' });
      const res = await invoke(app, route, { ...req, params: { ...req.params, tradeId: ' t-1 ' } });

      assert.equal(res.statusCode, 200);
      assert.equal(seen.op, 'regime:manual-trade-retry');
      assert.deepEqual(seen.payload, { tradeId: 't-1', ...expected });
    }
  });

  it('rejects malformed trade check and retry requests before IPC', async () => {
    const sendRequest = mock.fn(() => assert.fail('invalid manual trade request reached IPC'));
    const app = setupApp(sendRequest);
    const validPrice = { recoveryBuyPrice: 100 };
    const requests = [
      ['check', '   ', {}],
      ['retry', '   ', validPrice],
      ...[undefined, null, [], 'body', 1, new Date(), {}].map(body => ['retry', 't-1', body]),
      ...[true, [100], '0x10', '0b101', '', 0, -1, null, Infinity, '1e309']
        .map(recoveryBuyPrice => ['retry', 't-1', { recoveryBuyPrice }]),
      ...['', '   ', null, 1, 'b-2']
        .map(existingBuyOrderId => ['retry', 't-1', { ...validPrice, existingBuyOrderId }]),
    ];

    for (const [action, tradeId, body] of requests) {
      const req = reqFor(body);
      const res = await invoke(app, `POST /api/:exchange/regime/manual-trade/:tradeId/${action}`,
        { ...req, params: { ...req.params, tradeId } });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.ok(res.body.error);
    }
    assert.equal(sendRequest.mock.callCount(), 0);
  });

  it('returns a refused retry as a 400 with the engine explanation', async () => {
    const app = setupApp(() => Promise.resolve({ success: false, error: 'Recovery buy b-1 is still active or unconfirmed' }));

    const req = reqFor({ existingBuyOrderId: 'b-2' });
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/retry', { ...req, params: { ...req.params, tradeId: 't-1' } });

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /still active or unconfirmed/);
  });
});


describe('placement intent discard respects engine ownership', () => {
  afterEach(() => mock.restoreAll());

  const setup = (ipc, removed = true) => {
    const discard = mock.method(placementIntents, 'resolvePlacementIntentAsync', async () => removed);
    const register = requireFreshRoutes();
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    register(app, { exchangeIPCMap: ipc ? { cryptocom: ipc } : {} });
    return { app, discard };
  };

  const endpoint = 'POST /api/:exchange/regime/reconcile-placement-intent';
  const channel = IPC_CHANNELS.REGIME_RECONCILE_PLACEMENT_INTENT;

  for (const [name, body, error] of [
    ['missing intent ID', { action: 'discard' }, 'intentId is required'],
    ['non-string intent ID', { intentId: 123, action: 'discard' }, 'intentId is required'],
    ['blank intent ID', { intentId: '  \t', action: 'discard' }, 'intentId is required'],
    ['invalid action', { intentId: 'intent-1', action: 'remove' }, "action must be 'adopt' or 'discard'"],
  ]) {
    it(`rejects a request with ${name} before IPC or disk reconciliation`, async () => {
      const request = mock.fn(async () => ({ success: true }));
      const { app, discard } = setup({ isConnected: () => true, request });
      const res = await invoke(app, endpoint, reqFor(body));

      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.body, { success: false, error });
      assert.equal(request.mock.callCount(), 0);
      assert.equal(discard.mock.callCount(), 0);
    });
  }

  for (const action of ['adopt', 'discard']) {
    it(`forwards connected ${action} and returns the engine reply`, async () => {
      const reply = { success: true, exchange: 'cryptocom', pair: 'CRO_USD', status: { isRunning: true } };
      const request = mock.fn(async () => reply);
      const { app, discard } = setup({ isConnected: () => true, request });

      const res = await invoke(app, endpoint, reqFor({ intentId: ' intent-1 ', action }));
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, reply);
      assert.deepEqual(request.mock.calls.map(call => call.arguments), [
        [channel, { intentId: 'intent-1', action }, 'cryptocom', 'CRO_USD', 60_000],
      ]);
      assert.equal(discard.mock.callCount(), 0);
    });
  }

  it('returns 404 when offline discard finds no saved intent', async () => {
    const { app, discard } = setup(null, false);
    const res = await invoke(app, endpoint, reqFor({ intentId: ' intent-1 ', action: 'discard' }));

    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { success: false, error: 'No pending placement intent intent-1 on this fund' });
    assert.deepEqual(discard.mock.calls.map(call => call.arguments), [['cryptocom', 'CRO_USD', 'intent-1']]);
  });

  it('discards through the connected engine and preserves stopped-fund errors', async () => {
    const handlers = new Map();
    const intent = { id: 'intent-1' };
    let intents = [intent];
    let starting = false;
    registerRegimeIpcHandlers({ onRequest: (name, handler) => handlers.set(name, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}/${pair}`,
      regimeEngines: new Map(),
      isStartInFlight: () => starting,
      describePlacementIntents: () => intents,
      isBlockingPlacementIntent: () => true,
      resolvePlacementIntent: (exchange, pair, intentId) => {
        assert.deepEqual([exchange, pair, intentId], ['cryptocom', 'CRO_USD', intent.id]);
        intents = [];
        return intent;
      },
      logger: () => ({ warn: () => {} }),
    });
    const request = mock.fn((name, payload, exchange, pair) => handlers.get(name)(payload, exchange, pair));
    const { app, discard } = setup({ isConnected: () => true, request });
    const discardBody = { intentId: ' intent-1 ', action: 'discard' };

    starting = true;
    const conflict = await invoke(app, endpoint, reqFor(discardBody));
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.body.success, false);
    assert.deepEqual(intents, [intent]);

    starting = false;
    const discarded = await invoke(app, endpoint, reqFor(discardBody));
    assert.equal(discarded.statusCode, 200);
    assert.deepEqual(discarded.body, {
      success: true, exchange: 'cryptocom', pair: 'CRO_USD',
      message: 'Discarded the placement intent; placements resume when the engine starts',
    });
    assert.deepEqual(request.mock.calls[1].arguments, [channel, { intentId: 'intent-1', action: 'discard' }, 'cryptocom', 'CRO_USD', 60_000]);
    assert.deepEqual(intents, []);

    const missing = await invoke(app, endpoint, reqFor(discardBody));
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.success, false);

    const adopt = await invoke(app, endpoint, reqFor({ ...discardBody, action: 'adopt' }));
    assert.equal(adopt.statusCode, 400);
    assert.deepEqual(adopt.body, { success: false, error: 'Regime engine not running' });

    assert.equal(discard.mock.callCount(), 0);
  });

  for (const kind of ['refusal', 'timeout']) {
    it(`does not discard on disk after a connected engine ${kind}`, async () => {
      const { app, discard } = setup({
        isConnected: () => true,
        request: () => kind === 'refusal'
          ? Promise.resolve({ success: false, code: 'maintenance-in-progress', error: 'Engine in maintenance' })
          : Promise.reject(new Error('IPC request timeout')),
      });
      const res = await invoke(app, 'POST /api/:exchange/regime/reconcile-placement-intent', reqFor({ intentId: 'intent-1', action: 'discard' }));
      assert.equal(res.statusCode, kind === 'refusal' ? 400 : 503);
      assert.equal(res.body.success, false);
      assert.equal(res.body.engineDown, undefined);
      assert.equal(discard.mock.callCount(), 0);
    });
  }

  for (const missing of [false, true]) {
    it(`refuses offline adoption with ${missing ? 'missing' : 'disconnected'} IPC before touching disk`, async () => {
      const { app, discard } = setup(missing ? null : {
        isConnected: () => false,
        request: () => Promise.reject(new Error('IPC disconnected')),
      });
      const res = await invoke(app, endpoint, reqFor({ intentId: 'intent-1', action: 'adopt' }));

      assert.equal(res.statusCode, 503);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /^Engine unavailable:/);
      assert.equal(discard.mock.callCount(), 0);
    });


    it(`allows explicit offline discard with ${missing ? 'missing' : 'disconnected'} IPC`, async () => {
      const { app, discard } = setup(missing ? null : {
        isConnected: () => false,
        request: () => Promise.reject(new Error('IPC disconnected')),
      });
      const res = await invoke(app, 'POST /api/:exchange/regime/reconcile-placement-intent', reqFor({ intentId: ' intent-1 ', action: 'discard' }));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.engineDown, true);
      assert.deepEqual(discard.mock.calls[0].arguments, ['cryptocom', 'CRO_USD', 'intent-1']);
    });
  }
});

describe('GET /regime/fills paging', () => {
  afterEach(() => { mock.restoreAll(); configUtils._resetConfigCacheForTests(); delete require.cache[ROUTES_PATH]; });
  it('forwards validated, bounded pages and rejects unpaged calls', async () => {
    const calls = [];
    const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ fills: [], pageInfo: { total: 0 } }); });
    const paged = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', paged: 'true', pageSize: '99999', page: '2', side: 'sell' } });
    assert.equal(paged.statusCode, 200);
    assert.equal(calls[0][0], 'regime:fills');
    assert.equal(calls[0][1].pageSize, 100);
    assert.equal(calls[0][1].page, 2);
    assert.equal(calls[0][3], 'CRO_USD');
    const unpaged = await invoke(app, 'GET /api/:exchange/regime/fills', reqFor({}));
    assert.equal(unpaged.statusCode, 400);
    assert.equal(unpaged.body.error, 'paged=true required');
    const invalid = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', paged: 'true', sortField: 'untrusted' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls.length, 1);
  });
  it('forwards opt-in cycle options and rejects malformed options before IPC', async () => {
    const calls = [];
    const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ cycleIds: ['cycle-1'], cycleOptionsInfo: { total: 1 } }); });
    const query = { pair: 'CRO_USD', paged: 'true', cycleOptionsPaged: 'true', cycleOffset: '100', cycleLimit: '999', cycleSearch: 'cycle-1', cycle: 'cycle-1' };
    const response = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.cycleIds, ['cycle-1']);
    assert.equal(calls[0][1].cycleLimit, 100);
    assert.equal(calls[0][1].cycleOffset, 100);
    assert.equal(calls[0][1].cycleSearch, 'cycle-1');
    assert.equal(calls[0][1].cycle, 'cycle-1');
    const invalid = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query: { ...query, cycleOffset: '-1' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls.length, 1);
  });
  it('preserves the stale-revision 409 across IPC', async () => {
    const app = setupApp(() => Promise.resolve({ success: false, statusCode: 409, code: 'STALE_FILL_REVISION', revision: 'new' }));
    const response = await invoke(app, 'GET /api/:exchange/regime/fills', {
      params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', paged: 'true' },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, 'STALE_FILL_REVISION');
  });
  it('forwards conditional cycle revisions and small unchanged responses, validating before IPC', async () => {
    const calls = [];
    const app = setupApp((...args) => {
      calls.push(args);
      return Promise.resolve({ running: true, unchanged: true, revision: 'ledger:1' });
    });
    const req = { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', revision: 'ledger:1' } };
    const response = await invoke(app, 'GET /api/:exchange/regime/fills/cycles', req);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, { success: true, exchange: 'cryptocom', pair: 'CRO_USD', running: true, unchanged: true, revision: 'ledger:1' });
    assert.deepEqual(calls[0], ['regime:fills:cycles', { revision: 'ledger:1' }, 'cryptocom', 'CRO_USD']);
    for (const revision of ['', ['one', 'two'], {}, 'x'.repeat(101)]) {
      const invalid = await invoke(app, 'GET /api/:exchange/regime/fills/cycles', { ...req, query: { ...req.query, revision } });
      assert.equal(invalid.statusCode, 400);
    }
    assert.equal(calls.length, 1);
  });
  it('routes the bounded cycle read through its own IPC channel', async () => {
    const calls = [];
    const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ fillCount: 7, cycles: [], totalPnl: 42 }); });
    const response = await invoke(app, 'GET /api/:exchange/regime/fills/cycles', {
      params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.totalPnl, 42);
    assert.deepEqual(calls[0].slice(0, 2), ['regime:fills:cycles', {}]);
    assert.equal(calls[0][3], 'CRO_USD');
  });
});

describe('Manual Trades unaccounted-fills scan routes (issue #966)', () => {
  afterEach(() => mock.restoreAll());

  it('requires a start date before contacting IPC', async () => {
    const request = mock.fn(async () => ({ success: true }));
    const app = setupApp(request);
    for (const body of [{}, { startDate: '' }]) {
      const res = await invoke(app, 'POST /api/:exchange/regime/unaccounted-fills', reqFor(body));
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.body, { success: false, error: 'startDate is required' });
    }
    assert.equal(request.mock.callCount(), 0);
  });

  it('starts a scan only by POST with the startDate and passes a pending job status through', async () => {
    const calls = [];
    const app = setupApp((channel, payload, exchange, pair) => {
      calls.push({ channel, payload, exchange, pair });
      return Promise.resolve({ success: true, pending: true, jobId: 'job-1', status: 'running', progress: null });
    });
    assert.equal(app.handlers['GET /api/:exchange/regime/unaccounted-fills'], undefined);
    const res = await invoke(app, 'POST /api/:exchange/regime/unaccounted-fills', {
      params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' }, body: { startDate: '2026-01-01' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.pending, true);
    assert.equal(res.body.jobId, 'job-1');
    assert.deepEqual(calls, [{ channel: 'regime:unaccounted-fills', payload: { startDate: '2026-01-01' }, exchange: 'cryptocom', pair: 'CRO_USD' }]);
  });

  it('reads job status through its own channel without starting a scan', async () => {
    const calls = [];
    const app = setupApp((channel, payload) => {
      calls.push({ channel, payload });
      return Promise.resolve({ success: true, pending: false, jobId: 'job-1', status: 'complete', unaccountedOrders: [] });
    });
    const res = await invoke(app, 'GET /api/:exchange/regime/unaccounted-fills/jobs/:jobId', {
      params: { exchange: 'cryptocom', jobId: 'job-1' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'complete');
    assert.deepEqual(calls, [{ channel: 'regime:unaccounted-fills-status', payload: { jobId: 'job-1' } }]);
  });

  it('returns an error status for a failed job and 503 when the engine is unreachable', async () => {
    let app = setupApp(() => Promise.resolve({ success: false, jobId: 'job-1', status: 'failed', error: 'Failed to fetch trades: Crypto.com API 401' }));
    let res = await invoke(app, 'GET /api/:exchange/regime/unaccounted-fills/jobs/:jobId', {
      params: { exchange: 'cryptocom', jobId: 'job-1' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /401/);

    mock.restoreAll();
    app = setupApp(() => Promise.reject(new Error('IPC request timeout: regime:unaccounted-fills-status')));
    res = await invoke(app, 'GET /api/:exchange/regime/unaccounted-fills/jobs/:jobId', {
      params: { exchange: 'cryptocom', jobId: 'job-1' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(res.statusCode, 503);
  });
});

describe('GET /regime/preview-ladder', () => {
  afterEach(() => { mock.restoreAll(); configUtils._resetConfigCacheForTests(); delete require.cache[ROUTES_PATH]; });
  it('forwards ladder preview to the selected engine and returns its reply', async () => {
    const reply = { success: true, preview: { levelCount: 1, levels: [{ price: 0.1 }] } };
    const request = mock.fn(async () => reply);
    const app = setupApp(request);

    const res = await invoke(app, 'GET /api/:exchange/regime/preview-ladder', reqFor({}));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, reply);
    assert.deepEqual(request.mock.calls.map(call => call.arguments), [
      [IPC_CHANNELS.REGIME_PREVIEW_LADDER, {}, 'cryptocom', 'CRO_USD'],
    ]);
  });

  it('forwards only validated draft settings and rejects an out-of-range preview', async () => {
    const request = mock.fn(async (_channel, _payload) => ({ success: true }));
    const app = setupApp(request);
    const route = 'GET /api/:exchange/regime/preview-ladder';
    const req = reqFor({});
    req.query.ladderMinSpacingPct = '1.25';
    req.query.ladderSizeMode = 'linear';
    assert.equal((await invoke(app, route, req)).statusCode, 200);
    assert.deepEqual(request.mock.calls[0].arguments[1], {
      settings: { ladderMinSpacingPct: 1.25, ladderSizeMode: 'linear' },
    });
    req.query.ladderMinSpacingPct = '50';
    assert.equal((await invoke(app, route, req)).statusCode, 400);
    assert.equal(request.mock.calls.length, 1);
  });

  it('forwards a one-off target floor and rejects a malformed one', async () => {
    const request = mock.fn(async (_channel, _payload) => ({ success: true }));
    const app = setupApp(request);
    const route = 'GET /api/:exchange/regime/preview-ladder';
    const req = reqFor({});
    req.query.floorPrice = '0.075';
    assert.equal((await invoke(app, route, req)).statusCode, 200);
    assert.deepEqual(request.mock.calls[0].arguments[1], { floorPrice: 0.075 });
    for (const bad of ['0', '-1', 'abc', '']) {
      req.query.floorPrice = bad;
      assert.equal((await invoke(app, route, req)).statusCode, 400, bad);
    }
    assert.equal(request.mock.calls.length, 1);
  });

  it('forwards the previewed target floor with the rebuild', async () => {
    const request = mock.fn(async (_channel, _payload) => ({ success: true }));
    const app = setupApp(request);
    const route = 'POST /api/:exchange/regime/rebuild-ladder';
    const req = reqFor({ settings: { ladderSizeMode: 'linear' }, floorPrice: 0.075 });
    assert.equal((await invoke(app, route, req)).statusCode, 200);
    assert.deepEqual(request.mock.calls[0].arguments[1], { settings: { ladderSizeMode: 'linear' }, floorPrice: 0.075 });
    assert.equal((await invoke(app, route, reqFor({ floorPrice: 'x' }))).statusCode, 400);
    assert.equal(request.mock.calls.length, 1);
  });
});

describe('long-running engine commands carry an IPC deadline the operation fits in', () => {
  afterEach(() => { mock.restoreAll(); configUtils._resetConfigCacheForTests(); delete require.cache[ROUTES_PATH]; });  const { LADDER_WAIT_MS, FILL_DRAIN_MS } = require('../src/engine/engine-locks');
  const { DEFAULT_TIMEOUT } = require('../src/ipc/ipc-protocol');

  // A deadline the engine outlives makes the gateway report "Engine
  // unavailable" for work that is still running; the operator retries and the
  // engine queues the same ladder sweep again (withLadderLock).
  for (const [route, channel, floor] of [
    ['POST /api/:exchange/regime/rebuild-ladder', 'regime:rebuild-ladder', LADDER_WAIT_MS],
    ['POST /api/:exchange/regime/cancel-ladder', 'regime:cancel-ladder', LADDER_WAIT_MS],
    ['POST /api/:exchange/regime/reset-cycle', 'regime:reset-cycle', LADDER_WAIT_MS],
    ['POST /api/:exchange/regime/rollup-all', 'regime:rollup-all', 300_000],
    ['POST /api/:exchange/regime/start', 'regime:start', FILL_DRAIN_MS + DEFAULT_TIMEOUT],
    ['POST /api/:exchange/regime/stop', 'regime:stop', FILL_DRAIN_MS + DEFAULT_TIMEOUT],
  ]) {
    it(`${route} waits at least ${floor}ms for ${channel}`, async () => {
      const calls = [];
      const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ success: true }); });
      const res = await invoke(app, route, reqFor({}));
      assert.equal(res.statusCode, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], channel);
      assert.equal(calls[0][3], 'CRO_USD');
      assert.equal(typeof calls[0][4], 'number');
      assert.ok(calls[0][4] >= floor, `${channel} deadline ${calls[0][4]} < ${floor}`);
    });
  }
});

describe('engine IPC failure contract (architecture #10)', () => {
  afterEach(() => mock.restoreAll());

  const withCode = (message, code) => Object.assign(new Error(message), { code });
  const route = 'POST /api/:exchange/regime/resume';

  it('maps transport and timeout failures to 503 with the "Engine unavailable:" prefix', async () => {
    for (const code of ['transport', 'timeout']) {
      const app = setupApp(() => Promise.reject(withCode('socket gone', code)));
      const res = await invoke(app, route, reqFor({}));
      assert.equal(res.statusCode, 503, code);
      assert.equal(res.body.error, 'Engine unavailable: socket gone');
      mock.restoreAll();
    }
  });

  it('preserves 503 preview, stop and status refusals without an offline fallback', async () => {
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
    const reply = { success: false, code: 'engine-initializing', statusCode: 503, error: 'Engine is starting' };
    const app = setupApp(() => Promise.resolve(reply));
    for (const endpoint of ['GET /api/:exchange/regime/preview-ladder', 'POST /api/:exchange/regime/stop', 'GET /api/:exchange/regime/status']) {
      const res = await invoke(app, endpoint, reqFor({}));
      assert.equal(res.statusCode, 503, endpoint);
      assert.deepEqual(res.body, reply);
      assert.equal(res.body.engineDown, undefined);
    }
    assert.equal(statusMock.mock.calls.length, 0);
  });

  for (const code of ['maintenance-in-progress', 'restore-incomplete-recovery', 'engine-initializing', 'engine-shutting-down']) {
    it(`preserves ${code} as 503 on status and resume without reading offline state`, async () => {
      const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
      const reply = { success: false, code, statusCode: 503, error: 'Engine request refused' };
      const app = setupApp(() => Promise.resolve(reply));

      for (const endpoint of ['GET /api/:exchange/regime/status', route]) {
        const res = await invoke(app, endpoint, reqFor({}));
        assert.equal(res.statusCode, 503, endpoint);
        assert.deepEqual(res.body, reply);
      }
      assert.equal(statusMock.mock.calls.length, 0);
    });
  }

  it('maps a handler throw inside a healthy engine to 500 and relays its message', async () => {
    const app = setupApp(() => Promise.reject(withCode('TypeError: cannot read /secret/path', 'handler')));
    const res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error, 'Engine error: TypeError: cannot read /secret/path');
  });

  it('does not serve an offline status or claim engineDown when the engine handler threw', async () => {
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
    const app = setupApp(() => Promise.reject(withCode('boom', 'handler')));
    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.engineDown, undefined);
    assert.equal(statusMock.mock.calls.length, 0);
  });

  it('derives a domain reply status from its statusCode, never from the word "unavailable"', async () => {
    let app = setupApp(() => Promise.resolve({ success: false, error: 'Ledger unavailable right now' }));
    let res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 400);
    mock.restoreAll();

    app = setupApp(() => Promise.resolve({ success: false, error: 'upstream down', statusCode: 503 }));
    res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error, 'upstream down');
  });

  it('keeps the failure marker out of the JSON body', async () => {
    const app = setupApp(() => Promise.reject(new Error('plain rejection')));
    const res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, error: 'Engine unavailable: plain rejection' });
  });
});

describe('regime operator and dry-run route forwarding', () => {
  afterEach(() => mock.restoreAll());

  for (const [method, endpoint, channel, payload, reply] of [
    ['POST', 'resume-drawdown', IPC_CHANNELS.REGIME_RESUME_DRAWDOWN, {}, { success: true, message: 'Drawdown resumed' }],
    ['GET', 'manual-trades', IPC_CHANNELS.REGIME_MANUAL_TRADES, {}, { success: true, trades: [{ id: 'trade-1' }] }],
    ['POST', 'manual-trade/:tradeId/check', IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, { tradeId: 'trade-1' },
      { success: true, trade: { id: 'trade-1', status: 'pending' } }],
    ['POST', 'dry-run/reset', IPC_CHANNELS.REGIME_DRY_RUN_RESET, {}, { success: true, status: { cyclesCompleted: 0 } }],
    ['DELETE', 'manual-trade/:tradeId', IPC_CHANNELS.REGIME_MANUAL_TRADE_DELETE, { tradeId: 'trade-1' },
      { success: true, tradeId: 'trade-1' }],
  ]) {
    it(`${method} /regime/${endpoint} forwards its payload and returns the IPC reply`, async () => {
      const request = mock.fn(async () => reply);
      const app = setupApp(request);
      const req = reqFor({ reason: 'Operator review', tradeId: 'ignored-body-id' });
      const res = await invoke(app, `${method} /api/:exchange/regime/${endpoint}`, {
        ...req, params: { ...req.params, tradeId: 'trade-1' },
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, reply);
      // The check route runs a recovery sweep plus an exchange lookup, so it carries the 60 s deadline.
      const timeoutArgs = endpoint === 'manual-trade/:tradeId/check' ? [60_000] : [];
      assert.deepEqual(request.mock.calls.map((call) => call.arguments), [
        [channel, payload, 'cryptocom', 'CRO_USD', ...timeoutArgs],
      ]);
    });
  }

  it('returns the live-mode dry-run reset refusal as HTTP 400', async () => {
    const reply = { success: false, error: 'Not in dry-run mode' };
    const app = setupApp(async () => reply);

    const res = await invoke(app, 'POST /api/:exchange/regime/dry-run/reset', reqFor({}));

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, reply);
  });

  it('forwards split preview, split, sell-now and undo requests with their full IPC argument lists', async () => {
    const request = mock.fn(async () => ({ success: true }));
    const app = setupApp(request);

    const preview = await invoke(app, 'GET /api/:exchange/regime/split-body-preview', {
      ...reqFor({}), query: { pair: 'CRO_USD', bodyId: ' body-1 ' },
    });
    const split = await invoke(app, 'POST /api/:exchange/regime/split-body',
      reqFor({ bodyId: ' body-1 ', movedOrderIds: [' buy-1 ', 'buy-2'] }));
    const sellNowPrice = await invoke(app, 'POST /api/:exchange/regime/set-body-tp',
      reqFor({ bodyId: 'body-1', limitPrice: 0.05, sellNow: true }));
    const sellNowPct = await invoke(app, 'POST /api/:exchange/regime/set-body-tp',
      reqFor({ bodyId: 'body-1', tpPct: 3, sellNow: true }));
    const notSellNow = await invoke(app, 'POST /api/:exchange/regime/set-body-tp',
      reqFor({ bodyId: 'body-1', tpPct: 3, sellNow: 'false' }));
    const undo = await invoke(app, 'POST /api/:exchange/regime/undismiss-fills',
      reqFor({ orderIds: [' order-1 ', 'order-2'] }));

    assert.deepEqual([preview, split, sellNowPrice, sellNowPct, notSellNow, undo].map((res) => res.statusCode), [
      200, 200, 200, 200, 200, 200,
    ]);
    assert.deepEqual(request.mock.calls.map((call) => call.arguments), [
      [IPC_CHANNELS.REGIME_SPLIT_BODY_PREVIEW, { bodyId: 'body-1' }, 'cryptocom', 'CRO_USD'],
      [IPC_CHANNELS.REGIME_SPLIT_BODY, { bodyId: 'body-1', movedOrderIds: ['buy-1', 'buy-2'] }, 'cryptocom', 'CRO_USD', 60_000],
      [IPC_CHANNELS.REGIME_SET_BODY_TP, { bodyId: 'body-1', limitPrice: 0.05, sellNow: true }, 'cryptocom', 'CRO_USD', 60_000],
      [IPC_CHANNELS.REGIME_SET_BODY_TP, { bodyId: 'body-1', tpPct: 3, sellNow: true }, 'cryptocom', 'CRO_USD', 60_000],
      [IPC_CHANNELS.REGIME_SET_BODY_TP, { bodyId: 'body-1', tpPct: 3 }, 'cryptocom', 'CRO_USD', 60_000],
      [IPC_CHANNELS.REGIME_UNDISMISS_FILLS, { orderIds: ['order-1', 'order-2'] }, 'cryptocom', 'CRO_USD'],
    ]);
  });

  for (const movedOrderIds of [undefined, [], 'buy-1', ['buy-1', '   ']]) {
    it(`rejects split-body with movedOrderIds ${JSON.stringify(movedOrderIds)} without calling IPC`, async () => {
      const app = setupApp(() => assert.fail('invalid split reached IPC'));

      const res = await invoke(app, 'POST /api/:exchange/regime/split-body', reqFor({ bodyId: 'body-1', movedOrderIds }));

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /movedOrderIds must be a non-empty list of buy order ids/);
    });
  }
});

describe('POST /api/regime/bulk', () => {
  afterEach(() => mock.restoreAll());

  const MULTI_FUND_CONFIG = {
    exchanges: {
      coinbase: {
        pairs: {
          'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: true, regime: { enabled: true, baseSizeUsdc: 10 } },
          'ETH-USDC': { productId: 'ETH-USDC', enabled: true, dryRun: true, regime: { enabled: true, baseSizeUsdc: 10 } },
          'SOL-USDC': { productId: 'SOL-USDC', enabled: true, dryRun: true, regime: { enabled: true, baseSizeUsdc: 10 } },
          'LINK-USDC': { productId: 'LINK-USDC', enabled: true, dryRun: true, regime: { enabled: true, baseSizeUsdc: 10 } },
        },
      },
      gemini: {
        pairs: {
          BTCUSD: { productId: 'BTCUSD', enabled: true, dryRun: true, regime: { enabled: true, baseSizeUsdc: 10 } },
        },
      },
    },
  };

  const setupMultiApp = (ipcByExchange) => {
    const registerRegimeRoutes = requireFreshRoutes();
    setupFsMocks(MULTI_FUND_CONFIG);
    const app = createFakeApp();
    registerRegimeRoutes(app, { exchangeIPCMap: ipcByExchange });
    return app;
  };

  it('rejects invalid actions and missing or empty targets with 400', async () => {
    const app = setupMultiApp({
      coinbase: { request: () => assert.fail('invalid bulk request reached IPC') },
    });

    for (const body of [
      { action: 'close', targets: [{ exchange: 'coinbase', pair: 'BTC-USDC' }] },
      { action: 'invalid', targets: [{ exchange: 'coinbase', pair: 'BTC-USDC' }] },
      { action: 'stop', targets: [] },
      { action: 'stop', targets: 'BTC-USDC' },
      {},
    ]) {
      const res = await invoke(app, 'POST /api/regime/bulk', { body });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
    }
  });

  it('forwards start, stop, and reopen commands across mixed exchanges with LIFECYCLE_TIMEOUT_MS and logs one consolidated audit entry', async () => {
    const loggerModule = require('../src/logger');
    const infoLogs = [];
    mock.method(loggerModule, 'createContextLogger', (ctx) => ({
      info: (msg, data) => infoLogs.push({ ctx, msg, data }),
      warn: (msg, data) => infoLogs.push({ ctx, msg, data }),
      error: (msg, data) => infoLogs.push({ ctx, msg, data }),
    }));

    const coinbaseReq = mock.fn(async (_channel, _payload, exchange, pair) => ({
      success: true,
      status: { isRunning: true, exchange, pair },
    }));
    const geminiReq = mock.fn(async (_channel, _payload, exchange, pair) => ({
      success: true,
      status: { isRunning: true, exchange, pair },
    }));
    const app = setupMultiApp({
      coinbase: { request: coinbaseReq },
      gemini: { request: geminiReq },
    });

    const { FILL_DRAIN_MS } = require('../src/engine/engine-locks');
    const expectedTimeout = FILL_DRAIN_MS + 50_000;

    const res = await invoke(app, 'POST /api/regime/bulk', {
      body: {
        action: 'start',
        targets: [
          { exchange: 'coinbase', pair: 'BTC-USDC' },
          { exchange: 'gemini', pair: 'BTCUSD' },
        ],
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.action, 'start');
    assert.deepEqual(res.body.summary, { total: 2, succeeded: 2, failed: 0 });
    assert.equal(res.body.results.length, 2);
    assert.equal(res.body.results[0].exchange, 'coinbase');
    assert.equal(res.body.results[0].pair, 'BTC-USDC');
    assert.equal(res.body.results[0].success, true);
    assert.equal(res.body.results[1].exchange, 'gemini');
    assert.equal(res.body.results[1].pair, 'BTCUSD');
    assert.equal(res.body.results[1].success, true);

    assert.deepEqual(coinbaseReq.mock.calls[0].arguments, [
      IPC_CHANNELS.REGIME_START, {}, 'coinbase', 'BTC-USDC', expectedTimeout,
    ]);
    assert.deepEqual(geminiReq.mock.calls[0].arguments, [
      IPC_CHANNELS.REGIME_START, {}, 'gemini', 'BTCUSD', expectedTimeout,
    ]);

    const bulkAudits = infoLogs.filter((entry) => entry.data?.action === 'bulk-regime-action');
    assert.equal(bulkAudits.length, 1);
    assert.equal(bulkAudits[0].data.bulkAction, 'start');
    assert.equal(bulkAudits[0].data.succeeded, 2);
    assert.equal(bulkAudits[0].data.failed, 0);
  });

  it('bounds concurrent IPC calls per exchange while allowing different exchanges in parallel', async () => {
    let coinbaseInFlight = 0;
    let coinbaseMaxInFlight = 0;
    let geminiStartedWhileCoinbaseBusy = false;

    const coinbaseReq = mock.fn(async (_channel, _payload, _exchange, pair) => {
      coinbaseInFlight += 1;
      coinbaseMaxInFlight = Math.max(coinbaseMaxInFlight, coinbaseInFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      coinbaseInFlight -= 1;
      return { success: true, status: { isRunning: false, pair } };
    });
    const geminiReq = mock.fn(async () => {
      if (coinbaseInFlight > 0) geminiStartedWhileCoinbaseBusy = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { success: true, status: { isRunning: false } };
    });

    const app = setupMultiApp({
      coinbase: { request: coinbaseReq },
      gemini: { request: geminiReq },
    });

    const res = await invoke(app, 'POST /api/regime/bulk', {
      body: {
        action: 'stop',
        targets: [
          { exchange: 'coinbase', pair: 'BTC-USDC' },
          { exchange: 'coinbase', pair: 'ETH-USDC' },
          { exchange: 'coinbase', pair: 'SOL-USDC' },
          { exchange: 'gemini', pair: 'BTCUSD' },
        ],
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(coinbaseMaxInFlight, 2);
    assert.equal(geminiStartedWhileCoinbaseBusy, true);
  });

  it('reports per-fund validation, duplicate, and IPC failures without aborting healthy funds', async () => {
    const coinbaseReq = mock.fn(async (_channel, _payload, _exchange, pair) => {
      if (pair === 'ETH-USDC') return { success: false, statusCode: 409, error: 'Already active' };
      return { success: true, status: { lifecycle: { lifecycle: 'active' } } };
    });
    const geminiReq = mock.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });

    const app = setupMultiApp({
      coinbase: { request: coinbaseReq },
      gemini: { request: geminiReq },
    });

    const res = await invoke(app, 'POST /api/regime/bulk', {
      body: {
        action: 'reopen',
        targets: [
          { exchange: 'coinbase', pair: 'BTC-USDC' },
          { exchange: 'coinbase', pair: 'BTC-USDC' },
          { exchange: 'coinbase', pair: 'ETH-USDC' },
          { exchange: 'coinbase', pair: 'DOGE-USDC' },
          { exchange: 'unknown', pair: 'BTC-USDC' },
          { exchange: 'gemini', pair: 'BTCUSD' },
        ],
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, false);
    assert.deepEqual(res.body.summary, { total: 6, succeeded: 1, failed: 5 });
    assert.equal(res.body.results[0].success, true);
    assert.equal(res.body.results[1].success, false);
    assert.match(res.body.results[1].error, /Duplicate/);
    assert.equal(res.body.results[2].success, false);
    assert.equal(res.body.results[2].statusCode, 409);
    assert.equal(res.body.results[2].error, 'Already active');
    assert.equal(res.body.results[3].success, false);
    assert.equal(res.body.results[3].statusCode, 400);
    assert.equal(res.body.results[4].success, false);
    assert.match(res.body.results[4].error, /Unknown exchange/);
    assert.equal(res.body.results[5].success, false);
    assert.equal(res.body.results[5].statusCode, 503);
    assert.match(res.body.results[5].error, /ECONNREFUSED/);
  });

  it('shares the per-exchange concurrency cap across concurrent bulk batches and single lifecycle calls', async () => {
    let coinbaseInFlight = 0;
    let coinbaseMaxInFlight = 0;
    const coinbaseReq = mock.fn(async (_channel, _payload, _exchange, pair) => {
      coinbaseInFlight += 1;
      coinbaseMaxInFlight = Math.max(coinbaseMaxInFlight, coinbaseInFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      coinbaseInFlight -= 1;
      return { success: true, status: { isRunning: true, pair } };
    });

    const app = setupMultiApp({
      coinbase: { request: coinbaseReq },
    });

    // Two concurrent bulk batches of 2 disjoint same-exchange funds + 1 concurrent single start = 5 coinbase IPC calls
    const [batchA, batchB, singleStart] = await Promise.all([
      invoke(app, 'POST /api/regime/bulk', {
        body: {
          action: 'stop',
          targets: [
            { exchange: 'coinbase', pair: 'BTC-USDC' },
            { exchange: 'coinbase', pair: 'ETH-USDC' },
          ],
        },
      }),
      invoke(app, 'POST /api/regime/bulk', {
        body: {
          action: 'stop',
          targets: [
            { exchange: 'coinbase', pair: 'SOL-USDC' },
            { exchange: 'coinbase', pair: 'LINK-USDC' },
          ],
        },
      }),
      invoke(app, 'POST /api/:exchange/regime/start', {
        params: { exchange: 'coinbase' },
        query: { pair: 'BTC-USDC' },
        body: {},
      }),
    ]);

    assert.equal(batchA.statusCode, 200);
    assert.equal(batchB.statusCode, 200);
    assert.equal(singleStart.statusCode, 200);
    assert.equal(batchA.body.success, true);
    assert.equal(batchB.body.success, true);
    assert.equal(coinbaseReq.mock.callCount(), 5);
    assert.equal(coinbaseMaxInFlight, 2);
  });

  it('defaults bulk reopen to expectedLifecycle=draining and rejects closed rows atomically with 409', async () => {
    const savedByPair = {
      'BTC-USDC': { position: { lifecycle: 'draining', lifecycleReason: 'closing' } },
      'ETH-USDC': { position: { lifecycle: 'closed', lifecycleReason: 'auto-closed while queued' } },
    };
    const handlers = new Map();
    const persisted = [];
    registerRegimeIpcHandlers({ onRequest: (name, handler) => handlers.set(name, handler) }, {
      LIFECYCLE: { ACTIVE: 'active', DRAINING: 'draining', CLOSED: 'closed' },
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}/${pair}`,
      regimeEngines: new Map(),
      isDryRunFund: () => false,
      loadRegimeStateSafe: (_exchange, pair) => ({ state: savedByPair[pair], error: null }),
      saveFundRegimeState: (_exchange, pair, state) => persisted.push({ pair, lifecycle: state.position.lifecycle }),
      getFundConfig: () => ({ dryRun: false }),
      ioProxy: { emit: () => {} },
      logger: () => ({ info: () => {} }),
      fundLabel: (ex, pair) => `${ex}/${pair}`,
    });

    const coinbaseReq = mock.fn((channel, payload, exchange, pair) => handlers.get(channel)(payload, exchange, pair));
    const app = setupMultiApp({
      coinbase: { request: coinbaseReq },
    });

    const res = await invoke(app, 'POST /api/regime/bulk', {
      body: {
        action: 'reopen',
        targets: [
          { exchange: 'coinbase', pair: 'BTC-USDC' },
          { exchange: 'coinbase', pair: 'ETH-USDC' },
        ],
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, false);
    assert.deepEqual(res.body.summary, { total: 2, succeeded: 1, failed: 1 });
    assert.equal(res.body.results[0].success, true);
    assert.equal(res.body.results[1].success, false);
    assert.equal(res.body.results[1].statusCode, 409);
    assert.match(res.body.results[1].error, /lifecycle is closed, expected draining/);
    // BTC-USDC was reactivated; ETH-USDC remained closed and was never persisted
    assert.equal(savedByPair['BTC-USDC'].position.lifecycle, 'active');
    assert.equal(savedByPair['ETH-USDC'].position.lifecycle, 'closed');
    assert.deepEqual(persisted, [{ pair: 'BTC-USDC', lifecycle: 'active' }]);
    assert.deepEqual(coinbaseReq.mock.calls[0].arguments[1], { expectedLifecycle: 'draining' });
    assert.deepEqual(coinbaseReq.mock.calls[1].arguments[1], { expectedLifecycle: 'draining' });

    // Invalid expectedLifecycle is rejected with 400 before IPC
    const badExpected = await invoke(app, 'POST /api/regime/bulk', {
      body: {
        action: 'reopen',
        expectedLifecycle: 'active',
        targets: [{ exchange: 'coinbase', pair: 'BTC-USDC' }],
      },
    });
    assert.equal(badExpected.statusCode, 400);
    assert.equal(coinbaseReq.mock.callCount(), 2);

    // Single-fund reopen also forwards expectedLifecycle when provided
    const singleRejected = await invoke(app, 'POST /api/:exchange/regime/reopen', {
      params: { exchange: 'coinbase' },
      query: { pair: 'ETH-USDC' },
      body: { expectedLifecycle: 'draining' },
    });
    assert.equal(singleRejected.statusCode, 409);
    assert.equal(savedByPair['ETH-USDC'].position.lifecycle, 'closed');
  });

  it('rejects queued mode drift (Dry Run -> Live behind FIFO limiter) with 409 without dispatching engine start', async () => {
    const { registerEngineLifecycleHandlers } = require('../src/engine/engine-lifecycle-handlers');
    const handlers = new Map();
    const regimeEngines = new Map();
    const dryRunByPair = {
      'BTC-USDC': true,
      'ETH-USDC': true,
      'SOL-USDC': true,
    };
    /** @type {Record<string, PromiseWithResolvers<void>>} */
    const startGates = {
      'BTC-USDC': Promise.withResolvers(),
      'ETH-USDC': Promise.withResolvers(),
    };
    const createdEngines = [];
    const startedEngines = [];

    registerEngineLifecycleHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, /** @type {any} */ ({
      regimeEngines,
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}::${pair}`,
      fundLabel: (exchange, pair) => `${exchange}/${pair}`,
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      getFundConfig: (exchange, pair) => ({ exchange, pair, dryRun: dryRunByPair[pair] === true }),
      isDryRunFund: (_exchange, pair) => dryRunByPair[pair] === true,
      getAdapter: () => ({ hasValidKeys: () => true }),
      loadFundRegimeState: () => ({ position: { lifecycle: 'active' } }),
      LIFECYCLE: { ACTIVE: 'active', DRAINING: 'draining', CLOSED: 'closed' },
      createRegimeEngine: (exchange, pair, fundConfig) => {
        createdEngines.push({ pair, dryRun: fundConfig.dryRun });
        return {
          isDryRun: fundConfig.dryRun === true,
          start: async () => {
            startedEngines.push({ pair, dryRun: fundConfig.dryRun });
            if (startGates[pair]) await startGates[pair].promise;
            return { success: true };
          },
          stop: async () => ({}),
          getStatus: () => ({ isRunning: true, isDryRun: fundConfig.dryRun === true }),
        };
      },
      createEngineCallbacks: () => ({}),
      startMarketDataService: async () => ({ success: true }),
      stopMarketDataService: () => {},
      invalidateStandaloneLedger: () => {},
      saveRegimeRunningFlag: () => {},
    }));

    const ipcDispatched = [];
    const coinbaseReq = mock.fn((channel, payload, exchange, pair) => {
      ipcDispatched.push({ channel, payload, pair });
      return handlers.get(channel)(payload, exchange, pair);
    });
    const app = setupMultiApp({
      coinbase: { request: coinbaseReq },
    });

    // Submit 3 Coinbase starts with confirmed expectedDryRun: true.
    // BTC-USDC and ETH-USDC fill the shared FIFO cap-2 limiter; SOL-USDC is queued.
    const bulkPromise = invoke(app, 'POST /api/regime/bulk', {
      body: {
        action: 'start',
        targets: [
          { exchange: 'coinbase', pair: 'BTC-USDC', expectedDryRun: true },
          { exchange: 'coinbase', pair: 'ETH-USDC', expectedDryRun: true },
          { exchange: 'coinbase', pair: 'SOL-USDC', expectedDryRun: true },
        ],
      },
    });

    // Wait until the first two targets are actively running inside engine.start()
    // while SOL-USDC is still queued behind the FIFO cap-2 limiter.
    for (let i = 0; i < 20 && startedEngines.length < 2; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(startedEngines.map((e) => e.pair), ['BTC-USDC', 'ETH-USDC']);
    assert.equal(ipcDispatched.some((entry) => entry.pair === 'SOL-USDC'), false);

    // Another authorized tab flips stopped SOL-USDC from Dry-Run -> Live while queued!
    dryRunByPair['SOL-USDC'] = false;

    // Release the two in-flight starts so queued SOL-USDC reaches engine admission.
    startGates['BTC-USDC'].resolve();
    startGates['ETH-USDC'].resolve();

    const res = await bulkPromise;
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, false);
    assert.deepEqual(res.body.summary, { total: 3, succeeded: 2, failed: 1 });
    assert.equal(res.body.results[0].success, true);
    assert.equal(res.body.results[1].success, true);
    assert.equal(res.body.results[2].success, false);
    assert.equal(res.body.results[2].statusCode, 409);
    assert.match(res.body.results[2].error, /Fund mode is Live, expected Dry-Run/);

    // SOL-USDC must never have created or started an engine.
    assert.deepEqual(createdEngines, [
      { pair: 'BTC-USDC', dryRun: true },
      { pair: 'ETH-USDC', dryRun: true },
    ]);
    assert.deepEqual(startedEngines, [
      { pair: 'BTC-USDC', dryRun: true },
      { pair: 'ETH-USDC', dryRun: true },
    ]);
    assert.equal(regimeEngines.has('coinbase::SOL-USDC'), false);

    // Non-boolean expectedDryRun is rejected per-target with 400 before IPC
    const badBulk = await invoke(app, 'POST /api/regime/bulk', {
      body: {
        action: 'start',
        targets: [{ exchange: 'coinbase', pair: 'SOL-USDC', expectedDryRun: 'true' }],
      },
    });
    assert.equal(badBulk.statusCode, 200);
    assert.equal(badBulk.body.results[0].success, false);
    assert.equal(badBulk.body.results[0].statusCode, 400);
    assert.match(badBulk.body.results[0].error, /expectedDryRun must be a boolean/);
    assert.equal(coinbaseReq.mock.callCount(), 3);

    // Single-fund start/stop also validate and forward expectedDryRun
    const singleBad = await invoke(app, 'POST /api/:exchange/regime/start', {
      params: { exchange: 'coinbase' },
      query: { pair: 'SOL-USDC' },
      body: { expectedDryRun: 'yes' },
    });
    assert.equal(singleBad.statusCode, 400);
    const singleConflict = await invoke(app, 'POST /api/:exchange/regime/start', {
      params: { exchange: 'coinbase' },
      query: { pair: 'SOL-USDC' },
      body: { expectedDryRun: true },
    });
    assert.equal(singleConflict.statusCode, 409);
    assert.equal(regimeEngines.has('coinbase::SOL-USDC'), false);
  });
});

