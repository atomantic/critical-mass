// @ts-check
'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createUpDipPaper } = require('../src/updown/up-dip-paper');
const { createAppQuotes } = require('../src/updown/app-quotes');
const { createUpDipHeld } = require('../src/updown/up-dip-held');
const { createTradeLog } = require('../src/updown/trade-log');
const { readLastArchive, readLastArchiveAsync, archiveAndReset } = require('../src/updown/source-switch');
const { writeJSONAsync } = require('../src/shared-utils');
const { createProviderStore } = require('../src/ai/provider-store');
const registerUpdownRoutes = require('../src/routes/updown-routes');
const registerAiRoutes = require('../src/routes/ai-routes');
const registerKeysRoutes = require('../src/routes/keys-routes');
const fundPaths = require('../src/config/fund-paths');
const { createFakeApp, invoke } = require('./helpers/route-harness');

const NOW = Date.parse('2026-11-23T22:59:30Z');
const MANUAL_QUOTE = { source: 'manual', range: 2000, shown: 61118.69, up: 61172, down: 61074, floor: 60200 };
const BUY_HELD = { floor: 60200, ceiling: 62200, contracts: 1, cost: 751.99 };
const readJSON = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d);
const writeJSON = (p, d) => fs.writeFileSync(p, JSON.stringify(d));

/** Bump file mtime by +2s so size:mtimeMs always changes even within the same millisecond. */
const bumpMtime = (targetPath, offsetMs = 2_000) => {
  const st = fs.statSync(targetPath);
  const next = new Date(st.mtimeMs + offsetMs);
  fs.utimesSync(targetPath, next, next);
};

/**
 * Guard against synchronous filesystem calls during an async operation.
 * @template T
 * @param {any} t
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
const assertNoSyncFs = async (t, fn) => {
  const syncCalls = [];
  const mocks = ['statSync', 'readFileSync', 'existsSync', 'readdirSync'].map((name) =>
    t.mock.method(fs, name, (...args) => {
      syncCalls.push(`${name}(${args[0]})`);
      throw new Error(`unexpected sync fs call: ${name}`);
    }),
  );
  try {
    const result = await fn();
    assert.deepEqual(syncCalls, [], `expected zero sync fs calls, saw: ${syncCalls.join(', ')}`);
    return result;
  } finally {
    for (const m of mocks) m.mock.restore();
  }
};

describe('gateway async cached reads', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-async-cache-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('up-dip-paper getStatusAsync', () => {
    it('caches backtest report by size:mtimeMs, invalidates on restore/update and ENOENT, and avoids sync fs', async (t) => {
      const statePath = path.join(tmpDir, 'paper.json');
      const backtestPath = path.join(tmpDir, 'up-dip-report.json');
      const report1 = {
        method: 'v1', spread: 35, from: '2026-01-01', split: '2026-06-01', to: '2026-10-01',
        defaults: { train: { cycles: 10, winRate: 0.6, pnl: 100, worst: -10, maxDrawdown: -20 }, test: { cycles: 5, winRate: 0.8, pnl: 60, worst: -5, maxDrawdown: -5 } },
      };
      fs.writeFileSync(backtestPath, JSON.stringify(report1));

      const paper = createUpDipPaper({
        statePath,
        backtestPath,
        backtestMethod: 'v1',
        getHalfSpread: () => 35,
        getHalfSpreadAsync: async () => 35,
        getCandles: () => [],
        writeJSON,
      });

      const readSpy = t.mock.method(fs.promises, 'readFile');
      const first = await assertNoSyncFs(t, () => paper.getStatusAsync());
      assert.equal(first.backtest?.to, '2026-10-01');
      assert.equal(readSpy.mock.callCount(), 1);

      // Warm cache hit: no additional readFile call.
      const second = await paper.getStatusAsync();
      assert.deepEqual(second.backtest, first.backtest);
      assert.equal(readSpy.mock.callCount(), 1);

      // External update / backup restore invalidates cache.
      fs.writeFileSync(backtestPath, JSON.stringify({ ...report1, to: '2026-11-15' }));
      bumpMtime(backtestPath);
      const updated = await paper.getStatusAsync();
      assert.equal(updated.backtest?.to, '2026-11-15');
      assert.equal(readSpy.mock.callCount(), 2);

      // Stale methodology report is preserved.
      fs.writeFileSync(backtestPath, JSON.stringify({ ...report1, method: 'old' }));
      bumpMtime(backtestPath, 4_000);
      const stale = await paper.getStatusAsync();
      assert.deepEqual(stale.backtest, { stale: 'method' });

      // ENOENT clears cache and returns null.
      fs.rmSync(backtestPath);
      const missing = await paper.getStatusAsync();
      assert.equal(missing.backtest, null);
    });
  });

  describe('app-quotes getStatusAsync', () => {
    it('reads once on cache miss, hits cache on warm calls, honors pending asyncJsonWriter, and quarantines corrupt files', async (t) => {
      const statePath = path.join(tmpDir, 'app-quotes.json');
      const logs = [];
      let pending = false;
      const fakeWriter = {
        enqueue: () => { pending = true; },
        isPending: () => pending,
        flush: async () => { pending = false; },
      };
      const quotes = createAppQuotes({
        statePath,
        readJSON,
        writeJSON,
        asyncJsonWriter: /** @type {any} */ (fakeWriter),
        getLatest: () => ({ coinbase: { value: 61140, at: NOW - 400 }, index: { value: 61136, at: NOW - 900 } }),
        clock: () => NOW,
        logger: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
      });

      // Record enqueues pending state; getStatusAsync returns pending state without touching disk.
      const rec = quotes.record(MANUAL_QUOTE);
      assert.ok('quote' in rec);
      const readSpy = t.mock.method(fs.promises, 'readFile');
      const fromPending = await assertNoSyncFs(t, () => quotes.getStatusAsync());
      assert.equal(fromPending.spread[2000].value, 49);
      assert.equal(readSpy.mock.callCount(), 0);

      // Flush writes to disk externally for test, then readAsync reads once and caches.
      pending = false;
      fs.writeFileSync(statePath, JSON.stringify({ quotes: [rec.quote] }));
      const cold = await quotes.getStatusAsync();
      assert.equal(cold.spread[2000].value, 49);
      assert.equal(readSpy.mock.callCount(), 1);

      // Warm cache hit does not re-read.
      const warm = await quotes.getStatusAsync();
      assert.equal(warm.spread[2000].value, 49);
      assert.equal(readSpy.mock.callCount(), 1);

      // External restore with updated quote invalidates cache.
      fs.writeFileSync(statePath, JSON.stringify({ quotes: [{ ...rec.quote, halfSpread: 55 }] }));
      bumpMtime(statePath);
      const restored = await quotes.getStatusAsync();
      assert.equal(restored.spread[2000].value, 55);
      assert.equal(readSpy.mock.callCount(), 2);

      // Corrupt JSON on read-only async GET leaves file untouched, logs once, and returns default spread.
      fs.writeFileSync(statePath, '{corrupt json');
      bumpMtime(statePath, 4_000);
      const logsBeforeCorrupt = logs.length;
      const afterCorrupt = await quotes.getStatusAsync();
      assert.equal(afterCorrupt.spread[2000].source, 'default');
      assert.equal(fs.existsSync(statePath), true);
      assert.equal(fs.readFileSync(statePath, 'utf8'), '{corrupt json');
      const quarantined = fs.readdirSync(tmpDir).filter((f) => f.startsWith('app-quotes.json.corrupt-'));
      assert.equal(quarantined.length, 0);
      assert.equal(logs.length, logsBeforeCorrupt + 1);
      assert.ok(logs.some((m) => /unreadable/i.test(m)));

      // Repeated async GET on the same unchanged corrupt file does not spam error logs.
      const afterCorruptAgain = await quotes.getStatusAsync();
      assert.equal(afterCorruptAgain.spread[2000].source, 'default');
      assert.equal(logs.length, logsBeforeCorrupt + 1);

      // Synchronous read path still quarantines the corrupt file before any write can overwrite it.
      assert.equal(quotes.halfSpread(2000).source, 'default');
      assert.equal(fs.existsSync(statePath), false);
      const quarantinedAfterSync = fs.readdirSync(tmpDir).filter((f) => f.startsWith('app-quotes.json.corrupt-'));
      assert.equal(quarantinedAfterSync.length, 1);

      // ENOENT after quarantine returns default without throwing.
      const missing = await quotes.getStatusAsync();
      assert.equal(missing.spread[2000].source, 'default');
    });

    it('never quarantines a valid replacement written while an async read captured corrupt bytes', async (t) => {
      const statePath = path.join(tmpDir, 'app-quotes.json');
      const logs = [];
      const quotes = createAppQuotes({
        statePath,
        readJSON,
        writeJSON,
        getLatest: () => ({ coinbase: { value: 61140, at: NOW - 400 }, index: { value: 61136, at: NOW - 900 } }),
        clock: () => NOW,
        logger: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
      });
      const rec = quotes.record(MANUAL_QUOTE);
      assert.ok('quote' in rec);
      const validReplacement = JSON.stringify({ quotes: [{ ...rec.quote, halfSpread: 61 }] });

      // Write corrupt bytes, then replace statePath with valid JSON mid-readFile.
      fs.writeFileSync(statePath, '{corrupt json');
      bumpMtime(statePath, 2_000);
      const origReadFile = fs.promises.readFile;
      let replaced = false;
      t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
        const content = await origReadFile(p, ...args);
        if (!replaced && p === statePath) {
          replaced = true;
          fs.writeFileSync(statePath, validReplacement);
          bumpMtime(statePath, 4_000);
        }
        return content;
      });

      const status = await quotes.getStatusAsync();
      assert.equal(replaced, true);
      assert.equal(fs.existsSync(statePath), true, 'valid replacement file must not disappear');
      assert.equal(fs.readFileSync(statePath, 'utf8'), validReplacement, 'valid replacement bytes must stay intact');
      const corruptFiles = fs.readdirSync(tmpDir).filter((f) => f.startsWith('app-quotes.json.corrupt-'));
      assert.deepEqual(corruptFiles, [], 'no .corrupt file may be created from a valid replacement');
      assert.equal(status.spread[2000].value, 61, 'retry after concurrent replacement observes the new valid quote');
      assert.equal((await quotes.getStatusAsync()).spread[2000].value, 61);
    });
  });

  describe('up-dip-held getStatusAsync', () => {
    it('caches reads by size:mtimeMs, calls getHalfSpread once, honors pending writes, and invalidates on restore/ENOENT', async (t) => {
      const statePath = path.join(tmpDir, 'up-dip-held.json');
      let spreadCalls = 0;
      let pending = false;
      const fakeWriter = {
        enqueue: () => { pending = true; },
        isPending: () => pending,
        flush: async () => { pending = false; },
      };
      const held = createUpDipHeld({
        statePath,
        readJSON,
        writeJSON,
        asyncJsonWriter: /** @type {any} */ (fakeWriter),
        getCandles: () => [],
        getHalfSpread: () => { spreadCalls++; return 35; },
        getHalfSpreadAsync: async () => { spreadCalls++; return 35; },
        clock: () => NOW,
      });
      const latest = { at: NOW, features: { price: 61375, ret1m: 0, ret5m: 0, ret15m: 0, ret1h: 0, vol15m: 0.001, distFromHigh15m: 0 } };

      // Pending write is returned without touching disk.
      assert.deepEqual(held.set(BUY_HELD), {});
      const readSpy = t.mock.method(fs.promises, 'readFile');
      const fromPending = await assertNoSyncFs(t, () => held.getStatusAsync(latest));
      assert.equal(fromPending?.cost, 751.99);
      assert.equal(spreadCalls, 1, 'getHalfSpreadAsync must be called once per status call');
      assert.equal(readSpy.mock.callCount(), 0);

      // Persist to disk and clear pending flag.
      pending = false;
      fs.writeFileSync(statePath, JSON.stringify({ held: { ...fromPending, cost: 751.99 } }));
      spreadCalls = 0;
      const cold = await held.getStatusAsync(latest);
      assert.equal(cold?.cost, 751.99);
      assert.equal(readSpy.mock.callCount(), 1);
      assert.equal(spreadCalls, 1);

      // Warm cache hit does not re-read disk and still calls getHalfSpread once.
      spreadCalls = 0;
      const warm = await held.getStatusAsync(latest);
      assert.equal(warm?.cost, 751.99);
      assert.equal(readSpy.mock.callCount(), 1);
      assert.equal(spreadCalls, 1);

      // External restore invalidates cache.
      fs.writeFileSync(statePath, JSON.stringify({ held: { ...fromPending, cost: 810.5 } }));
      bumpMtime(statePath);
      const restored = await held.getStatusAsync(latest);
      assert.equal(restored?.cost, 810.5);
      assert.equal(readSpy.mock.callCount(), 2);

      // ENOENT clears cache and returns null.
      fs.rmSync(statePath);
      assert.equal(await held.getStatusAsync(latest), null);
    });

    it('does not publish a read that overlaps a synchronous held-contract write', async (t) => {
      const statePath = path.join(tmpDir, 'up-dip-held-race.json');
      const oldHeld = { ...BUY_HELD, openedAt: NOW, contract: { floor: 60200, ceiling: 62200, range: 2000, maxPayout: 1000, expiry: NOW + 60_000 } };
      fs.writeFileSync(statePath, JSON.stringify({ held: oldHeld }));
      const held = createUpDipHeld({ statePath, readJSON, writeJSON, getCandles: () => [], getHalfSpread: () => 0, clock: () => NOW });
      let releaseRead;
      let delayed = false;
      /** @type {PromiseWithResolvers<void>} */
      const { promise: readStarted, resolve: sawRead } = Promise.withResolvers();
      const originalRead = fs.promises.readFile.bind(fs.promises);
      t.mock.method(fs.promises, 'readFile', async (...args) => {
        if (args[0] !== statePath || delayed) return originalRead(...args);
        delayed = true;
        sawRead();
        /** @type {PromiseWithResolvers<void>} */
        const { promise: readGate, resolve } = Promise.withResolvers();
        releaseRead = resolve;
        await readGate;
        return JSON.stringify({ held: oldHeld });
      });
      const latest = { at: NOW, features: { price: 61375 } };
      const pending = held.getStatusAsync(latest);
      await readStarted;
      held.set({ ...BUY_HELD, cost: 761.99 });
      releaseRead();
      const status = await pending;
      assert.equal(status.cost, 761.99, 'a stale in-flight read must not be returned after a write');
      assert.equal((await held.getStatusAsync(latest)).cost, 761.99, 'the stale read must not populate cache');
    });

    it('detects an equal-size replacement with a new inode', async () => {
      const statePath = path.join(tmpDir, 'up-dip-held-inode.json');
      const first = { ...BUY_HELD, openedAt: NOW, contract: { floor: 60200, ceiling: 62200, range: 2000, maxPayout: 1000, expiry: NOW + 60_000 } };
      const second = { ...first, cost: 752.99 };
      const firstBytes = JSON.stringify({ held: first });
      const secondBytes = JSON.stringify({ held: second });
      assert.equal(firstBytes.length, secondBytes.length);
      fs.writeFileSync(statePath, firstBytes);
      const held = createUpDipHeld({ statePath, readJSON, writeJSON, getCandles: () => [], getHalfSpread: () => 0, clock: () => NOW });
      const latest = { at: NOW, features: { price: 61375 } };
      assert.equal((await held.getStatusAsync(latest)).cost, first.cost);
      const replacement = `${statePath}.replacement`;
      fs.writeFileSync(replacement, secondBytes);
      fs.renameSync(replacement, statePath);
      assert.equal((await held.getStatusAsync(latest)).cost, second.cost);
    });

    it('leaves corrupt async state in place and logs once for its signature', async () => {
      const statePath = path.join(tmpDir, 'up-dip-held-corrupt.json');
      const errors = [];
      fs.writeFileSync(statePath, '{broken');
      const held = createUpDipHeld({ statePath, readJSON, writeJSON, getCandles: () => [], getHalfSpread: () => 0, clock: () => NOW, logger: { warn: () => {}, error: (...args) => errors.push(args) } });
      const latest = { at: NOW, features: { price: 61375 } };
      assert.equal(await held.getStatusAsync(latest), null);
      assert.equal(await held.getStatusAsync(latest), null);
      assert.equal(fs.readFileSync(statePath, 'utf8'), '{broken');
      assert.equal(fs.readdirSync(tmpDir).some((name) => name.startsWith('up-dip-held-corrupt.json.corrupt-')), false);
      assert.equal(errors.length, 1);
    });
  });

  describe('source-switch readLastArchiveAsync', () => {
    it('caches by archive dir signature, skips incomplete archives, and invalidates on new archive or removal', async (t) => {
      const archiveRoot = path.join(tmpDir, 'updown', 'archive');
      assert.equal(await assertNoSyncFs(t, () => readLastArchiveAsync(tmpDir)), null);

      const dir1 = path.join(archiveRoot, 'source-coinbase-1');
      const dirIncomplete = path.join(archiveRoot, 'source-coinbase-incomplete');
      const dirCorrupt = path.join(archiveRoot, 'source-coinbase-corrupt');
      fs.mkdirSync(dir1, { recursive: true });
      fs.mkdirSync(dirIncomplete, { recursive: true });
      fs.mkdirSync(dirCorrupt, { recursive: true });
      fs.writeFileSync(path.join(dir1, 'summary.json'), JSON.stringify({ from: 'coinbase', to: 'cryptocom', archivedAt: 1000 }));
      fs.writeFileSync(path.join(dirCorrupt, 'summary.json'), '{bad json');

      const readdirSpy = t.mock.method(fs.promises, 'readdir');
      const readFileSpy = t.mock.method(fs.promises, 'readFile');
      const first = await assertNoSyncFs(t, () => readLastArchiveAsync(tmpDir));
      assert.deepEqual(first, { from: 'coinbase', to: 'cryptocom', archivedAt: 1000 });
      assert.equal(readdirSpy.mock.callCount(), 1);
      const coldReads = readFileSpy.mock.callCount();
      assert.ok(coldReads >= 1);

      // Warm cache hit skips both readdir and readFile.
      const second = await readLastArchiveAsync(tmpDir);
      assert.deepEqual(second, first);
      assert.equal(readdirSpy.mock.callCount(), 1);
      assert.equal(readFileSpy.mock.callCount(), coldReads);

      // Adding a new archive invalidates cache via archiveRoot mtime change.
      const dir2 = path.join(archiveRoot, 'source-cryptocom-2');
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir2, 'summary.json'), JSON.stringify({ from: 'cryptocom', to: 'coinbase', archivedAt: 2000 }));
      bumpMtime(archiveRoot);
      const third = await readLastArchiveAsync(tmpDir);
      assert.deepEqual(third, { from: 'cryptocom', to: 'coinbase', archivedAt: 2000 });
      assert.equal(readdirSpy.mock.callCount(), 2);

      // archiveAndReset invalidates cache even within same mtime tick.
      const scorecardDir = path.join(tmpDir, 'updown', 'scorecard');
      await archiveAndReset({
        from: 'coinbase',
        to: 'cryptocom',
        DATA_DIR: tmpDir,
        state: { signalHistory: [], stability: {}, flushSetup: {}, perpBook: { realizedPnl: 0 } },
        scorecardDir,
        now: 3000,
      });
      const afterReset = await readLastArchiveAsync(tmpDir);
      assert.equal(afterReset?.archivedAt, 3000);
      assert.deepEqual(afterReset, readLastArchive(tmpDir));

      // Removing archive directory clears cache and returns null.
      fs.rmSync(archiveRoot, { recursive: true, force: true });
      assert.equal(await readLastArchiveAsync(tmpDir), null);
    });

    it('detects in-place child summary edits (123 -> 456) and newly completed child summaries even when archive root mtime/size is unchanged', async (t) => {
      const archiveRoot = path.join(tmpDir, 'updown', 'archive');
      const dir1 = path.join(archiveRoot, 'source-coinbase-1');
      const dirIncomplete = path.join(archiveRoot, 'source-coinbase-2');
      fs.mkdirSync(dir1, { recursive: true });
      fs.mkdirSync(dirIncomplete, { recursive: true });
      const summary1Path = path.join(dir1, 'summary.json');
      fs.writeFileSync(summary1Path, JSON.stringify({ from: 'coinbase', to: 'cryptocom', archivedAt: 123 }));

      const warm = await readLastArchiveAsync(tmpDir);
      assert.equal(warm?.archivedAt, 123);
      assert.deepEqual(warm, readLastArchive(tmpDir));

      // Overwrite existing child summary.json with same byte length (123 -> 456); archiveRoot dir mtime/size does not change.
      const rootStatBefore = fs.statSync(archiveRoot, { bigint: true });
      const readdirSpy = t.mock.method(fs.promises, 'readdir');
      fs.writeFileSync(summary1Path, JSON.stringify({ from: 'coinbase', to: 'cryptocom', archivedAt: 456 }));
      const rootStatAfter = fs.statSync(archiveRoot, { bigint: true });
      assert.equal(rootStatAfter.size, rootStatBefore.size);
      assert.equal(rootStatAfter.mtimeNs, rootStatBefore.mtimeNs);

      const afterEdit = await readLastArchiveAsync(tmpDir);
      assert.equal(afterEdit?.archivedAt, 456);
      assert.deepEqual(afterEdit, readLastArchive(tmpDir));
      assert.equal(readdirSpy.mock.callCount(), 0, 'child edit does not require re-listing archive root');

      // Completing an existing incomplete child directory also updates cache without archiveRoot mtime changing.
      fs.writeFileSync(path.join(dirIncomplete, 'summary.json'), JSON.stringify({ from: 'cryptocom', to: 'coinbase', archivedAt: 789 }));
      const afterComplete = await readLastArchiveAsync(tmpDir);
      assert.equal(afterComplete?.archivedAt, 789);
      assert.deepEqual(afterComplete, readLastArchive(tmpDir));
    });

    it('fences in-flight readLastArchiveAsync publication against concurrent archiveAndReset', async (t) => {
      const archiveRoot = path.join(tmpDir, 'updown', 'archive');
      const dir1 = path.join(archiveRoot, 'source-coinbase-1');
      fs.mkdirSync(dir1, { recursive: true });
      const summary1Path = path.join(dir1, 'summary.json');
      fs.writeFileSync(summary1Path, JSON.stringify({ from: 'coinbase', to: 'cryptocom', archivedAt: 123 }));

      /** @type {PromiseWithResolvers<void>} */
      const { promise: started, resolve: markStarted } = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const { promise: release, resolve: allowFinish } = Promise.withResolvers();
      const origReadFile = fs.promises.readFile;
      let intercepted = false;
      t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
        const result = await origReadFile(p, ...args);
        if (!intercepted && p === summary1Path) {
          intercepted = true;
          markStarted();
          await release;
        }
        return result;
      });

      // Start an async scan that reads 123 and pauses before publishing.
      const staleScan = readLastArchiveAsync(tmpDir);
      await started;

      // While staleScan is in flight, archiveAndReset publishes a newer archive (9999).
      await archiveAndReset({
        from: 'coinbase',
        to: 'cryptocom',
        DATA_DIR: tmpDir,
        state: { signalHistory: [], stability: {}, flushSetup: {}, perpBook: { realizedPnl: 0 } },
        scorecardDir: path.join(tmpDir, 'updown', 'scorecard'),
        now: 9999,
      });

      // Let the stale scan finish; its publication must be fenced so the cache is not poisoned with 123.
      allowFinish();
      await staleScan;

      const latest = await readLastArchiveAsync(tmpDir);
      assert.equal(latest?.archivedAt, 9999);
      assert.deepEqual(latest, readLastArchive(tmpDir));
    });
  });

  describe('provider-store listAsync/samplesAsync and route error parity', () => {
    it('caches reads, invalidates on mutation/restore, redacts secrets, and keeps ERR_INVALID_JSON parity', async (t) => {
      const providersPath = path.join(tmpDir, 'providers.json');
      const samplesFile = path.join(tmpDir, 'providers.sample.json');
      fs.writeFileSync(samplesFile, JSON.stringify({
        providers: {
          ollama: { id: 'ollama', type: 'api', name: 'Ollama', endpoint: 'http://127.0.0.1:11434/v1', apiKey: '', models: ['llama3'], defaultModel: 'llama3', enabled: true },
        },
      }));
      const store = createProviderStore({ dataDir: tmpDir, samplesFile });

      // Missing providers.json returns empty list without error.
      assert.deepEqual(await assertNoSyncFs(t, () => store.listAsync()), { activeProvider: null, providers: [] });

      // Write providers.json and verify caching.
      fs.writeFileSync(providersPath, JSON.stringify({
        activeProvider: 'p1',
        providers: {
          p1: { id: 'p1', type: 'api', name: 'Provider 1', endpoint: 'http://127.0.0.1:8080/v1', apiKey: 'sk-secret-value', models: ['m1'], defaultModel: 'm1', enabled: true },
        },
      }));

      const readSpy = t.mock.method(fs.promises, 'readFile');
      const first = await assertNoSyncFs(t, () => store.listAsync());
      assert.equal(first.activeProvider, 'p1');
      assert.equal(readSpy.mock.callCount(), 1);

      // Warm cache hit does not re-read.
      await store.listAsync();
      assert.equal(readSpy.mock.callCount(), 1);

      // samplesAsync reads samples once then caches.
      const samples1 = await store.samplesAsync();
      assert.equal(samples1.length, 1);
      assert.equal(readSpy.mock.callCount(), 2);
      const samples2 = await store.samplesAsync();
      assert.equal(samples2.length, 1);
      assert.equal(readSpy.mock.callCount(), 2);

      // Mount routes and verify redaction + zero sync fs.
      const app = createFakeApp();
      registerAiRoutes(app, { providers: store });
      registerUpdownRoutes(app, {
        updownService: { getStatus: () => ({ priceSource: 'coinbase', stateSource: 'coinbase' }) },
        tradeLog: /** @type {any} */ ({}),
        visionClient: /** @type {any} */ ({}),
        readScorecardAnalysis: /** @type {any} */ (async () => ({})),
        DATA_DIR: tmpDir,
        providers: store,
      });

      const listRes = await assertNoSyncFs(t, () => invoke(app, 'GET /api/providers'));
      assert.equal(listRes.statusCode, 200);
      assert.ok(!JSON.stringify(listRes.body).includes('sk-secret-value'));

      const updownProvRes = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/providers'));
      assert.equal(updownProvRes.statusCode, 200);
      assert.equal(updownProvRes.body.providers.length, 1);

      // Corrupt providers.json: GET /api/providers propagates ERR_INVALID_JSON while GET /api/updown/providers returns [].
      fs.writeFileSync(providersPath, '{"broken":');
      bumpMtime(providersPath);
      await assert.rejects(() => store.listAsync(), { code: 'ERR_INVALID_JSON' });
      await assert.rejects(() => invoke(app, 'GET /api/providers'), { code: 'ERR_INVALID_JSON' });

      const updownErrRes = await invoke(app, 'GET /api/updown/providers');
      assert.equal(updownErrRes.statusCode, 200);
      assert.deepEqual(updownErrRes.body, { success: true, providers: [] });
    });
  });

  describe('keys-routes GET /api/:exchange/keys', () => {
    it('caches key flags by size:mtimeMs, invalidates on external edit/delete, and avoids sync fs', async (t) => {
      const originalGetExchangeKeysPath = fundPaths.getExchangeKeysPath;
      const keysRoutesPath = require.resolve('../src/routes/keys-routes');
      try {
        fundPaths.getExchangeKeysPath = (exchange) => path.join(tmpDir, `${exchange}-keys.json`);
        delete require.cache[keysRoutesPath];
        const registerFreshKeysRoutes = require(keysRoutesPath);

        const app = createFakeApp();
        registerFreshKeysRoutes(app, { writeJSON });

        const keysPath = path.join(tmpDir, 'gemini-keys.json');
        // ENOENT returns configured: false without sync fs.
        const missing = await assertNoSyncFs(t, () => invoke(app, 'GET /api/:exchange/keys', { params: { exchange: 'gemini' } }));
        assert.deepEqual(missing.body, { configured: false, keys: null });

        fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'secret-key-123456', apiSecret: 'secret-val-123456', createdAt: '2026-01-01T00:00:00Z' }));
        const readSpy = t.mock.method(fs.promises, 'readFile');
        const first = await assertNoSyncFs(t, () => invoke(app, 'GET /api/:exchange/keys', { params: { exchange: 'gemini' } }));
        assert.deepEqual(first.body, { configured: true, fields: { apiKey: true, apiSecret: true }, createdAt: '2026-01-01T00:00:00Z' });
        assert.equal(readSpy.mock.callCount(), 1);

        // Warm cache hit skips readFile.
        const second = await invoke(app, 'GET /api/:exchange/keys', { params: { exchange: 'gemini' } });
        assert.deepEqual(second.body, first.body);
        assert.equal(readSpy.mock.callCount(), 1);

        // External restore invalidates cache.
        fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'new-key-123456', apiSecret: 'new-val-123456', createdAt: '2026-02-01T00:00:00Z' }));
        bumpMtime(keysPath);
        const updated = await invoke(app, 'GET /api/:exchange/keys', { params: { exchange: 'gemini' } });
        assert.equal(updated.body.createdAt, '2026-02-01T00:00:00Z');
        assert.equal(readSpy.mock.callCount(), 2);

        // Corrupt JSON clears cache and returns HTTP 500 with KEYS_CORRUPT.
        fs.writeFileSync(keysPath, '{bad');
        bumpMtime(keysPath, 4_000);
        const corrupt = await invoke(app, 'GET /api/:exchange/keys', { params: { exchange: 'gemini' } });
        assert.equal(corrupt.statusCode, 500);
        assert.equal(corrupt.body.configured, false);
        assert.equal(corrupt.body.code, 'KEYS_CORRUPT');

        // ENOENT returns configured: false.
        fs.rmSync(keysPath);
        const gone = await invoke(app, 'GET /api/:exchange/keys', { params: { exchange: 'gemini' } });
        assert.deepEqual(gone.body, { configured: false, keys: null });
      } finally {
        fundPaths.getExchangeKeysPath = originalGetExchangeKeysPath;
        delete require.cache[keysRoutesPath];
      }
    });
  });

  describe('GET /api/updown/up-dip and GET /api/updown/config end-to-end', () => {
    it('serves exact payloads with zero sync fs calls', async (t) => {
      const updownDir = path.join(tmpDir, 'updown');
      fs.mkdirSync(path.join(updownDir, 'archive', 'source-coinbase-1'), { recursive: true });
      fs.writeFileSync(path.join(updownDir, 'archive', 'source-coinbase-1', 'summary.json'), JSON.stringify({ from: 'coinbase', to: 'cryptocom', archivedAt: 4200 }));
      const reportPath = path.join(updownDir, 'up-dip-report.json');
      fs.writeFileSync(reportPath, JSON.stringify({ method: 'm', spread: 35, from: '2026-01-01', split: '2026-06-01', to: '2026-10-01', defaults: { train: { cycles: 1, winRate: 1, pnl: 10, worst: 0, maxDrawdown: 0 }, test: { cycles: 1, winRate: 1, pnl: 10, worst: 0, maxDrawdown: 0 } } }));

      const quotesPath = path.join(updownDir, 'app-quotes.json');
      const heldPath = path.join(updownDir, 'up-dip-held.json');
      const appQuotes = createAppQuotes({
        statePath: quotesPath, readJSON, writeJSON,
        getLatest: () => ({ coinbase: { value: 61140, at: NOW - 400 }, index: null }),
        clock: () => NOW, logger: { warn: () => {}, error: () => {} },
      });
      appQuotes.record(MANUAL_QUOTE);
      const getHalfSpread = (range) => appQuotes.halfSpread(range).value;
      const getHalfSpreadAsync = async (range) => (await appQuotes.halfSpreadAsync(range)).value;
      const upDipPaper = createUpDipPaper({ statePath: path.join(updownDir, 'paper.json'), backtestPath: reportPath, getHalfSpread, getHalfSpreadAsync, getCandles: () => [], writeJSON });
      const upDipShadow = createUpDipPaper({ statePath: path.join(updownDir, 'shadow.json'), getHalfSpread, getHalfSpreadAsync, getCandles: () => [], writeJSON });
      const upDipSwing = createUpDipPaper({ statePath: path.join(updownDir, 'swing.json'), backtestPath: reportPath, getHalfSpread, getHalfSpreadAsync, getCandles: () => [], writeJSON });
      const upDipHeld = createUpDipHeld({ statePath: heldPath, readJSON, writeJSON, getCandles: () => [], getHalfSpread, getHalfSpreadAsync, clock: () => NOW });
      upDipHeld.set(BUY_HELD);

      const app = createFakeApp();
      registerUpdownRoutes(app, {
        updownService: { getStatus: () => ({ priceSource: 'coinbase', stateSource: 'coinbase' }) },
        upDipPaper, upDipShadow, upDipSwing, upDipHeld, appQuotes,
        tradeLog: /** @type {any} */ ({}),
        visionClient: /** @type {any} */ ({}),
        readScorecardAnalysis: /** @type {any} */ (async () => ({})),
        DATA_DIR: tmpDir,
        providers: createProviderStore({ dataDir: tmpDir }),
      });

      const upDipRes = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/up-dip'));
      assert.equal(upDipRes.statusCode, 200);
      assert.equal(upDipRes.body.success, true);
      assert.equal(upDipRes.body.backtest.to, '2026-10-01');
      assert.equal(upDipRes.body.swing.backtest.to, '2026-10-01');
      assert.equal(upDipRes.body.quotes.spread[2000].value, 49);
      assert.equal(upDipRes.body.held.cost, 751.99);

      const configRes = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/config'));
      assert.equal(configRes.statusCode, 200);
      assert.deepEqual(configRes.body, {
        success: true,
        priceSource: 'coinbase',
        stateSource: 'coinbase',
        lastArchive: { from: 'coinbase', to: 'cryptocom', archivedAt: 4200 },
      });
    });
  });

  describe('GET /api/updown/trades and PUT /api/updown/trades/:id async cached reads', () => {
    it('serves post-write GET/PUT with zero sync fs calls, reuses cache without disk re-reads, and invalidates on external restore', async (t) => {
      const tradesPath = path.join(tmpDir, 'updown-trades.json');
      const tradeLog = createTradeLog({ path: tradesPath, writeJSONAsync });
      const app = createFakeApp();
      registerUpdownRoutes(app, {
        updownService: { getTradeContext: () => ({}), getStatus: () => ({ priceSource: 'coinbase', stateSource: 'coinbase' }) },
        tradeLog,
        visionClient: /** @type {any} */ ({}),
        readScorecardAnalysis: /** @type {any} */ (async () => ({})),
        DATA_DIR: tmpDir,
        providers: createProviderStore({ dataDir: tmpDir }),
      });

      const addRes = await invoke(app, 'POST /api/updown/trades', {
        body: { cost: 100, returnAmount: 150, direction: 'up', note: 'initial' },
      });
      assert.equal(addRes.statusCode, 200);
      const id = addRes.body.trade.id;

      const readSpy = t.mock.method(fs.promises, 'readFile');
      const diskRev1 = crypto.createHash('sha256').update(fs.readFileSync(tradesPath, 'utf8')).digest('hex').slice(0, 16);

      // Post-add GET hits refreshed cache with zero sync fs and zero readFile calls.
      const get1 = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/trades'));
      assert.equal(get1.statusCode, 200);
      assert.equal(get1.body.items.length, 1);
      assert.equal(get1.body.revision, diskRev1);
      assert.equal(readSpy.mock.callCount(), 0);

      // PUT uses getAsync() + update() with zero sync fs and keeps cache warm.
      const putRes = await assertNoSyncFs(t, () => invoke(app, 'PUT /api/updown/trades/:id', {
        params: { id: String(id) },
        body: { returnAmount: 180, note: 'edited' },
      }));
      assert.equal(putRes.statusCode, 200);
      assert.equal(putRes.body.trade.pnl, 80);
      assert.equal(readSpy.mock.callCount(), 0);

      const diskRev2 = crypto.createHash('sha256').update(fs.readFileSync(tradesPath, 'utf8')).digest('hex').slice(0, 16);
      const get2 = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/trades'));
      assert.equal(get2.statusCode, 200);
      assert.equal(get2.body.items[0].note, 'edited');
      assert.equal(get2.body.summary.totalPnl, 80);
      assert.equal(get2.body.revision, diskRev2);
      assert.notEqual(get2.body.revision, get1.body.revision);
      assert.equal(readSpy.mock.callCount(), 0);

      // External backup restore invalidates cache and triggers exactly one async readFile.
      const restored = {
        trades: [
          { id: 1, date: '2026-03-01', cost: 100, returnAmount: 180, pnl: 80, direction: 'up', note: 'edited' },
          { id: 2, date: '2026-03-02', cost: 50, returnAmount: 30, pnl: -20, direction: 'down', note: 'restored' },
        ],
        nextId: 3,
      };
      fs.writeFileSync(tradesPath, JSON.stringify(restored, null, 2));
      bumpMtime(tradesPath);

      const afterRestore = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/trades'));
      assert.equal(afterRestore.statusCode, 200);
      assert.equal(afterRestore.body.items.length, 2);
      assert.equal(afterRestore.body.summary.totalPnl, 60);
      assert.equal(readSpy.mock.callCount(), 1);

      // Warm read after restore hits cache again.
      const warmAfterRestore = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/trades'));
      assert.equal(warmAfterRestore.body.revision, afterRestore.body.revision);
      assert.equal(readSpy.mock.callCount(), 1);
    });

    it('preserves a same-length atomically restored backup that lands between write completion and post-write stat', async (t) => {
      const tradesPath = path.join(tmpDir, 'updown-trades.json');
      const tradeLog = createTradeLog({ path: tradesPath, writeJSONAsync });
      const app = createFakeApp();
      registerUpdownRoutes(app, {
        updownService: { getTradeContext: () => ({}), getStatus: () => ({ priceSource: 'coinbase', stateSource: 'coinbase' }) },
        tradeLog,
        visionClient: /** @type {any} */ ({}),
        readScorecardAnalysis: /** @type {any} */ (async () => ({})),
        DATA_DIR: tmpDir,
        providers: createProviderStore({ dataDir: tmpDir }),
      });

      const addRes = await invoke(app, 'POST /api/updown/trades', {
        body: { cost: 100, returnAmount: 150, direction: 'up', note: 'AAAA' },
      });
      assert.equal(addRes.statusCode, 200);
      const id = addRes.body.trade.id;

      const initialRaw = fs.readFileSync(tradesPath, 'utf8');
      const restoredRaw = initialRaw.replace('"note": "AAAA"', '"note": "BBBB"');
      const restoredRevision = crypto.createHash('sha256').update(restoredRaw).digest('hex').slice(0, 16);

      const origStat = fs.promises.stat;
      /** @type {PromiseWithResolvers<void>} */
      const { promise: statPaused, resolve: markStatPaused } = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const { promise: releaseStat, resolve: allowStatFinish } = Promise.withResolvers();
      let intercepted = false;

      t.mock.method(fs.promises, 'stat', async (p, ...args) => {
        if (!intercepted && p === tradesPath && fs.readFileSync(tradesPath, 'utf8').includes('"note": "CCCC"')) {
          intercepted = true;
          markStatPaused();
          await releaseStat;
        }
        return origStat.call(fs.promises, p, ...args);
      });

      const putNotePromise = invoke(app, 'PUT /api/updown/trades/:id', {
        params: { id: String(id) },
        body: { note: 'CCCC' },
      });
      await statPaused;

      // Atomically replace tradesPath with a same-length restored backup (BBBB) before post-write stat runs.
      const writtenRaw = fs.readFileSync(tradesPath, 'utf8');
      assert.equal(Buffer.byteLength(restoredRaw, 'utf8'), Buffer.byteLength(writtenRaw, 'utf8'));
      const backupTmp = path.join(tmpDir, 'restored-backup.tmp');
      fs.writeFileSync(backupTmp, restoredRaw);
      fs.renameSync(backupTmp, tradesPath);

      allowStatFinish();
      const putNoteRes = await putNotePromise;
      assert.equal(putNoteRes.statusCode, 200);

      // GET must observe the restored BBBB note and its exact revision (not stale CCCC).
      const getAfterRestore = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/trades'));
      assert.equal(getAfterRestore.statusCode, 200);
      assert.equal(getAfterRestore.body.items[0].note, 'BBBB');
      assert.equal(getAfterRestore.body.revision, restoredRevision);

      // A subsequent unrelated direction update must preserve the restored BBBB note.
      const putDirRes = await assertNoSyncFs(t, () => invoke(app, 'PUT /api/updown/trades/:id', {
        params: { id: String(id) },
        body: { direction: 'down' },
      }));
      assert.equal(putDirRes.statusCode, 200);
      assert.equal(putDirRes.body.trade.direction, 'down');
      assert.equal(putDirRes.body.trade.note, 'BBBB');

      const finalGet = await assertNoSyncFs(t, () => invoke(app, 'GET /api/updown/trades'));
      assert.equal(finalGet.statusCode, 200);
      assert.equal(finalGet.body.items[0].direction, 'down');
      assert.equal(finalGet.body.items[0].note, 'BBBB');
      assert.equal(JSON.parse(fs.readFileSync(tradesPath, 'utf8')).trades[0].note, 'BBBB');
    });
  });
});
