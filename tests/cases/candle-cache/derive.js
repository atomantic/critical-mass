// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createCandleAggregator } = require('../../../src/storage/candle-aggregator');
const { seedDerivedTimeframes } = require('../../../src/storage/candle-cache');

// issue #145 — when startup seeding happens during an open higher-tf bucket, the
// in-progress source bucket is held in `current` (out of getCandles). Derivation must
// still include it, or the derived in-progress candle is missing the pre-start portion
// of the open source bucket (aggregateUp never replays it — it only rolls FUTURE 1m
// candles), so 30m/2h/4h/1w would be emitted short on volume/high/low.
describe('seedDerivedTimeframes includes the in-progress source bucket (issue #145)', () => {
  const H = 3_600_000;       // 1h
  const now = 2 * H + H / 2; // 2.5h: in-progress 1h bucket = 2H, in-progress 2h bucket = 2H

  it('derives the in-progress 2h bucket from the open 1h source bucket', () => {
    const agg = createCandleAggregator();
    // The in-progress 1m bucket at now (= floor(now,60000) = now, which floors into 1h
    // bucket 2H) so current['1m'] exists for the boundary deduction.
    agg.seedCandles('1m', [
      { open: 1, high: 1, low: 1, close: 1, volume: 7, timestamp: now },
    ], now);
    // Directly-seeded 1h: two completed buckets + the in-progress 1h@2H (boundaryInclusive,
    // so its volume is the seed 100 minus the live boundary-1m 7 = 93).
    agg.seedCandles('1h', [
      { open: 1, high: 5, low: 1, close: 4, volume: 80, timestamp: 0 },
      { open: 4, high: 6, low: 3, close: 5, volume: 90, timestamp: H },
      { open: 5, high: 9, low: 4, close: 8, volume: 100, timestamp: 2 * H }, // in-progress
    ], now, { boundaryInclusive: true });
    assert.equal(agg.getCurrentCandle('1h').volume, 93, 'sanity: 1h boundary-deducted (100-7)');

    seedDerivedTimeframes(agg, now);

    // 2h@0 completed = 1h@0 + 1h@1 = 170. In-progress 2h@2H must include the open 1h@2H
    // (93) — NOT be missing it.
    assert.deepEqual(agg.getCandles('2h').map(c => c.timestamp), [0], 'completed 2h bucket present');
    assert.equal(agg.getCandles('2h')[0].volume, 170);
    const cur2h = agg.getCurrentCandle('2h');
    assert.equal(cur2h.timestamp, 2 * H, 'in-progress 2h bucket promoted');
    assert.equal(cur2h.volume, 93, 'includes the open 1h source bucket (would be missing without the fix)');
    assert.equal(cur2h.high, 9, 'high carried from the open 1h source bucket');

    // The live boundary 1m completes and rolls its FULL volume up into both 1h@2H and
    // 2h@2H. No double count: 2h stays consistent with the 1h it derived from.
    agg.processTick(8, now, 3);          // current['1m'] 7 -> 10
    agg.processTick(8, now + 60_000, 1); // finalize the 1m -> rolls its full vol up
    assert.equal(agg.getCurrentCandle('2h').volume, 103, 'no double count: 93 + full 1m(10)');
    assert.equal(agg.getCurrentCandle('1h').volume, 103, '1h and 2h agree on the boundary roll-up');
  });

  it('does NOT fold the live 1m source into 3m (rolled up live instead) — no double count', () => {
    const agg = createCandleAggregator();
    const t = 200_000; // in-progress 1m bucket = 180000, in-progress 3m bucket = 180000
    agg.seedCandles('1m', [
      { open: 1, high: 1, low: 1, close: 1, volume: 5, timestamp: 120_000 }, // completed
      { open: 2, high: 2, low: 2, close: 2, volume: 7, timestamp: 180_000 }, // in-progress
    ], t);
    // Live ticker tick balloons current['1m'] with non-comparable cumulative volume.
    agg.processTick(2, 200_000, 5_000_000); // current['1m']@180000 volume -> 5_000_007

    seedDerivedTimeframes(agg, t);
    // 3m is derived from COMPLETED 1m only (120000). The in-progress 1m is NOT folded —
    // so the live garbage volume is not pre-seeded into 3m.
    assert.deepEqual(agg.getCandles('3m').map(c => c.timestamp), [0], 'only the completed 3m bucket');

    // Finalize the boundary 1m: aggregateUp rolls its full volume into 3m@180000 ONCE.
    agg.processTick(2, 240_000, 1);
    const cur3m = agg.getCurrentCandle('3m');
    assert.equal(cur3m.timestamp, 180_000);
    assert.equal(cur3m.volume, 5_000_007, 'boundary 1m volume counted once (folding would have doubled it)');
  });

  it('derives 1w candles aligned to Monday 00:00 UTC (#2818)', () => {
    const DAY = 86_400_000;
    const agg = createCandleAggregator();
    const mon1 = Date.UTC(2026, 0, 5); // Monday 2026-01-05
    const mon2 = Date.UTC(2026, 0, 12); // Monday 2026-01-12
    const wed2 = Date.UTC(2026, 0, 14, 12, 0); // Wednesday 2026-01-14 12:00 UTC
    // Seed 10 daily candles: Mon Jan 5 .. Wed Jan 14 (Wed Jan 14 is in-progress).
    const days = Array.from({ length: 10 }, (_, i) => ({
      timestamp: mon1 + i * DAY, open: 100 + i, high: 110 + i, low: 90 + i, close: 105 + i, volume: 10,
    }));
    agg.seedCandles('1d', days, wed2);
    seedDerivedTimeframes(agg, wed2);

    const completedWeeks = agg.getCandles('1w');
    assert.deepEqual(completedWeeks.map(c => c.timestamp), [mon1]);
    assert.equal(new Date(completedWeeks[0].timestamp).getUTCDay(), 1, 'completed 1w starts on Monday UTC');
    assert.equal(completedWeeks[0].volume, 70, 'Mon..Sun = 7 daily candles');

    const curWeek = agg.getCurrentCandle('1w');
    assert.equal(curWeek.timestamp, mon2, 'in-progress 1w starts on Monday UTC');
    assert.equal(curWeek.volume, 30, 'Mon..Wed = 3 daily candles');
  });
});
