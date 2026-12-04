// All files are synthetic; no engine, exchange, or live configuration is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { initializeConfig, CONFIG_LOCK_DIR, withConfigWriteLock } = require('../../../src/config-utils');
const { CONFIG_FORMAT_KEY, CONFIG_FORMAT_VERSION } = require('../../../src/config-schema');
const { readStoredConfig, LEGACY_BASE_SNAPSHOT_FILENAME } = require('../../../src/config-reader');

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

test('upgrade writes exactly the configuration a sparse override last ran, then retires the base snapshot', (t) => {
  const f = fixture(t);
  // The legacy override was last resolved against the snapshot; the base has
  // since changed a default and added a fund the install never ran.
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

test('upgrade without an override keeps the recorded base, not the current seed', (t) => {
  const f = fixture(t);
  f.write(f.snapshotFile, f.base);
  f.write(f.baseConfigFile, { exchanges: { coinbase: { pairs: { 'SOL-USDC': { productId: 'SOL-USDC' } } } } });
  assert.deepEqual(initializeConfig(f.paths), { source: 'legacy' });
  assert.deepEqual(f.stored(), { config: f.base, source: 'complete' });
  assert.equal(fs.existsSync(f.snapshotFile), false);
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

test('a live or abandoned lock is never stolen', (t) => {
  const f = fixture(t);
  const lock = path.join(f.dataDir, CONFIG_LOCK_DIR);
  fs.mkdirSync(lock);
  const old = new Date(0);
  fs.utimesSync(lock, old, old);
  assert.throws(() => withConfigWriteLock(f.dataDir, () => assert.fail('must not run'), 0), /lock busy/);
  assert.equal(fs.existsSync(lock), true);
});

const runChildren = (scripts) => Promise.all(scripts.map(([script, arg]) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['-e', script, JSON.stringify(arg)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  child.on('error', reject);
  child.on('close', code => code === 0 ? resolve() : reject(new Error(error)));
})));

const CHILD_PRELUDE = `const options=JSON.parse(process.argv[1]);
  const paths=require(${JSON.stringify(require.resolve('../../../src/paths'))}); paths.DATA_DIR=options.dataDir;
  const config=require(${JSON.stringify(require.resolve('../../../src/config-utils'))});`;

test('concurrent startups and settings saves serialize onto one complete file', async (t) => {
  const f = fixture(t);
  f.write(f.snapshotFile, f.base);
  f.write(f.userFile, { exchanges: { coinbase: { deletedPairs: ['ETH-USDC'] } } });
  const expected = f.stored().config;
  const script = `${CHILD_PRELUDE}
    config.initializeConfig(options);
    config.saveConfig(config.loadRawConfig());`;
  await runChildren(Array.from({ length: 6 }, () => [script, f.paths]));
  assert.deepEqual(f.stored(), { config: expected, source: 'complete' });
  assert.deepEqual(fs.readdirSync(f.dataDir), ['config.json']);
});

// Issue #1396: the read-modify-write must happen under the lock. Two writer
// processes start together and update different funds through the public
// writer in a tight loop; a read taken outside the lock would re-apply a stale
// copy of the other writer's fund and lose its update.
test('concurrent updateFundConfig writers on different funds keep both updates', async (t) => {
  const f = fixture(t);
  initializeConfig(f.paths);
  const barrier = path.join(f.root, 'barrier');
  fs.mkdirSync(barrier);
  const ROUNDS = 25;
  const script = `${CHILD_PRELUDE}
    const fs=require('fs');
    fs.writeFileSync(require('path').join(options.barrier, options.pair), '');
    const pause=new Int32Array(new SharedArrayBuffer(4));
    while (fs.readdirSync(options.barrier).length < 2) Atomics.wait(pause, 0, 0, 5);
    for (let i=1;i<=${ROUNDS};i++) {
      config.loadConfig();
      config.updateFundConfig('coinbase', options.pair, { totalAllocation: 1000 + i });
    }`;
  await runChildren(['BTC-USDC', 'ETH-USDC'].map((pair) => [script, { dataDir: f.dataDir, barrier, pair }]));
  const { pairs } = f.stored().config.exchanges.coinbase;
  assert.deepEqual(
    [pairs['BTC-USDC'].totalAllocation, pairs['ETH-USDC'].totalAllocation],
    [1000 + ROUNDS, 1000 + ROUNDS],
  );
  assert.equal(fs.existsSync(path.join(f.dataDir, CONFIG_LOCK_DIR)), false);
});
