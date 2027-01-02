// @ts-check
/** createUpDipPaper.reset archives a whole book, then starts it empty and trading again. */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createUpDipPaper } = require('../../../src/updown/up-dip-paper');
const { writeJSON } = require('../../../src/shared-utils');

const NOW = Date.parse('2026-11-24T10:00:00.000Z');
const CONTRACT = { floor: 60600, ceiling: 62600, range: 2000, maxPayout: 1000, expiry: NOW + 86_400_000, expiryDate: '2026-11-28' };
// Priced before the spread existed, so the book is frozen until reset.
const OLD = {
  position: { contract: CONTRACT, contracts: 1, cost: 790.955, lastFillPrice: 62177.93, entryPrice: 62177.93, openedAt: NOW - 1000 },
  pending: null, lastBarTs: NOW - 60_000, cycles: Array.from({ length: 14 }, () => ({ pnl: 51.04 })), events: [], startedAt: 1,
  latest: { at: NOW - 30_000, features: { price: 61130.84 } }, totals: { cycles: 14, wins: 14, losses: 0, pnl: 714.55, worst: 25.36 }, gaps: 0,
};

let dir, statePath, archiveDir;
const open = (over = {}) => createUpDipPaper({ getCandles: () => [], getHalfSpread: () => 35, statePath, archiveDir, writeJSON, ...over });
const archives = () => (fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : []);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up-dip-reset-'));
  statePath = path.join(dir, 'up-dip-paper.json');
  archiveDir = path.join(dir, 'archive');
  fs.writeFileSync(statePath, JSON.stringify(OLD));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('up-dip paper reset', () => {
  it('archives the whole frozen book with its open loss, then resumes empty and stamped', () => {
    const paper = open();
    assert.equal(paper.getStatus().needsReset, true);
    const { archivePath, summary } = paper.reset({ now: NOW });

    const saved = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.deepEqual(saved.state, OLD);
    assert.deepEqual(saved.summary, summary);
    assert.deepEqual(summary, {
      book: 'up-dip-paper', archivedAt: NOW, pricing: null, closedCycles: 14, wins: 14, pnl: 714.55,
      openPosition: { contract: CONTRACT, contracts: 1, cost: 790.96, markBtc: 61130.84, pnl: -527.53, markedAt: NOW - 30_000 },
    });
    assert.equal(path.basename(archivePath), 'up-dip-paper-2026-11-24T10-00-00-000Z.json');
    assert.equal(fs.statSync(archivePath).mode & 0o777, 0o600);

    const fresh = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual([fresh.position, fresh.cycles, fresh.pricing], [null, [], { spread: true, source: 'cryptocom-index' }]);
    const status = paper.getStatus();
    assert.equal(status.needsReset, false);
    assert.equal(status.summary.cycles, 0);
    assert.deepEqual(status.archived, summary);
    assert.equal(open().getStatus().archived.pnl, 714.55, 'a fresh load still reads the archive');
  });

  it('archives a running book as it is in memory', () => {
    fs.rmSync(statePath);
    const paper = open();
    const { archivePath, summary } = paper.reset({ now: NOW });
    assert.equal(summary.closedCycles, 0);
    assert.equal(summary.openPosition, null);
    assert.equal(JSON.parse(fs.readFileSync(archivePath, 'utf8')).state.cycles.length, 0);
  });

  it('rejects overlapping resets across both writer flushes and releases after failure', async () => {
    let holdFlushes = true;
    const waiting = [];
    const asyncJsonWriter = {
      enqueue: () => {},
      flush: () => {
        if (!holdFlushes) return Promise.resolve();
        const { promise, resolve, reject } = Promise.withResolvers();
        waiting.push({ resolve, reject });
        return promise;
      },
    };
    const paper = open({ asyncJsonWriter });
    const reset = paper.reset({ now: NOW });
    assert.equal(waiting.length, 1, 'the first flush has started');
    assert.throws(() => paper.reset({ now: NOW + 1000 }), { code: 'UPDOWN_RESET_BUSY' });

    waiting[0].resolve();
    await Promise.resolve();
    assert.equal(waiting.length, 2, 'the archive write completed and the second flush has started');
    assert.throws(() => paper.reset({ now: NOW + 1000 }), { code: 'UPDOWN_RESET_BUSY' });
    waiting[1].reject(new Error('flush failed'));
    await assert.rejects(Promise.resolve(reset), /flush failed/);

    holdFlushes = false;
    const retried = await paper.reset({ now: NOW + 1000 });
    assert.equal(retried.summary.closedCycles, 0, 'the failed reset left its in-memory book resettable');
  });

  it('keeps the raw bytes of an unreadable book', () => {
    fs.writeFileSync(statePath, '{half a fi');
    const paper = open({ logger: { warn: () => {} } });
    assert.equal(paper.getStatus().needsReset, true);
    const { archivePath } = paper.reset({ now: NOW });
    const saved = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.equal(saved.raw, '{half a fi');
    assert.equal(saved.summary.unreadable, true);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).pricing.spread, true);
    assert.equal(paper.getStatus().archived.unreadable, true);
  });

  it('never overwrites an archive, and keeps the book when archiving fails', () => {
    const paper = open();
    paper.reset({ now: NOW });
    fs.writeFileSync(statePath, JSON.stringify(OLD));
    const again = open();
    assert.throws(() => again.reset({ now: NOW }));
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), OLD);
    assert.equal(again.getStatus().needsReset, true, 'still frozen');
    assert.equal(archives().length, 1);
  });

  it('refuses to reset a frozen book whose file cannot be read', () => {
    fs.writeFileSync(statePath, '{half a fi');
    const paper = open({ logger: { warn: () => {} } });
    fs.rmSync(statePath);
    fs.mkdirSync(statePath); // reading a directory fails with EISDIR, not ENOENT
    assert.throws(() => paper.reset({ now: NOW }), /EISDIR/);
    assert.equal(paper.getStatus().needsReset, true);
    assert.deepEqual(archives(), []);
  });

  it('needs an archive directory', () => {
    const paper = open({ archiveDir: undefined });
    assert.throws(() => paper.reset({ now: NOW }), /archive directory/);
  });
});
