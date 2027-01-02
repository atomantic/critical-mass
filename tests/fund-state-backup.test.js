// @ts-check
// Hourly fund-state recovery points must survive deletion of a fund directory,
// retain only the accounting files that cannot be reconstructed, and restore
// through the same transactional applier used by full archives.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  listFundStateBackupsAsync,
  pruneFundStateBackupsAsync,
  getNewestFundStateBackupTimeAsync,
  checkFundStateRestorePreconditionsAsync,
  inspectFundStateSnapshotDiffAsync,
  restoreFundStateBackupAsync,
} = require('../src/backup/backup-service');
const { createFundStateBackupAsync } = require('./helpers/fund-state-backup');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fund-state-backup-test-'));
const dataDir = path.join(root, 'data');
const baseConfigFile = path.join(root, 'config.json');
const paths = { dataDir, baseConfigFile };
const fundDir = path.join(dataDir, 'coinbase', 'BTC-USDC');


const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
};

writeJson(baseConfigFile, {
  exchanges: {
    coinbase: {
      pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } },
    },
  },
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('hourly fund-state snapshots', () => {
  it('copies non-reconstructable fund state and prunes rolling snapshots', async () => {
    writeJson(path.join(fundDir, 'fill-ledger.json'), ledgerOf('fill-1'));
    writeJson(path.join(fundDir, 'regime-state.json'), { position: { totalAsset: 0.5 } });
    writeJson(path.join(fundDir, 'closed-trades.json'), [{ id: 'trade-1' }]);
    writeJson(path.join(fundDir, 'chart-data-buffer.json'), { candles: ['rebuildable'] });

    const first = await createFundStateBackupAsync({ paths, now: new Date('2026-09-20T00:00:00.000Z'), maxBackups: 2 });
    const second = await createFundStateBackupAsync({ paths, now: new Date('2026-09-20T01:00:00.000Z'), maxBackups: 2 });
    const third = await createFundStateBackupAsync({ paths, now: new Date('2026-09-20T02:00:00.000Z'), maxBackups: 2 });

    assert.equal(first.success, true);
    assert.equal(second.success, true);
    assert.equal(third.success, true);
    assert.equal(third.files, 2);
    assert.equal(third.funds[0].files.includes('chart-data-buffer.json'), false);
    assert.equal(third.funds[0].files.includes('closed-trades.json'), false, 'the retired closed-trades.json is not captured (#2777)');

    const snapshots = await listFundStateBackupsAsync({ paths });
    assert.deepEqual(snapshots.map(({ snapshotId }) => snapshotId), [third.snapshotId, second.snapshotId]);
    assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'fund-state', first.snapshotId)), false);
  });

  it('cached listing reuses validation of unchanged snapshots (#2530)', async (t) => {
    const snapshot = (await listFundStateBackupsAsync({ paths }))[0];
    assert.ok(snapshot);
    const first = await listFundStateBackupsAsync({ paths, cached: true });
    const reads = [];
    const original = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      reads.push(String(file));
      return original.call(fs.promises, file, ...args);
    });
    const second = await listFundStateBackupsAsync({ paths, cached: true });
    assert.deepEqual(second, first);
    assert.equal(reads.length, 0, 'unchanged snapshots are not re-read');
  });

  it('restores a fund after its live directory is destroyed', async () => {
    const snapshots = await listFundStateBackupsAsync({ paths });
    const snapshot = snapshots[0];
    assert.ok(snapshot);

    fs.rmSync(fundDir, { recursive: true, force: true });
    const restored = await restoreFundStateBackupAsync(snapshot.snapshotId, 'coinbase', 'BTC-USDC', { paths });

    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.equal(restored.filesRestored, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fundDir, 'fill-ledger.json'), 'utf8')), ledgerOf('fill-1'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fundDir, 'regime-state.json'), 'utf8')), { position: { totalAsset: 0.5 } });
    assert.equal(fs.existsSync(path.join(fundDir, 'closed-trades.json')), false);
    assert.equal(fs.existsSync(path.join(fundDir, 'chart-data-buffer.json')), false);
  });

  it('does not let a malformed pending-corrective-buys.json block a backup (#3445)', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    writeJson(path.join(fixture.liveDir, 'pending-corrective-buys.json'), { not: 'an array' });
    const created = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 10 });
    assert.equal(created.success, true, created.error);
    assert.equal(created.funds[0].files.includes('pending-corrective-buys.json'), false);
  });

  it('restores a snapshot taken before pending-corrective-buys.json was retired (#3445)', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    writeJson(path.join(fixture.snapshotDir, 'coinbase', 'BTC-USDC', 'pending-corrective-buys.json'), [{ buyOrderId: 'old-corrective' }]);
    fixture.manifest.funds[0].files.push('pending-corrective-buys.json');
    writeJson(fixture.manifestFile, fixture.manifest);
    writeJson(path.join(fixture.liveDir, 'pending-corrective-buys.json'), [{ buyOrderId: 'live-corrective' }]);
    const restored = await restoreFundStateBackupAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.liveDir, 'pending-corrective-buys.json'), 'utf8')), [{ buyOrderId: 'old-corrective' }],
      'the old file is restored as-is');
  });

  it('restores a snapshot taken before closed-trades.json was retired (#2777)', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    // A pre-#2777 snapshot captured closed-trades.json and lists it.
    writeJson(path.join(fixture.snapshotDir, 'coinbase', 'BTC-USDC', 'closed-trades.json'), [{ sellOrderId: 'old-sell' }]);
    fixture.manifest.funds[0].files.push('closed-trades.json');
    writeJson(fixture.manifestFile, fixture.manifest);
    writeJson(path.join(fixture.liveDir, 'fill-ledger.json'), ledgerOf('live'));
    const restored = await restoreFundStateBackupAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.liveDir, 'fill-ledger.json'), 'utf8')), ledgerOf('saved'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.liveDir, 'closed-trades.json'), 'utf8')), [{ sellOrderId: 'old-sell' }],
      'the old file is restored as-is');
  });

  it('includes dry-run-state.json in snapshots (regression test for #702)', async () => {
    // Seed a fund with dry-run-state.json
    const dryRunState = {
      lastUpdated: '2026-09-22T12:00:00.000Z',
      byExchange: {
        coinbase: {
          'BTC-USDC': {
            executorState: {
              pendingOrders: [{ id: 'order-1' }],
              filledOrders: [],
              activeTpOrderId: null,
              simulatedRealizedPnL: 100.5,
            },
          },
        },
      },
    };
    writeJson(path.join(fundDir, 'dry-run-state.json'), dryRunState);

    // Create snapshot
    const backup = await createFundStateBackupAsync({ paths, now: new Date('2026-09-20T03:00:00.000Z') });
    assert.equal(backup.success, true, JSON.stringify(backup));
    assert.ok(backup.funds[0].files.includes('dry-run-state.json'), 'Snapshot should include dry-run-state.json');

    // Delete fund directory
    fs.rmSync(fundDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(fundDir), false);

    // Restore snapshot
    const restored = await restoreFundStateBackupAsync(backup.snapshotId, 'coinbase', 'BTC-USDC', { paths });
    assert.equal(restored.success, true, JSON.stringify(restored));

    // Verify dry-run-state.json was restored byte-identical
    assert.equal(fs.existsSync(path.join(fundDir, 'dry-run-state.json')), true);
    const restoredDryRunState = JSON.parse(fs.readFileSync(path.join(fundDir, 'dry-run-state.json'), 'utf8'));
    assert.deepEqual(restoredDryRunState, dryRunState);
  });

  it('restores manual-trades.json and leaves the retired pending-corrective-buys.json out (#3445)', async () => {
    const manualTrades = { trades: [{ id: 'mt-1', buyOrderId: 'buy-manual', status: 'buy_pending' }] };
    writeJson(path.join(fundDir, 'manual-trades.json'), manualTrades);
    writeJson(path.join(fundDir, 'pending-corrective-buys.json'), { not: 'an array' });

    const backup = await createFundStateBackupAsync({ paths, now: new Date('2026-09-20T04:00:00.000Z') });
    assert.equal(backup.success, true, JSON.stringify(backup));
    assert.equal(backup.funds[0].files.includes('pending-corrective-buys.json'), false);

    fs.rmSync(fundDir, { recursive: true, force: true });
    const restored = await restoreFundStateBackupAsync(backup.snapshotId, 'coinbase', 'BTC-USDC', { paths });

    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fundDir, 'manual-trades.json'), 'utf8')), manualTrades);
    assert.equal(fs.existsSync(path.join(fundDir, 'pending-corrective-buys.json')), false);
  });

  it('rejects path traversal before touching the data directory', async () => {
    const result = await restoreFundStateBackupAsync('../outside', 'coinbase', 'BTC-USDC', { paths });
    assert.equal(result.success, false);
    assert.match(result.error, /Invalid fund-state/);
  });
});

const { exerciseFundRestoreGeneration } = require('./helpers/fund-restore-generation');
const { ledgerOf } = require('./helpers/ledger-fixture');
it('hourly restore resets newer accounting and leaves closed-trades.json alone (#1702, #2777)', async (t) => {
  await exerciseFundRestoreGeneration(t, 'hourly');
});

// Each damaged recovery point has an older, complete sibling. Invalid entries
// must remain available for diagnosis without spending the retention budget.
const makeRecoveryFixture = async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-snapshot-validation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'config.json') };
  writeJson(paths.baseConfigFile, { exchanges: { coinbase: { pairs: { 'BTC-USDC': {} } } } });
  const liveDir = path.join(paths.dataDir, 'coinbase', 'BTC-USDC');
  writeJson(path.join(liveDir, 'fill-ledger.json'), ledgerOf('saved'));
  writeJson(path.join(liveDir, 'regime-state.json'), { generation: 'saved' });
  const older = await createFundStateBackupAsync({ paths, now: new Date('2026-10-01'), maxBackups: 10 });
  const newer = await createFundStateBackupAsync({ paths, now: new Date('2026-10-02'), maxBackups: 10 });
  assert.equal(older.success, true, older.error);
  assert.equal(newer.success, true, newer.error);
  const snapshotDir = path.join(paths.dataDir, 'backups', 'fund-state', newer.snapshotId);
  const manifestFile = path.join(snapshotDir, 'fund-state-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  return { root, paths, older, newer, liveDir, snapshotDir, manifestFile, manifest,
    ledger: path.join(snapshotDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json') };
};

const damagedSnapshots = {
  'missing child': ({ ledger }) => fs.unlinkSync(ledger),
  'unreadable child': ({ ledger }, t) => {
    fs.chmodSync(ledger, 0);
    if (process.getuid?.() !== 0) return;
    // Root ignores mode bits, so report the refusal any other user would get.
    const openSync = fs.openSync;
    t.mock.method(fs, 'openSync', (file, flags, mode) => {
      if (file === ledger) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
      return openSync(file, flags, mode);
    });
    const openAsync = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, flags, mode) => {
      if (file === ledger) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
      return openAsync.call(fs.promises, file, flags, mode);
    });
  },
  'nonregular child': ({ ledger }) => { fs.unlinkSync(ledger); fs.mkdirSync(ledger); },
  'symlinked child': ({ ledger, root }) => {
    const outside = path.join(root, 'outside.json');
    writeJson(outside, { outside: true });
    fs.unlinkSync(ledger);
    fs.symlinkSync(outside, ledger);
  },
  'symlinked exchange': ({ snapshotDir, root }) => {
    const source = path.join(snapshotDir, 'coinbase');
    const outside = path.join(root, 'outside-exchange');
    fs.renameSync(source, outside);
    fs.symlinkSync(outside, source, 'dir');
  },
  'symlinked pair': ({ snapshotDir, root }) => {
    const source = path.join(snapshotDir, 'coinbase', 'BTC-USDC');
    const outside = path.join(root, 'outside-pair');
    fs.renameSync(source, outside);
    fs.symlinkSync(outside, source, 'dir');
  },
  'symlinked manifest': ({ manifestFile, root }) => {
    const outside = path.join(root, 'outside-manifest.json');
    fs.renameSync(manifestFile, outside);
    fs.symlinkSync(outside, manifestFile);
  },
  'invalid creation time': ({ manifest }) => { manifest.createdAt = 'not-a-time'; },
  'missing creation time': ({ manifest }) => { delete manifest.createdAt; },
  'snapshot identity mismatch': ({ manifest }) => { manifest.snapshotId = 'another-snapshot'; },
  'empty funds': ({ manifest }) => { manifest.funds = []; },
  'null fund': ({ manifest }) => { manifest.funds.push(null); },
  'duplicate fund': ({ manifest }) => { manifest.funds.push({ ...manifest.funds[0] }); },
  'missing fund identity': ({ manifest }) => { delete manifest.funds[0].exchange; },
  'escaping fund identity': ({ manifest }) => { manifest.funds[0].exchange = '..'; },
  'dot fund identity': ({ manifest }) => { manifest.funds[0].pair = '.'; },
  'empty file list': ({ manifest }) => { manifest.funds[0].files = []; },
  'duplicate file': ({ manifest }) => { manifest.funds[0].files.push(manifest.funds[0].files[0]); },
  'escaping file': ({ manifest }) => { manifest.funds[0].files.push('../../outside.json'); },
  'unsupported file': ({ manifest }) => { manifest.funds[0].files.push('chart-data-buffer.json'); },
  'incomplete second fund': ({ manifest }) => { manifest.funds.push({ exchange: 'coinbase', pair: 'ETH-USDC', files: ['fill-ledger.json'] }); },
};

describe('newest snapshot lookup (#3005)', () => {
  it('stops at the newest valid snapshot without sizing or reading older ones', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const olderDir = path.join(path.dirname(fixture.snapshotDir), fixture.older.snapshotId);
    const stat = t.mock.method(fs.promises, 'stat');
    const lstat = t.mock.method(fs.promises, 'lstat');
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixture.paths }), Date.parse(fixture.newer.createdAt));
    const under = (spy, dir) => spy.mock.calls.filter((call) => String(call.arguments[0]).startsWith(dir + path.sep));
    assert.equal(under(stat, path.dirname(fixture.snapshotDir)).length, 0, 'no size walk');
    assert.deepEqual(under(lstat, olderDir).map((call) => path.basename(String(call.arguments[0]))), ['fund-state-manifest.json']);
  });

  it('falls back past an invalid newer snapshot', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    fs.rmSync(path.join(fixture.snapshotDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json'));
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixture.paths }), Date.parse(fixture.older.createdAt));
  });
});

describe('complete snapshot validation (#1703)', () => {
  for (const [name, damage] of Object.entries(damagedSnapshots)) {
    it(`excludes ${name} from listing, preflight and retention without deleting it`, async (t) => {
      const fixture = await makeRecoveryFixture(t);
      damage(fixture, t);
      // A symlinked manifest must stay untouched, rather than being rewritten.
      if (name !== 'symlinked manifest') writeJson(fixture.manifestFile, fixture.manifest);
      const before = fs.readdirSync(fixture.paths.dataDir).sort();
      assert.deepEqual((await listFundStateBackupsAsync({ paths: fixture.paths })).map((entry) => entry.snapshotId), [fixture.older.snapshotId]);
      const preflight = await checkFundStateRestorePreconditionsAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
      assert.equal(preflight.ok, false);
      assert.match(preflight.error, /snapshot|manifest/i);
      assert.deepEqual(fs.readdirSync(fixture.paths.dataDir).sort(), before, 'validation is read-only');
      assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: fixture.paths }), { pruned: 0, remaining: 1 });
      assert.ok(fs.existsSync(fixture.snapshotDir), 'invalid recovery directory is preserved');
      assert.ok(fs.existsSync(path.join(path.dirname(fixture.snapshotDir), fixture.older.snapshotId)), 'healthy older recovery point survives');
    });
  }

  it('rechecks a source lost after preflight and preserves every live destination', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    writeJson(path.join(fixture.liveDir, 'fill-ledger.json'), ledgerOf('live'));
    writeJson(path.join(fixture.liveDir, 'dry-run-state.json'), ['live-sidecar']);
    const before = fs.readdirSync(fixture.liveDir).map((name) => [name, fs.readFileSync(path.join(fixture.liveDir, name))]);
    assert.deepEqual(await checkFundStateRestorePreconditionsAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths }), { ok: true });
    fs.unlinkSync(fixture.ledger);
    const result = await restoreFundStateBackupAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
    assert.equal(result.success, false);
    assert.match(result.error, /incomplete.*fill-ledger.json/);
    assert.deepEqual(fs.readdirSync(fixture.liveDir).map((name) => [name, fs.readFileSync(path.join(fixture.liveDir, name))]), before);
    assert.equal(fs.readdirSync(fixture.paths.dataDir).some((name) => name.startsWith('.restore-')), false);
  });

  it('refuses a file lost during staging before any live replacement or removal', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    writeJson(path.join(fixture.liveDir, 'dry-run-state.json'), ['live-sidecar']);
    const before = fs.readdirSync(fixture.liveDir).map((name) => [name, fs.readFileSync(path.join(fixture.liveDir, name))]);
    const copy = fs.promises.copyFile;
    let copied = 0;
    t.mock.method(fs.promises, 'copyFile', async (source, target, ...args) => {
      if (++copied === 2) fs.unlinkSync(source);
      return copy(source, target, ...args);
    });
    const result = await restoreFundStateBackupAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
    assert.equal(result.success, false);
    assert.match(result.error, /staging failed/);
    assert.equal(copied, 2, 'failure happens after a state file was staged');
    assert.deepEqual(fs.readdirSync(fixture.liveDir).map((name) => [name, fs.readFileSync(path.join(fixture.liveDir, name))]), before);
    assert.equal(fs.readdirSync(fixture.paths.dataDir).some((name) => name.startsWith('.restore-')), false);
  });

  it('validates the staged restore before planning absent-sidecar changes', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    writeJson(path.join(fixture.liveDir, 'dry-run-state.json'), ['live-sidecar']);
    const before = fs.readdirSync(fixture.liveDir).map((name) => [name, fs.readFileSync(path.join(fixture.liveDir, name))]);
    const copy = fs.promises.copyFile;
    t.mock.method(fs.promises, 'copyFile', async (source, target, ...args) => {
      if (path.basename(String(source)) !== 'fill-ledger.json') await copy(source, target, ...args);
    });
    const result = await restoreFundStateBackupAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
    assert.equal(result.success, false);
    assert.match(result.error, /staging failed.*incomplete/);
    assert.deepEqual(fs.readdirSync(fixture.liveDir).map((name) => [name, fs.readFileSync(path.join(fixture.liveDir, name))]), before);
  });
});

// #1809 — a pending DCA import journal makes a fund's accounting a possibly
// mixed generation, and its recovery pass would roll the import forward over a
// restored one. Snapshots and restores of that fund refuse, leaving every byte.
describe('pending DCA imports block fund-state snapshots and restores (#1809)', () => {
  const { JOURNAL_FILENAME } = require('../src/dca-legacy/dca-conversion-transaction');

  const makeFixture = async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-dca-pending-snapshot-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'config.json') };
    writeJson(paths.baseConfigFile, { exchanges: { coinbase: { pairs: { 'BTC-USDC': {}, 'ETH-USDC': {} } } } });
    const live = (pair) => path.join(paths.dataDir, 'coinbase', pair);
    for (const pair of ['BTC-USDC', 'ETH-USDC']) {
      writeJson(path.join(live(pair), 'fill-ledger.json'), ledgerOf(`${pair}-saved`));
      writeJson(path.join(live(pair), 'regime-state.json'), { position: { totalAsset: 0 } });
      writeJson(path.join(live(pair), 'state.json'), { orders: [{ status: 'pending' }] });
    }
    const older = await createFundStateBackupAsync({ paths, now: new Date('2026-10-01'), maxBackups: 1 });
    assert.equal(older.success, true, older.error);
    /** Every file under the data directory, by relative path. */
    const tree = () => {
      const out = {};
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else out[path.relative(paths.dataDir, full)] = fs.readFileSync(full, 'utf8');
        }
      };
      walk(paths.dataDir);
      return out;
    };
    const pendImport = (pair) => {
      // A publishing journal over a regime position that already moved.
      writeJson(path.join(live(pair), 'regime-state.json'), { position: { totalAsset: 1 } });
      writeJson(path.join(live(pair), JOURNAL_FILENAME), { version: 1, status: 'publishing', entries: [] });
    };
    return { paths, live, older, tree, pendImport };
  };

  it('refuses a snapshot without publishing or pruning a recovery point', async (t) => {
    const { paths, older, tree, pendImport } = await makeFixture(t);
    pendImport('ETH-USDC');
    const before = tree();
    const result = await createFundStateBackupAsync({ paths, now: new Date('2026-10-02'), maxBackups: 1 });
    assert.equal(result.success, false);
    assert.equal(result.code, 'dca-import-pending');
    assert.match(result.error, /coinbase\/ETH-USDC has an interrupted DCA import/);
    assert.match(result.error, /No fund-state snapshot was published or pruned/);
    assert.deepEqual(tree(), before, 'no snapshot, stage directory or pruning');
    assert.deepEqual((await listFundStateBackupsAsync({ paths })).map((s) => s.snapshotId), [older.snapshotId]);
  });

  it('refuses an import that starts while files are being copied', async (t) => {
    const { paths, older, live } = await makeFixture(t);
    const copy = fs.promises.copyFile;
    t.mock.method(fs.promises, 'copyFile', async (source, target, ...args) => {
      await copy.call(fs.promises, source, target, ...args);
      if (source === path.join(live('BTC-USDC'), 'fill-ledger.json')) {
        writeJson(path.join(live('BTC-USDC'), JOURNAL_FILENAME), { version: 1, status: 'staging', entries: [] });
      }
    });
    const result = await createFundStateBackupAsync({ paths, now: new Date('2026-10-02'), maxBackups: 1 });
    assert.equal(result.code, 'dca-import-pending');
    assert.deepEqual((await listFundStateBackupsAsync({ paths })).map((s) => s.snapshotId), [older.snapshotId]);
    assert.equal(fs.readdirSync(path.join(paths.dataDir, 'backups')).some((n) => n.startsWith('.fund-state-stage-')), false);
  });

  it('refuses the affected fund\'s restore in preflight and apply, byte-identically', async (t) => {
    const { paths, older, tree, pendImport } = await makeFixture(t);
    pendImport('BTC-USDC');
    const before = tree();
    const preflight = await checkFundStateRestorePreconditionsAsync(older.snapshotId, 'coinbase', 'BTC-USDC', { paths });
    assert.equal(preflight.ok, false);
    assert.equal(preflight.code, 'dca-import-pending');
    const restored = await restoreFundStateBackupAsync(older.snapshotId, 'coinbase', 'BTC-USDC', { paths });
    assert.equal(restored.success, false);
    assert.equal(restored.code, 'dca-import-pending');
    assert.equal(restored.error, preflight.error, 'same refusal as the preflight');
    assert.deepEqual(tree(), before, 'journal, ledger, regime and DCA state untouched');
  });

  it('does not let an unrelated fund\'s pending import block a restore elsewhere', async (t) => {
    const { paths, older, live, pendImport } = await makeFixture(t);
    pendImport('ETH-USDC');
    const journal = fs.readFileSync(path.join(live('ETH-USDC'), JOURNAL_FILENAME), 'utf8');
    writeJson(path.join(live('BTC-USDC'), 'fill-ledger.json'), ledgerOf('newer'));
    assert.deepEqual(await checkFundStateRestorePreconditionsAsync(older.snapshotId, 'coinbase', 'BTC-USDC', { paths }), { ok: true });
    const restored = await restoreFundStateBackupAsync(older.snapshotId, 'coinbase', 'BTC-USDC', { paths });
    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(live('BTC-USDC'), 'fill-ledger.json'), 'utf8')), ledgerOf('BTC-USDC-saved'));
    assert.equal(fs.readFileSync(path.join(live('ETH-USDC'), JOURNAL_FILENAME), 'utf8'), journal);
  });
});

describe('hourly snapshot publication validates accounting payloads (#1811)', () => {
  it('does not publish an incompatible snapshot or prune usable recovery points', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const snapshotsDir = path.dirname(fixture.snapshotDir);
    const before = fs.readdirSync(snapshotsDir).sort();
    const liveLedger = path.join(fixture.liveDir, 'fill-ledger.json');
    /** @type {Array<[string, object, RegExp]>} */
    const cases = [
      ['non-array', { fills: [] }, /not an array/],
      ['newer format', ledgerOf('t1').map((row) => ({ ...row, formatVersion: 2 })), /newer build/],
      ['malformed row', [{ tradeId: 't1' }], /invalid entry/],
    ];
    for (const [name, payload, reason] of cases) {
      writeJson(liveLedger, payload);
      const result = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 2 });
      assert.equal(result.success, false, name);
      assert.match(result.error, reason);
      assert.deepEqual(fs.readdirSync(snapshotsDir).sort(), before, `${name}: nothing published, nothing pruned`);
    }
    fs.writeFileSync(liveLedger, '{not json');
    assert.equal((await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 2 })).success, false);
    assert.deepEqual(fs.readdirSync(snapshotsDir).sort(), before);
  });

  it('accepts an unversioned fee-only legacy ledger and restores it unchanged', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const legacy = [{ tradeId: 'old-1', side: 'buy', size: 1, price: 10, quoteAmount: 10, fee: 0.01, timestamp: 1 }];
    writeJson(path.join(fixture.liveDir, 'fill-ledger.json'), legacy);
    const created = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 10 });
    assert.equal(created.success, true, created.error);
    writeJson(path.join(fixture.liveDir, 'fill-ledger.json'), ledgerOf('after'));
    const restored = await restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
    assert.equal(restored.success, true, restored.error);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.liveDir, 'fill-ledger.json'), 'utf8')), legacy);
  });

  it('rechecks the staged generation when the snapshot changes after preflight', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const liveLedger = path.join(fixture.liveDir, 'fill-ledger.json');
    writeJson(liveLedger, ledgerOf('live'));
    const before = fs.readFileSync(liveLedger, 'utf8');
    assert.deepEqual(await checkFundStateRestorePreconditionsAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths }), { ok: true });
    writeJson(fixture.ledger, { fills: [] });
    const result = await restoreFundStateBackupAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
    assert.equal(result.success, false);
    assert.match(result.error, /not an array/);
    assert.equal(fs.readFileSync(liveLedger, 'utf8'), before);
    assert.equal(fs.readdirSync(fixture.paths.dataDir).some((name) => name.startsWith('.restore-')), false);
  });

  it('leaves the snapshot bytes untouched when refusing (no quarantine, no normalization)', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    writeJson(fixture.ledger, { fills: [] });
    const bytes = fs.readFileSync(fixture.ledger);
    assert.equal((await checkFundStateRestorePreconditionsAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths })).ok, false);
    assert.deepEqual(fs.readFileSync(fixture.ledger), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(fixture.ledger)).sort(), ['fill-ledger.json', 'regime-state.json']);
  });
});

describe('recovery-buy sidecar validation (#1893)', () => {
  const invalidSidecars = {
    'null manual-trades.json': ['manual-trades.json', 'null'],
    'malformed manual-trades.json': ['manual-trades.json', '{not json'],
    'row-shape manual-trades.json': ['manual-trades.json', JSON.stringify({ trades: [null] })],
  };

  for (const [name, [file, bytes]] of Object.entries(invalidSidecars)) {
    it(`does not publish or prune for ${name}`, async (t) => {
      const fixture = await makeRecoveryFixture(t);
      const snapshotsDir = path.dirname(fixture.snapshotDir);
      const before = fs.readdirSync(snapshotsDir).sort();
      fs.writeFileSync(path.join(fixture.liveDir, file), bytes);
      const result = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 2 });
      assert.equal(result.success, false);
      assert.match(result.error, new RegExp(file.replace('.', '\\.')));
      assert.deepEqual(fs.readdirSync(snapshotsDir).sort(), before);
    });

    it(`refuses restore preflight and apply for ${name}, preserving the destination`, async (t) => {
      const fixture = await makeRecoveryFixture(t);
      const valid = { trades: [{ id: 'mt-1', buyOrderId: 'buy-open', status: 'buy_pending' }] };
      writeJson(path.join(fixture.liveDir, file), valid);
      const created = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 10 });
      assert.equal(created.success, true, created.error);
      const snapshotFile = path.join(path.dirname(fixture.snapshotDir), created.snapshotId, 'coinbase', 'BTC-USDC', file);
      fs.writeFileSync(snapshotFile, bytes);
      const destination = path.join(fixture.liveDir, file);
      const destinationBytes = fs.readFileSync(destination);
      const preflight = await checkFundStateRestorePreconditionsAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
      assert.equal(preflight.ok, false);
      assert.match(preflight.error, new RegExp(file.replace('.', '\\.')));
      const restored = await restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths });
      assert.equal(restored.success, false);
      assert.deepEqual(fs.readFileSync(destination), destinationBytes);
      assert.deepEqual(fs.readFileSync(snapshotFile), Buffer.from(bytes));
    });
  }

  it('keeps absent-sidecar and legacy-empty restore semantics', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    writeJson(path.join(fixture.liveDir, 'manual-trades.json'), {});
    const created = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 10 });
    assert.equal(created.success, true, created.error);
    assert.equal((await restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths })).success, true);
    assert.equal((await restoreFundStateBackupAsync(fixture.newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixture.paths })).success, true);
  });
});

describe('async fund-state snapshot capture, finalization, listing, newest lookup, and pruning', () => {
  it('captures, finalizes, seeds listing cache, and prunes without deleting damaged directories', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const snapped = await snapshotFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03') });
    assert.equal(snapped.success, true);
    assert.ok(snapped.snapshot);
    const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
    assert.equal(finalized.success, true, finalized.error);
    assert.ok(finalized.snapshotId);
    assert.ok(finalized.sizeBytes > 0);

    // Finalization seeded snapshotListingCache: cached listing should not re-open the newly published snapshot's files.
    const opened = [];
    const origOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      opened.push(String(file));
      return origOpen.call(fs.promises, file, ...args);
    });
    const listed = await listFundStateBackupsAsync({ paths: fixture.paths, cached: true });
    assert.equal(listed[0].snapshotId, finalized.snapshotId);
    assert.equal(opened.some((f) => f.includes(finalized.snapshotId)), false, 'seeded snapshot must not be re-read on cached listing');

    // Damage the middle snapshot and prune to keep 1: only the older valid snapshot is pruned, damaged survives.
    fs.unlinkSync(fixture.ledger);
    const pruned = await pruneFundStateBackupsAsync(1, { paths: fixture.paths });
    assert.deepEqual(pruned, { pruned: 1, remaining: 1 });
    assert.equal(fs.existsSync(fixture.snapshotDir), true, 'damaged snapshot directory is never deleted by pruning');
    assert.equal(fs.existsSync(path.join(path.dirname(fixture.snapshotDir), fixture.older.snapshotId)), false);
    assert.equal(fs.existsSync(path.join(path.dirname(fixture.snapshotDir), finalized.snapshotId)), true);
  });

  it('keeps pruning older snapshots when one snapshot directory cannot be removed', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const third = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 10 });
    assert.equal(third.success, true, third.error);
    const snapshotsRoot = path.join(fixture.paths.dataDir, 'backups', 'fund-state');
    const blocked = path.join(snapshotsRoot, fixture.newer.snapshotId);
    const origRm = fs.promises.rm;
    // The failing rm removes the manifest before throwing, leaving the snapshot damaged.
    t.mock.method(fs.promises, 'rm', async (target, ...args) => {
      if (String(target) === blocked) {
        await origRm.call(fs.promises, path.join(blocked, 'fund-state-manifest.json'), {});
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      return origRm.call(fs.promises, target, ...args);
    });

    // Keep the newest; `newer` is first in line for removal and fails, `older` behind it must still go.
    const pruned = await pruneFundStateBackupsAsync(1, { paths: fixture.paths });
    const listed = await listFundStateBackupsAsync({ paths: fixture.paths, cached: true });
    assert.deepEqual(listed.map(({ snapshotId }) => snapshotId), [third.snapshotId]);
    assert.deepEqual(pruned, { pruned: 1, remaining: listed.length }, 'remaining matches the valid snapshots left on disk');
    assert.equal(fs.existsSync(path.join(snapshotsRoot, fixture.older.snapshotId)), false);
    assert.equal(fs.existsSync(blocked), true);

    // The damaged directory is never deleted by pruning, and a later run keeps the count consistent.
    t.mock.restoreAll();
    assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: fixture.paths }), { pruned: 0, remaining: 1 });
    assert.equal(fs.existsSync(blocked), true);
  });

  it('deduplicates concurrent cold-cache validations and bounds candidate validation concurrency in listFundStateBackupsAsync', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    // Create enough snapshots (> 4) so bounded concurrency 4 is actively enforced across candidates.
    const extraIds = [];
    for (let day = 3; day <= 6; day++) {
      const snap = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date(`2026-10-0${day}`), maxBackups: 10 });
      assert.equal(snap.success, true, snap.error);
      extraIds.push(snap.snapshotId);
    }
    const allIds = [fixture.older.snapshotId, fixture.newer.snapshotId, ...extraIds];
    // Bump manifest mtimes so snapshotListingCache misses for all snapshots,
    // exercising the cold-cache deduplication and bounded validation path.
    const bumped = new Date(Date.now() + 2000);
    for (const id of allIds) {
      const manifestPath = path.join(path.dirname(fixture.snapshotDir), id, 'fund-state-manifest.json');
      fs.utimesSync(manifestPath, bumped, bumped);
    }

    const manifestReads = new Map();
    let activeManifestReads = 0;
    let maxConcurrentManifestReads = 0;
    const origOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const target = String(file);
      const isManifest = path.basename(target) === 'fund-state-manifest.json';
      if (isManifest) {
        manifestReads.set(target, (manifestReads.get(target) ?? 0) + 1);
        activeManifestReads++;
        maxConcurrentManifestReads = Math.max(maxConcurrentManifestReads, activeManifestReads);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      try {
        return await origOpen.call(fs.promises, file, ...args);
      } finally {
        if (isManifest) activeManifestReads--;
      }
    });

    const [a, b, c] = await Promise.all([
      listFundStateBackupsAsync({ paths: fixture.paths, cached: true }),
      listFundStateBackupsAsync({ paths: fixture.paths, cached: true }),
      listFundStateBackupsAsync({ paths: fixture.paths, cached: true }),
    ]);

    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
    assert.equal(a.length, allIds.length);
    assert.equal(manifestReads.size, allIds.length);
    for (const [file, count] of manifestReads.entries()) {
      assert.equal(count, 1, `concurrent cold-cache listing should validate ${file} only once`);
    }
    assert.ok(
      maxConcurrentManifestReads > 1 && maxConcurrentManifestReads <= 4,
      `candidates must be validated with bounded concurrency 2..4 (got ${maxConcurrentManifestReads})`,
    );
  });

  it('getNewestFundStateBackupTimeAsync skips damaged newer snapshots and avoids sizing', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const stat = t.mock.method(fs.promises, 'stat');
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixture.paths }), Date.parse(fixture.newer.createdAt));
    const under = stat.mock.calls.filter((call) => String(call.arguments[0]).startsWith(path.dirname(fixture.snapshotDir) + path.sep));
    assert.equal(under.length, 0, 'newest lookup must not walk sizes');

    fs.unlinkSync(fixture.ledger);
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixture.paths }), Date.parse(fixture.older.createdAt));
  });

  it('refuses snapshotFundStateBackupAsync when a pending DCA import journal exists', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    fs.writeFileSync(path.join(fixture.liveDir, '.dca-import-journal.json'), JSON.stringify({ version: 1, status: 'publishing', entries: [] }));
    const refused = await snapshotFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-04') });
    assert.equal(refused.success, false);
    assert.equal(refused.code, 'dca-import-pending');
    assert.deepEqual(fs.readdirSync(path.join(fixture.paths.dataDir, 'backups')), ['fund-state']);
  });

  it('pruneFundStateBackupsAsync reuses cache for unchanged snapshots, detects unlinked fund files, and never deletes damaged snapshots', async (t) => {
    const fixture = await makeRecoveryFixture(t);
    const snapshotsDir = path.dirname(fixture.snapshotDir);
    const newest = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-03'), maxBackups: 10 });
    assert.equal(newest.success, true, newest.error);

    const opened = [];
    const origOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      opened.push(String(file));
      return origOpen.call(fs.promises, file, ...args);
    });

    // Warm cache with no excess snapshots: zero files should be re-opened.
    assert.deepEqual(await pruneFundStateBackupsAsync(3, { paths: fixture.paths }), { pruned: 0, remaining: 3 });
    assert.equal(opened.length, 0, 'unchanged cached snapshots must not be re-opened during prune');

    // Unlink a fund file inside the previously cached middle snapshot and prune to keep 1.
    fs.unlinkSync(fixture.ledger);
    opened.length = 0;
    assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: fixture.paths }), { pruned: 1, remaining: 1 });
    assert.equal(fs.existsSync(fixture.snapshotDir), true, 'damaged middle snapshot must never be deleted');
    assert.equal(fs.existsSync(path.join(snapshotsDir, fixture.older.snapshotId)), false, 'older valid snapshot is pruned');
    assert.equal(fs.existsSync(path.join(snapshotsDir, newest.snapshotId)), true, 'newest valid snapshot survives');
    assert.equal(opened.some((file) => file.includes(newest.snapshotId)), false, 'unchanged retained snapshot must not be re-opened');

    // Even if a snapshot selected for removal becomes unreadable without changing directory mtimes,
    // pre-delete validation must refuse to delete it.
    const latest = await createFundStateBackupAsync({ paths: fixture.paths, now: new Date('2026-10-04'), maxBackups: 10 });
    assert.equal(latest.success, true, latest.error);
    const candidateLedger = path.join(snapshotsDir, newest.snapshotId, 'coinbase', 'BTC-USDC', 'fill-ledger.json');
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      if (String(file) === candidateLedger) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
      }
      return origOpen.call(fs.promises, file, ...args);
    });
    assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: fixture.paths }), { pruned: 0, remaining: 1 });
    assert.equal(fs.existsSync(path.join(snapshotsDir, newest.snapshotId)), true, 'damaged deletion candidate must be preserved');
    assert.equal(fs.existsSync(path.join(snapshotsDir, latest.snapshotId)), true);
  });

  it('snapshotFundStateBackupAsync preserves deterministic manifest fund order under parallel capture and cleans up staging on copy failure', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-parallel-capture-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const tmpPaths = { dataDir: path.join(tmpRoot, 'data'), baseConfigFile: path.join(tmpRoot, 'config.json') };
    const configured = [
      ['coinbase', 'BTC-USDC'],
      ['coinbase', 'ETH-USDC'],
      ['coinbase', 'SOL-USDC'],
      ['gemini', 'BTC-USD'],
      ['gemini', 'ETH-USD'],
      ['gemini', 'SOL-USD'],
    ];
    writeJson(tmpPaths.baseConfigFile, {
      exchanges: {
        coinbase: { pairs: { 'BTC-USDC': {}, 'ETH-USDC': {}, 'SOL-USDC': {} } },
        gemini: { pairs: { 'BTC-USD': {}, 'ETH-USD': {}, 'SOL-USD': {} } },
      },
    });
    for (const [exchange, pair] of configured) {
      const dir = path.join(tmpPaths.dataDir, exchange, pair);
      writeJson(path.join(dir, 'fill-ledger.json'), ledgerOf(`${exchange}-${pair}`));
      writeJson(path.join(dir, 'regime-state.json'), { position: { totalAsset: 0 } });
    }

    const expectedOrder = configured.map(([exchange, pair]) => `${exchange}/${pair}`);
    const origCopyFile = fs.promises.copyFile;
    let activeCopies = 0;
    let maxConcurrentCopies = 0;
    const copyMock = t.mock.method(fs.promises, 'copyFile', async (source, target, ...args) => {
      activeCopies++;
      maxConcurrentCopies = Math.max(maxConcurrentCopies, activeCopies);
      const sourceText = String(source);
      const index = expectedOrder.findIndex((id) => sourceText.includes(id.replace('/', path.sep)));
      // Delay earlier funds more than later funds so completion order differs from config order.
      const delayMs = Math.max(1, (expectedOrder.length - index) * 4);
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await origCopyFile.call(fs.promises, source, target, ...args);
      } finally {
        activeCopies--;
      }
    });

    const snapped = await snapshotFundStateBackupAsync({ paths: tmpPaths, now: new Date('2026-10-05') });
    assert.equal(snapped.success, true);
    assert.ok(snapped.snapshot);
    assert.ok(maxConcurrentCopies > 1 && maxConcurrentCopies <= 4, `expected bounded parallel capture (got max=${maxConcurrentCopies})`);
    const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
    assert.equal(finalized.success, true, finalized.error);
    assert.deepEqual(finalized.funds.map(({ exchange, pair }) => `${exchange}/${pair}`), expectedOrder);
    const manifestPath = path.join(tmpPaths.dataDir, 'backups', 'fund-state', finalized.snapshotId, 'fund-state-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(manifest.funds.map(({ exchange, pair }) => `${exchange}/${pair}`), expectedOrder);
    copyMock.mock.restore();

    // Failing one fund copy mid-capture must clean up the staging directory cleanly.
    t.mock.method(fs.promises, 'copyFile', async (source, target, ...args) => {
      const sourceText = String(source);
      if (sourceText.includes(path.join('coinbase', 'SOL-USDC', 'regime-state.json'))) {
        throw Object.assign(new Error('Synthetic EIO during copy'), { code: 'EIO' });
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      return origCopyFile.call(fs.promises, source, target, ...args);
    });
    const failed = await snapshotFundStateBackupAsync({ paths: tmpPaths, now: new Date('2026-10-06') });
    assert.equal(failed.success, false);
    assert.match(failed.error, /Synthetic EIO during copy/);
    assert.deepEqual(fs.readdirSync(path.join(tmpPaths.dataDir, 'backups')), ['fund-state'], 'staging directory must be cleaned up on copy failure');
  });

  it('bounds concurrent snapshot listing, newest-time lookup, and pruning while preserving ordering and damaged snapshots', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bounded-validation-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const tmpPaths = { dataDir: path.join(tmpRoot, 'data'), baseConfigFile: path.join(tmpRoot, 'config.json') };
    const liveDir = path.join(tmpPaths.dataDir, 'coinbase', 'BTC-USDC');
    writeJson(tmpPaths.baseConfigFile, { exchanges: { coinbase: { pairs: { 'BTC-USDC': {} } } } });
    writeJson(path.join(liveDir, 'fill-ledger.json'), ledgerOf('bounded-1'));
    writeJson(path.join(liveDir, 'regime-state.json'), { position: { totalAsset: 0.25 } });

    const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);
    const created = [];
    for (let i = 0; i < 8; i++) {
      const snap = await createFundStateBackupAsync({ paths: tmpPaths, now: new Date(baseMs + i * 3600_000), maxBackups: 20 });
      assert.equal(snap.success, true, snap.error);
      created.push(snap);
    }

    const snapshotsDir = path.join(tmpPaths.dataDir, 'backups', 'fund-state');
    // Corrupt the newest snapshot so we also verify damaged-snapshot protection and newest fallback.
    const damaged = created[created.length - 1];
    const damagedDir = path.join(snapshotsDir, damaged.snapshotId);
    fs.writeFileSync(path.join(damagedDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json'), '{corrupt');
    const validSnapshots = created.slice(0, -1);
    const expectedNewestFirst = [...validSnapshots].reverse().map((s) => s.snapshotId);

    const bumpManifests = (offsetMs) => {
      const bumped = new Date(Date.now() + offsetMs);
      for (const snap of created) {
        const manifest = path.join(snapshotsDir, snap.snapshotId, 'fund-state-manifest.json');
        fs.utimesSync(manifest, bumped, bumped);
      }
    };

    // 1. Cold-cache listing runs with bounded concurrency (2..4) and deterministic newest-first order.
    bumpManifests(10_000);
    const origOpen = fs.promises.open;
    let activeOpens = 0;
    let maxConcurrentOpens = 0;
    const openMock = t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const fileText = String(file);
      const idx = created.findIndex((s) => fileText.includes(s.snapshotId));
      activeOpens++;
      maxConcurrentOpens = Math.max(maxConcurrentOpens, activeOpens);
      const delayMs = idx >= 0 ? Math.max(1, (created.length - idx) * 2) : 1;
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await origOpen.call(fs.promises, file, ...args);
      } finally {
        activeOpens--;
      }
    });
    const listed = await listFundStateBackupsAsync({ paths: tmpPaths, cached: true });
    openMock.mock.restore();
    assert.ok(maxConcurrentOpens > 1 && maxConcurrentOpens <= 4, `expected bounded listing concurrency 2..4 (got ${maxConcurrentOpens})`);
    assert.deepEqual(listed.map((entry) => entry.snapshotId), expectedNewestFirst);

    // 2. Cold newest-time lookup collects candidate manifests with bounded concurrency and stops at first valid snapshot.
    bumpManifests(20_000);
    const origReadFile = fs.promises.readFile;
    let activeReads = 0;
    let maxConcurrentReads = 0;
    const readMock = t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
      const fileText = String(file);
      if (fileText.endsWith('fund-state-manifest.json')) {
        activeReads++;
        maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
        try {
          await new Promise((resolve) => setTimeout(resolve, 6));
          return await origReadFile.call(fs.promises, file, ...args);
        } finally {
          activeReads--;
        }
      }
      return origReadFile.call(fs.promises, file, ...args);
    });
    const validatedIds = new Set();
    const openTrackMock = t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const fileText = String(file);
      const match = created.find((s) => fileText.includes(s.snapshotId));
      if (match) validatedIds.add(match.snapshotId);
      return origOpen.call(fs.promises, file, ...args);
    });
    const newestTime = await getNewestFundStateBackupTimeAsync({ paths: tmpPaths });
    readMock.mock.restore();
    openTrackMock.mock.restore();
    assert.ok(maxConcurrentReads > 1 && maxConcurrentReads <= 4, `expected bounded manifest scan concurrency 2..4 (got ${maxConcurrentReads})`);
    assert.equal(newestTime, Date.parse(validSnapshots[validSnapshots.length - 1].createdAt));
    assert.deepEqual(
      [...validatedIds].sort(),
      [damaged.snapshotId, validSnapshots[validSnapshots.length - 1].snapshotId].sort(),
      'validation stops at the first valid snapshot after rejecting the damaged newer one',
    );

    // 3. Cold prune resolves listings with bounded concurrency, deletes sequentially, and preserves damaged directories.
    bumpManifests(30_000);
    activeOpens = 0;
    maxConcurrentOpens = 0;
    const pruneOpenMock = t.mock.method(fs.promises, 'open', async (file, ...args) => {
      activeOpens++;
      maxConcurrentOpens = Math.max(maxConcurrentOpens, activeOpens);
      try {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return await origOpen.call(fs.promises, file, ...args);
      } finally {
        activeOpens--;
      }
    });
    const origRm = fs.promises.rm;
    let activeRms = 0;
    let maxConcurrentRms = 0;
    const rmMock = t.mock.method(fs.promises, 'rm', async (target, ...args) => {
      activeRms++;
      maxConcurrentRms = Math.max(maxConcurrentRms, activeRms);
      try {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return await origRm.call(fs.promises, target, ...args);
      } finally {
        activeRms--;
      }
    });
    const pruned = await pruneFundStateBackupsAsync(3, { paths: tmpPaths });
    pruneOpenMock.mock.restore();
    rmMock.mock.restore();
    assert.ok(maxConcurrentOpens > 1 && maxConcurrentOpens <= 4, `expected bounded prune listing concurrency 2..4 (got ${maxConcurrentOpens})`);
    assert.equal(maxConcurrentRms, 1, 'retention deletion loop must remain sequential');
    assert.deepEqual(pruned, { pruned: 4, remaining: 3 });
    assert.equal(fs.existsSync(damagedDir), true, 'damaged snapshot directory must never be deleted');
    assert.deepEqual(
      (await listFundStateBackupsAsync({ paths: tmpPaths, cached: true })).map((entry) => entry.snapshotId),
      expectedNewestFirst.slice(0, 3),
    );
  });

  for (const [label, filename, corrupt] of /** @type {Array<[string, string, (file: string) => void]>} */ ([
    ['in-place overwrite of fill-ledger.json', 'fill-ledger.json', (file) => fs.writeFileSync(file, '{corrupt')],
    ['in-place truncation of regime-state.json', 'regime-state.json', (file) => fs.truncateSync(file, 0)],
    ['in-place overwrite of manual-trades.json', 'manual-trades.json', (file) => fs.writeFileSync(file, '{not json')],
  ])) {
    it(`warm cache detects ${label}, preserves older healthy backup at keep=1, corrects newest lookup, and revalidates after in-place repair`, async (t) => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-warm-corrupt-'));
      t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
      const tmpPaths = { dataDir: path.join(tmpRoot, 'data'), baseConfigFile: path.join(tmpRoot, 'config.json') };
      const liveDir = path.join(tmpPaths.dataDir, 'coinbase', 'BTC-USDC');
      writeJson(tmpPaths.baseConfigFile, { exchanges: { coinbase: { pairs: { 'BTC-USDC': {} } } } });
      writeJson(path.join(liveDir, 'fill-ledger.json'), ledgerOf('warm-1'));
      writeJson(path.join(liveDir, 'regime-state.json'), { position: { totalAsset: 0.5 } });
      writeJson(path.join(liveDir, 'manual-trades.json'), { trades: [] });

      const older = await createFundStateBackupAsync({ paths: tmpPaths, now: new Date('2026-10-01T00:00:00.000Z'), maxBackups: 10 });
      const newer = await createFundStateBackupAsync({ paths: tmpPaths, now: new Date('2026-10-02T00:00:00.000Z'), maxBackups: 10 });
      assert.equal(older.success, true, older.error);
      assert.equal(newer.success, true, newer.error);

      const snapshotsDir = path.join(tmpPaths.dataDir, 'backups', 'fund-state');
      const olderDir = path.join(snapshotsDir, older.snapshotId);
      const newerDir = path.join(snapshotsDir, newer.snapshotId);
      const manifestFile = path.join(newerDir, 'fund-state-manifest.json');
      const targetFile = path.join(newerDir, 'coinbase', 'BTC-USDC', filename);
      const originalBytes = fs.readFileSync(targetFile);

      // Warm the listing cache and newest-time lookup while both backups are healthy.
      const warmListed = await listFundStateBackupsAsync({ paths: tmpPaths, cached: true });
      assert.deepEqual(warmListed.map((entry) => entry.snapshotId), [newer.snapshotId, older.snapshotId]);
      assert.equal(await getNewestFundStateBackupTimeAsync({ paths: tmpPaths }), Date.parse(newer.createdAt));

      const statTuple = (p) => {
        const s = fs.lstatSync(p, { bigint: true });
        return `${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}`;
      };
      const dirStatBefore = statTuple(newerDir);
      const manifestStatBefore = statTuple(manifestFile);

      // Corrupt the newest snapshot's payload in place (leaving directory & manifest metadata unchanged).
      corrupt(targetFile);
      assert.equal(statTuple(newerDir), dirStatBefore, 'in-place payload corruption leaves snapshot directory metadata unchanged');
      assert.equal(statTuple(manifestFile), manifestStatBefore, 'in-place payload corruption leaves manifest metadata unchanged');

      // With keep=1, prune must NOT count the corrupt newest snapshot as valid and must preserve the older healthy snapshot.
      assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: tmpPaths }), { pruned: 0, remaining: 1 });
      assert.equal(fs.existsSync(olderDir), true, 'older healthy snapshot must be preserved when newest payload is corrupt');
      assert.equal(fs.existsSync(newerDir), true, 'damaged newest snapshot directory must never be deleted');

      // Newest lookup and cached listing must both exclude the corrupt newest snapshot and fall back to the older healthy one.
      assert.equal(await getNewestFundStateBackupTimeAsync({ paths: tmpPaths }), Date.parse(older.createdAt));
      assert.deepEqual(
        (await listFundStateBackupsAsync({ paths: tmpPaths, cached: true })).map((entry) => entry.snapshotId),
        [older.snapshotId],
      );

      // Repair the nested file in place without touching the directory or manifest: negative state must revalidate immediately.
      fs.writeFileSync(targetFile, originalBytes);
      assert.equal(statTuple(newerDir), dirStatBefore);
      assert.equal(statTuple(manifestFile), manifestStatBefore);
      assert.deepEqual(
        (await listFundStateBackupsAsync({ paths: tmpPaths, cached: true })).map((entry) => entry.snapshotId),
        [newer.snapshotId, older.snapshotId],
      );
      assert.equal(await getNewestFundStateBackupTimeAsync({ paths: tmpPaths }), Date.parse(newer.createdAt));
      assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: tmpPaths }), { pruned: 1, remaining: 1 });
      assert.equal(fs.existsSync(olderDir), false, 'older snapshot is pruned once newer snapshot is repaired');
      assert.equal(fs.existsSync(newerDir), true, 'repaired newer snapshot survives');
    });
  }
});

describe('single-fund restore clears the running flag (#3614)', () => {
  const { RUNNING_FLAG } = require('../src/engine/engine-liveness');
  const { setRestoreWorkerEnabled } = require('../src/backup/restore-apply');

  const makeFixture = async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-running-flag-restore-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'config.json') };
    writeJson(paths.baseConfigFile, { exchanges: { coinbase: { pairs: { 'BTC-USDC': {}, 'ETH-USDC': {} } } } });
    const live = (pair) => path.join(paths.dataDir, 'coinbase', pair);
    const flag = (pair) => path.join(live(pair), RUNNING_FLAG);
    for (const pair of ['BTC-USDC', 'ETH-USDC']) {
      writeJson(path.join(live(pair), 'fill-ledger.json'), ledgerOf(`${pair}-saved`));
      writeJson(path.join(live(pair), 'regime-state.json'), { position: { totalAsset: 0 } });
    }
    const snap = await createFundStateBackupAsync({ paths, now: new Date('2026-10-01'), maxBackups: 1 });
    assert.equal(snap.success, true, snap.error);
    // The fund traded after the snapshot: its ledger moved and both funds hold a running flag.
    writeJson(path.join(live('BTC-USDC'), 'fill-ledger.json'), ledgerOf('BTC-USDC-live'));
    writeJson(flag('BTC-USDC'), { running: true });
    writeJson(flag('ETH-USDC'), { running: true });
    return { paths, snap, live, flag };
  };

  it('removes the target fund flag on commit and leaves a sibling flag untouched', async (t) => {
    const { paths, snap, live, flag } = await makeFixture(t);
    const siblingFlag = fs.readFileSync(flag('ETH-USDC'), 'utf8');
    const result = await restoreFundStateBackupAsync(snap.snapshotId, 'coinbase', 'BTC-USDC', { paths });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(fs.existsSync(flag('BTC-USDC')), false, 'target flag removed');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(live('BTC-USDC'), 'fill-ledger.json'), 'utf8')), ledgerOf('BTC-USDC-saved'));
    assert.equal(fs.readFileSync(flag('ETH-USDC'), 'utf8'), siblingFlag, 'sibling flag untouched');
    assert.equal(result.filesRestored, 2, 'the removal is not counted as a restored file');
  });

  it('puts the target flag back byte-for-byte when apply rolls back', async (t) => {
    const { paths, snap, live, flag } = await makeFixture(t);
    const flagBefore = fs.readFileSync(flag('BTC-USDC'), 'utf8');
    const rm = fs.rmSync;
    let injected = 0;
    t.mock.method(fs, 'rmSync', (target, ...args) => {
      const out = rm(target, ...args);
      // The flag is really removed, then apply fails: rollback must put it back.
      if (String(target) === flag('BTC-USDC')) {
        injected++;
        throw new Error('injected failure after flag removal');
      }
      return out;
    });
    // The fs mock only reaches the calling isolate; apply runs in a worker unless disabled.
    setRestoreWorkerEnabled(false);
    let result;
    try {
      result = await restoreFundStateBackupAsync(snap.snapshotId, 'coinbase', 'BTC-USDC', { paths });
    } finally {
      setRestoreWorkerEnabled(true);
    }
    assert.equal(injected, 1, 'the failure was injected after the flag removal, not from an unrelated step');
    assert.equal(result.success, false);
    assert.equal(result.rolledBack, true);
    assert.equal(fs.readFileSync(flag('BTC-USDC'), 'utf8'), flagBefore, 'flag restored on rollback');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(live('BTC-USDC'), 'fill-ledger.json'), 'utf8')), ledgerOf('BTC-USDC-live'), 'ledger rolled back too');
  });

  it('restores a fund that has no running flag without error', async (t) => {
    const { paths, snap, flag } = await makeFixture(t);
    fs.rmSync(flag('BTC-USDC'));
    const siblingFlag = fs.readFileSync(flag('ETH-USDC'), 'utf8');
    const result = await restoreFundStateBackupAsync(snap.snapshotId, 'coinbase', 'BTC-USDC', { paths });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(fs.existsSync(flag('BTC-USDC')), false);
    assert.equal(fs.readFileSync(flag('ETH-USDC'), 'utf8'), siblingFlag);
  });
});

describe('single-fund on-demand snapshots', () => {
  const { JOURNAL_FILENAME } = require('../src/dca-legacy/dca-conversion-transaction');

  const makeScopedFixture = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-single-fund-snap-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixtureDataDir = path.join(dir, 'data');
    const fixtureBaseConfig = path.join(dir, 'config.json');
    const fixturePaths = { dataDir: fixtureDataDir, baseConfigFile: fixtureBaseConfig };
    writeJson(fixtureBaseConfig, {
      exchanges: {
        coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC' }, 'ETH-USDC': { productId: 'ETH-USDC' } } },
        gemini: { pairs: { 'SOL-USD': { productId: 'SOLUSD' } } },
      },
    });
    writeJson(path.join(fixtureDataDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json'), ledgerOf('btc-1'));
    writeJson(path.join(fixtureDataDir, 'coinbase', 'ETH-USDC', 'fill-ledger.json'), ledgerOf('eth-1'));
    writeJson(path.join(fixtureDataDir, 'gemini', 'SOL-USD', 'fill-ledger.json'), ledgerOf('sol-1'));
    return { fixtureDataDir, fixturePaths };
  };

  it('captures and finalizes only the requested fund with placementIntentsCaptured: true', async (t) => {
    const { fixturePaths } = makeScopedFixture(t);
    const snapped = await snapshotFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-15T00:00:00.000Z'),
      fund: { exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(snapped.success, true);
    assert.ok(snapped.snapshot);
    const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
    assert.equal(finalized.success, true);
    assert.deepEqual(finalized.funds, [{ exchange: 'coinbase', pair: 'BTC-USDC', files: ['fill-ledger.json'] }]);

    const listed = await listFundStateBackupsAsync({ paths: fixturePaths });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].placementIntentsCaptured, true);
    assert.deepEqual(listed[0].funds, [{ exchange: 'coinbase', pair: 'BTC-USDC', files: ['fill-ledger.json'] }]);
  });

  it('rejects unsafe fund path segments and unconfigured funds', async (t) => {
    const { fixturePaths } = makeScopedFixture(t);
    const badPath = await snapshotFundStateBackupAsync({
      paths: fixturePaths,
      fund: { exchange: '../etc', pair: 'BTC-USDC' },
    });
    assert.equal(badPath.success, false);
    assert.equal(badPath.code, 'invalid-fund');

    const missing = await snapshotFundStateBackupAsync({
      paths: fixturePaths,
      fund: { exchange: 'coinbase', pair: 'DOGE-USD' },
    });
    assert.equal(missing.success, false);
    assert.equal(missing.code, 'fund-not-found');
  });

  it('refuses when the target fund has a pending DCA import journal but allows clean sibling funds', async (t) => {
    const { fixtureDataDir, fixturePaths } = makeScopedFixture(t);
    writeJson(path.join(fixtureDataDir, 'coinbase', 'BTC-USDC', JOURNAL_FILENAME), { pending: true });

    const refused = await snapshotFundStateBackupAsync({
      paths: fixturePaths,
      fund: { exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(refused.success, false);
    assert.equal(refused.code, 'dca-import-pending');

    const sibling = await snapshotFundStateBackupAsync({
      paths: fixturePaths,
      fund: { exchange: 'gemini', pair: 'SOL-USD' },
    });
    assert.equal(sibling.success, true);
    assert.ok(sibling.snapshot);
    const finalized = await finalizeFundStateBackupAsync(sibling.snapshot);
    assert.equal(finalized.success, true);
    assert.equal(finalized.scope, 'single-fund');
    assert.deepEqual(finalized.funds, [{ exchange: 'gemini', pair: 'SOL-USD', files: ['fill-ledger.json'] }]);
  });

  it('persists explicit scope, treats legacy manifests as fleet, and excludes manual singles from fleet scheduling', async (t) => {
    const { fixtureDataDir, fixturePaths } = makeScopedFixture(t);
    const t1 = new Date('2026-10-15T01:00:00.000Z');
    const t2 = new Date('2026-10-15T02:00:00.000Z');

    const fleetSnapped = await snapshotFundStateBackupAsync({ paths: fixturePaths, now: t1 });
    assert.equal(fleetSnapped.success, true);
    const fleetFinalized = await finalizeFundStateBackupAsync(fleetSnapped.snapshot);
    assert.equal(fleetFinalized.success, true);
    assert.equal(fleetFinalized.scope, 'fleet');

    // Simulate a legacy manifest written before `scope` existed.
    const fleetManifestPath = path.join(fixtureDataDir, 'backups', 'fund-state', fleetFinalized.snapshotId, 'fund-state-manifest.json');
    const legacyManifest = JSON.parse(fs.readFileSync(fleetManifestPath, 'utf8'));
    assert.equal(legacyManifest.scope, 'fleet');
    delete legacyManifest.scope;
    fs.writeFileSync(fleetManifestPath, JSON.stringify(legacyManifest, null, 2));

    const singleSnapped = await snapshotFundStateBackupAsync({
      paths: fixturePaths,
      now: t2,
      fund: { exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(singleSnapped.success, true);
    const singleFinalized = await finalizeFundStateBackupAsync(singleSnapped.snapshot);
    assert.equal(singleFinalized.success, true);
    assert.equal(singleFinalized.scope, 'single-fund');

    const singleManifest = JSON.parse(fs.readFileSync(
      path.join(fixtureDataDir, 'backups', 'fund-state', singleFinalized.snapshotId, 'fund-state-manifest.json'),
      'utf8',
    ));
    assert.equal(singleManifest.scope, 'single-fund');

    // Warm-cache check: manual single-fund snapshot at t2 must NOT advance newest fleet time past t1.
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixturePaths }), t1.getTime());

    // Listing exposes both snapshots with normalized scopes (legacy -> 'fleet').
    const listed = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true });
    assert.deepEqual(
      listed.map(({ snapshotId, scope }) => ({ snapshotId, scope })),
      [
        { snapshotId: singleFinalized.snapshotId, scope: 'single-fund' },
        { snapshotId: fleetFinalized.snapshotId, scope: 'fleet' },
      ],
    );

    // Cold-cache check (bump manifest mtimes so cache misses): still returns t1.
    const bumped = new Date(Date.now() + 3000);
    fs.utimesSync(fleetManifestPath, bumped, bumped);
    fs.utimesSync(
      path.join(fixtureDataDir, 'backups', 'fund-state', singleFinalized.snapshotId, 'fund-state-manifest.json'),
      bumped,
      bumped,
    );
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixturePaths }), t1.getTime());
  });

  it('excludes manual singles from fleet retention and bounds single-fund retention independently per fund', async (t) => {
    const { fixturePaths } = makeScopedFixture(t);
    const capture = async (iso, fund = null) => {
      const snapped = await snapshotFundStateBackupAsync({ paths: fixturePaths, now: new Date(iso), fund });
      assert.equal(snapped.success, true, 'error' in snapped ? snapped.error : undefined);
      if (!snapped.success || !snapped.snapshot) throw new Error('expected snapshot handle');
      const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
      assert.equal(finalized.success, true, finalized.error);
      return finalized;
    };

    const t1Fleet = await capture('2026-10-15T01:00:00.000Z');
    const t2SingleA = await capture('2026-10-15T02:00:00.000Z', { exchange: 'coinbase', pair: 'BTC-USDC' });
    const t3SingleA = await capture('2026-10-15T03:00:00.000Z', { exchange: 'coinbase', pair: 'BTC-USDC' });
    const t4Fleet = await capture('2026-10-15T04:00:00.000Z');

    // Fleet prune with limit=2 must retain BOTH t4Fleet and t1Fleet (so gemini/SOL-USD keeps two restore points)
    // and leave manual single-fund snapshots untouched.
    const fleetPrune = await pruneFundStateBackupsAsync(2, { paths: fixturePaths });
    assert.deepEqual(fleetPrune, { pruned: 0, remaining: 2 });

    let listed = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true });
    const solSnapshots = listed
      .filter((entry) => entry.funds.some((f) => f.exchange === 'gemini' && f.pair === 'SOL-USD'))
      .map((entry) => entry.snapshotId);
    assert.deepEqual(solSnapshots, [t4Fleet.snapshotId, t1Fleet.snapshotId]);

    // Take a 3rd manual snapshot for coinbase/BTC-USDC and 1 manual snapshot for gemini/SOL-USD.
    const t5SingleA = await capture('2026-10-15T05:00:00.000Z', { exchange: 'coinbase', pair: 'BTC-USDC' });
    const t6SingleB = await capture('2026-10-15T06:00:00.000Z', { exchange: 'gemini', pair: 'SOL-USD' });

    // Prune coinbase/BTC-USDC single-fund snapshots with limit=2: only t2SingleA is pruned.
    const singlePrune = await pruneFundStateBackupsAsync(2, {
      paths: fixturePaths,
      scope: 'single-fund',
      fund: { exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.deepEqual(singlePrune, { pruned: 1, remaining: 2 });

    listed = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true });
    assert.deepEqual(
      listed.map((entry) => entry.snapshotId),
      [t6SingleB.snapshotId, t5SingleA.snapshotId, t4Fleet.snapshotId, t3SingleA.snapshotId, t1Fleet.snapshotId],
    );
    assert.equal(listed.some((entry) => entry.snapshotId === t2SingleA.snapshotId), false);
  });
});

describe('fleet retention limit fallback (invalid fundStateMaxBackups)', () => {
  const { GLOBAL_DEFAULTS } = require('../src/config/config-utils');

  it('falls back to the default limit and deletes nothing for invalid values (#547)', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fund-state-retention-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixturePaths = { dataDir: path.join(dir, 'data'), baseConfigFile: path.join(dir, 'config.json') };
    writeJson(fixturePaths.baseConfigFile, {
      exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC' } } } },
    });
    writeJson(path.join(fixturePaths.dataDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json'), ledgerOf('btc-1'));
    // Three valid snapshots: a wrong limit of 0 deletes all of them, and a wrong limit of 2 deletes one.
    for (const iso of ['2026-11-01T00:00:00.000Z', '2026-11-01T01:00:00.000Z', '2026-11-01T02:00:00.000Z']) {
      const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date(iso) });
      assert.equal(created.success, true, created.error);
    }
    const before = (await listFundStateBackupsAsync({ paths: fixturePaths })).map(({ snapshotId }) => snapshotId);
    assert.equal(before.length, 3);
    assert.ok(GLOBAL_DEFAULTS.backup.fundStateMaxBackups > before.length, 'the default limit keeps every seeded snapshot');

    /** @type {any[]} */
    const invalidLimits = [0, -1, null, NaN, '5', 2.5];
    for (const invalid of invalidLimits) {
      assert.deepEqual(
        await pruneFundStateBackupsAsync(invalid, { paths: fixturePaths }),
        { pruned: 0, remaining: 3 },
        `maxBackups=${String(invalid)} must fall back to the default, not prune`,
      );
    }
    assert.deepEqual(
      (await listFundStateBackupsAsync({ paths: fixturePaths })).map(({ snapshotId }) => snapshotId),
      before,
    );

    // Control: a valid limit does prune, so the fixture is not trivially immune to deletion.
    assert.deepEqual(await pruneFundStateBackupsAsync(2, { paths: fixturePaths }), { pruned: 1, remaining: 2 });
  });
});

describe('inspectFundStateSnapshotDiffAsync', () => {
  const makeFill = (tradeId, timestamp) => ({
    tradeId,
    side: 'buy',
    size: 0.01,
    price: 50000,
    quoteAmount: 500,
    fee: 1,
    netFee: 1,
    timestamp,
  });

  const makePreviewFixture = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fund-state-preview-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixtureDataDir = path.join(dir, 'data');
    const fixtureConfigFile = path.join(dir, 'config.json');
    writeJson(fixtureConfigFile, {
      exchanges: {
        coinbase: {
          pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } },
        },
      },
    });
    const fixtureFundDir = path.join(fixtureDataDir, 'coinbase', 'BTC-USDC');
    return { fixtureDataDir, fixtureFundDir, fixturePaths: { dataDir: fixtureDataDir, baseConfigFile: fixtureConfigFile } };
  };

  it('computes live-vs-snapshot deltas, placement intent union, and per-file actions read-only', async (t) => {
    const { fixtureFundDir, fixturePaths } = makePreviewFixture(t);
    const t1 = 1700000001000;
    const t2 = 1700000002000;
    const t3 = 1700000003000;

    // Seed snapshot-era files
    writeJson(path.join(fixtureFundDir, 'fill-ledger.json'), [makeFill('tr-1', t1), makeFill('tr-2', t2)]);
    writeJson(path.join(fixtureFundDir, 'regime-state.json'), { regime: { mode: 'HARVEST' }, position: { totalAsset: 0.02 } });
    writeJson(path.join(fixtureFundDir, 'state.json'), { legacy: true });
    writeJson(path.join(fixtureFundDir, 'manual-trades.json'), {
      trades: [
        { id: 'mt-1', status: 'buy_pending' },
        { id: 'mt-2', status: 'completed' },
      ],
    });
    writeJson(path.join(fixtureFundDir, 'placement-intents.json'), {
      version: 1,
      intents: [{ id: 'intent-snap', status: 'unresolved' }],
    });

    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-20T01:00:00Z') });
    assert.equal(created.success, true, created.error);

    // Advance live state: add 2 newer fills, switch regime mode, remove state.json, add dry-run-state.json, add live intent
    writeJson(path.join(fixtureFundDir, 'fill-ledger.json'), [
      makeFill('tr-1', t1),
      makeFill('tr-2', t2),
      makeFill('tr-3', t3),
      makeFill('tr-4', t3 + 1000),
    ]);
    writeJson(path.join(fixtureFundDir, 'regime-state.json'), { regime: { mode: 'CAUTION' }, position: { totalAsset: 0.04 } });
    fs.rmSync(path.join(fixtureFundDir, 'state.json'));
    writeJson(path.join(fixtureFundDir, 'dry-run-state.json'), { isDryRun: true });
    writeJson(path.join(fixtureFundDir, 'placement-intents.json'), {
      version: 1,
      intents: [{ id: 'intent-live', status: 'unresolved' }],
    });

    const preview = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(preview.success, true);
    assert.equal(preview.restorable, true);
    assert.equal(preview.blocked, null);
    assert.equal(preview.placementIntentsCaptured, true);
    assert.deepEqual(preview.warnings, []);

    assert.equal(preview.live.fillCount, 4);
    assert.equal(preview.snapshot.fillCount, 2);
    assert.equal(preview.diff.fillsRolledBack, 2);
    assert.equal(preview.diff.fillsRestored, 0);
    assert.equal(preview.live.newestFillAt, t3 + 1000);
    assert.equal(preview.snapshot.newestFillAt, t2);
    assert.equal(preview.live.regimeMode, 'CAUTION');
    assert.equal(preview.snapshot.regimeMode, 'HARVEST');
    assert.equal(preview.diff.regimeModeChanged, true);
    assert.equal(preview.live.manualTradeCount, 2);
    assert.equal(preview.live.manualTradeActiveCount, 1);
    assert.equal(preview.live.placementIntentCount, 1);
    assert.equal(preview.snapshot.placementIntentCount, 1);
    assert.equal(preview.diff.placementIntentsAfterMerge, 2);

    const byName = Object.fromEntries(preview.files.map((f) => [f.filename, f]));
    assert.equal(byName['fill-ledger.json'].action, 'replace');
    assert.equal(byName['regime-state.json'].action, 'replace');
    assert.equal(byName['state.json'].action, 'add');
    assert.equal(byName['dry-run-state.json'].action, 'remove');
    assert.equal(byName['manual-trades.json'].action, 'unchanged');
    assert.equal(byName['placement-intents.json'].action, 'replace');
    assert.equal(byName['placement-intents.json'].mergeUnion, true);

    // Strictly read-only: live files remain untouched
    assert.equal(fs.existsSync(path.join(fixtureFundDir, 'state.json')), false);
    assert.equal(fs.existsSync(path.join(fixtureFundDir, 'dry-run-state.json')), true);
  });

  it('blocks confirmation when a pending DCA import journal exists on the live fund', async (t) => {
    const { fixtureFundDir, fixturePaths } = makePreviewFixture(t);
    writeJson(path.join(fixtureFundDir, 'fill-ledger.json'), [makeFill('tr-1', 1700000001000)]);
    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-20T02:00:00Z') });
    assert.equal(created.success, true, created.error);

    writeJson(path.join(fixtureFundDir, '.dca-import-journal.json'), { version: 1, stage: 'prepared' });

    const preview = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(preview.success, true);
    assert.equal(preview.restorable, false);
    assert.equal(preview.blocked?.code, 'dca-import-pending');
    assert.match(preview.blocked?.error || '', /interrupted DCA import/i);
  });

  it('surfaces missing placement-intent capture as a non-blocking warning alongside the diff', async (t) => {
    const { fixtureDataDir, fixtureFundDir, fixturePaths } = makePreviewFixture(t);
    writeJson(path.join(fixtureFundDir, 'fill-ledger.json'), [makeFill('tr-1', 1700000001000)]);
    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-20T03:00:00Z') });
    assert.equal(created.success, true, created.error);

    // Simulate a legacy manifest written before placementIntentsCaptured existed
    const manifestPath = path.join(fixtureDataDir, 'backups', 'fund-state', created.snapshotId, 'fund-state-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.placementIntentsCaptured;
    writeJson(manifestPath, manifest);

    const preview = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(preview.success, true);
    assert.equal(preview.restorable, true);
    assert.equal(preview.blocked, null);
    assert.equal(preview.placementIntentsCaptured, false);
    assert.equal(preview.warnings.length, 1);
    assert.match(preview.warnings[0], /predates placement-intent capture/i);
    assert.equal(preview.snapshot.fillCount, 1);
  });

  it('handles corrupt live files gracefully without crashing and marks corrupt snapshots as blocked', async (t) => {
    const { fixtureDataDir, fixtureFundDir, fixturePaths } = makePreviewFixture(t);
    writeJson(path.join(fixtureFundDir, 'fill-ledger.json'), [makeFill('tr-1', 1700000001000)]);
    writeJson(path.join(fixtureFundDir, 'regime-state.json'), { regime: { mode: 'TREND' } });
    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-20T04:00:00Z') });
    assert.equal(created.success, true, created.error);

    // Corrupt the live fill-ledger.json (replaced on restore, not merged -> still restorable)
    fs.writeFileSync(path.join(fixtureFundDir, 'fill-ledger.json'), '{not valid json');
    const previewCorruptLive = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(previewCorruptLive.success, true);
    assert.equal(previewCorruptLive.restorable, true);
    assert.equal(previewCorruptLive.blocked, null);
    assert.equal(typeof previewCorruptLive.inspectedAt, 'string');
    assert.equal(Number.isNaN(Date.parse(previewCorruptLive.inspectedAt)), false);
    assert.equal(previewCorruptLive.live.fillCount, null);
    assert.equal(previewCorruptLive.snapshot.fillCount, 1);
    assert.equal(previewCorruptLive.diff.fillsRolledBack, null);
    assert.equal(previewCorruptLive.live.unavailableFiles.some((f) => f.filename === 'fill-ledger.json'), true);

    // Corrupt the snapshot's fill-ledger.json -> blocked with snapshot-invalid
    fs.writeFileSync(
      path.join(fixtureDataDir, 'backups', 'fund-state', created.snapshotId, 'coinbase', 'BTC-USDC', 'fill-ledger.json'),
      '{corrupt snapshot',
    );
    const previewCorruptSnap = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(previewCorruptSnap.success, true);
    assert.equal(previewCorruptSnap.restorable, false);
    assert.equal(previewCorruptSnap.blocked?.code, 'snapshot-invalid');
  });

  it('blocks preview when snapshot carries placement-intents.json and live placement-intents.json is unreadable', async (t) => {
    const { fixtureFundDir, fixturePaths } = makePreviewFixture(t);
    writeJson(path.join(fixtureFundDir, 'fill-ledger.json'), [makeFill('tr-1', 1700000001000)]);
    writeJson(path.join(fixtureFundDir, 'placement-intents.json'), {
      version: 1,
      intents: [{ id: 'intent-snap-1', status: 'unresolved' }],
    });
    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-20T05:00:00Z') });
    assert.equal(created.success, true, created.error);

    // Corrupt the destination placement-intents.json so mergePlacementIntentsForRestoreAsync would refuse during staging
    const corruptRaw = '{not valid placement intents';
    fs.writeFileSync(path.join(fixtureFundDir, 'placement-intents.json'), corruptRaw);

    const preview = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(preview.success, true);
    assert.equal(preview.restorable, false);
    assert.equal(preview.blocked?.code, 'placement-intents-unreadable');
    assert.match(preview.blocked?.error || '', /merge/i);
    assert.equal(preview.live.placementIntentCount, null);
    assert.equal(preview.diff.placementIntentsAfterMerge, null);
    const intentsFile = preview.files.find((f) => f.filename === 'placement-intents.json');
    assert.ok(intentsFile);
    assert.equal(intentsFile.mergeUnion, true);
    assert.equal(intentsFile.liveAvailable, false);
    // Preview-only: destination file remains untouched
    assert.equal(fs.readFileSync(path.join(fixtureFundDir, 'placement-intents.json'), 'utf8'), corruptRaw);
  });
});

describe('single-pass scoped snapshot validation and payload reuse', () => {
  const makeFill = (tradeId, timestamp) => ({
    tradeId,
    side: 'buy',
    size: 0.01,
    price: 50000,
    quoteAmount: 500,
    fee: 1,
    netFee: 1,
    timestamp,
  });

  const makeMultiFundFixture = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fund-state-single-pass-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixtureDataDir = path.join(dir, 'data');
    const fixtureConfigFile = path.join(dir, 'config.json');
    const pairs = ['BTC-USDC', 'ETH-USDC', 'SOL-USDC'];
    writeJson(fixtureConfigFile, {
      exchanges: {
        coinbase: {
          pairs: Object.fromEntries(pairs.map((pair) => [pair, { productId: pair, enabled: true }])),
        },
      },
    });
    for (const pair of pairs) {
      const pairDir = path.join(fixtureDataDir, 'coinbase', pair);
      writeJson(path.join(pairDir, 'fill-ledger.json'), [makeFill(`${pair}-tr-1`, 1700000001000)]);
      writeJson(path.join(pairDir, 'regime-state.json'), { regime: { mode: 'HARVEST' }, pair });
      writeJson(path.join(pairDir, 'manual-trades.json'), { trades: [{ id: `${pair}-mt-1`, status: 'buy_pending' }] });
      writeJson(path.join(pairDir, 'placement-intents.json'), {
        version: 1,
        intents: [{ id: `${pair}-intent-1`, status: 'unresolved' }],
      });
    }
    return {
      dir,
      fixtureDataDir,
      fixturePaths: { dataDir: fixtureDataDir, baseConfigFile: fixtureConfigFile },
      pairs,
    };
  };

  it('inspectFundStateSnapshotDiffAsync parses each target snapshot file once and parses zero sibling fund files', async (t) => {
    const { fixtureDataDir, fixturePaths } = makeMultiFundFixture(t);
    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-21T00:00:00Z') });
    assert.equal(created.success, true, created.error);
    const snapshotDir = path.join(fixtureDataDir, 'backups', 'fund-state', created.snapshotId);

    const openReadPaths = [];
    const readFilePaths = [];
    const parsedTexts = [];

    const origOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const handle = await origOpen.call(fs.promises, file, ...args);
      const origHandleReadFile = handle.readFile;
      handle.readFile = async (...readArgs) => {
        openReadPaths.push(String(file));
        return origHandleReadFile.apply(handle, readArgs);
      };
      return handle;
    });

    const origReadFile = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
      const result = await origReadFile.call(fs.promises, file, ...args);
      readFilePaths.push(String(file));
      return result;
    });

    const origParse = JSON.parse;
    t.mock.method(JSON, 'parse', (text, ...args) => {
      parsedTexts.push(String(text));
      return origParse.call(JSON, text, ...args);
    });

    const preview = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(preview.success, true);
    assert.equal(preview.restorable, true);
    assert.equal(preview.snapshot.fillCount, 1);
    assert.equal(preview.snapshot.regimeMode, 'HARVEST');
    assert.equal(preview.snapshot.placementIntentCount, 1);

    const snapshotOpenReads = openReadPaths.filter((p) => p.startsWith(snapshotDir + path.sep));
    const snapshotReadFiles = readFilePaths.filter((p) => p.startsWith(snapshotDir + path.sep));
    assert.deepEqual(
      snapshotOpenReads.map((p) => path.relative(snapshotDir, p)).sort(),
      [
        'coinbase/BTC-USDC/fill-ledger.json',
        'coinbase/BTC-USDC/manual-trades.json',
        'coinbase/BTC-USDC/placement-intents.json',
        'coinbase/BTC-USDC/regime-state.json',
        'fund-state-manifest.json',
      ],
      'manifest and each target snapshot file are read exactly once via openCheckedFile',
    );
    assert.equal(snapshotReadFiles.length, 0, 'snapshot files are never re-read via fs.promises.readFile');
    assert.equal(
      snapshotOpenReads.some((p) => p.includes('ETH-USDC') || p.includes('SOL-USDC')),
      false,
      'sibling fund files are never opened or read',
    );
    assert.equal(
      parsedTexts.some((text) => text.includes('ETH-USDC-tr-1') || text.includes('SOL-USDC-tr-1')),
      false,
      'sibling fund payloads are never passed to JSON.parse',
    );
    // 1 manifest + 4 target snapshot files + 4 live target files = 9 JSON.parse calls total
    assert.equal(parsedTexts.length, 9, 'each target snapshot file and live file is parsed exactly once');
  });

  it('finalizeFundStateBackupAsync reads each staged file once, skips directorySizeBytesAsync, and reports exact sizeBytes', async (t) => {
    const { fixtureDataDir, fixturePaths } = makeMultiFundFixture(t);
    const snapped = await snapshotFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-21T01:00:00Z') });
    assert.equal(snapped.success, true, JSON.stringify(snapped));
    assert.ok(snapped.snapshot);

    const openReadPaths = [];
    const readFilePaths = [];
    const statPaths = [];

    const origOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const handle = await origOpen.call(fs.promises, file, ...args);
      const origHandleReadFile = handle.readFile;
      handle.readFile = async (...readArgs) => {
        openReadPaths.push(String(file));
        return origHandleReadFile.apply(handle, readArgs);
      };
      return handle;
    });

    const origReadFile = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
      readFilePaths.push(String(file));
      return origReadFile.call(fs.promises, file, ...args);
    });

    const origStat = fs.promises.stat;
    t.mock.method(fs.promises, 'stat', async (file, ...args) => {
      statPaths.push(String(file));
      return origStat.call(fs.promises, file, ...args);
    });

    const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
    assert.equal(finalized.success, true, finalized.error);

    // 3 funds * 4 files + 1 manifest = 13 files read once each
    assert.equal(openReadPaths.length, 13, 'each staged file and manifest is read once during validation');
    assert.equal(new Set(openReadPaths).size, 13, 'no staged file is read more than once');
    assert.equal(readFilePaths.length, 0, 'checkPersistedPayloadsAsync does not re-read staged files');
    assert.equal(statPaths.length, 0, 'directorySizeBytesAsync does not re-stat published files');

    const publishedDir = path.join(fixtureDataDir, 'backups', 'fund-state', finalized.snapshotId);
    const expectedFiles = [
      path.join(publishedDir, 'fund-state-manifest.json'),
      ...finalized.funds.flatMap(({ exchange, pair, files }) =>
        files.map((name) => path.join(publishedDir, exchange, pair, name))),
    ];
    const expectedBytes = expectedFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    assert.equal(finalized.sizeBytes, expectedBytes, 'sizeBytes equals exact sum of manifest and fund file bytes');
  });

  it('stageFundStateRestoreAsync validates each staged file once and rejects corrupted or unlinked files during staging', async (t) => {
    const { fixtureDataDir, fixturePaths } = makeMultiFundFixture(t);
    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-21T02:00:00Z') });
    assert.equal(created.success, true, created.error);

    // 1. Verify each staged file is validated once (no duplicate checkPersistedPayloadsAsync readFile)
    const stagedOpenReads = [];
    const stagedReadFiles = [];
    const origOpen = fs.promises.open;
    const openMock = t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const handle = await origOpen.call(fs.promises, file, ...args);
      const origHandleReadFile = handle.readFile;
      handle.readFile = async (...readArgs) => {
        if (String(file).includes('.restore-')) stagedOpenReads.push(String(file));
        return origHandleReadFile.apply(handle, readArgs);
      };
      return handle;
    });
    const origReadFile = fs.promises.readFile;
    const readFileMock = t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
      if (String(file).includes('.restore-')) stagedReadFiles.push(String(file));
      return origReadFile.call(fs.promises, file, ...args);
    });

    const restored = await restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.equal(stagedOpenReads.length, 4, 'each staged target file is opened and read once');
    assert.equal(new Set(stagedOpenReads).size, 4, 'no staged target file is validated twice');
    assert.equal(stagedReadFiles.length, 0, 'checkPersistedPayloadsAsync does not re-read staged files');
    openMock.mock.restore();
    readFileMock.mock.restore();

    // 2. Verify a file corrupted during staging is still rejected before apply
    const liveLedger = path.join(fixtureDataDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json');
    const liveBefore = fs.readFileSync(liveLedger, 'utf8');
    const origCopy = fs.promises.copyFile;
    const corruptCopyMock = t.mock.method(fs.promises, 'copyFile', async (source, target, ...args) => {
      await origCopy.call(fs.promises, source, target, ...args);
      if (path.basename(String(target)) === 'fill-ledger.json') {
        await fs.promises.writeFile(target, '{corrupted during staging');
      }
    });
    const corruptedResult = await restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    corruptCopyMock.mock.restore();
    assert.equal(corruptedResult.success, false);
    assert.match(corruptedResult.error, /staging failed.*corrupted or unreadable/i);
    assert.equal(fs.readFileSync(liveLedger, 'utf8'), liveBefore, 'live ledger untouched on staging corruption');

    // 3. Verify a file unlinked during staging is still rejected before apply
    const unlinkCopyMock = t.mock.method(fs.promises, 'copyFile', async (source, target, ...args) => {
      await origCopy.call(fs.promises, source, target, ...args);
      if (path.basename(String(target)) === 'regime-state.json') {
        await fs.promises.unlink(target);
      }
    });
    const unlinkedResult = await restoreFundStateBackupAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    unlinkCopyMock.mock.restore();
    assert.equal(unlinkedResult.success, false);
    assert.match(unlinkedResult.error, /staging failed.*incomplete/i);
    assert.equal(fs.readFileSync(liveLedger, 'utf8'), liveBefore, 'live ledger untouched on staged file unlink');
  });

  it('re-verifies parent directories via lstat on every file check so a mid-validation parent symlink swap is rejected', async (t) => {
    const { dir, fixtureDataDir, fixturePaths } = makeMultiFundFixture(t);
    const created = await createFundStateBackupAsync({ paths: fixturePaths, now: new Date('2026-10-21T03:00:00Z') });
    assert.equal(created.success, true, created.error);

    const snapshotDir = path.join(fixtureDataDir, 'backups', 'fund-state', created.snapshotId);
    const pairDir = path.join(snapshotDir, 'coinbase', 'BTC-USDC');
    const relocatedPairDir = path.join(dir, 'relocated-pair');

    let swapped = false;
    const origOpen = fs.promises.open;
    const openMock = t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const handle = await origOpen.call(fs.promises, file, ...args);
      if (!swapped && String(file).startsWith(pairDir + path.sep)) {
        swapped = true;
        fs.renameSync(pairDir, relocatedPairDir);
        fs.symlinkSync(relocatedPairDir, pairDir);
      }
      return handle;
    });

    const preview = await inspectFundStateSnapshotDiffAsync(created.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    openMock.mock.restore();
    assert.equal(swapped, true);
    assert.equal(preview.success, true);
    assert.equal(preview.restorable, false);
    assert.equal(preview.blocked?.code, 'snapshot-invalid');
    assert.match(preview.blocked?.error || '', /symlinks are not supported/i);
  });
});

describe('lightweight manifest-driven backup listing', () => {
  const ACCOUNTING_FILES = new Set([
    'fill-ledger.json',
    'regime-state.json',
    'state.json',
    'dry-run-state.json',
    'manual-trades.json',
    'placement-intents.json',
  ]);

  const makeLightweightFixture = (t, { pairs = ['BTC-USDC', 'ETH-USDC'] } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-lightweight-list-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixtureDataDir = path.join(dir, 'data');
    const fixtureBaseConfig = path.join(dir, 'config.json');
    const fixturePaths = { dataDir: fixtureDataDir, baseConfigFile: fixtureBaseConfig };
    const pairMap = Object.fromEntries(pairs.map((pair) => [pair, { productId: pair }]));
    writeJson(fixtureBaseConfig, { exchanges: { coinbase: { pairs: pairMap } } });
    for (const pair of pairs) {
      const liveDir = path.join(fixtureDataDir, 'coinbase', pair);
      writeJson(path.join(liveDir, 'fill-ledger.json'), [
        {
          tradeId: `tr-${pair}`,
          orderId: `ord-${pair}`,
          side: 'buy',
          price: 65000,
          size: 0.01,
          quoteAmount: 650,
          fee: 0.5,
          netFee: 0.5,
          timestamp: 1760000000000,
        },
      ]);
      writeJson(path.join(liveDir, 'regime-state.json'), { position: { totalAsset: 0.01 }, regime: { mode: 'HARVEST' } });
      writeJson(path.join(liveDir, 'state.json'), { lastCheck: 1760000000000 });
      writeJson(path.join(liveDir, 'dry-run-state.json'), { position: { totalAsset: 0 } });
      writeJson(path.join(liveDir, 'manual-trades.json'), { trades: [] });
      writeJson(path.join(liveDir, 'placement-intents.json'), { version: 1, intents: [] });
    }
    return { fixtureDataDir, fixturePaths, snapshotsDir: path.join(fixtureDataDir, 'backups', 'fund-state') };
  };

  it('cold lightweight listing reads zero fund accounting files and warm listing avoids per-fund lstat fan-out', async (t) => {
    const { fixturePaths, snapshotsDir } = makeLightweightFixture(t);
    const created = [];
    for (let day = 1; day <= 4; day++) {
      const snap = await createFundStateBackupAsync({
        paths: fixturePaths,
        now: new Date(`2026-10-0${day}T00:00:00.000Z`),
        maxBackups: 10,
      });
      assert.equal(snap.success, true, snap.error);
      created.push(snap);
    }

    // Bump manifest mtimes so the lightweight cache misses and executes the cold path.
    const bumped = new Date(Date.now() + 2000);
    for (const snap of created) {
      const manifestPath = path.join(snapshotsDir, snap.snapshotId, 'fund-state-manifest.json');
      fs.utimesSync(manifestPath, bumped, bumped);
    }

    const openedFiles = [];
    const readFiles = [];
    const lstatTargets = [];
    const statTargets = [];
    const origOpen = fs.promises.open;
    const origReadFile = fs.promises.readFile;
    const origLstat = fs.promises.lstat;
    const origStat = fs.promises.stat;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      openedFiles.push(String(file));
      return origOpen.call(fs.promises, file, ...args);
    });
    t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
      readFiles.push(String(file));
      return origReadFile.call(fs.promises, file, ...args);
    });
    t.mock.method(fs.promises, 'lstat', async (target, ...args) => {
      lstatTargets.push(String(target));
      return origLstat.call(fs.promises, target, ...args);
    });
    t.mock.method(fs.promises, 'stat', async (target, ...args) => {
      statTargets.push(String(target));
      return origStat.call(fs.promises, target, ...args);
    });

    const coldListed = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(coldListed.length, created.length);
    assert.equal(
      openedFiles.some((f) => ACCOUNTING_FILES.has(path.basename(f))),
      false,
      `cold lightweight listing must not open fund accounting files (opened: ${openedFiles.join(', ')})`,
    );
    assert.equal(
      readFiles.some((f) => ACCOUNTING_FILES.has(path.basename(f))),
      false,
      'cold lightweight listing must not readFile fund accounting files',
    );
    assert.equal(statTargets.length, 0, 'cold lightweight listing must use lstat rather than recursive stat walks');

    // Warm lightweight listing must issue at most 2 lstat calls per snapshot (dir + manifest) and 0 opens/reads.
    openedFiles.length = 0;
    readFiles.length = 0;
    lstatTargets.length = 0;
    statTargets.length = 0;

    const warmListed = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.deepEqual(warmListed, coldListed);
    assert.equal(openedFiles.length, 0, 'warm lightweight listing must not open any files');
    assert.equal(readFiles.length, 0, 'warm lightweight listing must not read any files');
    assert.equal(statTargets.length, 0, 'warm lightweight listing must not call stat');
    assert.equal(lstatTargets.length, created.length * 2, 'warm lightweight listing must issue exactly 2 lstat calls per snapshot');
    assert.equal(
      lstatTargets.some((target) => ACCOUNTING_FILES.has(path.basename(target))),
      false,
      'warm lightweight listing must not lstat per-fund accounting files',
    );

    // Response shape, ordering, and sizeBytes must match deep listing for healthy snapshots,
    // differing only in verificationStatus ('manifest-only' vs 'verified').
    t.mock.restoreAll();
    const deepListed = await listFundStateBackupsAsync({ paths: fixturePaths });
    assert.equal(warmListed.every((entry) => entry.verificationStatus === 'manifest-only'), true);
    assert.equal(deepListed.every((entry) => entry.verificationStatus === 'verified'), true);
    assert.deepEqual(
      warmListed.map(({ verificationStatus: _v, ...rest }) => rest),
      deepListed.map(({ verificationStatus: _v, ...rest }) => rest),
    );
  });

  it('marks snapshots invalid in lightweight listings after a rejected preview, preserves 2-lstat warm caching, clears after repair, and drops missing-file snapshots', async (t) => {
    const { fixturePaths, snapshotsDir } = makeLightweightFixture(t, { pairs: ['BTC-USDC'] });
    const older = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-01T00:00:00.000Z'),
      maxBackups: 10,
    });
    const newer = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-02T00:00:00.000Z'),
      maxBackups: 10,
    });
    assert.equal(older.success, true, older.error);
    assert.equal(newer.success, true, newer.error);

    // Initial lightweight listing reports manifest-only status on both snapshots.
    const initial = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.deepEqual(
      initial.map((e) => ({ id: e.snapshotId, status: e.verificationStatus })),
      [
        { id: newer.snapshotId, status: 'manifest-only' },
        { id: older.snapshotId, status: 'manifest-only' },
      ],
    );

    // Corrupt newer snapshot's fill-ledger.json in place without changing manifest/dir metadata.
    const newerLedger = path.join(snapshotsDir, newer.snapshotId, 'coinbase', 'BTC-USDC', 'fill-ledger.json');
    const originalLedger = fs.readFileSync(newerLedger, 'utf8');
    fs.writeFileSync(newerLedger, '{corrupt ledger');

    // Strict preview fails closed and records invalid evidence for newer.
    const failedPreview = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(failedPreview.success, true);
    assert.equal(failedPreview.restorable, false);
    assert.equal(failedPreview.blocked?.code, 'snapshot-invalid');

    // Refreshing lightweight listing reflects the known invalid preview on newer without affecting older.
    const afterFailedPreview = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    const newerEntry = afterFailedPreview.find((e) => e.snapshotId === newer.snapshotId);
    const olderEntry = afterFailedPreview.find((e) => e.snapshotId === older.snapshotId);
    assert.equal(newerEntry?.verificationStatus, 'invalid');
    assert.match(newerEntry?.verificationError || '', /incomplete or invalid|not restorable/i);
    assert.equal(typeof newerEntry?.verifiedAt, 'string');
    assert.equal(olderEntry?.verificationStatus, 'manifest-only');
    assert.equal(olderEntry?.verificationError, undefined);

    // Subsequent warm refresh stays cheap (2 lstat per snapshot, 0 opens/reads) and keeps invalid status.
    const openedFiles = [];
    const readFiles = [];
    const lstatTargets = [];
    const origOpen = fs.promises.open;
    const origReadFile = fs.promises.readFile;
    const origLstat = fs.promises.lstat;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      openedFiles.push(String(file));
      return origOpen.call(fs.promises, file, ...args);
    });
    t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
      readFiles.push(String(file));
      return origReadFile.call(fs.promises, file, ...args);
    });
    t.mock.method(fs.promises, 'lstat', async (target, ...args) => {
      lstatTargets.push(String(target));
      return origLstat.call(fs.promises, target, ...args);
    });
    const warmAfterFailedPreview = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(warmAfterFailedPreview.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'invalid');
    assert.equal(openedFiles.length, 0);
    assert.equal(readFiles.length, 0);
    assert.equal(lstatTargets.length, 4);
    t.mock.restoreAll();

    // Repairing the file and re-running strict preview clears the invalid evidence.
    fs.writeFileSync(newerLedger, originalLedger);
    const repairedPreview = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(repairedPreview.success, true);
    assert.equal(repairedPreview.restorable, true);
    assert.equal(repairedPreview.blocked, null);

    const afterRepair = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(afterRepair.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'manifest-only');
    assert.equal(afterRepair.find((e) => e.snapshotId === newer.snapshotId)?.verificationError, undefined);

    // Deleting a nested accounting file while warm-cached, then rejecting via preview, drops it on refresh.
    fs.unlinkSync(newerLedger);
    const missingPreview = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(missingPreview.success, true);
    assert.equal(missingPreview.restorable, false);
    assert.equal(missingPreview.blocked?.code, 'snapshot-invalid');

    const afterMissing = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.deepEqual(afterMissing.map((e) => e.snapshotId), [older.snapshotId]);
  });

  it('deduplicates concurrent cold lightweight listing requests and bounds snapshot concurrency', async (t) => {
    const { fixturePaths, snapshotsDir } = makeLightweightFixture(t, { pairs: ['BTC-USDC'] });
    const ids = [];
    for (let day = 1; day <= 6; day++) {
      const snap = await createFundStateBackupAsync({
        paths: fixturePaths,
        now: new Date(`2026-10-0${day}T00:00:00.000Z`),
        maxBackups: 10,
      });
      assert.equal(snap.success, true, snap.error);
      ids.push(snap.snapshotId);
    }

    const bumped = new Date(Date.now() + 2000);
    for (const id of ids) {
      const manifestPath = path.join(snapshotsDir, id, 'fund-state-manifest.json');
      fs.utimesSync(manifestPath, bumped, bumped);
    }

    const manifestOpens = new Map();
    let activeOpens = 0;
    let maxConcurrentOpens = 0;
    const origOpen = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, ...args) => {
      const target = String(file);
      assert.equal(ACCOUNTING_FILES.has(path.basename(target)), false, `must not open accounting file ${target}`);
      if (path.basename(target) === 'fund-state-manifest.json') {
        manifestOpens.set(target, (manifestOpens.get(target) ?? 0) + 1);
        activeOpens++;
        maxConcurrentOpens = Math.max(maxConcurrentOpens, activeOpens);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      try {
        return await origOpen.call(fs.promises, file, ...args);
      } finally {
        if (path.basename(target) === 'fund-state-manifest.json') activeOpens--;
      }
    });

    const [a, b, c] = await Promise.all([
      listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true }),
      listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true }),
      listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true }),
    ]);

    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
    assert.equal(a.length, ids.length);
    assert.equal(manifestOpens.size, ids.length);
    for (const [file, count] of manifestOpens.entries()) {
      assert.equal(count, 1, `concurrent cold lightweight listing should read ${file} only once`);
    }
    assert.ok(
      maxConcurrentOpens > 1 && maxConcurrentOpens <= 4,
      `expected bounded snapshot concurrency 2..4 (got ${maxConcurrentOpens})`,
    );
  });

  it('rejects symlinked or malformed manifests without negative caching and evicts disappeared snapshots', async (t) => {
    const { fixturePaths, snapshotsDir } = makeLightweightFixture(t, { pairs: ['BTC-USDC'] });
    const snap = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-10T00:00:00.000Z'),
      maxBackups: 10,
    });
    assert.equal(snap.success, true, snap.error);
    const snapDir = path.join(snapshotsDir, snap.snapshotId);
    const manifestPath = path.join(snapDir, 'fund-state-manifest.json');
    const originalManifest = fs.readFileSync(manifestPath, 'utf8');

    // Malformed manifest is rejected and never negatively cached.
    fs.writeFileSync(manifestPath, '{bad json');
    assert.deepEqual(await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true }), []);

    // Repairing the manifest makes the snapshot appear immediately on the next listing.
    fs.writeFileSync(manifestPath, originalManifest);
    const repaired = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.deepEqual(repaired.map((e) => e.snapshotId), [snap.snapshotId]);

    // Replacing manifest with a symlink is rejected via lstat / O_NOFOLLOW.
    const externalManifest = path.join(path.dirname(snapshotsDir), 'external-manifest.json');
    fs.writeFileSync(externalManifest, originalManifest);
    fs.unlinkSync(manifestPath);
    fs.symlinkSync(externalManifest, manifestPath);
    assert.deepEqual(await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true }), []);

    // Restoring a regular manifest file makes it visible again, then removing the directory evicts it.
    fs.unlinkSync(manifestPath);
    fs.writeFileSync(manifestPath, originalManifest);
    assert.equal((await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true })).length, 1);

    // Replacing an intermediate pair directory with a symlink is rejected without following it.
    const pairDir = path.join(snapDir, 'coinbase', 'BTC-USDC');
    const externalPairDir = path.join(path.dirname(snapshotsDir), 'external-pair-dir');
    fs.cpSync(pairDir, externalPairDir, { recursive: true });
    fs.rmSync(pairDir, { recursive: true, force: true });
    fs.symlinkSync(externalPairDir, pairDir);
    assert.deepEqual(await listFundStateBackupsAsync({ paths: fixturePaths, cached: false, lightweight: true }), []);

    // Replacing the exchange directory with a symlink is also rejected.
    fs.unlinkSync(pairDir);
    fs.cpSync(externalPairDir, pairDir, { recursive: true });
    const exchangeDir = path.join(snapDir, 'coinbase');
    const externalExchangeDir = path.join(path.dirname(snapshotsDir), 'external-exchange-dir');
    fs.cpSync(exchangeDir, externalExchangeDir, { recursive: true });
    fs.rmSync(exchangeDir, { recursive: true, force: true });
    fs.symlinkSync(externalExchangeDir, exchangeDir);
    assert.deepEqual(await listFundStateBackupsAsync({ paths: fixturePaths, cached: false, lightweight: true }), []);

    // Restoring regular directories makes it visible again, then removing the directory evicts it.
    fs.unlinkSync(exchangeDir);
    fs.cpSync(externalExchangeDir, exchangeDir, { recursive: true });
    assert.equal((await listFundStateBackupsAsync({ paths: fixturePaths, cached: false, lightweight: true })).length, 1);

    fs.rmSync(snapDir, { recursive: true, force: true });
    assert.deepEqual(await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true }), []);
  });

  it('preserves strict deep validation for prune, newest lookup, preview, preconditions, and restore after warm lightweight cache hit', async (t) => {
    const { fixturePaths, snapshotsDir } = makeLightweightFixture(t, { pairs: ['BTC-USDC'] });
    const older = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-01T00:00:00.000Z'),
      maxBackups: 10,
    });
    const newer = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-02T00:00:00.000Z'),
      maxBackups: 10,
    });
    assert.equal(older.success, true, older.error);
    assert.equal(newer.success, true, newer.error);

    // Warm lightweight cache while both snapshots are healthy.
    const warm = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.deepEqual(warm.map((e) => e.snapshotId), [newer.snapshotId, older.snapshotId]);

    // Corrupt newer snapshot's fill-ledger.json in place without altering directory or manifest metadata.
    const newerLedger = path.join(snapshotsDir, newer.snapshotId, 'coinbase', 'BTC-USDC', 'fill-ledger.json');
    fs.writeFileSync(newerLedger, '{corrupt ledger');

    // Warm lightweight listing intentionally keeps using base-key metadata (manifest/dir unchanged).
    const warmAfterCorrupt = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.deepEqual(warmAfterCorrupt.map((e) => e.snapshotId), [newer.snapshotId, older.snapshotId]);

    // All deep validation paths must still detect and block the corrupted snapshot.
    assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: fixturePaths }), { pruned: 0, remaining: 1 });
    assert.equal(fs.existsSync(path.join(snapshotsDir, older.snapshotId)), true);
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixturePaths }), Date.parse(older.createdAt));

    const preview = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(preview.success, true);
    assert.equal(preview.restorable, false);
    assert.equal(preview.blocked?.code, 'snapshot-invalid');

    const preconditions = await checkFundStateRestorePreconditionsAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(preconditions.ok, false);

    const restored = await restoreFundStateBackupAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(restored.success, false);
  });

  it('records invalid evidence from scheduler and prune deep validation and clears it once repaired', async (t) => {
    const { fixturePaths, snapshotsDir } = makeLightweightFixture(t, { pairs: ['BTC-USDC'] });
    const older = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-01T00:00:00.000Z'),
      maxBackups: 10,
    });
    const newer = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-02T00:00:00.000Z'),
      maxBackups: 10,
    });
    assert.equal(older.success, true, older.error);
    assert.equal(newer.success, true, newer.error);

    // Warm lightweight listing starts manifest-only.
    const initial = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(initial.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'manifest-only');

    // Corrupt newer snapshot's fill-ledger.json in place without changing manifest metadata.
    const newerLedger = path.join(snapshotsDir, newer.snapshotId, 'coinbase', 'BTC-USDC', 'fill-ledger.json');
    const originalLedger = fs.readFileSync(newerLedger, 'utf8');
    fs.writeFileSync(newerLedger, '{corrupt ledger');

    // Scheduler newest-backup lookup rejects newer and records invalid evidence.
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixturePaths }), Date.parse(older.createdAt));
    const afterScheduler = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    const afterSchedulerNewer = afterScheduler.find((e) => e.snapshotId === newer.snapshotId);
    assert.equal(afterSchedulerNewer?.verificationStatus, 'invalid');
    assert.match(afterSchedulerNewer?.verificationError || '', /fill-ledger\.json/i);

    // Repairing the snapshot and running prune/deep validation clears the invalid evidence.
    fs.writeFileSync(newerLedger, originalLedger);
    assert.deepEqual(await pruneFundStateBackupsAsync(10, { paths: fixturePaths }), { pruned: 0, remaining: 2 });
    const afterRepairPrune = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(afterRepairPrune.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'manifest-only');

    // Corrupting again and running prune deep listing also records invalid evidence.
    fs.writeFileSync(newerLedger, '{corrupt ledger');
    assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: fixturePaths }), { pruned: 0, remaining: 1 });
    const afterPruneCorrupt = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    const afterPruneNewer = afterPruneCorrupt.find((e) => e.snapshotId === newer.snapshotId);
    assert.equal(afterPruneNewer?.verificationStatus, 'invalid');
    assert.match(afterPruneNewer?.verificationError || '', /fill-ledger\.json/i);

    // If rm fails mid-prune after damaging a snapshot, revalidation records invalid evidence.
    fs.writeFileSync(newerLedger, originalLedger);
    const olderDir = path.join(snapshotsDir, older.snapshotId);
    const olderLedger = path.join(olderDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json');
    const origRm = fs.promises.rm;
    t.mock.method(fs.promises, 'rm', async (target, ...args) => {
      if (String(target) === olderDir) {
        fs.writeFileSync(olderLedger, '{damaged by failed rm');
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      return origRm.call(fs.promises, target, ...args);
    });
    assert.deepEqual(await pruneFundStateBackupsAsync(1, { paths: fixturePaths }), { pruned: 0, remaining: 1 });
    const afterFailedRm = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    const afterFailedRmOlder = afterFailedRm.find((e) => e.snapshotId === older.snapshotId);
    assert.equal(afterFailedRmOlder?.verificationStatus, 'invalid');
    assert.match(afterFailedRmOlder?.verificationError || '', /fill-ledger\.json/i);
  });

  it('preserves snapshot-wide and sibling invalid evidence when previewing a healthy fund in a multi-fund snapshot while keeping scoped recovery available', async (t) => {
    const { fixturePaths, snapshotsDir } = makeLightweightFixture(t, { pairs: ['BTC-USDC', 'ETH-USDC'] });
    const older = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-01T00:00:00.000Z'),
      maxBackups: 10,
    });
    const newer = await createFundStateBackupAsync({
      paths: fixturePaths,
      now: new Date('2026-10-02T00:00:00.000Z'),
      maxBackups: 10,
    });
    assert.equal(older.success, true, older.error);
    assert.equal(newer.success, true, newer.error);

    // Corrupt sibling ETH-USDC in newer without touching BTC-USDC or manifest metadata.
    const newerEthLedger = path.join(snapshotsDir, newer.snapshotId, 'coinbase', 'ETH-USDC', 'fill-ledger.json');
    const originalEthLedger = fs.readFileSync(newerEthLedger, 'utf8');
    fs.writeFileSync(newerEthLedger, '{corrupt sibling ledger');

    // Scheduler rejects newer and records snapshot-wide invalid evidence.
    assert.equal(await getNewestFundStateBackupTimeAsync({ paths: fixturePaths }), Date.parse(older.createdAt));
    const afterScheduler = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    const afterSchedulerNewer = afterScheduler.find((e) => e.snapshotId === newer.snapshotId);
    assert.equal(afterSchedulerNewer?.verificationStatus, 'invalid');
    assert.match(afterSchedulerNewer?.verificationError || '', /ETH-USDC\/fill-ledger\.json/i);

    // Previewing the healthy selected fund BTC-USDC succeeds (scoped recovery remains available)
    // and reports snapshotVerificationStatus === 'invalid' without clearing snapshot-wide invalid evidence.
    const healthyPreview = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(healthyPreview.success, true);
    assert.equal(healthyPreview.restorable, true);
    assert.equal(healthyPreview.blocked, null);
    assert.equal(healthyPreview.snapshotVerificationStatus, 'invalid');

    const healthyPreconditions = await checkFundStateRestorePreconditionsAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(healthyPreconditions.ok, true);

    const healthyRestore = await restoreFundStateBackupAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(healthyRestore.success, true, healthyRestore.error);

    const afterHealthyPreview = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    const afterHealthyNewer = afterHealthyPreview.find((e) => e.snapshotId === newer.snapshotId);
    assert.equal(afterHealthyNewer?.verificationStatus, 'invalid');
    assert.match(afterHealthyNewer?.verificationError || '', /ETH-USDC\/fill-ledger\.json/i);

    // Previewing the malformed sibling ETH-USDC still fails closed.
    const failedSiblingPreview = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'ETH-USDC', { paths: fixturePaths });
    assert.equal(failedSiblingPreview.success, true);
    assert.equal(failedSiblingPreview.restorable, false);
    assert.equal(failedSiblingPreview.blocked?.code, 'snapshot-invalid');
    assert.equal(failedSiblingPreview.snapshotVerificationStatus, 'invalid');

    // Repairing ETH-USDC and running a single-fund preview does not clear scheduler's snapshot-wide
    // invalid evidence until full-snapshot validation verifies the whole snapshot.
    fs.writeFileSync(newerEthLedger, originalEthLedger);
    const repairedEthPreview = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'ETH-USDC', { paths: fixturePaths });
    assert.equal(repairedEthPreview.success, true);
    assert.equal(repairedEthPreview.restorable, true);
    assert.equal(repairedEthPreview.snapshotVerificationStatus, 'invalid');

    const beforeFullVerify = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(beforeFullVerify.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'invalid');

    // Full-snapshot deep validation clears the snapshot-wide invalid evidence.
    assert.deepEqual(await pruneFundStateBackupsAsync(10, { paths: fixturePaths }), { pruned: 0, remaining: 2 });
    const afterFullVerify = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(afterFullVerify.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'manifest-only');

    // Fund-scoped failure path (without scheduler): corrupting ETH-USDC and failing its preview
    // marks the snapshot invalid; previewing healthy BTC-USDC preserves that invalid evidence;
    // repairing and re-previewing ETH-USDC clears it.
    fs.writeFileSync(newerEthLedger, '{corrupt sibling ledger again');
    const scopedFail = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'ETH-USDC', { paths: fixturePaths });
    assert.equal(scopedFail.restorable, false);
    assert.equal(scopedFail.blocked?.code, 'snapshot-invalid');

    const scopedHealthy = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'BTC-USDC', { paths: fixturePaths });
    assert.equal(scopedHealthy.restorable, true);
    assert.equal(scopedHealthy.snapshotVerificationStatus, 'invalid');
    const stillInvalid = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(stillInvalid.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'invalid');

    fs.writeFileSync(newerEthLedger, originalEthLedger);
    const scopedRepaired = await inspectFundStateSnapshotDiffAsync(newer.snapshotId, 'coinbase', 'ETH-USDC', { paths: fixturePaths });
    assert.equal(scopedRepaired.restorable, true);
    assert.equal(scopedRepaired.snapshotVerificationStatus, 'manifest-only');
    const clearedAfterSiblingRepair = await listFundStateBackupsAsync({ paths: fixturePaths, cached: true, lightweight: true });
    assert.equal(clearedAfterSiblingRepair.find((e) => e.snapshotId === newer.snapshotId)?.verificationStatus, 'manifest-only');
  });
});
