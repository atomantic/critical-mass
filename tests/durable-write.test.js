const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWriteSync, atomicWrite, fsyncFile, fsyncFileAsync } = require('../src/storage/durable-write');
const { fsyncDirAsync } = require('../src/storage/fsync-dir');

const fixture = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'durable-write-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const unsupportedDirectorySync = (t, code) => {
  const sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd) => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('unsupported directory flush'), { code });
    return sync(fd);
  });
};

test('config save flushes bytes before publication and directory afterward with owner-only mode', (t) => {
  const file = path.join(fixture(t), 'config.json');
  fs.writeFileSync(file, '{}', { mode: 0o640 });
  const operations = [];
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  t.mock.method(fs, 'fsyncSync', (fd) => {
    operations.push(fs.fstatSync(fd).isDirectory() ? 'directory-fsync' : 'file-fsync');
    return sync(fd);
  });
  t.mock.method(fs, 'renameSync', (...args) => { operations.push('rename'); return rename(...args); });
  require('../src/config/config-utils').writeUserConfigFile({ saved: true }, file);
  assert.deepEqual(operations, ['file-fsync', 'rename', 'directory-fsync']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { saved: true });
});

test('new files default to owner-only permissions', (t) => {
  const file = path.join(fixture(t), 'new');
  atomicWriteSync(file, Buffer.from('bytes'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fsyncFile(file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'bytes');
});

test('preserveMode retains zero permissions and permissions masked by the current umask', (t) => {
  const file = path.join(fixture(t), 'restricted');
  fs.writeFileSync(file, 'old');
  const umask = process.umask(0o077);
  try { atomicWriteSync(path.join(path.dirname(file), 'new'), 'new', { preserveMode: true, mode: 0o640 }); }
  finally { process.umask(umask); }
  assert.equal(fs.statSync(path.join(path.dirname(file), 'new')).mode & 0o777, 0o640);
  for (const mode of [0, 0o640]) {
    fs.chmodSync(file, mode);
    const umask = process.umask(0o077);
    try { atomicWriteSync(file, 'new', { preserveMode: true }); }
    finally { process.umask(umask); }
    assert.equal(fs.statSync(file).mode & 0o777, mode);
  }
});

test('exclusive publication refuses an existing file and removes only its temporary inode', (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'journal');
  atomicWriteSync(file, 'first', { exclusive: true });
  assert.throws(() => atomicWriteSync(file, 'second', { exclusive: true }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'first');
  assert.deepEqual(fs.readdirSync(dir), ['journal']);
});

for (const operation of ['writeFileSync', 'fsyncSync', 'renameSync', 'linkSync']) {
  test(`${operation} failure preserves previous bytes and removes the temporary file`, (t) => {
    const dir = fixture(t);
    const file = path.join(dir, 'target');
    fs.writeFileSync(file, 'old');
    const failure = Object.assign(new Error(`injected ${operation}`), { code: 'EIO' });
    t.mock.method(fs, operation, () => { throw failure; });
    assert.throws(() => atomicWriteSync(file, 'new', { exclusive: operation === 'linkSync' }), failure);
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(dir), ['target']);
  });
}

test('real directory flush failures propagate after publication without leaking temporary files', (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'target');
  unsupportedDirectorySync(t, 'EIO');
  assert.throws(() => atomicWriteSync(file, 'published'), { code: 'EIO' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'published');
  assert.deepEqual(fs.readdirSync(dir), ['target']);
});

for (const code of ['EINVAL', 'EPERM']) {
  test(`DCA import commits its targets and removes its journal with directory fsync ${code}`, (t) => {
    const dir = fixture(t);
    const fundPaths = require('../src/config/fund-paths');
    const txn = require('../src/dca-legacy/dca-conversion-transaction');
    unsupportedDirectorySync(t, code);
    t.mock.method(fundPaths, 'getExchangeDataDir', () => dir);
    const fundDir = path.join(dir, 'AAA-USD');
    fs.mkdirSync(fundDir);
    {
      const result = txn.runDcaImportTransaction({
        exchange: 'synthetic', pair: 'AAA-USD', kind: 'convert', sourceOrders: [],
        stage: () => {
          const stageDir = fundPaths.resolveFundDataDir('synthetic', 'AAA-USD');
          fs.writeFileSync(path.join(stageDir, 'fill-ledger.json'), '[]');
          fs.writeFileSync(path.join(stageDir, 'state.json'), '{"orders":[]}');
          fs.writeFileSync(path.join(stageDir, 'regime-state.json'), '{"position":{"celestialBodies":[]}}');
          return 'imported';
        },
      });
      assert.equal(result, 'imported');
    }
    assert.equal(fs.existsSync(path.join(fundDir, txn.JOURNAL_FILENAME)), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fundDir, 'state.json'))), { orders: [] });
  });
}

test('restore preserves staged permissions for a new destination under a stricter umask', async (t) => {
  const root = fixture(t);
  const dataDir = path.join(root, 'data');
  const stageDir = path.join(root, 'stage');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(stageDir);
  const source = path.join(stageDir, 'new.json');
  fs.writeFileSync(source, '{"restored":true}');
  fs.chmodSync(source, 0o640);
  const { applyStagedFilesAsync } = require('../src/backup/restore-apply');
  const mask = process.umask(0o077);
  try {
    // Characterize copyFileSync's original permission behavior independently.
    const copied = path.join(root, 'copy');
    fs.copyFileSync(source, copied);
    assert.equal(fs.statSync(copied).mode & 0o777, 0o640);
    assert.equal((await applyStagedFilesAsync({ dataDir, stageDir })).success, true);
  } finally {
    process.umask(mask);
  }
  assert.equal(fs.statSync(path.join(dataDir, 'new.json')).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(path.join(dataDir, 'new.json'), 'utf8'), '{"restored":true}');
});

test('atomicWrite flushes file bytes before rename and directory afterward with owner-only mode', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{}', { mode: 0o640 });
  const operations = [];
  const origOpen = fs.promises.open;
  const origRename = fs.promises.rename;
  t.mock.method(fs.promises, 'open', async (target, ...rest) => {
    const handle = await origOpen.call(fs.promises, target, ...rest);
    const origSync = handle.sync;
    handle.sync = async function () {
      const stat = await this.stat();
      operations.push(stat.isDirectory() ? 'directory-fsync' : 'file-fsync');
      return origSync.call(this);
    };
    return handle;
  });
  t.mock.method(fs.promises, 'rename', async (...args) => {
    operations.push('rename');
    return origRename.apply(fs.promises, args);
  });
  await atomicWrite(file, JSON.stringify({ saved: true }));
  assert.deepEqual(operations, ['file-fsync', 'rename', 'directory-fsync']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { saved: true });
});

test('atomicWrite preserveMode retains zero permissions and permissions masked by umask', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'restricted');
  fs.writeFileSync(file, 'old');
  const umask = process.umask(0o077);
  try {
    await atomicWrite(path.join(dir, 'new'), 'new', { preserveMode: true, mode: 0o640 });
  } finally {
    process.umask(umask);
  }
  assert.equal(fs.statSync(path.join(dir, 'new')).mode & 0o777, 0o640);
  for (const mode of [0, 0o640]) {
    fs.chmodSync(file, mode);
    const mask = process.umask(0o077);
    try {
      await atomicWrite(file, 'new', { preserveMode: true });
    } finally {
      process.umask(mask);
    }
    assert.equal(fs.statSync(file).mode & 0o777, mode);
  }
});

test('atomicWrite exclusive refuses an existing file and removes its temporary file', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'journal');
  await atomicWrite(file, 'first', { exclusive: true });
  await assert.rejects(() => atomicWrite(file, 'second', { exclusive: true }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'first');
  assert.deepEqual(fs.readdirSync(dir), ['journal']);
});

for (const operation of ['writeFile', 'sync', 'rename', 'link']) {
  test(`atomicWrite ${operation} failure preserves previous bytes and removes temporary file`, async (t) => {
    const dir = fixture(t);
    const file = path.join(dir, 'target');
    fs.writeFileSync(file, 'old');
    const failure = Object.assign(new Error(`injected ${operation}`), { code: 'EIO' });
    if (operation === 'sync' || operation === 'writeFile') {
      const origOpen = fs.promises.open;
      t.mock.method(fs.promises, 'open', async (...args) => {
        const handle = await origOpen.apply(fs.promises, args);
        handle[operation] = async () => { throw failure; };
        return handle;
      });
    } else {
      t.mock.method(fs.promises, operation, async () => { throw failure; });
    }
    await assert.rejects(
      () => atomicWrite(file, 'new', { exclusive: operation === 'link' }),
      (err) => err === failure
    );
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(dir), ['target']);
  });
}

test('fsyncFileAsync flushes an existing file and rejects on missing files', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'async-file');
  fs.writeFileSync(file, 'async-bytes');
  await fsyncFileAsync(file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'async-bytes');
  await assert.rejects(() => fsyncFileAsync(path.join(dir, 'missing')), { code: 'ENOENT' });
});

for (const code of ['EINVAL', 'EPERM']) {
  test(`fsyncDirAsync tolerates unsupported directory fsync ${code}`, async (t) => {
    const dir = fixture(t);
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args) => {
      const handle = await open.apply(fs.promises, args);
      handle.sync = async () => { throw Object.assign(new Error(`unsupported ${code}`), { code }); };
      return handle;
    });
    await assert.doesNotReject(() => fsyncDirAsync(dir));
  });
}

test('fsyncDirAsync propagates real directory flush errors unless ignoreAllErrors is set', async (t) => {
  const dir = fixture(t);
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open.apply(fs.promises, args);
    handle.sync = async () => { throw Object.assign(new Error('disk error'), { code: 'EIO' }); };
    return handle;
  });
  await assert.rejects(() => fsyncDirAsync(dir), { code: 'EIO' });
  await assert.doesNotReject(() => fsyncDirAsync(dir, { ignoreAllErrors: true }));
});

test('async FileHandle.sync still validates open handles under skip-fsync', async (t) => {
  const file = path.join(fixture(t), 'closed.txt');
  fs.writeFileSync(file, 'hello');
  const handle = await fs.promises.open(file, 'r');
  await handle.sync();
  await handle.close();
  await assert.rejects(() => handle.sync(), { code: 'EBADF' });
});

test('atomicWrite returns published fs.Stats matching the renamed file identity', async (t) => {
  const file = path.join(fixture(t), 'identity.json');
  const payload = JSON.stringify({ ok: true }, null, 2);
  const publishedStat = await atomicWrite(file, payload);
  const onDisk = fs.statSync(file);
  assert.equal(publishedStat.dev, onDisk.dev);
  assert.equal(publishedStat.ino, onDisk.ino);
  assert.equal(publishedStat.size, Buffer.byteLength(payload, 'utf8'));
  assert.equal(publishedStat.size, onDisk.size);
  assert.equal(publishedStat.mtimeMs, onDisk.mtimeMs);
});
