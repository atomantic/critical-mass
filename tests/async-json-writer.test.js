// @ts-check
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAsyncJsonWriter } = require('../src/storage/async-json-writer');
const { drainPendingWrites, getPendingWrites } = require('../src/storage/pending-writes');
const { readJSON, writeJSON, writeJSONAsync } = require('../src/shared-utils');
const { createPollMonitor } = require('../src/gateway/poll-monitor');
const { monitorLifecycle } = require('../src/gateway/monitor-feature');
const { createUpDownService } = require('../src/updown/updown-service');
const { createPriceSources } = require('../src/updown/price-source');
const { createUpDipPaper } = require('../src/updown/up-dip-paper');
const { createUpDipHeld } = require('../src/updown/up-dip-held');
const { createAppQuotes } = require('../src/updown/app-quotes');
const { updownLifecycle, upDipLifecycle } = require('../src/updown/gateway-lifecycle');
const { stopProducers, createGatewayWriters } = require('../src/gateway/gateway-features');
const { createTradeLog } = require('../src/updown/trade-log');
const { performBackup } = require('../src/backup/backup-coordinator');
const { performRestore } = require('../src/backup/restore-coordinator');
const maintenance = require('../src/backup/restore-maintenance');

const makeTempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-json-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe('createAsyncJsonWriter', () => {
  afterEach(() => maintenance.endMaintenance());

  it('serializes writes per file, coalesces superseding snapshots, and never reorders', async (t) => {
    const dir = makeTempDir(t);
    const file = path.join(dir, 'state.json');
    /** @type {PromiseWithResolvers<void>} */
    const firstStarted = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const firstGate = Promise.withResolvers();
    /** @type {number[]} */
    const observed = [];
    let concurrent = 0;
    let maxConcurrent = 0;

    const writer = createAsyncJsonWriter({
      writePayload: async (filepath, payload) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        try {
          const parsed = JSON.parse(payload);
          observed.push(parsed.seq);
          if (parsed.seq === 1) {
            firstStarted.resolve();
            await firstGate.promise;
          }
          await fs.promises.writeFile(filepath, payload);
        } finally {
          concurrent--;
        }
      },
    });

    const mutable = { seq: 1 };
    writer.enqueue(file, mutable);
    // Mutating the object after enqueue must not corrupt the already-snapshotted payload.
    mutable.seq = 999;
    await firstStarted.promise;

    // Enqueue superseding snapshots while write #1 is in flight.
    writer.enqueue(file, { seq: 2 });
    writer.enqueue(file, { seq: 3 });
    writer.enqueue(file, { seq: 4 });

    assert.equal(writer.isPending(file), true);
    firstGate.resolve();
    await writer.flush(file);

    assert.equal(maxConcurrent, 1, 'writes to the same file must never overlap');
    assert.deepEqual(observed, [1, 4], 'intermediate snapshots 2 and 3 coalesce to newest snapshot 4');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { seq: 4 });
    assert.equal(writer.isPending(file), false);
  });

  it('writes distinct files concurrently and drains cleanly via flush() and drainPendingWrites()', async (t) => {
    const dir = makeTempDir(t);
    /** @type {PromiseWithResolvers<void>[]} */
    const gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
    let started = 0;
    /** @type {PromiseWithResolvers<void>} */
    const allStarted = Promise.withResolvers();

    const writer = createAsyncJsonWriter({
      writePayload: async (filepath, payload) => {
        const idx = Number(path.basename(filepath).replace('f', '').replace('.json', ''));
        started++;
        if (started === 3) allStarted.resolve();
        await gates[idx].promise;
        await fs.promises.writeFile(filepath, payload);
      },
    });

    for (let i = 0; i < 3; i++) {
      writer.enqueue(path.join(dir, `f${i}.json`), { index: i });
    }
    await allStarted.promise;
    assert.ok(getPendingWrites().length >= 3, 'all active flushes register with trackPendingWrite');

    const draining = drainPendingWrites(5_000);
    for (const g of gates) g.resolve();

    const result = await draining;
    assert.equal(result.drained, true);
    await writer.flush();
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, `f${i}.json`), 'utf8')), { index: i });
    }
  });

  it('reports write failures on flush() and recovers when a subsequent write succeeds', async (t) => {
    const dir = makeTempDir(t);
    const file = path.join(dir, 'flaky.json');
    let shouldFail = true;
    /** @type {string[]} */
    const logged = [];

    const writer = createAsyncJsonWriter({
      onError: (err, fp) => logged.push(`${path.basename(fp)}:${err.message}`),
      writePayload: async (filepath, payload) => {
        if (shouldFail) throw new Error('disk full');
        await fs.promises.writeFile(filepath, payload);
      },
    });

    writer.enqueue(file, { v: 1 });
    await assert.rejects(() => writer.flush(file), /disk full/);
    assert.deepEqual(logged, ['flaky.json:disk full']);

    shouldFail = false;
    writer.enqueue(file, { v: 2 });
    await writer.flush(file);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 2 });
  });

  it('drains queued writes before backup copy, restore reload, and gateway shutdown', async (t) => {
    const dir = makeTempDir(t);
    const stateFile = path.join(dir, 'monitor.json');
    /** @type {PromiseWithResolvers<void>} */
    const writeGate = Promise.withResolvers();
    const writer = createAsyncJsonWriter({
      writePayload: async (fp, payload) => {
        await writeGate.promise;
        await fs.promises.writeFile(fp, payload);
      },
    });

    const monitor = createPollMonitor({
      name: 'Sentinel',
      room: 'sentinel',
      io: { to: () => ({ emit: () => {} }) },
      getConfig: () => ({ enabled: true, pollIntervalMs: 60_000 }),
      runPoll: async () => {},
      stateFile,
      readJSON,
      writeJSON,
      asyncJsonWriter: writer,
      getStatusDetails: () => ({}),
      selectAlerts: (alerts) => [...alerts],
      trimAlerts: (alerts) => alerts,
    });
    const lifecycle = monitorLifecycle('Sentinel', monitor, () => false);
    const backupWriters = createGatewayWriters(lifecycle.writers(), { reloadOnResume: false });

    // Start a backup while a write is held behind writeGate; backup copy must wait.
    let copiedDuringBackup = false;
    const backupPromise = performBackup({
      kind: 'full',
      create: () => {
        copiedDuringBackup = true;
        assert.equal(fs.existsSync(stateFile), true, 'state must be flushed before backup copy');
        return { success: true };
      },
      finalize: (result) => result,
      gatewayWriters: backupWriters,
      drainPendingWrites,
      logger: { info() {}, warn() {}, error() {} },
    });

    await new Promise((r) => setImmediate(r));
    assert.equal(copiedDuringBackup, false, 'backup must wait for paused writer flush');
    writeGate.resolve();
    const backupRes = await backupPromise;
    assert.equal(backupRes.success, true);
    assert.equal(copiedDuringBackup, true);

    // Restore quiesces, overwrites state on disk, and reloadState picks up the restored file without stale overwrite.
    const restoreWriters = createGatewayWriters(lifecycle.writers(), { reloadOnResume: true });
    const restoreRes = await performRestore({
      filename: 'backup.zip',
      exchangeIPCMap: {},
      configuredExchanges: [],
      gatewayWriters: restoreWriters,
      restore: () => {
        fs.writeFileSync(stateFile, JSON.stringify({ alerts: [{ id: 'restored-1', dismissed: false }], pollCount: 7, lastPollAt: null }));
        return { success: true, filesRestored: 1 };
      },
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(monitor.getStatus().pollCount, 7);
    assert.deepEqual(monitor.getAlerts().map((a) => a.id), ['restored-1']);

    // Gateway shutdown via stopProducers awaits the returned flush promise.
    await stopProducers([['Sentinel', () => lifecycle.stop()]]);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pollCount, 7);
  });

  it('awaits pending state flushes before up-dip paper reset archives files', async (t) => {
    const dir = makeTempDir(t);
    const statePath = path.join(dir, 'up-dip-paper.json');
    const archiveDir = path.join(dir, 'archive');
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    const events = /** @type {string[]} */ ([]);
    let writes = 0;

    const writer = createAsyncJsonWriter({
      writePayload: async (fp, payload) => {
        const n = ++writes;
        if (n === 1) await gate.promise;
        await fs.promises.writeFile(fp, payload);
        events.push(`write-${n}`);
      },
    });

    const paper = createUpDipPaper({
      getCandles: () => [],
      getHalfSpread: () => 35,
      statePath,
      archiveDir,
      writeJSON,
      asyncJsonWriter: writer,
    });
    // Trigger initial dirty save (enqueued behind gate).
    paper.step();
    assert.equal(writer.isPending(statePath), true);

    const resetPromise = paper.reset({ now: Date.UTC(2026, 11, 1) });
    await new Promise((r) => setImmediate(r));
    assert.equal(fs.existsSync(archiveDir), false, 'reset must await pending flush before archiving');
    gate.resolve();

    const { archivePath } = await resetPromise;
    assert.equal(fs.existsSync(archivePath), true);
    assert.deepEqual(events, ['write-1', 'write-2']);
    assert.equal(writer.isPending(statePath), false);
  });

  it('regression: gateway periodic persistence does not invoke synchronous fs.fsyncSync on the event loop', async (t) => {
    const dir = makeTempDir(t);
    const asyncJsonWriter = createAsyncJsonWriter();
    const io = { to: () => ({ emit: () => {} }) };

    let syncFsyncCalls = 0;
    const origFsyncSync = fs.fsyncSync;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      syncFsyncCalls++;
      return origFsyncSync(fd);
    });

    const updownService = createUpDownService(io, {
      readJSON,
      writeJSON,
      asyncJsonWriter,
      DATA_DIR: dir,
      priceSources: createPriceSources({ candleCache: { getCandles: () => [], isSeeded: () => true }, cryptocomCandles: /** @type {any} */ (null) }),
      getPriceSource: () => 'coinbase',
      createScorecard: () => /** @type {any} */ ({
        start: () => Promise.resolve(),
        stop() {},
        getMetrics: () => ({ byWindow: {} }),
        recordPrediction() {},
        recordPerpFill() {},
      }),
    });

    const paper = createUpDipPaper({
      getCandles: () => [],
      getHalfSpread: () => 35,
      statePath: path.join(dir, 'updown', 'up-dip-paper.json'),
      writeJSON,
      asyncJsonWriter,
    });

    const held = createUpDipHeld({
      statePath: path.join(dir, 'updown', 'up-dip-held.json'),
      readJSON,
      writeJSON,
      asyncJsonWriter,
      getCandles: () => [],
      getHalfSpread: () => 35,
    });

    const quotes = createAppQuotes({
      statePath: path.join(dir, 'updown', 'app-quotes.json'),
      readJSON,
      writeJSON,
      asyncJsonWriter,
      getLatest: () => ({ coinbase: { value: 61140, at: Date.now() }, index: { value: 61136, at: Date.now() } }),
      logger: { warn() {}, error() {} },
    });

    const monitor = createPollMonitor({
      name: 'Arbitrage',
      room: 'arbitrage',
      io,
      getConfig: () => ({ enabled: true, pollIntervalMs: 60_000 }),
      runPoll: async ({ finishPoll }) => finishPoll(new Date().toISOString(), true),
      stateFile: path.join(dir, 'arbitrage-state.json'),
      readJSON,
      writeJSON,
      asyncJsonWriter,
      getStatusDetails: () => ({}),
      selectAlerts: (alerts) => [...alerts],
      trimAlerts: (alerts) => alerts,
    });

    // Trigger saves across all 5 gateway services.
    updownService.setContract({ expiry: null, target: 100_000, stop: 98_000, range: 2000, direction: 'up' });
    paper.step();
    held.set({ floor: 59800, ceiling: 61800, contracts: 1, cost: 751.99 });
    quotes.record({ source: 'manual', range: 2000, shown: 61118.69, up: 61172, down: 61074, floor: 60200 });
    await monitor.forcePoll();

    // Flush everything through the lifecycle stop hooks.
    const updownLife = updownLifecycle(updownService, {
      track: (p) => Promise.resolve(p),
      log() {},
      isMaintenanceActive: () => false,
      flushers: [['quotes', () => quotes.flush()]],
    });
    const upDipLife = upDipLifecycle({
      upDipPaper: paper,
      upDipShadow: null,
      upDipSwing: null,
      upDipHeld: held,
      cryptocomCandles: { start() {}, stop() {} },
    }, () => false);
    const monLife = monitorLifecycle('Arbitrage', monitor, () => false);

    await stopProducers([
      ['UpDown', () => updownLife.stop()],
      ['UpDip', () => upDipLife.stop()],
      ['Arbitrage', () => monLife.stop()],
    ]);

    assert.equal(syncFsyncCalls, 0, 'gateway periodic persistence must not call blocking fs.fsyncSync');
    assert.equal(fs.existsSync(path.join(dir, 'updown-state.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'updown', 'up-dip-paper.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'updown', 'up-dip-held.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'updown', 'app-quotes.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'arbitrage-state.json')), true);
  });
});

describe('cached tradeLog', () => {
  it('serves repeated list() reads from stat-validated cache and invalidates on external disk change', async (t) => {
    const dir = makeTempDir(t);
    const file = path.join(dir, 'updown-trades.json');
    const log = createTradeLog({ path: file, writeJSONAsync });

    await log.add({ cost: 50, returnAmount: 80, exitTime: null });

    let readCalls = 0;
    const origReadFileSync = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (...args) => {
      if (args[0] === file) readCalls++;
      return origReadFileSync.apply(fs, args);
    });

    assert.equal(log.list().length, 1);
    assert.equal(log.list().length, 1);
    assert.equal(log.list().length, 1);
    assert.equal(readCalls, 0, 'post-write cache refresh serves repeated reads without re-reading disk');

    // External modification on disk changes size/mtimeMs and automatically invalidates cache.
    const external = { trades: [{ id: 1, cost: 50, returnAmount: 80, pnl: 30 }, { id: 2, cost: 10, returnAmount: 25, pnl: 15 }], nextId: 3 };
    fs.writeFileSync(file, JSON.stringify(external, null, 2));
    assert.equal(log.list().length, 2);
    assert.equal(log.list().length, 2);
    assert.equal(readCalls, 1, 'external disk change invalidates cache once and caches subsequent reads');
  });

  it('propagates async write errors without corrupting cached state', async (t) => {
    const dir = makeTempDir(t);
    const file = path.join(dir, 'updown-trades.json');
    let failWrite = false;
    const log = createTradeLog({
      path: file,
      writeJSONAsync: async (fp, data) => {
        if (failWrite) throw new Error('EIO write failed');
        await writeJSONAsync(fp, data);
      },
    });

    await log.add({ cost: 10, returnAmount: 20, exitTime: null });
    assert.equal(log.list().length, 1);

    failWrite = true;
    await assert.rejects(() => log.add({ cost: 5, returnAmount: 15, exitTime: null }), /EIO write failed/);
    assert.equal(log.list().length, 1, 'failed add must not pollute cached trade list');
  });
});

describe('overlapping gateway state changes', () => {
  it('keeps every trade when adds, edits and deletes arrive together', async (t) => {
    const dir = makeTempDir(t);
    const log = createTradeLog({ path: path.join(dir, 'updown-trades.json'), writeJSONAsync });
    const input = (cost) => ({ cost, returnAmount: cost + 1, exitTime: null });
    const first = await log.add(input(1));

    const [second, third, edited, removed] = await Promise.all([
      log.add(input(2)), log.add(input(3)), log.update(first.id, { cost: 10, returnAmount: 25 }), log.remove(2),
    ]);

    assert.deepEqual([second.id, third.id], [2, 3], 'each trade gets its own id');
    assert.equal(edited?.pnl, 15);
    assert.equal(removed, true);
    assert.deepEqual(log.list().map((trade) => [trade.id, trade.pnl]), [[1, 15], [3, 1]]);
  });

  it('restarts UpDown on the state saved by the stop, not the older file', async (t) => {
    const dir = makeTempDir(t);
    const asyncJsonWriter = createAsyncJsonWriter();
    const service = createUpDownService({ to: () => ({ emit: () => {} }) }, {
      readJSON,
      writeJSON,
      asyncJsonWriter,
      DATA_DIR: dir,
      priceSources: createPriceSources({ candleCache: { getCandles: () => [], isSeeded: () => true }, cryptocomCandles: /** @type {any} */ (null) }),
      getPriceSource: () => 'coinbase',
      createScorecard: () => /** @type {any} */ ({
        start: () => Promise.resolve(),
        stop() {},
        getMetrics: () => ({ byWindow: {} }),
        recordPrediction() {},
        recordPerpFill() {},
      }),
    });
    t.after(() => service.stop());
    service.setContract({ target: 100 });
    await asyncJsonWriter.flush();

    service.setContract({ target: 200 });
    const stopping = service.stop();
    await service.start();
    await stopping;

    assert.equal(service.getStatus().running, true);
    assert.equal(service.getStatus().contract.target, 200);
  });

  it('supports compact JSON serialization and custom file mode while keeping defaults unchanged', async (t) => {
    const dir = makeTempDir(t);
    const defaultFile = path.join(dir, 'default.json');
    const compactFile = path.join(dir, 'compact.json');
    const refModeFile = path.join(dir, 'ref-0666.json');

    const defaultWriter = createAsyncJsonWriter();
    const compactWriter = createAsyncJsonWriter({ space: 0, mode: 0o666 });

    defaultWriter.enqueue(defaultFile, { a: 1, nested: { b: 2 } });
    compactWriter.enqueue(compactFile, { a: 1, nested: { b: 2 } });
    await Promise.all([defaultWriter.flush(defaultFile), compactWriter.flush(compactFile)]);

    const defaultRaw = fs.readFileSync(defaultFile, 'utf8');
    const compactRaw = fs.readFileSync(compactFile, 'utf8');
    assert.equal(defaultRaw, JSON.stringify({ a: 1, nested: { b: 2 } }, null, 2));
    assert.equal(compactRaw, JSON.stringify({ a: 1, nested: { b: 2 } }));
    assert.equal(compactRaw.includes('\n'), false);

    // Compare against a reference file created with mode 0o666 under the same process umask.
    fs.writeFileSync(refModeFile, 'x', { mode: 0o666 });
    const expected0666 = fs.statSync(refModeFile).mode & 0o777;
    const defaultMode = fs.statSync(defaultFile).mode & 0o777;
    const compactMode = fs.statSync(compactFile).mode & 0o777;
    assert.equal(defaultMode, 0o600, 'default mode remains 0o600');
    assert.equal(compactMode, expected0666, 'custom mode 0o666 is preserved');
  });
});
