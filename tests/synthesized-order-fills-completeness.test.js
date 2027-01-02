// @ts-check
// ---------------------------------------------------------------------------
// Regression coverage for issue #679: Crypto.com and Gemini have no
// per-order fills endpoint, so getOrderFills() synthesizes fills from a
// trade-history scan. Several paths could return an INCOMPLETE fill set with
// no error — a GTC body TP resting longer than the old 7-day Crypto.com
// lookback cap, an order-detail/status lookup blip that fell back to a
// short scan, or the two never cross-checking the filled total they
// returned against the exchange's own cumulative_quantity/executed_amount.
//
// Both adapters must now:
//   1. Bound the trade scan by the order's own create_time (no artificial
//      lookback cap for Crypto.com).
//   2. Rethrow when the order-detail/status lookup fails, rather than
//      degrading to a short fallback scan.
//   3. Reject with `{ incompleteFills: true }` when the matched fill total
//      falls short of the order's own filled quantity.
// ---------------------------------------------------------------------------
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { restQueueTiming } = require('../src/adapters/base-adapter');
const { createHealthMonitor, instrumentAdapterForHealth } = require('../src/engine/health-monitor');
const { skipRealDelays } = require('./virtual-clock');

let originalFetch;
let keysPaths;

// Virtual clock for every test in this file: timers advance Date.now() instead
// of sleeping, so adapter request pacing and fill-scan retry delays cost no
// wall time and the recorded timings reflect the pacing slots exactly.
skipRealDelays();

beforeEach(() => {
  originalFetch = global.fetch;
  keysPaths = [];
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const keysPath of keysPaths) {
    fs.rmSync(keysPath, { force: true });
  }
});

const writeKeys = (prefix) => {
  const keysPath = path.join(os.tmpdir(), `${prefix}-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
  keysPaths.push(keysPath);
  return keysPath;
};

// ---------------------------------------------------------------------------
// Crypto.com
// ---------------------------------------------------------------------------

describe('Crypto.com getOrderFills completeness (issue #679)', () => {
  const NS_PER_MS = 1_000_000n;
  const ORDER_ID = 'ORDER-1';
  const now = Date.now();
  const createTime = now - 10 * 24 * 60 * 60 * 1000; // order created 10 days ago
  // Offset well clear of any 24h bucket boundary the adapter's backward walk
  // might land on.
  const oldTradeTime = now - 9 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000; // ~9d ago
  const recentTradeTime = now - 2 * 60 * 60 * 1000; // 2h ago

  const oldTrade = {
    trade_id: 'cdc-old', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
    traded_quantity: '1000', fees: '-0.5', fee_instrument_name: 'USDT',
    create_time: oldTradeTime, taker_side: 'MAKER',
  };
  const recentTrade = {
    trade_id: 'cdc-recent', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
    traded_quantity: '500', fees: '-0.25', fee_instrument_name: 'USDT',
    create_time: recentTradeTime, taker_side: 'TAKER',
  };

  /**
   * @param {Object} [opts]
   * @param {any[]} [opts.trades] - trade pool served by private/get-trades
   * @param {boolean} [opts.orderDetailFails] - simulate a failed order-detail lookup
   */
  const installFetchMock = ({ trades = [oldTrade, recentTrade], orderDetailFails = false } = {}) => {
    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        if (orderDetailFails) {
          return { ok: false, status: 500, statusText: 'Internal Server Error', text: async () => JSON.stringify({ message: 'boom' }) };
        }
        return {
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: ORDER_ID,
                instrument_name: 'BTC_USDT',
                create_time: createTime,
                update_time: now,
                cumulative_quantity: '1500',
                status: 'FILLED',
              },
            },
          }),
        };
      }
      if (body.method === 'private/get-trades') {
        const startNs = BigInt(body.params.start_time);
        const endNs = BigInt(body.params.end_time);
        const data = trades.filter((t) => {
          const ts = BigInt(t.create_time) * NS_PER_MS;
          return ts > startNs && ts <= endNs;
        });
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });
  };

  it('returns every fill for a GTC order resting well past the old 7-day lookback cap', async () => {
    installFetchMock();
    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));

    const fills = await adapter.getOrderFills(ORDER_ID);

    assert.equal(fills.length, 2);
    const totalSize = fills.reduce((sum, f) => sum + f.size, 0);
    assert.ok(Math.abs(totalSize - 1500) < 1e-9);
    assert.deepEqual(fills.map((f) => f.tradeId).sort(), ['cdc-old', 'cdc-recent']);
  });

  it('rejects with incompleteFills when a fill is missing from the trade scan', async () => {
    // Drop the 9d-old fill — the scan only turns up 500 of the order's 1500.
    installFetchMock({ trades: [recentTrade] });
    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));

    await assert.rejects(adapter.getOrderFills(ORDER_ID), { message: /fills incomplete for ORDER-1: 500 of 1500/, incompleteFills: true });
  });

  it('rejects instead of scanning a fallback window when the order-detail lookup fails, preserving the original status', async () => {
    installFetchMock({ orderDetailFails: true });
    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));

    await assert.rejects(adapter.getOrderFills(ORDER_ID), (err) => {
      assert.ok(err instanceof Error);
      assert.ok('status' in err);
      assert.match(err.message, /order-detail lookup failed/);
      // The wrapped error must still carry the original HTTP status —
      // health-monitor's isAuthDeniedError reads err.status directly, and a
      // fresh plain Error() here would silently discard it (issue #679).
      assert.equal(err.status, 500);
      return true;
    });
  });

  it('preserves a 401 order-detail lookup failure\'s status so auth denials are still detectable (issue #679)', async () => {
    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => JSON.stringify({ message: 'invalid api key' }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });
    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));

    await assert.rejects(adapter.getOrderFills(ORDER_ID), (err) => {
      assert.ok(err instanceof Error);
      assert.ok('status' in err);
      assert.equal(err.status, 401, 'status must survive the rethrow so isAuthDeniedError can classify it');
      assert.match(err.message, /order-detail lookup failed/);
      return true;
    });
  });

  it('retries the trade scan and succeeds once a lagging fill is indexed, instead of rejecting immediately (issue #679 follow-up)', async () => {
    // A fresh order (30 min ago) — its window fits in a single 24h bucket,
    // so exactly one private/get-trades call happens per retry attempt,
    // making "the fill appears on the Nth call" straightforward to model.
    const freshOrderCreateTime = now - 30 * 60 * 1000;
    const freshTrade = {
      trade_id: 'cdc-fresh', order_id: 'FRESH-ORDER', side: 'SELL', traded_price: '2',
      traded_quantity: '500', fees: '-0.25', fee_instrument_name: 'USDT',
      create_time: now - 60_000, taker_side: 'TAKER',
    };
    let getTradesCalls = 0;
    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: 'FRESH-ORDER', instrument_name: 'BTC_USDT',
                create_time: freshOrderCreateTime, update_time: now,
                cumulative_quantity: '500', status: 'FILLED',
              },
            },
          }),
        };
      }
      if (body.method === 'private/get-trades') {
        getTradesCalls++;
        // The trade is not yet indexed on the first two calls — only from
        // the third call onward (i.e. after two retries).
        const data = getTradesCalls >= 3 ? [freshTrade] : [];
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });
    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));

    const fills = await adapter.getOrderFills('FRESH-ORDER');

    assert.equal(getTradesCalls, 3, 'must have retried twice before the fill was indexed');
    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, 'cdc-fresh');
  });

  it('paces day-walk pages and accounts for both pacing and retry waits', async () => {
    const requestTimes = [];
    const created = Date.now() - 2 * 24 * 60 * 60 * 1000;
    global.fetch = fetchFixture(async (_url, options) => {
      const { method } = parseFixtureJson(options.body);
      if (method === 'private/get-order-detail') return {
        ok: true, text: async () => JSON.stringify({ code: 0, result: { order_info: {
          order_id: ORDER_ID, instrument_name: 'BTC_USDT', create_time: created,
          update_time: Date.now(), cumulative_quantity: '2',
        } } }),
      };
      if (method === 'private/get-trades') {
        requestTimes.push(Date.now());
        // Attempt 0 walks all 3 daily buckets and finds the first fill on page 3;
        // retry 1 re-polls only the newest 24h bucket (page 4) and finds the second fill.
        const data = [3, 4].includes(requestTimes.length) ? [{
          trade_id: `paced-${requestTimes.length}`, order_id: ORDER_ID, traded_quantity: '1',
          traded_price: '10', create_time: Date.now(),
        }] : [];
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const timing = { queuedMs: 0 };
    const fills = await restQueueTiming.run(timing, () => createCryptocomAdapter(writeKeys('cryptocom')).getOrderFills(ORDER_ID));
    assert.equal(fills.length, 2);
    assert.equal(requestTimes.length, 4);
    for (let i = 1; i < requestTimes.length; i++) {
      assert.ok(requestTimes[i] - requestTimes[i - 1] >= 175, 'trade pages must be paced');
    }
    assert.ok(timing.queuedMs >= 900, 'client wait must be available for health latency exclusion');

    // The health wrapper uses the same async timing store. A fresh run
    // should record network work while subtracting the deliberate waits.
    const monitor = createHealthMonitor('cryptocom', { ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS, maxLatencyMs: 500 });
    const wrapped = instrumentAdapterForHealth(createCryptocomAdapter(writeKeys('cryptocom')), monitor);
    requestTimes.length = 0; // the fixture serves its fills by request count
    await wrapped.getOrderFills(ORDER_ID);
    assert.ok(monitor.getState().healthChecks.avgLatencyMs < 250);
  });

  it('persists historical buckets across retries and re-polls only the newest 24h bucket on multi-day orders', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const orderNow = Date.now();
    const created = orderNow - 32 * DAY_MS;
    const earlyPartialTime = orderNow - 31 * DAY_MS - 60 * 60 * 1000;
    const newestPartialTime = orderNow - 5_000;
    const existingRecentTime = orderNow - 2 * 60 * 60 * 1000;

    const earlyFill = {
      trade_id: 'cdc-early-partial', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '400', fees: '-0.2', fee_instrument_name: 'USDT',
      create_time: earlyPartialTime, taker_side: 'MAKER',
    };
    const existingRecentFill = {
      trade_id: 'cdc-recent-existing', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '100', fees: '-0.05', fee_instrument_name: 'USDT',
      create_time: existingRecentTime, taker_side: 'MAKER',
    };
    const laggingFill = {
      trade_id: 'cdc-newest-lagging', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '500', fees: '-0.25', fee_instrument_name: 'USDT',
      create_time: newestPartialTime, taker_side: 'TAKER',
    };

    /** @type {Array<{startNs: bigint, endNs: bigint}>} */
    const windows = [];
    let newestBucketPolls = 0;

    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: ORDER_ID,
                instrument_name: 'BTC_USDT',
                create_time: created,
                update_time: orderNow,
                cumulative_quantity: '1000',
                status: 'FILLED',
              },
            },
          }),
        };
      }
      if (body.method === 'private/get-trades') {
        const startNs = BigInt(body.params.start_time);
        const endNs = BigInt(body.params.end_time);
        windows.push({ startNs, endNs });
        const newestTs = BigInt(newestPartialTime) * NS_PER_MS;
        if (newestTs > startNs && newestTs <= endNs) {
          newestBucketPolls++;
        }
        const pool = newestBucketPolls >= 3
          ? [earlyFill, existingRecentFill, laggingFill]
          : [earlyFill, existingRecentFill];
        const data = pool.filter((t) => {
          const ts = BigInt(t.create_time) * NS_PER_MS;
          return ts > startNs && ts <= endNs;
        });
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));
    const fills = await adapter.getOrderFills(ORDER_ID);

    // 32 days + 2 min pad = 33 buckets on attempt 0, plus 2 single-bucket tail retries = 35 calls.
    assert.equal(windows.length, 35);
    assert.equal(newestBucketPolls, 3, 'newest 24h bucket must be polled once on attempt 0 and once per retry');
    // Historical buckets (index 1..32) must never be re-queried on retries.
    const tailWindow = windows[0];
    assert.deepEqual(windows[33], tailWindow, 'retry 1 must re-poll only the newest 24h bucket');
    assert.deepEqual(windows[34], tailWindow, 'retry 2 must re-poll only the newest 24h bucket');

    // All three fills returned and deduplicated despite existingRecentFill appearing in every tail poll.
    assert.equal(fills.length, 3);
    assert.deepEqual(
      fills.map((f) => f.tradeId).sort(),
      ['cdc-early-partial', 'cdc-newest-lagging', 'cdc-recent-existing'],
    );
    const totalSize = fills.reduce((sum, f) => sum + f.size, 0);
    assert.ok(Math.abs(totalSize - 1000) < 1e-9);
  });

  it('halves a saturated newest bucket on retry and stops early once the lagging fill appears', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const orderNow = Date.now();
    const created = orderNow - 3 * DAY_MS;
    const earlyFill = {
      trade_id: 'cdc-sat-early', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '300', fees: '-0.15', fee_instrument_name: 'USDT',
      create_time: orderNow - 2 * DAY_MS - 60 * 60 * 1000, taker_side: 'MAKER',
    };
    const laggingFill = {
      trade_id: 'cdc-sat-late', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '700', fees: '-0.35', fee_instrument_name: 'USDT',
      create_time: orderNow - 1000, taker_side: 'TAKER',
    };
    // 100 unrelated trades spread across the newest 24h bucket so the full 24h
    // window hits the 100-row cap while the upper half (12h) stays below 100.
    const noiseTrades = Array.from({ length: 100 }, (_, i) => ({
      trade_id: `noise-${i}`, order_id: 'OTHER-ORDER', side: 'BUY', traded_price: '2',
      traded_quantity: '1', fees: '-0.001', fee_instrument_name: 'USDT',
      create_time: orderNow - (i + 1) * 14 * 60 * 1000, taker_side: 'MAKER',
    }));

    let walkedPastNewest = false;
    let retryStarted = false;
    /** @type {bigint | null} */
    let initialEndNs = null;
    /** @type {bigint[]} */
    const retrySpans = [];

    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: ORDER_ID,
                instrument_name: 'BTC_USDT',
                create_time: created,
                update_time: orderNow,
                cumulative_quantity: '1000',
                status: 'FILLED',
              },
            },
          }),
        };
      }
      if (body.method === 'private/get-trades') {
        const startNs = BigInt(body.params.start_time);
        const endNs = BigInt(body.params.end_time);
        if (initialEndNs === null) {
          initialEndNs = endNs;
        } else if (endNs < initialEndNs) {
          walkedPastNewest = true;
        } else if (walkedPastNewest && endNs === initialEndNs) {
          retryStarted = true;
        }
        if (retryStarted) {
          retrySpans.push(endNs - startNs);
        }
        const pool = retryStarted ? [...noiseTrades, earlyFill, laggingFill] : [...noiseTrades, earlyFill];
        const data = pool.filter((t) => {
          const ts = BigInt(t.create_time) * NS_PER_MS;
          return ts > startNs && ts <= endNs;
        });
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));
    const fills = await adapter.getOrderFills(ORDER_ID);

    assert.equal(fills.length, 2);
    assert.deepEqual(fills.map((f) => f.tradeId).sort(), ['cdc-sat-early', 'cdc-sat-late']);
    // Retry 1 tries full 24h tail (saturated: 101 rows), halves to 12h upper sub-window,
    // finds laggingFill, and stops early via accountsForOrder without fetching the lower 12h half.
    assert.equal(retrySpans.length, 2);
    assert.equal(retrySpans[1], retrySpans[0] / 2n);
  });

  it('recovers a delayed older-bucket fill via bounded historical fallback without duplicating already-seen fills', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const orderNow = Date.now();
    const created = orderNow - 3 * DAY_MS;
    const historicFillTime = orderNow - 2 * DAY_MS - 6 * 60 * 60 * 1000;
    const newestFillTime = orderNow - 60 * 60 * 1000;

    const historicFill = {
      trade_id: 'cdc-older-delayed', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '1', fees: '-0.001', fee_instrument_name: 'USDT',
      create_time: historicFillTime, taker_side: 'MAKER',
    };
    const newestFill = {
      trade_id: 'cdc-newest-seen', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '1', fees: '-0.001', fee_instrument_name: 'USDT',
      create_time: newestFillTime, taker_side: 'TAKER',
    };

    /** @type {Array<{startNs: bigint, endNs: bigint}>} */
    const windows = [];
    let newestBucketPolls = 0;

    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: ORDER_ID,
                instrument_name: 'BTC_USDT',
                create_time: created,
                update_time: orderNow,
                cumulative_quantity: '2',
                status: 'FILLED',
              },
            },
          }),
        };
      }
      if (body.method === 'private/get-trades') {
        const startNs = BigInt(body.params.start_time);
        const endNs = BigInt(body.params.end_time);
        windows.push({ startNs, endNs });
        const newestTs = BigInt(newestFillTime) * NS_PER_MS;
        if (newestTs > startNs && newestTs <= endNs) {
          newestBucketPolls++;
        }
        // Historic fill is temporarily not indexed during attempt 0 (poll 1),
        // then becomes visible on retries (poll >= 2).
        const pool = newestBucketPolls >= 2 ? [historicFill, newestFill] : [newestFill];
        const data = pool.filter((t) => {
          const ts = BigInt(t.create_time) * NS_PER_MS;
          return ts > startNs && ts <= endNs;
        });
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));
    const fills = await adapter.getOrderFills(ORDER_ID);

    // Attempt 0 walks 4 buckets (3d + 2m pad); retry 1 is a 1-bucket fast tail
    // poll; retry 2 falls back backward across older buckets and stops early
    // on bucket 3 (the 2.25d-old bucket) once historicFill completes size 2.
    const tailWindow = windows[0];
    assert.deepEqual(windows[4], tailWindow, 'retry 1 must remain a fast tail poll of only the newest 24h bucket');
    assert.deepEqual(windows[5], tailWindow, 'retry 2 starts at the newest 24h bucket before walking historical buckets');
    assert.equal(windows.length, 8, 'fallback must stop early once the delayed older-bucket fill completes the order');
    assert.equal(fills.length, 2, 'already-seen newest fill must be deduplicated');
    assert.deepEqual(fills.map((f) => f.tradeId).sort(), ['cdc-newest-seen', 'cdc-older-delayed']);
    const totalSize = fills.reduce((sum, f) => sum + f.size, 0);
    assert.ok(Math.abs(totalSize - 2) < 1e-9);
  });

  it('recovers a delayed partial fill when terminal cancel update_time is more than 24 hours after the last execution', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const orderNow = Date.now();
    const created = orderNow - 5 * DAY_MS;
    const lastPartialTime = orderNow - 2 * DAY_MS - 4 * 60 * 60 * 1000; // >24h before terminal cancel update_time

    const partialFill = {
      trade_id: 'cdc-canceled-partial', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '1', fees: '-0.001', fee_instrument_name: 'USDT',
      create_time: lastPartialTime, taker_side: 'MAKER',
    };

    /** @type {Array<{startNs: bigint, endNs: bigint}>} */
    const windows = [];
    let tailPolls = 0;
    /** @type {bigint | null} */
    let initialEndNs = null;

    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: ORDER_ID,
                instrument_name: 'BTC_USDT',
                create_time: created,
                update_time: orderNow,
                cumulative_quantity: '1',
                status: 'CANCELED',
              },
            },
          }),
        };
      }
      if (body.method === 'private/get-trades') {
        const startNs = BigInt(body.params.start_time);
        const endNs = BigInt(body.params.end_time);
        windows.push({ startNs, endNs });
        if (initialEndNs === null) initialEndNs = endNs;
        if (endNs === initialEndNs) tailPolls++;
        // Partial fill was not yet indexed on attempt 0, then appears on retry.
        const pool = tailPolls >= 2 ? [partialFill] : [];
        const data = pool.filter((t) => {
          const ts = BigInt(t.create_time) * NS_PER_MS;
          return ts > startNs && ts <= endNs;
        });
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const adapter = createCryptocomAdapter(writeKeys('cryptocom'));
    const fills = await adapter.getOrderFills(ORDER_ID);

    // Attempt 0 walks 6 buckets (5d + 2m pad); retry 1 does 1 fast tail poll;
    // retry 2 walks newest bucket + 2 older buckets to reach the 2.17d-old partial fill.
    const tailWindow = windows[0];
    assert.deepEqual(windows[6], tailWindow, 'retry 1 must perform the fast tail poll');
    assert.deepEqual(windows[7], tailWindow, 'retry 2 starts at the tail before falling back into older buckets');
    assert.equal(windows.length, 10, 'historical fallback must stop early once the canceled order partial fill is found');
    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, 'cdc-canceled-partial');
    assert.equal(fills[0].size, 1);
  });

  it('fails closed when bounded historical fallback exhausts the shared 64-page budget', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const orderNow = Date.now();
    const created = orderNow - 40 * DAY_MS;
    const newestFill = {
      trade_id: 'cdc-budget-newest', order_id: ORDER_ID, side: 'SELL', traded_price: '2',
      traded_quantity: '1', fees: '-0.001', fee_instrument_name: 'USDT',
      create_time: orderNow - 60 * 60 * 1000, taker_side: 'TAKER',
    };
    let pages = 0;

    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      if (body.method === 'private/get-order-detail') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: ORDER_ID,
                instrument_name: 'BTC_USDT',
                create_time: created,
                update_time: orderNow,
                cumulative_quantity: '2',
                status: 'FILLED',
              },
            },
          }),
        };
      }
      if (body.method === 'private/get-trades') {
        pages++;
        const startNs = BigInt(body.params.start_time);
        const endNs = BigInt(body.params.end_time);
        const ts = BigInt(newestFill.create_time) * NS_PER_MS;
        const data = ts > startNs && ts <= endNs ? [newestFill] : [];
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data } }) };
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    await assert.rejects(
      createCryptocomAdapter(writeKeys('cryptocom')).getOrderFills(ORDER_ID),
      { incompleteFills: true, message: /exceeded 64 pages/ },
    );
    assert.equal(pages, 64, 'historical fallback must share the global 64-page request budget');
  });

  it('fails closed when a long trade walk reaches its page budget', async () => {
    const created = Date.now() - 70 * 24 * 60 * 60 * 1000;
    let pages = 0;
    global.fetch = fetchFixture(async (_url, options) => {
      const { method } = parseFixtureJson(options.body);
      if (method === 'private/get-order-detail') return {
        ok: true, text: async () => JSON.stringify({ code: 0, result: { order_info: {
          order_id: ORDER_ID, instrument_name: 'BTC_USDT', create_time: created,
          update_time: Date.now(), cumulative_quantity: '1',
        } } }),
      };
      if (method === 'private/get-trades') {
        pages++;
        return { ok: true, text: async () => JSON.stringify({ code: 0, result: { data: [] } }) };
      }
      throw new Error(`unexpected method ${method}`);
    });
    await assert.rejects(createCryptocomAdapter(writeKeys('cryptocom')).getOrderFills(ORDER_ID),
      { incompleteFills: true, message: /exceeded 64 pages/ });
    assert.equal(pages, 64);
  });
});

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

describe('Gemini getOrderFills completeness (issue #679)', () => {
  const ORDER_ID = '777';
  const now = Date.now();
  const createdMs = now - 10 * 24 * 60 * 60 * 1000;

  const oldTrade = {
    tid: 8001, order_id: ORDER_ID, symbol: 'ethusd', type: 'Sell', price: '2500.00',
    amount: '1000', fee_amount: '5', timestampms: now - 9 * 24 * 60 * 60 * 1000, is_maker: true,
  };
  const recentTrade = {
    tid: 8002, order_id: ORDER_ID, symbol: 'ethusd', type: 'Sell', price: '2500.00',
    amount: '500', fee_amount: '2.5', timestampms: now - 2 * 60 * 60 * 1000, is_maker: false,
  };

  /**
   * @param {Object} [opts]
   * @param {any[]} [opts.trades] - trades served by /v1/mytrades
   * @param {boolean} [opts.orderStatusFails] - simulate a failed order/status lookup
   */
  const installFetchMock = ({ trades = [oldTrade, recentTrade], orderStatusFails = false } = {}) => {
    global.fetch = fetchFixture(async (url, opts) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/v1/order/status') {
        if (orderStatusFails) {
          return { ok: false, status: 500, statusText: 'Internal Server Error', text: async () => JSON.stringify({ reason: 'boom' }) };
        }
        return {
          ok: true, status: 200, statusText: 'OK',
          text: async () => JSON.stringify({ order_id: ORDER_ID, symbol: 'ETHUSD', timestampms: createdMs, executed_amount: '1500' }),
        };
      }
      if (endpoint === '/v1/mytrades') {
        return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(trades) };
      }
      throw new Error(`unexpected endpoint ${endpoint} (headers: ${JSON.stringify(opts.headers)})`);
    });
  };

  it('returns every fill for an order whose trades span many days', async () => {
    installFetchMock();
    const adapter = createGeminiAdapter(writeKeys('gemini'));

    const fills = await adapter.getOrderFills(ORDER_ID);

    assert.equal(fills.length, 2);
    const totalSize = fills.reduce((sum, f) => sum + f.size, 0);
    assert.ok(Math.abs(totalSize - 1500) < 1e-9);
    assert.deepEqual(fills.map((f) => f.tradeId).sort(), ['8001', '8002']);
  });

  it('rejects with incompleteFills when a fill is missing from /v1/mytrades', async () => {
    installFetchMock({ trades: [recentTrade] });
    const adapter = createGeminiAdapter(writeKeys('gemini'));

    await assert.rejects(adapter.getOrderFills(ORDER_ID), { message: /fills incomplete for 777: 500 of 1500/, incompleteFills: true });
  });

  it('rejects instead of scanning a fallback window when the order/status lookup fails', async () => {
    installFetchMock({ orderStatusFails: true });
    const adapter = createGeminiAdapter(writeKeys('gemini'));

    await assert.rejects(adapter.getOrderFills(ORDER_ID), /order-status lookup failed/);
  });

  it('retries the trade scan and succeeds once a lagging fill is indexed, instead of rejecting immediately (issue #679 follow-up)', async () => {
    const freshTrade = { tid: 9001, order_id: '888', symbol: 'ethusd', type: 'Sell', price: '2500.00', amount: '500', fee_amount: '2.5', timestampms: now - 60_000, is_maker: false };
    let mytradesCalls = 0;
    global.fetch = fetchFixture(async (url) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/v1/order/status') {
        return {
          ok: true, status: 200, statusText: 'OK',
          text: async () => JSON.stringify({ order_id: '888', symbol: 'ETHUSD', timestampms: now - 30 * 60 * 1000, executed_amount: '500' }),
        };
      }
      if (endpoint === '/v1/mytrades') {
        mytradesCalls++;
        // Not yet indexed on the first two calls — only from the third call
        // onward (i.e. after two retries).
        const trades = mytradesCalls >= 3 ? [freshTrade] : [];
        return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(trades) };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const adapter = createGeminiAdapter(writeKeys('gemini'));

    const fills = await adapter.getOrderFills('888');

    assert.equal(mytradesCalls, 3, 'must have retried twice before the fill was indexed');
    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, '9001');
  });

  it('accounts for short-fill retry sleep in health timing', async () => {
    const freshTrade = { tid: 9002, order_id: '889', symbol: 'ethusd', type: 'Sell', price: '2', amount: '1', timestampms: Date.now() };
    let calls = 0;
    global.fetch = fetchFixture(async (url) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/v1/order/status') return {
        ok: true, status: 200, text: async () => JSON.stringify({ order_id: '889', symbol: 'ETHUSD', timestampms: Date.now() - 60_000, executed_amount: '1' }),
      };
      if (endpoint === '/v1/mytrades') return {
        ok: true, status: 200, text: async () => JSON.stringify([
          ++calls >= 2 ? { ...freshTrade, fee_amount: '0' } : freshTrade,
        ]),
      };
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const timing = { queuedMs: 0 };
    const fills = await restQueueTiming.run(timing, () => createGeminiAdapter(writeKeys('gemini')).getOrderFills('889'));
    assert.equal(fills.length, 1);
    assert.equal(fills[0].netFee, 0);
    assert.equal(calls, 2, 'a trade with no fee does not satisfy the fill scan');
    assert.ok(timing.queuedMs >= 700, 'retry sleep must be available for health latency exclusion');
    const monitor = createHealthMonitor('gemini', { ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS, maxLatencyMs: 500 });
    const wrapped = instrumentAdapterForHealth(createGeminiAdapter(writeKeys('gemini')), monitor);
    await wrapped.getOrderFills('889');
    assert.ok(monitor.getState().healthChecks.avgLatencyMs < 250);
  });
});
