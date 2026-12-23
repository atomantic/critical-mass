const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createTradeLog } = require('../../../src/updown/trade-log');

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

  it('keeps pnl at cents so an unchanged edit does not perturb an imported trade', async () => {
    const t = await log.add({ cost: 1285.98, returnAmount: 1507.02, direction: 'up', exitTime: null });
    assert.equal(t.pnl, 221.04);
    assert.equal((await log.update(t.id, { note: 'edited', cost: 1285.98, returnAmount: 1507.02 })).pnl, 221.04);
  });
});
