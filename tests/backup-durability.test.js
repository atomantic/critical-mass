// @ts-check
// A backup may authorize deletion of older recovery points only after its bytes
// and directory entries are durable. Faults at either side of rename must fail
// closed, preserve prior backups, and hide the failed replacement from listing.
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createBackup,
  snapshotBackup,
  finalizeBackup,
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  listFundStateBackupsAsync,
  pruneFundStateBackupsAsync,
} = require('../src/backup/backup-service');
const { restoreBackup } = require('./helpers/restore-backup');
const { ledgerOf, fixturePayload } = require('./helpers/ledger-fixture');

let root, paths, backupsDir, fundBackupsDir;
const stateFiles = ['fill-ledger.json', 'regime-state.json', 'state.json', 'dry-run-state.json'];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-backup-durability-'));
  paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'config.json') };
  backupsDir = path.join(paths.dataDir, 'backups');
  fundBackupsDir = path.join(backupsDir, 'fund-state');
  fs.writeFileSync(paths.baseConfigFile, JSON.stringify({ exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC' } } } } }));
  const fundDir = path.join(paths.dataDir, 'coinbase', 'BTC-USDC');
  fs.mkdirSync(fundDir, { recursive: true });
  for (const file of stateFiles) fs.writeFileSync(path.join(fundDir, file), JSON.stringify(fixturePayload(file, { marker: file })));
});

afterEach(() => {
  mock.restoreAll();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Observe async fs.promises open/sync/rename calls while still performing real I/O. */
const observeAsyncPublication = (fail = (_file) => false) => {
  const events = [];
  const openAsync = fs.promises.open;
  const renameAsync = fs.promises.rename;
  mock.method(fs.promises, 'open', async function (file, ...args) {
    const handle = await openAsync.call(fs.promises, file, ...args);
    const origSync = handle.sync.bind(handle);
    handle.sync = async () => {
      const target = String(file);
      events.push({ kind: 'sync', file: target });
      if (fail(target)) throw Object.assign(new Error('Synthetic backup flush failure'), { code: 'EIO' });
      return origSync();
    };
    return handle;
  });
  mock.method(fs.promises, 'rename', async (from, to) => {
    events.push({ kind: 'rename', file: String(from), to: String(to) });
    return renameAsync.call(fs.promises, from, to);
  });
  return events;
};

describe('durable full archive publication', () => {
  for (const point of ['archive bytes', 'backups directory', 'data directory']) {
    it(`does not publish success when flushing ${point} fails`, async () => {
      const previous = await createBackup({ paths });
      assert.equal(previous.success, true, previous.error);
      const original = fs.readFileSync(path.join(backupsDir, previous.filename));
      const matches = (file) => point === 'archive bytes' ? file.endsWith('.tmp.zip')
        : file === (point === 'backups directory' ? backupsDir : paths.dataDir);
      const events = observeAsyncPublication(matches);
      const result = await createBackup({ paths });
      assert.equal(result.success, false, 'failure must prevent callers from pruning prior backups');
      assert.match(result.error, /Synthetic backup flush failure/);
      assert.ok(events.some(({ kind, file }) => kind === 'sync' && matches(file)));
      assert.deepEqual(fs.readdirSync(backupsDir), [previous.filename]);
      assert.deepEqual(fs.readFileSync(path.join(backupsDir, previous.filename)), original);
    });
  }

  it('does not publish an archive restore would refuse, so the prior recovery point survives (#1885)', async () => {
    const previous = await createBackup({ paths });
    assert.equal(previous.success, true, previous.error);
    const original = fs.readFileSync(path.join(backupsDir, previous.filename));
    const fundDir = path.join(paths.dataDir, 'coinbase', 'BTC-USDC');
    const journal = path.join(fundDir, '.dca-import-journal.json');
    fs.writeFileSync(journal, '{"version":1,"status":"publishing","entries":[]}');
    const ledgerBefore = fs.readFileSync(path.join(fundDir, 'fill-ledger.json'));
    const events = observeAsyncPublication();

    const result = await createBackup({ paths });
    assert.equal(result.success, false);
    assert.match(result.error, /DCA import was unresolved/);
    assert.equal(events.some(({ kind }) => kind === 'rename'), false, 'nothing is renamed into place');
    assert.deepEqual(fs.readdirSync(backupsDir), [previous.filename]);
    assert.deepEqual(fs.readFileSync(path.join(backupsDir, previous.filename)), original);
    assert.equal(fs.existsSync(journal), true);
    assert.deepEqual(fs.readFileSync(path.join(fundDir, 'fill-ledger.json')), ledgerBefore);
  });

  it('flushes the validated archive before rename and its ancestors before returning success', async () => {
    const events = observeAsyncPublication();
    const result = await createBackup({ paths });
    assert.equal(result.success, true, result.error);
    const publication = events.findIndex(({ kind, to }) => kind === 'rename' && to === path.join(backupsDir, result.filename));
    assert.ok(publication > 0);
    assert.ok(events.slice(0, publication).some(({ kind, file }) => kind === 'sync' && file.endsWith('.tmp.zip')));
    assert.deepEqual(events.slice(publication + 1), [
      { kind: 'sync', file: backupsDir }, { kind: 'sync', file: paths.dataDir },
    ]);
    mock.restoreAll();
    const restored = await restoreBackup(result.filename, { paths });
    assert.equal(restored.success, true, restored.error);
  });

  it('finalizes full archives without invoking synchronous fs.fsyncSync', async () => {
    const snapped = await snapshotBackup({ paths });
    assert.equal(snapped.success, true);
    if (!snapped.success) return;

    const fsyncSyncSpy = mock.method(fs, 'fsyncSync');
    const events = observeAsyncPublication();

    const finalized = await finalizeBackup(snapped.snapshot);
    assert.equal(finalized.success, true, finalized.error);
    assert.equal(fsyncSyncSpy.mock.callCount(), 0, 'finalizeBackup must not call synchronous fs.fsyncSync');
    assert.ok(events.some(({ kind, file }) => kind === 'sync' && file.endsWith('.tmp.zip')));
    assert.ok(events.some(({ kind, file }) => kind === 'sync' && file === backupsDir));
    assert.ok(events.some(({ kind, file }) => kind === 'sync' && file === paths.dataDir));
  });
});

describe('durable async fund-state snapshot publication before retention', () => {
  const createAsync = async (options) => {
    const snapped = await snapshotFundStateBackupAsync(options);
    if (snapped.success === false) return { success: false, snapshotId: undefined, error: snapped.error };
    if (!snapped.snapshot) return { success: true, snapshotId: undefined, error: undefined };
    const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
    if (!finalized.success) return finalized;
    if (options.maxBackups !== undefined) {
      await pruneFundStateBackupsAsync(options.maxBackups, { paths: options.paths });
    }
    return finalized;
  };

  it('refuses an incomplete staged snapshot before publication or pruning', async () => {
    const previous = await createAsync({ paths, now: new Date('2026-10-01'), maxBackups: 1 });
    assert.equal(previous.success, true, previous.error);
    const events = observeAsyncPublication((file) => {
      if (path.basename(file) === 'fund-state-manifest.json') {
        fs.unlinkSync(path.join(path.dirname(file), 'coinbase', 'BTC-USDC', 'fill-ledger.json'));
      }
      return false;
    });
    const result = await createAsync({ paths, now: new Date('2026-10-02'), maxBackups: 1 });
    assert.equal(result.success, false);
    assert.match(result.error, /incomplete.*fill-ledger.json/);
    assert.equal(events.some(({ kind }) => kind === 'rename'), false);
    assert.deepEqual((await listFundStateBackupsAsync({ paths })).map(({ snapshotId }) => snapshotId), [previous.snapshotId]);
    assert.deepEqual(fs.readdirSync(backupsDir), ['fund-state']);
  });

  const points = [...stateFiles, 'fund-state-manifest.json', 'fund directory', 'exchange directory', 'staging directory', 'snapshot parent', 'backups directory', 'data directory'];
  for (const point of points) {
    it(`preserves the last recovery point when async flushing ${point} fails`, async () => {
      const previous = await createAsync({ paths, now: new Date('2026-10-01'), maxBackups: 1 });
      assert.equal(previous.success, true, previous.error);
      const matches = (file) => {
        if (point === 'snapshot parent') return file === fundBackupsDir;
        if (point === 'backups directory') return file === backupsDir;
        if (point === 'data directory') return file === paths.dataDir;
        if (!file.includes('.fund-state-stage-')) return false;
        if (point === 'fund directory') return file.endsWith(path.join('coinbase', 'BTC-USDC'));
        if (point === 'exchange directory') return path.basename(file) === 'coinbase';
        if (point === 'staging directory') return path.dirname(file) === backupsDir;
        return path.basename(file) === point;
      };
      const events = observeAsyncPublication(matches);
      const result = await createAsync({ paths, now: new Date('2026-10-02'), maxBackups: 1 });
      assert.equal(result.success, false, 'a failed replacement must not prune the prior snapshot');
      assert.match(result.error, /Synthetic backup flush failure/);
      assert.ok(events.some(({ kind, file }) => kind === 'sync' && matches(file)));
      assert.deepEqual((await listFundStateBackupsAsync({ paths })).map((backup) => backup.snapshotId), [previous.snapshotId]);
      assert.deepEqual(fs.readdirSync(backupsDir), ['fund-state']);
      for (const file of stateFiles) {
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fundBackupsDir, previous.snapshotId, 'coinbase', 'BTC-USDC', file), 'utf8')), fixturePayload(file, { marker: file }));
      }
    });
  }

  it('async flushes every copied file, manifest and nested directory before exposing the snapshot', async () => {
    const events = observeAsyncPublication();
    const result = await createAsync({ paths });
    assert.equal(result.success, true, result.error);
    const publication = events.findIndex(({ kind }) => kind === 'rename');
    assert.ok(publication > 0);
    const synced = events.slice(0, publication).filter(({ kind }) => kind === 'sync').map(({ file }) => file);
    const copiedCount = stateFiles.length + 1;
    assert.deepEqual(synced.slice(0, stateFiles.length).map((file) => path.basename(file)).sort(), [...stateFiles].sort());
    assert.equal(path.basename(synced[stateFiles.length]), 'fund-state-manifest.json');
    const stageDir = events[publication].file;
    assert.deepEqual(synced.slice(copiedCount), [path.join(stageDir, 'coinbase', 'BTC-USDC'), path.join(stageDir, 'coinbase'), stageDir]);
    assert.deepEqual(events.slice(publication + 1), [
      { kind: 'sync', file: fundBackupsDir }, { kind: 'sync', file: backupsDir }, { kind: 'sync', file: paths.dataDir },
    ]);
  });
});
