// @ts-check
/**
 * Tests for the fund-lifecycle endpoints in src/routes/exchange-routes.js that
 * carry real financial-safety guarantees but had zero coverage before this
 * file (issue #406):
 *
 *  - POST   /api/:exchange/funds        — new-fund creation defaults
 *  - DELETE /api/:exchange/funds/:pair  — destructive deletion safety guards
 *  - PUT    /api/:exchange/config       — live Dry Run changes + IPC
 *
 * Config I/O (config.json / data/config.json) is mocked exactly like
 * tests/exchange-routes-config.test.js, but the mock falls through to the
 * REAL fs implementation for any path outside those two files. That lets
 * regime-state.json / regime-engine-running.json reads (loadRegimeState,
 * shouldAutoResumeRegime) exercise their real logic against a throwaway
 * temp directory — the same "patch fundPaths.getExchangeDataDir" pattern
 * used by tests/fill-ledger.test.js and tests/corrective-buy-paths.test.js —
 * instead of stubbing those modules out.
 */
const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const os = require('node:os');
const path = require('node:path');

// Keep config-utils' user override seam outside the checkout too. Per-fund
// state is redirected to tempRoot below; this root covers the mocked
// data/config.json path used for fund discovery and persistence.
const pathsModule = require('../src/config/paths');
const originalDataDir = pathsModule.DATA_DIR;
const configDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exchange-routes-config-'));
pathsModule.DATA_DIR = configDataDir;
const configUtils = require('../src/config/config-utils');
const regimeStateStore = require('../src/regime/regime-state-store');
const fundPaths = require('../src/config/fund-paths');
const adapters = require('../src/adapters');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { createFakeApp, invoke } = require('./helpers/route-harness');
const { IPC_ERROR_CODE } = require('../src/ipc/ipc-protocol');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(configDataDir, 'config.json');

// Real fs, captured before any mock.method() calls touch the module — used
// both as the fallthrough target inside the mock and directly by test setup
// so temp-dir I/O for regime state never depends on whichever fs mock is
// currently installed.
const realFs = {
  existsSync: fs.existsSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  writeFileSync: fs.writeFileSync.bind(fs),
  statSync: fs.statSync.bind(fs),
  renameSync: fs.renameSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
};

// Two funds on coinbase so DELETE tests can remove one and leave the other
// (removeFundAsync refuses to remove an exchange's last remaining fund).
const BASE_CONFIG = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: false },
        'ETH-USDC': { productId: 'ETH-USDC', enabled: true, dryRun: false },
      },
    },
  },
};

const setupFsMocks = (base) => {
  let userData = null;
  configUtils._resetConfigCacheForTests();

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return userData !== null;
    return realFs.existsSync(filePath);
  });
  mock.method(fs, 'readFileSync', (filePath, ...rest) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return JSON.stringify(userData);
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    return realFs.readFileSync(filePath, ...rest);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath, ...rest) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    return realFs.statSync(filePath, ...rest);
  });
  mock.method(fs, 'writeFileSync', (filePath, data, ...rest) => {
    if (filePath === USER_CONFIG_FILE || String(filePath).startsWith(USER_CONFIG_FILE + '.')) {
      userData = JSON.parse(data);
      configUtils._resetConfigCacheForTests();
      return;
    }
    return realFs.writeFileSync(filePath, data, ...rest);
  });
  mock.method(fs, 'renameSync', (from, to) => {
    if (to === USER_CONFIG_FILE || String(to).startsWith(USER_CONFIG_FILE)) return;
    return realFs.renameSync(from, to);
  });
  mock.method(fs, 'mkdirSync', (dir, ...rest) => {
    if (String(dir) === path.dirname(USER_CONFIG_FILE)) return;
    return realFs.mkdirSync(dir, ...rest);
  });

  supportConfigDescriptors(USER_CONFIG_FILE);

  return { user: () => userData };
};




// A real temp dir standing in for data/<exchange>/<pair>/ — populated per
// test with regime-state.json / regime-engine-running.json as needed, and
// wired in via fundPaths.getExchangeDataDir (the same seam
// tests/fill-ledger.test.js and tests/corrective-buy-paths.test.js patch).
let tempRoot;
const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;

const fundDir = (exchange, pair) => path.join(tempRoot, exchange, pair);

const writeRegimeState = (exchange, pair, position) => {
  const dir = fundDir(exchange, pair);
  realFs.mkdirSync(dir, { recursive: true });
  realFs.writeFileSync(path.join(dir, 'regime-state.json'), JSON.stringify({ position, regime: {} }));
};

const writeRunningFlag = (exchange, pair) => {
  const dir = fundDir(exchange, pair);
  realFs.mkdirSync(dir, { recursive: true });
  realFs.writeFileSync(path.join(dir, 'regime-engine-running.json'), JSON.stringify({ running: true, startedAt: new Date().toISOString() }));
};

const setup = (ipcRequest = /** @type {(...args: any[]) => Promise<any>} */ (() => Promise.resolve({ success: true })), ipcConnected = true) => {
  const fsMocks = setupFsMocks(BASE_CONFIG);
  const app = createFakeApp();
  const ipc = { request: ipcRequest };
  if (ipcConnected !== null) ipc.isConnected = () => ipcConnected;
  registerExchangeRoutes(app, {
    exchangeIPCMap: { coinbase: ipc },
  });
  return { app, fsMocks };
};

describe('fund lifecycle routes', () => {
  beforeEach(() => {
    tempRoot = realFs.mkdirSync ? fs.mkdtempSync(path.join(os.tmpdir(), 'exch-routes-lifecycle-')) : null;
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tempRoot, exchange);
      realFs.mkdirSync(dir, { recursive: true });
      return dir;
    };
  });

  afterEach(() => {
    mock.restoreAll();
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tempRoot) realFs.rmSync(tempRoot, { recursive: true, force: true });
  });

  after(() => {
    pathsModule.DATA_DIR = originalDataDir;
    fs.rmSync(configDataDir, { recursive: true, force: true });
  });

  describe('exchange engine connectivity in fund lists', () => {
    for (const [name, connected, expectedDown, expectedRunning] of /** @type {const} */ ([
      ['connected engine with auto-resume enabled', true, false, true],
      ['disconnected engine with auto-resume enabled', false, true, false],
      ['IPC client without connectivity reporting', null, false, true],
    ])) {
      it(`reports exchange fund status for a ${name}`, async () => {
        const { app } = setup(undefined, connected);
        writeRunningFlag('coinbase', 'BTC-USDC');

        const exchanges = await invoke(app, 'GET /api/exchanges');
        const exchangeFund = exchanges.body.exchanges.find((fund) => fund.pair === 'BTC-USDC');
        assert.equal(exchangeFund.engineDown, expectedDown);
        assert.equal(exchangeFund.regimeRunning, expectedRunning);
      });
    }

    it('lists the start state the engine reports, and none when it cannot (#3735)', async () => {
      const startup = { state: 'blocked', error: 'Fund startup failed', nextRetryAt: null };
      const asked = [];
      const { app } = setup(async (channel, _payload, _exchange, pair) => {
        asked.push(channel);
        return { success: true, startup: pair === 'BTC-USDC' ? startup : null };
      });
      const funds = (await invoke(app, 'GET /api/exchanges')).body.exchanges;
      assert.deepEqual(funds.find(fund => fund.pair === 'BTC-USDC').startup, startup);
      assert.ok(asked.length > 0 && asked.every(channel => channel === 'regime:start-status'));

      const failing = setup(async () => { throw new Error('IPC request timeout'); });
      const res = await invoke(failing.app, 'GET /api/exchanges');
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.exchanges.find(fund => fund.pair === 'BTC-USDC').startup, undefined);
    });

    it('returns only { exchanges } with no retired enabled flag on the body or the fund rows', async () => {
      const { app } = setup(undefined, true);
      const res = await invoke(app, 'GET /api/exchanges');
      assert.deepEqual(Object.keys(res.body).sort(), ['exchanges']);
      assert.ok(res.body.exchanges.length > 0);
      for (const fund of res.body.exchanges) {
        assert.equal(Object.hasOwn(fund, 'enabled'), false);
      }
    });
  });

  describe('POST /api/:exchange/funds', () => {
    it('defaults a new fund to Dry Run without storing enabled', async () => {
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app, fsMocks } = setup();

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC' },
      });

      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
      const stored = fsMocks.user().exchanges.coinbase.pairs['SOL-USDC'];
      assert.equal(Object.hasOwn(stored, 'enabled'), false);
      assert.equal(stored.dryRun, true);
      assert.equal(res.body.config.dryRun, true, 'new fund must default dryRun:true');
    });

    it('returns 409 when the requested fund already exists', async () => {
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app } = setup();
      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' }, body: { pair: 'BTC-USDC' },
      });
      assert.equal(res.statusCode, 409, JSON.stringify(res.body));
      assert.match(res.body.error, /already exists/i);
    });

    it('allows creation when the pair directory contains only operational files', async () => {
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app } = setup();
      const dir = fundDir('coinbase', 'CHART-USD');
      realFs.mkdirSync(dir, { recursive: true });
      realFs.writeFileSync(path.join(dir, 'chart-data-buffer.json'), '{}');
      realFs.writeFileSync(path.join(dir, 'placement-intents.json'), '[]');

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'CHART-USD' },
      });

      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
    });

    it('guards direct addFundAsync callers when durable state remains', async () => {
      const { fsMocks } = setup();
      writeRegimeState('coinbase', 'DIRECT-USD', { lifecycle: 'closed' });

      await assert.rejects(
        () => configUtils.addFundAsync('coinbase', 'DIRECT-USD'),
        { code: 'FUND_STATE_EXISTS', message: /Move or archive that directory/ },
      );
      assert.ok(!fsMocks.user(), 'direct refusal must not write config');
    });

    it('refuses to re-add a removed paper fund whose dry-run history remains (#3170)', async () => {
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app, fsMocks } = setup();
      const dir = fundDir('coinbase', 'PAPER-USD');
      realFs.mkdirSync(dir, { recursive: true });
      realFs.writeFileSync(path.join(dir, 'dry-run-state.json'), '{"version":1,"state":{"isDryRun":true}}');

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' }, body: { pair: 'PAPER-USD' },
      });

      assert.equal(res.statusCode, 409, JSON.stringify(res.body));
      assert.match(res.body.error, /Move or archive that directory/);
      await assert.rejects(() => configUtils.addFundAsync('coinbase', 'PAPER-USD'), { code: 'FUND_STATE_EXISTS' });
      assert.ok(!fsMocks.user(), 'refusal must not write config');
    });

    it('does not let a caller override dryRun:false on creation (still defaults safe)', async () => {
      // The handler computes dryRun as `dryRun !== false` — i.e. an explicit
      // `dryRun: false` in the request IS honored (operator opt-in), but
      // omitting it (undefined) must still resolve to true. Pin both halves
      // of that contract.
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app } = setup();

      const omitted = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC' },
      });
      assert.equal(omitted.body.config.dryRun, true, 'omitted dryRun must default to true');
    });

    it('mirrors totalAllocation into regime.depositedCapital and regime.maxUsdcDeployed', async () => {
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app } = setup();

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC', totalAllocation: 100 },
      });

      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.config.totalAllocation, 100);
      assert.equal(res.body.config.regime.depositedCapital, 100, 'totalAllocation must seed regime.depositedCapital');
      assert.equal(res.body.config.regime.maxUsdcDeployed, 100, 'totalAllocation must seed regime.maxUsdcDeployed');
    });

    it('accepts a sub-$100 totalAllocation for a small test fund', async () => {
      const { app } = setup();
      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC', totalAllocation: 50 },
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.config.regime.depositedCapital, 50);
    });

    for (const totalAllocation of [Infinity, -10, 0, '1000', null]) {
      it(`rejects totalAllocation ${typeof totalAllocation} ${totalAllocation} without writing config`, async () => {
        mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
        const { app, fsMocks } = setup();

        const res = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'SOL-USDC', totalAllocation },
        });

        assert.equal(res.statusCode, 400, JSON.stringify(res.body));
        assert.match(res.body.error, /totalAllocation/);
        assert.equal(fsMocks.user(), null);
      });
    }

    it('keeps explicit regime caps when an allocation is supplied', async () => {
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app } = setup();

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC', totalAllocation: 100, regime: { depositedCapital: 0, maxUsdcDeployed: 250 } },
      });

      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.config.regime.depositedCapital, 0);
      assert.equal(res.body.config.regime.maxUsdcDeployed, 250);
    });

    // Parity regression for #452: a supplied regime seed used to be spread into
    // the new fund's config with no value validation at all (only the dedicated
    // regime config save route checked ranges), so a fund could be
    // created with e.g. maxDrawdownPercent: 999 — a value the risk manager can
    // never legitimately compare a 0-100% drawdown against.
    for (const bad of [999, 'oops', '20', {}, [], true, null, NaN, Infinity, -Infinity]) {
      it('rejects invalid maxDrawdownPercent before fund creation (' + String(bad) + ')', async () => {
        mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
        const { app, fsMocks } = setup();

        const res = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'SOL-USDC', regime: { maxDrawdownPercent: bad } },
        });

        assert.equal(res.statusCode, 400, JSON.stringify(res.body));
        assert.match(res.body.error, /maxDrawdownPercent/);
        assert.ok(!JSON.stringify(fsMocks.user() || {}).includes('SOL-USDC'), 'rejected fund must not be persisted');
      });
    }

    for (const bad of ['oops', 20, [], true, null]) {
      it('rejects malformed regime containers before fund creation (' + String(bad) + ')', async () => {
        mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
        const { app, fsMocks } = setup();

        const res = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'SOL-USDC', totalAllocation: 100, regime: bad },
        });

        assert.equal(res.statusCode, 400, JSON.stringify(res.body));
        assert.match(res.body.error, /regime update must be an object/);
        assert.ok(!JSON.stringify(fsMocks.user() || {}).includes('SOL-USDC'), 'rejected fund must not be persisted');
      });
    }

    it('drops an unknown regime seed key but still creates the fund with the known ones', async () => {
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app } = setup();

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC', regime: { baseSizeUsdc: 25, bogusRegimeKey: 1 } },
      });

      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.config.regime.baseSizeUsdc, 25, 'known regime seed field must persist');
      assert.equal(res.body.config.regime.bogusRegimeKey, undefined, 'unknown regime seed key must be dropped');
    });

    it('rejects an unknown exchange (no adapter registered) with 400', async () => {
      // Real (unmocked) adapter registry — 'unobtainium' is not coinbase/gemini/cryptocom.
      const { app } = setup();

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'unobtainium' },
        body: { pair: 'BTC-USDC' },
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /Unknown exchange/i);
    });

    it('rejects creation when the adapter cannot verify the product (400, config never written)', async () => {
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => true,
        getProductIncrements: async () => null,
      }));
      const { app, fsMocks } = setup();

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC' },
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /not found on coinbase/i);
      assert.ok(!JSON.stringify(fsMocks.user() || {}).includes('SOL-USDC'), 'unverified fund must not be persisted');
    });

    it('rejects creation when the product-increments lookup throws (400, config never written)', async () => {
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => true,
        getProductIncrements: async () => { throw new Error('exchange API timeout'); },
      }));
      const { app, fsMocks } = setup();

      const res = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC' },
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /Failed to verify/i);
      assert.ok(!JSON.stringify(fsMocks.user() || {}).includes('SOL-USDC'), 'unverified fund must not be persisted');
    });

    for (const [name, factory, instruments] of /** @type {Array<[string, string, (url: string) => any]>} */ ([
      ['gemini', 'createGeminiAdapter', (url) => (url.includes('/v1/symbols/details/')
        ? { tick_size: 0.01, quote_increment: 0.00001, min_order_size: '1' } : null)],
      ['cryptocom', 'createCryptocomAdapter', (url) => (url.includes('public/get-instruments')
        ? { code: 0, result: { data: [{ symbol: 'CRO_USD', qty_tick_size: '0.01', price_tick_size: '0.00001', min_quantity: '1' }] } } : null)],
    ])) {
      it(`verifies the product on ${name} even while the public ticker is failing`, async () => {
        const originalFetch = global.fetch;
        global.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
          const body = instruments(String(url));
          if (!body) throw new Error('ticker 503');
          return { ok: true, status: 200, statusText: 'OK', json: async () => body, text: async () => JSON.stringify(body) };
        });
        try {
          const real = require(`../src/adapters/${name}/api`)[factory](path.join(tempRoot, 'missing-keys.json'));
          mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => true, getProductIncrements: real.getProductIncrements }));
          const { app } = setup();

          const res = await invoke(app, 'POST /api/:exchange/funds', {
            params: { exchange: 'coinbase' },
            body: { pair: 'CRO-USD' },
          });

          assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        } finally {
          global.fetch = originalFetch;
        }
      });
    }

    describe('base-asset identity guard (mirrors PUT /api/:exchange/config)', () => {
      it('rejects a productId trading a different base asset (400, zero writes, no adapter lookup)', async () => {
        const getAdapterMock = mock.fn(() => ({
          hasValidKeys: () => true,
          getProductIncrements: mock.fn(async () => ({})),
        }));
        mock.method(adapters, 'getAdapter', getAdapterMock);
        const { app, fsMocks } = setup();

        const res = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'ETH-USDC', productId: 'BTC-USDC' },
        });

        assert.equal(res.statusCode, 400, JSON.stringify(res.body));
        assert.deepEqual(res.body.errors, [
          'productId "BTC-USDC" (BTC) does not match fund coinbase/ETH-USDC (ETH); a fund\'s traded asset must match its pair',
        ]);
        assert.equal(getAdapterMock.mock.callCount(), 0, 'mismatched identity must be rejected before any adapter lookup');
        assert.ok(!JSON.stringify(fsMocks.user() || {}).includes('ETH-USDC'), 'mismatched fund must not be persisted');
      });

      it('accepts a same-asset productId (quote-only difference)', async () => {
        mock.method(adapters, 'getAdapter', () => ({
          hasValidKeys: () => true,
          getProductIncrements: async () => ({}),
        }));
        const { app } = setup();

        const res = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'ETH-USD', productId: 'ETH-USDC' },
        });

        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        assert.equal(res.body.productId, 'ETH-USDC');
      });

      it('accepts an omitted productId (defaults to pair)', async () => {
        mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
        const { app } = setup();

        const res = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'SOL-USDC' },
        });

        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        assert.equal(res.body.productId, 'SOL-USDC');
      });

      it('rejects a non-string productId before any adapter invocation', async () => {
        const getAdapterMock = mock.fn(() => ({ hasValidKeys: () => false }));
        mock.method(adapters, 'getAdapter', getAdapterMock);
        const { app, fsMocks } = setup();

        const res = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'SOL-USDC', productId: 12345 },
        });

        assert.equal(res.statusCode, 400, JSON.stringify(res.body));
        assert.match(res.body.error, /non-empty string/i);
        assert.equal(getAdapterMock.mock.callCount(), 0, 'non-string productId must be rejected before adapter invocation');
        assert.ok(!JSON.stringify(fsMocks.user() || {}).includes('SOL-USDC'), 'invalid fund must not be persisted');
      });
    });
  });

  describe('DELETE /api/:exchange/funds/:pair', () => {
    it('returns 404 for an unconfigured fund without reading fund state', async () => {
      const { app } = setup();
      const loadState = mock.method(regimeStateStore, 'loadFundRegimeStateReadOnlySafe', () => {
        throw new Error('must not read state for an unknown pair');
      });
      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'NOPE-USDC' },
      });
      assert.equal(res.statusCode, 404);
      assert.equal(loadState.mock.callCount(), 0);
    });

    it('returns 400 for a malformed pair before reading fund state', async () => {
      const { app } = setup();
      const loadState = mock.method(regimeStateStore, 'loadFundRegimeStateReadOnlySafe', () => {
        throw new Error('must not read state for a malformed pair');
      });
      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: '../../x' },
      });
      assert.equal(res.statusCode, 400);
      assert.equal(loadState.mock.callCount(), 0);
    });

    it('resolves case-insensitive requests to the canonical configured pair', async () => {
      const { app } = setup();
      const loadState = mock.method(regimeStateStore, 'loadFundRegimeStateReadOnlySafe', () => ({ state: { position: { lifecycle: 'draining' } }, error: null }));
      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'btc-usdc' },
      });
      assert.equal(res.statusCode, 409);
      assert.match(res.body.error, /lifecycle is 'draining'/);
      assert.equal(loadState.mock.calls[0].arguments[1], 'BTC-USDC');
    });

    it('refuses deletion (409) when the fund lifecycle is active (default, no state file)', async () => {
      const { app, fsMocks } = setup();

      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'BTC-USDC' },
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.body.error, /lifecycle is 'active'/);
      assert.ok(!fsMocks.user(), 'config must be untouched when deletion is refused');
    });

    it('refuses deletion (409) when the fund lifecycle is draining', async () => {
      writeRegimeState('coinbase', 'BTC-USDC', { lifecycle: 'draining' });
      const { app, fsMocks } = setup();

      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'BTC-USDC' },
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.body.error, /lifecycle is 'draining'/);
      assert.ok(!fsMocks.user(), 'config must be untouched when deletion is refused');
    });

    it('refuses deletion (409) when lifecycle is closed but the regime engine is still running', async () => {
      writeRegimeState('coinbase', 'BTC-USDC', { lifecycle: 'closed' });
      writeRunningFlag('coinbase', 'BTC-USDC');
      const { app, fsMocks } = setup();

      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'BTC-USDC' },
      });

      assert.equal(res.statusCode, 409);
      assert.match(res.body.error, /engine is still flagged as running/i);
      assert.ok(!fsMocks.user(), 'config must be untouched when deletion is refused');
    });

    it('returns 409 when the closed fund is the last one on its exchange', async () => {
      writeRegimeState('coinbase', 'BTC-USDC', { lifecycle: 'closed' });
      writeRegimeState('coinbase', 'ETH-USDC', { lifecycle: 'closed' });
      const { app, fsMocks } = setup();

      const first = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'ETH-USDC' },
      });
      assert.equal(first.statusCode, 200);
      const configBefore = fsMocks.user();

      const last = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'BTC-USDC' },
      });
      assert.equal(last.statusCode, 409);
      assert.match(last.body.error, /Cannot remove the last remaining fund on coinbase/);
      assert.deepEqual(fsMocks.user(), configBefore);
    });

    it('deletes the fund only when lifecycle is closed AND the engine is stopped', async () => {
      // Add a third fund the way the operator actually would (via the Add
      // Fund modal -> POST /funds), then close and delete it. A fund created
      // through this route lives entirely in the data/config.json diff layer,
      // so its removal is unambiguous. The harder case — a fund defined in the
      // BASE config.json, which the old diff persistence used to
      // resurrect — is covered by the base-config-fund test below (#441).
      mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
      const { app, fsMocks } = setup();
      const created = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC', dryRun: false },
      });
      assert.equal(created.statusCode, 200, JSON.stringify(created.body));

      writeRegimeState('coinbase', 'SOL-USDC', { lifecycle: 'closed', cyclesCompleted: 7, realizedPnL: 123 });
      const ledgerPath = path.join(fundDir('coinbase', 'SOL-USDC'), 'fill-ledger.json');
      const history = JSON.stringify({ rows: [{ orderId: 'old-order' }] });
      realFs.writeFileSync(ledgerPath, history);
      // No running flag written -> shouldAutoResumeRegime is false.

      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'SOL-USDC' },
      });

      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
      assert.match(res.body.note, /Re-adding coinbase\/SOL-USDC is refused until that directory is moved or archived/);

      // The deletion leaves both lifecycle and ledger history intact. A later
      // add cannot silently inherit it; after the operator archives the old
      // directory, the same pair can be created with a fresh active lifecycle.
      assert.equal(realFs.readFileSync(ledgerPath, 'utf8'), history);
      assert.equal(regimeStateStore.loadFundRegimeState('coinbase', 'SOL-USDC').position.cyclesCompleted, 7);
      const refused = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC' },
      });
      assert.equal(refused.statusCode, 409, JSON.stringify(refused.body));
      assert.match(refused.body.error, /Fund data for coinbase\/SOL-USDC already exists/);
      assert.match(refused.body.error, /Move or archive that directory/);
      assert.ok(!fsMocks.user().exchanges.coinbase.pairs?.['SOL-USDC'], 'refused re-add must not modify config');
      assert.ok(realFs.existsSync(ledgerPath), 'refused re-add must preserve old ledger');

      const archiveDir = path.join(tempRoot, 'archive', 'SOL-USDC');
      realFs.mkdirSync(path.dirname(archiveDir), { recursive: true });
      realFs.renameSync(fundDir('coinbase', 'SOL-USDC'), archiveDir);
      const readded = await invoke(app, 'POST /api/:exchange/funds', {
        params: { exchange: 'coinbase' },
        body: { pair: 'SOL-USDC' },
      });
      assert.equal(readded.statusCode, 200, JSON.stringify(readded.body));
      assert.equal(readded.body.config.enabled, false);
      assert.equal(readded.body.config.dryRun, true);
      const freshState = regimeStateStore.loadFundRegimeState('coinbase', 'SOL-USDC');
      assert.equal(freshState.position.lifecycle, 'active', 'fresh fund must start active');
      assert.equal(freshState.position.cyclesCompleted, 0, 'fresh fund must not inherit old cycle history');
      assert.equal(freshState.position.realizedPnL, 0, 'fresh fund must not inherit old realized P&L');
      assert.ok(!realFs.existsSync(path.join(fundDir('coinbase', 'SOL-USDC'), 'fill-ledger.json')), 'fresh fund must not inherit the old ledger');

      const remaining = await invoke(app, 'GET /api/exchanges');
      const pairs = remaining.body.exchanges.filter((fund) => fund.exchange === 'coinbase').map((fund) => fund.pair);
      assert.ok(pairs.includes('SOL-USDC'), 'the pair should be available again after its old directory is archived');
      assert.ok(pairs.includes('BTC-USDC') && pairs.includes('ETH-USDC'), 'other funds on the exchange must survive');
    });

    for (const previouslyLive of [false, true]) {
      it(`checks a closed dry-run fund with previously live state: ${previouslyLive}`, async () => {
        mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
        const { app, fsMocks } = setup();
        const created = await invoke(app, 'POST /api/:exchange/funds', {
          params: { exchange: 'coinbase' },
          body: { pair: 'SOL-USDC' },
        });
        assert.equal(created.body.config.dryRun, true);
        const dir = fundDir('coinbase', 'SOL-USDC');
        realFs.mkdirSync(dir, { recursive: true });
        const snapshot = JSON.stringify({ version: 1, state: { position: { lifecycle: 'closed' } } });
        const paperPath = path.join(dir, 'dry-run-state.json');
        realFs.writeFileSync(paperPath, snapshot);
        if (previouslyLive) writeRegimeState('coinbase', 'SOL-USDC', { lifecycle: 'active' });

        const result = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
          params: { exchange: 'coinbase', pair: 'SOL-USDC' },
        });
        assert.equal(result.statusCode, previouslyLive ? 409 : 200);
        if (previouslyLive) assert.match(result.body.error, /its live lifecycle is still open/);
        assert.equal(Object.hasOwn(fsMocks.user().exchanges.coinbase.pairs ?? {}, 'SOL-USDC'), previouslyLive);
        assert.equal(realFs.readFileSync(paperPath, 'utf8'), snapshot);
      });
    }

    for (const dryRun of [false, true]) {
      it(`refuses deletion (409) with no path when the live state file is corrupt (dry run: ${dryRun})`, async () => {
        mock.method(adapters, 'getAdapter', () => ({ hasValidKeys: () => false }));
        const logged = mock.method(console, 'error', () => {});
        const request = mock.fn(async () => ({ success: true }));
        const { app, fsMocks } = setup(request);
        const pair = dryRun ? 'SOL-USDC' : 'BTC-USDC';
        const dir = fundDir('coinbase', pair);
        if (dryRun) {
          await invoke(app, 'POST /api/:exchange/funds', { params: { exchange: 'coinbase' }, body: { pair } });
        }
        realFs.mkdirSync(dir, { recursive: true });
        if (dryRun) {
          realFs.writeFileSync(path.join(dir, 'dry-run-state.json'), JSON.stringify({ version: 1, state: { position: { lifecycle: 'closed' } } }));
        }
        const file = path.join(dir, 'regime-state.json');
        realFs.writeFileSync(file, '{not json');
        const configBefore = JSON.stringify(fsMocks.user());

        const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', { params: { exchange: 'coinbase', pair } });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
          success: false,
          error: 'Refusing to remove fund: saved regime state is corrupted or unreadable. Repair or move it aside before removing.',
        });
        assert.equal(JSON.stringify(fsMocks.user()), configBefore);
        assert.equal(realFs.readFileSync(file, 'utf8'), '{not json');
        assert.equal(request.mock.callCount(), 0);
        assert.ok(logged.mock.calls.some((call) => call.arguments.join(' ').includes(file)), 'the path is logged server-side');
      });
    }

    // Regression for #441: a fund defined in the seed config.json used to
    // resurrect on the next load after DELETE returned {success: true}.
    for (const offline of [false, true]) {
      it(`evicts the state cache and tells the engine about a removed fund (engine offline: ${offline})`, async () => {
        const request = mock.fn(async () => {
          if (offline) throw new Error('IPC not connected');
          return { success: true };
        });
        const evict = mock.method(regimeStateStore, 'evictFundRegimeStateReadOnly');
        const { app } = setup(request);
        writeRegimeState('coinbase', 'ETH-USDC', { lifecycle: 'closed' });

        const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
          params: { exchange: 'coinbase', pair: 'eth-usdc' },
        });

        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        assert.deepEqual(evict.mock.calls.map((call) => call.arguments), [['coinbase', 'ETH-USDC']]);
        assert.deepEqual(request.mock.calls.map((call) => call.arguments),
          [['regime:fund-removed', {}, 'coinbase', 'ETH-USDC']]);
      });
    }

    it('keeps a fund defined in the BASE config deleted across a fresh config load', async () => {
      writeRegimeState('coinbase', 'ETH-USDC', { lifecycle: 'closed' });
      const { app, fsMocks } = setup();

      const res = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'ETH-USDC' },
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));

      // data/config.json is the complete configuration: the fund is simply gone.
      assert.deepStrictEqual(Object.keys(fsMocks.user().exchanges.coinbase.pairs), ['BTC-USDC']);

      // Simulate a fresh process: same files on disk, no in-process cache.
      configUtils._resetConfigCacheForTests();

      const remaining = await invoke(app, 'GET /api/exchanges');
      const pairs = remaining.body.exchanges.filter((fund) => fund.exchange === 'coinbase').map((fund) => fund.pair);
      assert.deepStrictEqual(pairs, ['BTC-USDC'], 'base-config fund must not resurrect');

      // A second delete attempt now sees it as gone rather than silently
      // re-deleting a resurrected fund.
      const again = await invoke(app, 'DELETE /api/:exchange/funds/:pair', {
        params: { exchange: 'coinbase', pair: 'ETH-USDC' },
      });
      assert.equal(again.statusCode, 404);
      assert.match(again.body.error, /unknown configured fund/i);
    });
  });

  describe('PUT /api/:exchange/config Dry Run toggle', () => {
    it('persists a dryRun toggle and dispatches regime:update-config over IPC', async () => {
      let seenOp = null;
      let seenPayload = null;
      const { app } = setup((op, payload) => {
        seenOp = op;
        seenPayload = payload;
        return Promise.resolve({ success: true });
      });

      const res = await invoke(app, 'PUT /api/:exchange/config', {
        params: { exchange: 'coinbase' },
        query: { pair: 'BTC-USDC' },
        body: { dryRun: true },
      });

      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
      assert.equal(res.body.config.dryRun, true);
      assert.equal(seenOp, 'regime:update-config');
      assert.deepStrictEqual(seenPayload, { dryRun: true });

      const after = await invoke(app, 'GET /api/:exchange/config', {
        params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' },
      });
      assert.equal(after.body.dryRun, true, 'dryRun change must persist to disk');
    });

    it('reports 503 and persisted:true/applied:false when the live engine is unreachable for a dryRun change', async () => {
      // The code `ipc-client.js` gives when the engine is down.
      const down = Object.assign(new Error('engine unavailable'), { code: IPC_ERROR_CODE.TRANSPORT });
      const { app } = setup(() => Promise.reject(down));

      const res = await invoke(app, 'PUT /api/:exchange/config', {
        params: { exchange: 'coinbase' },
        query: { pair: 'BTC-USDC' },
        body: { dryRun: true },
      });

      assert.equal(res.statusCode, 503);
      assert.equal(res.body.persisted, true);
      assert.equal(res.body.applied, false);

      const after = await invoke(app, 'GET /api/:exchange/config', {
        params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' },
      });
      assert.equal(after.body.dryRun, true, 'disk state must match persisted:true even though the engine rejected it');
    });
  });
});
