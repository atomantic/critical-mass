// @ts-check
'use strict';

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pathsModule = require('../src/config/paths');
const originalDataDir = pathsModule.DATA_DIR;
const configDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-async-config-'));
pathsModule.DATA_DIR = configDataDir;

const configUtils = require('../src/config/config-utils');
const fundPaths = require('../src/config/fund-paths');
const dcaDeprecation = require('../src/dca-legacy/dca-deprecation');
const dcaLegacyState = require('../src/dca-legacy/dca-legacy-state');
const regimeStateStore = require('../src/regime/regime-state-store');
const dryRunState = require('../src/engine/dry-run-state');
const { shouldAutoResumeRegimeAsync, saveRegimeRunningFlag } = require('../src/shared-utils');
const registerLegacyDcaRoutes = require('../src/routes/legacy-dca-routes');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { createFakeApp, invoke } = require('./helpers/route-harness');

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * Guard against synchronous filesystem calls during an async operation.
 * When `allowedPathPrefix` is omitted, ANY sync fs call fails. When provided,
 * sync fs calls outside `allowedPathPrefix` (e.g. config.json stat check) are allowed,
 * while any sync fs call touching `allowedPathPrefix` fails.
 * @template T
 * @param {any} t
 * @param {() => Promise<T>} fn
 * @param {{forbiddenPrefix?: string}} [options]
 * @returns {Promise<T>}
 */
const assertNoSyncFs = async (t, fn, { forbiddenPrefix } = {}) => {
  const syncCalls = [];
  const orig = {
    statSync: fs.statSync.bind(fs),
    lstatSync: fs.lstatSync.bind(fs),
    readFileSync: fs.readFileSync.bind(fs),
    existsSync: fs.existsSync.bind(fs),
    readdirSync: fs.readdirSync.bind(fs),
    accessSync: fs.accessSync.bind(fs),
  };
  const mocks = Object.keys(orig).map((name) =>
    t.mock.method(fs, name, (target, ...rest) => {
      const targetStr = String(target);
      if (!forbiddenPrefix || targetStr.startsWith(forbiddenPrefix)) {
        syncCalls.push(`${name}(${targetStr})`);
        throw new Error(`unexpected sync fs call: ${name}(${targetStr})`);
      }
      return orig[name](target, ...rest);
    }),
  );
  try {
    const result = await fn();
    assert.deepEqual(syncCalls, [], `expected zero sync fs calls, saw: ${syncCalls.join(', ')}`);
    return result;
  } finally {
    for (const m of mocks) m.mock.restore();
  }
};

/** Write a complete format-v2 user config into `configDataDir/config.json`. */
const writeCompleteConfig = (config) => {
  fs.writeFileSync(
    path.join(configDataDir, 'config.json'),
    JSON.stringify({ configFormat: 2, ...config }, null, 2),
  );
  configUtils.invalidateConfigCache();
};

/** Bump mtime by +2s so stat signature always changes even within the same tick. */
const bumpMtime = (targetPath, offsetMs = 2_000) => {
  const st = fs.statSync(targetPath);
  const next = new Date(st.mtimeMs + offsetMs);
  fs.utimesSync(targetPath, next, next);
};

describe('shell GET routes async stat-cached reads', () => {
  /** @type {string} */
  let tmpRoot;
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  const originalResolveFundDataDir = fundPaths.resolveFundDataDir;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-async-data-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpRoot, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    fundPaths.resolveFundDataDir = (exchange, pair) => path.join(tmpRoot, exchange, pair || 'BTC-USDC');
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fundPaths.resolveFundDataDir = originalResolveFundDataDir;
    configUtils.invalidateConfigCache();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  after(() => {
    pathsModule.DATA_DIR = originalDataDir;
    fs.rmSync(configDataDir, { recursive: true, force: true });
  });

  describe('inventoryLegacyDcaAsync and GET /api/legacy-dca', () => {
    it('caches counts by stat signature, invalidates on edit/repair, isolates corrupt files, and leaves Simple DCA files byte-identical', async (t) => {
      const funds = [
        { exchange: 'coinbase', pair: 'BTC-USDC' },
        { exchange: 'coinbase', pair: 'ETH-USDC' },
        { exchange: 'gemini', pair: 'SOLUSD' },
        { exchange: 'cryptocom', pair: 'CRO_USD' },
      ];
      const btcDir = path.join(tmpRoot, 'coinbase', 'BTC-USDC');
      const ethDir = path.join(tmpRoot, 'coinbase', 'ETH-USDC');
      const solDir = path.join(tmpRoot, 'gemini', 'SOLUSD');
      fs.mkdirSync(btcDir, { recursive: true });
      fs.mkdirSync(ethDir, { recursive: true });
      fs.mkdirSync(solDir, { recursive: true });

      const btcStateFile = path.join(btcDir, 'state.json');
      const btcTsvFile = path.join(btcDir, 'transactions.tsv');
      const btcIntentsFile = path.join(btcDir, 'placement-intents.json');
      const ethStateFile = path.join(ethDir, 'state.json');

      fs.writeFileSync(btcStateFile, JSON.stringify({
        orders: [
          { status: 'pending', orderId: 's1' },
          { status: 'filled', orderId: 's2' },
        ],
        pendingDcaBuy: { orderId: 'b1' },
      }));
      fs.writeFileSync(btcTsvFile, 'timestamp\tside\tprice\n2026-01-01\tBUY\t100000\n');
      fs.writeFileSync(btcIntentsFile, JSON.stringify({
        version: 1,
        intents: [{ id: 'i1', status: 'unresolved', action: 'dca_buy' }],
      }));
      // Corrupt ETH state file
      fs.writeFileSync(ethStateFile, '{ broken json');

      const btcStateHashBefore = sha256(btcStateFile);
      const btcTsvHashBefore = sha256(btcTsvFile);

      const readSpy = t.mock.method(fs.promises, 'readFile');

      // Cold async inventory: zero sync fs calls, exact parity with sync inventoryLegacyDca
      const cold = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      const syncBaseline = dcaDeprecation.inventoryLegacyDca({ configuredFunds: funds });
      assert.deepEqual(cold, syncBaseline);
      assert.deepEqual(cold, [
        { exchange: 'coinbase', pair: 'BTC-USDC', label: 'coinbase/BTC-USDC', orders: 2, sells: 1, pendingBuy: 1, placements: 1 },
        { exchange: 'coinbase', pair: 'ETH-USDC', label: 'coinbase/ETH-USDC', unreadable: true },
      ]);
      const readsAfterCold = readSpy.mock.callCount();
      assert.equal(readsAfterCold, 3, 'reads BTC state, BTC intents, and corrupt ETH state once');

      // Warm async inventory: BTC hits cache (0 reads), corrupt ETH is NOT cached so it re-reads
      const warm = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.deepEqual(warm, cold);
      const readsAfterWarm = readSpy.mock.callCount();
      assert.equal(readsAfterWarm - readsAfterCold, 1, 'only uncached corrupt ETH state.json is re-read');

      // Repair ETH state.json -> picked up immediately on next call
      fs.writeFileSync(ethStateFile, JSON.stringify({ orders: [{ status: 'pending', orderId: 'e1' }] }));
      bumpMtime(ethStateFile);
      const afterRepair = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.deepEqual(afterRepair[1], {
        exchange: 'coinbase', pair: 'ETH-USDC', label: 'coinbase/ETH-USDC', orders: 1, sells: 1, pendingBuy: 0, placements: 0,
      });

      // Now both BTC and ETH are healthy and warm -> zero readFile calls
      const readsBeforeFullWarm = readSpy.mock.callCount();
      const fullWarm = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.deepEqual(fullWarm, afterRepair);
      assert.equal(readSpy.mock.callCount(), readsBeforeFullWarm, 'warm healthy inventory performs zero readFile calls');

      // Update BTC placement-intents.json -> invalidated on next call
      fs.writeFileSync(btcIntentsFile, JSON.stringify({
        version: 1,
        intents: [
          { id: 'i1', status: 'unresolved', action: 'dca_buy' },
          { id: 'i2', status: 'unresolved', action: 'dca_sell_retry' },
        ],
      }));
      bumpMtime(btcIntentsFile);
      const afterIntentEdit = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.equal(/** @type {any} */ (afterIntentEdit[0]).placements, 2);

      // Create previously missing SOL state.json -> picked up immediately
      const solStateFile = path.join(solDir, 'state.json');
      fs.writeFileSync(solStateFile, JSON.stringify({ orders: [{ status: 'awaiting_sell' }] }));
      const afterSolCreate = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.equal(afterSolCreate.length, 3);
      assert.equal(afterSolCreate[2].pair, 'SOLUSD');

      // Verify GET /api/legacy-dca route end-to-end with zero sync fs calls
      const app = createFakeApp();
      registerLegacyDcaRoutes(app, {
        inventory: () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }),
        flagSet: () => true,
      });
      const routeRes = await assertNoSyncFs(t, () => invoke(app, 'GET /api/legacy-dca'));
      assert.equal(routeRes.statusCode, 200);
      assert.equal(routeRes.body.success, true);
      assert.equal(routeRes.body.simpleDcaEnabled, true);
      assert.deepEqual(routeRes.body.funds, afterSolCreate.map(({ label: _label, ...rest }) => rest));

      // Simple DCA files are strictly byte-identical after all reads
      assert.equal(sha256(btcStateFile), btcStateHashBefore, 'state.json must not be modified');
      assert.equal(sha256(btcTsvFile), btcTsvHashBefore, 'transactions.tsv must not be modified');
    });

    it('isolates malformed configured fund pairs (e.g. ../invalid) without rejecting valid rows', async (t) => {
      const validDir = path.join(tmpRoot, 'coinbase', 'BTC-USDC');
      fs.mkdirSync(validDir, { recursive: true });
      fs.writeFileSync(path.join(validDir, 'state.json'), JSON.stringify({
        orders: [{ status: 'pending', orderId: 's1' }],
      }));

      const funds = [
        { exchange: 'coinbase', pair: '../invalid' },
        { exchange: 'coinbase', pair: 'BTC-USDC' },
      ];

      const syncBaseline = dcaDeprecation.inventoryLegacyDca({ configuredFunds: funds });
      const asyncResult = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));

      assert.deepEqual(asyncResult, syncBaseline);
      assert.deepEqual(asyncResult, [
        { exchange: 'coinbase', pair: '../invalid', label: 'coinbase/../invalid', unreadable: true },
        { exchange: 'coinbase', pair: 'BTC-USDC', label: 'coinbase/BTC-USDC', orders: 1, sells: 1, pendingBuy: 0, placements: 0 },
      ]);

      // Also verify readPlacementIntentCountAsync itself never rejects when a custom stateFile
      // resolves a readable state.json for a malformed pair name.
      const customAsync = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({
        configuredFunds: [{ exchange: 'coinbase', pair: '../invalid' }],
        stateFile: () => path.join(validDir, 'state.json'),
      }));
      assert.deepEqual(customAsync, [
        { exchange: 'coinbase', pair: '../invalid', label: 'coinbase/../invalid', orders: 1, sells: 1, pendingBuy: 0, placements: 0 },
      ]);
    });

    it('follows symlinked placement-intents.json and invalidates cache when symlink target changes', async (t) => {
      const fundDir = path.join(tmpRoot, 'coinbase', 'BTC-USDC');
      const externalDir = path.join(tmpRoot, 'external-intents');
      fs.mkdirSync(fundDir, { recursive: true });
      fs.mkdirSync(externalDir, { recursive: true });

      const targetFile = path.join(externalDir, 'shared-placement-intents.json');
      const symlinkFile = path.join(fundDir, 'placement-intents.json');
      fs.writeFileSync(targetFile, JSON.stringify({
        version: 1,
        intents: [{ id: 'sym-1', status: 'unresolved', action: 'dca_buy' }],
      }));
      fs.symlinkSync(targetFile, symlinkFile);

      const funds = [{ exchange: 'coinbase', pair: 'BTC-USDC' }];
      const readSpy = t.mock.method(fs.promises, 'readFile');

      const syncBaseline = dcaDeprecation.inventoryLegacyDca({ configuredFunds: funds });
      const cold = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.deepEqual(cold, syncBaseline);
      assert.deepEqual(cold, [
        { exchange: 'coinbase', pair: 'BTC-USDC', label: 'coinbase/BTC-USDC', orders: 0, sells: 0, pendingBuy: 0, placements: 1 },
      ]);
      assert.equal(readSpy.mock.callCount(), 1);

      // Warm read hits stat-keyed cache on the symlink target
      const warm = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.deepEqual(warm, cold);
      assert.equal(readSpy.mock.callCount(), 1);

      // Editing the symlink target invalidates the cache on the next read
      fs.writeFileSync(targetFile, JSON.stringify({
        version: 1,
        intents: [
          { id: 'sym-1', status: 'unresolved', action: 'dca_buy' },
          { id: 'sym-2', status: 'unresolved', action: 'dca_sell_retry' },
        ],
      }));
      bumpMtime(targetFile);

      const afterEdit = await assertNoSyncFs(t, () => dcaDeprecation.inventoryLegacyDcaAsync({ configuredFunds: funds }));
      assert.deepEqual(afterEdit, [
        { exchange: 'coinbase', pair: 'BTC-USDC', label: 'coinbase/BTC-USDC', orders: 0, sells: 0, pendingBuy: 0, placements: 2 },
      ]);
      assert.equal(readSpy.mock.callCount(), 2);
    });
  });

  describe('GET /api/exchanges async readers (regime, dry-run, auto-resume)', () => {
    it('reads 12 funds with zero sync fund-file I/O, caches warm reads, invalidates on edit, and isolates corrupt files', async (t) => {
      const pairs = [
        'BTC-USDC', 'ETH-USDC', 'SOL-USDC', 'AVAX-USDC',
        'LINK-USDC', 'UNI-USDC', 'AAVE-USDC', 'DOGE-USDC',
        'LTC-USDC', 'XRP-USDC', 'ADA-USDC', 'DOT-USDC',
      ];
      /** @type {Record<string, any>} */
      const pairConfigs = {};
      for (let i = 0; i < pairs.length; i++) {
        pairConfigs[pairs[i]] = {
          productId: pairs[i],
          dryRun: i % 3 === 0, // 4 dry-run funds, 8 live funds
        };
      }
      writeCompleteConfig({ exchanges: { coinbase: { pairs: pairConfigs } } });

      // Populate live regime-state.json, dry-run-state.json, corrupt file, and running flag
      const writeLive = (pair, lifecycle, reason = null) => {
        const dir = path.join(tmpRoot, 'coinbase', pair);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'regime-state.json');
        fs.writeFileSync(file, JSON.stringify({ position: { lifecycle, lifecycleReason: reason }, regime: {} }));
        return file;
      };
      const writeDryRun = (pair, lifecycle, reason = null) => {
        const dir = path.join(tmpRoot, 'coinbase', pair);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'dry-run-state.json');
        fs.writeFileSync(file, JSON.stringify({
          version: 1,
          state: { isDryRun: true, savedAt: 1000, position: { lifecycle, lifecycleReason: reason }, executor: {} },
        }));
        return file;
      };

      const btcDryFile = writeDryRun('BTC-USDC', 'draining', 'paper-drain');
      const ethLiveFile = writeLive('ETH-USDC', 'closed', 'live-closed');
      const solLiveFile = path.join(tmpRoot, 'coinbase', 'SOL-USDC', 'regime-state.json');
      fs.mkdirSync(path.dirname(solLiveFile), { recursive: true });
      fs.writeFileSync(solLiveFile, '{corrupt');
      saveRegimeRunningFlag('coinbase', 'ETH-USDC', true);

      // Direct helper check: zero sync fs calls at all
      assert.equal(await assertNoSyncFs(t, () => shouldAutoResumeRegimeAsync('coinbase', 'ETH-USDC')), true);
      assert.equal(await assertNoSyncFs(t, () => shouldAutoResumeRegimeAsync('coinbase', 'BTC-USDC')), false);
      const dryPeek = await assertNoSyncFs(t, () => dryRunState.peekStateAsync('coinbase', 'BTC-USDC'));
      assert.equal(dryPeek?.position?.lifecycle, 'draining');
      const liveSafe = await assertNoSyncFs(t, () => regimeStateStore.loadFundRegimeStateReadOnlySafeAsync('coinbase', 'ETH-USDC'));
      assert.equal(liveSafe.error, null);
      assert.equal(/** @type {any} */ (liveSafe.state)?.position?.lifecycle, 'closed');

      const app = createFakeApp();
      registerExchangeRoutes(app, {
        exchangeIPCMap: { coinbase: { isConnected: () => true, request: async () => ({ success: true }) } },
      });

      const readSpy = t.mock.method(fs.promises, 'readFile');

      // Cold GET /api/exchanges: zero sync fs on fund data dir, preserves config order
      const coldRes = await assertNoSyncFs(t, () => invoke(app, 'GET /api/exchanges'), { forbiddenPrefix: tmpRoot });
      assert.equal(coldRes.statusCode, 200);
      assert.deepEqual(coldRes.body.exchanges.map((f) => f.pair), pairs, 'preserves exact config order');

      const byPair = (res) => Object.fromEntries(res.body.exchanges.map((f) => [f.pair, f]));
      const coldMap = byPair(coldRes);
      assert.equal(coldMap['BTC-USDC'].lifecycle, 'draining');
      assert.equal(coldMap['BTC-USDC'].lifecycleReason, 'paper-drain');
      assert.equal(coldMap['ETH-USDC'].lifecycle, 'closed');
      assert.equal(coldMap['ETH-USDC'].regimeRunning, true);
      assert.equal(coldMap['SOL-USDC'].lifecycle, 'unknown');
      assert.match(coldMap['SOL-USDC'].stateError, /corrupted or unreadable/);
      assert.equal(coldMap['LINK-USDC'].lifecycle, 'active');

      // Repair SOL-USDC and do a cold->warm check
      writeLive('SOL-USDC', 'active', 'repaired');
      bumpMtime(solLiveFile);
      const afterRepair = await assertNoSyncFs(t, () => invoke(app, 'GET /api/exchanges'), { forbiddenPrefix: tmpRoot });
      assert.equal(byPair(afterRepair)['SOL-USDC'].lifecycle, 'active');
      assert.equal(byPair(afterRepair)['SOL-USDC'].stateError, null);

      // Warm GET /api/exchanges: zero fs.promises.readFile calls across all 12 funds
      readSpy.mock.resetCalls();
      const warmRes = await assertNoSyncFs(t, () => invoke(app, 'GET /api/exchanges'), { forbiddenPrefix: tmpRoot });
      assert.deepEqual(warmRes.body, afterRepair.body);
      assert.equal(readSpy.mock.callCount(), 0, 'warm GET /api/exchanges must not re-read unchanged fund files');

      // External edits to regime-state.json and dry-run-state.json invalidate cache immediately
      writeLive('ETH-USDC', 'active', 'reopened');
      bumpMtime(ethLiveFile);
      writeDryRun('BTC-USDC', 'closed', 'paper-done');
      bumpMtime(btcDryFile);

      const afterEdit = await assertNoSyncFs(t, () => invoke(app, 'GET /api/exchanges'), { forbiddenPrefix: tmpRoot });
      assert.equal(byPair(afterEdit)['ETH-USDC'].lifecycle, 'active');
      assert.equal(byPair(afterEdit)['ETH-USDC'].lifecycleReason, 'reopened');
      assert.equal(byPair(afterEdit)['BTC-USDC'].lifecycle, 'closed');
      assert.equal(byPair(afterEdit)['BTC-USDC'].lifecycleReason, 'paper-done');
    });
  });

  describe('dcaLegacyState.loadStateAsync and GET /api/:exchange/state', () => {
    it('caches by stat signature, isolates totalAllocation adjustments from cached state, invalidates on edit, and leaves state.json untouched', async (t) => {
      writeCompleteConfig({
        exchanges: {
          coinbase: {
            pairs: {
              'BTC-USDC': { productId: 'BTC-USDC', totalAllocation: 150, dryRun: false },
            },
          },
        },
      });

      const stateDir = path.join(tmpRoot, 'coinbase', 'BTC-USDC');
      fs.mkdirSync(stateDir, { recursive: true });
      const stateFile = path.join(stateDir, 'state.json');

      // Missing state.json: returns initial state and is never cached
      const missingState = await assertNoSyncFs(t, () => dcaLegacyState.loadStateAsync({ totalAllocation: 100 }, 'coinbase', 'BTC-USDC'));
      assert.equal(missingState.initialAllocation, 100);
      assert.equal(missingState.usdcFundSize, 100);
      assert.deepEqual(missingState.orders, []);

      // Write state.json on disk -> picked up immediately on next call
      fs.writeFileSync(stateFile, JSON.stringify({
        initialAllocation: 100,
        usdcFundSize: 40,
        totalDaysRun: 5,
        orders: [{ status: 'pending', orderId: 'o1' }],
      }));
      const hashBefore = sha256(stateFile);

      const readSpy = t.mock.method(fs.promises, 'readFile');
      const first = await assertNoSyncFs(t, () => dcaLegacyState.loadStateAsync({ totalAllocation: 150 }, 'coinbase', 'BTC-USDC'));
      assert.equal(first.totalIntervalsRun, 5);
      assert.equal(first.initialAllocation, 150);
      assert.equal(first.usdcFundSize, 90, '40 + (150 - 100) = 90');
      assert.equal(readSpy.mock.callCount(), 1);

      // Warm cache hit with DIFFERENT totalAllocation must compute from unmutated cached disk state (100 -> 40)
      const second = await assertNoSyncFs(t, () => dcaLegacyState.loadStateAsync({ totalAllocation: 200 }, 'coinbase', 'BTC-USDC'));
      assert.equal(second.initialAllocation, 200);
      assert.equal(second.usdcFundSize, 140, '40 + (200 - 100) = 140');
      assert.equal(readSpy.mock.callCount(), 1, 'warm loadStateAsync must hit cache');

      const third = await assertNoSyncFs(t, () => dcaLegacyState.loadStateAsync({ totalAllocation: 100 }, 'coinbase', 'BTC-USDC'));
      assert.equal(third.initialAllocation, 100);
      assert.equal(third.usdcFundSize, 40, '40 + (100 - 100) = 40');
      assert.equal(readSpy.mock.callCount(), 1);

      // GET /api/:exchange/state route end-to-end: zero sync fs on fund data dir
      const app = createFakeApp();
      registerExchangeRoutes(app, {
        exchangeIPCMap: { coinbase: { isConnected: () => true, request: async () => ({ success: true }) } },
      });
      const routeRes = await assertNoSyncFs(
        t,
        () => invoke(app, 'GET /api/:exchange/state', { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' } }),
        { forbiddenPrefix: tmpRoot },
      );
      assert.equal(routeRes.statusCode, 200);
      assert.equal(routeRes.body.initialAllocation, 150);
      assert.equal(routeRes.body.usdcFundSize, 90);
      assert.equal(routeRes.body.orders.length, 1);
      assert.equal(readSpy.mock.callCount(), 1, 'route reused stat-keyed cache');

      // External edit on disk invalidates cache on next GET
      fs.writeFileSync(stateFile, JSON.stringify({
        initialAllocation: 100,
        usdcFundSize: 60,
        totalIntervalsRun: 6,
        orders: [{ status: 'pending', orderId: 'o1' }, { status: 'filled', orderId: 'o2' }],
      }));
      bumpMtime(stateFile);
      const updatedRes = await assertNoSyncFs(
        t,
        () => invoke(app, 'GET /api/:exchange/state', { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' } }),
        { forbiddenPrefix: tmpRoot },
      );
      assert.equal(updatedRes.statusCode, 200);
      assert.equal(updatedRes.body.usdcFundSize, 110, '60 + (150 - 100) = 110');
      assert.equal(updatedRes.body.orders.length, 2);
      assert.equal(readSpy.mock.callCount(), 2);

      // Corrupt state.json is rejected and never cached
      fs.writeFileSync(stateFile, '{ bad');
      bumpMtime(stateFile, 4_000);
      await assert.rejects(
        () => dcaLegacyState.loadStateAsync({ totalAllocation: 150 }, 'coinbase', 'BTC-USDC'),
        /corrupted or unreadable/,
      );

      // Restore original bytes and verify it recovers cleanly and never mutates the file
      fs.writeFileSync(stateFile, JSON.stringify({
        initialAllocation: 100,
        usdcFundSize: 40,
        totalDaysRun: 5,
        orders: [{ status: 'pending', orderId: 'o1' }],
      }));
      bumpMtime(stateFile, 6_000);
      const recovered = await assertNoSyncFs(t, () => dcaLegacyState.loadStateAsync({ totalAllocation: 150 }, 'coinbase', 'BTC-USDC'));
      assert.equal(recovered.usdcFundSize, 90);
      assert.equal(sha256(stateFile), hashBefore, 'Simple DCA state.json bytes remain identical');
    });
  });
});
