// @ts-check
const { describe, it, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-cache-async-writes');
after(() => isolated.cleanup());

const {
  getChartDataBuffer,
  shutdownAllBuffers,
  removeAllChartDataBuffers,
  computeFlushStaggerMs,
} = require('../src/storage/chart-data-buffer');
const {
  createLongTermCandleStore,
  cachePath,
} = require('../src/storage/long-term-candle-store');
const {
  drainPendingWrites,
  getPendingWrites,
} = require('../src/storage/pending-writes');
const { registerEngineBackupHandlers } = require('../src/engine/engine-backup-window');
const { createEngineStopAllHandler } = require('../src/engine/engine-stop-all');
const { createEngineShutdown } = require('../src/engine/engine-shutdown');
const {
  saveFundRegimeState, getRegimeStateFile, loadRegimeStateReadOnly,
} = require('../src/storage/fund-state-storage');
const em = require('../src/engine/engine-maintenance');

const silentLogger = { info() {}, warn() {}, error() {} };

describe('async chart and candle cache writes', () => {
  it('staggers four 4,000-point chart buffers deterministically without calling sync fs writes', async (t) => {
    const pairs = ['BTC-USDC', 'ETH-USDC', 'SOL-USDC', 'DOGE-USDC'];
    const staggers = pairs.map((pair) => computeFlushStaggerMs(`coinbase::${pair}`));
    assert.equal(new Set(staggers).size, pairs.length, 'distinct funds receive distinct deterministic phases');
    for (const delay of staggers) {
      assert.ok(delay >= 1 && delay <= 5 * 60 * 1000, `stagger ${delay} must lie within [1, 300000]`);
      assert.equal(delay, computeFlushStaggerMs(`coinbase::${pairs[staggers.indexOf(delay)]}`));
    }

    const baseNow = Date.now();
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: baseNow });
    let syncRenames = 0;
    let syncMkdirs = 0;
    const origRenameSync = fs.renameSync;
    const origMkdirSync = fs.mkdirSync;
    const renameSpy = mock.method(fs, 'renameSync', (oldPath, newPath) => {
      syncRenames++;
      return origRenameSync(oldPath, newPath);
    });
    const mkdirSpy = mock.method(fs, 'mkdirSync', (dirPath, opts) => {
      if (pairs.some((pair) => String(dirPath).includes(pair))) syncMkdirs++;
      return origMkdirSync(dirPath, opts);
    });

    const buffers = pairs.map((pair) => getChartDataBuffer('coinbase', pair));
    t.after(async () => {
      await removeAllChartDataBuffers();
      renameSpy.mock.restore();
      mkdirSpy.mock.restore();
      mock.timers.reset();
    });

    for (let i = 0; i < 4000; i++) {
      mock.timers.tick(1000);
      for (const buf of buffers) {
        buf.processStatus({
          market: { lastPrice: 50000 + i, atr1m: 100, atr5m: 200, realizedVol: 0.5, volBaseline: 0.4 },
          regime: { mode: i % 1000 === 0 ? 'TREND' : 'HARVEST', since: Date.now() },
        });
      }
    }

    // Advance one full 5-minute window so every fund's staggered timer fires.
    mock.timers.tick(5 * 60 * 1000);
    await shutdownAllBuffers();

    assert.equal(syncRenames, 0, 'periodic and shutdown chart flushes must not call fs.renameSync');
    assert.equal(syncMkdirs, 0, 'periodic and shutdown chart flushes must not call fs.mkdirSync');
    assert.equal(
      getPendingWrites().filter((w) => w.label.startsWith('chart-buffer:')).length,
      0,
      'all chart-buffer pending writes drain before shutdownAllBuffers resolves',
    );

    for (const pair of pairs) {
      const file = path.join(isolated.root, 'coinbase', pair, 'chart-data-buffer.json');
      assert.equal(fs.existsSync(file), true, `persisted file exists for ${pair}`);
      const raw = fs.readFileSync(file, 'utf8');
      assert.equal(raw.includes('\n'), false, 'chart buffer JSON is compact');
      const parsed = JSON.parse(raw);
      assert.ok(parsed.priceHistory.length >= 3200, `expected >= 3200 points after 5m stagger window, got ${parsed.priceHistory.length}`);
    }
  });

  it('writes LongTermCandleStore cache asynchronously with compact JSON, 0o666 mode, and non-fatal error handling', async (t) => {
    const exchange = '__test_async_lt__';
    const productId = 'BTC-USDC';
    const file = cachePath(exchange, productId);
    const candles = Array.from({ length: 1095 }, (_, i) => ({
      timestamp: Date.now() - (1094 - i) * 86400 * 1000,
      open: 50000 + i,
      high: 50500 + i,
      low: 49500 + i,
      close: 50100 + i,
      volume: 1000,
    }));

    let syncRenames = 0;
    let syncMkdirs = 0;
    const origRenameSync = fs.renameSync;
    const origMkdirSync = fs.mkdirSync;
    const renameSpy = mock.method(fs, 'renameSync', (oldPath, newPath) => {
      syncRenames++;
      return origRenameSync(oldPath, newPath);
    });
    const mkdirSpy = mock.method(fs, 'mkdirSync', (dirPath, opts) => {
      syncMkdirs++;
      return origMkdirSync(dirPath, opts);
    });
    t.after(() => {
      renameSpy.mock.restore();
      mkdirSpy.mock.restore();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    });

    const store = createLongTermCandleStore(
      exchange,
      { getCandles: async () => candles },
      productId,
      { lookbackDays: 1095 },
    );

    const result = await store.refresh();

    assert.equal(result.total, 1095);
    assert.equal(syncRenames, 0, 'candle cache save must not call fs.renameSync');
    assert.equal(syncMkdirs, 0, 'candle cache save must not call fs.mkdirSync');
    assert.equal(fs.existsSync(file), true, 'cache file exists when refresh() resolves');

    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.includes('\n'), false, 'candle cache JSON is compact');
    assert.equal(JSON.parse(raw).count, 1095);

    const refFile = path.join(path.dirname(file), 'ref-mode-0666.tmp');
    fs.writeFileSync(refFile, 'x', { mode: 0o666 });
    const expectedMode = fs.statSync(refFile).mode & 0o777;
    assert.equal(fs.statSync(file).mode & 0o777, expectedMode, 'preserves 0o666 permissions');

    // Non-fatal error handling: async write failure does not reject refresh().
    const failingMkdir = mock.method(fs.promises, 'mkdir', async () => {
      throw new Error('simulated disk full');
    });
    try {
      const storeFail = createLongTermCandleStore(
        '__test_async_lt_fail__',
        { getCandles: async () => candles.slice(-10) },
        productId,
        { lookbackDays: 60 },
      );
      const resFail = await storeFail.refresh();
      assert.equal(resFail.total, 10);
      assert.equal(storeFail.getCandles().length, 10);
    } finally {
      failingMkdir.mock.restore();
    }
  });

  it('awaits async buffer flushes before reporting quiescence in backup pause, stop-all, and shutdown', async (t) => {
    t.after(() => {
      em.setEngineMaintenance({ active: false });
      em.setEngineBackupPaused(false);
      em.setEngineRestoreQuiescing(false);
    });

    // 1. ENGINE_BACKUP_PAUSE awaits pauseBuffers() before returning quiesced.
    /** @type {PromiseWithResolvers<void>} */
    const backupGate = Promise.withResolvers();
    const backupEvents = /** @type {string[]} */ ([]);
    const handlers = new Map();
    registerEngineBackupHandlers(
      { onRequest: (channel, handler) => handlers.set(channel, handler) },
      {
        regimeEngines: new Map(),
        getMarketFunds: () => [],
        stopMarketServices: () => {},
        drainMarketStarts: async () => {},
        drainPendingWrites,
        startMarketService: async () => ({ success: true }),
        pauseBuffers: async () => {
          backupEvents.push('pause-start');
          await backupGate.promise;
          backupEvents.push('pause-done');
        },
        resumeBuffers: () => {},
        logger: silentLogger,
      },
    );
    em.setEngineMaintenance({ active: true, kind: 'backup', reason: 'test' });
    let backupSettled = false;
    const pausePromise = handlers.get('engine:backup-pause')().then((res) => {
      backupSettled = true;
      return res;
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(backupEvents, ['pause-start']);
    assert.equal(backupSettled, false, 'backup pause must wait for async pauseBuffers()');
    backupGate.resolve();
    assert.deepEqual(await pausePromise, { success: true, quiesced: true });
    assert.deepEqual(backupEvents, ['pause-start', 'pause-done']);
    em.setEngineMaintenance({ active: false });
    em.setEngineBackupPaused(false);

    // 2. REGIME_STOP_ALL awaits clearCaches() before acknowledging restore quiescence.
    /** @type {PromiseWithResolvers<void>} */
    const stopAllGate = Promise.withResolvers();
    const stopAllEvents = /** @type {string[]} */ ([]);
    const stopAll = createEngineStopAllHandler({
      regimeEngines: new Map(),
      cancelStarts: async () => {},
      drainPendingWrites,
      stopMarketServices: () => {},
      drainMarketStarts: async () => {},
      clearCaches: async () => {
        stopAllEvents.push('clear-start');
        await stopAllGate.promise;
        stopAllEvents.push('clear-done');
      },
      getMaintenance: em.getEngineMaintenance,
      setQuiescing: em.setEngineRestoreQuiescing,
      logger: () => silentLogger,
      label: (e, p) => `${e}/${p}`,
      setRunningFlag: () => {},
    });
    em.setEngineMaintenance({ active: true, kind: 'restore', reason: 'test' });
    let stopAllSettled = false;
    const stopAllPromise = stopAll().then((res) => {
      stopAllSettled = true;
      return res;
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(stopAllEvents, ['clear-start']);
    assert.equal(stopAllSettled, false, 'stop-all must wait for async clearCaches()');
    stopAllGate.resolve();
    assert.equal((await stopAllPromise).success, true);
    assert.deepEqual(stopAllEvents, ['clear-start', 'clear-done']);

    // 3. Graceful shutdown awaits shutdownAllBuffers() before flushing IPC and exiting.
    /** @type {PromiseWithResolvers<void>} */
    const shutdownGate = Promise.withResolvers();
    const shutdownEvents = /** @type {string[]} */ ([]);
    let exitCode = null;
    const coordinator = createEngineShutdown({
      ipcServer: {
        setShuttingDown: () => {},
        flush: async () => { shutdownEvents.push('ipc-flush'); },
        stop: () => { shutdownEvents.push('ipc-stop'); },
      },
      regimeEngines: new Map(),
      drainPendingWrites,
      shutdownAllBuffers: async () => {
        shutdownEvents.push('buffers-start');
        await shutdownGate.promise;
        shutdownEvents.push('buffers-done');
      },
      logger: silentLogger,
      exit: (code) => { exitCode = code; },
    });
    const shutdownPromise = coordinator.shutdown('SIGTERM');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(shutdownEvents, ['buffers-start']);
    assert.equal(exitCode, null, 'shutdown must wait for async shutdownAllBuffers() before exiting');
    shutdownGate.resolve();
    assert.equal(await shutdownPromise, 0);
    assert.deepEqual(shutdownEvents, ['buffers-start', 'buffers-done', 'ipc-flush', 'ipc-stop']);
    assert.equal(exitCode, 0);
  });
});

describe('unchanged live state saves are not rewritten (#3632)', () => {
  const PAIR = '__skip3632__';
  const bundle = (cycleBuys = 1) => ({ position: { cycleBuys }, regime: { mode: 'HARVEST' } });

  it('writes only when the payload or the file changed, or when forced', (t) => {
    const save = (b = bundle(), options) => saveFundRegimeState('coinbase', PAIR, b, options);
    const file = getRegimeStateFile('coinbase', PAIR);
    const rename = fs.renameSync;
    let writes = 0;
    let failWrite = false;
    t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      if (to !== file) return;
      writes++;
      if (failWrite) throw new Error('simulated EIO');
    });
    const expectWrites = (expected, run, message) => {
      writes = 0;
      run();
      assert.equal(writes, expected, message);
    };
    const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')).position.cycleBuys;

    expectWrites(1, () => save(), 'first save');
    expectWrites(0, () => save(), 'identical payload is skipped');
    expectWrites(1, () => save(bundle(), { force: true }), 'force writes');
    expectWrites(1, () => save(bundle(2)), 'changed payload');

    fs.rmSync(file);
    expectWrites(1, () => save(bundle(2)), 'removed file');

    // An edit that was also read back (status, SIGUSR1) is still overwritten.
    fs.writeFileSync(file, JSON.stringify(bundle(9)));
    loadRegimeStateReadOnly('coinbase', PAIR, {
      createInitialRegimePositionState: () => ({}), createInitialRegimeState: () => ({}),
      migrateLegacyPositionFields: () => {}, migrateRegimePosition: () => {},
    });
    expectWrites(1, () => save(bundle(2)), 'externally edited file');
    assert.equal(onDisk(), 2);

    fs.writeFileSync(file, '{ damaged');
    expectWrites(1, () => save(bundle(2)), 'damaged file is quarantined, then rewritten');
    assert.ok(fs.readdirSync(path.dirname(file)).some(name => name.includes('corrupt')), 'quarantine copy kept');

    failWrite = true;
    assert.throws(() => save(bundle(3)), /simulated EIO/);
    failWrite = false;
    expectWrites(1, () => save(bundle(3)), 'a failed write is retried');
  });
});
