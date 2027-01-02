// @ts-check
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHealthMonitor, createInitialHealthState, instrumentAdapterForHealth, isRateLimitError, isAuthDeniedError } = require('../src/engine/health-monitor');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { useVirtualClock } = require('./virtual-clock');

/**
 * Build a minimal config with sensible defaults, overridable per-test
 */
const createTestConfig = (overrides = {}) => ({
  staleDataMs: 30000,
  staleOrdersMs: 60000,
  maxRestErrors: 5,
  maxRateLimits: 3,
  maxLatencyMs: 5000,
  safeRecoveryMs: 60000,
  ...overrides,
});

// ============================================================================
// createInitialHealthState
// ============================================================================
describe('createInitialHealthState', () => {
  it('returns ACTIVE mode with null reason', () => {
    const state = createInitialHealthState();
    assert.equal(state.mode, 'ACTIVE');
    assert.equal(state.reason, null);
  });

  it('initializes all healthChecks to zero/false', () => {
    const state = createInitialHealthState();
    assert.equal(state.healthChecks.wsConnected, false);
    assert.equal(state.healthChecks.lastTickerMs, 0);
    assert.equal(state.healthChecks.lastOrderUpdateMs, 0);
    assert.equal(state.healthChecks.restErrorCount, 0);
    assert.equal(state.healthChecks.rateLimitCount, 0);
    assert.equal(state.healthChecks.avgLatencyMs, 0);
  });
});

// ============================================================================
// Health state tracking
// ============================================================================
describe('Health state tracking', () => {
  let monitor;

  beforeEach(() => {
    monitor = createHealthMonitor('test-exchange', createTestConfig());
  });

  it('starts in ACTIVE mode', () => {
    const state = monitor.getState();
    assert.equal(state.mode, 'ACTIVE');
    assert.equal(state.reason, null);
  });

  it('canPlaceEntry allows entries in ACTIVE mode', () => {
    const result = monitor.canPlaceEntry();
    assert.equal(result.allowed, true);
    assert.equal(result.reason, null);
  });

  it('canPlaceEntry blocks entries in SAFE mode', () => {
    monitor.enterSafeMode('test_reason');
    const result = monitor.canPlaceEntry();
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'system_safe');
  });
});

// ============================================================================
// SAFE mode transitions
// ============================================================================
describe('SAFE mode transitions', () => {
  let monitor;
  let safeModeReasons;
  let activeModeCount;

  beforeEach(() => {
    safeModeReasons = [];
    activeModeCount = 0;
    monitor = createHealthMonitor('test-exchange', createTestConfig(), {
      onSafeMode: (reason) => safeModeReasons.push(reason),
      onActiveMode: () => activeModeCount++,
    });
  });

  it('enterSafeMode transitions from ACTIVE to SAFE and fires callback', () => {
    monitor.enterSafeMode('test_disconnect');
    const state = monitor.getState();
    assert.equal(state.mode, 'SAFE');
    assert.equal(state.reason, 'test_disconnect');
    assert.equal(safeModeReasons.length, 1);
    assert.equal(safeModeReasons[0], 'test_disconnect');
  });

  it('enterSafeMode is idempotent when already in SAFE mode', () => {
    monitor.enterSafeMode('first_reason');
    monitor.enterSafeMode('second_reason');
    // Should still have the first reason, second call is a no-op
    assert.equal(monitor.getState().reason, 'first_reason');
    assert.equal(safeModeReasons.length, 1);
  });

  it('exitSafeMode transitions from SAFE to ACTIVE and fires callback', () => {
    monitor.enterSafeMode('temp_issue');
    monitor.exitSafeMode();
    const state = monitor.getState();
    assert.equal(state.mode, 'ACTIVE');
    assert.equal(state.reason, null);
    assert.equal(activeModeCount, 1);
  });

  it('exitSafeMode is a no-op when already ACTIVE', () => {
    monitor.exitSafeMode();
    assert.equal(monitor.getState().mode, 'ACTIVE');
    assert.equal(activeModeCount, 0);
  });

  it('resume is a no-op when already ACTIVE', () => {
    const beforeSince = monitor.getState().since;
    monitor.resume();
    // Since should not change because resume was a no-op
    assert.equal(monitor.getState().since, beforeSince);
  });
});

// ============================================================================
// AUTH_DENIED (API key / IP-allowlist denial)
// ============================================================================
describe('AUTH_DENIED transitions', () => {
  let monitor;
  let authReasons;
  let activeModeCount;

  beforeEach(() => {
    authReasons = [];
    activeModeCount = 0;
    monitor = createHealthMonitor('test-exchange', createTestConfig(), {
      onAuthDenied: (reason) => authReasons.push(reason),
      onActiveMode: () => activeModeCount++,
    });
  });

  it('recordAuthDenied transitions to AUTH_DENIED and fires callback', () => {
    monitor.recordAuthDenied('IP_ILLEGAL (code: 40103)');
    const state = monitor.getState();
    assert.equal(state.mode, 'AUTH_DENIED');
    assert.equal(state.reason, 'IP_ILLEGAL (code: 40103)');
    assert.deepEqual(authReasons, ['IP_ILLEGAL (code: 40103)']);
  });

  it('recordAuthDenied is idempotent when already AUTH_DENIED', () => {
    monitor.recordAuthDenied('first');
    monitor.recordAuthDenied('second');
    assert.equal(monitor.getState().reason, 'first');
    assert.equal(authReasons.length, 1);
  });

  it('canPlaceEntry blocks entries in AUTH_DENIED mode', () => {
    monitor.recordAuthDenied('denied');
    const result = monitor.canPlaceEntry();
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'system_auth_denied');
  });

  it('checkHealth does not auto-transition out of AUTH_DENIED', () => {
    monitor.recordAuthDenied('denied');
    // Even with a healthy websocket, AUTH_DENIED must persist — it won't self-heal.
    monitor.recordWsStatus(true);
    monitor.recordTickerUpdate();
    const state = monitor.checkHealth({ openOrderCount: 0 });
    assert.equal(state.mode, 'AUTH_DENIED');
  });

  it('clearAuthDenied returns to ACTIVE and fires onActiveMode', () => {
    monitor.recordAuthDenied('denied');
    monitor.clearAuthDenied();
    const state = monitor.getState();
    assert.equal(state.mode, 'ACTIVE');
    assert.equal(state.reason, null);
    assert.equal(activeModeCount, 1);
  });

  it('clearAuthDenied is a no-op when not AUTH_DENIED', () => {
    monitor.clearAuthDenied();
    assert.equal(monitor.getState().mode, 'ACTIVE');
    assert.equal(activeModeCount, 0);
  });
});

describe('AUTH_DENIED by refused orders (issue #3441)', () => {
  const MINUTE = 60 * 1000;
  let monitor;
  let adapter;
  let alerts;
  let activeModeCount;
  let refuseReads;
  let refuseOrders;
  let orderResult;

  const denial = () => Object.assign(new Error('Coinbase API 403: Order entry is disabled (PERMISSION_DENIED)'), { status: 403 });
  const read = () => (refuseReads ? assert.rejects(adapter.getOpenOrders()) : adapter.getOpenOrders());
  const place = () => (refuseOrders ? assert.rejects(adapter.placeLimitSell()) : adapter.placeLimitSell());
  const health = () => {
    monitor.recordTickerUpdate();
    return monitor.checkHealth({ openOrderCount: 0 });
  };

  beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    alerts = [];
    activeModeCount = 0;
    refuseReads = false;
    refuseOrders = true;
    orderResult = { success: true };
    monitor = createHealthMonitor('test-exchange', createTestConfig(), {
      onAuthDenied: (reason, scope) => alerts.push(scope),
      onActiveMode: () => activeModeCount++,
    });
    monitor.recordWsStatus(true);
    adapter = instrumentAdapterForHealth({
      getOpenOrders: async () => { if (refuseReads) throw denial(); return []; },
      placeLimitSell: async () => { if (refuseOrders) throw denial(); return orderResult; },
    }, monitor);
  });

  afterEach(() => mock.timers.reset());

  it('alerts once over two hours, then reports restored once when an order is accepted', async () => {
    let retries = 0;
    for (let minute = 0; minute < 120; minute++) {
      await read();
      if (health().mode === 'ACTIVE' && minute > 0) retries++;
      await place();
      assert.equal(monitor.canPlaceEntry().allowed, false);
      assert.equal(monitor.getState().denialScope, 'orders');
      mock.timers.tick(MINUTE);
    }
    assert.equal(retries, 11);
    assert.deepEqual(alerts, ['orders']);
    assert.equal(activeModeCount, 0);

    refuseOrders = false;
    await place();
    await place();
    assert.equal(monitor.getState().mode, 'ACTIVE');
    assert.equal(monitor.getState().denialScope, null);
    assert.equal(activeModeCount, 1);
  });

  it('reports restored once when the order is accepted after the retry window', async () => {
    await place();
    mock.timers.tick(10 * MINUTE);
    assert.equal(health().mode, 'ACTIVE');
    assert.equal(activeModeCount, 0);

    refuseOrders = false;
    await place();
    assert.equal(activeModeCount, 1);
  });

  it('does not clear on a placement that resolves unaccepted', async () => {
    await place();
    refuseOrders = false;
    orderResult = { success: false, errorMessage: 'rejected' };
    await place();
    assert.equal(monitor.getState().mode, 'AUTH_DENIED');
    assert.equal(activeModeCount, 0);
  });

  it('turns into an account denial on a refused read, which a good read clears', async () => {
    await place();
    refuseReads = true;
    await read();
    assert.equal(monitor.getState().denialScope, 'account');
    assert.deepEqual(alerts, ['orders']);

    refuseReads = false;
    await read();
    assert.equal(monitor.getState().mode, 'ACTIVE');
    assert.equal(activeModeCount, 1);
  });

  it('clears a denied read on the next good read', async () => {
    refuseReads = true;
    await read();
    refuseReads = false;
    await read();
    assert.equal(monitor.getState().mode, 'ACTIVE');
    assert.deepEqual(alerts, ['account']);
    assert.equal(activeModeCount, 1);
  });

  for (const { label, wait } of [{ label: 'while blocked', wait: 0 }, { label: 'after the retry window', wait: 10 * MINUTE }]) {
    it(`alerts again for a refusal after a manual resume ${label}`, async () => {
      await place();
      mock.timers.tick(wait);
      health();
      monitor.resume();
      await place();
      assert.deepEqual(alerts, ['orders', 'orders']);
    });
  }
});

// ============================================================================
// WebSocket status recording
// ============================================================================
describe('WebSocket status recording', () => {
  it('recordWsStatus(true) sets wsConnected to true', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    monitor.recordWsStatus(true);
    assert.equal(monitor.getState().healthChecks.wsConnected, true);
  });

  it('recordWsStatus(false) triggers SAFE mode when ACTIVE', () => {
    let safeReason = null;
    const monitor = createHealthMonitor('test', createTestConfig(), {
      onSafeMode: (reason) => { safeReason = reason; },
    });
    monitor.recordWsStatus(true); // first connect
    monitor.recordWsStatus(false); // disconnect
    assert.equal(monitor.getState().mode, 'SAFE');
    assert.equal(monitor.getState().reason, 'websocket_disconnected');
    assert.equal(safeReason, 'websocket_disconnected');
  });

  it('recordWsStatus(false) does not re-enter SAFE when already SAFE', () => {
    let safeCount = 0;
    const monitor = createHealthMonitor('test', createTestConfig(), {
      onSafeMode: () => { safeCount++; },
    });
    monitor.enterSafeMode('other_reason');
    monitor.recordWsStatus(false);
    // Should not have called onSafeMode again (already SAFE)
    assert.equal(safeCount, 1);
    // Reason should remain the original
    assert.equal(monitor.getState().reason, 'other_reason');
  });
});

// ============================================================================
// REST error tracking
// ============================================================================
describe('REST error tracking', () => {
  it('recordRestError increments the error count', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    monitor.recordRestError();
    monitor.recordRestError();
    monitor.recordRestError();
    assert.equal(monitor.getState().healthChecks.restErrorCount, 3);
  });

  it('recordRateLimit increments the rate limit count', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    monitor.recordRateLimit();
    monitor.recordRateLimit();
    assert.equal(monitor.getState().healthChecks.rateLimitCount, 2);
  });

  it('recordRestLatency computes rolling average', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    monitor.recordRestLatency(100);
    monitor.recordRestLatency(200);
    monitor.recordRestLatency(300);
    // Average of [100, 200, 300] = 200
    assert.equal(monitor.getState().healthChecks.avgLatencyMs, 200);
  });

  it('recordRestLatency caps sliding window at 20 entries', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    // Push 20 entries of 100ms
    for (let i = 0; i < 20; i++) {
      monitor.recordRestLatency(100);
    }
    assert.equal(monitor.getState().healthChecks.avgLatencyMs, 100);
    // Push 1 more at 200ms; oldest 100 is evicted, window is [100x19, 200]
    monitor.recordRestLatency(200);
    // Average = (19*100 + 200) / 20 = 2100/20 = 105
    assert.equal(monitor.getState().healthChecks.avgLatencyMs, 105);
  });
});

// ============================================================================
// Data staleness detection via checkHealth
// ============================================================================
describe('Data staleness detection (checkHealth)', () => {
  it('does not trigger SAFE mode if ticker data has never been received', () => {
    const monitor = createHealthMonitor('test', createTestConfig({ staleDataMs: 100 }));
    monitor.recordWsStatus(true);
    // lastTickerMs is 0, so staleness check should be skipped
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'ACTIVE');
  });

  it('triggers SAFE mode when ticker data exceeds staleDataMs', () => {
    const monitor = createHealthMonitor('test', createTestConfig({ staleDataMs: 1 }));
    monitor.recordWsStatus(true);
    monitor.recordTickerUpdate();
    // Make the ticker stale by waiting a tiny bit (staleDataMs=1)
    // We manipulate the state directly to simulate time passing
    monitor.getState().healthChecks.lastTickerMs = Date.now() - 5000;
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'SAFE');
    assert.ok(state.reason.includes('stale_data'));
  });

  it('triggers SAFE mode when order updates exceed staleOrdersMs', () => {
    const monitor = createHealthMonitor('test', createTestConfig({ staleOrdersMs: 1 }));
    monitor.recordWsStatus(true);
    monitor.recordOrderUpdate();
    monitor.getState().healthChecks.lastOrderUpdateMs = Date.now() - 5000;
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'SAFE');
    assert.ok(state.reason.includes('stale_orders'));
  });

  it('exempts the flat (no-open-orders) state from the stale-orders check (issue #211-A)', () => {
    const monitor = createHealthMonitor('test', createTestConfig({ staleOrdersMs: 1 }));
    monitor.recordWsStatus(true);
    monitor.recordOrderUpdate();
    monitor.getState().healthChecks.lastOrderUpdateMs = Date.now() - 5000;
    // A flat engine has no orders that could go stale — passing openOrderCount:0
    // must NOT deadlock it into SAFE mode.
    const state = monitor.checkHealth({ openOrderCount: 0 });
    assert.equal(state.mode, 'ACTIVE', 'flat engine must stay ACTIVE despite an old lastOrderUpdateMs');
  });

  it('still flags stale orders when open orders exist (issue #211-A regression guard)', () => {
    const monitor = createHealthMonitor('test', createTestConfig({ staleOrdersMs: 1 }));
    monitor.recordWsStatus(true);
    monitor.recordOrderUpdate();
    monitor.getState().healthChecks.lastOrderUpdateMs = Date.now() - 5000;
    const state = monitor.checkHealth({ openOrderCount: 2 });
    assert.equal(state.mode, 'SAFE');
    assert.ok(state.reason.includes('stale_orders'));
  });

  it('triggers SAFE mode when REST errors exceed maxRestErrors', () => {
    const config = createTestConfig({ maxRestErrors: 2 });
    const monitor = createHealthMonitor('test', config);
    monitor.recordWsStatus(true);
    monitor.recordRestError();
    monitor.recordRestError();
    monitor.recordRestError(); // 3 > 2
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'SAFE');
    assert.ok(state.reason.includes('rest_errors'));
  });

  it('triggers SAFE mode when rate limits exceed maxRateLimits', () => {
    const config = createTestConfig({ maxRateLimits: 1 });
    const monitor = createHealthMonitor('test', config);
    monitor.recordWsStatus(true);
    monitor.recordRateLimit();
    monitor.recordRateLimit(); // 2 > 1
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'SAFE');
    assert.ok(state.reason.includes('rate_limits'));
  });

  it('triggers SAFE mode when latency exceeds maxLatencyMs', () => {
    const config = createTestConfig({ maxLatencyMs: 100 });
    const monitor = createHealthMonitor('test', config);
    monitor.recordWsStatus(true);
    monitor.recordRestLatency(200);
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'SAFE');
    assert.ok(state.reason.includes('high_latency'));
  });

  it('prunes stale error timestamps inside checkHealth without a fresh error (issue #211-B)', () => {
    mock.timers.enable({ apis: ['Date'] });
    try {
      const config = createTestConfig({ maxRestErrors: 2, safeRecoveryMs: 0 });
      const monitor = createHealthMonitor('test', config);
      monitor.recordWsStatus(true);
      // Burst above threshold → SAFE.
      monitor.recordRestError();
      monitor.recordRestError();
      monitor.recordRestError();
      assert.equal(monitor.checkHealth().mode, 'SAFE');

      // Advance past the 5-minute error window with ZERO further errors.
      mock.timers.tick(6 * 60 * 1000);

      // Pre-fix, restErrorCount was only re-pruned inside record*, so it stayed >2
      // forever and recovery was impossible without a new error. checkHealth must
      // now prune the stale timestamps itself and recover.
      const state = monitor.checkHealth();
      assert.equal(state.healthChecks.restErrorCount, 0, 'stale error timestamps must be pruned in checkHealth');
      assert.equal(state.mode, 'ACTIVE', 'engine recovers without a fresh error triggering the prune');
    } finally {
      mock.timers.reset();
    }
  });

  it('aggregates multiple issues into a single SAFE mode reason', () => {
    const config = createTestConfig({ maxRestErrors: 0, maxLatencyMs: 1, wsConnectGraceMs: 0 });
    const monitor = createHealthMonitor('test', config);
    // ws is disconnected by default (wsConnected starts false)
    monitor.recordRestError(); // 1 > 0
    monitor.recordRestLatency(100); // 100 > 1
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'SAFE');
    // Reason should contain multiple issues separated by commas
    assert.ok(state.reason.includes('rest_errors'));
    assert.ok(state.reason.includes('high_latency'));
    assert.ok(state.reason.includes('ws_disconnected'));
  });
});

// ============================================================================
// SAFE mode recovery via checkHealth
// ============================================================================
describe('SAFE mode recovery', () => {
  it('exits SAFE mode after healthy duration exceeds safeRecoveryMs', () => {
    // Use a very short recovery period for testing
    const config = createTestConfig({ safeRecoveryMs: 0 });
    let activeFired = false;
    const monitor = createHealthMonitor('test', config, {
      onActiveMode: () => { activeFired = true; },
    });
    monitor.recordWsStatus(true);

    // Enter SAFE mode manually
    monitor.enterSafeMode('temporary');
    assert.equal(monitor.getState().mode, 'SAFE');

    // checkHealth: all is healthy now (ws connected, no errors, no stale data)
    // With safeRecoveryMs=0 the first healthy check should trigger exit
    // First call sets lastHealthyTimestamp (was reset to 0 by issues)
    monitor.checkHealth();
    // Second call sees healthy duration >= 0
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'ACTIVE');
    assert.equal(activeFired, true);
  });
});

// ============================================================================
// Edge cases
// ============================================================================
describe('Edge cases', () => {
  it('recordTickerUpdate and recordOrderUpdate set timestamps to roughly now', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    const before = Date.now();
    monitor.recordTickerUpdate();
    monitor.recordOrderUpdate();
    const after = Date.now();
    const { lastTickerMs, lastOrderUpdateMs } = monitor.getState().healthChecks;
    assert.ok(lastTickerMs >= before && lastTickerMs <= after);
    assert.ok(lastOrderUpdateMs >= before && lastOrderUpdateMs <= after);
  });

  it('resume from SAFE mode resets lastHealthyTimestamp (prevents stale recovery)', () => {
    const config = createTestConfig({ safeRecoveryMs: 999999 });
    const monitor = createHealthMonitor('test', config);
    monitor.recordWsStatus(true);
    monitor.enterSafeMode('issue');

    // Manual resume should work even though safeRecoveryMs is very large
    monitor.resume();
    assert.equal(monitor.getState().mode, 'ACTIVE');
    assert.equal(monitor.getState().reason, null);
  });

  it('works without providing any callbacks', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    // These should not throw even with no callbacks
    monitor.enterSafeMode('no_callbacks');
    monitor.exitSafeMode();
    assert.equal(monitor.getState().mode, 'ACTIVE');
  });
});

// ============================================================================
// Adapter instrumentation
// ============================================================================
describe('Adapter instrumentation', () => {
  it('isRateLimitError detects HTTP 429 status', () => {
    assert.ok(isRateLimitError({ status: 429 }));
    assert.ok(isRateLimitError({ statusCode: 429 }));
    assert.ok(isRateLimitError({ response: { status: 429 } }));
  });

  it('isRateLimitError detects rate-limit in message', () => {
    assert.ok(isRateLimitError({ message: '429 rate limit exceeded' }));
    assert.ok(isRateLimitError({ message: 'rate_limit error' }));
    assert.ok(isRateLimitError({ message: 'rate-limit' }));
  });

  it('isRateLimitError returns false for non-rate-limit errors', () => {
    assert.ok(!isRateLimitError({ status: 401 }));
    assert.ok(!isRateLimitError({ status: 500 }));
    assert.ok(!isRateLimitError({ message: 'some other error' }));
  });

  it('isAuthDeniedError detects HTTP 401/403', () => {
    assert.ok(isAuthDeniedError({ status: 401 }));
    assert.ok(isAuthDeniedError({ status: 403 }));
    assert.ok(isAuthDeniedError({ statusCode: 401 }));
    assert.ok(isAuthDeniedError({ response: { status: 403 } }));
  });

  it('isAuthDeniedError detects Crypto.com auth codes', () => {
    assert.ok(isAuthDeniedError({ responseData: { code: 40101 } }));
    assert.ok(isAuthDeniedError({ responseData: { code: 40103 } }));
    assert.ok(isAuthDeniedError({ responseData: { code: 40104 } }));
    assert.ok(isAuthDeniedError({ code: 40101 }));
  });

  it('isAuthDeniedError detects auth errors in message', () => {
    assert.ok(isAuthDeniedError({ message: 'unauthorized' }));
    assert.ok(isAuthDeniedError({ message: 'IP illegal' }));
    assert.ok(isAuthDeniedError({ message: 'IP not whitelisted' }));
    assert.ok(isAuthDeniedError({ message: 'code: 40101' }));
    assert.ok(isAuthDeniedError({ message: 'invalid API key' }));
  });

  const COINBASE_AUTH_TIMEOUT = 'Coinbase API 403: [service auth] invalid token, reason: unexpected error: rpc error: code = DeadlineExceeded desc = context deadline exceeded (PERMISSION_DENIED)';

  it('isAuthDeniedError treats an exchange auth-service outage as transient', () => {
    assert.equal(isAuthDeniedError({ status: 403, message: COINBASE_AUTH_TIMEOUT }), false);
    assert.equal(isAuthDeniedError({ status: 401, message: 'Coinbase API 401: Unauthorized: context deadline exceeded' }), false);
    assert.equal(isAuthDeniedError({ status: 403, message: 'Coinbase API 403: rpc error: code = Unavailable desc = connection refused' }), false);
  });

  it('isAuthDeniedError keeps genuine denials that only resemble an outage', () => {
    assert.equal(isAuthDeniedError({ status: 403, message: 'Coinbase API 403: [service auth] invalid token (PERMISSION_DENIED)' }), true);
    assert.equal(isAuthDeniedError({ status: 403, message: 'Coinbase API 403: trading is unavailable for this API key' }), true);
    assert.equal(isAuthDeniedError({ status: 401, code: 40103, message: 'IP_ILLEGAL: context deadline exceeded' }), true);
  });

  it('an auth-service timeout feeds the SAFE-mode error counter, then a real denial still halts', async () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    let err = Object.assign(new Error(COINBASE_AUTH_TIMEOUT), { status: 403 });
    const wrapped = instrumentAdapterForHealth({ getOpenOrders: async () => { throw err; } }, monitor);

    await assert.rejects(wrapped.getOpenOrders());
    assert.equal(monitor.getState().mode, 'ACTIVE');
    assert.equal(monitor.getState().healthChecks.restErrorCount, 1);

    err = Object.assign(new Error('Coinbase API 403: Forbidden'), { status: 403 });
    await assert.rejects(wrapped.getOpenOrders());
    assert.equal(monitor.getState().mode, 'AUTH_DENIED');
  });

  it('a thrown post-only rejection is not counted as a REST failure', async () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    const wrapped = instrumentAdapterForHealth({
      placeLimitBuy: async () => { throw new Error('Crypto.com API error: POST_ONLY_REJ (code: 43005)'); },
    }, monitor);
    await assert.rejects(wrapped.placeLimitBuy());
    assert.equal(monitor.getState().healthChecks.restErrorCount, 0);
  });

  it('isAuthDeniedError returns false for non-auth errors', () => {
    assert.ok(!isAuthDeniedError({ status: 429 }));
    assert.ok(!isAuthDeniedError({ status: 500 }));
    assert.ok(!isAuthDeniedError({ message: 'rate limit error' }));
  });

  it('instrumentAdapterForHealth wraps methods and records rate limits', async () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    let recordedRateLimit = false;
    monitor.recordRateLimit = () => { recordedRateLimit = true; };

    const adapter = {
      getCandles: () => Promise.resolve([]),
    };

    const err = Object.assign(new Error('Rate limit exceeded'), { status: 429 });
    adapter.getCandles = () => Promise.reject(err);
    const wrappedWithError = instrumentAdapterForHealth(adapter, monitor);

    await assert.rejects(wrappedWithError.getCandles(), (e) => e === err);
    assert.ok(recordedRateLimit);
  });

  it('instrumentAdapterForHealth wraps methods and records auth denials', async () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    let recordedAuthDenial = false;
    let authDenialMessage = null;
    monitor.recordAuthDenied = (msg) => {
      recordedAuthDenial = true;
      authDenialMessage = msg;
    };

    const adapter = {
      getOrderFills: () => Promise.resolve([]),
    };
    const err = Object.assign(new Error('Unauthorized'), { status: 401 });
    adapter.getOrderFills = () => Promise.reject(err);
    const wrapped = instrumentAdapterForHealth(adapter, monitor);

    await assert.rejects(wrapped.getOrderFills('order-id'), (e) => e === err);
    assert.ok(recordedAuthDenial);
    assert.equal(authDenialMessage, 'Unauthorized');
  });

  it('instrumentAdapterForHealth clears auth denial on successful authenticated call', async () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    let clearedAuthDenial = false;
    monitor.clearAuthDenied = () => { clearedAuthDenial = true; };

    // getOrderFills is an authenticated method
    const adapter = {
      getOrderFills: () => Promise.resolve([{ tradeId: '123', size: '1' }]),
    };
    const wrapped = instrumentAdapterForHealth(adapter, monitor);

    await wrapped.getOrderFills('order-id');
    assert.ok(clearedAuthDenial, 'clearAuthDenied should be called on authenticated method success');
  });

  it('instrumentAdapterForHealth does not clear auth denial on successful public call', async () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    let clearedAuthDenial = false;
    monitor.clearAuthDenied = () => { clearedAuthDenial = true; };

    // getCandles is a public (non-authenticated) method
    const adapter = {
      getCandles: () => Promise.resolve([{ time: '2024-01-01', close: '100' }]),
    };
    const wrapped = instrumentAdapterForHealth(adapter, monitor);

    await wrapped.getCandles();
    assert.ok(!clearedAuthDenial, 'clearAuthDenied should NOT be called on public method success');
  });

  it('instrumentAdapterForHealth records latency on success and error', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const monitor = createHealthMonitor('test', createTestConfig());
    const latencies = [];
    monitor.recordRestLatency = (ms) => { latencies.push(ms); };

    const adapter = {
      getCandles: async () => {
        t.mock.timers.tick(10);
        return [];
      },
    };
    const wrapped = instrumentAdapterForHealth(adapter, monitor);

    await wrapped.getCandles();
    assert.equal(latencies.length, 1);
    assert.equal(latencies[0], 10);

    // Record latency even on error
    const errAdapter = {
      getOrderFills: () => Promise.reject(new Error('Network error')),
    };
    const wrappedErr = instrumentAdapterForHealth(errAdapter, monitor);
    await assert.rejects(wrappedErr.getOrderFills('order-id'), /Network error/);
    assert.equal(latencies.length, 2);
  });

  it('instrumentAdapterForHealth returns original adapter if no monitor', () => {
    const adapter = { getCandles: () => Promise.resolve([]) };
    const wrapped = instrumentAdapterForHealth(adapter, null);
    assert.equal(wrapped, adapter);
  });

  it('instrumentAdapterForHealth no-ops if adapter is null', () => {
    const monitor = createHealthMonitor('test', createTestConfig());
    const wrapped = instrumentAdapterForHealth(null, monitor);
    assert.equal(wrapped, null);
  });
});

// ============================================================================
// instrumentAdapterForHealth + Gemini REST throttle — queue wait excluded
// from recorded latency (issue #680)
// ============================================================================
describe('instrumentAdapterForHealth + Gemini REST throttle (issue #680)', () => {
  let keysPath;
  let originalFetch;

  beforeEach(() => {
    keysPath = path.join(os.tmpdir(), `gemini-throttle-test-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
    originalFetch = global.fetch;
    // Zero-latency network stub — every /v1/order/status call resolves
    // instantly. Any latency recorded below therefore comes ONLY from
    // Gemini's own client-side throttle spacing (REST_MIN_INTERVAL_MS), not
    // from simulated network time.
    global.fetch = fetchFixture(async (url) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/v1/order/status') {
        const body = JSON.stringify({
          order_id: 555,
          symbol: 'ETHUSD',
          side: 'buy',
          is_live: true,
          executed_amount: '0',
          original_amount: '1',
          avg_execution_price: '0',
          timestampms: Date.now(),
        });
        return { ok: true, status: 200, statusText: 'OK', text: async () => body };
      }
      throw new Error(`unexpected endpoint in test stub: ${endpoint}`);
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    fs.rmSync(keysPath, { force: true });
  });

  it('a burst of concurrent getOrder calls does not trip SAFE mode on queue-wait-as-latency', async (t) => {
    // Virtual clock: the adapter's throttle reads Date.now and sleeps on setTimeout,
    // so both must be mocked before the adapter and monitor are created.
    const clock = useVirtualClock(t);
    const startedAt = clock.now();
    const monitor = createHealthMonitor('gemini-test', createTestConfig({ maxLatencyMs: 5000 }));
    // The stale-order/websocket checks are orthogonal to this test's concern
    // (queue wait miscounted as REST latency) — satisfy them so checkHealth()
    // reflects only the latency condition under test.
    monitor.recordWsStatus(true);

    const adapter = createGeminiAdapter(keysPath);
    const wrapped = instrumentAdapterForHealth(adapter, monitor);

    // 40 concurrent private calls — enough to push the tail of Gemini's
    // 200ms-spaced throttle queue past config.maxLatencyMs (5000ms) if queue
    // wait were still counted as latency (issue #680's reported repro: 40
    // calls produced avgLatencyMs 5901 and tripped SAFE).
    await clock.run(Promise.all(Array.from({ length: 40 }, () => wrapped.getOrder('555'))));

    // The throttle really did queue the tail of the burst past maxLatencyMs, so the
    // assertions below prove the wait was excluded rather than never incurred.
    assert.ok(
      clock.now() - startedAt > 5000,
      `expected the virtual queue wait to exceed maxLatencyMs (5000), got ${clock.now() - startedAt}`
    );

    const state = monitor.getState();
    assert.ok(
      state.healthChecks.avgLatencyMs < 1000,
      `expected avgLatencyMs < 1000 (queue wait excluded), got ${state.healthChecks.avgLatencyMs}`
    );
    assert.equal(monitor.checkHealth().mode, 'ACTIVE');
  });

  it('excludes the 429 rate-limit backoff wait from recorded latency', async (t) => {
    const clock = useVirtualClock(t);
    const startedAt = clock.now();
    const monitor = createHealthMonitor('gemini-test', createTestConfig({ maxLatencyMs: 5000 }));
    monitor.recordWsStatus(true);

    // A private read backs off at least a second after its first 429.
    // This wait, like time in the throttle queue, is excluded from exchange latency.
    let calls = 0;
    global.fetch = fetchFixture(async (url) => {
      const endpoint = new URL(url).pathname;
      if (endpoint !== '/v1/order/status') throw new Error(`unexpected endpoint in test stub: ${endpoint}`);
      calls += 1;
      if (calls === 1) {
        return { ok: false, status: 429, statusText: 'Too Many Requests', text: async () => JSON.stringify({ reason: 'RateLimited' }) };
      }
      const body = JSON.stringify({
        order_id: 555,
        symbol: 'ETHUSD',
        side: 'buy',
        is_live: true,
        executed_amount: '0',
        original_amount: '1',
        avg_execution_price: '0',
        timestampms: Date.now(),
      });
      return { ok: true, status: 200, statusText: 'OK', text: async () => body };
    });

    const adapter = createGeminiAdapter(keysPath);
    const wrapped = instrumentAdapterForHealth(adapter, monitor);

    await clock.run(wrapped.getOrder('555'));
    assert.equal(calls, 2, 'expected one 429 then one successful retry');
    assert.ok(clock.now() - startedAt >= 1000, 'the virtual clock passed the read backoff');

    const state = monitor.getState();
    assert.ok(
      state.healthChecks.avgLatencyMs < 250,
      `expected avgLatencyMs < 250 (429 backoff wait excluded), got ${state.healthChecks.avgLatencyMs}`
    );
    assert.equal(monitor.checkHealth().mode, 'ACTIVE');
  });
});

// ============================================================================
// WebSocket connect grace (issue #1235)
// ============================================================================
describe('WebSocket connect grace', () => {
  afterEach(() => mock.timers.reset());

  it('stays ACTIVE before the first connect while inside the grace window', () => {
    mock.timers.enable({ apis: ['Date'] });
    const onSafeMode = mock.fn();
    const monitor = createHealthMonitor('test', createTestConfig({ wsConnectGraceMs: 30000 }), { onSafeMode });
    mock.timers.tick(5000);
    assert.equal(monitor.checkHealth().mode, 'ACTIVE');
    assert.equal(onSafeMode.mock.callCount(), 0);
  });

  it('enters SAFE with ws_disconnected once the grace elapses without a connect', () => {
    mock.timers.enable({ apis: ['Date'] });
    const monitor = createHealthMonitor('test', createTestConfig({ wsConnectGraceMs: 30000 }));
    mock.timers.tick(31000);
    const state = monitor.checkHealth();
    assert.equal(state.mode, 'SAFE');
    assert.ok(state.reason.includes('ws_disconnected'));
  });

  it('trips immediately on a drop after the feed has connected', () => {
    mock.timers.enable({ apis: ['Date'] });
    const monitor = createHealthMonitor('test', createTestConfig({ wsConnectGraceMs: 30000 }));
    monitor.recordWsStatus(true);
    monitor.recordWsStatus(false);
    assert.equal(monitor.getState().mode, 'SAFE');
  });

  it('does not re-grant grace after a connect then disconnect during checkHealth', () => {
    mock.timers.enable({ apis: ['Date'] });
    const monitor = createHealthMonitor('test', createTestConfig({ wsConnectGraceMs: 30000, safeRecoveryMs: 0 }));
    monitor.recordWsStatus(true);
    monitor.getState().healthChecks.wsConnected = false;
    assert.ok(monitor.checkHealth().reason.includes('ws_disconnected'));
  });

  it('a restart-style boot (tick before feed connects) never calls onSafeMode', () => {
    mock.timers.enable({ apis: ['Date'] });
    const onSafeMode = mock.fn();
    const monitor = createHealthMonitor('test', createTestConfig(), { onSafeMode });
    mock.timers.tick(300); // first updateMetrics tick lands before the feed connects
    monitor.checkHealth();
    mock.timers.tick(400);
    monitor.recordWsStatus(true);
    monitor.checkHealth();
    assert.equal(onSafeMode.mock.callCount(), 0);
    assert.equal(monitor.getState().mode, 'ACTIVE');
  });
});

// ============================================================================
// Latency sample expiry (issue #2994)
// ============================================================================
describe('REST latency sample expiry', () => {
  it('recovers from high_latency once the samples age out, with no further REST calls', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const monitor = createHealthMonitor('test', createTestConfig({ maxLatencyMs: 100, safeRecoveryMs: 1000 }));
    monitor.recordWsStatus(true);
    monitor.recordRestLatency(200);
    assert.equal(monitor.checkHealth({ openOrderCount: 0 }).mode, 'SAFE');

    t.mock.timers.tick(5 * 60 * 1000);
    assert.equal(monitor.checkHealth({ openOrderCount: 0 }).healthChecks.avgLatencyMs, 0);
    t.mock.timers.tick(1000);
    assert.equal(monitor.checkHealth({ openOrderCount: 0 }).mode, 'ACTIVE');
  });

  it('averages only the samples still inside the window', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const monitor = createHealthMonitor('test', createTestConfig());
    monitor.recordRestLatency(9000);
    t.mock.timers.tick(5 * 60 * 1000);
    monitor.recordRestLatency(100);
    assert.equal(monitor.getState().healthChecks.avgLatencyMs, 100);
  });
});

describe('instrumentAdapterForHealth — cancelOrders and getOrders instrumentation', () => {
  it('records latency, latches AUTH_DENIED on 401/403, and clears AUTH_DENIED on success', async () => {
    const monitor = createHealthMonitor('coinbase', createTestConfig());
    monitor.recordWsStatus(true);
    let failCancelAuth = true;
    let failGetOrdersAuth = true;
    const rawAdapter = {
      cancelOrders: async (orderIds) => {
        if (failCancelAuth) {
          throw Object.assign(new Error('Coinbase API 401: Unauthorized'), { status: 401 });
        }
        return orderIds.map((orderId) => ({ orderId, success: true }));
      },
      getOrders: async (orderIds) => {
        if (failGetOrdersAuth) {
          throw Object.assign(new Error('Coinbase API 403: Forbidden'), { status: 403 });
        }
        return orderIds.map((orderId) => ({ orderId, status: 'CANCELLED', filledSize: 0 }));
      },
    };
    const wrapped = instrumentAdapterForHealth(rawAdapter, monitor);

    await assert.rejects(() => wrapped.cancelOrders(['ord-1', 'ord-2']), { status: 401 });
    assert.equal(monitor.getState().mode, 'AUTH_DENIED', 'auth denial on cancelOrders must latch AUTH_DENIED');

    failCancelAuth = false;
    const res = await wrapped.cancelOrders(['ord-1', 'ord-2']);
    assert.deepEqual(res, [{ orderId: 'ord-1', success: true }, { orderId: 'ord-2', success: true }]);
    assert.equal(monitor.getState().mode, 'ACTIVE', 'authenticated cancelOrders success must clear AUTH_DENIED');

    await assert.rejects(() => wrapped.getOrders(['ord-1', 'ord-2']), { status: 403 });
    assert.equal(monitor.getState().mode, 'AUTH_DENIED', 'auth denial on getOrders must latch AUTH_DENIED');

    failGetOrdersAuth = false;
    const orders = await wrapped.getOrders(['ord-1', 'ord-2']);
    assert.equal(orders.length, 2);
    assert.equal(monitor.getState().mode, 'ACTIVE', 'authenticated getOrders success must clear AUTH_DENIED');
  });
});
