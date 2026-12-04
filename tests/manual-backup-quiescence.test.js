const { describe, it } = require('node:test');
const { createTestGateway, featureFakes } = require('./helpers/gateway-features');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createGatewayBackupRunner } = require('../src/backup-coordinator');
const { createBackupKinds } = require('../src/backup-scheduler');
const { trackPendingWrite, drainPendingWrites, getPendingWrites } = require('../src/pending-writes');
const maintenance = require('../src/restore-maintenance');
const backup = require('../src/backup-service');
const { restoreBackup } = require('./helpers/restore-backup');
const { JOURNAL_WRITE_LABEL } = require('../src/updown/scorecard');
const { ledgerOf, fixturePayload } = require('./helpers/ledger-fixture');
const { deferred } = require('./helpers/deferred');
const { createRes } = require('./helpers/route-harness');
const configUtils = require('../src/config-utils');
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
  const drainEntered = deferred();
  const pruneEntered = deferred();
  const finishPrune = deferred();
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
      events.push(channel);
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
    'gateway-shutdown': (actual) => ({ ...actual, createGatewayShutdown: (options) => ({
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
  const backupKinds = createBackupKinds({
    runBackup, log() {},
    backups: { ...backup, createFundStateBackup: (options) => {
      events.push('fund-state');
      return backup.createFundStateBackup({ ...options, paths });
    } },
  });
  const routeModule = loadWithFakes('routes/settings-routes', {
    'backup-service': () => ({ ...backup,
      createBackup: (options) => {
        copies++;
        events.push('archive');
        return createFails ? { success: false, error: 'Synthetic archive failure' } : backup.createBackup({ ...options, paths });
      },
      pruneBackups: async () => {
        prunes++;
        pruneEntered.resolve();
        if (pausePrune) await finishPrune.promise;
        if (pruneFails) throw new Error('Synthetic retention failure');
        return { pruned: 0, remaining: 1 };
      },
    }),
    'config-utils': (actual) => ({ ...actual,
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
  t.after(async () => {
    gates.forEach((gate) => gate.resolve());
    await Promise.allSettled(operations);
    await drainPendingWrites(100);
    maintenance.endMaintenance();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { paths, fundDir, events, write, invoke, invokeRoute, copies: () => copies, prunes: () => prunes,
    drainEntered: drainEntered.promise,
    pruneEntered: pruneEntered.promise, finishPrune: finishPrune.resolve,
    fundStateJob: backupKinds.fundState,
    pendingWriter: async () => {
      const gate = deferred();
      const entered = deferred();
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
      await nextTurn();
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

  it('waits for an in-flight Convert DCA import before capturing the archive', async (t) => {
    const importEntered = deferred();
    const finishImport = deferred();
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
    const replayLock = deferred();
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
});
