// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeTrendLevel, createCashGate, MIN_CLOSES, CONFIRM_UP_CLOSES } = require('../src/regime/trend-level');

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

/** Daily candles from closes, one per UTC day starting at T0. */
const candlesOf = (/** @type {number[]} */ closes) => closes.map((close, i) => ({ timestamp: T0 + i * DAY, close }));
/** A "now" shortly after the last candle's day ended, so every candle is complete. */
const nowAfter = (/** @type {number} */ n) => T0 + n * DAY + 3_600_000;
const run = (/** @type {number[]} */ closes) => computeTrendLevel(candlesOf(closes), nowAfter(closes.length));
const range = (/** @type {number} */ n, /** @type {(i: number) => number} */ f) => Array.from({ length: n }, (_, i) => f(i));

const falling = range(400, (i) => 1000 - i);

const rising = (/** @type {number} */ n) => range(n, (i) => 100 + i * 0.5);

describe('computeTrendLevel', () => {
  it('needs 220 completed closes', () => {
    const short = run(rising(MIN_CLOSES - 1));
    assert.equal(short.ready, false);
    assert.equal(short.reason, 'short_history');
    assert.equal(short.level, null);
    assert.equal(run(rising(MIN_CLOSES)).ready, true);
  });

  it('ignores the still-forming day', () => {
    const closes = rising(300);
    const base = run(closes);
    const withForming = computeTrendLevel(
      candlesOf([...closes, 1]), T0 + 300 * DAY + 3_600_000,
    );
    assert.equal(withForming.level, base.level);
    assert.equal(withForming.asOf, base.asOf);
    assert.equal(withForming.close, base.close);
    assert.equal(base.asOf, T0 + 299 * DAY);
  });

  it('is not ready when the newest completed candle ended over 3 days ago', () => {
    const candles = candlesOf(rising(300));
    const lastEnd = T0 + 300 * DAY;
    assert.equal(computeTrendLevel(candles, lastEnd + 3 * DAY).ready, true);
    const stale = computeTrendLevel(candles, lastEnd + 3 * DAY + 1);
    assert.equal(stale.ready, false);
    assert.equal(stale.reason, 'stale');
    assert.equal(stale.level, null);
  });

  it('is conservative with zero votes', () => {
    const r = run(falling);
    assert.deepEqual(r.votes, { priceAbove200: false, sma50Above200: false, sma200Rising: false });
    assert.equal(r.level, 'conservative');
    assert.equal(r.target, 'conservative');
    assert.ok(r.distancePct !== null && r.distancePct < 0);
  });

  it('is moderate with one or two votes', () => {
    // Price above SMA200 only.
    const one = run([...range(219, (i) => 300 - i * 0.5), 250]);
    assert.equal(votesOf(one), 1);
    assert.equal(one.level, 'moderate');
    // SMA50 and SMA200 trend votes, price just under SMA200 (but less than 10% below).
    const two = run([...range(260, (i) => 100 + i), ...range(30, (i) => 360 - i * 3)]);
    assert.equal(votesOf(two), 2);
    assert.equal(two.level, 'moderate');
  });

  it('goes conservative at exactly 10% below SMA200 despite other votes', () => {
    const prior = rising(299);
    const sumOfPrev199 = prior.slice(-199).reduce((a, b) => a + b, 0);
    // close = 0.9 * (sum + close) / 200  =>  close * 199.1 = 0.9 * sum
    const boundary = (0.9 * sumOfPrev199) / 199.1;
    const at = run([...prior, boundary]);
    assert.ok(at.sma200 !== null && Math.abs(boundary / at.sma200 - 0.9) < 1e-12);
    assert.ok(votesOf(at) > 0);
    assert.equal(at.target, 'conservative');
    assert.equal(at.level, 'conservative');
    const above = run([...prior, boundary * 1.001]);
    assert.notEqual(above.target, 'conservative');
  });

  it('is aggressive with three votes while close is below SMA20 or SMA20 is below SMA50', () => {
    const top = rising(300);
    const lastTop = top[299];
    const belowSma20 = run([...top, ...range(4, (i) => lastTop - i * 8)]);
    assert.equal(votesOf(belowSma20), 3);
    assert.ok(belowSma20.close !== null && belowSma20.sma20 !== null && belowSma20.close < belowSma20.sma20);
    assert.equal(belowSma20.target, 'aggressive');
    const sma20BelowSma50 = run([...top, ...range(20, (i) => lastTop - (i + 1) * 2)]);
    assert.equal(votesOf(sma20BelowSma50), 3);
    assert.ok(sma20BelowSma50.sma20 !== null && sma20BelowSma50.sma50 !== null && sma20BelowSma50.sma20 < sma20BelowSma50.sma50);
    assert.equal(sma20BelowSma50.target, 'aggressive');
    assert.equal(sma20BelowSma50.level, 'aggressive');
  });

  it('is maximum with three votes, close above SMA20 and SMA20 above SMA50', () => {
    const r = run(rising(300));
    assert.equal(votesOf(r), 3);
    assert.ok(r.close > r.sma20 && r.sma20 > r.sma50);
    assert.equal(r.level, 'maximum');
  });

  it('reaches maximum near a yearly high, with no cheapness condition', () => {
    const r = run(rising(365));
    assert.equal(r.close, Math.max(...rising(365)));
    assert.ok(r.distancePct > 0);
    assert.equal(r.level, 'maximum');
  });

  it('drops several levels on one close', () => {
    const top = rising(300);
    assert.equal(run(top).level, 'maximum');
    const crashed = run([...top, top[299] * 0.5]);
    assert.equal(crashed.level, 'conservative');
    assert.equal(crashed.target, 'conservative');
  });

  it('climbs one level per 7 consecutive higher closes', () => {
    const closes = climbSeries();
    const at = (/** @type {number} */ day) => run(closes.slice(0, START + day + 1));
    assert.equal(at(0).level, 'conservative');
    assert.equal(CONFIRM_UP_CLOSES, 7);
    assert.equal(at(6).level, 'conservative');
    assert.equal(at(6).higherCloses, 6);
    assert.equal(at(7).level, 'moderate');
    assert.equal(at(7).higherCloses, 0);
    assert.equal(at(13).level, 'moderate');
    assert.equal(at(14).level, 'aggressive');
  });

  it('restarts the climb count when one close loses the higher target', () => {
    const closes = climbSeries();
    // Day 4 closes at a crash level: target conservative equals the level, so the count restarts.
    const withCrash = closes.slice();
    withCrash[START + 4] = 60;
    const at = (/** @type {number} */ day) => run(withCrash.slice(0, START + day + 1));
    assert.equal(at(4).higherCloses, 0);
    assert.equal(at(10).level, 'conservative');
    assert.equal(at(11).level, 'moderate');
  });

  it('returns the same result for the same candles on every call', () => {
    const candles = candlesOf(climbSeries());
    const now = nowAfter(candles.length);
    const first = computeTrendLevel(candles, now);
    assert.deepEqual(computeTrendLevel(candles, now), first);
    assert.deepEqual(computeTrendLevel(candles.slice().reverse(), now), first);
  });

  it('ignores candles without a usable close', () => {
    const closes = rising(300);
    const now = nowAfter(300);
    const base = computeTrendLevel(candlesOf(closes), now);
    // Older than every good close: kept, a NaN would poison every running sum.
    const bad = [NaN, Infinity, 0, -5, undefined, null, '120'].map((close, i) => ({ timestamp: T0 - (i + 1) * DAY, close }));
    assert.deepEqual(computeTrendLevel(/** @type {any} */ ([...bad, ...candlesOf(closes)]), now), base);
    // Too few usable closes is short history, never a NaN reading.
    const holed = candlesOf(closes.map((c, i) => (i % 2 ? NaN : c)));
    assert.equal(computeTrendLevel(holed, now).reason, 'short_history');
    assert.deepEqual(computeTrendLevel(candlesOf([...closes.slice(0, 250), ...range(50, () => 0)]), now).asOf, T0 + 249 * DAY);
  });

  it('counts a repeated timestamp once, keeping the last', () => {
    const closes = rising(300);
    const now = nowAfter(300);
    const base = computeTrendLevel(candlesOf(closes), now);
    const candles = candlesOf(closes);
    const doubled = [...candles.slice(0, 250), { timestamp: candles[249].timestamp, close: 1 }, { ...candles[249] }, ...candles.slice(250)];
    assert.deepEqual(computeTrendLevel(doubled, now), base);
    // MIN_CLOSES - 1 days, one of them twice: still short.
    const short = candlesOf(rising(MIN_CLOSES - 1));
    assert.equal(computeTrendLevel([...short, short[100]], nowAfter(MIN_CLOSES)).reason, 'short_history');
  });
});

describe('createCashGate', () => {
  it('lowers one level at 0.75, holds at 0.70, releases below 0.65', () => {
    const gate = createCashGate();
    assert.deepEqual(gate('aggressive', 0.74, false), { level: 'aggressive', lowered: false });
    assert.deepEqual(gate('aggressive', 0.75, false), { level: 'moderate', lowered: true });
    assert.deepEqual(gate('aggressive', 0.70, false), { level: 'moderate', lowered: true });
    assert.deepEqual(gate('aggressive', 0.65, false), { level: 'moderate', lowered: true });
    assert.deepEqual(gate('aggressive', 0.64, false), { level: 'aggressive', lowered: false });
    assert.deepEqual(gate('aggressive', 0.70, false), { level: 'aggressive', lowered: false });
  });

  it('resume starts the gate on only for a fund one level below a trend that is not up, at 65% to 75% used', () => {
    const resumed = (/** @type {any} */ input) => {
      const gate = createCashGate();
      gate.resume({ current: 'moderate', trendLevel: 'aggressive', used: 0.7, uptrend: false, ...input });
      return gate.peek('aggressive', false).lowered;
    };
    assert.equal(resumed({}), true);
    assert.equal(resumed({ used: 0.65 }), true);
    assert.equal(resumed({ used: 0.6499 }), false);
    assert.equal(resumed({ used: 0.75 }), false, 'the first step engages it anyway');
    assert.equal(resumed({ uptrend: true }), false);
    assert.equal(resumed({ current: 'conservative' }), false);
    assert.equal(resumed({ current: 'aggressive' }), false);
    assert.equal(resumed({ current: null }), false);
  });

  it('never lowers the level in an uptrend, even at 1.0 used, and releases when one starts', () => {
    const gate = createCashGate();
    assert.deepEqual(gate('maximum', 1, true), { level: 'maximum', lowered: false });
    gate('moderate', 0.8, false);
    assert.deepEqual(gate('moderate', 0.8, true), { level: 'moderate', lowered: false });
    // The uptrend cleared the gate, so 0.70 no longer holds it on.
    assert.deepEqual(gate('moderate', 0.70, false), { level: 'moderate', lowered: false });
  });

  it('never goes below conservative', () => {
    const gate = createCashGate();
    assert.deepEqual(gate('conservative', 0.9, false), { level: 'conservative', lowered: false });
  });

  it('peek applies the last state without stepping it', () => {
    const gate = createCashGate();
    assert.deepEqual(gate.peek('moderate', false), { level: 'moderate', lowered: false }, 'a fresh gate is released');
    gate('moderate', 0.8, false);
    assert.deepEqual(gate.peek('moderate', false), { level: 'conservative', lowered: true });
    assert.deepEqual(gate.peek('aggressive', true), { level: 'aggressive', lowered: false }, 'an uptrend never lowers');
    // Peeking with an uptrend did not clear it, so 0.70 still holds it on.
    assert.deepEqual(gate('moderate', 0.70, false), { level: 'conservative', lowered: true });
    gate('moderate', 0.5, false);
    assert.deepEqual(gate.peek('moderate', false), { level: 'moderate', lowered: false });
    assert.deepEqual(gate.peek('conservative', false), { level: 'conservative', lowered: false });
  });
});

/** Number of trend votes in a ready result. */
function votesOf(/** @type {any} */ r) {
  return Object.values(r.votes).filter(Boolean).length;
}

// A steady uptrend with one crash close on the first computable day, so the fold starts at
// conservative while every later target is higher. Index of the first computable day:
const START = MIN_CLOSES - 1;
function climbSeries() {
  const closes = range(START + 40, (i) => 100 + i * 0.1);
  closes[START] = 60;
  return closes;
}
