// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createScorecard, JOURNAL_WRITE_LABEL } = require('../../../src/updown/scorecard');
const { drainPendingWrites } = require('../../../src/storage/pending-writes');
const { tempDir, stopOnExit } = require('./temp-dir');

describe('scorecard journal health', () => {
  it('writes the daily journal to the instance directory with the default writer', async (t) => {
    const dir = tempDir(t, 'scorecard-journal-');
    const scorecardDir = path.join(dir, 'custom-scorecard');
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 100,
      scorecardDir,
    });
    t.after(() => scorecard.stop());

    scorecard.recordPerpFill({ action: 'OPEN', price: 100 });
    assert.equal((await drainPendingWrites()).drained, true);
    const files = await fs.readdir(scorecardDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^\d{4}-\d{2}-\d{2}\.jsonl$/);
    const content = await fs.readFile(path.join(scorecardDir, files[0]), 'utf8');
    const { ts, ...record } = JSON.parse(content);
    assert.ok(Number.isFinite(Date.parse(ts)));
    assert.deepEqual(record, { type: 'perp_fill', action: 'OPEN', price: 100, priceSource: 'coinbase' });
  });

  it('keeps getMetrics as a pure read with no journal writes', async (t) => {
    const writes = [];
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 100,
      journalWriter: record => { writes.push(record); },
    });
    stopOnExit(t, scorecard);

    const first = scorecard.getMetrics();
    const second = scorecard.getMetrics();
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual({ ...first, timestamp: null }, { ...second, timestamp: null });
    assert.equal(writes.length, 0, 'reading metrics must not write the journal');
    scorecard.stop();
  });

  it('makes a journal write failure observable in metrics', async (t) => {
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 100,
      journalWriter: () => Promise.reject(new Error('disk full')),
    });
    stopOnExit(t, scorecard);

    scorecard.recordPrediction({ score: 20, type: 'BUY', confidence: 0.8, timeframes: {} }, 'signal_change');
    await new Promise(resolve => setImmediate(resolve));

    const metrics = scorecard.getMetrics();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(metrics.journal.healthy, false);
    assert.equal(metrics.journal.lastError, 'disk full');
    assert.ok(metrics.journal.lastErrorAt);
    scorecard.stop();
  });

  it('recovers journal health after a later successful write', async (t) => {
    let attempts = 0;
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 100,
      journalWriter: () => {
        attempts++;
        if (attempts === 1) return Promise.reject(new Error('temporary outage'));
        return Promise.resolve();
      },
    });
    stopOnExit(t, scorecard);

    scorecard.recordPrediction({ score: 20, type: 'BUY', confidence: 0.8, timeframes: {} }, 'signal_change');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(scorecard.getMetrics().journal.healthy, false);

    scorecard.recordPrediction({ score: 0, type: 'NEUTRAL', confidence: 0, timeframes: {} }, 'interval');
    await new Promise(resolve => setImmediate(resolve));
    const health = scorecard.getMetrics().journal;
    assert.equal(health.healthy, true);
    assert.equal(health.lastError, null);
    assert.ok(health.lastSuccessAt);
    scorecard.stop();
  });

  it('reports failed retention deletions without counting or blocking later files', async (t) => {
    const dir = tempDir(t, 'scorecard-prune-');

    const files = Array.from({ length: 32 }, (_, day) => `2026-01-${String(day + 1).padStart(2, '0')}.jsonl`);
    await Promise.all(files.map(file => fs.writeFile(path.join(dir, file), '')));
    const failedFile = files[0];
    const laterFile = files[1];
    const attempted = [];
    const lines = [];

    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 100,
      scorecardDir: dir,
      unlinkFile: async file => {
        attempted.push(path.basename(file));
        if (path.basename(file) === failedFile) throw new Error('permission denied');
        await fs.unlink(file);
      },
      retentionLogger: {
        info: (message, data) => lines.push(`INFO ${message} ${JSON.stringify(data)}`),
        warn: (message, data) => lines.push(`WARN ${message} ${JSON.stringify(data)}`),
        error: (message, data) => lines.push(`ERROR ${message} ${JSON.stringify(data)}`),
      },
    });
    stopOnExit(t, scorecard);

    await scorecard.start(() => ({ score: 0, type: 'NEUTRAL', confidence: 0, timeframes: {} }));
    scorecard.stop();

    assert.deepEqual(attempted, [failedFile, laterFile]);
    assert.equal(await fs.stat(path.join(dir, failedFile)).then(() => true), true);
    assert.equal(await fs.stat(path.join(dir, laterFile)).then(() => true, () => false), false);
    assert.ok(lines.some(line => line.includes('Scorecard prune completed deleted=1 failed=1 retentionDays=30')));
    assert.ok(lines.some(line => line.includes(`Scorecard prune failed err=failed to delete 1 scorecard file(s): ${failedFile}: permission denied`)));
  });

  it('tracks a prune for drains and stops its remaining unlinks', async (t) => {
    const dir = tempDir(t, 'scorecard-prune-stop-');
    const files = Array.from({ length: 32 }, (_, day) => `2026-02-${String(day + 1).padStart(2, '0')}.jsonl`);
    await Promise.all(files.map(file => fs.writeFile(path.join(dir, file), '')));
    const attempted = [];
    /** @type {PromiseWithResolvers<void>} */
    const { promise: firstStartedPromise, resolve: firstStarted } = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const { promise: firstUnlinkGate, resolve: releaseFirst } = Promise.withResolvers();
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 100,
      scorecardDir: dir,
      unlinkFile: async file => {
        attempted.push(path.basename(file));
        if (attempted.length === 1) {
          firstStarted();
          await firstUnlinkGate;
        }
        await fs.unlink(file);
      },
    });
    stopOnExit(t, scorecard);

    const starting = scorecard.start(() => ({ score: 0, type: 'NEUTRAL', confidence: 0, timeframes: {} }));
    await firstStartedPromise;
    const drain = await drainPendingWrites(5, entry => entry.label === JOURNAL_WRITE_LABEL);
    assert.equal(drain.drained, false);
    assert.deepEqual(drain.pending.map(entry => entry.label), [JOURNAL_WRITE_LABEL]);

    scorecard.stop();
    releaseFirst();
    await starting;

    assert.deepEqual(attempted, [files[0]], 'stop prevents the next file from being unlinked');
    assert.equal(await fs.stat(path.join(dir, files[0])).then(() => false, () => true), true);
    assert.equal(await fs.stat(path.join(dir, files[1])).then(() => true, () => false), true);
  });
});
