const { describe, it } = require('node:test');
const { createTestGateway, featureFakes } = require('./helpers/gateway-features');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createGatewayBackupRunner } = require('../src/backup/backup-coordinator');
const { createBackupKinds } = require('../src/backup/backup-scheduler');
const { trackPendingWrite, drainPendingWrites, getPendingWrites } = require('../src/storage/pending-writes');
const maintenance = require('../src/backup/restore-maintenance');
const backup = require('../src/backup/backup-service');
const { restoreBackup } = require('./helpers/restore-backup');
const { createUpDownService } = require('../src/updown/updown-service');
const { createPriceSources } = require('../src/updown/price-source');
const { updownLifecycle } = require('../src/updown/gateway-lifecycle');
const { readJSON, writeJSON } = require('../src/shared-utils');
const { JOURNAL_WRITE_LABEL } = require('../src/updown/scorecard');
const { ledgerOf, fixturePayload } = require('./helpers/ledger-fixture');
const { createRes } = require('./helpers/route-harness');
const configUtils = require('../src/config/config-utils');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const { loadWithFakes } = require('./helpers/module-fakes');

const logger = { info() {}, warn() {}, error() {} };
// Exercise the gateway's route registration wrapper and shared backup runner
// without starting listeners, PM2, real exchange clients, or live services.
const setup = (t, { disconnected = false, resumeFails = false, createFails = false, pausePrune = false, pruneFails = false, convertDca } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-manual-backup-'));
  const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'base.json') };
  const fundDir = path.join(paths.dataDir, 'coinbase', 'BTC-USDC');
  fs.mkdirSync(fundDir, { recursive: true });
  fs.writeFileSync(paths.baseConfigFile, JSON.stringify({
    exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } } } },
  }));
  const events = [];
  const gates = [];
  const operations = [];
  const drainEntered = Promise.withResolvers();
  const pruneEntered = Promise.withResolvers();
  const finishPrune = Promise.withResolvers();
  gates.push(finishPrune);
  let copies = 0;
  let prunes = 0;
  const write = (file, generation) => fs.writeFileSync(path.join(fundDir, file), JSON.stringify(fixturePayload(file, { generation })));
  const service = (name, running) => ({
    getStatus: () => ({ running }),
    stop: async () => { events.push(`stop:${name}`); },
    start: async () => { events.push(`start:${name}`); },
  });
  const exchangeIPCMap = { coinbase: {
    isConnected: () => !disconnected,
    request: async (channel, payload, exchange, pair) => {
      events.push(channel === 'engine:maintenance' ? `${channel}:${payload.active}` : channel);
      if (channel === IPC_CHANNELS.REGIME_CONVERT_DCA) return convertDca(payload, exchange, pair);
      if (channel === 'engine:maintenance') return { success: true, maintenance: payload.active ? { reason: payload.reason } : null };
      if (channel === 'engine:backup-resume' && resumeFails) return { success: false };
      return { success: true, quiesced: true };
    },
  } };
  const handlers = {};
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map((method) => [method,
    (url, handler) => { handlers[`${method} ${url}`] = handler; },
  ]));
  let routes;
  const services = {
    updownService: service('updown', true),
    Sentinel: service('sentinel', false), Arbitrage: service('arbitrage', true),
    upDipPaper: { ...service('paper', true), isRunning: () => true },
    upDipShadow: { ...service('shadow', true), isRunning: () => true },
    btcFeedService: { pauseHistory: async () => {}, resumeHistory() {}, pauseSeconds: async () => {}, resumeSeconds() {} },
  };
  const gateway = createTestGateway({
    ...featureFakes(services),
    // Route registrations land in `handlers`, and the settings routes receive
    // the gateway's drain-tracking wrapper for the vm harness below.
    'gateway/gateway-shutdown': (actual) => ({ ...actual, createGatewayShutdown: (options) => ({
      ...actual.createGatewayShutdown(options), routes: () => app,
    }) }),
    'routes/settings-routes': () => (wrapped) => { routes = wrapped; },
    'routes/regime-routes': (register) => (wrapped) => register(wrapped, { exchangeIPCMap }),
  });
  assert.equal(gateway.shutdownRoutes, app);
  const runBackup = createGatewayBackupRunner({
    exchangeIPCMap, configuredExchanges: () => ['coinbase'], logger,
    // A short deadline makes accidental self-draining fail deterministically.
    drainWrites: (_timeoutMs, matches) => {
      drainEntered.resolve();
      return drainPendingWrites(100, matches);
    },
    featureWriters: gateway.features.writers,
  });
  const fakeBackupService = {
    ...backup,
    snapshotBackup: (options) => {
      copies++;
      events.push('archive');
      return createFails ? { success: false, error: 'Synthetic archive failure' } : backup.snapshotBackup({ ...options, paths });
    },
    finalizeBackup: (snapshot) => {
      events.push('finalize');
      return backup.finalizeBackup(snapshot);
    },
    pruneBackups: async () => {
      prunes++;
      events.push('prune');
      pruneEntered.resolve();
      if (pausePrune) await finishPrune.promise;
      if (pruneFails) throw new Error('Synthetic retention failure');
      return { pruned: 0, remaining: 1 };
    },
    snapshotFundStateBackupAsync: (options) => {
      events.push('fund-state');
      return backup.snapshotFundStateBackupAsync({ ...options, paths });
    },
    finalizeFundStateBackupAsync: async (snapshot) => {
      events.push('fund-state-finalize');
      return backup.finalizeFundStateBackupAsync(snapshot);
    },
    pruneFundStateBackupsAsync: async (maxBackups) => {
      events.push('fund-state-prune');
      return backup.pruneFundStateBackupsAsync(maxBackups, { paths });
    },
  };
  const backupKinds = createBackupKinds({
    runBackup, log() {},
    backups: fakeBackupService,
  });
  const routeModule = loadWithFakes('routes/settings-routes', {
    'backup/backup-service': () => fakeBackupService,
    'config/config-utils': (actual) => ({ ...actual,
      getBackupConfig: () => ({ maxBackups: 7, includePriceCache: false }),
      getConfiguredExchanges: () => ['coinbase'],
    }),
    logger: () => ({ createContextLogger: () => logger }),
  });
  routeModule(routes, {
    notifier: {}, exchangeIPCMap, rescheduleBackupTimer() {}, runBackup,
  });
  const invokeRoute = (route, req) => {
    const res = createRes();
    const operation = Promise.resolve(handlers[route](req, res, (error) => { throw error; })).then(() => res);
    operations.push(operation);
    return operation;
  };
  const invoke = (requestPath = '/api/backups') => invokeRoute('post /api/backups', {
    method: 'POST', path: requestPath, body: {},
  });
  const invokeFundState = (requestPath, body = {}) => invokeRoute('post /api/backups/fund-state', {
    method: 'POST', path: requestPath, body,
  });
  t.after(async () => {
    gates.forEach((gate) => gate.resolve());
    await Promise.allSettled(operations);
    await drainPendingWrites(100);
    maintenance.endMaintenance();
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Register a handler that stays in flight through the gateway's tracking wrapper.
  const startHanging = (method, route, requestPath) => {
    const gate = Promise.withResolvers();
    gates.push(gate);
    routes[method](route, () => gate.promise);
    invokeRoute(`${method} ${route}`, { method: method.toUpperCase(), path: requestPath });
  };
  return { paths, fundDir, events, write, invoke, invokeFundState, invokeRoute, startHanging, copies: () => copies, prunes: () => prunes,
    drainEntered: drainEntered.promise,
    pruneEntered: pruneEntered.promise, finishPrune: finishPrune.resolve,
    archiveJob: backupKinds.archive,
    fundStateJob: backupKinds.fundState,
    pendingWriter: async () => {
      const gate = Promise.withResolvers();
      const entered = Promise.withResolvers();
      gates.push(gate);
      const operation = trackPendingWrite('api:PUT:synthetic-fund-state', async () => {
        write('fill-ledger.json', 2);
        entered.resolve();
        await gate.promise;
        write('regime-state.json', 2);
      });
      operations.push(operation);
      await entered.promise;
      return () => gate.resolve();
    },
  };
};

describe('manual backups use the server writer-quiescence gate', () => {
  for (const requestPath of ['/api/backups', '/API/BACKUPS/']) {
    it(`${requestPath} drains admitted work and restores one complete generation without draining itself`, async (t) => {
      const w = setup(t);
      w.write('regime-state.json', 1);
      const finishWriter = await w.pendingWriter();
      const pendingBackup = w.invoke(requestPath);
      await Promise.race([w.drainEntered, pendingBackup.then(() => assert.fail('backup settled before reaching the drain'))]);
      assert.equal(w.copies(), 0, 'no archive may be created before admitted writes finish');
      assert.equal(getPendingWrites().length, 1, 'the backup request must not register itself as a writer it drains');
      finishWriter();
      const res = await pendingBackup;
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
      assert.equal(w.copies(), 1);
      assert.equal(w.prunes(), 1);
      w.write('fill-ledger.json', 3);
      w.write('regime-state.json', 3);
      assert.equal((await restoreBackup(res.body.filename, { paths: w.paths })).success, true);
      for (const file of ['fill-ledger.json', 'regime-state.json']) {
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.fundDir, file), 'utf8')), fixturePayload(file, { generation: 2 }));
      }
      assert.equal(maintenance.isMaintenanceActive(), false);
    });
  }

  it('completes a backup while read-only POST requests are still in flight', async (t) => {
    const w = setup(t);
    w.write('regime-state.json', 1);
    for (const [route, requestPath] of [
      ['/api/updown/screenshot', '/api/updown/screenshot'],
      ['/api/providers/:id/test', '/api/providers/ollama/test'],
      ['/api/providers/probe', '/api/providers/probe'],
      ['/api/:exchange/test-connection', '/API/coinbase/test-connection/'],
      ['/api/notifications/test', '/api/notifications/test'],
      ['/api/auth/session', '/api/auth/session'],
      ['/api/:exchange/regime/unaccounted-fills', '/api/coinbase/regime/unaccounted-fills'],
    ]) w.startHanging('post', route, requestPath);
    await nextTurn();
    assert.deepEqual(getPendingWrites(), []);
    const res = await w.invoke();
    assert.equal(res.body.success, true, JSON.stringify(res.body));
  });

  it('still tracks mutating requests as writers', async (t) => {
    const w = setup(t);
    w.startHanging('post', '/api/providers', '/api/providers');
    w.startHanging('post', '/api/providers/:id/refresh-models', '/api/providers/ollama/refresh-models');
    w.startHanging('put', '/api/auth/password', '/api/auth/password');
    w.startHanging('delete', '/api/auth/session', '/api/auth/session');
    await nextTurn();
    assert.equal(getPendingWrites().length, 4);
  });

  it('drains a direct UpDown switch before pausing its sampler and again before copying', async (t) => {
    const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-backup-switch-'));
    const saving = Promise.withResolvers();
    const finishSave = Promise.withResolvers();
    let source = 'coinbase';
    let sampling = false;
    const service = createUpDownService({ to: () => ({ emit() {} }) }, {
      DATA_DIR, readJSON, writeJSON, scorecardDir: path.join(DATA_DIR, 'updown', 'scorecard'),
      priceSources: createPriceSources({
        candleCache: { getCandles: () => [], isSeeded: () => false }, cryptocomCandles: null,
      }),
      getPriceSource: () => source,
      setPriceSource: async (name) => {
        saving.resolve();
        await finishSave.promise;
        source = name;
      },
      isMaintenanceActive: maintenance.isMaintenanceActive,
      createScorecard: () => ({
        start() { sampling = true; }, stop() { sampling = false; }, getMetrics: () => ({}),
      }),
    });
    t.after(() => {
      service.stop();
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
    });
    await service.start();
    const switching = service.switchPriceSource('cryptocom');
    await Promise.race([saving.promise, switching.then(() => assert.fail('switch never reached save'))]);
    const drains = [];
    const lifecycle = updownLifecycle(service, { isMaintenanceActive: maintenance.isMaintenanceActive });
    const runBackup = createGatewayBackupRunner({
      exchangeIPCMap: {}, configuredExchanges: () => [], featureWriters: lifecycle.writers, logger,
      drainWrites: () => {
        drains.push({ switching: service.isSwitching(), sampling });
        return drainPendingWrites(1000);
      },
    });
    const copying = runBackup('archive', async () => {
      assert.equal(service.getStatus().running, false);
      assert.equal(sampling, false);
      assert.equal(readJSON(path.join(DATA_DIR, 'updown-state.json')).priceSource, 'cryptocom');
      return { success: true };
    });
    await nextTurn();
    finishSave.resolve();
    const [, result] = await Promise.all([switching, copying]);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(drains, [{ switching: true, sampling: false }, { switching: false, sampling: false }]);
    assert.equal(service.getStatus().running, true);
    assert.equal(sampling, true);
  });

  it('waits for an in-flight Convert DCA import before capturing the archive', async (t) => {
    const importEntered = Promise.withResolvers();
    const finishImport = Promise.withResolvers();
    const routePath = '/api/coinbase/regime/convert-dca';
    t.mock.method(configUtils, 'resolveConfiguredPair', () => ({ pair: 'BTC-USDC', error: null }));
    const w = setup(t, {
      convertDca: async (payload, exchange, pair) => {
        assert.equal(payload.preview, false);
        assert.deepEqual([exchange, pair], ['coinbase', 'BTC-USDC']);
        importEntered.resolve();
        await finishImport.promise;
        w.events.push('import-finished');
        return { success: true, preview: false };
      },
    });
    const importing = w.invokeRoute('post /api/:exchange/regime/convert-dca', {
      method: 'POST', path: routePath, params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' },
      body: { preview: false },
    });
    try {
      await Promise.race([importEntered.promise, importing.then(() => assert.fail('import settled before reaching IPC'))]);
      const backingUp = w.invoke();
      await Promise.race([w.drainEntered, backingUp.then(() => assert.fail('backup settled before reaching the drain'))]);
      assert.deepEqual(getPendingWrites().map(({ label }) => label), [`api:POST:${routePath}`]);
      assert.equal(w.copies(), 0);

      finishImport.resolve();
      const [importResult, backupResult] = await Promise.all([importing, backingUp]);
      assert.equal(importResult.statusCode, 200);
      assert.equal(backupResult.statusCode, 200, JSON.stringify(backupResult.body));
      assert.equal(w.copies(), 1);
      assert.deepEqual(w.events.filter((event) => event === 'import-finished' || event === 'archive'), ['import-finished', 'archive']);
    } finally {
      finishImport.resolve();
    }
  });

  it('refuses an unconfirmed engine without creating or pruning an archive', async (t) => {
    const w = setup(t, { disconnected: true });
    const res = await w.invoke();
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'writers-not-quiesced');
    assert.equal(w.copies(), 0);
    assert.equal(w.prunes(), 0);
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  it('cannot capture or prune while another maintenance operation owns the lock', async (t) => {
    const w = setup(t);
    maintenance.beginMaintenance('restore existing archive');
    const res = await w.invoke();
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'maintenance-in-progress');
    assert.equal(w.copies(), 0);
    assert.equal(w.prunes(), 0);
    assert.match(res.body.error, /restore existing archive/);
  });

  // The fund-state route is a lock owner like POST /api/backups: its own handler
  // drains admitted writes, so the gateway must not also track it as a writer.
  // The setup's drain limit is 100 ms, so self-tracking fails fast here.
  const fundStateCases = [
    ['all funds', '/api/backups/fund-state', {}],
    ['one fund', '/api/backups/fund-state', { exchange: 'coinbase', pair: 'BTC-USDC' }],
    ['one fund, mixed case and trailing slash', '/API/BACKUPS/FUND-STATE/', { exchange: 'coinbase', pair: 'BTC-USDC' }],
  ];
  for (const [label, requestPath, body] of fundStateCases) {
    it(`fund-state snapshot (${label}) answers 200 without draining itself`, async (t) => {
      const w = setup(t);
      w.write('regime-state.json', 1);
      const res = await w.invokeFundState(requestPath, body);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
      assert.ok(res.body.snapshotId, 'response names the new snapshot');
      assert.ok(w.events.includes('fund-state-prune'));
      assert.equal(maintenance.isMaintenanceActive(), false);
    });
  }

  it('fund-state snapshot still waits for a write admitted before it', async (t) => {
    const w = setup(t);
    w.write('regime-state.json', 1);
    const finishWriter = await w.pendingWriter();
    const pendingSnapshot = w.invokeFundState('/api/backups/fund-state', {});
    await Promise.race([w.drainEntered, pendingSnapshot.then(() => assert.fail('snapshot settled before reaching the drain'))]);
    assert.equal(w.events.includes('fund-state'), false, 'no fund file may be copied before admitted writes finish');
    finishWriter();
    const res = await pendingSnapshot;
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.ok(w.events.includes('fund-state'));
  });

  it('fund-state snapshot answers 409 maintenance-in-progress while another operation holds the lock', async (t) => {
    const w = setup(t);
    maintenance.beginMaintenance('restore existing archive');
    const res = await w.invokeFundState('/api/backups/fund-state', {});
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'maintenance-in-progress');
    assert.match(res.body.error, /restore existing archive/);
    assert.equal(w.events.includes('fund-state'), false);
    assert.equal(w.events.includes('engine:backup-pause'), false, 'no engine is paused for a refused snapshot');
  });

  it('holds the maintenance lock and delays the response until retention finishes', async (t) => {
    const w = setup(t, { pausePrune: true });
    w.write('regime-state.json', 1);
    let responded = false;
    const response = w.invoke().then((res) => { responded = true; return res; });

    await Promise.race([w.pruneEntered, response.then(() => assert.fail('backup responded before pruning started'))]);
    await nextTurn();
    assert.equal(responded, false);
    const racing = await w.invoke();
    assert.equal(racing.statusCode, 409);
    assert.match(racing.body.error, /backup manual archive/);
    assert.equal(w.copies(), 1);
    assert.equal(w.prunes(), 1);
    // Engines and gateway writers must ALREADY have resumed before pruning began.
    assert.ok(w.events.includes('engine:backup-resume'), 'live engines must resume before pruneBackups');
    assert.ok(w.events.includes('engine:maintenance:false'), 'engine maintenance window must close before pruneBackups');
    assert.ok(w.events.includes('start:updown'), 'gateway writers must resume before pruneBackups');
    w.finishPrune();
    assert.equal((await response).body.success, true);
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  it('returns the completed archive and resumes writers if retention fails', async (t) => {
    const w = setup(t, { pruneFails: true });
    w.write('regime-state.json', 1);
    const res = await w.invoke();
    assert.equal(res.body.success, true);
    assert.ok(res.body.filename);
    assert.equal(w.prunes(), 1);
    assert.ok(w.events.includes('start:paper'));
    assert.ok(w.events.includes('start:shadow'));
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  it('preserves stopped gateway services and returns engine resume warnings', async (t) => {
    const w = setup(t, { resumeFails: true });
    w.write('regime-state.json', 1);
    const res = await w.invoke();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Array.from(res.body.warnings), ['Engine coinbase failed to resume after backup']);
    assert.ok(w.events.includes('stop:updown'));
    assert.ok(w.events.includes('stop:sentinel'));
    assert.ok(w.events.includes('start:updown'));
    assert.ok(!w.events.includes('start:sentinel'), 'a previously stopped service stays stopped');
    assert.ok(w.events.includes('stop:arbitrage'));
    assert.ok(w.events.includes('start:arbitrage'));
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  it('hourly fund-state snapshots quiesce engines but leave UpDown and Sentinel running', async (t) => {
    const w = setup(t);
    w.write('regime-state.json', 1);
    // A live scorecard append waiting out a replay's lock writes no fund file.
    const replayLock = Promise.withResolvers();
    const journal = trackPendingWrite(JOURNAL_WRITE_LABEL, () => replayLock.promise);
    t.after(() => { replayLock.resolve(); return journal; });
    const res = await w.fundStateJob.run({ fundStateMaxBackups: 24 });
    assert.equal(res.success, true, JSON.stringify(res));
    const paused = w.events.indexOf('engine:backup-pause');
    assert.ok(paused >= 0 && paused < w.events.indexOf('fund-state'), 'engines must be quiesced before the copy');
    assert.ok(w.events.includes('engine:backup-resume'));
    for (const name of ['updown', 'sentinel', 'arbitrage', 'paper', 'shadow']) {
      assert.ok(!w.events.includes(`stop:${name}`), `${name} owns no file a fund-state snapshot copies`);
    }
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  it('does not prune after archive creation fails and still resumes the writers', async (t) => {
    const w = setup(t, { createFails: true });
    const res = await w.invoke();
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.code, 'backup-failed');
    assert.equal(w.prunes(), 0);
    assert.ok(w.events.includes('engine:backup-resume'));
    assert.ok(w.events.includes('start:updown'));
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  for (const mode of ['manual', 'scheduled']) {
    it(`${mode} full archive releases live engine holds and gateway writers before validation and pruning (#2823)`, async (t) => {
      const w = setup(t);
      w.write('regime-state.json', 1);
      const outcome = mode === 'manual'
        ? (await w.invoke()).body
        : await w.archiveJob.run({ includePriceCache: false, maxBackups: 7 });
      assert.equal(outcome.success, true, JSON.stringify(outcome));

      const pauseIdx = w.events.indexOf('engine:backup-pause');
      const snapshotIdx = w.events.indexOf('archive');
      const resumeIdx = w.events.indexOf('engine:backup-resume');
      const maintCloseIdx = w.events.indexOf('engine:maintenance:false');
      const finalizeIdx = w.events.indexOf('finalize');
      const pruneIdx = w.events.indexOf('prune');
      assert.ok(pauseIdx >= 0 && pauseIdx < snapshotIdx, `pause before snapshot: ${w.events.join(', ')}`);
      assert.ok(snapshotIdx < resumeIdx, `snapshot before engine resume: ${w.events.join(', ')}`);
      assert.ok(resumeIdx < maintCloseIdx, `engine resume before maintenance window close: ${w.events.join(', ')}`);
      assert.ok(maintCloseIdx < finalizeIdx, `engine maintenance close before finalize (manifest+validate+publish): ${w.events.join(', ')}`);
      assert.ok(finalizeIdx < pruneIdx, `finalize before prune: ${w.events.join(', ')}`);
      for (const writer of ['start:updown', 'start:arbitrage', 'start:paper', 'start:shadow']) {
        const idx = w.events.indexOf(writer);
        assert.ok(idx > snapshotIdx && idx < finalizeIdx, `${writer} must resume before finalize: ${w.events.join(', ')}`);
      }
      assert.equal(maintenance.isMaintenanceActive(), false);
    });
  }

  it('deletes the staging zip and leaves existing backups untouched when post-release validation fails (#2823)', async (t) => {
    const w = setup(t);
    w.write('regime-state.json', 1);
    const first = await w.invoke();
    assert.equal(first.statusCode, 200, JSON.stringify(first.body));
    const backupsDir = path.join(w.paths.dataDir, 'backups');
    const existingBytes = fs.readFileSync(path.join(backupsDir, first.body.filename));

    // Plant an unresolved DCA import journal so snapshotBackup zips it cleanly
    // while engines are paused, and post-release finalizeBackup rejects it.
    fs.writeFileSync(path.join(w.fundDir, '.dca-import-journal.json'), JSON.stringify({ version: 1, status: 'publishing', entries: [] }));
    w.events.length = 0;

    const failed = await w.invoke();
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.code, 'backup-failed');
    assert.match(failed.body.error, /DCA import was unresolved/);
    assert.ok(w.events.indexOf('engine:backup-resume') < w.events.indexOf('finalize'), 'engines resumed before post-release validation failed');
    assert.equal(w.prunes(), 1, 'failed validation must not run pruneBackups');
    assert.deepEqual(fs.readdirSync(backupsDir), [first.body.filename], 'staging zip removed and prior archive untouched');
    assert.deepEqual(fs.readFileSync(path.join(backupsDir, first.body.filename)), existingBytes);
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  it('scheduled fund-state snapshots resume engines and release write fence before finalize and prune', async (t) => {
    const w = setup(t);
    w.write('regime-state.json', 1);
    const res = await w.fundStateJob.run({ fundStateMaxBackups: 24 });
    assert.equal(res.success, true, JSON.stringify(res));

    const pauseIdx = w.events.indexOf('engine:backup-pause');
    const snapshotIdx = w.events.indexOf('fund-state');
    const resumeIdx = w.events.indexOf('engine:backup-resume');
    const maintCloseIdx = w.events.indexOf('engine:maintenance:false');
    const finalizeIdx = w.events.indexOf('fund-state-finalize');
    const pruneIdx = w.events.indexOf('fund-state-prune');
    assert.ok(pauseIdx >= 0 && pauseIdx < snapshotIdx, `pause before snapshot: ${w.events.join(', ')}`);
    assert.ok(snapshotIdx < resumeIdx, `snapshot before engine resume: ${w.events.join(', ')}`);
    assert.ok(resumeIdx < maintCloseIdx, `engine resume before maintenance close: ${w.events.join(', ')}`);
    assert.ok(maintCloseIdx < finalizeIdx, `engine maintenance close before finalize: ${w.events.join(', ')}`);
    assert.ok(finalizeIdx < pruneIdx, `finalize before prune: ${w.events.join(', ')}`);
    assert.equal(maintenance.isMaintenanceActive(), false);
  });

  it('cleans up fund-state staging and skips pruning when post-release finalization fails', async (t) => {
    const w = setup(t);
    w.write('regime-state.json', 1);
    const first = await w.fundStateJob.run({ fundStateMaxBackups: 1 });
    assert.equal(first.success, true, JSON.stringify(first));
    w.events.length = 0;

    // Write corrupt manual-trades.json so snapshotFundStateBackupAsync copies it
    // cleanly while engines are paused, and post-release finalizeFundStateBackupAsync rejects it.
    fs.writeFileSync(path.join(w.fundDir, 'manual-trades.json'), '{not-json');
    const failed = await w.fundStateJob.run({ fundStateMaxBackups: 1 });
    assert.equal(failed.success, false);
    assert.equal(failed.code, 'backup-failed');
    assert.ok(w.events.indexOf('engine:backup-resume') < w.events.indexOf('fund-state-finalize'), 'engines resumed before finalize failed');
    assert.equal(w.events.includes('fund-state-prune'), false, 'failed finalize must not prune prior snapshots');
    const backupsDir = path.join(w.paths.dataDir, 'backups');
    assert.deepEqual(fs.readdirSync(backupsDir), ['fund-state'], 'staging dir cleaned up');
    assert.deepEqual((await backup.listFundStateBackupsAsync({ paths: w.paths })).map((s) => s.snapshotId), [first.snapshotId]);
    assert.equal(maintenance.isMaintenanceActive(), false);
  });
});
