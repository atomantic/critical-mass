// @ts-check
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const { createIsolatedDataDir } = require('./test-data-dir');

// Executors and regime-state saves below persist per-fund files; without this
// root they land in (and are left behind in) the checkout's live data/ tree.
const isolatedData = createIsolatedDataDir('cm-race-conditions-test');
after(() => isolatedData.cleanup());
const assert = require('node:assert/strict');
const { useVirtualClock } = require('./virtual-clock');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ============================================================================
// Mutex Utility Tests
// ============================================================================
describe('Mutex utility', () => {
  const { createMutex } = require('../src/async-mutex');

  it('serializes concurrent access', async () => {
    const mutex = createMutex();
    const order = [];

    const task = async (label, delayMs) => {
      const release = await mutex.acquire();
      order.push(`${label}-start`);
      await new Promise(r => setTimeout(r, delayMs));
      order.push(`${label}-end`);
      release();
    };

    // Launch two tasks concurrently
    await Promise.all([task('A', 50), task('B', 10)]);

    // A should fully complete before B starts (serialized)
    assert.deepStrictEqual(order, ['A-start', 'A-end', 'B-start', 'B-end']);
  });

  it('reports locked state correctly', async () => {
    const mutex = createMutex();
    assert.equal(mutex.isLocked(), false);

    const firstRelease = await mutex.acquire();
    assert.equal(mutex.isLocked(), true);
    firstRelease();
    assert.equal(mutex.isLocked(), false);

    const release = await mutex.acquire();
    assert.equal(mutex.isLocked(), true);

    let resolveSecondAcquired;
    const secondAcquired = new Promise(resolve => {
      resolveSecondAcquired = resolve;
    });
    const secondReleasePromise = mutex.acquire().then(secondHolderRelease => {
      resolveSecondAcquired();
      return secondHolderRelease;
    });

    release();
    assert.equal(mutex.isLocked(), true);
    await secondAcquired;

    const secondRelease = await secondReleasePromise;
    assert.equal(mutex.isLocked(), true);
    secondRelease();
    assert.equal(mutex.isLocked(), false);

    firstRelease();
    secondRelease();
    assert.equal(mutex.isLocked(), false);
  });

  it('handles multiple sequential acquires', async () => {
    const mutex = createMutex();
    const results = [];

    for (let i = 0; i < 3; i++) {
      const release = await mutex.acquire();
      results.push(i);
      release();
    }

    assert.deepStrictEqual(results, [0, 1, 2]);
  });

  it('auto-releases after the timeout when a holder never releases (deadlock guard)', async () => {
    // Documents the hazard the tpMutex fix addresses: a small auto-release
    // timeout admits a second acquirer even though the first never released.
    const lines = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = line => lines.push(line);
    console.warn = line => lines.push(line);
    console.error = line => lines.push(line);

    let waited;
    try {
      const mutex = createMutex(30);
      const first = await mutex.acquire(); // acquired, intentionally never released
      void first;

      const start = Date.now();
      const releaseSecond = await mutex.acquire(); // only resolves because the 30ms guard fires
      waited = Date.now() - start;
      releaseSecond();
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    }

    assert.ok(waited >= 25, `second acquire waited for the auto-release (~30ms), got ${waited}ms`);
    assert.ok(waited < 200, `second acquire did not hang, got ${waited}ms`);

    const prefix = '⚠️ Mutex auto-released after 30ms timeout (potential deadlock)';
    const line = lines.find(candidate => candidate.startsWith(prefix));
    assert.ok(line, 'logs the mutex auto-release warning');
    assert.deepStrictEqual(JSON.parse(line.slice(line.lastIndexOf(' {') + 1)), {
      module: 'async-mutex',
      event: 'auto_release',
      timeoutMs: 30,
      potentialDeadlock: true,
    });
  });

  it('does NOT auto-release a slow section when the timeout sits above its duration (issue #209 B)', async () => {
    // The tpMutex now uses a deadlock guard well above the max real critical
    // section, so a legitimately slow section never admits a concurrent caller.
    const mutex = createMutex(10_000); // guard far above the section length
    const events = [];

    const slow = async () => {
      const release = await mutex.acquire();
      events.push('slow-start');
      await new Promise(r => setTimeout(r, 60)); // slow section
      events.push('slow-end');
      release();
    };
    const other = async () => {
      const release = await mutex.acquire();
      events.push('other');
      release();
    };

    await Promise.all([slow(), other()]);

    // No mid-section auto-release: the slow section fully completes before the
    // second caller runs.
    assert.deepStrictEqual(events, ['slow-start', 'slow-end', 'other']);
  });

  it('never auto-releases when timeout is 0', async () => {
    const mutex = createMutex(0);
    const first = await mutex.acquire(); // never released
    void first;

    let secondAcquired = false;
    mutex.acquire().then(() => { secondAcquired = true; });
    await new Promise(r => setTimeout(r, 80));

    assert.equal(secondAcquired, false, 'timeout=0 means the lock is held until explicitly released');
  });
});

// ============================================================================
// Race 1: Duplicate body TP sells (issue #209 B)
// ============================================================================
describe('Race 1: per-body TP placements stay serialized under a slow exchange', () => {
  const { createOrderExecutor } = require('../src/engine/order-executor');

  it('a second placement for the same body waits out a placement slower than 30s', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 1000, maxMs: 200_000 });
    // The deadlock guard on the per-body mutex must sit well above the worst
    // placement section (~127s), or it would admit a concurrent placement
    // and leave two live TP sells for one body.
    const events = [];
    let seq = 0;
    const adapter = {
      placeLimitSell: async () => {
        const id = `tp-${++seq}`;
        events.push(`start ${id}`);
        await new Promise((resolve) => setTimeout(resolve, 60_000));
        events.push(`end ${id}`);
        return { success: true, orderId: id };
      },
    };
    const executor = createOrderExecutor('test', { orderStaleMs: 30000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), 'BTC-USDC');
    await clock.run(Promise.all([
      executor.placeBodyTpOrder(0.01, 100000, 'body-1'),
      executor.placeBodyTpOrder(0.01, 101000, 'body-1'),
    ]));
    assert.deepEqual(events, ['start tp-1', 'end tp-1', 'start tp-2', 'end tp-2']);
  });
});

// ============================================================================
// Race 2: State File Corruption
// ============================================================================
describe('Race 2: Atomic writes and version locking', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'race2-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('atomicWriteSync leaves no .tmp artifacts on success', () => {
    const { atomicWriteSync } = require('../src/storage/durable-write');
    const filePath = path.join(tmpDir, 'test-state.json');

    atomicWriteSync(filePath, JSON.stringify({ test: true }));

    assert.ok(fs.existsSync(filePath));
    assert.deepEqual(fs.readdirSync(tmpDir).filter(name => name.endsWith('.tmp')), []);
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(data.test, true);
  });

  it('atomicWriteSync restricts both temporary and target files to owner access', () => {
    const { atomicWriteSync } = require('../src/storage/durable-write');
    const filePath = path.join(tmpDir, 'test-private-state.json');
    const originalRenameSync = fs.renameSync;
    let temporaryMode;

    fs.writeFileSync(filePath, 'old data', { mode: 0o644 });
    fs.renameSync = (source, target) => {
      temporaryMode = fs.statSync(source).mode & 0o777;
      return originalRenameSync(source, target);
    };

    try {
      atomicWriteSync(filePath, JSON.stringify({ private: true }));
    } finally {
      fs.renameSync = originalRenameSync;
    }

    assert.equal(temporaryMode, 0o600);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  });

  it('atomicWriteSync preserves file integrity on overwrite', () => {
    const { atomicWriteSync } = require('../src/storage/durable-write');
    const filePath = path.join(tmpDir, 'test-overwrite.json');

    // Write initial
    atomicWriteSync(filePath, JSON.stringify({ version: 1 }));
    // Overwrite
    atomicWriteSync(filePath, JSON.stringify({ version: 2 }));

    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(data.version, 2);
    assert.deepEqual(fs.readdirSync(tmpDir).filter(name => name.endsWith('.tmp')), []);
  });

  it('saveFundRegimeState increments _saveVersion on each save', () => {
    const { saveFundRegimeState, getRegimeStateFile } = require('../src/regime/regime-state-store');

    // Use a test exchange to avoid touching real state
    const testExchange = 'test-race2-version';
    const testPair = 'BTC-USD';
    const stateFile = getRegimeStateFile(testExchange, testPair);
    const dir = path.dirname(stateFile);

    // Ensure directory exists
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Save twice
    const position = { ...require('../src/regime/regime-state-store').createInitialRegimePositionState(), totalAsset: 0.1, totalCostBasis: 10000, celestialBodies: [] };
    const regime = require('../src/regime/regime-state-store').createInitialRegimeState();

    try {
      saveFundRegimeState(testExchange, testPair, { position, regime });
      const data1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const v1 = data1.position._saveVersion;

      saveFundRegimeState(testExchange, testPair, { position, regime });
      const data2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const v2 = data2.position._saveVersion;

      assert.ok(v2 > v1, `Version should increment: ${v2} > ${v1}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
