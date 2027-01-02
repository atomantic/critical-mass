const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTradeLog } = require('../../../src/updown/trade-log');
const { APP_SOURCE } = require('../../../src/updown/app-order-history');
const { writeJSONAsync } = require('../../../src/shared-utils');

const sha16 = (content) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);

describe('createTradeLog', () => {
  let dir, file, log;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-log-'));
    file = path.join(dir, 'trades.json');
    log = createTradeLog({ path: file, writeJSON: (p, d) => fs.writeFileSync(p, JSON.stringify(d)) });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('returns empty list for missing file', () => {
    assert.deepEqual(log.list(), []);
  });

  it('throws with recovery hint for corrupt file', () => {
    fs.writeFileSync(file, '{bad');
    fs.writeFileSync(`${file}.tmp`, '{}');
    assert.throws(() => log.list(), /corrupted.*recovery file may exist/);
  });

  it('reports malformed ledger containers on sync and async paths without overwriting them', async () => {
    fs.writeFileSync(`${file}.tmp`, '{}');
    const diagnostic = /Trades file is corrupted or incomplete: .*restore from backup.*recovery file may exist/;
    for (const content of ['null', '[]', '7', '{}', '{"trades":null}', '{"trades":{}}']) {
      fs.writeFileSync(file, content);
      assert.throws(() => log.snapshot(), diagnostic, content);
      await assert.rejects(() => log.snapshotAsync(), diagnostic, content);
      await assert.rejects(() => log.add({ cost: 10, returnAmount: 12, exitTime: null }), diagnostic, content);
      assert.equal(fs.readFileSync(file, 'utf8'), content);
    }
  });

  it('allocates above existing ids and honors an advanced counter after deletions', async () => {
    const input = { cost: 10, returnAmount: 12, exitTime: null };
    for (const [nextId, expected] of [[undefined, 4], [2, 4], [3, 4], [5.5, 4], [7, 7]]) {
      fs.writeFileSync(file, JSON.stringify({ trades: [{ id: 3 }, { id: 1 }], nextId }));
      const trade = await log.add(input);
      assert.equal(trade.id, expected);
      assert.deepEqual(log.list().map(row => row.id), [3, 1, expected]);
      assert.equal((await log.add(input)).id, expected + 1);
    }
  });

  it('preserves the ledger when there is no safe integer id left', async () => {
    const content = JSON.stringify({ trades: [{ id: Number.MAX_SAFE_INTEGER }] });
    fs.writeFileSync(file, content);
    await assert.rejects(
      () => log.add({ cost: 10, returnAmount: 12, exitTime: null }),
      /trade IDs are exhausted/,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  });

  it('adds trades with allocated ids and inferred direction', async () => {
    const ctx = { latestSignal: { type: 'STRONG_BUY', score: 1, confidence: 2 }, lastPrice: 100 };
    const a = await log.add({ cost: 10, returnAmount: 15, exitTime: null }, { ctx });
    const b = await log.add({ cost: 10, returnAmount: 5, direction: 'down', exitTime: null }, { ctx });
    assert.equal(a.id, 1);
    assert.equal(b.id, 2);
    assert.equal(a.direction, 'up');
    assert.equal(a.pnl, 5);
    assert.equal(a.btcPriceAtEntry, 100);
    assert.equal(a.entryTimeSource, 'logged');
    assert.equal(b.manualOverride, true);
  });

  it('uses operator entry time and price lookup', async () => {
    const t = await log.add({ cost: 1, returnAmount: 2, exitTime: null, boughtAtMs: 1000 }, { getPriceAt: () => 42 });
    assert.equal(t.entryTimeSource, 'operator');
    assert.equal(t.btcPriceAtEntry, 42);
  });

  it('updates, summarizes and removes', async () => {
    await log.add({ cost: 10, returnAmount: 15, direction: 'up', exitTime: null });
    await log.add({ cost: 10, returnAmount: 5, direction: 'down', exitTime: null });
    const upd = await log.update(2, { returnAmount: 20 });
    assert.equal(upd.pnl, 10);
    assert.equal(await log.update(99, {}), null);
    const s = log.summary();
    assert.equal(s.count, 2);
    assert.equal(s.wins, 2);
    assert.equal(s.upWinRate, 100);
    assert.equal(s.totalPnl, 15);
    assert.equal(await log.remove(1), true);
    assert.equal(await log.remove(1), false);
    assert.equal(log.has(2), true);
  });

  it('clears the direction and an operator buy time on an explicit null (#3175)', async () => {
    const t = await log.add({ cost: 1, returnAmount: 2, direction: 'up', exitTime: null, boughtAtMs: 1000 }, { getPriceAt: () => 42 });
    const kept = await log.update(t.id, { note: 'x', direction: undefined, boughtAtMs: undefined });
    assert.equal(kept.direction, 'up');
    assert.equal(kept.entryTimeSource, 'operator');

    const cleared = await log.update(t.id, { direction: null, boughtAtMs: null }, { getPriceAt: (ms) => (ms === Date.parse(t.loggedAt) ? 50 : 42) });
    assert.equal(cleared.direction, null);
    assert.equal(cleared.entryTimeSource, 'logged');
    assert.equal(cleared.entryTime, t.loggedAt);
    assert.equal(cleared.btcPriceAtEntry, 50);
    assert.deepEqual(log.get(t.id), cleared);
  });

  it('leaves a logged or app-imported entry time alone when the buy time is null', async () => {
    const t = await log.add({ cost: 1, returnAmount: 2, exitTime: null }, { ctx: { lastPrice: 100 } });
    const same = await log.update(t.id, { boughtAtMs: null }, { getPriceAt: () => 42 });
    assert.equal(same.entryTime, t.entryTime);
    assert.equal(same.btcPriceAtEntry, 100);
    fs.writeFileSync(file, JSON.stringify({ trades: [{ ...t, entryTimeSource: 'app' }], nextId: 2 }));
    assert.equal((await log.update(t.id, { boughtAtMs: null }, { getPriceAt: () => 42 })).entryTimeSource, 'app');
  });

  it('keeps the stored entry when an edit resends the same buy minute (#3439)', async () => {
    const buyMs = Date.parse('2026-11-01T12:34:00.000Z');
    const t = await log.add({ cost: 1, returnAmount: 2, exitTime: null, boughtAtMs: buyMs }, { getPriceAt: () => 81234.5, ctx: { priceSource: 'coinbase' } });
    const noPrice = () => null;
    const edited = await log.update(t.id, { note: 'typo fix', boughtAtMs: buyMs }, { getPriceAt: noPrice, ctx: { priceSource: 'cryptocom' } });
    assert.equal(edited.note, 'typo fix');
    assert.equal(edited.entryTime, t.entryTime);
    assert.equal(edited.entryTimeSource, 'operator');
    assert.equal(edited.btcPriceAtEntry, 81234.5);
    assert.equal(edited.priceSource, 'coinbase');
  });

  it('re-prices when the buy minute changes and restamps priceSource (#3439)', async () => {
    const buyMs = Date.parse('2026-11-01T12:34:00.000Z');
    const t = await log.add({ cost: 1, returnAmount: 2, exitTime: null, boughtAtMs: buyMs }, { getPriceAt: () => 81234.5, ctx: { priceSource: 'coinbase' } });
    const moved = await log.update(t.id, { boughtAtMs: buyMs + 60000 }, { getPriceAt: () => 90000, ctx: { priceSource: 'cryptocom' } });
    assert.equal(moved.entryTime, new Date(buyMs + 60000).toISOString());
    assert.equal(moved.btcPriceAtEntry, 90000);
    assert.equal(moved.priceSource, 'cryptocom');
  });

  it('picks up a price on a buy time that has none stored yet (#3439)', async () => {
    const buyMs = Date.parse('2026-11-01T12:34:00.000Z');
    const t = await log.add({ cost: 1, returnAmount: 2, exitTime: null, boughtAtMs: buyMs }, { getPriceAt: () => null });
    assert.equal(t.btcPriceAtEntry, null);
    const priced = await log.update(t.id, { boughtAtMs: buyMs }, { getPriceAt: () => 77000, ctx: { priceSource: 'coinbase' } });
    assert.equal(priced.btcPriceAtEntry, 77000);
    assert.equal(priced.priceSource, 'coinbase');
  });

  it('keeps pnl at cents so an unchanged edit does not perturb an imported trade', async () => {
    const t = await log.add({ cost: 1285.98, returnAmount: 1507.02, direction: 'up', exitTime: null });
    assert.equal(t.pnl, 221.04);
    assert.equal((await log.update(t.id, { note: 'edited', cost: 1285.98, returnAmount: 1507.02 })).pnl, 221.04);
  });

  it('caches summary alongside the file-stat cache and invalidates on writes', async () => {
    await log.add({ cost: 100, returnAmount: 150, direction: 'up', exitTime: null });
    const first = log.summary();
    const second = log.summary();
    assert.strictEqual(first, second);
    assert.equal(first.count, 1);
    assert.equal(first.totalPnl, 50);

    await log.add({ cost: 100, returnAmount: 80, direction: 'down', exitTime: null });
    const afterAdd = log.summary();
    assert.notStrictEqual(afterAdd, first);
    assert.equal(afterAdd.count, 2);
    assert.equal(afterAdd.totalPnl, 30);
    assert.strictEqual(log.summary(), afterAdd);
  });

  it('refreshes cache after mutations with writeJSONAsync without re-reading disk and preserves exact revision parity', async (t) => {
    const asyncLog = createTradeLog({ path: file, writeJSONAsync });
    const readSpy = t.mock.method(fs.promises, 'readFile');

    const added = await asyncLog.add({ cost: 50, returnAmount: 80, direction: 'up', note: '📈 dip buy — café', exitTime: null });
    assert.equal(readSpy.mock.callCount(), 0);

    const snap1 = await asyncLog.snapshotAsync();
    assert.equal(readSpy.mock.callCount(), 0, 'snapshotAsync after add reuses refreshed cache');
    assert.equal(snap1.trades.length, 1);
    assert.equal(snap1.revision, sha16(fs.readFileSync(file, 'utf8')));
    assert.deepEqual(await asyncLog.getAsync(added.id), added);
    assert.equal(readSpy.mock.callCount(), 0, 'getAsync reuses refreshed cache');

    const updated = await asyncLog.update(added.id, { returnAmount: 95, note: 'updated café' });
    assert.equal(updated.pnl, 45);
    const snap2 = await asyncLog.snapshotAsync();
    assert.equal(readSpy.mock.callCount(), 0, 'snapshotAsync after update reuses refreshed cache');
    assert.equal(snap2.revision, sha16(fs.readFileSync(file, 'utf8')));
    assert.notEqual(snap2.revision, snap1.revision);

    assert.equal(await asyncLog.remove(added.id), true);
    const snap3 = await asyncLog.snapshotAsync();
    assert.equal(readSpy.mock.callCount(), 0, 'snapshotAsync after remove reuses refreshed cache');
    assert.equal(snap3.trades.length, 0);
    assert.equal(snap3.revision, sha16(fs.readFileSync(file, 'utf8')));
  });

  it('deduplicates concurrent snapshotAsync() cache misses into a single disk read', async (t) => {
    const writer = createTradeLog({ path: file, writeJSONAsync });
    await writer.add({ cost: 100, returnAmount: 140, direction: 'up', exitTime: null });

    // Fresh instance has a cold cache.
    const coldLog = createTradeLog({ path: file, writeJSONAsync });
    const origReadFile = fs.promises.readFile;
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const { promise: release, resolve: allowFinish } = Promise.withResolvers();
    let readCount = 0;

    t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
      if (p === file) {
        readCount++;
        markStarted();
        await release;
      }
      return origReadFile(p, ...args);
    });

    const p1 = coldLog.snapshotAsync();
    await started;
    const p2 = coldLog.snapshotAsync();
    const p3 = coldLog.snapshotAsync();
    allowFinish();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(readCount, 1, 'concurrent misses with identical stat signature must share one readFile');
    assert.equal(r1.revision, r2.revision);
    assert.equal(r2.revision, r3.revision);
    assert.strictEqual(r1.summary, r2.summary);
    assert.strictEqual(r2.summary, r3.summary);
  });

  it('fences a slow pre-mutation async read so it cannot overwrite post-mutation cache', async (t) => {
    const seedLog = createTradeLog({ path: file, writeJSONAsync });
    await seedLog.add({ cost: 10, returnAmount: 20, direction: 'up', exitTime: null });

    const asyncLog = createTradeLog({ path: file, writeJSONAsync });
    const origStat = fs.promises.stat;
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const { promise: release, resolve: allowFinish } = Promise.withResolvers();
    let intercepted = false;

    t.mock.method(fs.promises, 'stat', async (p, ...args) => {
      const st = await origStat(p, ...args);
      if (!intercepted && p === file) {
        intercepted = true;
        markStarted();
        await release;
      }
      return st;
    });

    // Start a slow read that captures the pre-mutation stat (epoch 0) and pauses.
    const slowRead = asyncLog.snapshotAsync();
    await started;

    // A mutation completes while slowRead is paused, incrementing writeEpoch and caching 2 trades.
    await asyncLog.add({ cost: 30, returnAmount: 50, direction: 'down', exitTime: null });

    // Spy on readFile after add(): neither slowRead's retry nor the follow-up read should re-read disk.
    const readSpy = t.mock.method(fs.promises, 'readFile');
    allowFinish();
    const slowResult = await slowRead;
    assert.equal(slowResult.trades.length, 2);

    const latest = await asyncLog.snapshotAsync();
    assert.equal(latest.trades.length, 2);
    assert.equal(latest.revision, sha16(fs.readFileSync(file, 'utf8')));
    assert.equal(readSpy.mock.callCount(), 0, 'fenced read retries into post-mutation cache without extra disk reads');
  });

  it('falls back to clearing cache when custom compact writeJSON differs in byte length', async (t) => {
    // Default `log` uses compact JSON.stringify(d).
    await log.add({ cost: 25, returnAmount: 40, direction: 'up', exitTime: null });
    const readSpy = t.mock.method(fs.promises, 'readFile');

    const snap = await log.snapshotAsync();
    assert.equal(readSpy.mock.callCount(), 1, 'compact writer size mismatch clears cache so next read hashes disk bytes');
    assert.equal(snap.revision, sha16(fs.readFileSync(file, 'utf8')));

    // Subsequent read hits cache.
    const warm = await log.snapshotAsync();
    assert.equal(readSpy.mock.callCount(), 1);
    assert.equal(warm.revision, snap.revision);
  });

  it('invalidates async cache on external restore and throws recovery hint on corrupt file', async () => {
    const asyncLog = createTradeLog({ path: file, writeJSONAsync });
    await asyncLog.add({ cost: 10, returnAmount: 15, direction: 'up', exitTime: null });
    const before = await asyncLog.snapshotAsync();
    assert.equal(before.trades.length, 1);

    // Simulate external backup restore replacing trades.json.
    const restored = { trades: [{ id: 1, cost: 10, returnAmount: 15, pnl: 5, direction: 'up' }, { id: 2, cost: 20, returnAmount: 10, pnl: -10, direction: 'down' }], nextId: 3 };
    fs.writeFileSync(file, JSON.stringify(restored, null, 2));
    const st = fs.statSync(file);
    const nextTime = new Date(st.mtimeMs + 2000);
    fs.utimesSync(file, nextTime, nextTime);

    const afterRestore = await asyncLog.snapshotAsync();
    assert.equal(afterRestore.trades.length, 2);
    assert.notEqual(afterRestore.revision, before.revision);

    // Corrupt file surfaces error + .tmp recovery hint asynchronously.
    fs.writeFileSync(file, '{corrupt');
    fs.writeFileSync(`${file}.tmp`, '{}');
    const st2 = fs.statSync(file);
    const nextTime2 = new Date(st2.mtimeMs + 4000);
    fs.utimesSync(file, nextTime2, nextTime2);
    await assert.rejects(() => asyncLog.snapshotAsync(), /corrupted.*recovery file may exist/);
  });

  it('invalidates cache when a same-length backup atomically replaces the file between write completion and post-write stat', async (t) => {
    const asyncLog = createTradeLog({ path: file, writeJSONAsync });
    const trade = await asyncLog.add({ cost: 100, returnAmount: 150, direction: 'up', note: 'AAAA', exitTime: null });
    const initialRaw = fs.readFileSync(file, 'utf8');
    const restoredRaw = initialRaw.replace('"note": "AAAA"', '"note": "BBBB"');
    assert.notEqual(restoredRaw, initialRaw);

    const origStat = fs.promises.stat;
    const { promise: statPaused, resolve: markStatPaused } = Promise.withResolvers();
    const { promise: releaseStat, resolve: allowStatFinish } = Promise.withResolvers();
    let intercepted = false;

    t.mock.method(fs.promises, 'stat', async (p, ...args) => {
      if (!intercepted && p === file && fs.readFileSync(file, 'utf8').includes('"note": "CCCC"')) {
        intercepted = true;
        markStatPaused();
        await releaseStat;
      }
      return origStat.call(fs.promises, p, ...args);
    });

    const editPromise = asyncLog.update(trade.id, { note: 'CCCC' });
    await statPaused;

    // Atomically replace with a same-length restored backup (BBBB instead of CCCC) before post-write stat runs.
    const writtenRaw = fs.readFileSync(file, 'utf8');
    assert.equal(Buffer.byteLength(restoredRaw, 'utf8'), Buffer.byteLength(writtenRaw, 'utf8'));
    const backupTmp = path.join(dir, 'restored-backup.tmp');
    fs.writeFileSync(backupTmp, restoredRaw);
    fs.renameSync(backupTmp, file);

    allowStatFinish();
    await editPromise;

    // Cache must NOT associate the restored inode with stale CCCC data/revision.
    const snap = await asyncLog.snapshotAsync();
    assert.equal(snap.trades[0].note, 'BBBB');
    assert.equal(snap.revision, sha16(restoredRaw));

    // A subsequent unrelated direction update must preserve the restored BBBB note.
    const afterDirectionEdit = await asyncLog.update(trade.id, { direction: 'down' });
    assert.equal(afterDirectionEdit.direction, 'down');
    assert.equal(afterDirectionEdit.note, 'BBBB');
    const finalSnap = await asyncLog.snapshotAsync();
    assert.equal(finalSnap.trades[0].note, 'BBBB');
    assert.equal(finalSnap.trades[0].direction, 'down');
    assert.equal(finalSnap.revision, sha16(fs.readFileSync(file, 'utf8')));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).trades[0].note, 'BBBB');
  });

  it('single-pass summarize() preserves all 12 fields, rounding, null win rates, fees, and APP_SOURCE count', () => {
    assert.deepEqual(log.summarize([]), {
      totalCost: 0,
      totalReturn: 0,
      totalPnl: 0,
      wins: 0,
      losses: 0,
      count: 0,
      upWinRate: null,
      downWinRate: null,
      upCount: 0,
      downCount: 0,
      totalFees: 0,
      appSourcedCount: 0,
    });

    const mixed = [
      { cost: 100, returnAmount: 150, pnl: 50, direction: 'up', source: APP_SOURCE, fees: 1.25 },
      { cost: 100, returnAmount: 100, pnl: 0, direction: 'up' },
      { cost: 100, returnAmount: 80, pnl: -20, direction: 'up', source: APP_SOURCE, fees: 0.75 },
      { cost: 50, returnAmount: 40, pnl: -10, direction: 'down' },
      { cost: 25, returnAmount: 35, pnl: 10, direction: null },
      { direction: 'down' }, // missing numeric fields: neither win nor loss
    ];

    assert.deepEqual(log.summarize(mixed), {
      totalCost: 375,
      totalReturn: 405,
      totalPnl: 30,
      wins: 2,
      losses: 3,
      count: 6,
      upWinRate: 33.33,
      downWinRate: 0,
      upCount: 3,
      downCount: 2,
      totalFees: 2,
      appSourcedCount: 2,
    });
  });
});
