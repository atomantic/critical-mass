// @ts-check
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-regime-engine-test');
// Engine construction can publish size-optimizer settings. Keep every fixture
// away from the operator's shared configuration as well as its fund data.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
after(() => {
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

const { shouldSkipOwnedBuyRecommit } = require('../src/regime/regime-pure-helpers');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { cancelPartialFillOrder } = require('../src/regime/regime-fill-handler');
const { resolveEntryBudget, makeFillDedupKey, isBuyAlreadyCommitted, isStrandedDustBody } = require('../src/regime/regime-pure-helpers');
const { instrumentAdapterForHealth, isRateLimitError, isAuthDeniedError } = require('../src/engine/health-monitor');
const { getRegimeStateFile } = require('../src/regime/regime-state-store');

describe('makeFillDedupKey', () => {
  it('uses order ID alone for terminal fills', () => {
    assert.equal(makeFillDedupKey('order-1', false, 0.25), 'order-1');
  });

  it('includes fixed-precision cumulative size for partial-fill advances', () => {
    assert.equal(makeFillDedupKey('order-1', true, 0.25), 'order-1:0.25000000');
    assert.notEqual(
      makeFillDedupKey('order-1', true, 0.25),
      makeFillDedupKey('order-1', true, 0.5)
    );
  });
});

describe('cancelPartialFillOrder', () => {
  for (const exchange of ['coinbase', 'gemini']) {
    for (const status of ['OPEN', 'PENDING', 'PARTIALLY_FILLED', 'UNKNOWN']) {
      it(`${exchange}: retains ${status} after cancel acknowledgement`, async () => {
        const result = await cancelPartialFillOrder({ exchange, log: () => {}, adapter: {
          cancelOrder: async () => ({ success: true }),
          getOrder: async () => ({ status }),
          getOpenOrders: async () => [],
        } }, 'tp');
        assert.equal(result.cancelled, false);
      });
    }
    for (const status of ['FILLED', 'CANCELLED']) {
      it(`${exchange}: reconciles ${status} despite cancellation timeout`, async () => {
        const order = { status, filledSize: 0.1 };
        const result = await cancelPartialFillOrder({ exchange, log: () => {}, adapter: {
          cancelOrder: async () => { throw new Error('timeout'); },
          getOrder: async () => order,
          getOpenOrders: async () => [],
        } }, 'tp');
        assert.deepEqual(result, { cancelled: true, order });
      });
    }
  }
  for (const [label, getOpenOrders] of Object.entries({
    'order still open': async () => [{ orderId: 'tp' }],
    'unavailable listing': async () => null,
    'truncated listing': async () => Object.defineProperty([], 'incomplete', { value: true }),
    'failed listing': async () => { throw new Error('network unavailable'); },
  })) {
    it(`retains tracking after terminal status with ${label}`, async () => {
      const result = await cancelPartialFillOrder({ exchange: 'coinbase', log: () => {}, adapter: {
        cancelOrder: async () => ({ success: false }),
        getOrder: async () => ({ status: 'CANCELLED' }),
        getOpenOrders,
      } }, 'tp');
      assert.equal(result.cancelled, false);
    });
  }
});

describe('resolveEntryBudget', () => {
  const MIN = 10;

  it('places the full requested size when the wallet can cover it', () => {
    assert.deepEqual(resolveEntryBudget(100, 250, MIN), { action: 'place', sizeUsdc: 100 });
  });

  it('leaves fee headroom when the balance only equals the requested size (#3097)', () => {
    assert.deepEqual(resolveEntryBudget(8.79, 8.79, 5), { action: 'place', sizeUsdc: 8.7 });
    assert.deepEqual(resolveEntryBudget(50, 8.79, 5), { action: 'place', sizeUsdc: 8.7 });
    assert.deepEqual(resolveEntryBudget(50, 5.02, 5), { action: 'cooldown' });
    assert.deepEqual(resolveEntryBudget(5, 100, 5), { action: 'place', sizeUsdc: 5 });
  });

  it('keeps the last cent of an exactly funded order', () => {
    assert.deepEqual(resolveEntryBudget(100, 73.0432, 72.32), { action: 'place', sizeUsdc: 72.32 });
  });

  it('skips (no cooldown) when the balance is unverifiable', () => {
    assert.deepEqual(resolveEntryBudget(100, null, MIN), { action: 'skip' });
  });

  it('trims to the available balance when it is below the requested size but above the minimum', () => {
    assert.deepEqual(resolveEntryBudget(100, 67.056, MIN), { action: 'place', sizeUsdc: 66.39 });
  });

  it('floors the trimmed size so it never rounds above the real balance', () => {
    // 67.059 / 1.01 = 66.3950…, which Math.round would push up to 66.40.
    const { sizeUsdc } = resolveEntryBudget(100, 67.059, MIN);
    assert.equal(sizeUsdc, 66.39);
  });

  it('signals cooldown when the wallet cannot fund even the minimum order', () => {
    assert.deepEqual(resolveEntryBudget(100, 5, MIN), { action: 'cooldown' });
  });

  it('signals cooldown on a fully drained wallet', () => {
    assert.deepEqual(resolveEntryBudget(100, 0, MIN), { action: 'cooldown' });
  });
});

describe('isBuyAlreadyCommitted (issue #131)', () => {
  it('is false when no body owns the orderId', () => {
    const bodies = [{ sourceOrderIds: ['other-1'], buyOrders: [{ orderId: 'other-1' }] }];
    assert.equal(isBuyAlreadyCommitted(bodies, 'buy-x'), false);
  });

  it('is true when a body lists the orderId in sourceOrderIds', () => {
    const bodies = [{ sourceOrderIds: ['buy-x'], buyOrders: [] }];
    assert.equal(isBuyAlreadyCommitted(bodies, 'buy-x'), true);
  });

  it('is true when a body lists the orderId in buyOrders', () => {
    const bodies = [{ sourceOrderIds: [], buyOrders: [{ orderId: 'buy-x' }] }];
    assert.equal(isBuyAlreadyCommitted(bodies, 'buy-x'), true);
  });

  it('handles missing/empty bodies and missing constituent arrays', () => {
    assert.equal(isBuyAlreadyCommitted(undefined, 'buy-x'), false);
    assert.equal(isBuyAlreadyCommitted([], 'buy-x'), false);
    assert.equal(isBuyAlreadyCommitted([{}], 'buy-x'), false);
  });

  it('detects the orderId across multiple bodies', () => {
    const bodies = [
      { sourceOrderIds: ['a'], buyOrders: [{ orderId: 'a' }] },
      { sourceOrderIds: ['b', 'buy-x'], buyOrders: [{ orderId: 'b' }, { orderId: 'buy-x' }] },
    ];
    assert.equal(isBuyAlreadyCommitted(bodies, 'buy-x'), true);
  });
});

describe('shouldSkipOwnedBuyRecommit (bookable-row guard)', () => {
  const bodies = [{ sourceOrderIds: ['buy-x'], buyOrders: [{ orderId: 'buy-x' }] }];

  it('skips an owned replay only when no bookable rows remain', () => {
    assert.equal(shouldSkipOwnedBuyRecommit({ hasBookableRows: false, bodies, orderId: 'buy-x' }), true);
    assert.equal(shouldSkipOwnedBuyRecommit({ hasBookableRows: true, bodies, orderId: 'buy-x' }), false);
  });

  it('books recovered unsettled rows even when no new rows were ingested', () => {
    assert.equal(shouldSkipOwnedBuyRecommit({ hasBookableRows: true, bodies, orderId: 'buy-x' }), false);
  });

  it('does not skip an unowned order regardless of row availability', () => {
    for (const hasBookableRows of [false, true]) {
      assert.equal(shouldSkipOwnedBuyRecommit({ hasBookableRows, bodies, orderId: 'buy-new' }), false);
      assert.equal(shouldSkipOwnedBuyRecommit({ hasBookableRows, bodies: [], orderId: 'buy-new' }), false);
    }
  });

  // cycleBuys-counts-once contract (codex P2): the handler increments cycleBuys
  // only when the order is NOT already owned. isBuyAlreadyCommitted is the gate.
  it('an advancing partial is recognized as already-owned (so cycleBuys is not re-counted)', () => {
    // First partial created the body → order is owned. The advancing partial
    // still processes (shouldSkipOwnedBuyRecommit false because bookable rows remain),
    // but isBuyAlreadyCommitted is true so the inline guard suppresses cycleBuys++.
    assert.equal(isBuyAlreadyCommitted(bodies, 'buy-x'), true);
    assert.equal(shouldSkipOwnedBuyRecommit({ hasBookableRows: true, bodies, orderId: 'buy-x' }), false);
  });
});

describe('isStrandedDustBody (issue #189)', () => {
  const MIN = 0.001;       // exchange min order size (e.g. ETH)
  const INC = 0.00000001;  // base increment

  it('flags a positive-qty body that rounds below the exchange minimum and has no TP', () => {
    assert.equal(isStrandedDustBody({ assetQty: 0.000525, tpOrderId: null }, MIN, INC), true);
  });

  it('does NOT flag a body that already has a resting TP, even if below min', () => {
    assert.equal(isStrandedDustBody({ assetQty: 0.000525, tpOrderId: 'order-123' }, MIN, INC), false);
  });

  it('does NOT flag a body at or above the exchange minimum', () => {
    assert.equal(isStrandedDustBody({ assetQty: 0.001, tpOrderId: null }, MIN, INC), false);
    assert.equal(isStrandedDustBody({ assetQty: 0.05, tpOrderId: null }, MIN, INC), false);
  });

  it('does NOT flag an empty/zero/negative-qty body (would churn a neighbour TP for nothing)', () => {
    assert.equal(isStrandedDustBody({ assetQty: 0, tpOrderId: null }, MIN, INC), false);
    assert.equal(isStrandedDustBody({ assetQty: -1, tpOrderId: null }, MIN, INC), false);
    assert.equal(isStrandedDustBody({ tpOrderId: null }, MIN, INC), false); // assetQty undefined
  });

  describe('economic dust (above exchange min, cannot clear the $0.01 profit floor)', () => {
    // Coinbase BTC-USDC: min ~1e-8, so a 21-sat body passes the size check but
    // can never earn $0.01 even at the maximum TP.
    const BTC_MIN = 0.00000001;
    const ECON = { effectiveMaxTpPct: 2.7, feeRate: 0.001 };

    it('flags a sellable-size body whose best-case profit at max TP is under $0.01', () => {
      const body = { assetQty: 2.1e-7, costBasis: 0.02, tpOrderId: null };
      assert.equal(isStrandedDustBody(body, BTC_MIN, INC), false, 'size-only check cannot see it');
      assert.equal(isStrandedDustBody(body, BTC_MIN, INC, ECON), true);
    });

    it('does NOT flag a body that can clear $0.01 at the max TP', () => {
      const body = { assetQty: 0.0005, costBasis: 42, tpOrderId: null };
      assert.equal(isStrandedDustBody(body, BTC_MIN, INC, ECON), false);
    });

    it('does NOT flag when a TP is resting, or without economics supplied', () => {
      assert.equal(isStrandedDustBody({ assetQty: 2.1e-7, costBasis: 0.02, tpOrderId: 'o1' }, BTC_MIN, INC, ECON), false);
      assert.equal(isStrandedDustBody({ assetQty: 0.0005, costBasis: 42, tpOrderId: null }, BTC_MIN, INC), false);
    });

    it('does NOT flag a body with no usable cost basis (cannot judge economics)', () => {
      assert.equal(isStrandedDustBody({ assetQty: 2.1e-7, tpOrderId: null }, BTC_MIN, INC, ECON), false);
    });
  });

  it('flags a qty that is >= min raw but falls below min AFTER increment rounding', () => {
    // 0.0013 >= min 0.001, but floor to a 0.0007 increment → 0.0007 < min.
    assert.equal(isStrandedDustBody({ assetQty: 0.0013, tpOrderId: null }, MIN, 0.0007), true);
  });

  it('does NOT flag a body sitting exactly at the minimum under a decimal increment (float-floor #195)', () => {
    // 0.29 at increment 0.01: a naive Math.floor(0.29/0.01)*0.01 under-floors to
    // 0.28 (float error), which would misclassify an at-minimum sellable body as
    // dust. floorToIncrement snaps 0.29 back to 0.29, so it is NOT dust.
    assert.equal(isStrandedDustBody({ assetQty: 0.29, tpOrderId: null }, 0.29, 0.01), false);
    // And a genuinely sub-min qty under the same decimal increment IS dust.
    assert.equal(isStrandedDustBody({ assetQty: 0.005, tpOrderId: null }, 0.29, 0.01), true);
  });

  it('handles a null body safely', () => {
    assert.equal(isStrandedDustBody(null, MIN, INC), false);
  });
});

// ---------------------------------------------------------------------------
// Adapter health instrumentation (issue #211-B) — wires REST latency/error/
// rate-limit into the health monitor so the SAFE-mode triggers stop being dead
// code.
// ---------------------------------------------------------------------------
describe('instrumentAdapterForHealth (issue #211-B)', () => {
  const makeHealthSpy = () => {
    const calls = { latency: [], error: 0, rateLimit: 0, authDenied: 0, authCleared: 0 };
    return {
      spy: calls,
      monitor: {
        recordRestLatency: (ms) => calls.latency.push(ms),
        recordRestError: () => { calls.error += 1; },
        recordRateLimit: () => { calls.rateLimit += 1; },
        recordAuthDenied: () => { calls.authDenied += 1; },
        clearAuthDenied: () => { calls.authCleared += 1; },
      },
    };
  };

  it('records latency on a successful REST call and returns the result', async () => {
    const { spy, monitor } = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getCandles: async () => ['ok'] }, monitor);
    const result = await adapter.getCandles('BTC-USD', 0, 1, 'ONE_MINUTE');
    assert.deepEqual(result, ['ok']);
    assert.equal(spy.latency.length, 1, 'a successful call records one latency sample');
    assert.equal(spy.error, 0);
  });

  it('records a REST error and re-throws when the call rejects', async () => {
    const { spy, monitor } = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getOrder: async () => { throw new Error('boom'); } }, monitor);
    await assert.rejects(() => adapter.getOrder('id'), /boom/);
    assert.equal(spy.error, 1, 'a rejected call records a REST error');
    assert.equal(spy.rateLimit, 0);
    assert.equal(spy.latency.length, 1, 'latency is recorded even on failure');
  });

  it('classifies a 429 as a rate limit, not a generic error', async () => {
    const { spy, monitor } = makeHealthSpy();
    const err = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const adapter = instrumentAdapterForHealth({ placeLimitBuy: async () => { throw err; } }, monitor);
    await assert.rejects(() => adapter.placeLimitBuy());
    assert.equal(spy.rateLimit, 1, 'a 429 records a rate limit');
    assert.equal(spy.error, 0, 'a 429 must not double-count as a rest error');
  });

  it('classifies an auth/IP-allowlist denial as authDenied, not a generic error', async () => {
    const { spy, monitor } = makeHealthSpy();
    const err = Object.assign(new Error('Crypto.com API error: IP_ILLEGAL (code: 40103)'), { status: 401 });
    const adapter = instrumentAdapterForHealth({ cancelOrder: async () => { throw err; } }, monitor);
    await assert.rejects(() => adapter.cancelOrder('id'));
    assert.equal(spy.authDenied, 1, 'an auth denial records recordAuthDenied');
    assert.equal(spy.error, 0, 'an auth denial must not double-count as a rest error');
  });

  it('auto-clears AUTH_DENIED on a successful authenticated call', async () => {
    const { spy, monitor } = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getOrder: async () => ({ ok: true }) }, monitor);
    await adapter.getOrder('id');
    assert.equal(spy.authCleared, 1, 'a successful authed call clears any prior AUTH_DENIED');
  });

  it('does NOT auto-clear AUTH_DENIED on a successful public call', async () => {
    const { spy, monitor } = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getCandles: async () => [] }, monitor);
    await adapter.getCandles('BTC-USD', 0, 1, 'ONE_MINUTE');
    assert.equal(spy.authCleared, 0, 'a public call succeeds even while IP-blocked — must not clear');
  });

  it('passes non-REST methods through untouched', () => {
    const { monitor } = makeHealthSpy();
    const ws = () => 'connected';
    const adapter = instrumentAdapterForHealth({ connectWebSocket: ws, getCandles: async () => [] }, monitor);
    assert.equal(adapter.connectWebSocket, ws, 'WS/non-REST methods are not wrapped');
  });

  it('is a no-op when adapter or monitor is missing', () => {
    const a = { getOrder: async () => 1 };
    assert.equal(instrumentAdapterForHealth(a, null), a);
    assert.equal(instrumentAdapterForHealth(null, {}), null);
  });
});

describe('isRateLimitError (issue #211-B)', () => {
  it('detects 429 across common error shapes', () => {
    assert.equal(isRateLimitError({ status: 429 }), true);
    assert.equal(isRateLimitError({ statusCode: 429 }), true);
    assert.equal(isRateLimitError({ response: { status: 429 } }), true);
    assert.equal(isRateLimitError({ message: 'HTTP 429 rate limit exceeded' }), true);
    assert.equal(isRateLimitError({ message: 'rate-limited' }), true);
  });

  it('returns false for ordinary errors', () => {
    assert.equal(isRateLimitError({ status: 500, message: 'server error' }), false);
    assert.equal(isRateLimitError(new Error('timeout')), false);
    assert.equal(isRateLimitError(null), false);
  });
});

describe('isAuthDeniedError (API key / IP allowlist)', () => {
  it('detects HTTP 401/403 across common error shapes', () => {
    assert.equal(isAuthDeniedError({ status: 401 }), true);
    assert.equal(isAuthDeniedError({ statusCode: 403 }), true);
    assert.equal(isAuthDeniedError({ response: { status: 401 } }), true);
  });

  it('detects Crypto.com auth error codes (40101/40103/40104)', () => {
    assert.equal(isAuthDeniedError({ responseData: { code: 40103 } }), true);
    assert.equal(isAuthDeniedError({ message: 'Crypto.com API error: UNAUTHORIZED (code: 40101)' }), true);
    assert.equal(isAuthDeniedError({ message: 'Crypto.com API error: IP_ILLEGAL (code: 40103)' }), true);
    assert.equal(isAuthDeniedError({ message: 'BAD_API_KEY_STATUS (code: 40104)' }), true);
  });

  it('detects auth phrasing in the message', () => {
    assert.equal(isAuthDeniedError({ message: 'Unauthorized' }), true);
    assert.equal(isAuthDeniedError({ message: 'IP address not whitelisted' }), true);
    assert.equal(isAuthDeniedError({ message: 'invalid api key' }), true);
  });

  it('does NOT match a routine order-not-found (40401) or other errors', () => {
    assert.equal(isAuthDeniedError({ message: 'Crypto.com API error: NOT_FOUND (code: 40401)' }), false);
    assert.equal(isAuthDeniedError({ status: 500, message: 'server error' }), false);
    assert.equal(isAuthDeniedError({ status: 'network', message: 'network timeout' }), false);
    assert.equal(isAuthDeniedError(null), false);
  });
});

// ---------------------------------------------------------------------------
// updateMetrics empty candle retention regression test (issue #584)
// ---------------------------------------------------------------------------
describe('updateMetrics marketState retention on empty candles (issue #584)', () => {
  const PRODUCT_DETAILS = {
    baseMinSize: '0.0001',
    baseIncrement: '0.00000001',
    quoteIncrement: '0.01',
  };

  const makeMockExecutor = (over = {}) => ({
    cancelAllEntries: async () => ({ success: true }),
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
    setStaleTimeoutMultiplier: () => {},
    getPendingCounts: () => ({ buys: 0, sells: 0, total: 0 }),
    isLadderOrder: () => false,
    getOrderPlacedAt: () => null,
    markSettled: () => {},
    removeBodyTracking: () => {},
    handleOrderFill: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    ...over,
  });

  it('keeps prior marketState metrics and does not transition to HARVEST on empty candle arrays', async () => {
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setProductDetails(PRODUCT_DETAILS);
    engine._test.setRunning(true);
    engine._test.setOrderExecutor(makeMockExecutor());

    const ms = engine._getMarketState();
    ms.lastPrice = 100000;
    ms.atr1m = 250;
    ms.atr5m = 500;
    ms.realizedVol = 0.006;
    ms.volBaseline = 0.005;
    ms.vwap = 98000;
    ms.recentSwing = 400;
    ms.momentum = { magnitude: 0.2, direction: 'up' };
    ms.vwapDistance = 8.0;

    engine._test.forceRegimeMode('CAUTION', 'test setup');
    assert.equal(engine.getStatus().regime.mode, 'CAUTION');

    // Gemini candle adapter behavior on API error: swallows and resolves []
    engine._test.setAdapter({
      getCandles: async () => [],
    });

    await engine._test.updateMetrics();

    // Assert atr1m, vwap, volBaseline and other metrics are unchanged
    assert.equal(ms.atr1m, 250, 'atr1m must be unchanged');
    assert.equal(ms.vwap, 98000, 'vwap must be unchanged');
    assert.equal(ms.volBaseline, 0.005, 'volBaseline must be unchanged');
    assert.equal(ms.atr5m, 500, 'atr5m must be unchanged');
    assert.equal(ms.realizedVol, 0.006, 'realizedVol must be unchanged');
    assert.equal(ms.vwapDistance, 8.0, 'vwapDistance must be unchanged');

    // Assert regime does NOT transition to HARVEST
    assert.equal(engine.getStatus().regime.mode, 'CAUTION', 'regime must not demote to HARVEST');
  });

  it('calls logHourlySummary and ensureTakeProfitPlaced when candle fetch throws (fetchFailed branch)', async () => {
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setProductDetails(PRODUCT_DETAILS);
    engine._test.setRunning(true);

    let tpPlaced = 0;
    engine._test.setOrderExecutor(makeMockExecutor({
      placeBodyTpOrder: async () => {
        tpPlaced++;
        return { success: true, orderId: 'tp-1' };
      },
    }));

    // Set a position with a body lacking TP so ensureTakeProfitPlaced has work to do
    const pos = engine._getPositionState();
    pos.celestialBodies = [
      {
        id: 'body-test-1',
        tier: 'PROBE',
        assetQty: 0.005,
        avgPrice: 100000,
        costBasis: 500,
        tpOrderId: null,
      },
    ];
    pos.totalAsset = 0.005;

    // Simulate adapter throwing (fetchFailed = true)
    engine._test.setAdapter({
      getCandles: async () => {
        throw new Error('Gemini API 503 Service Unavailable');
      },
    });

    await engine._test.updateMetrics();

    // ensureTakeProfitPlaced must have run
    assert.ok(tpPlaced > 0, 'ensureTakeProfitPlaced must be called on fetch failure');
  });

  it('fetches only 1-minute candles, the tail once warm and the whole window again after stop (issue #3628)', async (t) => {
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setProductDetails(PRODUCT_DETAILS);
    engine._test.setOrderExecutor(makeMockExecutor());
    t.after(() => engine._test.clearTimers());

    const requests = [];
    engine._test.setAdapter({
      getCandles: async (_pair, start, end, granularity) => {
        if (granularity === 'ONE_DAY') return []; // long-term history, not the metrics tick
        requests.push({ span: end - start, granularity });
        const high = requests.length === 2 ? 105 : 101; // the warm tail brings wider bars
        const newest = Math.floor(end / 60) * 60;
        return Array.from({ length: 240 }, (_, i) => ({
          timestamp: (newest - i * 60) * 1000, open: 100, high, low: 99, close: 100, volume: 1,
        })).filter(c => c.timestamp >= start * 1000);
      },
    });

    engine._test.setRunning(true);
    await engine._test.updateMetrics();
    const cold = engine._getMarketState().atr5m;
    assert.ok(cold > 0, '5m metrics come from the 1m bars');
    await engine._test.updateMetrics();
    // The tail alone is too short for a 5m ATR, so a new, wider reading needs the held window too.
    assert.ok(engine._getMarketState().atr5m > cold);
    await engine.stop();
    engine._test.setRunning(true);
    await engine._test.updateMetrics();

    assert.deepEqual(requests.map(r => r.granularity), ['ONE_MINUTE', 'ONE_MINUTE', 'ONE_MINUTE']);
    assert.equal(requests[0].span, 14400);
    assert.ok(requests[1].span > 0 && requests[1].span <= 300, `tail only, got ${requests[1].span} s`);
    assert.equal(requests[2].span, 14400);
  });
});

describe('metrics updater tick guard (issue #1497)', () => {
  const PRODUCT_DETAILS = {
    baseMinSize: '0.0001',
    baseIncrement: '0.00000001',
    quoteIncrement: '0.01',
  };
  const METRICS_TICK_MS = 60000;
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const makeMockExecutor = () => ({
    cancelAllEntries: async () => ({ success: true }),
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
    setStaleTimeoutMultiplier: () => {},
    getPendingCounts: () => ({ buys: 0, sells: 0, total: 0 }),
    isLadderOrder: () => false,
    getOrderPlacedAt: () => null,
    markSettled: () => {},
    removeBodyTracking: () => {},
    handleOrderFill: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  });

  it('never has more than one candle fetch in flight while the exchange stalls', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setProductDetails(PRODUCT_DETAILS);
    engine._test.setRunning(true);
    engine._test.setOrderExecutor(makeMockExecutor());

    const pending = [];
    engine._test.setAdapter({
      getCandles: () => { const { promise, resolve, reject } = Promise.withResolvers(); pending.push({ resolve, reject }); return promise; },
    });

    engine._test.startMetricsUpdater();
    await flush();
    assert.equal(pending.length, 1, 'initial run starts one candle fetch');

    t.mock.timers.tick(5 * METRICS_TICK_MS);
    await flush();
    assert.equal(pending.length, 1, 'ticks during the stall must not stack new candle fetches');
  });

  it('resumes metrics runs on the next tick once the stalled fetch rejects', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setProductDetails(PRODUCT_DETAILS);
    engine._test.setRunning(true);
    engine._test.setOrderExecutor(makeMockExecutor());

    const pending = [];
    engine._test.setAdapter({
      getCandles: () => { const { promise, resolve, reject } = Promise.withResolvers(); pending.push({ resolve, reject }); return promise; },
    });

    engine._test.startMetricsUpdater();
    await flush();
    t.mock.timers.tick(3 * METRICS_TICK_MS);
    await flush();
    assert.equal(pending.length, 1, 'only one run while stalled');

    pending[0].reject(new Error('Coinbase request timed out'));
    await flush();
    await flush();

    t.mock.timers.tick(METRICS_TICK_MS);
    await flush();
    assert.equal(pending.length, 2, 'next tick after the rejection runs updateMetrics again');
  });
});

describe('injectBody duplicate refusal (issue #691, codex review follow-up)', () => {
  // codex review: the original duplicate check only compared
  // `sourceOrderIds[0]`, but mergeIntoBody (celestial-hierarchy.js) appends a
  // merged-away body's sourceOrderIds onto the survivor's — so a buy order
  // that was live in its own body, then rolled up into another body, can end
  // up anywhere in the survivor's sourceOrderIds array, not just the front.
  // injectBody must catch a retried import of that buy no matter where its
  // order id sits (sourceOrderIds OR buyOrders), matching the canonical
  // isBuyAlreadyCommitted predicate (issue #131). This path returns before
  // placeBodyTp/saveLiveState ever run, so it needs no disk-writing engine
  // startup — just isRunning + a hand-built positionState.
  it('refuses a retried body whose buy order was merged into another body\'s sourceOrderIds at a non-zero index', async () => {
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setRunning(true);

    const pos = engine._getPositionState();
    // Simulates a body that absorbed 'buy-a' via a merge — 'buy-a' now sits
    // at index 1 of sourceOrderIds, not index 0.
    pos.celestialBodies = [
      {
        id: 'body-merged-survivor',
        tier: 'satellite',
        assetQty: 0.01,
        avgPrice: 90000,
        costBasis: 900,
        tpOrderId: 'tp-existing',
        sourceOrderIds: ['buy-original', 'buy-a'],
        buyOrders: [
          { orderId: 'buy-original', price: 89000, assetQty: 0.005, sizeUsdc: 445 },
          { orderId: 'buy-a', price: 91000, assetQty: 0.005, sizeUsdc: 455 },
        ],
        mergeCount: 1,
      },
    ];

    // A retried manual-buy import for 'buy-a' creates a brand-new phantom
    // body with a different id but the same originating order.
    const phantomBody = {
      id: 'body-phantom-retry',
      tier: 'satellite',
      assetQty: 0.005,
      avgPrice: 91000,
      costBasis: 455,
      tpOrderId: null,
      assetOnOrder: 0,
      sourceOrderIds: ['buy-a'],
      buyOrders: [{ orderId: 'buy-a', price: 91000, assetQty: 0.005, sizeUsdc: 455 }],
      mergeCount: 0,
    };

    const result = await engine.injectBody(phantomBody);

    assert.equal(result.success, false);
    assert.equal(result.error, 'duplicate body');
    assert.equal(result.bodyId, 'body-merged-survivor');
    assert.equal(pos.celestialBodies.length, 1, 'the phantom body must never be pushed into the live position');
  });
});

describe('injectBody durability (issue #1022)', () => {
  // Every state write and cleanup stays inside this file's disposable root.
  const stateFile = getRegimeStateFile('gemini', 'BTC-USD');
  beforeEach(() => { fs.rmSync(stateFile, { force: true }); });
  afterEach(() => { fs.rmSync(stateFile, { force: true }); });

  const makeInjectEngine = (onPlace) => {
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setRunning(true);
    engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
    engine._test.setOrderExecutor({
      placeBodyTpOrder: async (size, price) => { onPlace(size, price); return { success: true, orderId: 'tp-injected' }; },
      checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
      markSettled: () => {},
      removeBodyTracking: () => {},
      handleOrderFill: () => {},
      getPendingCounts: () => ({ total: 0 }),
      getOrderPlacedAt: () => null,
      isLadderOrder: () => false,
    });
    return engine;
  };

  const makeInjectedBody = () => ({
    id: 'body-injected',
    tier: 'satellite',
    assetQty: 0.01,
    avgPrice: 90000,
    costBasis: 901,
    tpOrderId: null,
    tpPrice: 0,
    assetOnOrder: 0,
    sourceOrderIds: ['buy-injected'],
    buyOrders: [{ orderId: 'buy-injected', price: 90000, assetQty: 0.01, sizeUsdc: 901, consumedQty: 0 }],
    mergeCount: 0,
  });

  it('saves the accepted body to regime-state.json before its first TP placement', async () => {
    let bodiesOnDiskAtPlacement = null;
    const engine = makeInjectEngine(() => {
      const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      bodiesOnDiskAtPlacement = onDisk.position.celestialBodies.map((b) => b.id);
    });

    const result = await engine.injectBody(makeInjectedBody());

    assert.equal(result.success, true);
    assert.equal(result.tpPlaced, true);
    assert.deepEqual(bodiesOnDiskAtPlacement, ['body-injected'], 'the body was durable before the TP was placed');
  });

  it('takes the body back out and places no TP when that first save throws', async () => {
    const placed = [];
    const engine = makeInjectEngine((size, price) => placed.push([size, price]));
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === stateFile) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return realRename(from, to);
    };
    try {
      await assert.rejects(engine.injectBody(makeInjectedBody()), /ENOSPC/);
    } finally {
      fs.renameSync = realRename;
    }

    assert.equal(placed.length, 0, 'no TP for a body regime-state.json does not hold');
    assert.equal(engine._getPositionState().celestialBodies.length, 0);
  });
});

describe('extendBody (issue #726)', () => {
  const stateFile = getRegimeStateFile('gemini', 'BTC-USD');
  beforeEach(() => { fs.rmSync(stateFile, { force: true }); });
  afterEach(() => { fs.rmSync(stateFile, { force: true }); });

  const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };
  const makeBody = (tpOrderId) => ({
    id: 'body-1',
    tier: 'satellite',
    assetQty: 0.005,
    avgPrice: 90000,
    costBasis: 450,
    tpOrderId,
    tpPrice: tpOrderId ? 95000 : 0,
    assetOnOrder: tpOrderId ? 0.004 : 0,
    sourceOrderIds: ['buy-1'],
    buyOrders: [{ orderId: 'buy-1', price: 90000, assetQty: 0.005, sizeUsdc: 450 }],
    mergeCount: 0,
  });

  /**
   * A running engine with adapter/executor faked exactly like
   * body-tp-cancel-execution.test.js's makeEngine (the proven fixture for
   * cancelBodyTpForReplace / #670 flows) — extendBody now drives that same
   * cancel-and-replace path (codex delta review, round 4).
   */
  const makeExtendEngine = ({
    cancelResult = { cancelled: true, filled: false, filledSize: 0 },
    placeResult = { success: true, orderId: 'tp-new-1' },
  } = {}) => {
    const cancels = [];
    const placed = [];
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setRunning(true);
    engine._test.setProductDetails(PRODUCT_DETAILS);
    engine._test.setAdapter({
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOpenOrders: async () => [],
      cancelOrder: async () => ({ success: false }),
      getOrderFills: async () => [],
    });
    engine._test.setOrderExecutor({
      cancelBodyTpOrder: async (bodyId, orderId) => { cancels.push(orderId); return cancelResult; },
      placeBodyTpOrder: async (size, price) => { placed.push([size, price]); return placeResult; },
      checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
      markSettled: () => {},
      removeBodyTracking: () => {},
      handleOrderFill: () => {},
      getPendingCounts: () => ({ total: 0 }),
      getOrderPlacedAt: () => null,
      isLadderOrder: () => false,
    });
    return { engine, cancels, placed };
  };

  // A retried manual-buy import can discover fills for a buy order that
  // arrived AFTER the body it already owns was created (the order was still
  // filling at first import). extendBody grows that body's
  // assetQty/costBasis in place via the same mergeIntoBody a live DCA-buy
  // merge uses, then cancels and re-places its TP so it covers the grown
  // assetQty (codex delta review, round 4) — leaving a stale TP in place
  // would silently balloon the effective holdback fraction past whatever
  // calculateTakeProfitSize planned for it at TP-placement time, per
  // AGENTS.md, writing the new fill's real cost off as fake zero-cost profit.
  it('grows an existing live body and re-places its TP sized to the grown assetQty', async () => {
    const { engine, cancels, placed } = makeExtendEngine();
    const pos = engine._getPositionState();
    pos.celestialBodies = [makeBody('tp-existing')];

    // extendBody takes the buy order's FULL current totals (0.005 already
    // recorded + 0.001 new = 0.006), not a delta — it computes the exact
    // shortfall (0.001) itself against what body-1's own buyOrders
    // bookkeeping already shows for buy-1.
    const result = await engine.extendBody('body-1', { assetQty: 0.006, costBasis: 542, avgPrice: 92000 }, 'buy-1');

    assert.equal(result.success, true);
    assert.equal(result.bodyId, 'body-1');
    assert.equal(result.tpPlaced, true);
    const body = pos.celestialBodies[0];
    assert.ok(Math.abs(body.assetQty - 0.006) < 1e-9);
    assert.ok(Math.abs(body.costBasis - 542) < 1e-9);
    // The stale TP was cancelled and a new one placed against the GROWN body.
    assert.deepEqual(cancels, ['tp-existing']);
    assert.equal(placed.length, 1, 'a replacement TP must be placed');
    assert.equal(body.tpOrderId, 'tp-new-1');
    assert.notEqual(body.tpOrderId, 'tp-existing', 'the stale TP must not survive the extend');
    // mergeIntoBody bookkeeping still runs (sourceOrderIds/buyOrders/mergeCount),
    // fed only the 0.001/92 shortfall, not the full 0.006/542.
    assert.deepEqual(body.sourceOrderIds, ['buy-1', 'buy-1']);
    assert.equal(body.buyOrders.length, 2);
    assert.ok(Math.abs(body.buyOrders[1].assetQty - 0.001) < 1e-9);
    assert.ok(Math.abs(body.buyOrders[1].sizeUsdc - 92) < 1e-9);
    assert.equal(body.mergeCount, 1);
  });

  it('grows a body with no existing TP without attempting any cancel', async () => {
    const { engine, cancels, placed } = makeExtendEngine();
    const pos = engine._getPositionState();
    pos.celestialBodies = [makeBody(null)];

    const result = await engine.extendBody('body-1', { assetQty: 0.006, costBasis: 542, avgPrice: 92000 }, 'buy-1');

    assert.equal(result.success, true);
    assert.equal(cancels.length, 0, 'nothing to cancel when the body has no resting TP yet');
    assert.equal(placed.length, 1, 'a TP is placed fresh, already sized to the grown body');
    assert.ok(Math.abs(pos.celestialBodies[0].assetQty - 0.006) < 1e-9);
  });

  for (const [name, cancelResult, message] of /** @type {const} */ ([
    ['filled', { cancelled: false, filled: true, filledSize: 0.004 }, /filled/],
    ['unresolved', { cancelled: false, filled: false, filledSize: 0 }, /unresolved/],
  ])) {
    it(`fails without growing the body when the existing TP's cancel is ${name}`, async () => {
      const { engine, placed } = makeExtendEngine({ cancelResult });
      const pos = engine._getPositionState();
      pos.celestialBodies = [makeBody('tp-existing')];

      const result = await engine.extendBody('body-1', { assetQty: 0.006, costBasis: 542, avgPrice: 92000 }, 'buy-1');

      assert.equal(result.success, false);
      assert.match(result.error, message);
      assert.equal(placed.length, 0, 'no replacement TP over a body that was never grown');
      const body = pos.celestialBodies[0];
      assert.equal(body.assetQty, 0.005, 'the body must NOT grow when the TP cannot be safely repriced');
      assert.equal(body.tpOrderId, 'tp-existing', 'the stale TP is left exactly as it was');
    });
  }

  it('returns success:false without mutating anything when the body is no longer live', async () => {
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    engine._test.setRunning(true);
    engine._getPositionState().celestialBodies = [];

    const result = await engine.extendBody('body-gone', { assetQty: 0.001, costBasis: 92, avgPrice: 92000 }, 'buy-1');

    assert.equal(result.success, false);
    assert.equal(result.error, 'Body not found');
  });

  it('returns success:false when the engine is not running', async () => {
    const engine = createRegimeEngine('gemini', 'BTC-USD', { dryRun: false, productId: 'BTC-USD' }, {});
    // isRunning defaults to false — never set via _test.setRunning here.
    const result = await engine.extendBody('body-1', { assetQty: 0.001, costBasis: 92, avgPrice: 92000 }, 'buy-1');

    assert.equal(result.success, false);
    assert.equal(result.error, 'Engine not running');
  });

  // codex review (round 2): a crash between extendBody's own saveLiveState()
  // and the caller's fill-ledger linkage write must not let a retry for the
  // SAME buyOrderId re-apply the same growth and double-count it. Uses a
  // body with NO existing TP so the identical-retry's no-op path (which
  // returns before ever touching a TP) is exercised in isolation from the
  // cancel/replace behavior covered above.
  it('is idempotent across a retry for the same buyOrderId once the full totals are already covered', async () => {
    const { engine, cancels, placed } = makeExtendEngine();
    const pos = engine._getPositionState();
    pos.celestialBodies = [makeBody(null)];

    // buy-1's full current fill size across ALL its fills is 0.006 (0.005
    // already recorded + 0.001 new).
    const totals = { assetQty: 0.006, costBasis: 542, avgPrice: 92000 };
    const first = await engine.extendBody('body-1', totals, 'buy-1');
    assert.equal(first.success, true);
    assert.notEqual(first.alreadyApplied, true);
    assert.ok(Math.abs(pos.celestialBodies[0].assetQty - 0.006) < 1e-9);
    assert.equal(placed.length, 1, 'the first (genuine) extend places a TP');

    // Retry with the IDENTICAL totals — simulating a crash right after the
    // first call's saveLiveState() but before the ledger was ever marked
    // linked, so a real caller would retry here with the SAME totals (no
    // new fills arrived in between).
    const second = await engine.extendBody('body-1', totals, 'buy-1');
    assert.equal(second.success, true);
    assert.equal(second.alreadyApplied, true, 'a retry that is already covered must be a verified no-op');
    assert.equal(cancels.length, 0, 'a no-op retry must never touch the TP it just placed');
    assert.equal(placed.length, 1, 'no second TP placement on a no-op retry');
    assert.ok(
      Math.abs(pos.celestialBodies[0].assetQty - 0.006) < 1e-9,
      'the delta must not be double-counted on an identical retry'
    );
    assert.ok(
      Math.abs(pos.celestialBodies[0].costBasis - 542) < 1e-9,
      'costBasis must not be double-counted on an identical retry either'
    );
  });

  // codex review round 3 — the specific compounding bug a naive
  // delta-plus-expectedTotalQty check still had: if the SAME crash window
  // is hit, but MORE fills arrive before the retry (the normal case for a
  // still-filling order, which is this whole feature's premise), a
  // delta-based retry would re-include the already-applied portion. Since
  // extendBody now takes FULL totals and computes the shortfall itself
  // against buyOrders bookkeeping, a growing total across repeated calls
  // must converge to exactly the latest total — never more.
  it('does not double-count an already-applied portion when a later call arrives with a LARGER total (compounding retry)', async () => {
    const { engine, placed } = makeExtendEngine();
    const pos = engine._getPositionState();
    pos.celestialBodies = [makeBody(null)];

    // First extend applies d1 (0.001/$92) — simulates the call whose ledger
    // link then crashed before persisting.
    const first = await engine.extendBody('body-1', { assetQty: 0.006, costBasis: 542, avgPrice: 92000 }, 'buy-1');
    assert.equal(first.success, true);
    assert.ok(Math.abs(pos.celestialBodies[0].assetQty - 0.006) < 1e-9);

    // Before the retry, MORE of the order fills (d2 = 0.002/$184) — the
    // retry's caller (manual-trade-import.js) recomputes totals from EVERY
    // currently-known ledger row, which now covers d1+d2. The naive fix
    // would merge d1+d2 again; the correct fix merges only the shortfall (d2).
    const second = await engine.extendBody('body-1', { assetQty: 0.008, costBasis: 726, avgPrice: 91000 }, 'buy-1');
    assert.equal(second.success, true);
    assert.notEqual(second.alreadyApplied, true, 'd2 is genuinely new and must actually be applied');
    assert.ok(
      Math.abs(pos.celestialBodies[0].assetQty - 0.008) < 1e-9,
      'the body must converge to exactly the latest total (0.008), not overshoot from double-counting d1'
    );
    assert.ok(
      Math.abs(pos.celestialBodies[0].costBasis - 726) < 1e-9,
      'costBasis must converge to exactly the latest total (726), not overshoot from double-counting d1'
    );
    // Both the genuine d1 extend and the genuine d2 extend each place their
    // own TP over the then-current body (no TP existed for either call).
    assert.equal(placed.length, 2);
  });
});
