// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { collectRecoveryJournal, classifyUnsettledWindows, buildOutcomeRecord } = require('../../../src/updown/scorecard');
const { tempDir, stopOnExit } = require('./temp-dir');

// issue #212E — predictions in flight at shutdown were never settled: their outcome
// evaluation lived only in a setTimeout that stop() clears, so a restart permanently
// stranded up to 1h of predictions (they inflate totalPredictions forever, never
// reaching totalEvaluated). classifyUnsettledWindows is the pure backfill/reschedule
// planner run from loadHistory() on restart.
describe('classifyUnsettledWindows (issue #212E)', () => {
  const pred = (id, tsIso, price = 100, direction = 'up') => ({
    type: 'prediction',
    id,
    ts: tsIso,
    price,
    compositeScore: 20,
    compositeDirection: direction,
    timeframes: {},
    contract: null,
  });

  const outcome = (predictionId, window, tsIso, exitPrice = 105) => ({
    type: 'outcome',
    predictionId,
    window,
    ts: tsIso,
    exitPrice,
    compositeCorrect: true,
  });

  it('classifies a fully-settled prediction (all 4 windows have outcomes) as neither pending nor elapsed', () => {
    const t0 = '2026-01-01T00:00:00.000Z';
    const records = [
      pred('p1', t0),
      outcome('p1', '1m', t0),
      outcome('p1', '5m', t0),
      outcome('p1', '15m', t0),
      outcome('p1', '1h', t0),
    ];
    const now = Date.parse(t0) + 2 * 3_600_000; // 2h later — well past every window
    const { pending, elapsed } = classifyUnsettledWindows(collectRecoveryJournal(records, now), now);
    assert.equal(pending.length, 0);
    assert.equal(elapsed.length, 0);
  });

  it('reschedules a still-open window as pending with the correct remaining time', () => {
    const t0 = '2026-01-01T00:00:00.000Z';
    const records = [pred('p1', t0)];
    // 30s after prediction — the 1m window (60s) hasn't elapsed yet
    const now = Date.parse(t0) + 30_000;
    const { pending, elapsed } = classifyUnsettledWindows(collectRecoveryJournal(records, now), now);

    const oneMinPending = pending.find(p => p.windowMs === 60_000);
    assert.ok(oneMinPending, 'the 1m window should be pending');
    assert.equal(oneMinPending.remainingMs, 30_000);
    // The other 3 windows (5m/15m/1h) are also still open at t+30s
    assert.equal(pending.length, 4);
    assert.equal(elapsed.length, 0);
  });

  it('backfills an elapsed window using the earliest recorded price at/after the target time', () => {
    const t0 = '2026-01-01T00:00:00.000Z';
    const targetTs = Date.parse(t0) + 60_000; // 1m window target
    const laterPredTs = new Date(targetTs + 5_000).toISOString(); // a later sample, 5s after target
    const records = [
      pred('p1', t0, 100),
      // A later prediction record (from the interval sampler) carries a `price` field
      // that doubles as historical price data for backfilling p1's elapsed window.
      pred('p2', laterPredTs, 108),
    ];
    const now = Date.parse(t0) + 10 * 60_000; // well past the 1m window
    const { elapsed } = classifyUnsettledWindows(collectRecoveryJournal(records, now), now);

    const oneMin = elapsed.find(e => e.prediction.id === 'p1' && e.windowMs === 60_000);
    assert.ok(oneMin, 'the 1m window for p1 should be elapsed');
    assert.equal(oneMin.exitPrice, 108, 'resolves to the nearest recorded price at/after the target time');
  });

  it('refuses to settle from a price observed before the target time', () => {
    const t0 = '2026-01-01T00:00:00.000Z';
    const before = new Date(Date.parse(t0) - 120_000).toISOString();
    const after = new Date(Date.parse(t0) + 30_000).toISOString(); // later than p1, but still before its 1m target (60s)
    const records = [
      pred('before', before, 80),
      pred('p1', t0, 100), // the prediction under test — window target is t0+60s
      pred('after', after, 95), // the true "latest known price" before the outage swallowed the rest
    ];
    const now = Date.parse(t0) + 10 * 60_000; // well past every record — nothing exists at/after the target
    const { elapsed } = classifyUnsettledWindows(collectRecoveryJournal(records, now), now);
    const oneMin = elapsed.find(e => e.prediction.id === 'p1' && e.windowMs === 60_000);
    assert.equal(oneMin.exitPrice, null, 'a pre-target price is not a valid future settlement');
    assert.equal(oneMin.settlementTs, null);
  });

  it('returns exitPrice: null when no record carries a usable (truthy) price to backfill against', () => {
    const t0 = '2026-01-01T00:00:00.000Z';
    // A corrupted/malformed record with no valid price contributes nothing to the
    // price timeline. (In practice a prediction's own price is always truthy —
    // buildPrediction refuses to record a prediction without one — so this models
    // a genuinely corrupted JSONL row rather than a normal restart scenario.)
    const records = [{ ...pred('p1', t0, 0), price: 0 }];
    const now = Date.parse(t0) + 10 * 60_000;
    const { elapsed } = classifyUnsettledWindows(collectRecoveryJournal(records, now), now);
    const oneMin = elapsed.find(e => e.windowMs === 60_000);
    assert.equal(oneMin.exitPrice, null);
  });

  it('uses the first timestamp at or after the target and applies the lag boundary', () => {
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    const targetTs = t0 + 60_000;
    for (const offset of [0, 30_000, 60_001]) {
      const records = [
        pred(`base-${offset}`, new Date(t0).toISOString()),
        pred(`mark-${offset}`, new Date(targetTs + offset).toISOString(), 123),
      ];
      const now = targetTs + offset + 120_000;
      const { elapsed } = classifyUnsettledWindows(collectRecoveryJournal(records, now), now);
      const oneMinute = elapsed.find(entry => entry.prediction.id === `base-${offset}` && entry.windowMs === 60_000);
      assert.ok(oneMinute);
      assert.equal(oneMinute.exitPrice, offset <= 60_000 ? 123 : null);
      assert.equal(oneMinute.settlementTs, offset <= 60_000 ? targetTs + offset : null);
    }
  });

  it('ignores neutral predictions (they were never scheduled for evaluation live either)', () => {
    const t0 = '2026-01-01T00:00:00.000Z';
    const records = [pred('p1', t0, 100, 'neutral')];
    const now = Date.parse(t0) + 10 * 60_000;
    const { pending, elapsed } = classifyUnsettledWindows(collectRecoveryJournal(records, now), now);
    assert.equal(pending.length, 0);
    assert.equal(elapsed.length, 0);
  });
});

// buildOutcomeRecord must produce an equivalent, correctly-scored outcome whether the
// exit price comes from a live feed or a historical backfill (issue #212E).
describe('buildOutcomeRecord backfill parity', () => {
  it('scores a backfilled outcome the same way a live evaluation would', () => {
    const prediction = {
      id: 'p1',
      ts: '2026-01-01T00:00:00.000Z',
      price: 100,
      compositeScore: 30,
      compositeDirection: 'up',
      timeframes: {},
      contract: null,
    };
    const outcome = buildOutcomeRecord(prediction, 60_000, 105); // +500 bps, well above the 1m noise floor
    assert.equal(outcome.compositeCorrect, true);
    assert.equal(outcome.predictionTs, prediction.ts);
    assert.equal(outcome.entryPrice, 100);
    assert.equal(outcome.exitPrice, 105);
  });
});

// Older builds kept a cross-process `.maintenance-lock` directory in the scorecard
// directory. One left behind is inert: startup hydrates at once, without waiting
// on it or warning about it, and the next cold start sweeps it.
describe('leftover maintenance lock from an older build', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createScorecard } = require('../../../src/updown/scorecard');
  const { sweepLocksAtColdStart } = require('../../../src/storage/file-lock');

  it('hydrates history with no wait and no warning, and the next cold start removes it', async (t) => {
    const dataDir = tempDir(t, 'scorecard-leftover-lock-');
    const directory = path.join(dataDir, 'updown', 'scorecard');
    const lock = path.join(directory, '.maintenance-lock');
    fs.mkdirSync(lock, { recursive: true });
    // Owned by this (live) process, so the old protocol would have waited on it.
    fs.writeFileSync(path.join(lock, `${process.pid}-${require('node:crypto').randomUUID()}`), JSON.stringify({ startedAt: '2026-01-01T00:00:00.000Z' }));
    const ts = new Date().toISOString();
    fs.writeFileSync(path.join(directory, `${ts.slice(0, 10)}.jsonl`), JSON.stringify({ type: 'prediction', id: 'kept', ts, price: 100, compositeDirection: 'up' }) + '\n');
    const warnings = [];
    const logger = { info: () => {}, warn: (message) => warnings.push(message), error: (message) => warnings.push(message) };
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 100,
      scorecardDir: directory,
      retentionLogger: logger,
    });
    t.after(() => scorecard.stop());

    const startedAt = Date.now();
    await scorecard.start(() => null);

    assert.ok(Date.now() - startedAt < 1000, 'startup did not wait on the leftover lock');
    assert.equal(scorecard.getMetrics().totalPredictions, 1);
    assert.deepEqual(warnings, []);
    scorecard.stop();

    t.mock.method(console, 'log', () => {});
    sweepLocksAtColdStart(dataDir);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(path.join(directory, `${ts.slice(0, 10)}.jsonl`)), true);
  });
});

// A window that fell due while the gateway was down, with no journaled mark
// after it yet, is still inside the lag allowance at boot: recovery must hand
// it to live evaluation rather than leave it counted with no outcome.
describe('restart recovery of a window due during the downtime', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createScorecard } = require('../../../src/updown/scorecard');

  it('settles it against a fresh live price once the evaluation retry fires', async (t) => {
    const directory = tempDir(t, 'scorecard-late-window-');
    const predictedAt = Date.now() - 70_000; // 1m window fell due 10s ago
    const ts = new Date(predictedAt).toISOString();
    fs.writeFileSync(path.join(directory, `${ts.slice(0, 10)}.jsonl`),
      JSON.stringify({ type: 'prediction', id: 'late', ts, price: 100, compositeScore: 20, compositeDirection: 'up', timeframes: {}, contract: null }) + '\n');
    const written = [];
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 105,
      scorecardDir: directory,
      journalWriter: async (record) => { written.push(record); },
      retentionLogger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    t.after(() => scorecard.stop());

    t.mock.timers.enable({ apis: ['setTimeout'] });
    await scorecard.start(() => null);
    assert.equal(written.some((r) => r.type === 'outcome'), false, 'nothing settled from journal marks');
    t.mock.timers.tick(5_000); // EVAL_RETRY_MS for a target already in the past
    await new Promise((resolve) => setImmediate(resolve)); // journal appends are queued

    const outcome = written.find((r) => r.type === 'outcome' && r.predictionId === 'late' && r.window === '1m');
    assert.ok(outcome, 'the late 1m window is settled');
    assert.equal(outcome.exitPrice, 105);
    assert.equal(written.some((r) => r.type === 'expired' && r.predictionId === 'late' && r.window === '1m'), false);
  });
});

// Restart recovery is returned from hydration and persisted after it. The
// default writer accepts the whole batch, so this path needs exactly one append
// regardless of record count.
describe('batched restart recovery writes', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createScorecard } = require('../../../src/updown/scorecard');

  it('appends multiple backfilled and expired windows in one real writer cycle', async (t) => {
    const directory = tempDir(t, 'scorecard-recovery-batch-');
    const now = Date.now();
    const prediction = (id, offsetMs) => ({
      type: 'prediction', id, ts: new Date(now + offsetMs).toISOString(), price: 100,
      compositeScore: 20, compositeDirection: 'up', trainIndicators: true,
      timeframes: {}, contract: null,
    });
    // The second prediction is the timely mark for the first prediction's 1m
    // window. The remaining old windows have no timely mark and expire.
    const records = [prediction('backfilled', -12 * 60_000), prediction('mark', -11 * 60_000), prediction('expired', -30 * 60_000)];
    const journalFile = path.join(directory, `${new Date(now).toISOString().slice(0, 10)}.jsonl`);
    fs.writeFileSync(journalFile, records.map(record => JSON.stringify(record)).join('\n') + '\n');

    const originalAppendFile = fs.promises.appendFile;
    let appendCalls = 0;
    const originalSize = fs.statSync(journalFile).size;
    fs.promises.appendFile = async (...args) => {
      appendCalls++;
      return originalAppendFile(...args);
    };
    t.after(() => { fs.promises.appendFile = originalAppendFile; });

    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 105,
      scorecardDir: directory,
      retentionLogger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    t.after(() => scorecard.stop());
    await scorecard.start(() => null);

    for (let attempt = 0; attempt < 50 && fs.statSync(journalFile).size === originalSize; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    const written = fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(records.length);
    assert.ok(written.some(record => record.type === 'outcome' && record.predictionId === 'backfilled' && record.window === '1m'));
    assert.ok(written.some(record => record.type === 'expired' && record.predictionId === 'expired'));
    assert.ok(written.length > 1, 'several recovery records are batched');
    assert.equal(appendCalls, 1, 'the default writer performs one append');
    assert.equal(scorecard.getMetrics().journal.healthy, true);
  });
});

describe('restart on the expiry day of a 7-day contract (#3176)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createScorecard } = require('../../../src/updown/scorecard');

  it('settles the first day, the eighth journal back, without adding it to the 7-day totals', async (t) => {
    const DAY = 86_400_000;
    const now = Date.UTC(2026, 0, 8, 12);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
    const dir = tempDir(t, 'scorecard-expiry-day-');
    const contract = { target: 61_000, stop: 59_000, range: 2000, direction: 'up', expiry: now + 60_000 };
    for (let i = 8; i >= 0; i--) {
      const ts = new Date(now - i * DAY).toISOString();
      const rows = [
        { type: 'prediction', id: `p${i}`, ts, price: 60_000, compositeScore: 20, compositeDirection: 'up', contract },
        ...['1m', '5m', '15m', '1h'].map(window => ({
          type: 'outcome', predictionId: `p${i}`, ts, window, compositeDirection: 'up', compositeCorrect: true, priceChangeBps: 1,
        })),
      ];
      fs.writeFileSync(path.join(dir, `${ts.slice(0, 10)}.jsonl`), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    }
    const written = [];
    const scorecard = createScorecard({
      io: { to: () => ({ emit() {} }) },
      lastPriceFn: () => 60_500,
      scorecardDir: dir,
      journalWriter: async (record) => { written.push(...[record].flat()); },
    });
    stopOnExit(t, scorecard);
    await scorecard.start(() => null);
    assert.equal(scorecard.getMetrics().totalPredictions, 7);
    assert.equal(scorecard.getMetrics().totalEvaluated, 28);

    scorecard.observePrice(60_500, contract.expiry + 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(written.filter(r => r.window === 'contract').map(r => r.predictionId).sort(),
      ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
  });
});
