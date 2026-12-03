// @ts-check
/**
 * Issue #2408 — offline restore for the native PM2 stack. Every case runs on a
 * disposable install with a real archive, staging, recovery archive and
 * rollback journal; only PM2 is a stub.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const { ledgerOf } = require('./helpers/ledger-fixture');
const { createBackup, stageRestore, applyStaged } = require('../src/backup-service');
const { recoverIncompleteRestore, guardIncompleteRestore, JOURNAL_FILENAME, STATUS } = require('../src/restore-apply');
const fence = require('../src/data-writer-fence');
const { runOfflineRestore, recoverOfflineRestore, clearStaleWriters } = require('../src/offline-restore');
const { acquireIdentityLock } = require('../src/file-lock');
const { parseArgs, main } = require('../scripts/offline-restore');

const silent = { info: () => {}, warn: () => {}, error: () => {} };
const FLAG = 'regime-engine-running.json';
const BASE = {
  exchanges: { coinbase: { pairs: { 'ETH-USDC': { productId: 'ETH-USDC', totalAllocation: 1000, enabled: true, dryRun: true } } } },
  global: {},
};

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
/** A registration left by a process that has exited (its PID now reports ESRCH). */
const deadMarker = (dataDir) => {
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  const name = `${fence.WRITER_PREFIX}${pid}-${randomUUID()}`;
  fs.mkdirSync(path.join(dataDir, name));
  return name;
};

/** PM2 stand-in recording the order of operations. */
const fakeStack = (events, { stopFails = false, relaunch = false, running = true } = {}) => {
  let stopped = !running;
  return {
    names: ['critical-mass', 'critical-mass-coinbase'],
    anyRunning: () => !stopped,
    stopAll: () => {
      events.push('stop');
      if (stopFails) throw new Error('PM2 did not confirm Critical Mass stopped; stack operation stopped.');
      stopped = true;
    },
    assertStopped: () => {
      if (!stopped || relaunch) throw new Error('PM2 did not confirm Critical Mass stopped; stack operation stopped.');
    },
  };
};

describe('offline restore', () => {
  /** @type {string} */
  let root;
  /** @type {{dataDir: string, paths: {dataDir: string, baseConfigFile: string}, fundDir: string, archive: string}} */
  let install;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-offline-restore-'));
    const dataDir = path.join(root, 'data');
    const baseConfigFile = path.join(root, 'config.json');
    writeJson(baseConfigFile, BASE);
    writeJson(path.join(dataDir, 'config.json'), {});
    const fundDir = path.join(dataDir, 'coinbase', 'ETH-USDC');
    writeJson(path.join(fundDir, 'fill-ledger.json'), ledgerOf('archived'));
    writeJson(path.join(fundDir, 'regime-state.json'), { position: { totalAsset: 1 } });
    // The archive is taken while the fund trades, so it carries the running flag.
    writeJson(path.join(fundDir, FLAG), { running: true });
    const paths = { dataDir, baseConfigFile };
    const created = await createBackup({ paths });
    assert.equal(created.success, true, created.error);
    // The live install moves on after the archive.
    writeJson(path.join(fundDir, 'fill-ledger.json'), ledgerOf('archived', 'live'));
    writeJson(path.join(fundDir, 'regime-state.json'), { position: { totalAsset: 2 } });
    fence.enableWriterEvidence(dataDir);
    install = { dataDir, paths, fundDir, archive: /** @type {string} */ (created.filename) };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const backups = () => fs.readdirSync(path.join(install.dataDir, 'backups')).filter((name) => name.endsWith('.zip')).sort();
  const bookkeeping = () => fs.readdirSync(install.dataDir).filter((name) => name.startsWith('.restore-') || name === fence.OFFLINE_NAME);
  const liveLedger = () => readJson(path.join(install.fundDir, 'fill-ledger.json')).map((row) => row.tradeId);

  const restore = (events, overrides = {}) => runOfflineRestore({
    filename: install.archive,
    options: { paths: install.paths },
    dataDir: install.dataDir,
    stack: fakeStack(events),
    stageRestore: async (...args) => {
      events.push('stage');
      return stageRestore(...args);
    },
    applyStaged: (handle) => {
      events.push('apply');
      return applyStaged(handle);
    },
    createBackup: () => {
      events.push('recovery-archive');
      return createBackup({ paths: install.paths });
    },
    startStack: async () => { events.push('start'); },
    logger: silent,
    ...overrides,
  });

  it('validates first, stops before reserving, archives, applies once, and leaves restored funds stopped', async () => {
    const events = [];
    const before = backups();
    let reservedDuringArchive = false;
    const outcome = await restore(events, {
      createBackup: () => {
        events.push('recovery-archive');
        // New writers cannot enter while the reservation is held.
        assert.throws(() => fence.registerConfiguredDataWriter(install.dataDir), /reserved/);
        reservedDuringArchive = fence.readOfflineReservation(install.dataDir) !== null;
        return createBackup({ paths: install.paths });
      },
    });
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error);
    assert.deepEqual(events, ['stage', 'stop', 'recovery-archive', 'apply', 'start']);
    assert.equal(reservedDuringArchive, true);
    assert.deepEqual(liveLedger(), ['archived']);
    assert.equal(fs.existsSync(path.join(install.fundDir, FLAG)), false, 'a restart must not resume the restored fund');
    assert.deepEqual(outcome.restoredFunds, ['coinbase/ETH-USDC']);
    const recovery = backups().filter((name) => !before.includes(name));
    assert.deepEqual(recovery, [outcome.recoveryPoint]);
    assert.deepEqual(bookkeeping(), []);
    // A later boot finds no journal and applies nothing.
    writeJson(path.join(install.fundDir, 'fill-ledger.json'), ledgerOf('after-restart'));
    assert.deepEqual(recoverIncompleteRestore({ dataDir: install.dataDir }), { pending: false, recovered: false, blocked: false });
    assert.deepEqual(liveLedger(), ['after-restart']);
  });

  it('refuses while a writer is still registered, without writing destination data or an archive', async () => {
    const release = fence.registerConfiguredDataWriter(install.dataDir);
    assert.ok(release);
    const events = [];
    const before = backups();
    const outcome = await restore(events);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, 'writers-registered');
    assert.match(outcome.ok === false ? outcome.error : '', /clear-stale-writers/);
    assert.deepEqual(events, ['stage', 'stop']);
    assert.deepEqual(liveLedger(), ['archived', 'live']);
    assert.deepEqual(backups(), before);
    assert.deepEqual(bookkeeping(), []);
    release();
  });

  for (const [name, stackOptions] of Object.entries({ 'a failed stop': { stopFails: true }, 'a relaunched writer': { relaunch: true } })) {
    it(`${name} writes no destination data and no recovery archive`, async () => {
      const events = [];
      const before = backups();
      const outcome = await restore(events, { stack: fakeStack(events, stackOptions) });
      assert.equal(outcome.ok === false && outcome.code, 'stop-unconfirmed');
      assert.deepEqual(events, ['stage', 'stop']);
      assert.deepEqual(liveLedger(), ['archived', 'live']);
      assert.deepEqual(backups(), before);
      assert.deepEqual(bookkeeping(), []);
    });
  }

  it('a failed recovery archive writes no destination data and releases the reservation', async () => {
    const events = [];
    const outcome = await restore(events, { createBackup: async () => ({ success: false, error: 'disk full' }) });
    assert.equal(outcome.ok === false && outcome.code, 'recovery-archive-failed');
    assert.match(outcome.ok === false ? outcome.error : '', /disk full.*No files were changed/);
    assert.deepEqual(events, ['stage', 'stop']);
    assert.deepEqual(liveLedger(), ['archived', 'live']);
    assert.deepEqual(bookkeeping(), []);
    assert.equal(fs.existsSync(path.join(install.fundDir, FLAG)), true);
  });

  it('refuses without writer registration', async () => {
    fs.rmdirSync(path.join(install.dataDir, fence.EVIDENCE_NAME));
    const events = [];
    const outcome = await restore(events);
    assert.equal(outcome.ok === false && outcome.code, 'writer-registration-disabled');
    assert.deepEqual(events, []);
  });

  it('a killed apply never starts on mixed state, cannot be reapplied, and recovers only by explicit id', async () => {
    // Kill a real restore process right after it replaces its first destination.
    const script = `
      const fs = require('node:fs');
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (fs.existsSync(${JSON.stringify(path.join(install.dataDir, JOURNAL_FILENAME))}) && to.endsWith('fill-ledger.json')) process.kill(process.pid, 'SIGKILL');
      };
      const { createBackup, stageRestore, applyStaged } = require(${JSON.stringify(require.resolve('../src/backup-service'))});
      const { runOfflineRestore } = require(${JSON.stringify(require.resolve('../src/offline-restore'))});
      const paths = ${JSON.stringify(install.paths)};
      const silent = { info() {}, warn() {}, error() {} };
      let stopped = false;
      runOfflineRestore({
        filename: ${JSON.stringify(install.archive)}, options: { paths }, dataDir: paths.dataDir,
        stack: { names: [], anyRunning: () => true, stopAll: () => { stopped = true; }, assertStopped: () => { if (!stopped) throw new Error('running'); } },
        stageRestore, applyStaged, createBackup: () => createBackup({ paths }), startStack: async () => {}, logger: silent,
      }).then(() => process.exit(3));
    `;
    const child = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, CRITICAL_MASS_DATA_DIR: install.dataDir }, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(readJson(path.join(install.dataDir, JOURNAL_FILENAME)).status, STATUS.APPLYING);
    const reservation = fence.readOfflineReservation(install.dataDir);
    assert.ok(reservation?.id);

    // Every participating start refuses before loading state, the gateway included.
    assert.throws(() => fence.registerConfiguredDataWriter(install.dataDir), /reserved/);
    const gateway = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, CRITICAL_MASS_DATA_DIR: install.dataDir }, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(gateway.status, 1);
    assert.match(gateway.stderr, /Offline maintenance has reserved the data directory/);
    assert.equal(fs.existsSync(path.join(install.dataDir, JOURNAL_FILENAME)), true, 'a refused boot does not touch the journal');

    // A retry refuses rather than applying the archive a second time.
    const events = [];
    const retry = await restore(events);
    assert.equal(retry.ok === false && retry.code, 'reservation-present');
    assert.match(retry.ok === false ? retry.error : '', new RegExp(`--recover ${reservation.id}`));
    assert.deepEqual(events, []);

    const stack = fakeStack([], { running: false });
    const wrongId = await recoverOfflineRestore({ dataDir: install.dataDir, reservationId: 'not-it', stack, recoverIncompleteRestore, logger: silent });
    assert.equal(wrongId.ok === false && wrongId.code, 'reservation-mismatch');
    const busy = await recoverOfflineRestore({ dataDir: install.dataDir, reservationId: reservation.id, stack: fakeStack([]), recoverIncompleteRestore, logger: silent });
    assert.equal(busy.ok === false && busy.code, 'stop-unconfirmed');
    assert.equal(fence.readOfflineReservation(install.dataDir)?.id, reservation.id);

    const recovered = await recoverOfflineRestore({ dataDir: install.dataDir, reservationId: reservation.id, stack, recoverIncompleteRestore, logger: silent });
    assert.equal(recovered.ok, true, recovered.ok ? '' : recovered.error);
    assert.deepEqual(liveLedger(), ['archived', 'live'], 'the interrupted apply is rolled back, never completed');
    assert.equal(fence.readOfflineReservation(install.dataDir), null);
    assert.equal(fs.existsSync(path.join(install.dataDir, JOURNAL_FILENAME)), false);
    // The next boot neither reapplies nor finds anything to settle.
    const boot = guardIncompleteRestore({ processLabel: 'test', logger: silent, dataDir: install.dataDir, exit: () => assert.fail('boot blocked') });
    assert.equal(boot.pending, false);
    assert.deepEqual(liveLedger(), ['archived', 'live']);
  });

  it('clears stale registrations only while PM2 confirms the stack stopped, holding new ones out', async () => {
    const orphan = deadMarker(install.dataDir);
    const refused = await clearStaleWriters({ dataDir: install.dataDir, stack: fakeStack([]) });
    assert.equal(refused.ok === false && refused.code, 'stop-unconfirmed');
    assert.deepEqual(fence.listWriterRegistrations(install.dataDir), [orphan]);
    assert.equal(fence.readOfflineReservation(install.dataDir), null);
    const stack = fakeStack([], { running: false });
    const cleared = await clearStaleWriters({ dataDir: install.dataDir, stack: { ...stack, assertStopped: (names) => {
      assert.throws(() => fence.registerConfiguredDataWriter(install.dataDir), /reserved/);
      stack.assertStopped(names);
    } } });
    assert.equal(cleared.ok, true);
    assert.deepEqual(fence.listWriterRegistrations(install.dataDir), []);
    assert.deepEqual(bookkeeping(), []);
  });

  it('keeps a registration whose process is still alive, even outside PM2', async () => {
    const orphan = deadMarker(install.dataDir);
    const release = fence.registerConfiguredDataWriter(install.dataDir);
    assert.ok(release);
    const live = fence.listWriterRegistrations(install.dataDir).filter((name) => name !== orphan);
    const outcome = await clearStaleWriters({ dataDir: install.dataDir, stack: fakeStack([], { running: false }) });
    assert.equal(outcome.ok === false && outcome.code, 'writers-alive');
    assert.deepEqual(outcome.ok === false && outcome.cleared, [orphan]);
    assert.deepEqual(fence.listWriterRegistrations(install.dataDir), live);
    release();
  });

  it('clears stale registrations under an abandoned reservation so recovery can proceed', async () => {
    const abandoned = fence.reserveForOfflineMaintenance(install.dataDir);
    deadMarker(install.dataDir);
    const stack = fakeStack([], { running: false });
    const blocked = await recoverOfflineRestore({ dataDir: install.dataDir, reservationId: abandoned.id, stack, recoverIncompleteRestore, logger: silent });
    assert.equal(blocked.ok === false && blocked.code, 'writers-registered');
    assert.equal((await clearStaleWriters({ dataDir: install.dataDir, stack })).ok, true);
    assert.equal(fence.readOfflineReservation(install.dataDir)?.id, abandoned.id);
    const recovered = await recoverOfflineRestore({ dataDir: install.dataDir, reservationId: abandoned.id, stack, recoverIncompleteRestore, logger: silent });
    assert.equal(recovered.ok, true);
    assert.equal(fence.readOfflineReservation(install.dataDir), null);
  });

  it('a live offline command excludes recovery, cleanup and a second restore', async () => {
    const lockPath = path.join(install.dataDir, `${fence.PREFIX}operator`);
    // This test process is alive, so its identity holds the lock.
    const release = acquireIdentityLock(lockPath, { waitMs: 0, pollMs: 25, candidatePrefix: `${lockPath}.new-`, invalidOwner: () => new Error('bad') });
    assert.ok(release);
    const reservation = fence.reserveForOfflineMaintenance(install.dataDir);
    const stack = fakeStack([], { running: false });
    for (const outcome of [
      await recoverOfflineRestore({ dataDir: install.dataDir, reservationId: reservation.id, stack, recoverIncompleteRestore, logger: silent }),
      await clearStaleWriters({ dataDir: install.dataDir, stack }),
      await restore([]),
    ]) assert.equal(outcome.ok === false && outcome.code, 'operation-running');
    assert.equal(fence.readOfflineReservation(install.dataDir)?.id, reservation.id);
    reservation();
    release();
  });

  it('refuses when the configuration changed after staging, with no files changed', async () => {
    const events = [];
    const outcome = await restore(events, {
      stageRestore: async (...args) => {
        events.push('stage');
        const staged = await stageRestore(...args);
        // The gateway was still running, and an operator edit landed before the stop.
        writeJson(path.join(install.dataDir, 'config.json'), { global: { dcaIntervalMinutes: 30 } });
        return staged;
      },
    });
    assert.equal(outcome.ok === false && outcome.code, 'destination-config-changed');
    assert.deepEqual(events, ['stage', 'stop', 'recovery-archive', 'apply']);
    assert.deepEqual(liveLedger(), ['archived', 'live']);
    assert.deepEqual(bookkeeping(), []);
  });

  it('reports a committed restore when the restart fails', async () => {
    const outcome = await restore([], { startStack: async () => { throw new Error('port 5570 is occupied'); } });
    assert.equal(outcome.ok, true);
    assert.match(outcome.ok ? outcome.message : '', /saved as backup-.*restore is committed, but restarting the stack failed \(port 5570 is occupied\); retry with `npm start`/);
    assert.deepEqual(liveLedger(), ['archived']);
  });

  it('explains a missing data directory instead of throwing', async () => {
    const outcome = await restore([], { dataDir: path.join(root, 'missing') });
    assert.equal(outcome.ok === false && outcome.code, 'writer-registration-disabled');
    assert.equal(fs.existsSync(path.join(root, 'missing')), false);
  });
});

describe('offline restore command line', () => {
  it('parses restore acknowledgements and maintenance modes', () => {
    assert.deepEqual(parseArgs(['backup-x.zip', '--accept-fund-removal', '--acknowledge-removed-fund', 'coinbase/BTC-USDC']), {
      mode: 'restore', filename: 'backup-x.zip', reservationId: '',
      options: { acceptFundRemoval: true, acknowledgedRemovedFunds: ['coinbase/BTC-USDC'] },
    });
    assert.equal(parseArgs(['--recover', 'abc']).reservationId, 'abc');
    assert.equal(parseArgs(['--clear-stale-writers']).mode, 'clear');
    assert.throws(() => parseArgs([]), /Usage/);
    assert.throws(() => parseArgs(['--recover']), /needs a value/);
    assert.throws(() => parseArgs(['a.zip', 'b.zip']), /Unexpected argument/);
    assert.throws(() => parseArgs(['--recover', 'abc', '--clear-stale-writers']), /Choose one/);
    assert.throws(() => parseArgs(['--clear-stale-writers', 'a.zip']), /takes no archive/);
    assert.throws(() => parseArgs(['--recover', 'abc', '--accept-fund-removal']), /takes no archive/);
  });

  it('drives PM2 through the shared stack helpers', async (t) => {
    const calls = [];
    const stoppedApps = ['critical-mass', 'critical-mass-coinbase'].map((name, pm_id) => ({ name, pm_id, pid: 0, pm2_env: { status: 'stopped' } }));
    const run = (command, args) => {
      calls.push([command, ...args]);
      return { status: 0, stdout: JSON.stringify(stoppedApps) };
    };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-offline-cli-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    fence.enableWriterEvidence(dataDir);
    const marker = path.join(dataDir, deadMarker(dataDir));
    const outcome = await main(['--clear-stale-writers'], { run, dataDir, inContainer: false });
    assert.equal(outcome.ok, true);
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(calls, [['pm2', '--silent', 'jlist']]);
  });

  it('refuses every mode inside a container before touching PM2 or data', async () => {
    const run = () => assert.fail('PM2 must not be called');
    for (const argv of [['backup-x.zip'], ['--recover', 'abc'], ['--clear-stale-writers']]) {
      const outcome = await main(argv, { run, dataDir: path.join(os.tmpdir(), 'cm-never-created'), inContainer: true });
      assert.equal(outcome.ok === false && outcome.code, 'unsupported-deployment');
    }
  });
});
