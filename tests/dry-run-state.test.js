// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/config/fund-paths');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');

// Reset module state and keep all files inside a fixture directory.
const setup = (t, now = 10_000) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-run-state-'));
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  fundPaths.getExchangeDataDir = (exchange) => {
    const dir = path.join(tmpRoot, exchange);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  const modPath = require.resolve('../src/engine/dry-run-state');
  delete require.cache[modPath];
  const mod = require('../src/engine/dry-run-state');
  t.after(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete require.cache[modPath];
  });

  return {
    ...mod,
    tmpRoot,
    /** @returns {string} the per-fund state file path under the tmp data root */
    fileFor: (exchange, pair) => path.join(tmpRoot, exchange, pair, mod.STATE_FILENAME),
  };
};

const mkState = (tag) => ({
  isDryRun: true,
  executor: {
    pendingOrders: [], filledOrders: [], simulatedRealizedPnL: 0, simulatedRealizedAssetPnL: 0,
    simulatedTotalBought: 0, simulatedTotalSold: 0, orderIdCounter: 0,
  },
  position: { ...createInitialRegimePositionState(), activeCycleId: tag },
  savedAt: 0,
});

/** @returns {any} the persisted fund state, or undefined when the file is absent */
const readFund = (file) => {
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')).state ?? undefined;
};

const captureLogs = (fn) => {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = line => lines.push(line);
  console.warn = line => lines.push(line);
  console.error = line => lines.push(line);
  try {
    fn();
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
  return lines;
};

const contextFor = (lines, prefix) => {
  const line = lines.find(candidate => candidate.startsWith(prefix));
  assert.ok(line, `missing log line starting with: ${prefix}`);
  const contextStart = line.lastIndexOf(' {');
  assert.notEqual(contextStart, -1, `missing structured context: ${line}`);
  return JSON.parse(line.slice(contextStart + 1));
};

describe('dry-run-state per-fund location (#531)', () => {
  it('persists each fund inside its own data directory, not the app root', (t) => {
    const { saveState, getStateFile, fileFor } = setup(t);

    saveState('coinbase', mkState('A'), 'BTC-USD');

    const file = fileFor('coinbase', 'BTC-USD');
    assert.equal(getStateFile('coinbase', 'BTC-USD'), file, 'the resolved path is the one written');
    assert.ok(fs.existsSync(file), `expected per-fund state at ${file}`);
    assert.equal(readFund(file).position.activeCycleId, 'A');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1, 'version envelope preserved');
  });

  it('keeps two funds on the same exchange isolated', (t) => {
    const { saveState, forceSave, fileFor } = setup(t);

    saveState('coinbase', mkState('btc'), 'BTC-USD');
    forceSave('coinbase', mkState('eth'), 'ETH-USD');

    assert.equal(readFund(fileFor('coinbase', 'BTC-USD')).position.activeCycleId, 'btc');
    assert.equal(readFund(fileFor('coinbase', 'ETH-USD')).position.activeCycleId, 'eth');
  });

  it('loses no fund when two exchanges interleave saves (no cross-process merge)', (t) => {
    const { saveState, loadState, fileFor } = setup(t);

    // Interleave the way two engine processes would: each fund updates
    // repeatedly while the other is mid-debounce.
    saveState('coinbase', mkState('cb-1'), 'BTC-USD');   // immediate
    t.mock.timers.setTime(11_000);
    saveState('gemini', mkState('gm-1'), 'BTCUSD');      // debounce-queued
    saveState('coinbase', mkState('cb-2'), 'BTC-USD');   // debounce-queued
    t.mock.timers.setTime(15_000);
    saveState('gemini', mkState('gm-2'), 'BTCUSD');      // immediate -> flushes both
    t.mock.timers.setTime(16_000);
    saveState('coinbase', mkState('cb-3'), 'BTC-USD');   // debounce-queued
    t.mock.timers.tick(10_000);                          // debounce fires

    assert.equal(readFund(fileFor('coinbase', 'BTC-USD')).position.activeCycleId, 'cb-3');
    assert.equal(readFund(fileFor('gemini', 'BTCUSD')).position.activeCycleId, 'gm-2');
    assert.equal(loadState('coinbase', 'BTC-USD').position.activeCycleId, 'cb-3');
    assert.equal(loadState('gemini', 'BTCUSD').position.activeCycleId, 'gm-2');
  });

  it('writes atomically and leaves no .tmp residue', (t) => {
    const { saveState, forceSave, clearState, tmpRoot } = setup(t);

    saveState('coinbase', mkState('A'), 'BTC-USD');
    forceSave('coinbase', mkState('B'), 'BTC-USD');
    clearState('coinbase', 'BTC-USD');

    const stray = fs.readdirSync(path.join(tmpRoot, 'coinbase', 'BTC-USD'))
      .filter(name => name.endsWith('.tmp'));
    assert.deepEqual(stray, [], 'atomic writes must not leave temp files behind');
  });
});

describe('dry-run-state structured logging', () => {
  it('preserves the version-mismatch warning with version and file context', (t) => {
    const { loadState, fileFor } = setup(t);
    const stateFile = fileFor('coinbase', 'BTC-USD');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 0, state: mkState('old') }));

    const lines = captureLogs(() => assert.equal(loadState('coinbase', 'BTC-USD'), null));

    const quarantined = fs.readdirSync(path.dirname(stateFile)).filter(f => f.includes('.corrupt-'));
    assert.equal(quarantined.length, 1, 'unrecognized-version file is preserved, not left to be overwritten');
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), quarantined[0]), 'utf8')).version, 0);
    assert.deepEqual(
      contextFor(lines, '⚠️ [coinbase::BTC-USD] Dry-run state version mismatch (0 vs 1), starting fresh'),
      {
        quarantinePath: path.join(path.dirname(stateFile), quarantined[0]),
        exchange: 'coinbase',
        pair: 'BTC-USD',
        fundKey: 'coinbase::BTC-USD',
        stateFile,
        actualVersion: 0,
        expectedVersion: 1,
      }
    );
  });

  it('quarantines an unreadable per-fund file without touching its neighbours', (t) => {
    const { loadState, saveState, fileFor } = setup(t);
    saveState('gemini', mkState('healthy'), 'BTCUSD');
    const stateFile = fileFor('coinbase', 'BTC-USD');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{ truncated');

    const lines = captureLogs(() => assert.equal(loadState('coinbase', 'BTC-USD'), null));

    assert.equal(fs.existsSync(stateFile), false, 'the corrupt file is moved aside');
    const quarantined = fs.readdirSync(path.dirname(stateFile)).filter(f => f.includes('.corrupt-'));
    assert.equal(quarantined.length, 1, 'corrupt payload kept for manual recovery');
    assert.ok(lines.some(line => line.startsWith('⚠️ [coinbase::BTC-USD] Dry-run state unreadable')));
    assert.equal(readFund(fileFor('gemini', 'BTCUSD')).position.activeCycleId, 'healthy', 'other funds are untouched');
  });

  it('quarantines a snapshot with no usable savedAt rather than throwing on it', (t) => {
    const { loadState, fileFor } = setup(t);
    const stateFile = fileFor('coinbase', 'BTC-USD');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const { savedAt, ...noTimestamp } = mkState('undated');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, state: noTimestamp }));

    const lines = captureLogs(() => assert.equal(loadState('coinbase', 'BTC-USD'), null));

    assert.ok(lines.some(line => line.startsWith('⚠️ [coinbase::BTC-USD] Dry-run state has no usable savedAt timestamp')));
    const quarantined = fs.readdirSync(path.dirname(stateFile)).filter(f => f.includes('.corrupt-'));
    assert.equal(quarantined.length, 1, 'the bytes are kept before the next save');
  });

  for (const savedAt of [null, -1e16]) {
    it(`quarantines a snapshot whose savedAt is ${savedAt}`, (t) => {
      const { loadState, fileFor } = setup(t);
      const stateFile = fileFor('coinbase', 'BTC-USD');
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ version: 1, state: { ...mkState('bad'), savedAt } }));

      assert.equal(loadState('coinbase', 'BTC-USD'), null);
      assert.equal(fs.existsSync(stateFile), false);
    });
  }

  it('loads a snapshot saved 8 days ago (#3098)', (t) => {
    const now = 8 * 24 * 60 * 60 * 1000;
    const { loadState, fileFor } = setup(t, now);
    const stateFile = fileFor('coinbase', 'BTC-USD');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, state: mkState('old') }));

    assert.equal(loadState('coinbase', 'BTC-USD')?.position.activeCycleId, 'old');
  });
});

describe('dry-run-state saveState — immediate branch preserves queued funds (#159)', () => {
  it('does not drop a debounce-queued fund when another fund saves immediately', (t) => {
    const { saveState, fileFor } = setup(t);

    // 1) Immediate save of fund A (lastSaveTime was 0, now 10s past it).
    saveState('coinbase', mkState('A'), 'BTC-USD');

    // 2) Within the debounce window, queue a newer snapshot of fund A. This
    //    schedules a debounce timer and leaves fund A sitting in pendingStates.
    t.mock.timers.setTime(11_000);
    saveState('coinbase', mkState('A2'), 'BTC-USD');

    // 3) Once the debounce window has elapsed (relative to lastSaveTime=10_000),
    //    fund B takes the immediate branch while fund A is still queued.
    t.mock.timers.setTime(15_000);
    saveState('kraken', mkState('B'), 'ETH-USD');

    assert.ok(readFund(fileFor('kraken', 'ETH-USD')), 'fund B should be persisted');
    // The regression: fund A's queued snapshot must NOT be discarded.
    assert.equal(readFund(fileFor('coinbase', 'BTC-USD'))?.position.activeCycleId, 'A2', 'latest queued snapshot wins');
  });

  it('cancels the pending debounce timer so it cannot later flush an empty map', (t) => {
    const { saveState, fileFor } = setup(t);

    saveState('coinbase', mkState('A'), 'BTC-USD');     // immediate, lastSaveTime=10_000
    t.mock.timers.setTime(11_000);
    saveState('coinbase', mkState('A2'), 'BTC-USD');    // debounced -> timer at 16_000
    t.mock.timers.setTime(15_000);
    saveState('kraken', mkState('B'), 'ETH-USD');       // immediate -> should cancel timer

    const afterImmediate = [
      readFund(fileFor('coinbase', 'BTC-USD')),
      readFund(fileFor('kraken', 'ETH-USD')),
    ];

    // Fire any timers past the original debounce deadline; nothing should change
    // because the immediate branch already flushed and cancelled the timer.
    t.mock.timers.tick(5_000);

    assert.deepEqual([
      readFund(fileFor('coinbase', 'BTC-USD')),
      readFund(fileFor('kraken', 'ETH-USD')),
    ], afterImmediate, 'no stray debounced flush');
  });
});

describe('dry-run-state forceSave — preserves queued funds on shutdown (#159)', () => {
  it('does not drop a debounce-queued fund when another fund force-saves', (t) => {
    const { saveState, forceSave, fileFor } = setup(t);

    saveState('coinbase', mkState('A'), 'BTC-USD');     // immediate, lastSaveTime=10_000
    t.mock.timers.setTime(11_000);
    saveState('coinbase', mkState('A2'), 'BTC-USD');    // debounced -> A2 queued
    forceSave('kraken', mkState('B'), 'ETH-USD');       // shutdown path for fund B

    assert.ok(readFund(fileFor('kraken', 'ETH-USD')), 'force-saved fund B should be persisted');
    assert.equal(readFund(fileFor('coinbase', 'BTC-USD'))?.position.activeCycleId, 'A2', 'fund A queued snapshot should survive force save');
  });
});

describe('dry-run-state clearState — fences debounced snapshots', () => {
  it('does not resurrect a cleared fund when its pending timer fires', (t) => {
    const { saveState, clearState, loadState, fileFor } = setup(t);

    saveState('coinbase', mkState('old'), 'BTC-USD');
    t.mock.timers.setTime(11_000);
    saveState('coinbase', mkState('queued-old'), 'BTC-USD');

    clearState('coinbase', 'BTC-USD');
    t.mock.timers.tick(10_000);

    assert.equal(loadState('coinbase', 'BTC-USD'), null);
    assert.equal(readFund(fileFor('coinbase', 'BTC-USD')), undefined);
  });

  it('clears only the target while preserving another fund queued in the same debounce window', (t) => {
    const { saveState, clearState, fileFor } = setup(t);

    saveState('coinbase', mkState('initial'), 'BTC-USD');
    t.mock.timers.setTime(11_000);
    saveState('coinbase', mkState('clear-me'), 'BTC-USD');
    saveState('gemini', mkState('keep-me'), 'ETH-USD');

    clearState('coinbase', 'BTC-USD');
    t.mock.timers.tick(5_000);

    assert.equal(readFund(fileFor('coinbase', 'BTC-USD')), undefined);
    assert.equal(readFund(fileFor('gemini', 'ETH-USD')).position.activeCycleId, 'keep-me');
  });
});

describe('dry-run-state debounced flush survives a write failure (#532)', () => {
  it('logs instead of throwing from the timer, and keeps the fund queued for the next save', (t) => {
    const durableWrite = require('../src/storage/durable-write');
    const realWrite = durableWrite.atomicWriteSync;
    let diskFull = false;
    t.mock.method(durableWrite, 'atomicWriteSync', (/** @type {Parameters<typeof realWrite>} */ ...args) => {
      if (diskFull) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return realWrite(...args);
    });
    const { saveState, fileFor } = setup(t);

    saveState('coinbase', mkState('A'), 'BTC-USD');     // immediate, lastSaveTime=10_000
    t.mock.timers.setTime(11_000);
    saveState('coinbase', mkState('A2'), 'BTC-USD');    // debounced -> timer
    diskFull = true;

    let lines;
    assert.doesNotThrow(() => { lines = captureLogs(() => t.mock.timers.tick(5_000)); },
      'a timer-tick throw is an uncaughtException that exits every live fund in the process');
    assert.ok(lines.some(line => line.includes('Debounced dry-run state save failed: ENOSPC')));
    assert.equal(readFund(fileFor('coinbase', 'BTC-USD'))?.position.activeCycleId, 'A');

    diskFull = false;
    t.mock.timers.setTime(30_000);
    saveState('kraken', mkState('B'), 'ETH-USD');       // immediate branch flushes the queue
    assert.equal(readFund(fileFor('coinbase', 'BTC-USD'))?.position.activeCycleId, 'A2', 'the failed snapshot is written once the disk recovers');
  });
});

describe('unchanged periodic saves are not rewritten (#3632)', () => {
  const PAIR = 'BTC-USD';
  const savedAt = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).state.savedAt;

  // Past the debounce window, so the next save flushes immediately.
  const saveLater = (t, saveState, state) => {
    t.mock.timers.tick(60_000);
    return captureLogs(() => saveState('coinbase', state, PAIR));
  };

  it('skips an identical snapshot, logs no save for it, and writes a changed one', (t) => {
    const { saveState, fileFor, loadState } = setup(t);
    const file = fileFor('coinbase', PAIR);
    saveState('coinbase', mkState('A'), PAIR);
    const first = savedAt(file);

    const lines = saveLater(t, saveState, mkState('A'));
    assert.equal(savedAt(file), first, 'unchanged state is not rewritten');
    assert.ok(!lines.some(line => line.includes('Dry-run state saved')), 'a skipped write claims no save');
    assert.equal(loadState('coinbase', PAIR).position.activeCycleId, 'A', 'the older snapshot still loads');

    saveLater(t, saveState, mkState('B'));
    assert.equal(readFund(file).position.activeCycleId, 'B');
    assert.ok(savedAt(file) > first);
  });

  it('writes again after the file was removed, edited or cleared', (t) => {
    const { saveState, clearState, fileFor } = setup(t);
    const file = fileFor('coinbase', PAIR);
    saveState('coinbase', mkState('A'), PAIR);

    fs.rmSync(file);
    saveLater(t, saveState, mkState('A'));
    assert.equal(readFund(file).position.activeCycleId, 'A', 'removed file is rewritten');

    fs.writeFileSync(file, '{"version":1,"state":null}');
    saveLater(t, saveState, mkState('A'));
    assert.equal(readFund(file).position.activeCycleId, 'A', 'externally edited file is rewritten');

    clearState('coinbase', PAIR);
    saveLater(t, saveState, mkState('A'));
    assert.equal(readFund(file).position.activeCycleId, 'A', 'cleared file is rewritten');
  });

  it('retries after a failed write, and forceSave always writes', (t) => {
    const { saveState, forceSave, fileFor } = setup(t);
    const file = fileFor('coinbase', PAIR);
    saveState('coinbase', mkState('A'), PAIR);
    const first = savedAt(file);

    t.mock.timers.tick(60_000);
    captureLogs(() => forceSave('coinbase', mkState('A'), PAIR));
    const forced = savedAt(file);
    assert.ok(forced > first, 'forceSave writes an unchanged snapshot');

    // The write reaches disk but reports failure (a failed directory fsync),
    // leaving the bytes of the new state; the next save must not trust them.
    const rename = fs.renameSync;
    const failing = t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      throw new Error('simulated EIO');
    });
    assert.throws(() => saveLater(t, saveState, mkState('B')), /simulated EIO/);
    failing.mock.restore();
    const afterFailure = savedAt(file);
    saveLater(t, saveState, mkState('B'));
    assert.ok(savedAt(file) > afterFailure, 'a failed write is retried');
  });
});

describe('peekState and peekStateAsync cache and parsing behavior', () => {
  const PAIR = 'BTC-USD';

  /** @param {string} file */
  const bumpMtime = (file) => {
    const stat = fs.statSync(file);
    const next = new Date(stat.mtimeMs + 2000);
    fs.utimesSync(file, next, next);
  };

  const readers = [
    {
      name: 'peekState',
      read: (mod, exchange, pair) => mod.peekState(exchange, pair),
      spyRead: (t) => t.mock.method(fs, 'readFileSync'),
    },
    {
      name: 'peekStateAsync',
      read: (mod, exchange, pair) => mod.peekStateAsync(exchange, pair),
      spyRead: (t) => t.mock.method(fs.promises, 'readFile'),
    },
  ];

  for (const { name, read, spyRead } of readers) {
    it(`${name} caches unchanged files and invalidates when modified or removed`, async (t) => {
      const mod = setup(t);
      const file = mod.fileFor('coinbase', PAIR);
      mod.saveState('coinbase', mkState('v1'), PAIR);

      const readSpy = spyRead(t);
      const first = await read(mod, 'coinbase', PAIR);
      assert.equal(first?.position.activeCycleId, 'v1');
      assert.equal(readSpy.mock.callCount(), 1);

      const second = await read(mod, 'coinbase', PAIR);
      assert.equal(second, first, 'warm read returns cached state');
      assert.equal(readSpy.mock.callCount(), 1, 'warm read skips disk read');

      // External file edit invalidates the cache
      fs.writeFileSync(file, JSON.stringify({ version: 1, state: mkState('v2') }));
      bumpMtime(file);
      const updated = await read(mod, 'coinbase', PAIR);
      assert.equal(updated?.position.activeCycleId, 'v2');
      assert.equal(readSpy.mock.callCount(), 2, 'modified file re-reads disk');

      // File removal evicts cached entry and returns null without reading
      fs.rmSync(file);
      const missing = await read(mod, 'coinbase', PAIR);
      assert.equal(missing, null);
      assert.equal(readSpy.mock.callCount(), 2, 'missing file does not call readFile');
    });

    it(`${name} caches cleared state: null entries as a hit`, async (t) => {
      const mod = setup(t);
      mod.clearState('coinbase', PAIR);

      const readSpy = spyRead(t);
      assert.equal(await read(mod, 'coinbase', PAIR), null);
      assert.equal(readSpy.mock.callCount(), 1);

      assert.equal(await read(mod, 'coinbase', PAIR), null);
      assert.equal(readSpy.mock.callCount(), 1, 'cleared state: null must remain a cache hit');
    });

    it(`${name} returns null without caching, logging, or quarantining corrupt JSON or version mismatches`, async (t) => {
      const mod = setup(t);
      const file = mod.fileFor('coinbase', PAIR);
      fs.mkdirSync(path.dirname(file), { recursive: true });

      const readSpy = spyRead(t);

      // Corrupt JSON
      fs.writeFileSync(file, '{ corrupt');
      const corruptLines = [];
      const orig = { log: console.log, warn: console.warn, error: console.error };
      console.log = line => corruptLines.push(line);
      console.warn = line => corruptLines.push(line);
      console.error = line => corruptLines.push(line);
      try {
        assert.equal(await read(mod, 'coinbase', PAIR), null);
        assert.equal(await read(mod, 'coinbase', PAIR), null);
      } finally {
        console.log = orig.log;
        console.warn = orig.warn;
        console.error = orig.error;
      }
      assert.equal(readSpy.mock.callCount(), 2, 'corrupt JSON must not be cached');
      assert.deepEqual(corruptLines, [], 'corrupt JSON must not log');
      assert.equal(fs.existsSync(file), true, 'corrupt file must not be quarantined');
      assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(f => f.includes('.corrupt-')), []);

      // Version mismatch
      readSpy.mock.resetCalls();
      fs.writeFileSync(file, JSON.stringify({ version: 99, state: mkState('future') }));
      bumpMtime(file);
      assert.equal(await read(mod, 'coinbase', PAIR), null);
      assert.equal(await read(mod, 'coinbase', PAIR), null);
      assert.equal(readSpy.mock.callCount(), 2, 'version mismatch must not be cached');
      assert.equal(fs.existsSync(file), true, 'version-mismatched file must not be quarantined');
    });

    it(`${name} returns null without caching when file read fails after stat`, async (t) => {
      const mod = setup(t);
      mod.saveState('coinbase', mkState('ok'), PAIR);

      let failRead = true;
      const failSpy = name === 'peekState'
        ? t.mock.method(fs, 'readFileSync', (...args) => {
          if (failRead) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return fs.readFileSync.call(fs, ...args);
        })
        : t.mock.method(fs.promises, 'readFile', (...args) => {
          if (failRead) return Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
          return fs.promises.readFile.call(fs.promises, ...args);
        });

      assert.equal(await read(mod, 'coinbase', PAIR), null);
      failSpy.mock.restore();

      const recovered = await read(mod, 'coinbase', PAIR);
      assert.equal(recovered?.position.activeCycleId, 'ok', 'transient read failure was not cached');
    });
  }

  it('shares peekCache between peekState and peekStateAsync', async (t) => {
    const mod = setup(t);
    mod.saveState('coinbase', mkState('shared'), PAIR);

    const asyncSpy = t.mock.method(fs.promises, 'readFile');
    const syncState = mod.peekState('coinbase', PAIR);
    assert.equal(syncState?.position.activeCycleId, 'shared');

    const asyncState = await mod.peekStateAsync('coinbase', PAIR);
    assert.equal(asyncState, syncState);
    assert.equal(asyncSpy.mock.callCount(), 0, 'peekStateAsync reuses cache populated by peekState');
  });
});
