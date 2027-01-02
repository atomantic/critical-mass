// @ts-check
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { useVirtualClock, settle } = require('./virtual-clock');
const { tradeEvents } = require('../src/trade-events');
const { createGeminiAdapter, isRetryableRateLimit } = require('../src/adapters/gemini/api');
const { createRestThrottle } = require('../src/adapters/http');
const { collectOrderFillsWithRetry } = require('../src/adapters/base-adapter');
const { toGeminiSymbol } = require('../src/adapters/gemini/symbol');

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

let keysPath;
let originalFetch;

/**
 * Install a global.fetch mock that decodes the Gemini X-GEMINI-PAYLOAD header
 * so tests can assert on the exact request params sent to each endpoint.
 * @param {(endpoint: string, payload: Object, call: {endpoint: string, payload: Object}[]) => any} handler
 *   Returns the response body (object or raw JSON string). Return
 *   `{ __error: true, status }` to simulate an HTTP error.
 * @returns {{calls: Array<{endpoint: string, payload: Object}>}}
 */
const installFetchMock = (handler) => {
  const calls = [];
  global.fetch = fetchFixture(async (url, opts) => {
    const endpoint = new URL(url).pathname;
    const payloadB64 = opts.headers['X-GEMINI-PAYLOAD'];
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString());
    calls.push({ endpoint, payload });
    const body = handler(endpoint, payload, calls);
    if (body && body.__error) {
      return {
        ok: false,
        status: body.status || 400,
        statusText: 'Bad Request',
        text: async () => JSON.stringify({ reason: 'simulated error' }),
      };
    }
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return { ok: true, status: 200, statusText: 'OK', text: async () => raw };
  });
  return { calls };
};

const mytradesCalls = (calls) => calls.filter(c => c.endpoint === '/v1/mytrades');
const heartbeatCalls = (calls) => calls.filter(c => c.endpoint === '/v1/heartbeat');
const logContext = (line) => JSON.parse(line.slice(line.lastIndexOf(' {') + 1));

const makeTrade = (overrides = {}) => ({
  tid: 1000,
  order_id: 555,
  symbol: 'ethusd',
  type: 'Buy',
  price: '2500.00',
  amount: '0.5',
  fee_amount: '1.25',
  timestampms: 1750000000000,
  is_maker: true,
  ...overrides,
});

beforeEach(() => {
  keysPath = path.join(os.tmpdir(), `gemini-test-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(keysPath, { force: true });
});

// ---------------------------------------------------------------------------
// getOrderFills — symbol + timestamp bound (issue #100)
// ---------------------------------------------------------------------------

describe('gemini getOrderFills', () => {
  it('passes the order\'s own symbol and a creation-time bound to /v1/mytrades (not hardcoded btcusd)', async () => {
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = Date.now() - 3 * 60 * 60 * 1000; // 3h-old order
    const { calls } = installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 555, symbol: 'ETHUSD', timestampms: createdMs, executed_amount: '0.5' };
      }
      if (endpoint === '/v1/mytrades') {
        return [
          makeTrade({ tid: 1, order_id: 555 }),
          makeTrade({ tid: 2, order_id: 999 }), // different order — filtered out
        ];
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await adapter.getOrderFills('555');

    const mt = mytradesCalls(calls);
    assert.equal(mt.length, 1);
    assert.equal(mt[0].payload.symbol, 'ethusd');
    assert.equal(mt[0].payload.limit_trades, 500);
    // Timestamp bound: order creation minus 60s pad, in seconds
    assert.equal(mt[0].payload.timestamp, Math.floor((createdMs - 60000) / 1000));

    assert.equal(fills.length, 1);
    assert.equal(fills[0].orderId, '555');
    assert.equal(fills[0].side, 'BUY');
    assert.equal(fills[0].netFee, 1.25);
    assert.equal(fills[0].liquidityIndicator, 'MAKER');
  });

  it('stitches multiple <=500-trade slices so >500-fill windows are fully reachable (issue #130)', async () => {
    // Gemini /v1/mytrades is since-lower-bound; when more than limit_trades
    // match it returns the OLDEST limit_trades at-or-after `since` (live-probed
    // 2026-06-11). So advancing `since` to the newest timestamp of each full
    // page walks forward through the whole window. The target order's fill sits
    // in the SECOND slice — only reachable if the adapter pages forward — and
    // the boundary trade (shared between slices) must be deduped by tid.
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = 1750000000000;

    // Slice 0: 500 trades with seconds-only timestamps from other orders.
    // 1s spacing → newest of slice 0 is createdMs + 499_000.
    const slice0 = Array.from({ length: 500 }, (_, i) =>
      makeTrade({ tid: 10000 + i, order_id: 111, symbol: 'btcusd', timestampms: undefined, timestamp: createdMs / 1000 + i }));
    const boundaryMs = createdMs + 499 * 1000; // newest of slice 0
    // Slice 1 (since = boundaryMs): the boundary trade reappears (tid 10499)
    // plus the target fill and one more, all at/after boundaryMs. Partial page.
    const targetFill = makeTrade({ tid: 99999, order_id: 777, symbol: 'btcusd', timestampms: boundaryMs + 5000 });
    const slice1 = [
      makeTrade({ tid: 10499, order_id: 111, symbol: 'btcusd', timestampms: boundaryMs }), // duplicate boundary
      targetFill,
      makeTrade({ tid: 88888, order_id: 222, symbol: 'btcusd', timestampms: boundaryMs + 9000 }),
    ];

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 777, symbol: 'BTCUSD', timestampms: createdMs, executed_amount: '0.5' };
      }
      if (endpoint === '/v1/mytrades') {
        const sinceMs = payload.timestamp * 1000;
        // First slice requested at the creation-time bound; second at the
        // newest timestamp from slice 0.
        return sinceMs >= boundaryMs ? slice1 : slice0;
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await adapter.getOrderFills('777');

    const mt = mytradesCalls(calls);
    assert.equal(mt.length, 2, 'pages forward into a second slice after a full page');
    assert.equal(mt[0].payload.symbol, 'btcusd');
    assert.equal(mt[0].payload.timestamp, Math.floor((createdMs - 60000) / 1000));
    // Second request advances `since` to the newest second seen in slice 0.
    assert.equal(mt[1].payload.timestamp, Math.floor(boundaryMs / 1000));

    // The target fill lives in slice 1 and is only found via stitching.
    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, '99999');
    assert.equal(fills[0].orderId, '777');
  });

  it('terminates and warns when >500 trades share the same second (no older-than cursor)', async () => {
    // Pathological: a full page whose trades all share one timestamp. Advancing
    // `since` cannot move past it (Gemini timestamp is second-granular), so the
    // adapter must stop after re-requesting the same second once, warn, and not
    // loop forever.
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = 1750000000000;
    const warnings = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const captureSameSecond = (msg) => { if (typeof msg === 'string' && msg.includes('same second')) warnings.push(msg); };
    console.log = captureSameSecond;
    console.warn = captureSameSecond;
    let fills;
    try {
      const { calls } = installFetchMock((endpoint) => {
        if (endpoint === '/v1/mytrades') {
          // 500 trades all at the same millisecond, including the target.
          // Reconciliation scans without early-stop, so it attempts to advance
          // past the same-second cluster and triggers the saturation guard.
          const rows = Array.from({ length: 499 }, (_, i) =>
            makeTrade({ tid: 20000 + i, order_id: 111, symbol: 'btcusd', timestampms: createdMs }));
          rows.push(makeTrade({ tid: 99999, order_id: 777, symbol: 'btcusd', timestampms: createdMs }));
          return rows;
        }
        throw new Error(`unexpected endpoint ${endpoint}`);
      });

      fills = await adapter.getReconciliationFills('BTCUSD', createdMs);

      const mt = mytradesCalls(calls);
      // Two requests max: initial + one retry at the same second, then it bails.
      assert.ok(mt.length <= 2, `must not loop forever, got ${mt.length} requests`);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }

    assert.equal(fills.length, 500);
    assert.ok(fills.some(f => f.tradeId === '99999'));
    assert.equal(warnings.length, 1, 'same-second saturation must emit a visible warning');
  });

  it('marks reconciliation fills incomplete when the same-second cluster is unreachable', async (t) => {
    // Placement evidence reads an ordinary array as the whole fill history, so
    // the scan's unreachable tail must be flagged rather than only logged.
    const adapter = createGeminiAdapter(keysPath);
    const at = 1750000000000;
    const clock = useVirtualClock(t, { now: at + 3 * 60 * 60 * 1000 }); // scan pacing runs on virtual time
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    let saturated;
    let complete;
    try {
      installFetchMock((endpoint) => {
        if (endpoint !== '/v1/mytrades') throw new Error(`unexpected endpoint ${endpoint}`);
        return Array.from({ length: 500 }, (_, i) => makeTrade({ tid: 30000 + i, symbol: 'btcusd', timestampms: at }));
      });
      saturated = await clock.run(adapter.getReconciliationFills('BTCUSD', at));
      installFetchMock(() => [makeTrade({ tid: 1, symbol: 'btcusd', timestampms: at })]);
      complete = await clock.run(adapter.getReconciliationFills('BTCUSD', at));
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
    installFetchMock(() => ({ unexpected: true }));
    const malformed = await clock.run(adapter.getReconciliationFills('BTCUSD', at));
    assert.equal(malformed.length, 0);
    assert.equal(malformed.incomplete, true, 'a non-array body is not an empty fill history');
    assert.equal(saturated.length, 500);
    assert.equal(saturated.incomplete, true);
    assert.equal(complete.length, 1);
    assert.equal(complete.incomplete, undefined);
  });

  it('preserves order_id/tid exceeding MAX_SAFE_INTEGER as exact strings', async () => {
    const adapter = createGeminiAdapter(keysPath);
    const bigOrderId = '9223372036854775807';
    const bigTid = '9223372036854775901';
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        // Raw JSON with unquoted big ints — the string-guard must preserve them
        return `{"order_id":${bigOrderId},"symbol":"ETHUSD","timestampms":1750000000000,"executed_amount":"0.5"}`;
      }
      if (endpoint === '/v1/mytrades') {
        return `[{"tid":${bigTid},"order_id":${bigOrderId},"symbol":"ethusd","type":"Sell","price":"2500.00","amount":"0.5","fee_amount":"1.25","timestampms":1750000001000,"is_maker":false}]`;
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await adapter.getOrderFills(bigOrderId);

    assert.equal(fills.length, 1);
    assert.equal(fills[0].orderId, bigOrderId);
    assert.equal(fills[0].tradeId, bigTid);
  });

  it('rejects instead of falling back to a 1h all-symbol scan when the order-status lookup fails (issue #679)', async () => {
    // A failed order-status lookup means the window can't be bounded AND
    // completeness can't be verified against executed_amount — silently
    // scanning the last hour risks booking a fully-filled sell with only
    // part of its proceeds. The call must reject instead.
    const adapter = createGeminiAdapter(keysPath);
    let mytradesCalled = false;
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { __error: true, status: 400 };
      }
      if (endpoint === '/v1/mytrades') {
        mytradesCalled = true;
        return [makeTrade({ tid: 5, order_id: 555 })];
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(adapter.getOrderFills('555'), (err) => {
      assert.ok(err instanceof Error);
      assert.ok('status' in err);
      assert.match(err.message, /order-status lookup failed/);
      // The wrapped error must still carry the original HTTP status —
      // health-monitor's isAuthDeniedError reads err.status directly, and a
      // fresh plain Error() here would silently discard it.
      assert.equal(err.status, 400);
      return true;
    });
    assert.equal(mytradesCalled, false, 'must not fall back to scanning trades when the order lookup failed');
  });

  it('preserves the original error\'s status/responseData when rethrowing an order-status lookup failure, so auth denials are still detectable (issue #679)', async () => {
    const adapter = createGeminiAdapter(keysPath);
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { __error: true, status: 401 };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(adapter.getOrderFills('555'), (err) => {
      assert.ok(err instanceof Error);
      assert.ok('status' in err);
      assert.equal(err.status, 401, 'status must survive the rethrow so isAuthDeniedError can classify it');
      assert.match(err.message, /order-status lookup failed/);
      return true;
    });
  });

  it('rejects when matched fills fall short of the order\'s own executed_amount (issue #679)', async (t) => {
    const clock = useVirtualClock(t); // fill-scan retry pacing runs on virtual time
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = Date.now() - 3 * 60 * 60 * 1000;
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 555, symbol: 'ETHUSD', timestampms: createdMs, executed_amount: '1.5' };
      }
      if (endpoint === '/v1/mytrades') {
        // Only 0.5 of the 1.5 executed_amount is represented in trade history.
        return [makeTrade({ tid: 1, order_id: 555, amount: '0.5' })];
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(clock.run(adapter.getOrderFills('555')), { message: /fills incomplete for 555: 0\.5 of 1\.5/, incompleteFills: true });
  });
});

// ---------------------------------------------------------------------------
// Heartbeat refcount (issue #101)
// ---------------------------------------------------------------------------

describe('gemini heartbeat refcount', () => {
  it('keeps the heartbeat alive until the last owner stops', async () => {
    // 'Date' is mocked alongside setInterval so tick() advances the clock the
    // REST throttle reads (issue #193) — otherwise a 60s-apart heartbeat looks
    // simultaneous to the throttle and gets spaced out.
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const adapter = createGeminiAdapter(keysPath);
    const { calls } = installFetchMock(() => ({ result: 'ok' }));

    adapter.startHeartbeat('gemini/BTC-USD');
    adapter.startHeartbeat('gemini/ETH-USD');
    assert.equal(heartbeatCalls(calls).length, 1); // immediate send on first arm only

    // Fund A stops — fund B still needs the heartbeat
    adapter.stopHeartbeat('gemini/BTC-USD');
    mock.timers.tick(60000);
    assert.equal(heartbeatCalls(calls).length, 2); // still ticking

    // Last fund stops — timer cleared
    adapter.stopHeartbeat('gemini/ETH-USD');
    mock.timers.tick(60000 * 5);
    assert.equal(heartbeatCalls(calls).length, 2); // no further sends

    mock.timers.reset();
  });

  it('is idempotent per owner: double-start does not require double-stop', async () => {
    // 'Date' is mocked alongside setInterval so tick() advances the clock the
    // REST throttle reads (issue #193) — otherwise a 60s-apart heartbeat looks
    // simultaneous to the throttle and gets spaced out.
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const adapter = createGeminiAdapter(keysPath);
    const { calls } = installFetchMock(() => ({ result: 'ok' }));

    adapter.startHeartbeat('gemini/BTC-USD');
    adapter.startHeartbeat('gemini/BTC-USD'); // duplicate start from same engine
    adapter.stopHeartbeat('gemini/BTC-USD'); // single stop fully releases

    mock.timers.tick(60000 * 5);
    assert.equal(heartbeatCalls(calls).length, 1); // only the immediate send

    // Double-stop is harmless
    adapter.stopHeartbeat('gemini/BTC-USD');

    // A later restart re-arms the timer
    adapter.startHeartbeat('gemini/BTC-USD');
    assert.equal(heartbeatCalls(calls).length, 2);
    mock.timers.tick(60000);
    assert.equal(heartbeatCalls(calls).length, 3);
    adapter.stopHeartbeat('gemini/BTC-USD');

    mock.timers.reset();
  });

  it('attributes timer failures to the current owner set after a fund stops', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const original = { log: console.log, warn: console.warn, error: console.error };
    const lines = [];
    let heartbeatAttempt = 0;

    try {
      console.log = line => lines.push(line);
      console.warn = line => lines.push(line);
      console.error = line => lines.push(line);
      const adapter = createGeminiAdapter(keysPath);
      installFetchMock((endpoint) => {
        if (endpoint !== '/v1/heartbeat') return { result: 'ok' };
        heartbeatAttempt++;
        return heartbeatAttempt === 1
          ? { result: 'ok' }
          : { __error: true, status: 500 };
      });

      adapter.startHeartbeat('gemini/BTC-USD');
      adapter.startHeartbeat('gemini/ETH-USD');
      adapter.stopHeartbeat('gemini/BTC-USD');
      mock.timers.tick(60000);
      await new Promise(resolve => setImmediate(resolve));
      adapter.stopHeartbeat('gemini/ETH-USD');

      const failureLine = lines.find(line => line.startsWith('⚠️ [gemini] Heartbeat failed:'));
      assert.ok(failureLine);
      assert.deepEqual(logContext(failureLine), {
        exchange: 'gemini',
        owners: ['gemini/ETH-USD'],
        consumers: 1,
        error: 'Gemini API 500: Bad Request (simulated error)',
      });
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
      mock.timers.reset();
    }
  });
});

describe('gemini heartbeat failure alert', () => {
  it('alerts once after three consecutive failures and once on recovery', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    t.mock.method(console, 'warn', () => {});
    /** @type {string[]} */
    const actions = [];
    const listener = (event) => actions.push(event.data.action);
    tradeEvents.on('trade', listener);
    t.after(() => tradeEvents.removeListener('trade', listener));
    const adapter = createGeminiAdapter(keysPath);
    /** @type {object} */
    let response = { __error: true, status: 500 };
    installFetchMock(() => response);
    const beat = async () => {
      t.mock.timers.tick(60000);
      await settle();
    };

    adapter.startHeartbeat('gemini/BTC-USD');
    await settle(); // failure 1
    await beat(); // failure 2
    response = { result: 'ok' };
    await beat(); // a success resets the count
    assert.deepEqual(actions, []);

    response = { result: 'error' }; // a non-ok body fails too
    await beat();
    await beat();
    assert.deepEqual(actions, []); // two is not enough
    await beat();
    assert.deepEqual(actions, ['heartbeat-failed']);
    await beat();
    await beat();
    assert.deepEqual(actions, ['heartbeat-failed']);

    // A restart during the outage still reports the recovery.
    adapter.stopHeartbeat('gemini/BTC-USD');
    response = { result: 'ok' };
    t.mock.timers.tick(60000);
    adapter.startHeartbeat('gemini/BTC-USD');
    await settle();
    await beat();
    assert.deepEqual(actions, ['heartbeat-failed', 'heartbeat-recovered']);

    adapter.stopHeartbeat('gemini/BTC-USD');
  });
});

// ---------------------------------------------------------------------------
// REST throttle + 429 retry (issue #193)
// ---------------------------------------------------------------------------

describe('createRestThrottle', () => {
  it('lets the first request through with no wait, then spaces the rest by minIntervalMs', async () => {
    const sleeps = [];
    let clock = 1000;
    const acquire = createRestThrottle({
      minIntervalMs: 200,
      now: () => clock,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    });
    await acquire(); // first slot: no prior reservation → no wait
    await acquire();
    await acquire();
    assert.deepEqual(sleeps, [200, 200]);
  });

  it('does not over-wait when callers are already naturally spaced', async () => {
    const sleeps = [];
    let clock = 0;
    const acquire = createRestThrottle({
      minIntervalMs: 200,
      now: () => clock,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    });
    await acquire();      // reserves up to t=200
    clock = 5000;         // caller idles well past the slot
    await acquire();      // already past → no wait
    assert.deepEqual(sleeps, []);
  });
});

describe('isRetryableRateLimit', () => {
  it('retries a 429 while attempts remain', () => {
    assert.equal(isRetryableRateLimit(429, 0, 2), true);
    assert.equal(isRetryableRateLimit(429, 1, 2), true);
  });
  it('stops retrying a 429 once attempts are exhausted', () => {
    assert.equal(isRetryableRateLimit(429, 2, 2), false);
  });
  it('never retries non-429 statuses (would risk double-placing on 5xx)', () => {
    assert.equal(isRetryableRateLimit(500, 0, 2), false);
    assert.equal(isRetryableRateLimit(400, 0, 2), false);
  });
});

describe('makeRestRequest 429 handling (issue #193)', () => {
  it('retries a 429 then succeeds, regenerating the payload (fresh nonce) each attempt', async () => {
    const waits = [];
    const adapter = createGeminiAdapter(keysPath, { sleep: async (ms) => { waits.push(ms); }, random: () => 0 });
    const nonces = [];
    const { calls } = installFetchMock((endpoint, payload, allCalls) => {
      nonces.push(payload.nonce);
      // First balances call gets rate-limited, the retry succeeds.
      if (allCalls.filter(c => c.endpoint === '/v1/balances').length === 1) {
        return { __error: true, status: 429 };
      }
      return [{ currency: 'USD', available: '100.00', amount: '100.00' }];
    });
    const bal = await adapter.getAccountBalance('USD');
    assert.equal(calls.filter(c => c.endpoint === '/v1/balances').length, 2);
    assert.equal(bal.available, 100);
    // Two attempts → two distinct, increasing nonces (no reuse).
    assert.equal(nonces.length, 2);
    assert.notEqual(nonces[0], nonces[1]);
    assert.deepEqual(waits, [1000]);
  });

  it('gives up after RATE_LIMIT_MAX_RETRIES and throws the 429', async () => {
    const waits = [];
    const adapter = createGeminiAdapter(keysPath, { sleep: async (ms) => { waits.push(ms); }, random: () => 0 });
    const { calls } = installFetchMock(() => ({ __error: true, status: 429 }));
    await assert.rejects(() => adapter.getAccountBalance('USD'), { status: 429, message: /429/ });
    // 1 initial + 2 retries = 3 attempts total.
    assert.equal(calls.filter(c => c.endpoint === '/v1/balances').length, 3);
    assert.deepEqual(waits, [1000, 2000]);
  });

  it('does NOT retry a 429 on order placement — fails fast to avoid a double-place', async () => {
    const adapter = createGeminiAdapter(keysPath);
    // Stub product details so placeLimitSell reaches the order/new call.
    adapter.getProductIncrements = async () => ({
      baseIncrement: '0.00000001',
      quoteIncrement: '0.01',
      baseMinSize: '0.00001',
    });
    adapter.getCurrentPrice = async () => 2500;
    const { calls } = installFetchMock(() => ({ __error: true, status: 429 }));
    await assert.rejects(
      () => adapter.placeLimitSell('ETH-USD', 0.5, 2500),
      { status: 429 }
    );
    // Exactly one attempt: the requester excludes order/new from retry.
    assert.equal(calls.filter(c => c.endpoint === '/v1/order/new').length, 1);
  });
});

describe('Gemini shared limit-order placement', () => {
  it('preserves buy/sell sides and optional maker-or-cancel behavior', async () => {
    const adapter = createGeminiAdapter(keysPath);
    adapter.getProductIncrements = async () => ({
      baseIncrement: '0.001',
      quoteIncrement: '0.01',
      baseMinSize: '0.01',
    });
    adapter.getCurrentPrice = async () => 100;
    const { calls } = installFetchMock((endpoint) => {
      assert.equal(endpoint, '/v1/order/new');
      return { order_id: '123', is_cancelled: false };
    });

    const buy = await adapter.placeLimitBuy('BTC-USD', 0.0199, 100.019, { clientOrderId: 'caller-id-1058' });
    const sell = await adapter.placeLimitSell('BTC-USD', 0.0199, 100.019, { postOnly: false });
    assert.equal(buy.success, true);
    assert.equal(sell.success, true);

    const orders = calls.filter(call => call.endpoint === '/v1/order/new').map(call => call.payload);
    assert.deepEqual(orders.map(order => order.side), ['buy', 'sell']);
    assert.deepEqual(orders.map(order => order.amount), ['0.019', '0.019']);
    assert.deepEqual(orders.map(order => order.price), ['100.01', '100.01']);
    assert.deepEqual(orders[0].options, ['maker-or-cancel']);
    assert.deepEqual(orders[1].options, []);
    // A caller-supplied client id is sent verbatim (issue #1058); otherwise one is generated.
    assert.equal(orders[0].client_order_id, 'caller-id-1058');
    assert.equal(buy.clientOrderId, 'caller-id-1058');
    assert.match(orders[1].client_order_id, /^[0-9a-f]{32}$/);
  });

  it('sends a limit buy that may fill at once without maker-or-cancel', async () => {
    const adapter = createGeminiAdapter(keysPath);
    adapter.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.01' });
    const { calls } = installFetchMock(() => ({ order_id: '123', is_cancelled: false }));

    const buy = await adapter.placeLimitBuy('BTC-USD', 0.02, 100, { postOnly: false });

    assert.equal(buy.success, true);
    const [order] = calls.filter(call => call.endpoint === '/v1/order/new');
    assert.equal(order.payload.side, 'buy');
    assert.deepEqual(order.payload.options, []);
  });

  it('keeps zero-fill cancellations rejected and labels the fallback by order mode', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    adapter.getProductIncrements = async () => ({
      baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.01',
    });
    adapter.getCurrentPrice = async () => 100;
    let reason = 'MakerOrCancelWouldTake';
    installFetchMock(() => ({ order_id: '123', is_cancelled: true, executed_amount: '0', reason }));

    const crossing = await clock.run(adapter.placeLimitBuy('BTC-USD', 0.02, 100));
    assert.equal(crossing.success, false);
    assert.equal(crossing.errorMessage, reason);

    reason = undefined;
    const maker = await clock.run(adapter.placeLimitBuy('BTC-USD', 0.02, 100));
    assert.equal(maker.success, false);
    assert.match(maker.errorMessage, /maker-or-cancel/);
    const taker = await clock.run(adapter.placeLimitSell('BTC-USD', 0.02, 100, { postOnly: false }));
    assert.equal(taker.success, false);
    assert.equal(taker.errorMessage, 'Order was cancelled');
  });
});

describe('Gemini client-id array lookup', () => {
  const order = { order_id: '73771292061492539', client_order_id: 'client-1', symbol: 'ethusd', side: 'sell', is_live: false, is_cancelled: true, executed_amount: '0', original_amount: '0.033715', timestampms: 1789786336550 };
  it('normalizes the real client-id response without losing order id precision', async () => {
    installFetchMock(() => [order]);
    const found = await createGeminiAdapter(keysPath).findOrderByClientOrderId('client-1', 'ETHUSD');
    assert.equal(found.orderId, order.order_id);
    assert.equal(found.status, 'CANCELLED');
    assert.equal(found.filledSize, 0);
  });
  it('refuses underflowing or coercible non-decimal execution quantities', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    for (const executedAmount of ['1e-400', 'abc', '0x0', false, [0]]) {
      installFetchMock(() => [{ ...order, executed_amount: executedAmount }]);
      await assert.rejects(
        clock.run(adapter.findOrderByClientOrderId('client-1', 'ETHUSD')),
        /no valid fill amount.*unresolved/,
      );
    }
  });
  for (const [name, response] of [['missing fill amount', [{ ...order, executed_amount: undefined }]], ['invalid fill amount', [{ ...order, executed_amount: 'invalid' }]], ['empty', []], ['wrong client', [{ ...order, client_order_id: 'other' }]], ['duplicate', [order, order]], ['wrong product', [{ ...order, symbol: 'btcusd' }]], ['missing id', [{ ...order, order_id: undefined }]]]) {
    it(`retains uncertainty for ${name} responses`, async () => {
      installFetchMock(() => response);
      await assert.rejects(createGeminiAdapter(keysPath).findOrderByClientOrderId('client-1', 'ETHUSD'), /unresolved/);
    });
  }
});

describe('Gemini transport failures', () => {
  const noSleep = { sleep: async () => {} };

  it('classifies an undecodable private response as a network error', async () => {
    installFetchMock(() => '<html>Bad Gateway</html>');
    const adapter = createGeminiAdapter(keysPath, noSleep);

    await assert.rejects(() => adapter.getAccountBalance('USD'), (err) => {
      assert.ok(err instanceof Error);
      assert.ok('status' in err);
      assert.ok('endpoint' in err);
      assert.ok(err instanceof Error && 'status' in err && 'endpoint' in err);
        assert.equal(err.status, 'network');
      assert.equal(err.endpoint, 'POST /v1/balances');
      assert.ok(err.cause instanceof SyntaxError);
      return true;
    });
  });

  it('preserves the status and endpoint of a public HTTP failure', async () => {
    global.fetch = async () => new Response(null, { status: 429, statusText: 'Too Many Requests' });
    const adapter = createGeminiAdapter(keysPath, noSleep);

    await assert.rejects(() => adapter.getCurrentPrice('BTC-USD'), {
      message: 'Gemini API 429: Too Many Requests',
      status: 429,
      endpoint: '/v1/pubticker/btcusd',
    });
  });

  it('preserves the fetch cause and endpoint for private and public requests', async (t) => {
    // Virtual clock: the REST throttle paces consecutive calls with real setTimeout.
    const clock = useVirtualClock(t);
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const failure = new TypeError('fetch failed', { cause });
    global.fetch = async () => { throw failure; };
    const adapter = createGeminiAdapter(keysPath, noSleep);

    for (const [request, endpoint] of /** @type {const} */ ([
      [() => adapter.getAccountBalance('USD'), 'POST /v1/balances'],
      [() => adapter.getCurrentPrice('BTC-USD'), '/v1/pubticker/btcusd'],
    ])) {
      await clock.run(assert.rejects(request, (err) => {
        assert.ok(err instanceof Error && 'status' in err && 'endpoint' in err);
        assert.equal(err.status, 'network');
        assert.equal(err.endpoint, endpoint);
        assert.equal(err.cause, failure);
        assert.match(err.message, /fetch failed: read ECONNRESET$/);
        return true;
      }));
    }
  });
});

describe('Gemini private response validation', () => {
  it('rejects an API error envelope on HTTP 200 and preserves its metadata', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    const maintenance = { result: 'error', reason: 'Maintenance', message: 'Try again later' };
    const orderNotFound = { result: 'error', reason: 'OrderNotFound', message: 'No order found' };
    const { calls } = installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/cancel') return maintenance;
      if (endpoint === '/v1/order/status') return orderNotFound;
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(clock.run(adapter.cancelOrder('555')), {
      status: 200, endpoint: 'POST /v1/order/cancel', responseData: maintenance, orderNotFound: false,
    });
    await assert.rejects(clock.run(adapter.getOrderFills('555')), {
      status: 200, endpoint: 'POST /v1/order/status', responseData: orderNotFound, orderNotFound: true,
    });
    assert.equal(mytradesCalls(calls).length, 0);
    assert.equal(await clock.run(adapter.findOrderByClientOrderId('missing-client-id')), null);
  });

  it('classifies null and primitive private responses as network errors', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    for (const body of [null, false, 42, '"unexpected"']) {
      installFetchMock(() => body);
      await assert.rejects(clock.run(adapter.cancelOrder('555')), {
        status: 'network', endpoint: 'POST /v1/order/cancel',
      });
    }
  });

  it('rejects non-array responses from balances and open orders', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    installFetchMock(() => ({}));
    await assert.rejects(clock.run(adapter.getAccountBalance('USD')), {
      status: 'network', endpoint: 'POST /v1/balances',
    });
    await assert.rejects(clock.run(adapter.getOpenOrders('ETH-USD')), {
      status: 'network', endpoint: 'POST /v1/orders',
    });
  });

  it('rejects malformed order status and never scans trades without a usable order ID', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    const expectedError = { status: 'network', endpoint: 'POST /v1/order/status' };
    for (const body of [{}, [{ order_id: 555 }], { order_id: ' ' }, { order_id: {} }]) {
      const { calls } = installFetchMock(() => body);
      await assert.rejects(clock.run(adapter.getOrder('555')), expectedError);
      await assert.rejects(clock.run(adapter.getOrderFills('555')), expectedError);
      assert.equal(mytradesCalls(calls).length, 0);
    }
  });

  it('normalizes seconds-only timestamps and ignores open-order rows without a symbol', async (t) => {
    const createdAt = 1750000000;
    const clock = useVirtualClock(t, { now: createdAt * 1000 + 600000 });
    const adapter = createGeminiAdapter(keysPath);
    const order = { order_id: 555, symbol: 'ETHUSD', timestamp: String(createdAt), executed_amount: '0.5' };
    const { calls } = installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') return order;
      if (endpoint === '/v1/orders') return [null, {}, { symbol: 42 }, order];
      if (endpoint === '/v1/mytrades') return [makeTrade({ timestampms: undefined, timestamp: createdAt + 1 })];
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const expected = new Date(createdAt * 1000).toISOString();
    assert.equal((await clock.run(adapter.getOrder('555'))).createdTime, expected);
    const open = await clock.run(adapter.getOpenOrders('ETH-USD'));
    assert.deepEqual(open.map(order => order.createdTime), [expected]);
    const fills = await clock.run(adapter.getOrderFills('555'));
    assert.deepEqual(fills.map(fill => fill.tradeTime), [new Date((createdAt + 1) * 1000).toISOString()]);
    assert.equal(mytradesCalls(calls)[0].payload.timestamp, createdAt - 60);
  });

  it('falls back safely when both timestamp formats are invalid or out of range', async (t) => {
    const clock = useVirtualClock(t, { now: 1750000000000 });
    const adapter = createGeminiAdapter(keysPath);
    installFetchMock(() => ({ order_id: 555, timestampms: '9e15', timestamp: 'invalid' }));

    const order = await clock.run(adapter.getOrder('555'));
    assert.equal(order.createdTime, new Date(1750000000000).toISOString());
  });
});

describe('Gemini cancelOrder refusal contract (issue #2809)', () => {
  it('resolves { success: false } for non-auth order-state refusals', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    const cases = [
      { ok: true, status: 200, statusText: 'OK', body: { order_id: '555', is_cancelled: false, is_live: false } },
      { ok: false, status: 400, statusText: 'Bad Request', body: { result: 'error', reason: 'OrderNotFound', message: 'Order 555 could not be found' } },
      { ok: false, status: 404, statusText: 'Not Found', body: { result: 'error', reason: 'OrderNotFound', message: 'Not Found' } },
      { ok: true, status: 200, statusText: 'OK', body: { result: 'error', reason: 'OrderNotFound', message: 'Order 555 could not be found' } },
      { ok: false, status: 400, statusText: 'Bad Request', body: { result: 'error', reason: 'OrderAlreadyFilled', message: 'Order is already filled' } },
      { ok: false, status: 400, statusText: 'Bad Request', body: { result: 'error', reason: 'OrderAlreadyCancelled', message: 'Order is already cancelled' } },
      { ok: false, status: 400, statusText: 'Bad Request', body: { result: 'error', reason: 'OrderNotLive', message: 'Order is not live' } },
    ];

    for (const c of cases) {
      global.fetch = fetchFixture(async () => ({
        ok: c.ok,
        status: c.status,
        statusText: c.statusText,
        text: async () => JSON.stringify(c.body),
      }));
      const result = await clock.run(adapter.cancelOrder('555'));
      assert.deepEqual(result, { success: false }, `expected { success: false } for ${JSON.stringify(c.body)} (HTTP ${c.status})`);
    }
  });

  it('still rejects auth denials, rate limits, maintenance, server errors, and transport failures', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    const rejections = [
      { ok: false, status: 401, statusText: 'Unauthorized', body: { result: 'error', reason: 'InvalidApiKey', message: 'Invalid API key' }, match: { status: 401 } },
      { ok: false, status: 403, statusText: 'Forbidden', body: { result: 'error', reason: 'Forbidden', message: 'IP address not whitelisted' }, match: { status: 403 } },
      { ok: false, status: 429, statusText: 'Too Many Requests', body: { result: 'error', reason: 'RateLimit', message: 'Rate limit exceeded' }, match: { status: 429 } },
      { ok: true, status: 200, statusText: 'OK', body: { result: 'error', reason: 'Maintenance', message: 'Try again later' }, match: { status: 200 } },
      { ok: false, status: 503, statusText: 'Service Unavailable', body: { result: 'error', reason: 'Unavailable', message: 'Service Unavailable' }, match: { status: 503 } },
    ];

    for (const r of rejections) {
      global.fetch = fetchFixture(async () => ({
        ok: r.ok,
        status: r.status,
        statusText: r.statusText,
        text: async () => JSON.stringify(r.body),
      }));
      await assert.rejects(clock.run(adapter.cancelOrder('555')), r.match);
    }

    global.fetch = async () => { throw new Error('ECONNRESET'); };
    await assert.rejects(clock.run(adapter.cancelOrder('555')), { status: 'network' });
  });

  it('returns normalized terminal order details when Gemini includes valid terminal fields', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);

    // 1. Clean cancel
    global.fetch = fetchFixture(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({
        order_id: '555',
        symbol: 'btcusd',
        side: 'buy',
        is_cancelled: true,
        is_live: false,
        executed_amount: '0',
        original_amount: '0.01',
        avg_execution_price: '0.00',
        timestampms: 1700000000000,
      }),
    }));
    const clean = await clock.run(adapter.cancelOrder('555'));
    assert.equal(clean.success, true);
    assert.equal(clean.order?.status, 'CANCELLED');
    assert.equal(clean.order?.filledSize, 0);
    assert.equal(clean.order?.filledValue, 0);
    assert.equal(clean.order?.orderId, '555');

    // 2. Partial fill + cancel
    global.fetch = fetchFixture(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({
        order_id: '556',
        symbol: 'btcusd',
        side: 'buy',
        is_cancelled: true,
        is_live: false,
        executed_amount: '0.004',
        original_amount: '0.01',
        avg_execution_price: '50000',
        timestampms: 1700000001000,
      }),
    }));
    const partial = await clock.run(adapter.cancelOrder('556'));
    assert.equal(partial.success, true);
    assert.equal(partial.order?.status, 'CANCELLED');
    assert.equal(partial.order?.filledSize, 0.004);
    assert.equal(partial.order?.filledValue, 200);
    assert.equal(partial.order?.averageFilledPrice, 50000);

    // 3. Already filled
    global.fetch = fetchFixture(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({
        order_id: '557',
        symbol: 'btcusd',
        side: 'buy',
        is_cancelled: false,
        is_live: false,
        executed_amount: '0.01',
        original_amount: '0.01',
        avg_execution_price: '50000',
        timestampms: 1700000002000,
      }),
    }));
    const filled = await clock.run(adapter.cancelOrder('557'));
    assert.equal(filled.success, false);
    assert.equal(filled.order?.status, 'FILLED');
    assert.equal(filled.order?.filledSize, 0.01);
    assert.equal(filled.order?.filledValue, 500);

    // 4. Missing/invalid fill fields or still live -> omit `order` so caller falls back to getOrder
    for (const body of [
      { order_id: '558', is_cancelled: true, is_live: false },
      { order_id: '558', is_cancelled: true, is_live: true, executed_amount: '0', original_amount: '0.01' },
      { order_id: '558', is_cancelled: true, is_live: false, executed_amount: '0.004', avg_execution_price: '0', original_amount: '0.01' },
      { order_id: '999', is_cancelled: true, is_live: false, executed_amount: '0', original_amount: '0.01' },
    ]) {
      global.fetch = fetchFixture(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify(body),
      }));
      const res = await clock.run(adapter.cancelOrder('558'));
      assert.deepEqual(res, { success: true }, `must omit terminal order for ${JSON.stringify(body)}`);
    }
  });
});

describe('Gemini getOrderFills executed_amount validation & collectOrderFillsWithRetry (#2841)', () => {
  it('throws incompleteFills without scanning trades when executed_amount is missing or invalid', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    for (const executedAmount of [undefined, null, '', 'NaN', 'abc', '-0.5', '1e-400', false]) {
      const { calls } = installFetchMock((endpoint) => {
        if (endpoint === '/v1/order/status') {
          const order = { order_id: 555, symbol: 'ETHUSD', timestampms: Date.now() - 60_000 };
          if (executedAmount !== undefined) order.executed_amount = executedAmount;
          return order;
        }
        throw new Error(`unexpected endpoint ${endpoint}`);
      });

      await assert.rejects(
        clock.run(adapter.getOrderFills('555')),
        { incompleteFills: true, message: /invalid executed_amount/ },
      );
      assert.equal(mytradesCalls(calls).length, 0);
    }
  });

  it('returns [] cleanly when executed_amount is explicitly "0"', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 555, symbol: 'ETHUSD', timestampms: Date.now() - 60_000, executed_amount: '0' };
      }
      if (endpoint === '/v1/mytrades') return [];
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await clock.run(adapter.getOrderFills('555'));
    assert.deepEqual(fills, []);
  });

  it('collectOrderFillsWithRetry rejects non-finite or negative expected quantities and NaN fill sums', async () => {
    for (const expected of [NaN, -1, Infinity, -Infinity]) {
      let called = false;
      await assert.rejects(
        () => collectOrderFillsWithRetry({
          expected,
          label: '[test]',
          orderId: '1',
          sumOf: (x) => x.size,
          fetchMatching: async () => { called = true; return []; },
          sleep: async () => {},
        }),
        { incompleteFills: true, message: /invalid executed quantity/ },
      );
      assert.equal(called, false);
    }

    await assert.rejects(
      () => collectOrderFillsWithRetry({
        expected: 1,
        label: '[test]',
        orderId: '2',
        sumOf: (x) => x.size,
        fetchMatching: async () => [{ size: NaN }],
        retries: 0,
        sleep: async () => {},
      }),
      { incompleteFills: true, message: /fills incomplete/ },
    );
  });
});

describe('Gemini non-quote fee conversion & USDC balance handling (#2841)', () => {
  it('keeps a base-currency fee_currency in base units as a signed cashflow in both getOrderFills and getReconciliationFills (#2989)', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = Date.now() - 60_000;
    const btcFeeTrade = makeTrade({
      tid: 2001,
      order_id: 700,
      symbol: 'btcusd',
      type: 'Buy',
      price: '60000.00',
      amount: '0.1',
      fee_amount: '0.0001',
      fee_currency: 'BTC',
      timestampms: createdMs + 1000,
    });
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 700, symbol: 'BTCUSD', timestampms: createdMs, executed_amount: '0.1' };
      }
      if (endpoint === '/v1/mytrades') return [btcFeeTrade];
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const [orderFill] = await clock.run(adapter.getOrderFills('700'));
    assert.equal(orderFill.commission, -0.0001);
    assert.equal(orderFill.netFee, -0.0001);
    assert.equal(orderFill.commissionAsset, 'BTC');
    assert.equal(orderFill.size, 0.1, 'size stays the gross matched quantity');

    const [reconciled] = await clock.run(adapter.getReconciliationFills('BTC-USD', createdMs));
    assert.equal(reconciled.fee, -0.0001);
    assert.equal(reconciled.feeCurrency, 'BTC');

    // Symbols whose base ends in 'G' (e.g. PAXGUSD) must split as PAXG/USD,
    // not PAX/GUSD (which would misclassify a USD fee as a third currency).
    const paxgUsdFeeTrade = makeTrade({
      tid: 2004,
      order_id: 703,
      symbol: 'paxgusd',
      type: 'Buy',
      price: '2500.00',
      amount: '0.2',
      fee_amount: '1.25',
      fee_currency: 'USD',
      timestampms: createdMs + 1000,
    });
    const paxgBaseFeeTrade = makeTrade({
      tid: 2005,
      order_id: 704,
      symbol: 'paxgusd',
      type: 'Buy',
      price: '2500.00',
      amount: '0.2',
      fee_amount: '0.001',
      fee_currency: 'PAXG',
      timestampms: createdMs + 1000,
    });
    installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: payload.order_id, symbol: 'PAXGUSD', timestampms: createdMs, executed_amount: '0.2' };
      }
      if (endpoint === '/v1/mytrades') return [paxgUsdFeeTrade, paxgBaseFeeTrade];
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const [paxgUsdFill] = await clock.run(adapter.getOrderFills('703'));
    assert.equal(paxgUsdFill.netFee, 1.25);
    assert.equal(paxgUsdFill.commissionAsset, 'USD');
    const [paxgBaseFill] = await clock.run(adapter.getOrderFills('704'));
    assert.equal(paxgBaseFill.netFee, -0.001);
    assert.equal(paxgBaseFill.commissionAsset, 'PAXG');

    // GUSD quote pairs (e.g. BTCGUSD) keep GUSD fees in quote units without a ticker lookup.
    const btcGusdFeeTrade = makeTrade({
      tid: 2006,
      order_id: 705,
      symbol: 'btcgusd',
      type: 'Buy',
      price: '60000.00',
      amount: '0.1',
      fee_amount: '3.00',
      fee_currency: 'GUSD',
      timestampms: createdMs + 1000,
    });
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 705, symbol: 'BTCGUSD', timestampms: createdMs, executed_amount: '0.1' };
      }
      if (endpoint === '/v1/mytrades') return [btcGusdFeeTrade];
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const [btcGusdFill] = await clock.run(adapter.getOrderFills('705'));
    assert.equal(btcGusdFill.netFee, 3);
    const [btcGusdReconciled] = await clock.run(adapter.getReconciliationFills('BTC-GUSD', createdMs));
    assert.equal(btcGusdReconciled.fee, 3);
    assert.equal(btcGusdReconciled.feeCurrency, 'GUSD');
  });

  it('converts third-currency fees via ticker and fails closed with feePriceUnavailable when unavailable', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath, { sleep: async () => {} });
    const createdMs = Date.now() - 60_000;
    const thirdCurrencyTrade = makeTrade({
      tid: 2002,
      order_id: 701,
      symbol: 'ethusd',
      type: 'Buy',
      price: '2500.00',
      amount: '1',
      fee_amount: '0.0002',
      fee_currency: 'BTC',
      timestampms: createdMs + 1000,
    });
    let tickerPrice = '50000';
    let tickerCalls = 0;

    global.fetch = fetchFixture(async (url) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/v1/order/status') {
        return {
          ok: true, status: 200, statusText: 'OK',
          text: async () => JSON.stringify({ order_id: 701, symbol: 'ETHUSD', timestampms: createdMs, executed_amount: '1' }),
        };
      }
      if (endpoint === '/v1/mytrades') {
        return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify([thirdCurrencyTrade]) };
      }
      if (endpoint === '/v1/pubticker/btcusd') {
        tickerCalls++;
        if (tickerPrice === null) {
          return {
            ok: false, status: 404, statusText: 'Not Found',
            json: async () => ({ reason: 'NotFound' }),
            text: async () => JSON.stringify({ reason: 'NotFound' }),
          };
        }
        return {
          ok: true, status: 200, statusText: 'OK',
          json: async () => ({ last: tickerPrice }),
          text: async () => JSON.stringify({ last: tickerPrice }),
        };
      }
      if (endpoint === '/v1/pubticker/usdbtc') {
        return {
          ok: false, status: 404, statusText: 'Not Found',
          json: async () => ({ reason: 'NotFound' }),
          text: async () => JSON.stringify({ reason: 'NotFound' }),
        };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const [orderFill] = await clock.run(adapter.getOrderFills('701'));
    assert.ok(Math.abs(orderFill.netFee - 10) < 1e-12);
    assert.equal(tickerCalls, 1);

    const [reconciled] = await clock.run(adapter.getReconciliationFills('ETH-USD', createdMs));
    assert.ok(Math.abs(reconciled.fee - 10) < 1e-12);
    assert.equal(reconciled.feeCurrency, 'USD');

    // Inverse-ticker fallback: USD fee on ETHBTC converts via 1 / btcusd when usdbtc is 404.
    const ethBtcTrade = makeTrade({
      tid: 2010,
      order_id: 710,
      symbol: 'ethbtc',
      type: 'Buy',
      price: '0.05',
      amount: '1',
      fee_amount: '5.00',
      fee_currency: 'USD',
      timestampms: createdMs + 1000,
    });
    const origFetch = global.fetch;
    global.fetch = fetchFixture(async (url, opts) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/v1/order/status') {
        return {
          ok: true, status: 200, statusText: 'OK',
          text: async () => JSON.stringify({ order_id: 710, symbol: 'ETHBTC', timestampms: createdMs, executed_amount: '1' }),
        };
      }
      if (endpoint === '/v1/mytrades') {
        return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify([ethBtcTrade]) };
      }
      return origFetch(url, opts);
    });
    const [inverseFill] = await clock.run(adapter.getOrderFills('710'));
    assert.ok(Math.abs(inverseFill.netFee - 0.0001) < 1e-12); // $5 / $50,000 = 0.0001 BTC
    global.fetch = origFetch;

    // Unavailable conversion rate fails closed with incompleteFills + feePriceUnavailable.
    tickerPrice = null;
    await assert.rejects(
      clock.run(adapter.getOrderFills('701')),
      { incompleteFills: true, feePriceUnavailable: true },
    );
    await assert.rejects(
      clock.run(adapter.getReconciliationFills('ETH-USD', createdMs)),
      { incompleteFills: true, feePriceUnavailable: true },
    );
  });

  it('needs no conversion price for a base-currency fee, so a zero trade price cannot block it (#2989)', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = Date.now() - 60_000;
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 702, symbol: 'BTCUSD', timestampms: createdMs, executed_amount: '0.1' };
      }
      if (endpoint === '/v1/mytrades') {
        return [makeTrade({
          tid: 2003, order_id: 702, symbol: 'btcusd', price: '0', amount: '0.1',
          fee_amount: '0.0001', fee_currency: 'BTC', timestampms: createdMs + 1000,
        })];
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const [fill] = await clock.run(adapter.getOrderFills('702'));
    assert.equal(fill.netFee, -0.0001);
    assert.equal(fill.commissionAsset, 'BTC');
  });

  it('reads the USD balance for USDC because *-USDC funds trade on the USD book', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = createGeminiAdapter(keysPath);

    assert.equal(toGeminiSymbol('BTC-USDC'), 'btcusd');

    for (const usdc of [[], [{ currency: 'USDC', available: '0', amount: '0' }], [{ currency: 'USDC', available: '250.50', amount: '300.50' }]]) {
      installFetchMock(() => [{ currency: 'USD', available: '800.00', amount: '900.00' }, ...usdc]);
      assert.deepEqual(await clock.run(adapter.getAccountBalance('USDC')), { available: 800, hold: 100, total: 900 });
    }

    installFetchMock(() => [
      { currency: 'USD', available: '800.00', amount: '900.00' },
      { currency: 'BTC', available: '1', amount: '2' },
    ]);
    assert.deepEqual(await clock.run(adapter.getAccountBalance('USD')), { available: 800, hold: 100, total: 900 });
    assert.deepEqual(await clock.run(adapter.getAccountBalance('BTC')), { available: 1, hold: 1, total: 2 });

    installFetchMock(() => [{ currency: 'USDC', available: '5', amount: '5' }]);
    assert.deepEqual(await clock.run(adapter.getAccountBalance('USDC')), { available: 0, hold: 0, total: 0 });

    // Non-numeric balance fields never propagate NaN.
    installFetchMock(() => [
      { currency: 'USD', available: 'NaN', amount: 'invalid' },
    ]);
    assert.deepEqual(await clock.run(adapter.getAccountBalance('USDC')), {
      available: 0, hold: 0, total: 0,
    });
  });
});

describe('getOrderFills fill-scan pacing', () => {
  it('waits between incomplete scans on the injected sleep', async () => {
    const waits = [];
    const adapter = createGeminiAdapter(keysPath, { sleep: async (ms) => { waits.push(ms); } });
    installFetchMock((endpoint) => (endpoint === '/v1/order/status'
      ? { order_id: '1', symbol: 'btcusd', executed_amount: '1', timestampms: Date.now() }
      : []));
    await assert.rejects(() => adapter.getOrderFills('1'), { incompleteFills: true });
    assert.deepEqual(waits.filter(ms => ms === 750), [750, 750]);
  });
});

describe('gemini getFeeRates', () => {
  it('reads the API fee rates in basis points from notional volume', async () => {
    const adapter = createGeminiAdapter(keysPath);
    const { calls } = installFetchMock(() => ({ web_maker_fee_bps: 25, api_maker_fee_bps: 20, api_taker_fee_bps: 40 }));
    assert.deepEqual(await adapter.getFeeRates('BTCUSD'), { makerRate: 0.002, takerRate: 0.004, tier: null });
    assert.equal(calls[0].endpoint, '/v1/notionalvolume');
  });
});

describe('gemini getOrderFills pagination and retry cursor resume', () => {
  require('./cases/gemini-adapter/get-order-fills-pagination');
});
