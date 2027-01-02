// @ts-check
/**
 * Coverage for PUT /api/backups/config (issue #547): the route previously
 * spread `req.body` straight into persisted config with no validation, so a
 * bad `intervalMs` reached `setInterval` (Node clamps a non-positive/NaN
 * delay to ~1ms, spinning a backup loop) and a bad `maxBackups` reached
 * `pruneBackups`'s raw slice (`0`/`null` deletes every stored archive). This
 * asserts the route now validates via BACKUP_CONFIG_SCHEMA like every sibling
 * settings route, rejects out-of-range/wrong-type input with 400 and leaves
 * the stored config untouched, rejects unknown keys, and that a valid PUT still
 * round-trips against GET.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('node:path');

const configUtils = require('../src/config/config-utils');
const registerSettingsRoutes = require('../src/routes/settings-routes');
const { createBackupScheduler } = require('../src/backup/backup-scheduler');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const { BACKUPS_DIR } = require('../src/backup/backup-common');
const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');

const BASE_CONFIG = {
  exchanges: { coinbase: { productId: 'BTC-USDC' } },
  global: {
    backup: {
      enabled: true,
      intervalMs: 24 * 60 * 60 * 1000,
      maxBackups: 7,
      fundStateIntervalMs: 60 * 60 * 1000,
      fundStateMaxBackups: 24,
      includePriceCache: false,
    },
  },
};

const setupFsMocks = (base) => {
  let writtenData = null;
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
    if (filePath === BACKUPS_DIR) return { mode: 0o700 };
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
  mock.method(fs, 'readdirSync', () => []);
  mock.method(fs.promises, 'mkdir', async () => undefined);
  mock.method(fs.promises, 'stat', async (filePath) => {
    if (filePath === BACKUPS_DIR) return { mode: 0o700 };
    throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
  });
  mock.method(fs.promises, 'readdir', async () => []);
  supportConfigDescriptors(USER_CONFIG_FILE);
  mock.method(fs, 'rmdirSync', () => {}); // paired with the synthetic lock-directory creation
};

const { invoke, createFakeApp } = require('./helpers/route-harness');

describe('PUT /api/backups/config', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  const setup = () => {
    setupFsMocks(BASE_CONFIG);
    let rescheduleCalls = 0;
    const app = createFakeApp();
    registerSettingsRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => { rescheduleCalls++; },
    });
    return { app, getRescheduleCalls: () => rescheduleCalls };
  };

  const getConfig = (app) => invoke(app, 'GET /api/backups');
  const putConfig = (app, body) => invoke(app, 'PUT /api/backups/config', { body });

  const invalidCases = [
    { label: 'intervalMs: 0', body: { intervalMs: 0 } },
    { label: 'intervalMs: negative', body: { intervalMs: -1 } },
    { label: 'intervalMs: below the 5-minute floor', body: { intervalMs: 299999 } },
    { label: 'intervalMs: non-numeric string', body: { intervalMs: 'soon' } },
    { label: 'intervalMs: null', body: { intervalMs: null } },
    { label: 'intervalMs: NaN', body: { intervalMs: NaN } },
    { label: 'intervalMs: Infinity', body: { intervalMs: Infinity } },
    { label: 'intervalMs: timer overflow', body: { intervalMs: 2147483648 } },
    { label: 'fundStateIntervalMs: timer overflow', body: { fundStateIntervalMs: 2147483648 } },
    { label: 'fundStateIntervalMs: 30 days', body: { fundStateIntervalMs: 30 * 24 * 60 * 60 * 1000 } },
    { label: 'maxBackups: 0', body: { maxBackups: 0 } },
    { label: 'maxBackups: null', body: { maxBackups: null } },
    { label: 'maxBackups: negative', body: { maxBackups: -1 } },
    { label: 'maxBackups: non-integer', body: { maxBackups: 2.5 } },
    { label: 'maxBackups: numeric string', body: { maxBackups: '5' } },
    { label: 'enabled: non-boolean', body: { enabled: 'true' } },
    { label: 'includePriceCache: non-boolean', body: { includePriceCache: 'yes' } },
  ];

  for (const { label, body } of invalidCases) {
    it(`rejects ${label} with 400 and leaves stored config unchanged`, async () => {
      const { app, getRescheduleCalls } = setup();
      const before = await getConfig(app);
      const res = await putConfig(app, body);
      assert.equal(res.statusCode, 400, JSON.stringify(res.body));
      assert.equal(res.body.success, false);
      assert.ok(res.body.errors.length > 0);
      assert.deepStrictEqual((await getConfig(app)).body, before.body);
      assert.equal(getRescheduleCalls(), 0);
    });
  }

  it('rejects a mixed update with an unknown key and leaves config unchanged', async () => {
    const { app, getRescheduleCalls } = setup();
    const before = configUtils.getBackupConfig();
    const res = await putConfig(app, { maxBackups: 3, unknownKey: 'sneaky' });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.deepEqual(res.body.errors, ['unknownKey: unknown field']);
    assert.deepEqual(configUtils.getBackupConfig(), before);
    assert.equal(getRescheduleCalls(), 0);
  });

  it('accepts a valid update, persists it, reschedules the timer, and round-trips against GET', async () => {
    const { app, getRescheduleCalls } = setup();
    const res = await putConfig(app, {
      enabled: false,
      intervalMs: 21600000,
      maxBackups: 14,
      fundStateIntervalMs: 3600000,
      fundStateMaxBackups: 48,
      includePriceCache: true,
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.config.enabled, false);
    assert.equal(res.body.config.intervalMs, 21600000);
    assert.equal(res.body.config.maxBackups, 14);
    assert.equal(res.body.config.fundStateIntervalMs, 3600000);
    assert.equal(res.body.config.fundStateMaxBackups, 48);
    assert.equal(res.body.config.includePriceCache, true);
    assert.equal(getRescheduleCalls(), 1);

    const read = await getConfig(app);
    assert.deepStrictEqual(read.body.config, res.body.config);
  });

  it('a stored 60 Max Backups survives an unrelated edit, and 100 saves', async () => {
    setupFsMocks({ ...BASE_CONFIG, global: { backup: { ...BASE_CONFIG.global.backup, maxBackups: 60 } } });
    const app = createFakeApp();
    registerSettingsRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });
    const edited = await putConfig(app, { includePriceCache: true });
    assert.equal(edited.statusCode, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.config.maxBackups, 60);
    assert.equal((await getConfig(app)).body.config.maxBackups, 60);

    const saved = await putConfig(app, { maxBackups: 100 });
    assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
    assert.equal((await getConfig(app)).body.config.maxBackups, 100);
  });

  it('boundary values for intervalMs and maxBackups are accepted', async () => {
    const { app } = setup();
    const res = await putConfig(app, { intervalMs: 300000, maxBackups: 1 });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.config.intervalMs, 300000);
    assert.equal(res.body.config.maxBackups, 1);

    const res2 = await putConfig(app, { maxBackups: 100 });
    assert.equal(res2.statusCode, 200, JSON.stringify(res2.body));
    assert.equal(res2.body.config.maxBackups, 100);

    const res3 = await putConfig(app, { intervalMs: 2147483647, fundStateIntervalMs: 2147483647 });
    assert.equal(res3.statusCode, 200, JSON.stringify(res3.body));
    assert.equal(res3.body.config.intervalMs, 2147483647);
    assert.equal(res3.body.config.fundStateIntervalMs, 2147483647);
  });
});

describe('POST /api/backups and the scheduled failure status', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  it('clears the archive failure after a successful manual backup only', async () => {
    setupFsMocks(BASE_CONFIG);
    const timers = [];
    const scheduler = createBackupScheduler({
      getConfig: () => BASE_CONFIG.global.backup,
      setTimer: (fn) => { const t = { fn }; timers.push(t); return t; },
      clearTimer: () => {},
      log: () => {},
      kinds: Object.fromEntries(['archive', 'fundState'].map((name) => [name, {
        label: name, failLabel: name, intervalKey: 'intervalMs', newest: () => null,
        run: async () => ({ success: false, error: 'zip not found' }),
      }])),
    });
    scheduler.reschedule();
    timers.slice(0, 2).forEach((t) => t.fn());
    await new Promise((r) => setImmediate(r));

    /** @type {{success: boolean, error?: string, filename?: string, sizeBytes?: number}} */
    let manualResult = { success: false, error: 'zip not found' };
    const app = createFakeApp();
    registerSettingsRoutes(app, {
      runBackup: async () => manualResult,
      notifier: {},
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
      getBackupSchedulerStatus: () => scheduler.getStatus(),
      clearBackupFailure: () => scheduler.clearFailure('archive'),
    });
    const status = async () => (await invoke(app, 'GET /api/backups')).body.schedulerStatus;

    assert.equal((await invoke(app, 'POST /api/backups')).statusCode, 500);
    assert.equal((await status()).archive.consecutiveFailures, 1);

    manualResult = { success: true, filename: 'manual.zip', sizeBytes: 42 };
    assert.equal((await invoke(app, 'POST /api/backups')).statusCode, 200);
    const after = await status();
    assert.deepEqual(after.archive, { lastFailure: null, consecutiveFailures: 0 });
    assert.equal(after.fundState.consecutiveFailures, 1);
  });
});

describe('GET /api/backups async fund-state listing', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  it('awaits listFundStateBackupsAsync({ cached: true, lightweight: true }) for GET /api/backups', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const calls = [];
    const expected = [{ snapshotId: 'fund-state-1', createdAt: '2026-10-01T00:00:00.000Z', funds: [], placementIntentsCaptured: true, sizeBytes: 42 }];
    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        listBackups: async () => [],
        listFundStateBackupsAsync: async (options) => {
          calls.push(options);
          return expected;
        },
      }),
      'config/config-utils': (actual) => ({
        ...actual,
        getBackupConfig: () => BASE_CONFIG.global.backup,
      }),
    });
    const app = createFakeApp();
    registerRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });
    const res = await invoke(app, 'GET /api/backups');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, [{ cached: true, lightweight: true }]);
    assert.deepEqual(res.body.fundStateBackups, expected);
  });

  it('runs listBackups() and listFundStateBackupsAsync({ cached: true, lightweight: true }) concurrently for GET /api/backups', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    /** @type {PromiseWithResolvers<void>} */
    const fundStateStarted = Promise.withResolvers();
    const events = [];
    const expectedBackups = [{ filename: 'backup-2026-10-01.zip', createdAt: '2026-10-01T00:00:00.000Z', sizeBytes: 123 }];
    const expectedFundState = [{ snapshotId: 'fund-state-1', createdAt: '2026-10-01T00:00:00.000Z', funds: [], placementIntentsCaptured: true, sizeBytes: 42 }];
    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        listBackups: async () => {
          events.push('listBackups:start');
          // Only resolves once listFundStateBackupsAsync has also been invoked.
          await fundStateStarted.promise;
          events.push('listBackups:end');
          return expectedBackups;
        },
        listFundStateBackupsAsync: async (options) => {
          assert.deepEqual(options, { cached: true, lightweight: true });
          events.push('listFundStateBackupsAsync:start');
          fundStateStarted.resolve();
          return expectedFundState;
        },
      }),
      'config/config-utils': (actual) => ({
        ...actual,
        getBackupConfig: () => BASE_CONFIG.global.backup,
      }),
    });
    const app = createFakeApp();
    registerRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });

    const res = await invoke(app, 'GET /api/backups');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(events, ['listBackups:start', 'listFundStateBackupsAsync:start', 'listBackups:end']);
    assert.deepEqual(res.body, {
      success: true,
      backups: expectedBackups,
      fundStateBackups: expectedFundState,
      config: BASE_CONFIG.global.backup,
      schedulerStatus: null,
    });
  });

  it('awaits deleteBackupAsync for DELETE /api/backups/:filename', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const deleted = [];
    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        deleteBackupAsync: async (filename) => {
          deleted.push(filename);
          if (filename === 'backup-missing.zip') return { success: false, error: 'Backup not found' };
          return { success: true };
        },
      }),
    });
    const app = createFakeApp();
    registerRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });

    const okRes = await invoke(app, 'DELETE /api/backups/:filename', { params: { filename: 'backup-2026-01-01.zip' } });
    assert.equal(okRes.statusCode, 200);
    assert.deepEqual(okRes.body, { success: true });

    const errRes = await invoke(app, 'DELETE /api/backups/:filename', { params: { filename: 'backup-missing.zip' } });
    assert.equal(errRes.statusCode, 400);
    assert.deepEqual(errRes.body, { success: false, error: 'Backup not found' });
    assert.deepEqual(deleted, ['backup-2026-01-01.zip', 'backup-missing.zip']);
  });
});

describe('POST /api/backups/fund-state', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  const makeEngineIpc = (calls, name) => ({
    isConnected: () => true,
    request: async (channel, payload) => {
      calls.push({ exchange: name, channel, payload });
      if (channel === 'engine:maintenance') return { success: true, maintenance: payload };
      if (channel === 'engine:backup-pause') return { success: true, quiesced: true };
      return { success: true };
    },
  });

  it('pauses only the target exchange for a single-fund snapshot and prunes only that fund\'s single-fund snapshots', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const { createGatewayBackupRunner } = require('../src/backup/backup-coordinator');
    const ipcCalls = [];
    const snapshotCalls = [];
    const pruneCalls = [];
    let clearedFailure = 0;

    const exchangeIPCMap = {
      coinbase: makeEngineIpc(ipcCalls, 'coinbase'),
      gemini: makeEngineIpc(ipcCalls, 'gemini'),
    };
    const runBackup = createGatewayBackupRunner({
      exchangeIPCMap,
      featureWriters: () => [],
      configuredExchanges: () => ['coinbase', 'gemini'],
      drainWrites: async () => ({ drained: true, pending: [] }),
    });

    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        snapshotFundStateBackupAsync: async (opts) => {
          snapshotCalls.push(opts);
          return {
            success: true,
            snapshot: { snapshotId: 'fund-state-single-1' },
          };
        },
        finalizeFundStateBackupAsync: async () => ({
          success: true,
          snapshotId: 'fund-state-single-1',
          createdAt: '2026-12-30T00:00:00.000Z',
          scope: 'single-fund',
          funds: [{ exchange: 'coinbase', pair: 'BTC-USDC', files: ['fill-ledger.json'] }],
          files: 1,
          sizeBytes: 1234,
        }),
        pruneFundStateBackupsAsync: async (max, opts) => {
          pruneCalls.push({ max, opts });
          return { pruned: 0, remaining: 1 };
        },
      }),
      'config/config-utils': (actual) => ({
        ...actual,
        getBackupConfig: () => BASE_CONFIG.global.backup,
      }),
    });

    const app = createFakeApp();
    registerRoutes(app, {
      runBackup,
      notifier: {},
      exchangeIPCMap,
      rescheduleBackupTimer: () => {},
      clearFundStateBackupFailure: () => { clearedFailure++; },
    });

    const res = await invoke(app, 'POST /api/backups/fund-state', {
      body: { exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.snapshotId, 'fund-state-single-1');
    assert.deepEqual(snapshotCalls, [{ fund: { exchange: 'coinbase', pair: 'BTC-USDC' } }]);
    assert.deepEqual(
      pruneCalls,
      [{ max: 24, opts: { scope: 'single-fund', fund: { exchange: 'coinbase', pair: 'BTC-USDC' } } }],
      'single-fund on-demand snapshot must bound only its own single-fund retention',
    );
    assert.equal(clearedFailure, 0, 'single-fund snapshot does not clear global scheduled fundState failure');
    assert.deepEqual(
      [...new Set(ipcCalls.map((c) => c.exchange))],
      ['coinbase'],
      'only the target exchange should be paused',
    );
  });

  it('captures all funds, prunes fleet retention, and clears fundState failure when exchange and pair are omitted', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const { createGatewayBackupRunner } = require('../src/backup/backup-coordinator');
    const ipcCalls = [];
    const snapshotCalls = [];
    const pruneArgs = [];
    let clearedFailure = 0;

    const exchangeIPCMap = {
      coinbase: makeEngineIpc(ipcCalls, 'coinbase'),
      gemini: makeEngineIpc(ipcCalls, 'gemini'),
    };
    const runBackup = createGatewayBackupRunner({
      exchangeIPCMap,
      featureWriters: () => [],
      configuredExchanges: () => ['coinbase', 'gemini'],
      drainWrites: async () => ({ drained: true, pending: [] }),
    });

    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        snapshotFundStateBackupAsync: async (opts) => {
          snapshotCalls.push(opts);
          return { success: true, snapshot: { snapshotId: 'fund-state-all-1' } };
        },
        finalizeFundStateBackupAsync: async () => ({
          success: true,
          snapshotId: 'fund-state-all-1',
          createdAt: '2026-12-30T00:00:00.000Z',
          scope: 'fleet',
          funds: [
            { exchange: 'coinbase', pair: 'BTC-USDC', files: ['fill-ledger.json'] },
            { exchange: 'gemini', pair: 'SOL-USD', files: ['fill-ledger.json'] },
          ],
          files: 2,
          sizeBytes: 2468,
        }),
        pruneFundStateBackupsAsync: async (max, opts) => {
          pruneArgs.push({ max, opts });
          return { pruned: 1, remaining: 24 };
        },
      }),
      'config/config-utils': (actual) => ({
        ...actual,
        getBackupConfig: () => BASE_CONFIG.global.backup,
      }),
    });

    const app = createFakeApp();
    registerRoutes(app, {
      runBackup,
      notifier: {},
      exchangeIPCMap,
      rescheduleBackupTimer: () => {},
      clearFundStateBackupFailure: () => { clearedFailure++; },
    });

    const res = await invoke(app, 'POST /api/backups/fund-state', { body: {} });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.snapshotId, 'fund-state-all-1');
    assert.deepEqual(snapshotCalls, [{}]);
    assert.deepEqual(pruneArgs, [{ max: 24, opts: { scope: 'fleet' } }]);
    assert.equal(clearedFailure, 1);
    assert.deepEqual([...new Set(ipcCalls.map((c) => c.exchange))].sort(), ['coinbase', 'gemini']);
  });

  it('validates partial/unsafe parameters with 400 and maps fund-not-found (404) and lock/DCA conflicts (409)', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    /** @type {{success: boolean, code?: string, error?: string}} */
    let runResult = { success: false, code: 'fund-not-found', error: 'Configured fund not found: coinbase/DOGE-USD' };
    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'config/config-utils': (actual) => ({
        ...actual,
        getBackupConfig: () => BASE_CONFIG.global.backup,
      }),
    });
    const app = createFakeApp();
    registerRoutes(app, {
      runBackup: async () => runResult,
      notifier: {},
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });

    assert.equal((await invoke(app, 'POST /api/backups/fund-state', { body: { exchange: 'coinbase' } })).statusCode, 400);
    assert.equal((await invoke(app, 'POST /api/backups/fund-state', { body: { pair: 'BTC-USDC' } })).statusCode, 400);
    assert.equal((await invoke(app, 'POST /api/backups/fund-state', { body: { exchange: '../etc', pair: 'BTC-USDC' } })).statusCode, 400);

    assert.equal((await invoke(app, 'POST /api/backups/fund-state', { body: { exchange: 'coinbase', pair: 'DOGE-USD' } })).statusCode, 404);

    runResult = { success: false, code: 'maintenance-in-progress', error: 'Another maintenance operation is in progress' };
    assert.equal((await invoke(app, 'POST /api/backups/fund-state', { body: {} })).statusCode, 409);

    runResult = { success: false, code: 'dca-import-pending', error: 'Pending DCA import' };
    assert.equal((await invoke(app, 'POST /api/backups/fund-state', { body: { exchange: 'coinbase', pair: 'BTC-USDC' } })).statusCode, 409);
  });
});

describe('GET /api/backups/fund-state/:snapshotId/:exchange/:pair/preview', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  it('returns 200 with diff data for a valid snapshot without touching engines', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const calls = [];
    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        inspectFundStateSnapshotDiffAsync: async (snapshotId, exchange, pair) => {
          calls.push({ snapshotId, exchange, pair });
          return {
            success: true,
            snapshotId,
            exchange,
            pair,
            restorable: true,
            blocked: null,
            placementIntentsCaptured: true,
            warnings: [],
            live: { fillCount: 4, newestFillAt: 1700000002000, regimeMode: 'CAUTION', regimeAvailable: true, manualTradeCount: 1, manualTradeActiveCount: 1, placementIntentCount: 0, unavailableFiles: [] },
            snapshot: { fillCount: 2, newestFillAt: 1700000001000, regimeMode: 'HARVEST', regimeAvailable: true, manualTradeCount: 1, manualTradeActiveCount: 1, placementIntentCount: 0, unavailableFiles: [] },
            diff: { totalFillsDelta: -2, fillsRolledBack: 2, fillsRestored: 0, newestFillAtLive: 1700000002000, newestFillAtSnapshot: 1700000001000, regimeModeChanged: true, manualTradeDelta: 0, placementIntentsAfterMerge: 0 },
            files: [{ filename: 'fill-ledger.json', action: 'replace' }],
          };
        },
      }),
    });

    let ipcCalled = false;
    const app = createFakeApp();
    registerRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: { coinbase: { send: async () => { ipcCalled = true; } } },
      rescheduleBackupTimer: () => {},
    });

    const res = await invoke(app, 'GET /api/backups/fund-state/:snapshotId/:exchange/:pair/preview', {
      params: { snapshotId: 'snap-2026', exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.restorable, true);
    assert.equal(res.body.diff.fillsRolledBack, 2);
    assert.deepEqual(calls, [{ snapshotId: 'snap-2026', exchange: 'coinbase', pair: 'BTC-USDC' }]);
    assert.equal(ipcCalled, false);
  });

  it('returns 400 for unsafe segments and 404 for a missing snapshot', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const registerRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        inspectFundStateSnapshotDiffAsync: async (snapshotId) => (
          snapshotId.includes('..')
            ? { success: false, code: 'invalid-fund', error: 'Invalid fund-state snapshot or fund identity' }
            : { success: false, code: 'snapshot-not-found', error: 'Fund-state snapshot not found' }
        ),
      }),
    });

    const app = createFakeApp();
    registerRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });

    const bad = await invoke(app, 'GET /api/backups/fund-state/:snapshotId/:exchange/:pair/preview', {
      params: { snapshotId: '../evil', exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.success, false);

    const missing = await invoke(app, 'GET /api/backups/fund-state/:snapshotId/:exchange/:pair/preview', {
      params: { snapshotId: 'nonexistent-snap-id', exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.success, false);
    assert.equal(missing.body.code, 'snapshot-not-found');
  });
});

describe('POST /api/backups/:filename/restore notifier cache invalidation', () => {
  const { STATE_FILE, readNotifierState, updateNotifierState, flushNotifierState, resetNotifierStateCache } = require('../src/gateway/daily-summary');

  afterEach(async () => {
    await flushNotifierState().catch(() => {});
    resetNotifierStateCache();
    fs.rmSync(STATE_FILE, { force: true });
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  it('reloads restored notifier-state.json from disk after restore invalidates caches', async () => {
    resetNotifierStateCache();
    updateNotifierState({ held: [{ text: 'stale-before-restore' }], heldDropped: 2 });
    await flushNotifierState();
    assert.deepEqual(readNotifierState(), { held: [{ text: 'stale-before-restore' }], heldDropped: 2 });

    const restoredState = {
      held: [{ text: 'restored-from-backup' }],
      heldDropped: 0,
      funds: { 'coinbase/BTC-USDC': { date: '2026-01-01T00:00:00.000Z', realizedPnL: 42, dryRun: false } },
    };

    const app = createFakeApp();
    registerSettingsRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
      createRecoveryPoint: async () => ({ success: true, filename: 'recovery.zip' }),
      stageRestore: async () => ({ ok: true, handle: { discard() {} } }),
      applyStaged: async () => {
        await fs.promises.mkdir(path.dirname(STATE_FILE), { recursive: true });
        await fs.promises.writeFile(STATE_FILE, JSON.stringify(restoredState, null, 2));
        return { success: true, filesRestored: 1 };
      },
    });

    const res = await invoke(app, 'POST /api/backups/:filename/restore', {
      params: { filename: 'backup-old.zip' },
      body: {},
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.deepEqual(readNotifierState(), restoredState);
  });
});

describe('POST /api/backups/:filename/restore backup timer rescheduling', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  /**
   * @param {{applied: Object, staged?: {ok: boolean, error?: string, handle?: {discard(): void}}, reschedule: () => void}} opts
   */
  const restoreWith = async ({ applied, staged = { ok: true, handle: { discard() {} } }, reschedule }) => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerSettingsRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: reschedule,
      createRecoveryPoint: async () => ({ success: true, filename: 'recovery.zip' }),
      stageRestore: async () => staged,
      applyStaged: async () => applied,
    });
    return invoke(app, 'POST /api/backups/:filename/restore', { params: { filename: 'backup-old.zip' }, body: {} });
  };

  it('reschedules the backup timers once after a full restore that restored config.json', async () => {
    let calls = 0;
    const res = await restoreWith({
      applied: { success: true, filesRestored: 3, configRestored: true },
      reschedule: () => { calls++; },
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.configRestored, true);
    assert.equal(calls, 1);
  });

  it('does not reschedule when the archive restored data files only (configRestored false)', async () => {
    let calls = 0;
    const res = await restoreWith({
      applied: { success: true, filesRestored: 3, configRestored: false },
      reschedule: () => { calls++; },
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(calls, 0);
  });

  it('does not reschedule when the restore is refused before it applies', async () => {
    let calls = 0;
    const res = await restoreWith({
      applied: { success: true, filesRestored: 0, configRestored: true },
      staged: { ok: false, error: 'archive is corrupt' },
      reschedule: () => { calls++; },
    });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(calls, 0);
  });

  it('keeps the committed restore successful when rescheduling throws', async () => {
    for (const thrown of [new Error('config unreadable'), undefined]) {
      const res = await restoreWith({
        applied: { success: true, filesRestored: 3, configRestored: true },
        reschedule: () => { throw thrown; },
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
      assert.equal(res.body.configRestored, true);
    }
  });
});

// Route modules whose dependencies are faked are loaded at file scope: loadWithFakes
// reads the route source from disk, and an earlier describe can leave fs.readFileSync
// mocked by its fixtures, so loading inside a test is not reliable.
const { loadWithFakes } = require('./helpers/module-fakes');
const compatibilityInspected = [];
const registerCompatibilityRoutes = loadWithFakes('routes/settings-routes', {
  'backup/backup-service': (actual) => ({
    ...actual,
    inspectBackup: async (filename) => {
      compatibilityInspected.push(filename);
      if (filename === 'good.zip') return { success: true, filename, hasManifest: true, funds: ['coinbase/BTC-USDC'] };
      if (filename === 'no-unzip.zip') return { success: false, code: 'verify-unavailable', error: 'unzip not found' };
      return { success: false, error: 'Backup not found' };
    },
  }),
});
const fundStateRestoreSeen = { preflight: [], restore: [], opts: null, configInvalidations: 0 };
const registerFundStateRestoreRoutes = loadWithFakes('routes/settings-routes', {
  'backup/restore-coordinator': (actual) => ({
    ...actual,
    performRestore: async (opts) => {
      fundStateRestoreSeen.opts = opts;
      return { status: 200, body: { success: true } };
    },
  }),
  'backup/backup-service': (actual) => ({
    ...actual,
    checkFundStateRestorePreconditionsAsync: async (snapshotId, exchange, pair, options) => {
      fundStateRestoreSeen.preflight.push({ snapshotId, exchange, pair, options });
      return { success: true };
    },
    restoreFundStateBackupAsync: async (snapshotId, exchange, pair, options) => {
      fundStateRestoreSeen.restore.push({ snapshotId, exchange, pair, options });
      return { success: true };
    },
  }),
  'config/config-utils': (actual) => ({
    ...actual,
    invalidateConfigCache: () => { fundStateRestoreSeen.configInvalidations++; },
  }),
});

describe('GET /api/backups/:filename/compatibility', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  it('forwards the filename to inspectBackup and maps success to 200 and failure to 400', async () => {
    const inspected = compatibilityInspected;
    inspected.length = 0;
    const app = createFakeApp();
    registerCompatibilityRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });
    const key = 'GET /api/backups/:filename/compatibility';

    const ok = await invoke(app, key, { params: { filename: 'good.zip' } });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.success, true);
    assert.equal(ok.body.hasManifest, true);

    const unavailable = await invoke(app, key, { params: { filename: 'no-unzip.zip' } });
    assert.equal(unavailable.statusCode, 400, JSON.stringify(unavailable.body));
    assert.equal(unavailable.body.code, 'verify-unavailable');

    const missing = await invoke(app, key, { params: { filename: 'missing.zip' } });
    assert.equal(missing.statusCode, 400, JSON.stringify(missing.body));
    assert.equal(missing.body.success, false);

    assert.deepEqual(inspected, ['good.zip', 'no-unzip.zip', 'missing.zip']);
  });
});

describe('POST /api/backups/fund-state/:snapshotId/:exchange/:pair/restore option forwarding', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  it('forwards strict boolean acceptMissingPlacementIntents and force, and invalidates both caches', async () => {
    const seen = fundStateRestoreSeen;
    seen.configInvalidations = 0;
    let candleInvalidations = 0;
    const app = createFakeApp();
    registerFundStateRestoreRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
      candleCache: { invalidate: () => { candleInvalidations++; } },
      createRecoveryPoint: async () => ({ success: true, filename: 'recovery.zip' }),
    });
    const key = 'POST /api/backups/fund-state/:snapshotId/:exchange/:pair/restore';
    const params = { snapshotId: 'fund-state-1', exchange: 'coinbase', pair: 'BTC-USDC' };

    const cases = [
      { label: 'boolean true', body: { acceptMissingPlacementIntents: true, force: true }, accept: true, force: true },
      { label: 'string "true" is not a boolean', body: { acceptMissingPlacementIntents: 'true', force: 'true' }, accept: false, force: false },
      { label: 'absent fields', body: {}, accept: false, force: false },
    ];
    for (const { label, body, accept, force } of cases) {
      seen.preflight = [];
      seen.restore = [];
      const res = await invoke(app, key, { params, body });
      assert.equal(res.statusCode, 200, `${label}: ${JSON.stringify(res.body)}`);
      assert.equal(seen.opts.force, force, `${label}: force`);
      // performRestore is faked, so invoke the closures it would call.
      await seen.opts.preflight();
      await seen.opts.restore();
      assert.deepEqual(seen.preflight, [{ snapshotId: 'fund-state-1', exchange: 'coinbase', pair: 'BTC-USDC', options: { acceptMissingPlacementIntents: accept } }], `${label}: preflight`);
      assert.equal(seen.restore.length, 1, `${label}: restore called once`);
      assert.equal(seen.restore[0].snapshotId, 'fund-state-1');
      assert.equal(seen.restore[0].options.acceptMissingPlacementIntents, accept, `${label}: restore acceptMissingPlacementIntents`);
    }

    seen.opts.invalidateCaches();
    assert.equal(seen.configInvalidations, 1, 'invalidateConfigCache runs on restore');
    assert.equal(candleInvalidations, 1, 'candleCache.invalidate runs on restore');
  });
});

describe('POST /api/backups/:filename/restore acknowledgedRemovedFunds forwarding', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  it('forwards an array, coerces any non-array to [], and omits the key when absent', async () => {
    const forwarded = [];
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerSettingsRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: { updateConfig: () => {}, sendTest: async () => ({ success: true }), getStats: () => ({}) },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
      createRecoveryPoint: async () => ({ success: true, filename: 'recovery.zip' }),
      // Refuse before apply: the staged options are the only thing under test here.
      stageRestore: async (filename, options) => {
        forwarded.push(options);
        return { ok: false, error: 'stop after staging' };
      },
    });
    const key = 'POST /api/backups/:filename/restore';
    const send = (body) => invoke(app, key, { params: { filename: 'backup-old.zip' }, body });

    const array = await send({ acknowledgedRemovedFunds: ['coinbase/BTC-USDC'] });
    assert.equal(array.statusCode, 400, JSON.stringify(array.body));
    const omitted = await send({});
    assert.equal(omitted.statusCode, 400, JSON.stringify(omitted.body));
    for (const value of ['coinbase/BTC-USDC', true, null]) {
      const res = await send({ acknowledgedRemovedFunds: value });
      assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    }

    assert.deepEqual(forwarded[0].acknowledgedRemovedFunds, ['coinbase/BTC-USDC']);
    assert.equal('acknowledgedRemovedFunds' in forwarded[1], false, 'undefined is omitted so planRestoreConfig keeps its null default');
    assert.deepEqual(forwarded[2].acknowledgedRemovedFunds, [], 'a string is not substring-matched');
    assert.deepEqual(forwarded[3].acknowledgedRemovedFunds, [], 'a boolean is coerced to []');
    assert.deepEqual(forwarded[4].acknowledgedRemovedFunds, [], 'null is coerced to []');
  });
});
