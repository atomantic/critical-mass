// @ts-check
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { replayAggressiveness } = require('../src/regime/aggressiveness-replay');
const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('../src/config/regime-preset-contract');
const { fetchDailyCandles, describeHistory } = require('../scripts/replay-aggressiveness');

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
