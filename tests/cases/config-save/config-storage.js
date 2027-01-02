// All files are synthetic; no engine, exchange, or live configuration is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const pathsModule = require('../../../src/config/paths');
const {
  initializeConfig, CONFIG_LOCK_DIR, withConfigWriteLock, loadConfig, mutateConfig, updateFundConfigAsync, invalidateConfigCache,
} = require('../../../src/config/config-utils');
const { CONFIG_FORMAT_KEY, CONFIG_FORMAT_VERSION } = require('../../../src/config/config-schema');
const { readStoredConfig, LEGACY_BASE_SNAPSHOT_FILENAME } = require('../../../src/config/config-reader');

const BASE = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', totalAllocation: 1000, regime: { maxDrawdownPercent: 50 } },
        'ETH-USDC': { productId: 'ETH-USDC', totalAllocation: 500 },
      },
    },
  },
  global: { schedulerInterval: 30000, updown: { priceSource: 'coinbase', extra: 1 } },
};

const fixture = (t, base = BASE) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-config-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const baseConfigFile = path.join(root, 'base.json');
  const userFile = path.join(dataDir, 'config.json');
  const snapshotFile = path.join(dataDir, LEGACY_BASE_SNAPSHOT_FILENAME);
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  write(baseConfigFile, base);
  const paths = { dataDir, baseConfigFile };
  const stored = () => readStoredConfig({ userConfigFile: userFile, baseConfigFile });
  return { root, dataDir, baseConfigFile, userFile, snapshotFile, write, read, paths, stored, base };
};

/** Point this process's live config readers and writers at a fixture. */
const useDataDir = (t, dataDir) => {
  const previous = pathsModule.DATA_DIR;
  pathsModule.DATA_DIR = dataDir;
  invalidateConfigCache();
  t.after(() => {
    pathsModule.DATA_DIR = previous;
    invalidateConfigCache();
  });
};

test('first start seeds the complete configuration, which later base edits never reach', (t) => {
  const f = fixture(t);
  assert.deepEqual(initializeConfig(f.paths), { source: 'seed' });
  assert.deepEqual(f.read(f.userFile), { [CONFIG_FORMAT_KEY]: CONFIG_FORMAT_VERSION, ...f.base });
  assert.equal(fs.statSync(f.userFile).mode & 0o777, 0o600);

  f.write(f.baseConfigFile, { exchanges: { coinbase: { pairs: { 'SOL-USDC': { productId: 'SOL-USDC' } } } } });
  const before = fs.readFileSync(f.userFile, 'utf8');
  assert.deepEqual(initializeConfig(f.paths), { source: 'complete' });
  assert.equal(fs.readFileSync(f.userFile, 'utf8'), before);
  assert.deepEqual(f.stored(), { config: f.base, source: 'complete' });
});

test('upgrade writes exactly the configuration the pre-#2534 startup would run, then retires the base snapshot', (t) => {
  const f = fixture(t);
  // The base has changed a default since the snapshot was recorded, which that
  // startup kept at its recorded value, and added a fund, which it adopted.
  f.write(f.snapshotFile, f.base);
  f.write(f.baseConfigFile, {
    ...f.base,
    exchanges: { coinbase: { pairs: { ...f.base.exchanges.coinbase.pairs, 'SOL-USDC': { productId: 'SOL-USDC' } } } },
    global: { schedulerInterval: 5000, updown: { priceSource: 'coinbase', extra: 1 } },
  });
  f.write(f.userFile, {
    exchanges: { coinbase: {
      deletedPairs: ['ETH-USDC'],
      pairs: { 'BTC-USDC': { regime: { maxCelestialBodies: 7 } } },
    } },
    global: { updown: { priceSource: 'cryptocom' } },
    replacedGlobalSections: ['updown'],
  });
  const expected = {
    exchanges: { coinbase: { pairs: {
      'BTC-USDC': { productId: 'BTC-USDC', totalAllocation: 1000, regime: { maxDrawdownPercent: 50, maxCelestialBodies: 7 } },
      'SOL-USDC': { productId: 'SOL-USDC' },
    } } },
    global: { schedulerInterval: 30000, updown: { priceSource: 'cryptocom' } },
  };
  assert.deepEqual(f.stored(), { config: expected, source: 'legacy' });
  // The complete file now holds the base's credentials too.
  fs.chmodSync(f.userFile, 0o644);

  assert.deepEqual(initializeConfig(f.paths), { source: 'legacy' });
  assert.deepEqual(f.read(f.userFile), { [CONFIG_FORMAT_KEY]: CONFIG_FORMAT_VERSION, ...expected });
  assert.equal(fs.statSync(f.userFile).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(f.snapshotFile), false);
  assert.deepEqual(f.stored(), { config: expected, source: 'complete' });
});

test('upgrade without an override keeps recorded values and adopts only new settings', (t) => {
  const f = fixture(t);
  f.write(f.snapshotFile, f.base);
  f.write(f.baseConfigFile, { ...f.base, global: { ...f.base.global, schedulerInterval: 5000, newSetting: true } });
  assert.deepEqual(initializeConfig(f.paths), { source: 'legacy' });
  assert.deepEqual(f.stored(), { config: { ...f.base, global: { ...f.base.global, newSetting: true } }, source: 'complete' });
  assert.equal(fs.existsSync(f.snapshotFile), false);
});

test('first start without any seed refuses instead of storing an empty configuration', (t) => {
  const f = fixture(t);
  fs.rmSync(f.baseConfigFile);
  assert.deepEqual(f.stored(), { config: {}, source: 'empty' });
  assert.throws(() => initializeConfig(f.paths), { code: 'ERR_CONFIG_SEED_MISSING' });
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
});

test('a seed stores neither its legacy tombstones nor its own format marker', (t) => {
  const f = fixture(t, {
    [CONFIG_FORMAT_KEY]: 1,
    exchanges: { coinbase: { ...BASE.exchanges.coinbase, deletedPairs: ['ETH-USDC'] } },
  });
  assert.deepEqual(initializeConfig(f.paths), { source: 'seed' });
  assert.deepEqual(f.read(f.userFile), {
    [CONFIG_FORMAT_KEY]: CONFIG_FORMAT_VERSION,
    exchanges: { coinbase: { pairs: { 'BTC-USDC': BASE.exchanges.coinbase.pairs['BTC-USDC'] } } },
  });
});

test('an existing file is never mistaken for an absent one', (t) => {
  const f = fixture(t);
  initializeConfig(f.paths);
  // An epoch timestamp is still a file; reseeding would adopt the new base.
  fs.utimesSync(f.userFile, new Date(0), new Date(0));
  f.write(f.baseConfigFile, {});
  assert.deepEqual(initializeConfig(f.paths), { source: 'complete' });
  assert.deepEqual(f.stored().config, f.base);
  // Only a missing file is absent: an unreadable one fails closed.
  fs.rmSync(f.userFile);
  fs.mkdirSync(f.userFile);
  assert.throws(() => initializeConfig(f.paths), { code: 'EISDIR', configFile: 'user config' });
  assert.equal(fs.statSync(f.userFile).isDirectory(), true);
});

test('upgrade without a recorded snapshot resolves against the current base', (t) => {
  const f = fixture(t);
  f.write(f.userFile, { global: { schedulerInterval: 15000 } });
  initializeConfig(f.paths);
  assert.deepEqual(f.stored().config, { ...f.base, global: { ...f.base.global, schedulerInterval: 15000 } });
});

test('legacy tombstones hide funds in flat and nested blocks and malformed lists hide nothing', (t) => {
  const f = fixture(t, { exchanges: {
    coinbase: { productId: 'BTC-USDC', enabled: true, schedulerInterval: 5 },
    gemini: { productId: 'BTCUSD' },
    cryptocom: { pairs: { BTC_USD: { productId: 'BTC_USD' } } },
  } });
  f.write(f.userFile, { exchanges: {
    coinbase: { deletedPairs: ['BTC-USDC'] },
    gemini: { deletedPairs: ['ETHUSD'] },
    cryptocom: { deletedPairs: 'BTC_USD' },
  } });
  assert.deepEqual(f.stored().config.exchanges, {
    coinbase: { schedulerInterval: 5, pairs: {} },
    gemini: { productId: 'BTCUSD' },
    cryptocom: { pairs: { BTC_USD: { productId: 'BTC_USD' } } },
  });
});

for (const [name, contents] of [
  ['corrupt user config', '{"secret":"DO_NOT_LOG",'],
  ['corrupt legacy base snapshot', '{"secret":"DO_NOT_LOG",'],
  ['non-object user config', '[]'],
  ['newer-format user config', '{"configFormat":3}'],
  ['user config with a misplaced format object', '{"configFormat":{"secret":"DO_NOT_LOG"}}'],
]) {
  test(`${name} fails closed without rewriting either file`, (t) => {
    const f = fixture(t);
    f.write(f.userFile, { dryRun: false });
    f.write(f.snapshotFile, f.base);
    fs.writeFileSync(name.includes('snapshot') ? f.snapshotFile : f.userFile, contents);
    const before = [f.userFile, f.snapshotFile].map(file => fs.readFileSync(file, 'utf8'));
    assert.throws(() => initializeConfig(f.paths), error => !error.stack.includes('DO_NOT_LOG') && Boolean(error.code));
    assert.deepEqual([f.userFile, f.snapshotFile].map(file => fs.readFileSync(file, 'utf8')), before);
    assert.equal(fs.existsSync(path.join(f.dataDir, CONFIG_LOCK_DIR)), false);
  });
}

test('an interrupted snapshot removal leaves a complete file and the next start finishes it', (t) => {
  const f = fixture(t);
  f.write(f.snapshotFile, f.base);
  f.write(f.userFile, { global: { schedulerInterval: 15000 } });
  const originalRm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (target, ...args) => {
    if (target === f.snapshotFile) throw new Error('injected removal failure');
    return originalRm(target, ...args);
  });
  assert.throws(() => initializeConfig(f.paths), /injected/);
  t.mock.restoreAll();
  const upgraded = f.stored();
  assert.equal(upgraded.source, 'complete');
  assert.equal(upgraded.config.global.schedulerInterval, 15000);
  assert.deepEqual(initializeConfig(f.paths), { source: 'complete' });
  assert.deepEqual(fs.readdirSync(f.dataDir), ['config.json']);
  assert.deepEqual(f.stored(), upgraded);
});

test('config writes never replace a corrupt or newer-format file', (t) => {
  const f = fixture(t);
  initializeConfig(f.paths);
  useDataDir(t, f.dataDir);
  for (const contents of ['{"secret":"DO_NOT_LOG",', '{"configFormat":3}']) {
    fs.writeFileSync(f.userFile, contents);
    assert.throws(() => mutateConfig(() => {}), (error) => !error.stack.includes('DO_NOT_LOG') && Boolean(error.code));
    assert.equal(fs.readFileSync(f.userFile, 'utf8'), contents);
  }
});

// Issue #1396: the read-modify-write must happen under the lock, or a stale
// read re-applies an old copy of another process's update and loses it.
test('updateFundConfigAsync reads data/config.json only while holding the write lock', async (t) => {
  const f = fixture(t);
  initializeConfig(f.paths);
  useDataDir(t, f.dataDir);
  loadConfig(); // a long-running writer has a warm cache
  const lock = path.join(f.dataDir, CONFIG_LOCK_DIR);
  const read = fs.readFileSync;
  const lockHeldAtRead = [];
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === f.userFile) lockHeldAtRead.push(fs.existsSync(lock));
    return read(file, ...args);
  });
  await updateFundConfigAsync('coinbase', 'BTC-USDC', { totalAllocation: 1234 });
  t.mock.restoreAll();
  assert.ok(lockHeldAtRead.length > 0, 'the write re-reads data/config.json');
  assert.deepEqual(lockHeldAtRead.filter(held => !held), [], 'every read holds the lock');
  assert.equal(f.stored().config.exchanges.coinbase.pairs['BTC-USDC'].totalAllocation, 1234);
});

test('a live lock is never stolen, whatever its age', (t) => {
  const f = fixture(t);
  const lock = path.join(f.dataDir, CONFIG_LOCK_DIR);
  const owner = path.join(lock, `${process.pid}-${randomUUID()}`);
  fs.mkdirSync(lock);
  fs.writeFileSync(owner, '{}');
  const old = new Date(0);
  fs.utimesSync(lock, old, old);
  assert.throws(() => withConfigWriteLock(f.dataDir, () => assert.fail('must not run'), 0), new RegExp(`lock busy.*owner pid ${process.pid}`));
  assert.equal(fs.existsSync(owner), true);
});

// #2532: a save SIGKILLed while holding the lock used to block every later
// config write until an operator removed the directory or did a cold restart.
test('a lock left by a killed writer is reclaimed by the next config write', async (t) => {
  const f = fixture(t);
  const lock = path.join(f.dataDir, CONFIG_LOCK_DIR);
  const script = `
    const { withConfigWriteLock } = require(${JSON.stringify(require.resolve('../../../src/config/config-utils'))});
    withConfigWriteLock(process.argv[1], () => {
      require('fs').writeSync(1, 'held');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); // killed while holding the lock
    });
  `;
  const child = spawn(process.execPath, ['-e', script, f.dataDir], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  t.after(() => { child.kill('SIGKILL'); });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  assert.equal(fs.readdirSync(lock).length, 1, 'the child holds the lock');
  child.kill('SIGKILL');
  await closed;

  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(withConfigWriteLock(f.dataDir, () => 'saved', 0), 'saved');
  assert.match(warn.mock.calls[0].arguments[0], new RegExp(`Reclaimed config write lock .* from dead pid ${child.pid}`));
  assert.equal(fs.existsSync(lock), false);
});

test('a pre-upgrade empty lock directory is honored briefly, then reclaimed', (t) => {
  const f = fixture(t);
  const lock = path.join(f.dataDir, CONFIG_LOCK_DIR);
  fs.mkdirSync(lock);
  assert.throws(() => withConfigWriteLock(f.dataDir, () => assert.fail('must not run'), 0), /lock busy/);
  const old = new Date(0);
  fs.utimesSync(lock, old, old);
  assert.equal(withConfigWriteLock(f.dataDir, () => 'saved', 0), 'saved');
  assert.equal(fs.existsSync(lock), false);
});

const runChildren = (scripts) => Promise.all(scripts.map(([script, arg]) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['-e', script, JSON.stringify(arg)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  child.on('error', reject);
  child.on('close', code => code === 0 ? resolve() : reject(new Error(error)));
})));

const CHILD_PRELUDE = `const options=JSON.parse(process.argv[1]);
  const paths=require(${JSON.stringify(require.resolve('../../../src/config/paths'))}); paths.DATA_DIR=options.dataDir;
  const config=require(${JSON.stringify(require.resolve('../../../src/config/config-utils'))});`;

test('concurrent startups and settings saves serialize onto one complete file', async (t) => {
  const f = fixture(t);
  f.write(f.snapshotFile, f.base);
  f.write(f.userFile, { exchanges: { coinbase: { deletedPairs: ['ETH-USDC'] } } });
  const expected = f.stored().config;
  const script = `${CHILD_PRELUDE}
    config.initializeConfig(options);
    config.mutateConfig(() => {});`;
  await runChildren(Array.from({ length: 6 }, () => [script, f.paths]));
  assert.deepEqual(f.stored(), { config: expected, source: 'complete' });
  assert.deepEqual(fs.readdirSync(f.dataDir), ['config.json']);
});

// Two writer processes start together and update different funds through the
// public writer in a tight loop; neither update may be lost.
test('concurrent updateFundConfigAsync writers on different funds keep both updates', async (t) => {
  const f = fixture(t);
  initializeConfig(f.paths);
  const barrier = path.join(f.root, 'barrier');
  fs.mkdirSync(barrier);
  const ROUNDS = 25;
  const script = `${CHILD_PRELUDE}
    const fs=require('fs');
    fs.writeFileSync(require('path').join(options.barrier, options.pair), '');
    const pause=new Int32Array(new SharedArrayBuffer(4));
    const deadline=Date.now()+10000;
    while (fs.readdirSync(options.barrier).length < 2) {
      if (Date.now()>deadline) throw new Error('the other writer never started');
      Atomics.wait(pause, 0, 0, 5);
    }
    (async () => {
      for (let i=1;i<=${ROUNDS};i++) {
        config.loadConfig();
        await config.updateFundConfigAsync('coinbase', options.pair, { totalAllocation: 1000 + i });
      }
    })();`;
  await runChildren(['BTC-USDC', 'ETH-USDC'].map((pair) => [script, { dataDir: f.dataDir, barrier, pair }]));
  const { pairs } = f.stored().config.exchanges.coinbase;
  assert.deepEqual(
    [pairs['BTC-USDC'].totalAllocation, pairs['ETH-USDC'].totalAllocation],
    [1000 + ROUNDS, 1000 + ROUNDS],
  );
  assert.equal(fs.existsSync(path.join(f.dataDir, CONFIG_LOCK_DIR)), false);
});
