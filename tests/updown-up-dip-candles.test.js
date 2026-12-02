const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createUpDipCandles } = require('../src/updown/up-dip-candles');

const MIN = 60_000;
const TF_MS = { '1m': MIN, '5m': 5 * MIN, '15m': 15 * MIN, '1h': 60 * MIN, '1d': 1440 * MIN };
/** 12:10:20 on a UTC day, so 12:10 is in progress and the 5m bucket 12:10-12:14 has just begun. */
const M10 = Date.UTC(2026, 10, 23, 12, 10);

let clock, seeds, fetches, substitutes, recorded, push, unsubscribed, candles, failing, coinbase, coinbaseFetches, minuteWitness;

const seedFor = (tf) => {
  const step = TF_MS[tf];
  const current = Math.floor(M10 / step) * step;
  // Twelve completed bars, then the one in progress.
  return Array.from({ length: 13 }, (_, i) => ({ timestamp: current - (12 - i) * step, open: 100, high: 110, low: 90, close: 100, volume: 1 }));
};
const make = (over = {}) => {
  candles = createUpDipCandles({
    subscribeIndex: (fn) => { push = fn; return () => { unsubscribed++; push = () => {}; }; },
    readIndexMinutes: () => recorded,
    fetchCandles: async (tf, count) => {
      fetches.push([tf, count, clock]);
      if (failing.has(tf)) return [];
      if (seeds[tf]) { const s = seeds[tf]; delete seeds[tf]; return s; }
      return substitutes;
    },
    fetchCoinbase: async (from, to) => { coinbaseFetches.push([from, to, clock]); return coinbase(from, to); },
    getCoinbaseMinute: (ts) => minuteWitness(ts),
    clock: () => clock, logger: { info() {}, warn() {} }, ...over,
  });
  return candles;
};
/** Seed at 12:10:20 with every timeframe available. */
const ready = async () => {
  make();
  candles.start({ timer: false });
  await candles.poll();
  fetches.length = 0;
};
/** `n` index values spread over a minute: 100, then up to `high`, down to `low`, ending at `close`. */
const minute = (ts, n, { open = 100, high = 105, low = 95, close = 102 } = {}) => {
  const values = [open, high, low, ...Array(Math.max(0, n - 4)).fill(open), close].slice(0, n);
  values.forEach((value, i) => push({ value, timestamp: ts + Math.floor(i * (MIN / n)) }));
};
const at = async (ms) => { clock = ms; await candles.poll(); };
const last = (tf = '1m') => candles.getCandles(tf).at(-1);

beforeEach(() => {
  clock = M10 + 20_000;
  seeds = Object.fromEntries(Object.keys(TF_MS).map((tf) => [tf, seedFor(tf)]));
  fetches = [];
  substitutes = [];
  recorded = [];
  unsubscribed = 0;
  failing = new Set();
  coinbaseFetches = [];
  // Coinbase REST answers every minute asked for; the 1s feed has seen nothing.
  coinbase = (from, to) => Array.from({ length: Math.floor((to - from) / MIN) + 1 }, (_, i) => ({ timestamp: from + i * MIN, low: 1, high: 999 }));
  minuteWitness = () => null;
  push = () => {};
});
afterEach(() => candles?.stop());

describe('seeding', () => {
  it('is ready only once every timeframe has history', async () => {
    failing.add('15m');
    make();
    candles.start({ timer: false });
    await candles.poll();
    assert.equal(candles.isReady(), false);
    assert.deepEqual(candles.getCandles('1m'), [], 'nothing is served before every timeframe is seeded');
    failing.clear();
    await at(clock + 29_000);
    assert.equal(candles.isReady(), false, 'retries every 30s');
    await at(clock + 1_000);
    assert.equal(candles.isReady(), true);
    assert.equal(fetches.filter(([tf]) => tf === '1m').length, 1, 'a seeded timeframe is not fetched again');
  });

  it('serves completed bars only, marking 1m seeds as substitutes', async () => {
    await ready();
    assert.equal(candles.getCandles('1m').length, 12);
    assert.equal(last().timestamp, M10 - MIN);
    assert.ok(candles.getCandles('1m').every((c) => c.substitute === true));
    for (const tf of ['5m', '15m', '1h', '1d']) assert.equal(candles.getCandles(tf).length, 12, tf);
  });

  it('logs HTTP failures and seeds the full daily window on retry', async (t) => {
    const warnings = [];
    const pageSizes = [];
    let failDaily = true;
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(globalThis, 'fetch', async (url) => {
      const params = new URL(url).searchParams;
      const tf = params.get('timeframe').toLowerCase();
      const count = Number(params.get('count'));
      if (tf === '1d') {
        pageSizes.push(count);
        if (failDaily) return { ok: false, status: 503 };
      }
      const span = TF_MS[tf];
      const newest = Math.floor(Number(params.get('end_ts')) / span) * span;
      const data = Array.from({ length: count }, (_, i) => ({ t: newest - i * span, o: '1', h: '2', l: '0.5', c: '1.5', v: '3' }));
      return { ok: true, json: async () => ({ result: { data } }) };
    });
    make({ fetchCandles: undefined, logger: { info() {}, warn: (...args) => warnings.push(args) } });
    candles.start({ timer: false });
    await candles.poll();
    assert.equal(candles.isReady(), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /BTC_USD 1d candles: HTTP 503/);
    assert.equal(warnings[0][1].action, 'up-dip-fetch');

    failDaily = false;
    await at(clock + 30_000);
    assert.equal(candles.isReady(), true);
    assert.deepEqual(pageSizes, [300, 300, 65]);
    const daily = candles.getCandles('1d');
    assert.equal(daily.length, 364, 'the in-progress candle is excluded');
    assert.ok(daily.every((bar, i) => i === 0 || bar.timestamp - daily[i - 1].timestamp === TF_MS['1d']));
  });

  it('stays consistent when minutes and buckets end while it is fetching', async () => {
    clock = M10 + 4 * MIN + 50_000; // 12:14:50: the 5m bucket ends in 10 seconds
    const bars = (tf, upTo) => Array.from({ length: 12 }, (_, i) => ({ timestamp: upTo - (11 - i) * TF_MS[tf], open: 100, high: 110, low: 90, close: 100, volume: 1 }));
    make({ fetchCandles: async (tf) => {
      if (tf === '1m') { if (clock > M10 + 5 * MIN) return []; clock = M10 + 5 * MIN + 5_000; return bars('1m', M10 + 4 * MIN); }
      return bars(tf, Math.floor(clock / TF_MS[tf]) * TF_MS[tf]);
    } });
    candles.start({ timer: false });
    await candles.poll();
    assert.equal(last().timestamp, M10 + 3 * MIN, 'the 12:14 bar was still open when it was fetched');
    minute(M10 + 4 * MIN, 60);
    minute(M10 + 5 * MIN, 60);
    await at(M10 + 6 * MIN + 2_000);
    const times = candles.getCandles('5m').map((c) => c.timestamp);
    assert.deepEqual(times, [...new Set(times)].sort((a, b) => a - b), 'no bucket is repeated');
    assert.equal(times.at(-1), M10);
  });

  it('prefers recorded index minutes with at least 30 samples', async () => {
    recorded = [
      { t: M10 - 2 * MIN, open: 1, high: 2, low: 0.5, close: 1.5, samples: 30 },
      { t: M10 - MIN, open: 7, high: 8, low: 6, close: 7, samples: 29 },
    ];
    await ready();
    const [a, b] = candles.getCandles('1m').slice(-2);
    assert.deepEqual(a, { timestamp: M10 - 2 * MIN, open: 1, high: 2, low: 0.5, close: 1.5, volume: 0, coinbase: { low: 1, high: 999, complete: true } });
    assert.equal(b.close, 100);
    assert.equal(b.substitute, true);
  });

  it('uses substitute candles when the async history read fails', async () => {
    const warnings = [];
    make({
      readIndexMinutes: async () => { throw new Error('disk'); },
      logger: { info() {}, warn: (msg) => warnings.push(msg) },
    });
    candles.start({ timer: false });
    await candles.poll();
    assert.equal(candles.isReady(), true);
    assert.equal(last().substitute, true);
    assert.match(warnings[0], /Recorded index minutes could not be read: disk/);
  });
});

describe('live minutes', () => {
  it('builds the exact bar from index values, two seconds after the minute ends', async () => {
    await ready();
    minute(M10, 60);
    await at(M10 + MIN + 1_999);
    assert.equal(last().timestamp, M10 - MIN, 'late values are still allowed for');
    await at(M10 + MIN + 2_000);
    assert.deepEqual(last(), { timestamp: M10, open: 100, high: 105, low: 95, close: 102, volume: 0, coinbase: null });
    assert.deepEqual(fetches, []);
  });

  it('ignores non-finite index values and timestamps', async () => {
    await ready();
    push({ value: Number.NaN, timestamp: M10 });
    minute(M10, 30);
    push({ value: Infinity, timestamp: M10 + 59_000 });
    push({ value: -Infinity, timestamp: M10 + 59_001 });
    push({ value: 999, timestamp: Number.NaN });
    push({ value: 999, timestamp: Infinity });
    await at(M10 + MIN + 2_000);
    assert.deepEqual(last(), { timestamp: M10, open: 100, high: 105, low: 95, close: 102, volume: 0, coinbase: null });
    assert.deepEqual(fetches, []);
  });

  it('never serves the minute in progress', async () => {
    await ready();
    minute(M10, 60);
    await at(M10 + 59_000);
    assert.equal(last().timestamp, M10 - MIN);
  });

  it('accepts 30 values and refuses 29', async () => {
    await ready();
    minute(M10, 30);
    await at(M10 + MIN + 2_000);
    assert.equal(last().substitute, undefined);
    minute(M10 + MIN, 29);
    substitutes = [{ timestamp: M10 + MIN, open: 200, high: 201, low: 199, close: 200, volume: 3 }];
    await at(M10 + 2 * MIN + 2_000);
    assert.deepEqual(last(), { timestamp: M10 + MIN, open: 200, high: 201, low: 199, close: 200, volume: 3, substitute: true, coinbase: { low: 1, high: 999, complete: true } });
    assert.equal(candles.getStatus().substitutes, 1);
  });

  it('does not use an unfinished exchange candle', async () => {
    await ready();
    await at(M10 + MIN + 2_000);
    substitutes = [{ timestamp: M10 + MIN, open: 1, high: 1, low: 1, close: 1, volume: 1 }];
    await at(M10 + MIN + 22_000);
    assert.equal(last().timestamp, M10 - MIN);
  });

  it('holds later minutes behind a missing one, then leaves a gap after two minutes', async () => {
    await ready();
    minute(M10 + MIN, 60);
    await at(M10 + MIN + 2_000);
    assert.equal(candles.getStatus().waitingFor, M10);
    await at(M10 + 2 * MIN + 2_000);
    assert.equal(last().timestamp, M10 - MIN, 'a complete later minute waits its turn');
    await at(M10 + MIN + 2_000 + 119_000);
    assert.equal(last().timestamp, M10 - MIN);
    await at(M10 + MIN + 2_000 + 120_000);
    assert.equal(last().timestamp, M10 + MIN);
    assert.equal(candles.getCandles('1m').some((c) => c.timestamp === M10), false);
    assert.equal(candles.getStatus().gaps, 1);
    assert.equal(candles.getStatus().waitingFor, M10 + 2 * MIN, 'the next minute is due by now and has no data');
  });

  it('is waiting for nothing when every due minute is in', async () => {
    await ready();
    minute(M10, 60);
    await at(M10 + MIN + 2_000);
    assert.equal(candles.getStatus().waitingFor, null);
  });

  it('does not use a candle fetched before its minute ended', async () => {
    const complete = [{ timestamp: M10, open: 1, high: 1, low: 1, close: 1, volume: 1 }];
    const partial = { timestamp: M10 + MIN, open: 9, high: 9, low: 9, close: 9, volume: 1 };
    let calls = 0;
    make({ fetchCandles: async (tf) => {
      if (seeds[tf]) { const s = seeds[tf]; delete seeds[tf]; return s; }
      calls++;
      clock = M10 + 2 * MIN + 5_000; // slow: the next minute ends while this is in flight
      return [...complete, partial];
    } });
    candles.start({ timer: false });
    await candles.poll();
    await at(M10 + 2 * MIN - 1_000);
    assert.equal(calls, 1);
    assert.equal(last().timestamp, M10);
  });

  it('asks the exchange at most every 20 seconds while waiting', async () => {
    await ready();
    for (let s = 2; s <= 62; s++) await at(M10 + MIN + s * 1000);
    assert.deepEqual(fetches.map(([, , t]) => (t - M10 - MIN) / 1000), [2, 22, 42, 62]);
  });

  it('catches up after a long sleep from one fetch instead of declaring gaps', async () => {
    await ready();
    const wake = M10 + 45 * MIN + 10_000;
    substitutes = Array.from({ length: 46 }, (_, i) => ({ timestamp: M10 + i * MIN, open: 50 + i, high: 60 + i, low: 40 + i, close: 50 + i, volume: 1 }));
    await at(wake);
    assert.equal(last().timestamp, M10 + 44 * MIN);
    assert.equal(candles.getStatus().gaps, 0);
    assert.equal(fetches.length, 1);
    assert.ok(fetches[0][1] >= 45, 'asks for enough candles');
  });

  it('still tries for two minutes after a sleep before giving up', async () => {
    await ready();
    const wake = M10 + 45 * MIN + 10_000;
    await at(wake);
    assert.equal(candles.getStatus().gaps, 0);
    await at(wake + 119_000);
    assert.equal(candles.getStatus().gaps, 0);
    await at(wake + 120_000);
    assert.ok(candles.getStatus().gaps >= 45);
  });
});

describe('the Coinbase witness', () => {
  const sub = (i) => ({ timestamp: M10 + i * MIN, open: 50, high: 60, low: 40, close: 50, volume: 1 });

  it('comes from the 1s feed on an index bar, with no request', async () => {
    await ready();
    coinbaseFetches.length = 0;
    minuteWitness = (ts) => ({ low: 5, high: 6, complete: ts === M10 });
    minute(M10, 60);
    await at(M10 + MIN + 2_000);
    assert.deepEqual(last().coinbase, { low: 5, high: 6, complete: true });
    assert.deepEqual(coinbaseFetches, []);
  });

  it('is fetched for seeded substitutes', async () => {
    await ready();
    assert.ok(candles.getCandles('1m').every((c) => c.coinbase.complete === true));
  });

  it('holds seeding for two minutes when Coinbase does not answer, then goes on without it', async () => {
    coinbase = () => [];
    make();
    candles.start({ timer: false });
    const t0 = clock;
    for (let s = 0; s < 120; s += 10) { await at(t0 + s * 1000); assert.equal(candles.isReady(), false, `at ${s}s`); }
    await at(t0 + 120_000);
    assert.equal(candles.isReady(), true);
    assert.equal(last().coinbase, null);
  });

  it('holds a live substitute until it is known', async () => {
    await ready();
    substitutes = [sub(0)];
    coinbase = () => [];
    await at(M10 + MIN + 2_000);
    assert.equal(last().timestamp, M10 - MIN);
    coinbase = (from) => [{ timestamp: from, low: 33, high: 44 }];
    await at(M10 + MIN + 22_000);
    assert.deepEqual(last().coinbase, { low: 33, high: 44, complete: true });
  });

  it('gives up after two minutes and says so, without losing the minute', async () => {
    await ready();
    substitutes = [sub(0)];
    coinbase = () => [];
    for (let s = 2; s <= 122; s += 10) await at(M10 + MIN + s * 1000);
    const bar = candles.getCandles('1m').find((c) => c.timestamp === M10);
    assert.deepEqual([bar.substitute, bar.coinbase], [true, null]);
  });

  it('does not fall ever further behind while Coinbase stays down', async () => {
    await ready();
    coinbase = () => [];
    substitutes = Array.from({ length: 30 }, (_, i) => sub(i));
    for (let s = 2; s <= 20 * 60; s += 10) await at(M10 + MIN + s * 1000);
    assert.ok(last().timestamp >= M10 + 16 * MIN, new Date(last().timestamp).toISOString());
  });

  it('uses a complete 1s minute instead of waiting for a request', async () => {
    await ready();
    substitutes = [sub(0)];
    coinbase = () => [];
    minuteWitness = () => ({ low: 7, high: 8, complete: true });
    await at(M10 + MIN + 2_000);
    assert.deepEqual(last().coinbase, { low: 7, high: 8, complete: true });
  });

  it('survives a request that throws', async () => {
    await ready();
    substitutes = [sub(0)];
    coinbase = () => { throw new Error('network'); };
    await at(M10 + MIN + 2_000);
    assert.equal(candles.isReady(), true);
  });
});

describe('long outages', () => {
  const flat = (i) => ({ timestamp: M10 + i * MIN, open: 50, high: 60, low: 40, close: 50, volume: 1 });

  it('longer than one request skip to the oldest candle available and keep the rest', async () => {
    await ready();
    substitutes = Array.from({ length: 300 }, (_, i) => flat(60 + i)); // minutes 60..359 of a 360-minute sleep
    await at(M10 + 360 * MIN + 10_000);
    assert.equal(candles.getStatus().gaps, 60);
    assert.equal(last().timestamp, M10 + 359 * MIN);
    assert.equal(fetches[0][1], 300, 'live catch-up only asks for one page');
  });

  it('a minute the exchange omitted inside a normal request is still waited for', async () => {
    await ready();
    substitutes = [flat(1), flat(2)];
    await at(M10 + 3 * MIN + 2_000);
    assert.equal(candles.getStatus().gaps, 0);
    assert.equal(last().timestamp, M10 - MIN);
  });

  it('are backfilled for the indicators once the exchange answers', async () => {
    await ready();
    const down = M10 + MIN + 2_000;
    for (let s = 0; s <= 30 * 60; s += 30) await at(down + s * 1000);
    const holes = candles.getStatus().gaps;
    assert.ok(holes > 20);
    for (const tf of Object.keys(TF_MS)) if (tf !== '1m') seeds[tf] = seedFor(tf).map((c) => ({ ...c, close: 77 }));
    substitutes = Array.from({ length: 180 }, (_, i) => flat(i - 140));
    const back = Math.floor(clock / MIN) * MIN;
    for (let i = 0; i < 3; i++) { minute(back + i * MIN, 60); await at(back + (i + 1) * MIN + 2_000); }
    const times = candles.getCandles('1m').map((c) => c.timestamp);
    for (let i = 1; i < times.length; i++) assert.equal(times[i] - times[i - 1], MIN, new Date(times[i]).toISOString());
    assert.equal(candles.getCandles('5m').at(-1).close, 77, 'higher timeframes are refreshed too');
    assert.equal(candles.getCandles('1m').find((c) => c.timestamp === M10 + 5 * MIN).substitute, true);
  });

  it('keep index bars when backfilling around them', async () => {
    await ready();
    minute(M10 + MIN, 60, { close: 123 });
    for (let s = 2; s <= 130; s += 4) await at(M10 + MIN + s * 1000);
    substitutes = Array.from({ length: 180 }, (_, i) => flat(i - 170));
    for (const tf of Object.keys(TF_MS)) if (tf !== '1m') seeds[tf] = seedFor(tf);
    minute(M10 + 3 * MIN, 60);
    for (let s = 0; s <= 60; s += 5) await at(M10 + 4 * MIN + s * 1000);
    const bar = candles.getCandles('1m').find((c) => c.timestamp === M10 + MIN);
    assert.deepEqual([bar.close, bar.substitute], [123, undefined]);
  });
});

describe('higher timeframes', () => {
  it('complete with their last minute and not before', async () => {
    await ready();
    const before = candles.getCandles('5m').length;
    for (let i = 0; i < 5; i++) {
      minute(M10 + i * MIN, 60, { high: 300 + i, low: 50 - i, close: 102 + i });
      await at(M10 + (i + 1) * MIN + 2_000);
      assert.equal(candles.getCandles('5m').length, before + (i === 4 ? 1 : 0), `after minute ${i}`);
    }
    const bar = last('5m');
    assert.equal(bar.timestamp, M10);
    assert.deepEqual([bar.high, bar.low, bar.close], [304, 46, 106]);
  });

  it('complete when the bucket\'s last minute was a gap', async () => {
    await ready();
    const before = candles.getCandles('5m').length;
    for (const i of [0, 1, 2, 3, 5]) minute(M10 + i * MIN, 60);
    for (let t = M10 + MIN + 2_000; t <= M10 + 8 * MIN; t += 10_000) await at(t);
    assert.equal(candles.getCandles('5m').length, before + 1);
    assert.equal(last('5m').timestamp, M10);
  });

  it('keep the seeded open of a bucket already in progress', async () => {
    seeds['1h'].at(-1).open = 77;
    await ready();
    for (let i = 0; i < 50; i++) { minute(M10 + i * MIN, 60); await at(M10 + (i + 1) * MIN + 2_000); }
    assert.equal(last('1h').timestamp, M10 - 10 * MIN);
    assert.equal(last('1h').open, 77);
  });

  it('are bounded', async () => {
    await ready();
    for (let i = 0; i < 200; i++) { minute(M10 + i * MIN, 60); await at(M10 + (i + 1) * MIN + 2_000); }
    assert.equal(candles.getCandles('1m').length, 180);
  });
});

describe('lifecycle', () => {
  it('stop unsubscribes and later polls do nothing', async () => {
    await ready();
    candles.stop();
    assert.equal(unsubscribed, 1);
    await at(M10 + 10 * MIN);
    assert.deepEqual(fetches, []);
  });

  it('a fetch that returns after stop changes nothing', async () => {
    let release;
    make({ fetchCandles: () => new Promise((resolve) => { release = () => resolve(seedFor('1m')); }) });
    candles.start({ timer: false });
    const polling = candles.poll();
    candles.stop();
    release();
    await polling;
    assert.equal(candles.isReady(), false);
    assert.deepEqual(candles.getCandles('1m'), []);
  });

  it('keeps the restarted poll isolated from a pending history read', async () => {
    const firstReadStarted = Promise.withResolvers();
    const secondReadStarted = Promise.withResolvers();
    const firstHistory = Promise.withResolvers();
    const secondHistory = Promise.withResolvers();
    let reads = 0;
    make({
      fetchCandles: async (tf) => seedFor(tf),
      readIndexMinutes: () => {
        if (++reads === 1) {
          firstReadStarted.resolve();
          return firstHistory.promise;
        }
        secondReadStarted.resolve();
        return secondHistory.promise;
      },
    });
    candles.start({ timer: false });
    const oldPoll = candles.poll();
    await firstReadStarted.promise;
    candles.stop();
    candles.start({ timer: false });
    const newPoll = candles.poll();
    assert.notEqual(newPoll, oldPoll);
    await secondReadStarted.promise;

    firstHistory.resolve([{ t: M10 - MIN, open: 5, high: 5, low: 5, close: 5, samples: 60 }]);
    await oldPoll;
    assert.equal(candles.isReady(), false, 'stale history cannot seed the restarted service');
    assert.equal(candles.poll(), newPoll, 'stale completion cannot clear the pending poll');

    secondHistory.resolve([{ t: M10 - MIN, open: 7, high: 7, low: 7, close: 7, samples: 60 }]);
    await newPoll;
    assert.equal(candles.isReady(), true);
    assert.equal(last().close, 7);
  });

  it('start twice subscribes once', async () => {
    let subs = 0;
    make({ subscribeIndex: () => { subs++; return () => {}; } });
    candles.start({ timer: false });
    candles.start({ timer: false });
    assert.equal(subs, 1);
  });

  it('does not stack polls while a fetch is in flight', async () => {
    let inFlight = 0, most = 0;
    make({ fetchCandles: async () => { most = Math.max(most, ++inFlight); await new Promise((r) => setImmediate(r)); inFlight--; return []; } });
    candles.start({ timer: false });
    await Promise.all([candles.poll(), candles.poll(), candles.poll()]);
    assert.equal(most, 1);
  });
});

describe('recorded index files', () => {
  it('are read from data/btc-feed, skipping torn, thin, and non-finite rows', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'up-dip-candles-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'btc-feed'));
    const line = (t0, close, samples = 60) => JSON.stringify({ t: t0, open: close, high: close, low: close, close, samples });
    fs.writeFileSync(path.join(root, 'btc-feed', 'index-2026-11-23.jsonl'), [
      line(M10 - MIN, 12),
      '{"t":17',
      line(M10 - 2 * MIN, 11),
      line(M10 - 3 * MIN, 8, 29),
      line(M10 - 4 * MIN, Infinity),
    ].join('\n'));
    make({ DATA_DIR: root, readIndexMinutes: undefined });
    candles.start({ timer: false });
    await candles.poll();
    assert.deepEqual(candles.getCandles('1m').slice(-4).map((c) => c.close), [100, 100, 11, 12]);
  });
});
