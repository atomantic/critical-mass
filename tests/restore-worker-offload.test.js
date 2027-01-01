// @ts-check
/**
 * Verifies worker-thread offloading of transactional restore application and
 * async single-fund staging:
 *  - Restore apply and single-fund restore do no JSON file I/O on the main
 *    thread.
 *  - Worker structured log entries are forwarded to the caller logger.
 *  - A worker crash mid-apply fails closed (`rolledBack: false`), retains
 *    `.restore-journal.json`, keeps coordinator writers stopped, and recovers
 *    cleanly via synchronous `guardIncompleteRestore`.
 *  - `gateway-shutdown.js` waits for active restore workers to settle before exit.
 */
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
 * Record main-thread sync I/O on `.json` files while `fn` runs. A worker thread
 * has its own `fs`, so work done there is not seen.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{result: T, mainThreadJsonIo: string[]}>}
 */
const recordMainThreadJsonIo = async (fn) => {
  /** @type {string[]} */
  const mainThreadJsonIo = [];
  const spies = /** @type {const} */ (['readFileSync', 'writeFileSync', 'copyFileSync', 'renameSync']).map((name) => {
    const real = /** @type {Function} */ (fs[name]);
    return mock.method(fs, name, /** @type {any} */ ((...args) => {
      // rename and copy take a destination path as well as a source.
      const paths = name === 'renameSync' || name === 'copyFileSync' ? args.slice(0, 2) : args.slice(0, 1);
      if (paths.some((p) => String(p).endsWith('.json'))) mainThreadJsonIo.push(`${name} ${paths.join(' -> ')}`);
      return real(...args);
    }));
  });
  try {
    const result = await fn();
    return { result, mainThreadJsonIo };
  } finally {
    for (const spy of spies) spy.mock.restore();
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

  it('applies staged files with no main-thread JSON I/O and forwards worker logs', async () => {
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

    const { result, mainThreadJsonIo } = await recordMainThreadJsonIo(() => applyStagedFilesAsync({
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
    assert.deepEqual(mainThreadJsonIo, []);
    assert.ok(logs.some((entry) => entry.level === 'info' && entry.message.includes('Restore applying 20 file(s)')));
    assert.ok(logs.some((entry) => entry.level === 'info' && entry.message.includes('Restore applied and committed') && entry.meta?.filesRestored === 20));
    assert.equal(hasActiveRestores(), false);
  });

  it('restores a single fund with no main-thread JSON I/O', async () => {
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

    const { result, mainThreadJsonIo } = await recordMainThreadJsonIo(() =>
      restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths }));

    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fundDir, 'regime-state.json'), 'utf8')).gen, 'snapshot');
    assert.deepEqual(mainThreadJsonIo, []);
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

  /** Seed one live file and one staged replacement, then assert a worker failure left the live file alone. */
  const seedOneFile = () => {
    writeFile(path.join(dataDir, 'alpha.json'), '{"gen":"current-alpha"}');
    writeFile(path.join(stageDir, 'alpha.json'), '{"gen":"archive-alpha"}');
  };

  /** Write a worker script that does nothing but `body`, and return its path. */
  const writeWorkerScript = (name, body) => {
    const script = path.join(root, name);
    writeFile(script, body);
    return script;
  };

  it('fails closed when the worker throws an uncaught error before writing anything', async () => {
    seedOneFile();
    const throwingWorker = writeWorkerScript('throwing-worker.js', `throw new Error('worker exploded before any write');`);

    const result = await applyStagedFilesAsync({ dataDir, stageDir, filename: 'backup-throw.zip', workerScript: throwingWorker });

    assert.equal(result.success, false);
    assert.equal(result.code, 'restore-worker-failed');
    assert.equal(result.rolledBack, false);
    assert.match(result.error, /worker exploded before any write/);
    assert.equal(result.recovery, undefined, 'no journal was written, so there is nothing to report');
    assert.equal(fs.readFileSync(path.join(dataDir, 'alpha.json'), 'utf8'), '{"gen":"current-alpha"}');
    assert.equal(fs.existsSync(path.join(dataDir, JOURNAL_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(dataDir, OWNER_DIR)), false, 'restore ownership must be released after worker exit');
    assert.equal(hasActiveRestores(), false);
  });

  it('fails closed when the worker exits cleanly without posting a result', async () => {
    seedOneFile();
    const silentWorker = writeWorkerScript('silent-worker.js', '// exits 0 without posting a result');

    const result = await applyStagedFilesAsync({ dataDir, stageDir, filename: 'backup-silent.zip', workerScript: silentWorker });

    assert.equal(result.success, false);
    assert.equal(result.code, 'restore-worker-failed');
    assert.equal(result.rolledBack, false);
    assert.match(result.error, /exit code 0/);
    assert.equal(result.recovery, undefined, 'no journal was written, so there is nothing to report');
    assert.equal(fs.readFileSync(path.join(dataDir, 'alpha.json'), 'utf8'), '{"gen":"current-alpha"}');
    assert.equal(fs.existsSync(path.join(dataDir, JOURNAL_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(dataDir, OWNER_DIR)), false, 'restore ownership must be released after worker exit');
    assert.equal(hasActiveRestores(), false);
  });

  it('fails closed when the worker cannot be constructed at all', async () => {
    seedOneFile();
    // A relative path that does not start with ./ or ../ makes `new Worker` throw synchronously.
    const result = await applyStagedFilesAsync({
      dataDir, stageDir, filename: 'backup-unconstructible.zip', workerScript: 'restore-worker-missing.js',
    });

    assert.equal(result.success, false);
    assert.equal(result.code, 'restore-worker-failed');
    assert.equal(result.rolledBack, false);
    assert.equal(result.recovery, undefined, 'no journal was written, so there is nothing to report');
    assert.equal(fs.readFileSync(path.join(dataDir, 'alpha.json'), 'utf8'), '{"gen":"current-alpha"}');
    assert.equal(fs.existsSync(path.join(dataDir, JOURNAL_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(dataDir, OWNER_DIR)), false, 'restore ownership must be released');
    assert.equal(hasActiveRestores(), false);
  });

  it('refuses before any write when the staged set is unreadable during a worker restore with a skip rule', async () => {
    seedOneFile();
    const realReaddir = fs.promises.readdir;
    try {
      mock.method(fs.promises, 'readdir', (target, ...rest) => {
        if (String(target) === stageDir) return Promise.reject(new Error('EIO: injected staged-set read failure'));
        return realReaddir(target, ...rest);
      });

      const result = await applyStagedFilesAsync({
        dataDir,
        stageDir,
        filename: 'backup-unreadable.zip',
        useWorker: true,
        skip: (name) => name.endsWith('-keys.json'),
      });

      assert.equal(result.success, false);
      assert.equal(result.code, 'staged-set-unreadable');
      assert.equal(result.rolledBack, true);
      assert.match(result.error, /No files were changed/);
    } finally {
      mock.restoreAll();
    }
    assert.equal(fs.readFileSync(path.join(dataDir, 'alpha.json'), 'utf8'), '{"gen":"current-alpha"}');
    assert.equal(fs.existsSync(path.join(dataDir, JOURNAL_FILENAME)), false);
    assert.equal(fs.readdirSync(dataDir).some((name) => name.startsWith('.restore-originals-')), false);
    assert.equal(fs.existsSync(path.join(dataDir, OWNER_DIR)), false);
    assert.equal(hasActiveRestores(), false);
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
