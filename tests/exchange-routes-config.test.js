// @ts-check
/**
 * Round-trip tests for PUT /api/:exchange/config (the endpoint the config
 * editor's "Save Configuration" button calls).
 *
 * Regression for the "can't save config" bug: the config editor GETs the full
 * stored fund config and PUTs it back verbatim. A fund whose persisted regime
 * block carried a key that was later removed from the engine (e.g.
 * satelliteTpEnabled) used to make the handler 400 with "Unknown regime keys",
 * so the fund became permanently unsaveable — toggling dryRun and saving
 * silently failed. The handler now DROPS unknown regime keys (keeping the
 * security intent — they're never persisted) so the save succeeds and the
 * stale key is stripped on the way through.
 */
const { describe, it, afterEach, before, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('path');

const configUtils = require('../src/config-utils');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('../src/regime-preset-contract');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/paths').DATA_DIR, 'config.json');
const { createFakeApp, invoke } = require('./helpers/route-harness');

// A coinbase fund whose stored regime block carries three dead keys (mirrors the
// live coinbase/BTC-USDC config that triggered the bug).
const BASE_CONFIG = {
  global: { schedulerInterval: 30000 },
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': {
          productId: 'BTC-USDC',
          enabled: true,
          dryRun: true,
          regime: {
            enabled: true,
            baseSizeUsdc: 50,
            satelliteTpEnabled: true,        // dead key — removed from engine
            tpMergeMinImprovementPct: 0.5,   // dead key
            maxSatelliteOrders: 4,           // dead key
          },
        },
      },
    },
  },
};

// The seed config.json holds the fund; the first save writes the complete
// configuration to data/config.json.
const setupFsMocks = (base) => {
  let userData = null; // the complete configuration written by saveConfig
  configUtils._resetConfigCacheForTests();

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return userData !== null;
    return false;
  });
  mock.method(fs, 'readFileSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return JSON.stringify(userData);
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    throw new Error(`ENOENT: ${filePath}`);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    const err = new Error(`ENOENT: ${filePath}`);
    err.code = 'ENOENT';
    throw err;
  });
  mock.method(fs, 'writeFileSync', (filePath, data) => {
    if (filePath === USER_CONFIG_FILE || String(filePath).startsWith(USER_CONFIG_FILE + '.')) {
      userData = JSON.parse(data);
      configUtils._resetConfigCacheForTests();
    }
  });
  mock.method(fs, 'renameSync', () => {});
  mock.method(fs, 'mkdirSync', () => {});
  mock.method(fs, 'rmdirSync', () => {}); // paired with the synthetic lock-directory creation

  supportConfigDescriptors(USER_CONFIG_FILE);

  return { user: () => userData };
};

describe('PUT /api/:exchange/config tolerates stale regime keys', () => {
  afterEach(() => mock.restoreAll());

  const setup = (base = BASE_CONFIG) => {
    const fsMocks = setupFsMocks(base);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }) } },
    });
    return { app, fsMocks };
  };

  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  it('saves a full round-trip config that carries dead regime keys (no 400)', async () => {
    const { app } = setup();

    // Simulate the editor: GET the full config, flip dryRun, PUT it back verbatim.
    const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    const fullConfig = { ...got.body, dryRun: false };
    assert.ok('satelliteTpEnabled' in fullConfig.regime, 'precondition: GET returns the dead key');

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor(fullConfig));
    assert.equal(res.statusCode, 200, `save must not 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.equal(res.body.success, true);
  });

  it('persists the dryRun change and never writes dead keys from the request', async () => {
    const clean = structuredClone(BASE_CONFIG);
    clean.exchanges.coinbase.pairs['BTC-USDC'].regime = { enabled: true, baseSizeUsdc: 50 };
    const { app, fsMocks } = setup(clean);
    const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    const deadKeys = BASE_CONFIG.exchanges.coinbase.pairs['BTC-USDC'].regime;
    await invoke(app, 'PUT /api/:exchange/config', reqFor({ ...got.body, dryRun: false, regime: { ...got.body.regime, ...deadKeys } }));

    const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    assert.equal(after.body.dryRun, false, 'dryRun change must persist');
    assert.equal(after.body.regime.baseSizeUsdc, 50, 'known regime field must survive');
    assert.equal(after.body.regime.enabled, true, 'known regime field must survive');

    // The dropped keys must never reach the stored configuration (or, through
    // it, the engine). Assert against what saveConfig actually wrote to disk.
    const written = JSON.stringify(fsMocks.user());
    assert.ok(!written.includes('satelliteTpEnabled'), 'dead key must not be saved');
    assert.ok(!written.includes('tpMergeMinImprovementPct'), 'dead key must not be saved');
    assert.ok(!written.includes('maxSatelliteOrders'), 'dead key must not be saved');
  });

  it('keeps the engine-written correction metadata through a full save', async () => {
    const { app, fsMocks } = setup();
    // What applyBuyCorrectionCapital / applySellCorrectionCapital persist (#836).
    const corrections = {
      appliedBuyCorrections: ['buy-correction-1'],
      buyCorrectionCapitalRemainder: 0.004,
      appliedSellCorrections: ['sell-correction-1'],
      sellCorrectionCapitalRemainder: -0.002,
    };
    configUtils.updateRegimeConfig('coinbase', 'BTC-USDC', corrections);

    const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ ...got.body, dryRun: false }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));

    const saved = fsMocks.user().exchanges.coinbase.pairs['BTC-USDC'];
    assert.equal(saved.dryRun, false);
    for (const [key, value] of Object.entries(corrections)) {
      assert.deepEqual(saved.regime[key], value, `${key} must survive a full save`);
    }
  });
});

// A stale Config draft must not revert capital the engine credited after the
// form loaded (#1395): the editor sends only edited keys and the route merges
// them, so maxUsdcDeployed is neither rewritten on disk nor re-sent over IPC
// (where the engine would book the drop as an operator withdrawal).
describe('PUT /api/:exchange/config keeps engine-credited capital (#1395)', () => {
  afterEach(() => mock.restoreAll());
  let buildSavePayload;
  before(async () => {
    ({ buildSavePayload } = await import('../admin/src/utils/configSavePayload.mjs'));
  });

  const setup = (base = BASE_CONFIG) => {
    const fsMocks = setupFsMocks(base);
    configUtils.updateRegimeConfig('coinbase', 'BTC-USDC', { maxUsdcDeployed: 1000 });
    const ipcCalls = [];
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: async (channel, updates) => { ipcCalls.push({ channel, updates }); return { success: true }; } } },
    });
    return { app, fsMocks, ipcCalls };
  };
  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  const saveStaleDraft = async (editDraft) => {
    const { app, ipcCalls } = setup();
    const loaded = (await invoke(app, 'GET /api/:exchange/config', reqFor({}))).body;
    // A take-profit credit lands while the operator is editing.
    configUtils.updateRegimeConfig('coinbase', 'BTC-USDC', { maxUsdcDeployed: 1012.5 });
    const draft = structuredClone(loaded);
    editDraft(draft);
    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor(buildSavePayload(draft, loaded)));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return { saved: configUtils.getFundConfig('coinbase', 'BTC-USDC').regime, ipcCalls };
  };

  it('a draft editing another field keeps the credited maxUsdcDeployed on disk and off the IPC', async () => {
    const { saved, ipcCalls } = await saveStaleDraft((draft) => { draft.regime.baseSizeUsdc = 75; });
    assert.equal(saved.maxUsdcDeployed, 1012.5);
    assert.equal(saved.baseSizeUsdc, 75);
    assert.equal(saved.enabled, true, 'untouched stored regime keys survive the merge');
    assert.equal(ipcCalls.length, 1);
    assert.deepEqual(ipcCalls[0].updates, { baseSizeUsdc: 75 });
  });

  it('editing maxUsdcDeployed itself still persists and forwards it', async () => {
    const { saved, ipcCalls } = await saveStaleDraft((draft) => { draft.regime.maxUsdcDeployed = 1500; });
    assert.equal(saved.maxUsdcDeployed, 1500);
    assert.deepEqual(ipcCalls[0].updates, { maxUsdcDeployed: 1500 });
  });

  it('a fund-level-only edit writes no regime values and forwards only that field', async () => {
    const { saved, ipcCalls } = await saveStaleDraft((draft) => { draft.dryRun = false; });
    assert.equal(saved.maxUsdcDeployed, 1012.5);
    assert.deepEqual(ipcCalls[0].updates, { dryRun: false });
  });
});

// Parity regression for #452: this route used to only sanitize regime key NAMES
// (sanitizeRegimeConfig), never their values, so a payload rejected by the
// since-deleted flat regime config route — e.g. maxDrawdownPercent: 999,
// outside the documented 10-30 range — was persisted here and forwarded to the
// live engine anyway. It now runs through the same validateRegimeConfig check.
describe('PUT /api/:exchange/config rejects out-of-range nested regime values', () => {
  afterEach(() => mock.restoreAll());

  const setup = (coinbaseRequest = () => Promise.resolve({ success: true })) => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: coinbaseRequest } },
    });
    return { app, fsMocks };
  };

  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  for (const bad of [999, 'oops', '20', {}, [], true, null, NaN, Infinity, -Infinity]) {
    it('rejects invalid maxDrawdownPercent before writes or IPC (' + String(bad) + ')', async () => {
      let ipcCalls = 0;
      const { app, fsMocks } = setup(() => { ipcCalls += 1; return Promise.resolve({ success: true }); });
      const before = JSON.stringify(fsMocks.user());

      const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ regime: { maxDrawdownPercent: bad } }));

      assert.equal(res.statusCode, 400, `out-of-range value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
      assert.match(res.body.error, /maxDrawdownPercent/);
      assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
      assert.equal(ipcCalls, 0, 'a rejected value must never reach the live engine');
    });
  }

  for (const bad of ['oops', 20, [], true, null]) {
    it('rejects malformed regime containers before writes or IPC (' + String(bad) + ')', async () => {
      let ipcCalls = 0;
      const { app, fsMocks } = setup(() => { ipcCalls += 1; return Promise.resolve({ success: true }); });
      const before = JSON.stringify(fsMocks.user());

      const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ regime: bad }));

      assert.equal(res.statusCode, 400, `out-of-range value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
      assert.match(res.body.error, /regime update must be an object/);
      assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
      assert.equal(ipcCalls, 0, 'a rejected value must never reach the live engine');
    });
  }

  it('still allows a valid partial regime update on the same route (no false positive)', async () => {
    const { app } = setup();

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ regime: { baseSizeUsdc: 75 } }));

    assert.equal(res.statusCode, 200, `valid value must not 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    assert.equal(after.body.regime.baseSizeUsdc, 75, 'valid regime field must persist');
  });

  for (const [label, regime] of [
    ['base 1250 / cap 22500', { baseSizeUsdc: 1250, maxUsdcDeployed: 22500 }],
    ['base 90 / cap 900', { baseSizeUsdc: 90, maxUsdcDeployed: 900 }],
  ]) {
    it('saves a full config carrying optimizer output (' + label + ')', async () => {
      const { app } = setup();
      const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
      const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ ...got.body, regime: { ...got.body.regime, ...regime } }));
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
      assert.equal(after.body.regime.baseSizeUsdc, regime.baseSizeUsdc);
      assert.equal(after.body.regime.maxUsdcDeployed, regime.maxUsdcDeployed);
    });
  }
});

describe('configured fund selection', () => {
  afterEach(() => mock.restoreAll());

  it('rejects a syntactically valid pair that is not configured for the exchange', async () => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }) } },
    });

    const res = await invoke(app, 'GET /api/:exchange/config', {
      params: { exchange: 'coinbase' }, query: { pair: 'ETH-USDC' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /unknown configured fund/i);
  });
});

describe('GET /api/:exchange/summary (#2697)', () => {
  afterEach(() => mock.restoreAll());

  it('returns only exchange and config, even for a fund whose config still names a Simple DCA strategy', async () => {
    const base = {
      global: { simpleDcaEnabled: true },
      exchanges: { coinbase: { pairs: { 'BTC-USDC': {
        ...BASE_CONFIG.exchanges.coinbase.pairs['BTC-USDC'], dcaStrategy: 'fixed',
      } } } },
    };
    setupFsMocks(base);
    const app = createFakeApp();
    registerExchangeRoutes(app, { exchangeIPCMap: {} });

    const res = await invoke(app, 'GET /api/:exchange/summary', {
      params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['config', 'exchange']);
    assert.equal(res.body.exchange, 'coinbase');
    assert.deepEqual(res.body.config, configUtils.getFundConfig('coinbase', 'BTC-USDC'));
    assert.equal(res.body.config.dcaStrategy, 'fixed', 'the stored key is served as-is');
  });
});

// A Gemini fund (ETHUSD) alongside a Coinbase fund (BTC-USDC). The bug: switching
// the platform on the config page could leave the editor holding Coinbase's stale
// config (productId "BTC-USDC") while the URL/query already pointed at the Gemini
// ETHUSD fund, so the "Save" PUT wrote a Coinbase BTC productId over the Gemini ETH
// fund — which then priced the ETH fund off the BTC feed.
const MULTI_EXCHANGE_CONFIG = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: true },
      },
    },
    gemini: {
      pairs: {
        ETHUSD: { productId: 'ETHUSD', enabled: true, dryRun: false, totalAllocation: 10000 },
      },
    },
  },
};

describe('PUT /api/:exchange/config refuses a cross-market productId', () => {
  afterEach(() => mock.restoreAll());

  const setup = (geminiRequest = () => Promise.resolve({ success: true })) => {
    const fsMocks = setupFsMocks(MULTI_EXCHANGE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: {
        coinbase: { request: () => Promise.resolve({ success: true }) },
        gemini: { request: geminiRequest },
      },
    });
    return { app, fsMocks };
  };

  const geminiReq = (body) => ({ params: { exchange: 'gemini' }, query: { pair: 'ETHUSD' }, body });

  it('rejects saving a Coinbase BTC productId over the Gemini ETH fund (400)', async () => {
    const { app } = setup();

    // Editor holds Coinbase's stale config but the query targets the Gemini ETH fund.
    const stale = { productId: 'BTC-USDC', enabled: true, dryRun: false };
    const res = await invoke(app, 'PUT /api/:exchange/config', geminiReq(stale));

    assert.equal(res.statusCode, 400, `cross-market save must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
  });

  it('does not clobber the stored ETHUSD productId when a bad save is rejected', async () => {
    const { app } = setup();
    await invoke(app, 'PUT /api/:exchange/config', geminiReq({ productId: 'BTC-USDC' }));

    const after = await invoke(app, 'GET /api/:exchange/config', geminiReq({}));
    assert.equal(after.body.productId, 'ETHUSD', 'ETH fund must keep its own productId');
  });

  it('still allows a legitimate same-asset save (quote-only change USD→USDC)', async () => {
    const { app } = setup();
    const res = await invoke(app, 'PUT /api/:exchange/config', geminiReq({ productId: 'ETH-USDC', totalAllocation: 12000 }));

    assert.equal(res.statusCode, 200, `same-asset save must succeed (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    const after = await invoke(app, 'GET /api/:exchange/config', geminiReq({}));
    assert.equal(after.body.totalAllocation, 12000, 'legitimate field change must persist');
  });

  it('propagates fund-level live settings and surfaces an engine rejection', async () => {
    let seenPayload = null;
    const { app } = setup((_op, payload) => {
      seenPayload = payload;
      return Promise.reject(new Error('engine unavailable'));
    });

    const res = await invoke(app, 'PUT /api/:exchange/config', geminiReq({ dryRun: true, productId: 'ETHUSD' }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.persisted, true);
    assert.equal(res.body.applied, false);
    assert.deepStrictEqual(seenPayload, { dryRun: true, productId: 'ETHUSD' });

    const after = await invoke(app, 'GET /api/:exchange/config', geminiReq({}));
    assert.equal(after.body.dryRun, true, 'disk state must match the persisted:true response');
  });
});

// Regression for #548: the config editor sends consolidateAfterOrders and
// consolidateInterval, but EXCHANGE_CONFIG_SCHEMA didn't list either field, so
// validateConfigUpdate silently dropped both and the route echoed back
// success:true with the stored (unchanged) values.
describe('PUT /api/:exchange/config persists consolidation settings (#548)', () => {
  afterEach(() => mock.restoreAll());

  const setup = (base = BASE_CONFIG) => {
    const fsMocks = setupFsMocks(base);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }) } },
    });
    return { app, fsMocks };
  };

  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  it('rejects a mixed update with an unknown fund field without saving', async () => {
    const { app, fsMocks } = setup();
    const before = fsMocks.user();
    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ enabled: false, unknownKey: true }));
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body.errors, ['unknownKey: unknown field']);
    assert.deepEqual(fsMocks.user(), before);
  });

  it('saves and a follow-up GET reports both consolidation fields', async () => {
    const { app } = setup();

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({
      consolidateAfterOrders: 25,
      consolidateInterval: 'daily',
    }));
    assert.equal(res.statusCode, 200, `save must not 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.equal(res.body.config.consolidateAfterOrders, 25);
    assert.equal(res.body.config.consolidateInterval, 'daily');

    const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    assert.equal(after.body.consolidateAfterOrders, 25, 'consolidateAfterOrders must persist');
    assert.equal(after.body.consolidateInterval, 'daily', 'consolidateInterval must persist');
  });

  it('rejects a negative consolidateAfterOrders with a field-named 400 (not a silent drop)', async () => {
    const { app, fsMocks } = setup();
    const before = JSON.stringify(fsMocks.user());

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ consolidateAfterOrders: -1 }));

    assert.equal(res.statusCode, 400, `invalid value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.match(res.body.error, /consolidateAfterOrders/);
    assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
  });

  it('rejects an out-of-enum consolidateInterval with a field-named 400 (not a silent drop)', async () => {
    const { app, fsMocks } = setup();
    const before = JSON.stringify(fsMocks.user());

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ consolidateInterval: 'hourly' }));

    assert.equal(res.statusCode, 400, `invalid value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.match(res.body.error, /consolidateInterval/);
    assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
  });
});

// Every fund-config write goes through PUT /api/:exchange/config (#2634). These
// cases were ported from the deleted PATCH /api/:exchange/config and
// PUT /api/:exchange/regime/config routes and pin the same stored config and
// the same regime:update-config payload those routes produced.
describe('PUT /api/:exchange/config is the one fund-config write (#2634)', () => {
  afterEach(() => mock.restoreAll());

  const runSave = async (body, ipcResult = { success: true }) => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    const calls = [];
    const request = async (operation, payload, exchange, pair) => {
      calls.push({ operation, payload, exchange, pair, disk: fsMocks.user() });
      if (ipcResult instanceof Error) throw ipcResult;
      return ipcResult;
    };
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request } },
    });
    const res = await invoke(app, 'PUT /api/:exchange/config', {
      params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body,
    });
    const saved = configUtils.getFundConfig('coinbase', 'BTC-USDC');
    const written = fsMocks.user();
    mock.restoreAll();
    return { res, saved, written, calls };
  };

  for (const [label, body, expectedPayload, check] of [
    ['{dryRun}', { dryRun: false }, { dryRun: false }, (saved) => assert.equal(saved.dryRun, false)],
    ['{productId} quote-only change', { productId: 'BTC-USD' }, { productId: 'BTC-USD' },
      (saved) => assert.equal(saved.productId, 'BTC-USD')],
    ['{regime: {enabled, baseSizeUsdc}} (retired enabled is dropped, the stored value left alone)', { regime: { enabled: false, baseSizeUsdc: 25 } }, { baseSizeUsdc: 25 },
      (saved) => { assert.equal(saved.regime.enabled, true); assert.equal(saved.regime.baseSizeUsdc, 25); }],
    ['{regime: {depositedCapital, maxUsdcDeployed}}', { regime: { depositedCapital: 900, maxUsdcDeployed: 22500 } },
      { depositedCapital: 900, maxUsdcDeployed: 22500 },
      (saved) => { assert.equal(saved.regime.depositedCapital, 900); assert.equal(saved.regime.maxUsdcDeployed, 22500); }],
    ['{regime: {aggressiveness, ...presetParams}}',
      { regime: { aggressiveness: 'conservative', ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative } },
      { aggressiveness: 'conservative', ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative },
      (saved) => {
        assert.equal(saved.regime.aggressiveness, 'conservative');
        for (const [key, value] of Object.entries(DEFAULT_AGGRESSIVENESS_PRESETS.conservative)) assert.equal(saved.regime[key], value, key);
      }],
    ['every field with an unknown regime key', { dryRun: false, productId: 'BTC-USD', regime: { enabled: true, baseSizeUsdc: 25, obsoleteThreshold: 999 } },
      { dryRun: false, productId: 'BTC-USD', baseSizeUsdc: 25 },
      (saved) => { assert.equal(saved.regime.obsoleteThreshold, undefined); assert.equal(saved.regime.baseSizeUsdc, 25); }],
  ]) {
    it(`persists ${label} before sending the same engine payload`, async () => {
      const result = await runSave(body);
      assert.equal(result.res.statusCode, 200, JSON.stringify(result.res.body));
      assert.deepEqual(result.res.body, { success: true, persisted: true, applied: true, config: result.saved });
      check(result.saved);
      assert.equal(result.calls.length, 1);
      assert.equal(result.calls[0].operation, 'regime:update-config');
      assert.deepEqual(result.calls[0].payload, expectedPayload);
      assert.deepEqual([result.calls[0].exchange, result.calls[0].pair], ['coinbase', 'BTC-USDC']);
      assert.deepEqual(result.calls[0].disk, result.written, 'all disk writes precede IPC');
    });
  }

  it('persists the fund-level {enabled} toggle without an engine request', async () => {
    const result = await runSave({ enabled: false });
    assert.equal(result.res.statusCode, 200, JSON.stringify(result.res.body));
    assert.equal(result.res.body.applied, true);
    assert.equal(result.saved.enabled, false);
    assert.equal(result.saved.regime.enabled, true, 'a stored retired regime.enabled is left untouched');
    assert.deepEqual(result.calls, [], 'enabled is not part of the engine view');
  });

  it('sends no engine request for an empty update', async () => {
    const result = await runSave({});
    assert.equal(result.res.statusCode, 200);
    assert.equal(result.res.body.applied, true);
    assert.deepEqual(result.calls, []);
  });

  for (const body of [
    null, [], 'bad', 123,
    ...['false', 'true', 0, 1, [], {}, null].flatMap(bad => [{ dryRun: bad }, { enabled: bad }]),
    { enabled: 'true', dryRun: false },
    { dry_run: false },
    { productId: 'ETH-USD' },
    { productId: '' },
    { productId: '   ' },
    { regime: { maxDrawdownPercent: 999 } },
    { dryRun: false, regime: { maxDrawdownPercent: 999, obsoleteThreshold: 999 } },
    { regime: { macroAccumulationThreshold: 40 } },
  ]) {
    it(`rejects ${JSON.stringify(body)} with 400 errors[] before any write or engine request`, async () => {
      const result = await runSave(body);
      assert.equal(result.res.statusCode, 400, JSON.stringify(result.res.body));
      assert.equal(result.res.body.success, false);
      assert.ok(result.res.body.errors.length > 0);
      assert.equal(result.res.body.error, result.res.body.errors.join('; '));
      assert.equal(result.written, null, 'a rejected save must not write');
      assert.deepEqual(result.calls, []);
      assert.equal(result.saved.dryRun, true);
      assert.equal(result.saved.enabled, true);
      assert.equal(result.saved.productId, 'BTC-USDC');
    });
  }

  it('names the fund and both assets when productId changes the traded asset (#685)', async () => {
    const result = await runSave({ productId: 'ETH-USD' });
    assert.deepEqual(result.res.body.errors, [
      'productId "ETH-USD" (ETH) does not match fund coinbase/BTC-USDC (BTC); a fund\'s traded asset must match its pair',
    ]);
  });

  it('checks a partial regime update against the stored cross-field partner', async () => {
    const result = await runSave({ regime: { macroAccumulationThreshold: 40 } });
    assert.match(result.res.body.error, /macroAccumulationThreshold must be less than macroMarkupThreshold/);
  });

  for (const [label, ipcResult, pattern] of [
    ['rejects', { success: false, message: 'Engine unavailable' }, /Engine unavailable/],
    ['is offline', new Error('engine offline'), /engine offline/],
    ['does not apply', { success: true, applied: false, error: 'not applied' }, /not applied/],
  ]) {
    it(`answers 503 persisted-but-not-applied when the engine ${label}`, async () => {
      const result = await runSave({ dryRun: false, productId: 'BTC-USD', regime: { baseSizeUsdc: 25 } }, ipcResult);
      assert.equal(result.res.statusCode, 503);
      assert.equal(result.res.body.success, false);
      assert.equal(result.res.body.persisted, true);
      assert.equal(result.res.body.applied, false);
      assert.match(result.res.body.error, pattern);
      assert.deepEqual(result.res.body.config, result.saved);
      assert.equal(result.saved.dryRun, false, 'disk state must match the persisted:true response');
      assert.equal(result.saved.productId, 'BTC-USD');
      assert.equal(result.saved.regime.baseSizeUsdc, 25);
    });
  }

  it('reports a start/save race, where the engine refuses a different dryRun, as saved but not applied', async () => {
    const result = await runSave({ dryRun: false, regime: { baseSizeUsdc: 25 } },
      { success: false, error: 'Dry Run can only change while the fund is stopped' });
    assert.equal(result.res.statusCode, 503);
    assert.equal(result.res.body.success, false);
    assert.equal(result.res.body.persisted, true);
    assert.equal(result.res.body.applied, false);
    assert.match(result.res.body.error, /Dry Run can only change while the fund is stopped/);
    assert.equal('restartRequired' in result.res.body, false);
  });

  it('never falls back to another exchange\'s engine when the requested one is missing', async () => {
    setupFsMocks(BASE_CONFIG);
    let otherCalls = 0;
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { gemini: { request: async () => { otherCalls += 1; return { success: true }; } } },
    });
    const res = await invoke(app, 'PUT /api/:exchange/config', {
      params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body: { dryRun: false },
    });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.applied, false);
    assert.equal(otherCalls, 0);
  });
});
