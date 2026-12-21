// @ts-check
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { replayAggressiveness, oldSuggestedLevel } = require('../src/regime/aggressiveness-replay');
const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('../src/config/regime-preset-contract');
const { fetchDailyCandles, describeHistory, formatReport } = require('../scripts/replay-aggressiveness');

const DAY = 86_400_000;
const T0 = Date.UTC(2024, 0, 1);
const SCRIPT = join(__dirname, '../scripts/replay-aggressiveness.js');

/**
 * Daily candles from closes; `highOf(close, i)` gives each day's high (default: the close).
 * @param {number[]} closes
 * @param {(close: number, i: number) => number} [highOf]
 */
const candlesOf = (closes, highOf = (close) => close) => closes.map((close, i) => ({
  timestamp: T0 + i * DAY, open: close, high: highOf(close, i), low: close, close,
}));
const range = (/** @type {number} */ n, /** @type {(i: number) => number} */ f) => Array.from({ length: n }, (_, i) => f(i));
const dateOf = (/** @type {number} */ i) => new Date(T0 + i * DAY).toISOString().slice(0, 10);

const BASE = { cap: 10_000, baseSize: 50, minSize: 5, presets: DEFAULT_AGGRESSIVENESS_PRESETS };
/** @param {ReturnType<typeof candlesOf>} candles @param {'fixed-moderate'|'old-suggestion'|'new'} mode @param {object} [extra] */
const replay = (candles, mode, extra = {}) => replayAggressiveness({ ...BASE, candles, mode, ...extra });

// 0.3% lower every day: the trend turns down and cheapness rises.
const falling = candlesOf(range(600, (i) => 1000 * 0.997 ** i));
// 0.2% higher every day; highs never reach +1.5% the next day, so nothing sells.
const rising = candlesOf(range(500, (i) => 100 * 1.002 ** i));

describe('replayAggressiveness', () => {
  it('needs 220 daily closes', () => {
    assert.throws(() => replay(candlesOf(range(219, () => 100)), 'new'), {
      message: 'Not enough daily history: 219 of 220 days',
    });
  });

  it('starts every mode on the same day with the same cash', () => {
    const results = ['fixed-moderate', 'old-suggestion', 'new'].map((mode) => replay(falling, /** @type {any} */ (mode)));
    for (const r of results) {
      assert.equal(r.from, dateOf(220));
      assert.equal(r.to, dateOf(599));
      assert.equal(r.days, 380);
      assert.equal(r.startCash, BASE.cap);
    }
  });

  it('leaves more cash in a steady fall with the new rules than at a fixed Moderate level', () => {
    // Two months past the warm-up: pacing slows buys but never stops them, so
    // a longer fall still spends nearly everything, only later.
    const fall = falling.slice(0, 280);
    const fixed = replay(fall, 'fixed-moderate');
    const next = replay(fall, 'new');
    assert.equal(next.daysAtLevel.conservative, next.days);
    assert.ok(fixed.minCashLeftPct < 1, `fixed Moderate spends nearly everything (${fixed.minCashLeftPct})`);
    assert.ok(next.minCashLeftPct > fixed.minCashLeftPct + 10, `${next.minCashLeftPct} vs ${fixed.minCashLeftPct}`);
    assert.ok(next.finalCashLeftPct > fixed.finalCashLeftPct);
    assert.notEqual(fixed.firstDayBelow10Pct, null);
    assert.ok(next.firstDayBelow10Pct === null || next.firstDayBelow10Pct > /** @type {string} */ (fixed.firstDayBelow10Pct));
  });

  it('follows the old suggestion up as price gets cheaper', () => {
    const flatThenFall = candlesOf([...range(400, () => 1000), ...range(300, (i) => 1000 * 0.997 ** i)]);
    const old = replay(flatThenFall, 'old-suggestion');
    assert.equal(old.startLevel, 'conservative');
    assert.ok(old.daysAtLevel.maximum > 0);
    assert.ok(old.changes.length > 0);
    for (const change of old.changes) {
      assert.ok(['conservative', 'moderate', 'aggressive', 'maximum'].indexOf(change.to)
        > ['conservative', 'moderate', 'aggressive', 'maximum'].indexOf(/** @type {string} */ (change.from)));
    }
  });

  it('reaches Maximum in a steady rise and uses at least as much cash as a fixed Moderate level', () => {
    const extra = { cap: 1_000_000 };
    const fixed = replay(rising, 'fixed-moderate', extra);
    const next = replay(rising, 'new', extra);
    assert.ok(next.daysAtLevel.maximum > 0);
    assert.ok(next.startLevel === 'maximum' || next.changes.some((c) => c.to === 'maximum'));
    assert.ok(next.minCashLeftPct <= fixed.minCashLeftPct);
    assert.ok(next.buys > fixed.buys, 'Maximum waits less between buys');
  });

  it('gives no level changes on a flat series', () => {
    const flat = candlesOf(range(400, () => 100));
    for (const mode of /** @type {const} */ (['fixed-moderate', 'old-suggestion', 'new'])) {
      assert.deepEqual(replay(flat, mode).changes, [], mode);
    }
  });

  it('gives identical output for identical input', () => {
    for (const mode of /** @type {const} */ (['fixed-moderate', 'old-suggestion', 'new'])) {
      assert.deepEqual(replay(falling, mode), replay(falling.map((c) => ({ ...c })), mode));
    }
  });

  it('decides each day only from closes completed before its buys', () => {
    // Down, then up: both modes change level along the way.
    const closes = [...range(400, (i) => 1000 * 0.997 ** i), ...range(300, (i) => 1000 * 0.997 ** 399 * 1.004 ** i)];
    const full = candlesOf(closes, (c) => c * 1.02);
    const cut = 560;
    // From the cut on, the future is replaced by a crash: a rule that peeked
    // at a day's own close would drop straight to Conservative a day early.
    const altered = full.map((c, i) => (i < cut ? c : { ...c, close: c.close * 0.3, high: c.close * 0.3 }));
    for (const mode of /** @type {const} */ (['old-suggestion', 'new'])) {
      const a = replay(full, mode);
      const b = replay(altered, mode);
      assert.ok(a.changes.length > 0, mode);
      const reaction = mode === 'new' ? 'conservative' : 'maximum';
      assert.ok(b.changes.some((c) => c.date === dateOf(cut) && c.to === reaction), `${mode} sees the crash from the next day`);
      // A change dated day i is decided from closes up to day i and acts from day i + 1.
      const upTo = (/** @type {typeof a.changes} */ list) => list.filter((c) => c.date <= dateOf(cut - 1));
      assert.deepEqual(upTo(b.changes), upTo(a.changes), mode);
    }
    // The newest close itself never changes a decision: no day after it is replayed.
    const lastOnly = full.map((c, i) => (i === full.length - 1 ? { ...c, close: c.close * 0.2, high: c.close * 0.2 } : c));
    for (const mode of /** @type {const} */ (['old-suggestion', 'new'])) {
      const a = replay(full, mode);
      const b = replay(lastOnly, mode);
      assert.deepEqual(b.changes, a.changes, mode);
      assert.deepEqual(b.daysAtLevel, a.daysAtLevel, mode);
    }
  });

  it('returns sale proceeds to cash so profit is reused up to the cap', () => {
    // Every day's high is 2% above the close: each lot sells the next day.
    const wavy = candlesOf(range(300, () => 100), (c) => c * 1.02);
    const cap = 300;
    const r = replay(wavy, 'fixed-moderate', { cap });
    assert.ok(r.sells > 0);
    assert.ok(r.spentUsd > cap * 10, `spent ${r.spentUsd} from a ${cap} cap`);
    assert.ok(Math.abs(r.realizedProfit - r.soldCost * 0.015) < 1e-6);
    // Cash left counts against the cap: never above 100% even with profit banked.
    assert.ok(r.minCashLeftPct >= 0 && r.finalCashLeftPct <= 100);
    assert.ok(Math.abs(r.totalValue - (cap + r.realizedProfit + r.heldValue - r.heldCost)) < 1e-6);
  });

  it('never sells a lot on the day it was bought', () => {
    // The close never moves but every high is 10% up: a same-day sale would
    // leave nothing held at the end.
    const r = replay(candlesOf(range(300, () => 100), (c) => c * 1.1), 'fixed-moderate', { cap: 1_000_000 });
    assert.ok(r.heldCost > 0);
    assert.equal(r.longestHold.days, 1);
    assert.equal(r.buys - r.sells, r.heldLots);
    assert.equal(r.heldLots, 24, 'the last day\'s 24 hourly Moderate buys are still held');
  });

  it('reports the longest hold, including a lot still held at the end', () => {
    const r = replay(falling, 'fixed-moderate');
    assert.equal(r.sells, 0);
    assert.equal(r.longestHold.open, true);
    assert.equal(r.longestHold.days, r.days - 1);
  });

  it('values what is still held at the last close', () => {
    const r = replay(falling, 'fixed-moderate');
    const last = falling[falling.length - 1].close;
    assert.ok(Math.abs(r.heldValue - r.heldQty * last) < 1e-6);
    assert.ok(r.totalValue < r.startCash, 'buying all the way down loses value');
    assert.ok(Math.abs(r.totalReturnPct - (r.totalValue / r.startCash - 1) * 100) < 1e-9);
  });
});

const LEVELS = ['conservative', 'moderate', 'aggressive', 'maximum'];
const isUp = (/** @type {string|null} */ target) => target === 'aggressive' || target === 'maximum';

describe('replayAggressiveness rules', () => {
  it('maps the old depression score with the removed thresholds, inclusive at each boundary', () => {
    assert.equal(oldSuggestedLevel(0), 'conservative');
    assert.equal(oldSuggestedLevel(0.2499), 'conservative');
    assert.equal(oldSuggestedLevel(0.25), 'moderate');
    assert.equal(oldSuggestedLevel(0.4999), 'moderate');
    assert.equal(oldSuggestedLevel(0.5), 'aggressive');
    assert.equal(oldSuggestedLevel(0.7499), 'aggressive');
    assert.equal(oldSuggestedLevel(0.75), 'maximum');
    assert.equal(oldSuggestedLevel(1), 'maximum');
  });

  it('lowers a 1-2 vote recommendation one level at 75% cash used and releases it below 65%', () => {
    // A slow rise, an 7% drop that leaves 1-2 trend votes for about two months,
    // and one day whose high sells every lot and frees the cash.
    const closes = range(400, (i) => 100 * 1.0005 ** i);
    const top = closes[399];
    closes.push(...range(150, () => top * 0.93));
    const candles = candlesOf(closes, (c, i) => (i === 420 ? c * 1.2 : c));
    const r = replay(candles, 'new', { cap: 20_000 });
    let engaged = false;
    let prevCashLeft = 100;
    let lowered = 0;
    let releasedAfterLowered = 0;
    for (const day of r.daily) {
      const used = 1 - prevCashLeft / 100;
      if (isUp(day.trendTarget)) engaged = false;
      else if (used >= 0.75) engaged = true;
      else if (used < 0.65) engaged = false;
      const trendIndex = LEVELS.indexOf(/** @type {string} */ (day.trendLevel));
      const expected = engaged && !isUp(day.trendTarget) && trendIndex > 0 ? LEVELS[trendIndex - 1] : day.trendLevel;
      assert.equal(day.level, expected, `${day.date}: used ${used.toFixed(3)}`);
      if (day.trendLevel === 'moderate' && day.level === 'conservative') lowered++;
      if (lowered > 0 && day.trendLevel === 'moderate' && day.level === 'moderate') releasedAfterLowered++;
      prevCashLeft = day.cashLeftPct;
    }
    assert.ok(lowered > 0, 'the gate lowered Moderate at least once');
    assert.ok(releasedAfterLowered > 0, 'the gate released after the cash came back');
  });

  it('skips Cash Pacing in an uptrend even at a low level with little cash left', () => {
    // A fall, then a fast rise: the level climbs one step a week while all
    // three trend votes are already up.
    const closes = range(260, (i) => 1000 * 0.997 ** i);
    const bottom = closes[259];
    closes.push(...range(100, (i) => bottom * 1.01 ** (i + 1)));
    const r = replay(candlesOf(closes), 'new', { cap: 3_000 });
    let checked = 0;
    let prevCashLeft = 100;
    for (const day of r.daily) {
      if (isUp(day.trendTarget) && (day.level === 'conservative' || day.level === 'moderate') && prevCashLeft < 60 && day.buys > 0) {
        assert.equal(day.pacedBuys, 0, day.date);
        checked++;
      }
      prevCashLeft = day.cashLeftPct;
    }
    assert.ok(checked > 0, 'some uptrend days at a low level with under 60% cash left');
    assert.ok(r.daily.some((day) => day.pacedBuys > 0), 'pacing slows buys outside the uptrend');
  });

  it('boosts buys below the average cost at a fixed level, and caps the boost for the new rules in a downtrend', () => {
    const extra = { cap: 1_000_000 };
    const fixed = replay(falling, 'fixed-moderate', extra);
    assert.ok(fixed.spentUsd / fixed.buys > BASE.baseSize * 1.2, `average buy ${fixed.spentUsd / fixed.buys}`);
    const next = replay(falling, 'new', extra);
    assert.ok(next.daily.every((day) => day.trendTarget === 'conservative'));
    assert.ok(next.spentUsd <= next.buys * BASE.baseSize + 1e-6, `average buy ${next.spentUsd / next.buys}`);
  });

  it('can space buys by minIntervalMs, the fastest the waits allow', () => {
    const flat = candlesOf(range(230, () => 100));
    const slow = replay(flat, 'fixed-moderate', { cap: 1e9 });
    const fast = replay(flat, 'fixed-moderate', { cap: 1e9, waitKey: 'minIntervalMs' });
    assert.equal(slow.buys, slow.days * 24);
    assert.equal(fast.buys, fast.days * 720);
  });

  it('flags the longest hold as still held when an open lot ties it', () => {
    // Lots from day 220 sell on day 230 (10 days); lots bought on day 230 are
    // still held 10 days later.
    const r = replay(candlesOf(range(241, () => 100), (c, i) => (i === 230 ? c * 1.1 : c)), 'fixed-moderate', { cap: 1e9 });
    assert.equal(r.longestHold.days, 10);
    assert.equal(r.longestHold.open, true);
  });

  it('reports the average cash left and the share of days below 10%', () => {
    const r = replay(falling.slice(0, 300), 'new');
    const daily = r.daily.map((day) => day.cashLeftPct);
    assert.ok(Math.abs(r.avgCashLeftPct - daily.reduce((a, b) => a + b, 0) / daily.length) < 1e-9);
    assert.equal(r.daysBelow10PctShare, daily.filter((v) => v < 10).length / daily.length);
    assert.ok(r.daysBelow10PctShare > 0 && r.daysBelow10PctShare < 1);
  });
});

describe('replay CLI history', () => {
  it('says when the exchange returned less history than asked for', () => {
    const candles = candlesOf(range(500, () => 100));
    const text = describeHistory({ requestedDays: 1095, candles });
    assert.match(text, /500 completed days/);
    assert.match(text, /less history than the 1095 days asked for/);
    assert.match(text, new RegExp(`${dateOf(0)} to ${dateOf(499)}`));
    assert.doesNotMatch(describeHistory({ requestedDays: 500, candles }), /less history/);
    assert.doesNotMatch(describeHistory({ requestedDays: null, candles }), /less history/);
  });

  it('fetches public daily candles in a bounded number of pages', async () => {
    /** @type {string[]} */
    const urls = [];
    const now = T0 + 1095 * DAY + 3_600_000;
    /** @param {string | URL} url */
    const fakeFetch = async (url) => {
      urls.push(String(url));
      const u = new URL(String(url));
      const start = Number(u.searchParams.get('start')) * 1000;
      const end = Number(u.searchParams.get('end')) * 1000;
      const rows = [];
      for (let t = Math.ceil(start / DAY) * DAY; t < end; t += DAY) {
        rows.push({ start: String(t / 1000), open: '1', high: '1', low: '1', close: '1', volume: '1' });
      }
      return new Response(JSON.stringify({ candles: rows }), { status: 200 });
    };
    const candles = await fetchDailyCandles({ exchange: 'coinbase', productId: 'BTC-USDC', days: 1095, now, fetchImpl: fakeFetch });
    assert.ok(urls.length <= 5, `${urls.length} requests`);
    assert.ok(urls.every((u) => u.startsWith('https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USDC/candles?')));
    // The still-forming day is dropped; the rest is sorted and unique.
    assert.equal(candles[candles.length - 1].timestamp, T0 + 1094 * DAY);
    assert.equal(new Set(candles.map((c) => c.timestamp)).size, candles.length);
    assert.ok(candles.length >= 1094);
  });

  it('fails with a clear message when the exchange refuses', async () => {
    const fakeFetch = async () => new Response('nope', { status: 503, statusText: 'Service Unavailable' });
    await assert.rejects(
      fetchDailyCandles({ exchange: 'gemini', productId: 'ETH-USD', days: 400, now: T0, fetchImpl: fakeFetch }),
      /Could not fetch daily candles from gemini: HTTP 503/,
    );
  });
});

describe('replay report baseline', () => {
  const results = Object.fromEntries(['fixed-moderate', 'old-suggestion', 'new'].map((mode) => [mode, replay(falling.slice(0, 260), /** @type {any} */ (mode))]));
  /** @param {string|null} currentLevel @param {{autoFollow: boolean, pacing: boolean}} on */
  const report = (currentLevel, on) => formatReport({
    exchange: 'coinbase', pair: 'BTC-USDC', history: 'Daily history: test.',
    fund: { cap: BASE.cap, baseSize: BASE.baseSize, minSize: BASE.minSize, lookbackDays: 365 },
    switches: { ...on, macro: true, longTermBias: true },
    currentLevel, presets: BASE.presets, results, fastest: results,
  });

  it('calls Fixed Moderate the current setting only at Moderate with both switches off', () => {
    assert.match(report('moderate', { autoFollow: false, pacing: false }), /Fixed Moderate is this fund's current setting\./);
  });

  it('says which switches are on otherwise', () => {
    const follow = report('moderate', { autoFollow: true, pacing: false });
    assert.doesNotMatch(follow, /Fixed Moderate is this fund's current setting/);
    assert.match(follow, /Fixed Moderate is not this fund's current setting: Auto-follow is on\./);
    assert.match(report('moderate', { autoFollow: true, pacing: true }),
      /Fixed Moderate is not this fund's current setting: Auto-follow and Cash Pacing are on\./);
    assert.match(report('moderate', { autoFollow: false, pacing: true }),
      /Fixed Moderate is not this fund's current setting: Cash Pacing is on\./);
    assert.match(report('aggressive', { autoFollow: false, pacing: true }),
      /Fixed Moderate is not this fund's current setting: it is at Aggressive, and Cash Pacing is on\./);
    assert.match(report('moderate', { autoFollow: false, pacing: true }), /Auto-follow off, Cash Pacing on/);
  });
});

describe('replay CLI', () => {
  /** @type {string[]} */
  const scratch = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('prints the three modes from saved config and a candle file, and writes nothing', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cm-replay-data-'));
    const work = mkdtempSync(join(tmpdir(), 'cm-replay-work-'));
    scratch.push(dataDir, work);
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
      configFormat: 2,
      exchanges: {
        coinbase: {
          enabled: false,
          pairs: { 'BTC-USDC': { productId: 'BTC-USDC', regime: { maxUsdcDeployed: 2000, baseSizeUsdc: 40 } } },
        },
      },
      global: { aggressivenessPresets: { moderate: { maxIntervalMs: 5_400_000 } } },
    }));
    mkdirSync(join(dataDir, 'coinbase', 'BTC-USDC'), { recursive: true });
    writeFileSync(join(dataDir, 'coinbase', 'BTC-USDC', 'regime-state.json'), '{}');
    const candleFile = join(work, 'candles.json');
    writeFileSync(candleFile, JSON.stringify({ candles: falling }));

    const snapshot = () => readdirSync(dataDir, { recursive: true, withFileTypes: true }).map((entry) => {
      const file = join(entry.parentPath, entry.name);
      return entry.isFile() ? `${file}:${statSync(file).mtimeMs}:${readFileSync(file, 'utf8')}` : file;
    }).sort();
    const before = snapshot();
    const result = spawnSync(process.execPath, [SCRIPT, '--exchange', 'coinbase', '--pair', 'btc-usdc', '--candles', candleFile], {
      env: { ...process.env, CRITICAL_MASS_DATA_DIR: dataDir },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(snapshot(), before);

    const out = result.stdout;
    assert.match(out, /coinbase BTC-USDC/);
    assert.match(out, new RegExp(`${dateOf(220)} to ${dateOf(599)} \\(380 days\\)`));
    assert.match(out, /Fixed Moderate/);
    assert.match(out, /Old suggestion/);
    assert.match(out, /New/);
    assert.match(out, /\$2,000/, 'the fund cap from saved config');
    assert.match(out, /Moderate 1h 30m/, 'the saved Moderate preset wait');
    assert.match(out, /Estimates from daily prices\. They leave out intraday fills, fees, ladders and volatility scaling\./);
    assert.match(out, /slowest/i);
    assert.match(out, /Fastest the buy waits allow/);
    assert.match(out, /live falls between the two/i);
    assert.match(out, /Average cash left/);
    assert.match(out, /Days below 10% cash/);
    assert.match(out, /maxCycleBuys/);
    assert.match(out, /followed every day with no delay/);
    assert.match(out, /CAUTION and TREND/);
    assert.match(out, /Current level: Custom \(matches no preset\)/);
    assert.match(out, /Fixed Moderate is not this fund's current setting: it matches no preset\./);
    assert.match(out, /Auto-follow off, Cash Pacing off/);
    assert.match(out, /Buys made smaller or later by Cash Pacing/);
    assert.doesNotMatch(out, /Buys slowed by Cash Pacing/);
    assert.match(out, /New needs Macro Regime and Long-Term Bias on/);
    assert.match(out, /This fund: Macro Regime off, Long-Term Bias on\./);
    assert.match(out, /macro DECLINE/);
    // The fastest table carries the average and the share of days below 10% too.
    const fastestBlock = out.slice(out.indexOf('Fastest the buy waits allow'), out.indexOf('Live falls between'));
    assert.match(fastestBlock, /Average cash left/);
    assert.match(fastestBlock, /Days below 10% cash/);
    // Main table, then the fastest rows, then notes, then level changes.
    const order = ['Lowest cash left', 'Fastest the buy waits allow', 'Estimates from daily prices', 'Level changes'].map((t) => out.indexOf(t));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(order.every((i) => i >= 0));
  });

  it('refuses an unknown fund', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cm-replay-data-'));
    scratch.push(dataDir);
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ configFormat: 2, exchanges: {}, global: {} }));
    const result = spawnSync(process.execPath, [SCRIPT, '--exchange', 'coinbase', '--pair', 'BTC-USDC', '--candles', 'none.json'], {
      env: { ...process.env, CRITICAL_MASS_DATA_DIR: dataDir },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown configured fund for coinbase: BTC-USDC/);
    assert.deepEqual(readdirSync(dataDir), ['config.json']);
  });
});
