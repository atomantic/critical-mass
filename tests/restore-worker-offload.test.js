// @ts-check
/**
 * Verifies worker-thread offloading of transactional restore application and
 * async single-fund staging:
 *  - Main-thread 10ms heartbeat timer stays responsive during restore apply and
 *    single-fund staging.
 *  - Worker structured log entries are forwarded to the caller logger.
 *  - A worker crash mid-apply fails closed (`rolledBack: false`), retains
 *    `.restore-journal.json`, keeps coordinator writers stopped, and recovers
 *    cleanly via synchronous `guardIncompleteRestore`.
 *  - `gateway-shutdown.js` waits for active restore workers to settle before exit.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const {
  applyStagedFilesAsync,
  guardIncompleteRestore,
  hasActiveRestores,
  JOURNAL_FILENAME,
  OWNER_DIR,
  STATUS,
} = require('../src/backup/restore-apply');
const { restoreFundStateBackupAsync } = require('../src/backup/fund-state-snapshots');
const { performRestore } = require('../src/backup/restore-coordinator');
const { isMaintenanceActive, endMaintenance } = require('../src/backup/restore-maintenance');
const { createGatewayShutdown } = require('../src/gateway/gateway-shutdown');
const { createFundStateBackupAsync } = require('./helpers/fund-state-backup');
const { ledgerOf } = require('./helpers/ledger-fixture');

const writeFile = (filePath, content) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
};

/**
 * Measure the maximum gap between 10ms heartbeat timer ticks while `fn` runs.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{result: T, maxGapMs: number, ticks: number}>}
 */
const measureHeartbeatDuring = async (fn) => {
  let last = performance.now();
  let maxGapMs = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
    ticks += 1;
  }, 10);
  try {
    const result = await fn();
    return { result, maxGapMs, ticks };
  } finally {
    clearInterval(timer);
  }
};

describe('restore worker-thread offload', () => {
  /** @type {string[]} */
  const roots = [];
  /** @type {string} */
  let root;
  /** @type {string} */
  let dataDir;
  /** @type {string} */
  let stageDir;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-restore-worker-'));
    roots.push(root);
    dataDir = path.join(root, 'data');
    stageDir = path.join(dataDir, '.restore-temp-worker-test');
    fs.mkdirSync(stageDir, { recursive: true });
  });

  afterEach(() => {
    endMaintenance();
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a 10ms main-thread heartbeat responsive and forwards worker logs', async () => {
    const payload = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 20; i += 1) {
      const rel = path.join('coinbase', `PAIR-${i}`, 'state.json');
      writeFile(path.join(dataDir, rel), JSON.stringify({ gen: 'old', i, pad: payload }));
      writeFile(path.join(stageDir, rel), JSON.stringify({ gen: 'new', i, pad: payload }));
    }
    writeFile(path.join(stageDir, 'coinbase-keys.json'), '{"secret":"from-archive"}');
    writeFile(path.join(dataDir, 'coinbase-keys.json'), '{"secret":"live"}');

    /** @type {Array<{level: string, message: string, meta?: Object}>} */
    const logs = [];
    const logger = {
      info: (message, meta) => logs.push({ level: 'info', message, meta }),
      warn: (message, meta) => logs.push({ level: 'warn', message, meta }),
      error: (message, meta) => logs.push({ level: 'error', message, meta }),
    };

    const { result, maxGapMs } = await measureHeartbeatDuring(() => applyStagedFilesAsync({
      dataDir,
      stageDir,
      filename: 'backup-worker-test.zip',
      logger,
      skip: (name) => name.endsWith('-keys.json'),
    }));

    assert.equal(result.success, true);
    assert.equal(result.filesRestored, 20);
    assert.equal(fs.readFileSync(path.join(dataDir, 'coinbase-keys.json'), 'utf8'), '{"secret":"live"}');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'coinbase', 'PAIR-0', 'state.json'), 'utf8')).gen, 'new');
    assert.ok(maxGapMs < 25, `expected main-thread 10ms heartbeat max gap < 25ms, got ${maxGapMs.toFixed(2)}ms`);
    assert.ok(logs.some((entry) => entry.level === 'info' && entry.message.includes('Restore applying 20 file(s)')));
    assert.ok(logs.some((entry) => entry.level === 'info' && entry.message.includes('Restore applied and committed') && entry.meta?.filesRestored === 20));
    assert.equal(hasActiveRestores(), false);
  });

  it('keeps a 10ms heartbeat responsive during single-fund staging and restore', async () => {
    const baseConfigFile = path.join(root, 'config.json');
    const paths = { dataDir, baseConfigFile };
    writeFile(baseConfigFile, JSON.stringify({
      exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', totalAllocation: 1000, enabled: true, dryRun: false } } } },
    }));
    const fundDir = path.join(dataDir, 'coinbase', 'BTC-USDC');
    const pad = 'y'.repeat(128 * 1024);
    writeFile(path.join(fundDir, 'regime-state.json'), JSON.stringify({ gen: 'snapshot', pad }));
    writeFile(path.join(fundDir, 'fill-ledger.json'), JSON.stringify(ledgerOf('snap-1', 'snap-2')));
    writeFile(path.join(fundDir, 'placement-intents.json'), JSON.stringify({ version: 1, intents: [] }));

    const created = await createFundStateBackupAsync({ paths });
    assert.equal(created.success, true, created.error);

    writeFile(path.join(fundDir, 'regime-state.json'), JSON.stringify({ gen: 'live', pad }));
    writeFile(path.join(fundDir, 'fill-ledger.json'), JSON.stringify(ledgerOf('live-1')));

    const { result, maxGapMs } = await measureHeartbeatDuring(() =>
      restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths }));

    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fundDir, 'regime-state.json'), 'utf8')).gen, 'snapshot');
    assert.ok(maxGapMs < 25, `expected single-fund restore max heartbeat gap < 25ms, got ${maxGapMs.toFixed(2)}ms`);
  });

  it('fails closed on a mid-apply worker crash, retains the journal, keeps writers stopped, and recovers via guardIncompleteRestore', async () => {
    writeFile(path.join(dataDir, 'alpha.json'), '{"gen":"current-alpha"}');
    writeFile(path.join(dataDir, 'beta.json'), '{"gen":"current-beta"}');
    writeFile(path.join(stageDir, 'alpha.json'), '{"gen":"archive-alpha"}');
    writeFile(path.join(stageDir, 'beta.json'), '{"gen":"archive-beta"}');

    // Worker script that runs the real transactional applier, then crashes
    // immediately after `.restore-journal.json` is persisted and `alpha.json` is replaced.
    const crashWorker = path.join(root, 'crash-worker.js');
    writeFile(crashWorker, `
      const fs = require('fs');
      const path = require('path');
      const { workerData } = require('node:worker_threads');
      const { applyStagedFilesOwned } = require(${JSON.stringify(require.resolve('../src/backup/restore-apply'))});
      const realRename = fs.renameSync;
      fs.renameSync = (from, to) => {
        const res = realRename(from, to);
        if (String(to) === path.join(workerData.dataDir, 'alpha.json')) {
          process.exit(2);
        }
        return res;
      };
      applyStagedFilesOwned({
        dataDir: workerData.dataDir,
        stageDir: workerData.stageDir,
        filename: workerData.filename,
        absent: workerData.absent,
      });
    `);

    let resumed = false;
    /** @type {Array<{level: string, message: string}>} */
    const logs = [];
    const logger = {
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message) => logs.push({ level: 'warn', message }),
      error: (message) => logs.push({ level: 'error', message }),
    };

    const coordinatorOutcome = await performRestore({
      filename: 'backup-crash.zip',
      logger,
      gatewayWriters: [{ name: 'test-writer', stop: () => {}, resume: () => { resumed = true; } }],
      restore: () => applyStagedFilesAsync({
        dataDir,
        stageDir,
        filename: 'backup-crash.zip',
        logger,
        workerScript: crashWorker,
      }),
    });

    assert.equal(coordinatorOutcome.status, 500);
    assert.equal(coordinatorOutcome.body.success, false);
    assert.equal(coordinatorOutcome.body.code, 'restore-worker-failed');
    assert.equal(coordinatorOutcome.body.rolledBack, false);
    assert.ok(coordinatorOutcome.body.recovery?.originalsDir, 'retained recovery artifacts should be reported');
    assert.equal(resumed, false, 'writers must stay stopped after an unverified worker crash');
    assert.equal(isMaintenanceActive(), true, 'maintenance lock must remain held until startup recovery');
    assert.equal(fs.existsSync(path.join(dataDir, OWNER_DIR)), false, 'restore ownership must be released after worker exit');
    assert.equal(hasActiveRestores(), false);

    // Journal is intact with STATUS.APPLYING and dataDir is mixed-generation before restart recovery.
    const journalPath = path.join(dataDir, JOURNAL_FILENAME);
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).status, STATUS.APPLYING);
    assert.equal(fs.readFileSync(path.join(dataDir, 'alpha.json'), 'utf8'), '{"gen":"archive-alpha"}');

    // Synchronous startup recovery restores pre-restore bytes and cleans artifacts.
    /** @type {number[]} */
    const exits = [];
    const recovery = guardIncompleteRestore({
      processLabel: 'gateway',
      logger,
      dataDir,
      exit: (code) => exits.push(code),
    });
    assert.deepEqual(exits, []);
    assert.deepEqual(recovery, { pending: true, recovered: true, blocked: false });
    assert.equal(fs.readFileSync(path.join(dataDir, 'alpha.json'), 'utf8'), '{"gen":"current-alpha"}');
    assert.equal(fs.readFileSync(path.join(dataDir, 'beta.json'), 'utf8'), '{"gen":"current-beta"}');
    assert.equal(fs.existsSync(journalPath), false);
  });

  it('waits for an active restore worker to settle during gateway shutdown', async () => {
    writeFile(path.join(dataDir, 'alpha.json'), '{"gen":"old"}');
    writeFile(path.join(stageDir, 'alpha.json'), '{"gen":"new"}');

    const slowWorker = path.join(root, 'slow-worker.js');
    const startedFlag = path.join(root, 'worker.started');
    writeFile(slowWorker, `
      const fs = require('fs');
      const { parentPort, workerData } = require('node:worker_threads');
      const { applyStagedFilesOwned } = require(${JSON.stringify(require.resolve('../src/backup/restore-apply'))});
      fs.writeFileSync(${JSON.stringify(startedFlag)}, '1');
      const buf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(buf, 0, 0, 120);
      const result = applyStagedFilesOwned({
        dataDir: workerData.dataDir,
        stageDir: workerData.stageDir,
        filename: workerData.filename,
      });
      parentPort.postMessage({ type: 'result', value: result });
      parentPort.close();
    `);

    /** @type {string[]} */
    const calls = [];
    const gateway = createGatewayShutdown({
      cancelSchedules: () => calls.push('cancel'),
      stopProducers: () => calls.push('producers'),
      stopNotifier: () => calls.push('notifier'),
      disconnectIPC: () => calls.push('disconnect'),
      closeListeners: () => calls.push('listeners'),
      log: () => {},
      exit: /** @type {(code: number) => never} */ ((code) => { calls.push(`exit:${code}`); }),
    });

    const restorePromise = applyStagedFilesAsync({
      dataDir,
      stageDir,
      filename: 'backup-slow.zip',
      workerScript: slowWorker,
    });

    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(startedFlag) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(startedFlag), true, 'slow worker should have started');
    assert.equal(hasActiveRestores(), true);

    const shutdownCode = await gateway.shutdown('SIGTERM');
    assert.equal(shutdownCode, 0);
    assert.equal(hasActiveRestores(), false);
    assert.equal(calls.at(-1), 'exit:0');

    const restoreResult = await restorePromise;
    assert.equal(restoreResult.success, true);
    assert.equal(fs.readFileSync(path.join(dataDir, 'alpha.json'), 'utf8'), '{"gen":"new"}');
  });
});
