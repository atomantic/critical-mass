// @ts-check
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, mock, afterEach, after } = require('node:test');
const { createIsolatedDataDir } = require('./test-data-dir');
const { useVirtualClock } = require('./virtual-clock');

// Placement intents are persisted per fund. Without this root the BTC-USDC
// executors below read and rewrite the live fund's placement-intents.json.
const isolatedData = createIsolatedDataDir('cm-order-executor-test');
after(() => isolatedData.cleanup());
const assert = require('node:assert/strict');

const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { createHealthMonitor, instrumentAdapterForHealth } = require('../src/engine/health-monitor');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Minimal config and adapter scaffolding. Only the surface area exercised
// by these tests is filled in; everything else defaults harmlessly.
const baseConfig = () => ({
  orderStaleMs: 60_000,
  entryOffsetBps: 10,
});

/**
 * Build an adapter whose getOrder() returns the supplied status. Other
 * methods are stubs that throw to flag accidental real-API calls.
 */
const makeAdapter = (getOrderResult) => ({
  getOrder: async () => getOrderResult,
  cancelOrder: async () => { throw new Error('cancelOrder should not be called'); },
  placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
  placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
  getOrderFills: async () => [],
});

describe('partial fill callback ownership', () => {
  it('retries an unchanged partial after incomplete booking or a callback failure', async () => {
    for (const failure of ['incomplete', 'rejection', 'throw']) {
      let calls = 0;
      const adapter = makeAdapter({ status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01 });
      const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
        onFillDetected: () => {
          if (++calls > 1) return;
          if (failure === 'incomplete') return Promise.resolve(false);
          if (failure === 'rejection') return Promise.reject(new Error('booking failed'));
          throw new Error('booking failed');
        },
      });
      exec.restorePendingOrder('partial-retry', { type: 'entry', placedAt: Date.now() });
      try {
        await exec.checkPendingOrderFills();
        await new Promise(setImmediate); // Flush the asynchronous callback outcome.
        await exec.checkPendingOrderFills();
        await new Promise(setImmediate);
        await exec.checkPendingOrderFills();
        assert.equal(calls, 2, `${failure}: retry once, then keep a successful unchanged partial deduplicated`);
      } finally {
        exec.clearTimers();
      }
    }
  });

  it('does not let an older failed booking clear a newer successful partial detection', async () => {
    const { promise: olderBooking, reject: rejectOlder } = Promise.withResolvers();
    let calls = 0;
    let status = { status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01 };
    const adapter = { getOrder: async () => status };
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
      onFillDetected: () => ++calls === 1 ? olderBooking : Promise.resolve(),
    });
    exec.restorePendingOrder('partial-overlap', { type: 'entry', placedAt: Date.now() });
    try {
      await exec.checkPendingOrderFills();
      status = { ...status, filledSize: 0.02 };
      await exec.checkPendingOrderFills();
      rejectOlder(new Error('older booking failed'));
      await new Promise(setImmediate);
      await exec.checkPendingOrderFills();
      assert.equal(calls, 2, 'the newer cumulative detection remains deduplicated');
    } finally {
      exec.clearTimers();
    }
  });

  it('preserves known execution size when an incomplete partial is followed by an under-reporting cancel', async () => {
    let status = { status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01 };
    const fills = [];
    const cancellations = [];
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture({ getOrder: async () => status }), 'BTC-USDC', {
      onFillDetected: (_id, fill) => { fills.push(fill); return Promise.resolve(false); },
      onEntryCancelled: (_id, info) => cancellations.push(info),
    });
    exec.restorePendingOrder('partial-cancel', { type: 'entry', placedAt: Date.now() });
    try {
      await exec.checkPendingOrderFills();
      await new Promise(setImmediate);
      status = { ...status, filledSize: 0.005 };
      await exec.checkPendingOrderFills();
      assert.equal(fills.length, 1, 'a stale partial must not lower the known cumulative size');
      status = { status: 'CANCELLED', side: 'BUY', filledSize: 0 };
      await exec.checkPendingOrderFills();
      await new Promise(setImmediate);
      assert.deepEqual(cancellations, [{ filledSize: 0.01 }], 'persisted tracking must retain the known partial');
      assert.equal(fills.length, 2, 'terminal booking must still run');
      assert.equal(fills[1].filledSize, 0.01, 'terminal booking uses known execution evidence');
      assert.equal(exec.getPendingCounts().total, 0);
    } finally {
      exec.clearTimers();
    }
  });
});

describe('checkPendingOrderFills — CANCELLED with partial fills', () => {
  it('does not leak an unhandled rejection when onFillDetected throws', async () => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.05, completionPercentage: 50, side: 'SELL' });
      const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
        onFillDetected: () => Promise.reject(new Error('boom')),
      });
      exec.restorePendingOrder('order-throw', {
        type: 'body_tp', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now(),
      });
      const result = await exec.checkPendingOrderFills();
      assert.equal(result.cancelled, 1);
      await new Promise(r => setTimeout(r, 20));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('routes partial fills through onFillDetected before clearing', async () => {
    // Models the leak pattern: a TP order cancels (externally or via Gemini
    // heartbeat timeout) with some of its size already filled. Without the
    // catch-up call, those fills are silently dropped from the ledger.
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.05, completionPercentage: 50, side: 'SELL' });
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-abc', {
      type: 'body_tp',
      price: 2400,
      size: 0.1,
      sizeUsdc: 240,
      placedAt: Date.now(),
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].orderId, 'order-abc');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.05);
    assert.ok(captured[0].status.placedAt > 0, 'placedAt should be propagated');
  });

  it('reports polled>0 when a status round-trip succeeds, and polled=0 when getOrder fails (issue #110 M6)', async () => {
    // The engine gates healthMonitor.recordOrderUpdate() on result.polled so a
    // dead order-status REST path can't masquerade as a live order feed.
    const okAdapter = makeAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'SELL' });
    const okExec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(okAdapter), 'ETH-USD', {});
    okExec.restorePendingOrder('o1', { type: 'body_tp', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now() });
    const okResult = await okExec.checkPendingOrderFills();
    assert.equal(okResult.polled, 1, 'a successful getOrder counts as a poll');

    // getOrder rejects → swallowed to null → no successful poll → polled=0
    const deadAdapter = {
      getOrder: async () => { throw new Error('REST down'); },
      cancelOrder: async () => { throw new Error('nope'); },
      placeLimitBuy: async () => { throw new Error('nope'); },
      placeLimitSell: async () => { throw new Error('nope'); },
      getOrderFills: async () => [],
    };
    const deadExec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(deadAdapter), 'ETH-USD', {});
    deadExec.restorePendingOrder('o2', { type: 'body_tp', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now() });
    const deadResult = await deadExec.checkPendingOrderFills();
    assert.equal(deadResult.polled, 0, 'a fully-failing order feed must report zero successful polls');

    // No pending orders → zero round-trips → polled=0
    const emptyExec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(okAdapter), 'ETH-USD', {});
    const emptyResult = await emptyExec.checkPendingOrderFills();
    assert.equal(emptyResult.polled, 0, 'no pending orders means no liveness signal');
  });

  it('skips onFillDetected when filledSize is zero', async () => {
    // Cancellation with no fills is the common case — clean cancel, no
    // ledger work needed. Don't fire onFillDetected to avoid spurious
    // processing.
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0, completionPercentage: 0, side: 'SELL' });
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-empty', {
      type: 'body_tp',
      price: 2400,
      size: 0.1,
      sizeUsdc: 240,
      placedAt: Date.now(),
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 0);
  });

  it('uses partialFillTracker high-water mark when status filledSize is missing', async () => {
    // Some adapters can transition straight from PARTIALLY_FILLED to CANCELLED
    // and the cancel-status response may not carry the cumulative filledSize.
    // The executor's partialFillTracker has the last-known size from a prior
    // PARTIALLY_FILLED poll — use it as the fallback so partials aren't lost.
    const captured = [];
    let callCount = 0;
    const adapter = {
      getOrder: async () => {
        callCount++;
        // First poll: partial. Second poll: cancelled with no filledSize.
        return callCount === 1
          ? { status: 'PARTIALLY_FILLED', filledSize: 0.03, completionPercentage: 30, side: 'SELL' }
          : { status: 'CANCELLED', filledSize: 0, completionPercentage: 0, side: 'SELL' };
      },
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-tracker', {
      type: 'body_tp',
      price: 2400,
      size: 0.1,
      sizeUsdc: 240,
      placedAt: Date.now(),
    });

    await exec.checkPendingOrderFills(); // first poll → partial, sets tracker
    assert.equal(captured.length, 1, 'first poll fires partial-fill callback');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.03);

    await exec.checkPendingOrderFills(); // second poll → cancelled, should catch up using tracker
    assert.equal(captured.length, 2, 'second poll fires catch-up partial-fill callback');
    assert.equal(captured[1].status.isPartialFill, true);
    assert.equal(captured[1].status.filledSize, 0.03, 'falls back to tracker value');
  });

  // The two tests below used to exercise this exact routing (handleCancelledOrder)
  // through the now-deleted refreshStaleOrders sweep, using a stale 'entry'/BUY
  // order instead of a 'body_tp'/SELL one. handleCancelledOrder is shared code —
  // checkPendingOrderFills is now the only production path that reaches it for an
  // externally-cancelled order — so they are ported here rather than dropped
  // (issue #678 Fix step 2: preserve the partial-fill routing behavior on the live
  // polling path).
  it('routes partial fills through onFillDetected before clearing (entry/BUY order)', async () => {
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.04, completionPercentage: 40, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-stale', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now() - 10 * 60_000,
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].orderId, 'order-stale');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.04);
  });

  it('skips onFillDetected when filledSize is zero (entry/BUY order)', async () => {
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-clean', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now() - 10 * 60_000,
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 0);
  });

  it('treats EXPIRED the same as CANCELLED (issue #673 follow-up, codex review)', async () => {
    // checkPendingOrderFills used to match only the literal 'CANCELLED'
    // string, not shared-utils' full CANCELLED/CANCELED/EXPIRED/FAILED set
    // (isCancelledStatus) that the rest of the codebase already treats as
    // terminal-off-book. Gemini normalizes any off-book, not-explicitly-
    // cancelled order to EXPIRED — an order restored into tracking via
    // restorePendingOrder() (e.g. regime-engine.js's reconcile orphan sweep
    // re-arming a failed catch-up) would come back EXPIRED and never be
    // revisited by this loop, since none of the three branches matched.
    const captured = [];
    const adapter = makeAdapter({ status: 'EXPIRED', filledSize: 0.02, completionPercentage: 20, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-expired', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now(),
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1, 'EXPIRED must count as a cancel, same as CANCELLED');
    assert.equal(captured.length, 1, 'the partial fill on an EXPIRED order must still be routed through onFillDetected');
    assert.equal(captured[0].status.filledSize, 0.02);
    assert.equal(exec.getPendingCounts().entries, 0, 'the order must be dropped from tracking, not left polled forever');
  });

  it('passes filledSize to onEntryCancelled so a consumer can defer purging a fill-bearing cancel (issue #673 follow-up, codex review)', async () => {
    // regime-engine.js's onEntryCancelled handler must be able to tell a
    // genuinely empty cancel (safe to purge its saved bookkeeping
    // immediately) apart from one that is about to be routed through
    // onFillDetected (whose outcome — success or an exhausted #679 retry —
    // isn't known yet). Purging eagerly for the latter would orphan a real
    // fill with nothing left to rediscover it.
    const entryCancelledCalls = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.03, completionPercentage: 30, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: () => {},
      onEntryCancelled: (orderId, info) => entryCancelledCalls.push({ orderId, filledSize: info?.filledSize }),
    });
    exec.restorePendingOrder('order-cancel-partial', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now(),
    });

    await exec.checkPendingOrderFills();

    assert.deepEqual(entryCancelledCalls, [{ orderId: 'order-cancel-partial', filledSize: 0.03 }]);
  });
});

describe('cancelAllEntries — refused-cancel fill handling (issue #209 A)', () => {
  const restoreEntry = (exec, orderId, placedAt = Date.now()) =>
    exec.restorePendingOrder(orderId, { type: 'entry', price: 2300, size: 0.1, sizeUsdc: 230, placedAt });

  it('routes a fill through onFillDetected and does NOT count a refused cancel as cancelled', async () => {
    // Exchange refuses the cancel (resolves {success:false}) because the order
    // already filled. Without inspecting result.value.success the old code
    // counted this as cancelled and dropped tracking, so the polling backstop
    // never saw the fill (invisible asset on Gemini).
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'FILLED', completionPercentage: 100, filledSize: 0.1, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreEntry(exec, 'entry-filled');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0, 'a filled order is not a cancel');
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected');
    assert.equal(captured[0].orderId, 'entry-filled');
    assert.ok(captured[0].status.placedAt > 0, 'placedAt propagated for fill-time');
    assert.equal(exec.getPendingCounts().entries, 0, 'order dropped from tracking after fill routed');
  });

  it('keeps a still-OPEN order tracked when the cancel is refused (does not silently delete)', async () => {
    // Refused cancel but the order is still live on the exchange. The old code
    // deleted it anyway; now we keep it so checkPendingOrderFills can still
    // catch a later fill.
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'OPEN', completionPercentage: 0, filledSize: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreEntry(exec, 'entry-open');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0);
    assert.equal(captured.length, 0);
    assert.equal(exec.getPendingCounts().entries, 1, 'still-open order remains tracked for the polling backstop');
  });

  it('routes partial fills when a refused cancel resolves to EXPIRED, and counts it cancelled', async () => {
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'EXPIRED', completionPercentage: 20, filledSize: 0.02, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreEntry(exec, 'entry-partial');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 1, 'a genuine CANCELLED counts as cancelled');
    assert.equal(captured.length, 1, 'partial fill routed before dropping tracking');
    assert.equal(captured[0].status.filledSize, 0.02);
    assert.equal(captured[0].status.isPartialFill, true);
    assert.deepEqual(entryCancelled, ['entry-partial'], 'entry-cancel callback fires');
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  for (const observed of ['OPEN', 'PENDING_CANCEL', null, 'lookup error']) {
    it(`keeps an acknowledged cancel tracked after ${observed} and books its eventual fill`, async () => {
      let settled = false;
      const captured = [];
      const adapter = {
        cancelOrder: async () => ({ success: true }),
        getOrder: async () => {
          if (settled) return { status: 'EXPIRED', side: 'BUY', filledSize: 0.02 };
          if (observed === 'lookup error') throw new Error('temporary outage');
          return observed ? { status: observed, filledSize: 0 } : null;
        },
      };
      const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
        onFillDetected: (id, status) => captured.push([id, status.filledSize]),
      });
      restoreEntry(exec, 'eventual-cancel');
      assert.equal(await exec.cancelAllEntries(), 0);
      assert.equal(exec.getPendingCounts().entries, 1);
      settled = true;
      await exec.checkPendingOrderFills();
      assert.deepEqual(captured, [['eventual-cancel', 0.02]]);
      assert.equal(exec.getPendingCounts().entries, 0);
      exec.clearTimers();
    });
  }

  for (const route of ['poll', 'refused cancel']) {
    it(`contains a rejected full-fill callback and processes the next order during ${route}`, async () => {
      const handled = [];
      const adapter = {
        cancelOrder: async () => ({ success: false }),
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.1, side: 'BUY' }),
      };
      const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
        onFillDetected: async (id) => {
          await new Promise(setImmediate);
          if (id === 'first') throw new Error('failed booking');
          handled.push(id);
        },
      });
      restoreEntry(exec, 'first');
      restoreEntry(exec, 'second');
      if (route === 'poll') await exec.checkPendingOrderFills();
      else await exec.cancelAllEntries();
      assert.deepEqual(handled, ['second']);
      exec.clearTimers();
    });
  }

  it('routes a partial fill through onFillDetected when a SUCCESSFUL cancel carries a fill (issue #674 Fix step 1 / PR #712 follow-up)', async () => {
    // The exchange acknowledges the cancel ({success:true}) — the `!refused`
    // path — but a rung partially filled in the race window right before the
    // cancel took. No adapter's cancelOrder response carries filledSize, so
    // this can only be discovered via a follow-up getOrder call; the old code
    // never made one and just deleted the order, silently losing the fill.
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 9.2, averageFilledPrice: 2300, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreEntry(exec, 'entry-success-partial');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 1, 'a successful cancel with a partial fill still counts as cancelled');
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected exactly once');
    assert.equal(captured[0].orderId, 'entry-success-partial');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.004);
    assert.deepEqual(entryCancelled, ['entry-success-partial'], 'entry-cancel callback fires via the shared handler');
    assert.equal(exec.getPendingCounts().entries, 0, 'order dropped from tracking after the fill was routed');
  });

  it('routes a fill through onFillDetected when a SUCCESSFUL cancel is followed by a FILLED getOrder (rare eventual-consistency full fill)', async () => {
    // The exchange acks the cancel as successful, but a subsequent getOrder
    // check reports the order fully FILLED (eventual-consistency race). This
    // must be counted as a fill, not mislabeled "cancelled with a partial".
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => ({ status: 'FILLED', completionPercentage: 100, filledSize: 0.1, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreEntry(exec, 'entry-success-full');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0, 'a full fill discovered after a successful cancel ack is not a cancel');
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected');
    assert.equal(captured[0].orderId, 'entry-success-full');
    assert.equal(captured[0].status.status, 'FILLED');
    assert.equal(captured[0].status.filledSize, 0.1);
    assert.equal(captured[0].status.isPartialFill, undefined, 'a full fill is not flagged as partial');
    assert.deepEqual(entryCancelled, [], 'onEntryCancelled must NOT fire for a genuine fill');
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  it('falls back to the partialFillTracker high-water mark when a SUCCESSFUL cancel\'s getOrder response omits filledSize (issue #674 self-review finding)', async () => {
    // Gemini can jump PARTIALLY_FILLED -> CANCELLED with the cancel-status
    // response omitting the cumulative filledSize (documented elsewhere in
    // this file for safeCancelOrder/handleCancelledOrder). The `!refused`
    // branch must route through handleCancelledOrder itself (not gate on
    // cancelledStatus.filledSize up front) so its existing partialFillTracker
    // fallback still applies here too.
    let phase = 'seed';
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => phase === 'seed'
        ? { status: 'PARTIALLY_FILLED', filledSize: 0.006, completionPercentage: 60, side: 'BUY' }
        : { status: 'CANCELLED', filledSize: 0, side: 'BUY' },
    };
    const captured = [];
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });

    // Seed partialFillTracker via a partial-fill poll.
    restoreEntry(exec, 'entry-tracker-fallback');
    await exec.checkPendingOrderFills();
    assert.equal(captured.length, 1, 'seed poll fires the partial-fill callback');

    // Re-track the same order and cancel it successfully; the terminal
    // getOrder response reports filledSize 0, but the tracker still has 0.006.
    restoreEntry(exec, 'entry-tracker-fallback');
    phase = 'verify';
    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 1);
    assert.equal(captured.length, 2, 'the tracked high-water mark is routed through onFillDetected on cancel');
    assert.equal(captured[1].status.filledSize, 0.006, 'falls back to the tracked value, not the terminal response\'s 0');
    assert.equal(captured[1].status.isPartialFill, true);
  });

  it('handles a thrown cancel by checking the order rather than blindly deleting', async () => {
    // A rejected cancel promise where the order turns out to have filled must
    // still route the fill.
    const captured = [];
    const adapter = {
      cancelOrder: async () => { throw new Error('network blip'); },
      getOrder: async () => ({ status: 'FILLED', completionPercentage: 100, filledSize: 0.1, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreEntry(exec, 'entry-threw');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].orderId, 'entry-threw');
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  it('cancels only reactive entries — ladder rungs and TPs stay resting and tracked (issue #1028)', async () => {
    // The flash-move sweep reuses this primitive; the ladder exemption and
    // TP safety depend on its type filter.
    const cancelledIds = [];
    const adapter = {
      cancelOrder: async (orderId) => { cancelledIds.push(orderId); return { success: true }; },
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    const placedAt = Date.now();
    exec.restorePendingOrder('e-1', { type: 'entry', price: 100, size: 1, sizeUsdc: 100, placedAt });
    exec.restorePendingOrder('l-1', { type: 'ladder_entry', price: 99, size: 1, sizeUsdc: 99, placedAt });
    exec.restorePendingOrder('tp-1', { type: 'body_tp', price: 110, size: 1, sizeUsdc: 110, placedAt });

    assert.equal(await exec.cancelAllEntries(), 1);
    assert.deepEqual(cancelledIds, ['e-1']);
    assert.deepEqual(exec.getPendingOrdersList().map(o => o.orderId).sort(), ['l-1', 'tp-1']);
  });
});

describe('cancelAllEntries — a caller that needs the cancel confirmed', () => {
  /**
   * Bids whose cancel is acknowledged at once but still reads OPEN.
   * @param {import('node:test').TestContext} t
   * @param {{showsAfterMs?: number, bids?: number, shows?: Record<string, any>}} [options]
   */
  const setup = (t, { showsAfterMs = Infinity, bids = 1, shows = { status: 'CANCELLED', filledSize: 0 } } = {}) => {
    const clock = useVirtualClock(t);
    const startedAt = clock.now();
    const cancels = [];
    const fills = [];
    const cancelledEntries = [];
    let lookups = 0;
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture({
      cancelOrder: async (id) => { cancels.push(id); return { success: true }; },
      getOrder: async () => {
        lookups++;
        return { side: 'BUY', ...(clock.now() - startedAt >= showsAfterMs ? shows : { status: 'OPEN', filledSize: 0 }) };
      },
    }), 'ETH-USD', {
      onFillDetected: (id, status) => { fills.push([id, status.filledSize]); },
      onEntryCancelled: (id, info) => { cancelledEntries.push([id, info.filledSize]); },
    });
    t.after(() => exec.clearTimers());
    for (let i = 1; i <= bids; i++) exec.restorePendingOrder(`bid-${i}`, { type: 'entry', price: 2300, size: 0.1, sizeUsdc: 230, placedAt: clock.now() });
    return { clock, exec, cancels, fills, cancelledEntries, lookups: () => lookups, waited: () => clock.now() - startedAt };
  };

  it('reads the status once and does not wait for any other caller', async (t) => {
    const { exec, lookups, waited } = setup(t, { showsAfterMs: 300 });
    assert.equal(await exec.cancelAllEntries(), 0); // the clock stands still, so a wait would never end
    assert.equal(lookups(), 1);
    assert.equal(waited(), 0);
    assert.equal(exec.getPendingCounts().entries, 1);
  });

  for (const showsAfterMs of [300, 3000]) {
    it(`waits for a cancel that shows after ${showsAfterMs} ms`, async (t) => {
      const { clock, exec, cancels, cancelledEntries, waited } = setup(t, { showsAfterMs });
      assert.equal(await clock.run(exec.cancelAllEntries({ confirmWhile: () => true })), 1);
      assert.ok(waited() < showsAfterMs + 600, `waited ${waited()} ms`);
      assert.deepEqual(cancels, ['bid-1'], 'the cancel is not sent again');
      assert.deepEqual(cancelledEntries, [['bid-1', 0]]);
      assert.equal(exec.getPendingCounts().entries, 0);
    });
  }

  it('gives up after about 5 seconds in all, however many bids rest', async (t) => {
    const { clock, exec, waited } = setup(t, { bids: 3 });
    assert.equal(await clock.run(exec.cancelAllEntries({ confirmWhile: () => true })), 0);
    assert.ok(waited() >= 4500 && waited() <= 5600, `waited ${waited()} ms`);
    assert.equal(exec.getPendingCounts().entries, 3, 'still tracked for the polling backstop');
  });

  it('ends the wait as soon as the caller no longer needs it', async (t) => {
    const { clock, exec, waited } = setup(t);
    assert.equal(await clock.run(exec.cancelAllEntries({ confirmWhile: () => waited() < 1000 })), 0);
    assert.ok(waited() >= 1000 && waited() < 1600, `waited ${waited()} ms`);
  });

  it('ends the wait when the bid is settled elsewhere while its status still reads open', async (t) => {
    const { clock, exec, cancelledEntries, waited } = setup(t);
    const cancelling = exec.cancelAllEntries({ confirmWhile: () => true });
    await clock.advance(1100);
    exec.handleOrderCancel('bid-1'); // what the engine does once the WebSocket reports the cancel
    assert.equal(await clock.run(cancelling), 0);
    assert.ok(waited() < 1600, `waited ${waited()} ms`);
    assert.deepEqual(cancelledEntries, [], 'and leaves it to whoever settled it');
  });

  for (const [name, shows, settled] of /** @type {[string, Record<string, any>, any[]][]} */ ([
    ['a fill', { status: 'FILLED', filledSize: 0.1 }, []],
    ['a part fill', { status: 'CANCELLED', filledSize: 0.04 }, [['bid-1', 0.04]]],
  ])) {
    it(`books ${name} found during the wait once, also when the regular poll finds it first`, async (t) => {
      const { clock, exec, fills, cancelledEntries, waited } = setup(t, { showsAfterMs: 1100, shows });
      const cancelling = exec.cancelAllEntries({ confirmWhile: () => true });
      await clock.advance(1200); // between two checks of the wait
      await exec.checkPendingOrderFills();
      assert.equal(fills.length, 1, 'the poll booked it');
      await clock.run(cancelling);
      assert.deepEqual(fills, [['bid-1', shows.filledSize]]);
      assert.deepEqual(cancelledEntries, settled);
      assert.ok(waited() < 1600, 'and stops waiting for a bid that is settled');
      assert.equal(exec.getPendingCounts().entries, 0);
    });

    it(`books ${name} it finds itself once`, async (t) => {
      const { clock, exec, fills, cancelledEntries, waited } = setup(t, { showsAfterMs: 1000, shows });
      await clock.run(exec.cancelAllEntries({ confirmWhile: () => true }));
      assert.ok(waited() < 1600, `waited ${waited()} ms`);
      await exec.checkPendingOrderFills();
      assert.deepEqual(fills, [['bid-1', shows.filledSize]]);
      assert.deepEqual(cancelledEntries, settled);
    });
  }
});

describe('getPendingCounts — ladder_entry visibility (issue #107 M5)', () => {
  const adapter = makeAdapter({ status: 'OPEN' });

  it('counts ladder_entry orders separately from entry orders', () => {
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    exec.restorePendingOrder('e-1', { type: 'entry', price: 100, size: 1, sizeUsdc: 100, placedAt: Date.now() });
    exec.restorePendingOrder('l-1', { type: 'ladder_entry', price: 99, size: 1, sizeUsdc: 99, placedAt: Date.now() });
    exec.restorePendingOrder('l-2', { type: 'ladder_entry', price: 98, size: 1, sizeUsdc: 98, placedAt: Date.now() });
    exec.restorePendingOrder('tp-1', { type: 'body_tp', price: 110, size: 1, sizeUsdc: 110, placedAt: Date.now() });

    const counts = exec.getPendingCounts();
    assert.equal(counts.entries, 1);
    assert.equal(counts.ladderEntries, 2, 'ladder rungs must be counted so reactive entries can detect them');
    assert.equal(counts.bodies, 1);
    assert.equal(counts.total, 4);
  });

  it('reports zero ladderEntries when only reactive entries rest', () => {
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    exec.restorePendingOrder('e-1', { type: 'entry', price: 100, size: 1, sizeUsdc: 100, placedAt: Date.now() });
    const counts = exec.getPendingCounts();
    assert.equal(counts.entries, 1);
    assert.equal(counts.ladderEntries, 0);
  });
});

describe('safeCancelOrder — surfaces cancelled-with-partials filledSize (issue #227)', () => {
  // safeCancelOrder is exercised here via cancelBodyTpOrder.
  // The `cancelOrder` returns {success:false} + `getOrder` reporting a terminal
  // CANCELLED status takes the fast reject-path branch (no poll timers).
  const makeCancelAdapter = (getOrderResult) => ({
    cancelOrder: async () => ({ success: false }),
    getOrder: async () => getOrderResult,
    placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
    placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
    getOrderFills: async () => [],
  });

  it('cancelBodyTpOrder surfaces the partial sold qty on a cancelled-with-partials TP', async () => {
    const adapter = makeCancelAdapter({ status: 'CANCELLED', filledSize: 0.003, side: 'SELL' });
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    exec.restoreBodyTpOrder('body-1', 'tp-1', 0.01, 51000);

    const result = await exec.cancelBodyTpOrder('body-1', 'tp-1');

    assert.equal(result.cancelled, true, 'a partially-filled-then-cancelled order still reports cancelled');
    assert.equal(result.filled, false);
    assert.equal(result.filledSize, 0.003, 'the sold quantity is surfaced directly');
  });

  for (const [status, expected] of [
    ['CANCELLED', { cancelled: true, filled: false, filledSize: 0.003, filledValue: 153, averageFilledPrice: 51000, totalFees: 0.02 }],
    ['FILLED', { cancelled: false, filled: true, filledSize: 0.003 }],
    ['OPEN', { cancelled: false, filled: false, filledSize: 0 }],
  ]) {
    it(`preserves the exact ${status} result and body-specific tracking`, async (t) => {
      // OPEN is refused, never settles and exhausts safeCancelOrder's 1s retry sleeps: run them virtually.
      const clock = useVirtualClock(t);
      const captured = [];
      const adapter = makeCancelAdapter({ status, filledSize: 0.003, filledValue: 153, averageFilledPrice: 51000, totalFees: 0.02, side: 'SELL' });
      const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
        onFillDetected: (id) => captured.push(id),
      });
      exec.restoreBodyTpOrder('body-shape', 'tp-shape', 0.01, 51000);
      assert.deepEqual(await clock.run(exec.cancelBodyTpOrder('body-shape')), expected);
      assert.equal(exec.isBodyTpOrder('tp-shape'), status === 'OPEN');
      assert.equal(exec.getPendingOrdersList().some(o => o.orderId === 'tp-shape'), status !== 'CANCELLED');
      if (status !== 'OPEN') {
        assert.deepEqual(await clock.run(exec.cancelBodyTpOrder('body-shape')), { cancelled: true, filled: false, filledSize: 0 });
        await exec.checkPendingOrderFills();
        assert.deepEqual(captured, status === 'FILLED' ? ['tp-shape'] : []);
      }
    });
  }

  it('cancelBodyTpOrder reports filledSize 0 on a clean cancel (guard is specific)', async () => {
    const adapter = makeCancelAdapter({ status: 'CANCELLED', filledSize: 0, side: 'SELL' });
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    exec.restoreBodyTpOrder('body-2', 'tp-2', 0.01, 51000);

    const result = await exec.cancelBodyTpOrder('body-2', 'tp-2');

    assert.equal(result.cancelled, true);
    assert.equal(result.filledSize, 0, 'a clean cancel surfaces no partial');
  });

  it('keeps a polled attached partial visible to a cancel that outlives body tracking', async () => {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    /** @type {import('./helpers/exchange-adapter-fixture').OrderEvidence} */
    let status = { status: 'PARTIALLY_FILLED', filledSize: 0.004, side: 'sell' };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture({
      cancelOrder: () => { started.resolve(undefined); return finish.promise; },
      getOrder: async () => status,
    }), 'ETH-USD', { isAttachedBodyTp: () => true });
    exec.restoreBodyTpOrder('body', 'tp', 0.02, 2400);
    const cancel = exec.cancelBodyTpOrder('body', 'tp');
    await started.promise;
    await exec.checkPendingOrderFills();
    assert.equal(exec.getPendingOrdersList()[0].filledSize, 0.004);
    exec.removeBodyTracking('tp');
    status = { status: 'CANCELLED', side: 'sell' };
    finish.resolve({ success: false });
    assert.equal((await cancel).filledSize, 0.004);
  });

  it('retries a deferred partial at the same size when the TP detaches', async () => {
    let attached = true;
    const fills = [];
    const status = { status: 'PARTIALLY_FILLED', filledSize: 0.004, side: 'sell' };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture({ getOrder: async () => status }), 'ETH-USD', {
      isAttachedBodyTp: () => attached,
      onFillDetected: (id, fill) => fills.push([id, fill.filledSize]),
    });
    exec.restoreBodyTpOrder('body', 'tp', 0.02, 2400);
    await exec.checkPendingOrderFills();
    assert.deepEqual(fills, []);
    attached = false;
    await exec.checkPendingOrderFills();
    await exec.checkPendingOrderFills();
    assert.deepEqual(fills, [['tp', 0.004]]);
  });

  it('cancelBodyTpOrder falls back to the partialFillTracker high-water mark', async () => {
    // Gemini can jump PARTIALLY_FILLED → CANCELLED with the cancel-status
    // response omitting the cumulative filledSize. A prior fill-check poll set
    // the tracker; safeCancelOrder must fall back to it.
    let call = 0;
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => {
        call++;
        // First call: the fill-check poll observes a partial (seeds the tracker).
        // Second call: the cancel's status read reports CANCELLED with no size.
        return call === 1
          ? { status: 'PARTIALLY_FILLED', filledSize: 0.004, completionPercentage: 40, side: 'SELL' }
          : { status: 'CANCELLED', filledSize: 0, side: 'SELL' };
      },
      placeLimitBuy: async () => { throw new Error('nope'); },
      placeLimitSell: async () => { throw new Error('nope'); },
      getOrderFills: async () => [],
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {});
    exec.restoreBodyTpOrder('body-3', 'tp-3', 0.02, 2400);

    await exec.checkPendingOrderFills(); // seeds partialFillTracker via the partial poll
    const result = await exec.cancelBodyTpOrder('body-3', 'tp-3');

    assert.equal(result.cancelled, true);
    assert.equal(result.filledSize, 0.004, 'falls back to the tracked high-water mark when status omits it');
  });

  const withImmediateTimeouts = async (run) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    let running = true;
    const pump = (async () => {
      while (running) {
        mock.timers.tick(50);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    try {
      return await run();
    } finally {
      running = false;
      await pump;
      mock.timers.reset();
    }
  };

  for (const status of ['CANCELLED', 'canceled', 'EXPIRED', 'failed']) {
    for (const acknowledged of [false, true]) {
      it(`resolves ${status} after ${acknowledged ? 'an acknowledged' : 'a refused'} cancel`, async () => {
        await withImmediateTimeouts(async () => {
          let getOrderCalls = 0;
          let cancelCalls = 0;
          const adapter = {
            cancelOrder: async () => { cancelCalls++; return { success: acknowledged }; },
            getOrder: async () => {
              getOrderCalls++;
              return {
                status,
                filledSize: 0.003,
                filledValue: 153,
                averageFilledPrice: 51000,
                totalFees: 0.02,
                side: 'SELL',
              };
            },
          };
          const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
          exec.restoreBodyTpOrder('body-terminal', 'tp-terminal', 0.01, 51000);

          assert.deepEqual(await exec.cancelBodyTpOrder('body-terminal'), {
            cancelled: true,
            filled: false,
            filledSize: 0.003,
            filledValue: 153,
            averageFilledPrice: 51000,
            totalFees: 0.02,
          });
          assert.equal(exec.isBodyTpOrder('tp-terminal'), false);
          assert.equal(getOrderCalls, 1, 'terminal status should resolve on its first read');
          assert.equal(cancelCalls, 1, 'terminal status should avoid another cancel attempt');
        });
      });
    }
  }

  for (const status of ['CANCELED', 'EXPIRED', 'FAILED']) {
    for (const acknowledged of [false, true]) {
      it(`resolves zero-fill ${status} after ${acknowledged ? 'an acknowledged' : 'a refused'} cancel`, async () => {
        await withImmediateTimeouts(async () => {
          let getOrderCalls = 0;
          const adapter = {
            cancelOrder: async () => ({ success: acknowledged }),
            getOrder: async () => {
              getOrderCalls++;
              return { status, filledSize: 0, side: 'SELL' };
            },
          };
          const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
          exec.restoreBodyTpOrder('body-zero', 'tp-zero', 0.01, 51000);

          assert.deepEqual(await exec.cancelBodyTpOrder('body-zero'), {
            cancelled: true,
            filled: false,
            filledSize: 0,
            filledValue: 0,
            averageFilledPrice: 0,
            totalFees: undefined,
          });
          assert.equal(getOrderCalls, 1, 'terminal status should resolve on its first read');
        });
      });
    }
  }

  for (const acknowledged of [false, true]) {
    it(`keeps filled classification ahead of cancellation for ${acknowledged ? 'acknowledged' : 'refused'} cancels`, async () => {
      await withImmediateTimeouts(async () => {
        const adapter = {
          cancelOrder: async () => ({ success: acknowledged }),
          getOrder: async () => ({ status: 'EXPIRED', completionPercentage: 100, filledSize: 0.01, side: 'SELL' }),
        };
        const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
        exec.restoreBodyTpOrder('body-filled', 'tp-filled', 0.01, 51000);

        assert.deepEqual(await exec.cancelBodyTpOrder('body-filled'), {
          cancelled: false,
          filled: true,
          filledSize: 0.01,
        });
        assert.equal(exec.getPendingOrdersList().some(order => order.orderId === 'tp-filled'), true);
      });
    });
  }

  for (const acknowledged of [false, true]) {
    it(`retains tracking for unresolved status after ${acknowledged ? 'acknowledged' : 'refused'} cancel`, async () => {
      await withImmediateTimeouts(async () => {
        const adapter = {
          cancelOrder: async () => ({ success: acknowledged }),
          getOrder: async () => ({ status: 'PENDING_CANCEL', filledSize: 0, side: 'SELL' }),
        };
        const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
        exec.restoreBodyTpOrder('body-live', 'tp-live', 0.01, 51000);

        assert.deepEqual(await exec.cancelBodyTpOrder('body-live'), {
          cancelled: false,
          filled: false,
          filledSize: 0,
        });
        assert.equal(exec.isBodyTpOrder('tp-live'), true);
      });
    });
  }

  for (const statusResult of [
    { label: 'OPEN', value: { status: 'OPEN', filledSize: 0, side: 'SELL' } },
    { label: 'unknown', value: { status: 'MYSTERY', filledSize: 0, side: 'SELL' } },
    { label: 'missing', value: null },
    { label: 'failed read', error: new Error('status unavailable') },
  ]) {
    it(`keeps the order tracked after an acknowledged cancel with ${statusResult.label} status`, async () => {
      await withImmediateTimeouts(async () => {
        let getOrderCalls = 0;
        const adapter = {
          cancelOrder: async () => ({ success: true }),
          getOrder: async () => {
            getOrderCalls++;
            if (statusResult.error) throw statusResult.error;
            return statusResult.value;
          },
        };
        const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
        exec.restoreBodyTpOrder('body-unknown', 'tp-unknown', 0.01, 51000);

        assert.deepEqual(await exec.cancelBodyTpOrder('body-unknown'), {
          cancelled: false,
          filled: false,
          filledSize: 0,
        });
        assert.equal(getOrderCalls, 6, 'unresolved status should exhaust the bounded verification reads');
        assert.equal(exec.getPendingOrdersList().some(order => order.orderId === 'tp-unknown'), true);
      });
    });
  }

  it('agrees with polling when the same zero-fill EXPIRED order is already off-book', async () => {
    const status = { status: 'EXPIRED', filledSize: 0, completionPercentage: 0, side: 'SELL' };
    const cancelExec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture({
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => status,
    }), 'BTC-USDC', {});
    cancelExec.restoreBodyTpOrder('body-agreement', 'tp-agreement', 0.01, 51000);
    assert.deepEqual(await withImmediateTimeouts(() => cancelExec.cancelBodyTpOrder('body-agreement')), {
      cancelled: true,
      filled: false,
      filledSize: 0,
      filledValue: 0,
      averageFilledPrice: 0,
      totalFees: undefined,
    });

    const pollExec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture({ getOrder: async () => status }), 'BTC-USDC', {});
    pollExec.restorePendingOrder('tp-agreement', { type: 'body_tp', price: 51000, size: 0.01, sizeUsdc: 510, placedAt: Date.now() });
    const polled = await pollExec.checkPendingOrderFills();
    assert.equal(polled.cancelled, 1);
    assert.equal(pollExec.getPendingOrdersList().some(order => order.orderId === 'tp-agreement'), false);
  });
});

describe('order-executor placement paths — unknown-outcome reconciliation (issue #226 follow-up)', () => {
  // Coinbase throws this exact shape when a placement POST network-errors
  // after possibly reaching the exchange (src/adapters/coinbase/api.js).
  const unknownError = (clientOrderId) =>
    Object.assign(new Error('unknown order outcome'), { status: 'unknown', unknownOutcome: true, clientOrderId });

  const configFor = (over = {}) => ({
    entryOffsetBps: 10,
    entryMaxRetries: 3,
    orderStaleMs: 30000,

    maxOpenOrders: 20,
    ...over,
  });

  it('placeEntryBid adopts a reconciled order instead of retrying into a double-place', async (t) => {
    const clock = useVirtualClock(t); // placeEntryBid's fixed 750ms post-place verify delay
    let placeCalls = 0;
    const adapter = {
      placeLimitBuy: async () => { placeCalls++; throw unknownError('coid-entry-1'); },
      findOrderByClientOrderId: async () => ({ orderId: 'real-entry-1', status: 'OPEN' }),
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }), // immediate-cancel verify check
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const result = await clock.run(exec.placeEntryBid(1000, 100_000, 100_010));

    assert.equal(placeCalls, 1, 'must NOT re-place a possibly-executed entry bid');
    assert.equal(result.success, true);
    assert.equal(result.orderId, 'real-entry-1');
  });

  it('retries an expired empty bid with a fresh timer and settles its replacement on expiry', async (t) => {
    const clock = useVirtualClock(t);
    const cancelled = [];
    let placements = 0;
    let staleChecks = 0;
    let replacementExpired = false;
    const exec = createOrderExecutor('gemini', configFor(), exchangeAdapterFixture({
      placeLimitBuy: async () => ({ success: true, orderId: `bid-${++placements}` }),
      getOrder: async id => ({ status: id === 'bid-1' || replacementExpired ? 'EXPIRED' : 'OPEN', filledSize: 0 }),
      getBidAsk: async () => ({ bid: 100, ask: 101 }),
    }), 'TEST-USD', {
      withStaleCheckFence: async run => { staleChecks++; await run(); },
      onEntryCancelled: id => cancelled.push(id),
    });
    const ownership = [];
    const result = await clock.run(exec.placeEntryBid(50, 100, 101, 0, null, 2_000, {
      onAccepted: ({ orderId }) => { ownership.push(['accepted', orderId, exec.getPendingCounts().entries]); },
      onEmptyCancel: orderId => { ownership.push(['cancelled', orderId, exec.getPendingCounts().entries]); },
    }));
    assert.deepEqual(ownership, [['accepted', 'bid-1', 1], ['cancelled', 'bid-1', 0], ['accepted', 'bid-2', 1]]);
    assert.equal(result.orderId, 'bid-2');
    assert.deepEqual(exec.getPendingOrdersList().map(o => o.orderId), ['bid-2']);
    replacementExpired = true;
    await clock.advance(2_000);
    assert.equal(staleChecks, 1, 'only the replacement timer fires');
    assert.deepEqual(cancelled, ['bid-2']);
    assert.equal(exec.getPendingCounts().entries, 0);
    exec.clearTimers();
  });

  it('rejects empty expired ladder rungs and keeps executed rungs for booking', async (t) => {
    const clock = useVirtualClock(t);
    let placed = 0;
    let verifyingPlacement = true;
    const captured = [];
    const exec = createOrderExecutor('gemini', configFor(), exchangeAdapterFixture({
      placeLimitBuy: async () => ({ success: true, orderId: `rung-${++placed}` }),
      getOrder: async id => {
        if (verifyingPlacement) assert.equal(exec.isLadderOrder(id), true);
        return { status: 'EXPIRED', side: 'buy', filledSize: id === 'rung-2' && verifyingPlacement ? 0.001 : 0 };
      },
    }), 'TEST-USD', { onFillDetected: (id, status) => captured.push([id, status.filledSize]) });
    const levels = [0, 1].map(index => ({ index, price: 100 - index, sizeUsdc: 10, assetQty: 0.1 }));
    const ownership = [];
    const result = await clock.run(exec.placeLadderOrders(levels, {
      onAccepted: ({ orderId }) => { ownership.push(['accepted', orderId, exec.isLadderOrder(orderId)]); },
      onEmptyCancel: orderId => { ownership.push(['cancelled', orderId, exec.isLadderOrder(orderId)]); },
    }));
    assert.deepEqual(ownership, [['accepted', 'rung-1', true], ['accepted', 'rung-2', true], ['cancelled', 'rung-1', false]]);
    assert.equal(result.failedCount, 1);
    assert.deepEqual(result.orders.map(o => o.orderId), ['rung-2']);
    assert.deepEqual(exec.getPendingOrdersList().map(o => o.orderId), ['rung-2']);
    verifyingPlacement = false;
    await exec.checkPendingOrderFills();
    assert.deepEqual(captured, [['rung-2', 0.001]]);
  });

  it('placeEntryBid rejects an invalid bid/ask before touching the exchange (#1336)', async () => {
    let placeCalls = 0;
    const adapter = { placeLimitBuy: async () => { placeCalls++; return { orderId: 'x' }; } };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    for (const [bid, ask] of [[0, 0], [100, 0], [0, 100], [NaN, 100], [101, 100]]) {
      const result = await exec.placeEntryBid(1000, bid, ask);
      assert.equal(result.success, false);
      assert.equal(result.errorMessage, 'invalid bid/ask');
    }
    assert.equal(placeCalls, 0);
  });

  it('placeBodyTpOrder adopts a reconciled order', async () => {
    let placeCalls = 0;
    const adapter = {
      placeLimitSell: async () => { placeCalls++; throw unknownError('coid-body-1'); },
      findOrderByClientOrderId: async () => ({ orderId: 'real-body-1', status: 'OPEN' }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const handedOff = [];
    const result = await exec.placeBodyTpOrder(0.01, 55000, 'body-x', undefined, {
      onAccepted: ({ orderId }) => { handedOff.push(orderId); },
    });

    assert.equal(placeCalls, 1);
    assert.equal(result.success, true);
    assert.equal(result.orderId, 'real-body-1');
    assert.deepEqual(handedOff, ['real-body-1'], 'the adopted order is handed to its body before the intent is released');
  });

  it('placeBodyTpOrder is post-only and reports a crossing rejection, returned or thrown, for the caller to re-price', async () => {
    for (const reject of [
      async () => ({ success: false, errorMessage: 'INVALID_LIMIT_PRICE_POST_ONLY' }),
      async () => { throw new Error('Crypto.com API error: POST_ONLY_REJ'); },
    ]) {
      const seen = [];
      const adapter = { placeLimitSell: async (...args) => { seen.push(args[3].postOnly); return reject(); } };
      const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');
      const result = await exec.placeBodyTpOrder(0.01, 55000, 'body-x');
      assert.deepEqual(seen, [true]);
      assert.equal(result.success, false);
      assert.equal(result.postOnlyRejected, true);
    }
  });

  it('placeBodyTpOrder with postOnly false may cross, and an ordinary failure is not a post-only rejection', async () => {
    const seen = [];
    const adapter = { placeLimitSell: async (...args) => { seen.push(args[3].postOnly); return { success: false, errorMessage: 'INSUFFICIENT_FUND' }; } };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    const result = await exec.placeBodyTpOrder(0.01, 55000, 'body-x', undefined, { postOnly: false });
    assert.deepEqual(seen, [false]);
    assert.equal(result.success, false);
    assert.equal('postOnlyRejected' in result, false);
  });

  it('placeLadderOrders adopts a reconciled order for a ladder level', async () => {
    let placeCalls = 0;
    const adapter = {
      placeLimitBuy: async () => { placeCalls++; throw unknownError('coid-ladder-1'); },
      findOrderByClientOrderId: async () => ({ orderId: 'real-ladder-1', status: 'OPEN' }),
      getOrder: async () => ({ status: 'OPEN' }), // ladder's own immediate-cancel verify check
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const { orders, failedCount } = await exec.placeLadderOrders([
      { index: 0, price: 90000, sizeUsdc: 900, assetQty: 0.01 },
    ]);

    assert.equal(placeCalls, 1);
    assert.equal(failedCount, 0, 'a reconciled placement must not count as a failed ladder level');
    assert.equal(orders.length, 1);
    assert.equal(orders[0].orderId, 'real-ladder-1');
  });

  it('a genuinely-failed (non-reconcilable) unknown placement is reported as a clean failure, not blindly retried', async (t) => {
    const clock = useVirtualClock(t); // the reconcile lookup retries on its production delays
    let placeCalls = 0;
    const adapter = {
      placeLimitSell: async () => { placeCalls++; throw unknownError('coid-tp-2'); },
      findOrderByClientOrderId: async () => null, // never landed on the exchange
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const result = await clock.run(exec.placeBodyTpOrder(0.01, 105000, 'body-x'));

    assert.equal(placeCalls, 1, 'placement attempted exactly once, never blind-retried');
    assert.equal(result.success, false);
  });
});

describe('scheduleStaleOrderTimeout — per-order adaptive stale timeout (issue #678)', () => {
  // Ported from the now-deleted refreshStaleOrders' equivalent test (issue
  // #678 Fix step 2): the per-order staleMs override must still take
  // precedence over the global regime-adjusted timeout on the LIVE path —
  // scheduleStaleOrderTimeout, scheduled once per order by placeEntryBid —
  // now that refreshStaleOrders (a redundant, never-called sweep of the same
  // logic) is gone.
  it('honors order.staleMs over the global regime-adjusted timeout', async (t) => {
    const clock = useVirtualClock(t);
    const cancelled = [];
    const cancelledIds = new Set();
    let placeCalls = 0;
    // Returning {success:false} from cancelOrder takes safeCancelOrder's
    // zero-delay refused-cancel branch, which reads getOrder once more
    // immediately and sees CANCELLED once cancelOrder has recorded the id —
    // same trick the original test used to avoid a real multi-second retry
    // sleep.
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId: placeCalls++ === 0 ? 'adaptive-entry' : 'default-entry' }),
      cancelOrder: async (orderId) => { cancelledIds.add(orderId); cancelled.push(orderId); return { success: false }; },
      getOrder: async (orderId) => cancelledIds.has(orderId)
        ? { status: 'CANCELLED', filledSize: 0, completionPercentage: 0 }
        : { status: 'OPEN', filledSize: 0, completionPercentage: 0 },
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000, // unused — staleMs is passed per-call below

    }, exchangeAdapterFixture(adapter), 'ZZZ-TEST-678-adaptive', {});

    // A deep bid with a long per-order timeout — must NOT go stale within
    // this test's window. staleMs must exceed placeEntryBid's own fixed
    // 750ms immediate-cancel-verify delay for BOTH orders, or the stale
    // timer can race that verify's own getOrder call and be misread as an
    // immediate post-only rejection (a real, but unrelated, production edge
    // case — not what this test targets).
    const adaptive = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 3000));
    assert.equal(adaptive.success, true);
    // A tight bid with a short (but still >750ms) per-order timeout.
    const short = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 900));
    assert.equal(short.success, true);

    // Both placeEntryBid calls together already waited ~1500ms (750ms verify
    // each) since the short order was placed at the ~750ms mark — wait past
    // its 900ms stale window (and the zero-delay refused-cancel round trip)
    // without approaching the long order's 3000ms window.
    await clock.advance(500);

    assert.deepStrictEqual(cancelled, ['default-entry'], 'only the short-staleMs order is cancelled');
    assert.equal(exec.getPendingCounts().entries, 1, 'the long-staleMs order stays resting');

    exec.clearTimers();
  });
});

describe('scheduleStaleOrderTimeout — refused cancel during stale check (issue #674)', () => {
  // scheduleStaleOrderTimeout is internal (scheduled by placeEntryBid); it is
  // exercised here through the public placeEntryBid entry point with a short
  // per-order staleMs, using a real (short) timer — same approach as the
  // issue's own reproduction script.
  it('routes a fill through onFillDetected — not onEntryCancelled — when the stale-timeout cancel is refused because the order already filled', async (t) => {
    const clock = useVirtualClock(t);
    let getOrderCalls = 0;
    const filledStatus = {
      status: 'FILLED', filledSize: 0.01, completionPercentage: 100,
      side: 'BUY', filledValue: 300, averageFilledPrice: 30000, totalFees: 0.5,
    };
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId: 'stale-entry-1' }),
      // Cancel is refused — the canonical reason (per #209 A) is that the
      // order already filled.
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => {
        getOrderCalls++;
        // First read is the stale-timeout's own snapshot (still resting).
        // Every read after that (safeCancelOrder's refused-cancel check, and
        // placeEntryBid's own immediate-cancel verify at +750ms) sees the fill.
        return getOrderCalls === 1
          ? { status: 'OPEN', filledSize: 0, completionPercentage: 0 }
          : filledStatus;
      },
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };

    const captured = [];
    const entryCancelled = [];
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000, // unused — staleMs is passed per-call below

    }, exchangeAdapterFixture(adapter), 'ZZZ-TEST-674', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });

    const staleMs = 60; // short stale window; the virtual clock passes it during the 750ms verify
    const result = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, staleMs));
    assert.equal(result.success, true);

    // placeEntryBid's own fixed 750ms immediate-cancel verify delay is well
    // past the 60ms stale timeout, so by the time it resolves the stale-timer
    // callback (refused cancel → filled) has already run to completion.
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected');
    assert.equal(captured[0].orderId, 'stale-entry-1');
    assert.equal(captured[0].status.side, 'buy');
    assert.equal(captured[0].status.filledSize, 0.01);
    assert.ok(captured[0].status.placedAt > 0, 'placedAt propagated for fill-time');
    assert.deepEqual(entryCancelled, [], 'a filled order is not an entry-cancellation');
    assert.equal(exec.getPendingCounts().entries, 0, 'order dropped from tracking after the fill was routed');

    exec.clearTimers();
  });

  it('keeps the order tracked when the stale-timeout cancel is neither filled nor cancelled (ack\'d but never settled)', async (t) => {
    const clock = useVirtualClock(t);
    // cancelOrder is refused and getOrder never converges to a terminal
    // state — safeCancelOrder exhausts its ack-retry budget and returns
    // {cancelled:false, filled:false}. The old raw-cancel code would have
    // dropped the order from tracking unconditionally; it must now stay
    // tracked for the polling backstop instead.
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId: 'stale-entry-unresolved' }),
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'OPEN', filledSize: 0, completionPercentage: 0 }),
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };

    const captured = [];
    const entryCancelled = [];
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000,

    }, exchangeAdapterFixture(adapter), 'ZZZ-TEST-674-3', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });

    const staleMs = 60;
    const result = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, staleMs));
    assert.equal(result.success, true);

    // safeCancelOrder's refused-cancel path retries maxAckRetries(=2) times
    // with a 1s sleep between attempts before giving up — wait past that,
    // on top of the 750ms placeEntryBid already waited.
    await clock.advance(2500);

    assert.equal(captured.length, 0, 'no fill to route');
    assert.deepEqual(entryCancelled, [], 'not a confirmed cancellation either');
    assert.equal(exec.getPendingCounts().entries, 1, 'order stays tracked for the polling backstop');

    exec.clearTimers();
  });

  it('clears the partialFillTracker entry on a refused-because-filled cancel, not just pendingOrders (issue #674 codex review finding, ported to the live path by issue #678)', async (t) => {
    const clock = useVirtualClock(t);
    // Ported from the now-deleted refreshStaleOrders' equivalent test (issue
    // #678 Fix step 2) onto scheduleStaleOrderTimeout, the only live path
    // left that reaches this branch. Reuse the SAME orderId across two
    // unrelated episodes to detect a leak: seed partialFillTracker via a
    // PARTIALLY_FILLED poll, let the refused-cancel-because-filled branch
    // run (which must clear the tracker as well as pendingOrders), then
    // restore a fresh order under the same id and confirm a later clean
    // cancel does NOT fall back to the stale high-water mark from the first
    // episode.
    const orderId = 'order-tracker-reuse-678';
    const captured = [];
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId }),
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.05, completionPercentage: 50, side: 'BUY' }), // phase 'seed' default
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000,

    }, exchangeAdapterFixture(adapter), 'ZZZ-TEST-678-tracker', {
      onFillDetected: (orderId2, status) => captured.push({ orderId: orderId2, status }),
    });

    // 1. Seed the tracker with a partial-fill poll.
    exec.restorePendingOrder(orderId, { type: 'entry', price: 2300, size: 0.1, sizeUsdc: 230, placedAt: Date.now() });
    await exec.checkPendingOrderFills();
    assert.equal(captured.length, 1, 'seed poll fires the partial-fill callback');

    // 2. Refused-cancel-because-filled via a real short-staleMs timer: first
    // read OPEN (the stale-timeout's own snapshot), then FILLED (every read
    // after — safeCancelOrder's refused-cancel check, and placeEntryBid's own
    // 750ms immediate-cancel verify) — lands in scheduleStaleOrderTimeout's
    // cancelResult.filled branch, which must also clear partialFillTracker.
    let getOrderCallsInPhase = 0;
    adapter.getOrder = async () => {
      getOrderCallsInPhase++;
      return getOrderCallsInPhase === 1
        ? { status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' }
        : { status: 'FILLED', filledSize: 0.1, completionPercentage: 100, side: 'BUY', filledValue: 230, averageFilledPrice: 2300, totalFees: 0.05 };
    };
    const result = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 60));
    assert.equal(result.success, true);
    assert.equal(captured.length, 2, 'the refused-because-filled cancel also fires onFillDetected');

    // 3. Restore a FRESH order under the same id and force a clean cancel
    // with filledSize 0 — if the tracker leaked the 0.05 from step 1, this
    // would incorrectly report a partial fill.
    exec.restorePendingOrder(orderId, { type: 'entry', price: 2300, size: 0.1, sizeUsdc: 230, placedAt: Date.now() });
    adapter.getOrder = async () => ({ status: 'CANCELLED', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    await exec.checkPendingOrderFills();

    assert.equal(captured.length, 2, 'no stale partialFillTracker leak — the clean cancel must not fire onFillDetected a third time');

    exec.clearTimers();
  });
});

describe('stale check retry — a failed check re-arms one timer (issue #2911)', () => {
  const build = (adapter, orderId) => {
    const entryCancelled = [];
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10, entryMaxRetries: 3, orderStaleMs: 60_000,
    }, exchangeAdapterFixture({
      placeLimitBuy: async () => ({ success: true, orderId }),
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
      ...adapter,
    }), `ZZZ-TEST-2911-${orderId}`, {
      onFillDetected: () => {},
      onEntryCancelled: id => entryCancelled.push(id),
    });
    return { exec, entryCancelled };
  };

  it('re-runs the check and cancels the entry after getOrder rejects on the first fire', async (t) => {
    const clock = useVirtualClock(t);
    let cancelled = false;
    let reads = 0;
    const { exec, entryCancelled } = build({
      cancelOrder: async () => { cancelled = true; return { success: true }; },
      getOrder: async () => {
        reads++;
        if (reads === 1) throw new Error('network blip');
        return cancelled ? { status: 'CANCELLED', filledSize: 0 } : { status: 'OPEN', filledSize: 0, completionPercentage: 0 };
      },
    }, 'retry-getorder');

    await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 60));
    await clock.advance(1000);
    assert.equal(exec.getPendingCounts().entries, 1, 'first check failed, bid still resting');
    assert.deepEqual(entryCancelled, []);

    await clock.advance(16_000);
    assert.deepEqual(entryCancelled, ['retry-getorder'], 'retry cancelled the resting entry');
    assert.equal(exec.getPendingCounts().entries, 0);
    exec.clearTimers();
  });

  it('re-arms exactly one timer per unresolved cancel, and clearTimers stops it', async (t) => {
    const clock = useVirtualClock(t);
    let cancels = 0;
    const { exec } = build({
      cancelOrder: async () => { cancels++; return { success: false }; },
      getOrder: async () => ({ status: 'OPEN', filledSize: 0, completionPercentage: 0 }),
    }, 'retry-unresolved');

    await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 60));
    await clock.advance(2500);
    const afterFirst = cancels;
    assert.ok(afterFirst > 0, 'first check attempted a cancel');

    await clock.advance(16_000);
    assert.ok(cancels > afterFirst, 'unresolved cancel re-armed the check');
    assert.equal(exec.getPendingCounts().entries, 1, 'still tracked');

    exec.clearTimers();
    const afterClear = cancels;
    await clock.advance(60_000);
    assert.equal(cancels, afterClear, 'clearTimers cleared the retry timer');
  });

  it('does not re-arm when clearTimers ran while the check was still in flight', async (t) => {
    const clock = useVirtualClock(t);
    let reads = 0;
    const hanging = [];
    let stalling = false;
    const { exec } = build({
      cancelOrder: async () => ({ success: false }),
      // While stalling, a read hangs until released, as a slow exchange would during a stop.
      getOrder: () => {
        reads++;
        if (!stalling) return Promise.resolve({ status: 'OPEN', filledSize: 0, completionPercentage: 0 });
        const { promise, reject } = Promise.withResolvers();
        hanging.push(() => reject(new Error('timeout')));
        return promise;
      },
    }, 'retry-after-stop');

    await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 60));
    stalling = true;
    await clock.advance(2500);
    assert.ok(hanging.length > 0, 'the stale check is waiting on the exchange');

    exec.clearTimers();
    stalling = false;
    for (const release of hanging) release();
    await clock.advance(10_000); // the in-flight check finishes, leaving the bid resting
    const settled = reads;
    assert.equal(exec.getPendingCounts().entries, 1, 'still tracked');

    await clock.advance(60_000);
    assert.equal(reads, settled, 'a check that finished after clearTimers must not schedule another');
  });
});

describe('cancelAllLadderOrders — partial fill during a successful cancel (issue #674)', () => {
  const restoreLadder = (exec, orderId, ladderIndex = 0) =>
    exec.restorePendingOrder(orderId, {
      type: 'ladder_entry', price: 51000 - ladderIndex * 100, size: 0.01, sizeUsdc: 510,
      ladderIndex, placedAt: Date.now(),
    });

  it('routes a partial fill through onFillDetected when the cancel is honored with filledSize > 0', async () => {
    // A ladder rung cancels cleanly (the exchange honors it), but part of it
    // filled in the race window before the cancel took. The old code checked
    // only `result.cancelled` and dropped tracking with a bare delete,
    // silently losing that bought asset (no body, no TP).
    // cancelOrder resolves {success:false} (the refused-cancel fast path
    // safeCancelOrder takes without any polling delay) with getOrder already
    // reporting the terminal CANCELLED-with-partial state — the same shape a
    // genuinely-honored cancel resolves to once safeCancelOrder verifies it.
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreLadder(exec, 'ladder-partial');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.cancelled, 1, 'a genuine cancel still counts as cancelled');
    assert.equal(result.partialFills, 1, 'the partial fill is reported back to the caller');
    assert.deepEqual(result.partialFillOrderIds, ['ladder-partial'], 'which rung filled mid-cancel (issue #711)');
    assert.ok(Math.abs(result.partialFillsCost - 204.01) < 1e-9, 'quote spent = filledValue + fees, for rebuildLadder\'s balance clamp (issue #711)');
    assert.equal(result.remainingTracked, 0);
    assert.equal(captured.length, 1, 'partial fill routed through onFillDetected before dropping tracking');
    assert.equal(captured[0].orderId, 'ladder-partial');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.004);
    assert.equal(captured[0].status.side, 'buy');
    assert.deepEqual(entryCancelled, ['ladder-partial'], 'entry-cancel callback still fires for the ladder rung');
  });

  it('skips onFillDetected on a clean cancel with zero fill (guard is specific)', async () => {
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreLadder(exec, 'ladder-clean');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.cancelled, 1);
    assert.equal(result.partialFills, 0);
    assert.deepEqual(result.partialFillOrderIds, []);
    assert.equal(result.partialFillsCost, 0);
    assert.deepEqual(result.unbookedFills, []);
    assert.equal(captured.length, 0);
  });

  it('awaits the fill callback before returning, so a synchronous caller (resetCycle) never resets state ahead of it (issue #674 review finding)', async () => {
    // resetCycle/rebuildLadder/cancelLadder all `await cancelAllLadderOrders()`
    // and then immediately reset cycle-scoped state (and, in the real engine,
    // call fillLedger.startNewCycle()). If the partial-fill callback were
    // fire-and-forget, that reset could race ahead of the fill actually being
    // booked, silently attributing it to the wrong cycle. Simulate a slow
    // (but eventually completing) onFillDetected and assert
    // cancelAllLadderOrders does not resolve until it has.
    let onFillDetectedResolved = false;
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: async () => {
        await new Promise(r => setTimeout(r, 50));
        onFillDetectedResolved = true;
      },
    });
    restoreLadder(exec, 'ladder-await-check');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(onFillDetectedResolved, true, 'cancelAllLadderOrders must not resolve before the async fill callback completes');
    assert.equal(result.partialFills, 1);
  });

  it('reports the unbooked spend of a rung that filled completely during the cancel (issue #711)', async () => {
    // A FILLED rung is left tracked for polling to book, so no body carries
    // its cost yet — rebuildLadder has to reserve it from the return value.
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000, totalFees: 0.5, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreLadder(exec, 'ladder-full');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.cancelled, 0);
    assert.equal(result.partialFills, 0);
    assert.equal(result.partialFillsCost, 0, 'nothing was booked during the sweep');
    assert.equal(result.unbookedFills.length, 1);
    assert.equal(result.unbookedFills[0].orderId, 'ladder-full');
    assert.ok(Math.abs(result.unbookedFills[0].cost - 510.5) < 1e-9, `unbooked spend = filledValue + fees, got ${result.unbookedFills[0].cost}`);
    assert.equal(result.unbookedFills[0].filledSize, 0.01);
    assert.ok(Math.abs(result.unbookedFills[0].unitCost - 51050) < 1e-6, `per-unit bound = max(avg, limit) + fee/unit, got ${result.unbookedFills[0].unitCost}`);
    assert.equal(result.remainingTracked, 1, 'left tracked for polling to book');
    assert.equal(captured.length, 0);
    exec.clearTimers();
  });

  it('costs only the part of a cancel-time fill not already booked as a polled partial (issue #711)', async () => {
    // Polling already saw (and booked) 0.004 of this rung; the cancel reports
    // the cumulative 0.006. Only the new 0.002 tranche is spend the caller's
    // balance/allocation snapshots have not seen.
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', { onFillDetected: async () => {} });
    restoreLadder(exec, 'ladder-prorate');
    await exec.checkPendingOrderFills();
    adapter.getOrder = async () => ({ status: 'CANCELLED', filledSize: 0.006, filledValue: 306, averageFilledPrice: 51000, totalFees: 0.6, side: 'BUY' });

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.partialFills, 1);
    assert.ok(Math.abs(result.partialFillsCost - 306.6 / 3) < 1e-9, `only the unbooked third, got ${result.partialFillsCost}`);
    exec.clearTimers();
  });

  it('keeps an in-flight polled partial in the sweep cost and returns a deployed-cap reservation', async () => {
    /** @type {PromiseWithResolvers<void>} */
    const { promise: booking, resolve: releaseBooking } = Promise.withResolvers();
    let recordedSize = 0;
    let callbackStarted = false;
    let status = { status: 'PARTIALLY_FILLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' };
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => status,
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      getRecordedSizeForOrder: () => recordedSize,
      onFillDetected: (_orderId, fillStatus) => {
        if (fillStatus.status === 'PARTIALLY_FILLED') {
          callbackStarted = true;
          return booking;
        }
      },
    });
    restoreLadder(exec, 'ladder-inflight-partial');

    await exec.checkPendingOrderFills();
    assert.equal(callbackStarted, true, 'the partial booking callback has started but is not committed');
    status = { status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' };

    const result = await exec.cancelAllLadderOrders();

    assert.ok(Math.abs(result.partialFillsCost - 204.01) < 1e-9, 'the poller high-water mark is not treated as booked');
    assert.deepEqual(result.partialFillReservations, [{ orderId: 'ladder-inflight-partial', filledSize: 0.004, unitCost: 51002.5 }]);
    releaseBooking();
    exec.clearTimers();
  });

  it('never costs the new tranche below the rung\'s limit price when the earlier one filled cheaper (issue #711)', async () => {
    // Earlier 0.004 filled at 50000 ($200); the remaining 0.002 at the 51000
    // limit ($102). Size-prorating the cumulative $302 would say $100.67.
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.004, filledValue: 200, averageFilledPrice: 50000, totalFees: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', { onFillDetected: async () => {} });
    restoreLadder(exec, 'ladder-cheap-first'); // limit 51000
    await exec.checkPendingOrderFills();
    adapter.getOrder = async () => ({ status: 'FILLED', filledSize: 0.006, filledValue: 302, averageFilledPrice: 50333.33, totalFees: 0, side: 'BUY' });

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.unbookedFills.length, 1);
    assert.ok(Math.abs(result.unbookedFills[0].cost - 102) < 1e-9, `bounded by 0.002 @ the 51000 limit, got ${result.unbookedFills[0].cost}`);
    assert.equal(result.unbookedFills[0].unitCost, 51000, 'the limit price bounds the per-unit cost too');
    exec.clearTimers();
  });

  it('drops tracking BEFORE awaiting a slow fill callback, not after (issue #674 codex review finding)', async () => {
    // handleCancelledOrder is now awaitable so cancelAllLadderOrders can wait
    // for the fill to fully book, but that must not delay when the order
    // leaves pendingOrders: a concurrent sweep (another checkPendingOrderFills
    // pass, or a second stale timer) reads pendingOrders synchronously, and
    // if the order were still tracked while a slow fill/TP-placement callback
    // is in flight, that concurrent pass could rediscover the same
    // "cancelled" order and re-run this same booking a second time. Assert
    // the order is already gone from pendingOrders WHILE the callback is
    // still running, not only after it resolves.
    let trackedDuringCallback = null;
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: async () => {
        // Sample pendingOrders state from INSIDE the callback — this runs
        // while cancelAllLadderOrders' await is still pending.
        trackedDuringCallback = exec.getPendingCounts().ladderEntries;
        await new Promise(r => setTimeout(r, 20));
      },
    });
    restoreLadder(exec, 'ladder-drop-before-await');

    await exec.cancelAllLadderOrders();

    assert.equal(trackedDuringCallback, 0, 'order must already be untracked while the fill callback is still in flight');
  });
});

describe('cancelAllLadderOrders — bounded concurrency pool', () => {
  const restoreLadder = (exec, orderId, ladderIndex = 0) =>
    exec.restorePendingOrder(orderId, {
      type: 'ladder_entry', price: 51000 - ladderIndex * 100, size: 0.01, sizeUsdc: 510,
      ladderIndex, placedAt: Date.now(),
    });

  it('cancels ladder rungs concurrently with peak concurrency capped at 8', async (t) => {
    const clock = useVirtualClock(t);
    let inFlight = 0;
    let peakInFlight = 0;
    const adapter = {
      cancelOrder: async () => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 50));
        inFlight--;
        return { success: true };
      },
      getOrder: async () => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 50));
        inFlight--;
        return { status: 'CANCELLED', filledSize: 0, side: 'BUY' };
      },
    };
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USD', {});
    for (let i = 0; i < 20; i++) {
      restoreLadder(exec, `ladder-pool-${i}`, i);
    }

    const startedAt = clock.now();
    const result = await clock.run(exec.cancelAllLadderOrders());
    const elapsedMs = clock.now() - startedAt;

    assert.equal(result.cancelled, 20);
    assert.equal(result.remainingTracked, 0);
    assert.equal(peakInFlight, 8, 'must overlap cancelOrder and fallback getOrder calls up to concurrency 8 without exceeding it');
    assert.ok(elapsedMs < 2200, `20 rungs at 50ms RTT + 500ms verify must complete well under sequential 12000ms (got ${elapsedMs}ms)`);
    exec.clearTimers();
  });

  it('books multiple partial fills sequentially in original snapshot order after the concurrent cancel pool settles', async (t) => {
    const clock = useVirtualClock(t);
    let activeFillCallbacks = 0;
    let maxActiveFillCallbacks = 0;
    const bookedOrderIds = [];
    // Resolve cancel verification in reverse order (rung 3 fastest, rung 0 slowest)
    // to prove post-processing preserves original ladderOrders snapshot order.
    const cancelDelayById = {
      'ladder-p0': 150,
      'ladder-p1': 100,
      'ladder-p2': 50,
      'ladder-p3': 10,
    };
    const adapter = {
      cancelOrder: async (orderId) => {
        await new Promise((r) => setTimeout(r, cancelDelayById[orderId] ?? 10));
        return { success: false };
      },
      getOrder: async (orderId) => ({
        status: 'CANCELLED',
        filledSize: 0.002,
        filledValue: 100,
        averageFilledPrice: 50000,
        totalFees: 0.1,
        side: 'BUY',
        orderId,
      }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: async (orderId) => {
        activeFillCallbacks++;
        maxActiveFillCallbacks = Math.max(maxActiveFillCallbacks, activeFillCallbacks);
        bookedOrderIds.push(orderId);
        await new Promise((r) => setTimeout(r, 50));
        activeFillCallbacks--;
      },
    });
    for (let i = 0; i < 4; i++) {
      restoreLadder(exec, `ladder-p${i}`, i);
    }

    const result = await clock.run(exec.cancelAllLadderOrders());

    assert.equal(result.cancelled, 4);
    assert.equal(result.partialFills, 4);
    assert.equal(result.remainingTracked, 0);
    assert.equal(maxActiveFillCallbacks, 1, 'onFillDetected must never run concurrently across rungs (issue #674)');
    assert.deepEqual(bookedOrderIds, ['ladder-p0', 'ladder-p1', 'ladder-p2', 'ladder-p3'], 'partial fills must be booked in original snapshot order');
    assert.deepEqual(result.partialFillOrderIds, ['ladder-p0', 'ladder-p1', 'ladder-p2', 'ladder-p3']);
    exec.clearTimers();
  });

  it('stops scheduling remaining rungs on async auth denial, waits for in-flight workers, and leaves unverified rungs untouched', async (t) => {
    const clock = useVirtualClock(t);
    const authErr = Object.assign(new Error('Gemini API 401: Unauthorized'), { status: 401 });
    let cancelCalls = 0;
    let inFlightFinished = 0;
    let fillCallbacks = 0;
    const adapter = {
      cancelOrder: async (orderId) => {
        cancelCalls++;
        if (orderId === 'ladder-auth-0') {
          await new Promise((r) => setTimeout(r, 50));
          throw authErr;
        }
        await new Promise((r) => setTimeout(r, 150));
        inFlightFinished++;
        return { success: false };
      },
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'ETH-USD', {
      onFillDetected: async () => { fillCallbacks++; },
    });
    for (let i = 0; i < 12; i++) {
      restoreLadder(exec, `ladder-auth-${i}`, i);
    }

    await assert.rejects(() => clock.run(exec.cancelAllLadderOrders()), (err) => err === authErr);
    assert.equal(cancelCalls, 8, 'must not start rungs 8..11 after an auth error in the first batch');
    assert.equal(inFlightFinished, 7, 'must wait for already in-flight workers to settle before rethrowing');
    assert.equal(fillCallbacks, 0, 'must not invoke onFillDetected for unverified or zero-fill rungs');
    const remainingIds = exec.getPendingLadderOrders().map((o) => o.orderId);
    assert.deepEqual(
      remainingIds,
      ['ladder-auth-0', 'ladder-auth-8', 'ladder-auth-9', 'ladder-auth-10', 'ladder-auth-11'],
      'must retain the auth-denied rung and all unstarted rungs while untracking verified clean cancels'
    );
    exec.clearTimers();
  });
});

describe('entry admission — stop/close fences pending entry dispatch (issue #1009)', () => {
  const configFor = () => ({
    entryOffsetBps: 10,
    entryMaxRetries: 3,
    orderStaleMs: 30000,

    maxOpenOrders: 20,
  });
  const tick = () => new Promise((r) => setImmediate(r));

  it('placeEntryBid submits nothing when admission is already closed', async () => {
    let placeCalls = 0;
    const adapter = { placeLimitBuy: async () => { placeCalls++; return { success: true, orderId: 'x' }; } };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const result = await exec.placeEntryBid(1000, 100_000, 100_010, 0, null, null, { isAdmitted: () => false });

    assert.equal(placeCalls, 0);
    assert.equal(result.success, false);
    assert.equal(result.notAdmitted, true);
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  it('a post-only retry is not dispatched once admission closes while fresh prices are fetched', async () => {
    let placeCalls = 0;
    let admitted = true;
    /** @type {PromiseWithResolvers<void>} */
    const dispatched = Promise.withResolvers();
    const prices = Promise.withResolvers();
    const adapter = {
      placeLimitBuy: async () => {
        placeCalls++;
        dispatched.resolve();
        return { success: false, errorMessage: 'INVALID_LIMIT_PRICE_POST_ONLY' };
      },
      getBidAsk: () => prices.promise,
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const pending = exec.placeEntryBid(1000, 100_000, 100_010, 0, null, null, { isAdmitted: () => admitted });
    await dispatched.promise;
    await tick();
    assert.equal(placeCalls, 1, 'first attempt was dispatched while admitted');
    admitted = false; // stop()/close() lands during the retry's price fetch
    prices.resolve({ bid: 99_000, ask: 99_010 });
    const result = await pending;

    assert.equal(placeCalls, 1, 'the retry must not reach the exchange');
    assert.equal(result.notAdmitted, true);
  });

  it('an order already dispatched when admission closes is still tracked', async (t) => {
    const clock = useVirtualClock(t);
    let admitted = true;
    /** @type {PromiseWithResolvers<void>} */
    const dispatched = Promise.withResolvers();
    const placed = Promise.withResolvers();
    const adapter = {
      placeLimitBuy: () => {
        dispatched.resolve();
        return placed.promise;
      },
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const pending = exec.placeEntryBid(1000, 100_000, 100_010, 0, null, null, { isAdmitted: () => admitted });
    await dispatched.promise;
    await tick();
    admitted = false; // closes while the exchange response is in flight
    placed.resolve({ success: true, orderId: 'accepted-1' });
    const result = await clock.run(pending);

    assert.equal(result.success, true, 'an accepted order is never discarded');
    assert.equal(result.orderId, 'accepted-1');
    assert.equal(exec.getPendingCounts().entries, 1, 'the accepted bid stays tracked for fills/reconciliation');
    exec.clearTimers();
  });

  it('placeLadderOrders stops dispatching rungs once admission closes, keeping placed rungs tracked', async () => {
    const placed = [];
    let admitted = true;
    const adapter = {
      placeLimitBuy: async (_productId, _size, price) => {
        placed.push(price);
        if (placed.length === 2) admitted = false; // stop()/close() lands between rungs
        return { success: true, orderId: `rung-${placed.length}` };
      },
      getOrder: async () => ({ status: 'OPEN' }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    const result = await exec.placeLadderOrders([
      { index: 0, price: 99_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 1, price: 98_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 2, price: 97_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 3, price: 96_000, sizeUsdc: 100, assetQty: 0.001 },
    ], { isAdmitted: () => admitted, concurrency: 1 });

    assert.deepEqual(placed, [99_000, 98_000], 'no rung is dispatched after admission closes');
    assert.equal(result.notAdmitted, true);
    assert.equal(result.failedCount, 0, 'unplaced rungs are not exchange failures');
    assert.deepEqual(result.orders.map((o) => o.orderId), ['rung-1', 'rung-2']);
    assert.equal(exec.getPendingCounts().ladderEntries, 2, 'rungs placed before the close stay tracked');
  });

  it('without an admission predicate, placement is unchanged', async () => {
    let placeCalls = 0;
    const adapter = {
      placeLimitBuy: async () => { placeCalls++; return { success: true, orderId: `o-${placeCalls}` }; },
      getOrder: async () => ({ status: 'OPEN' }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    const result = await exec.placeLadderOrders([
      { index: 0, price: 99_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 1, price: 98_000, sizeUsdc: 100, assetQty: 0.001 },
    ]);
    assert.equal(placeCalls, 2);
    assert.equal(result.notAdmitted, undefined);
  });
});

describe('stale-timeout cancel of restored and partially filled entry bids', () => {
  // Controlled clock: setTimeout and Date are mocked so the remaining-window
  // arithmetic is exact and nothing really sleeps. setImmediate stays real and
  // is used to drain the promise chain after each tick.
  const NOW = 1_700_000_000_000;
  const drain = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };

  afterEach(() => mock.timers.reset());

  /** Adapter whose cancel is refused (zero-delay path) and whose getOrder then reports CANCELLED. */
  const makeStaleAdapter = (restingStatus, cancelledStatus = { status: 'CANCELLED', filledSize: 0, completionPercentage: 0 }) => {
    const cancelled = new Set();
    const cancelCalls = [];
    return {
      cancelCalls,
      getOrder: async (id) => (cancelled.has(id) ? cancelledStatus : restingStatus),
      cancelOrder: async (id) => { cancelled.add(id); cancelCalls.push(id); return { success: false }; },
      placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
      getOrderFills: async () => [],
    };
  };

  const restoreEntry = (exec, orderId, ageMs) => exec.restorePendingOrder(orderId, {
    type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() - ageMs,
  });

  it('arms the REMAINING stale window for a restored entry and cancels it when it elapses', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});

    restoreEntry(exec, 'restored-1', 50_000); // 60s window, 50s already elapsed → 10s left

    mock.timers.tick(9_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'not cancelled before its window elapses');

    mock.timers.tick(1_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, ['restored-1'], 'cancelled once the remaining window elapsed');
    assert.equal(exec.getPendingCounts().entries, 0, 'no longer blocks new reactive entries');
    exec.clearTimers();
  });

  it('arms the remainder of the entry\'s saved adaptive staleMs, not the global window, for a restored entry', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});

    // 300s adaptive window with 50s elapsed: 250s left, well past the 60s global window.
    exec.restorePendingOrder('restored-deep', {
      type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() - 50_000, staleMs: 300_000,
    });

    mock.timers.tick(100_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'the global 60s window must not cancel a deeper bid early');

    mock.timers.tick(149_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'still inside the saved window');

    mock.timers.tick(1_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, ['restored-deep'], 'cancelled when the saved window elapses');
    exec.clearTimers();
  });

  it('gives an already-overdue restored entry a short grace period instead of cancelling instantly', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});

    restoreEntry(exec, 'restored-overdue', 3 * 60 * 60_000);

    mock.timers.tick(4_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'startup gets a grace period to book offline partials');

    mock.timers.tick(1_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, ['restored-overdue']);
    exec.clearTimers();
  });

  it('does not postpone the timer when the same entry is restored again (reconcile re-arm)', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});

    restoreEntry(exec, 'restored-twice', 50_000);
    mock.timers.tick(6_000);
    restoreEntry(exec, 'restored-twice', 56_000);
    mock.timers.tick(4_000);
    await drain();

    assert.deepEqual(adapter.cancelCalls, ['restored-twice'], 'cancelled exactly once, on the original schedule');
    exec.clearTimers();
  });

  for (const [label, resting] of [
    ['PARTIALLY_FILLED', { status: 'PARTIALLY_FILLED', filledSize: 0.04, completionPercentage: 40, side: 'BUY' }],
    ['OPEN with completionPercentage > 0 (Coinbase)', { status: 'OPEN', filledSize: 0.04, completionPercentage: 40, side: 'BUY' }],
  ]) {
    it(`cancels a partially filled entry at its stale timeout and books the partial — ${label}`, async () => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
      const adapter = makeStaleAdapter(resting, { status: 'CANCELLED', filledSize: 0.04, completionPercentage: 40, side: 'BUY' });
      const captured = [];
      const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
        onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      });

      restoreEntry(exec, 'partial-stale', 50_000);
      mock.timers.tick(10_000);
      await drain();

      assert.deepEqual(adapter.cancelCalls, ['partial-stale']);
      assert.equal(captured.length, 1, 'the filled portion is routed through onFillDetected');
      assert.equal(captured[0].status.isPartialFill, true);
      assert.equal(captured[0].status.filledSize, 0.04);
      assert.equal(exec.getPendingCounts().entries, 0, 'the resting remainder no longer blocks new entries');
      exec.clearTimers();
    });
  }
});

describe('getOrder lookup failures are logged, not swallowed', () => {
  it('still treats a failing getOrder as unknown (order stays tracked) and logs a warning once per window', async () => {
    const warnings = [];
    const origWarn = console.warn;
    const origLog = console.log;
    const capture = (...args) => { warnings.push(args.map(String).join(' ')); };
    console.warn = capture;
    console.log = capture;
    try {
      const adapter = {
        getOrder: async () => { throw new Error('401 unauthorized'); },
        cancelOrder: async () => { throw new Error('should not cancel'); },
        getOrderFills: async () => [],
      };
      const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
      exec.restorePendingOrder('lookup-fail-1', { type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() });
      exec.restorePendingOrder('lookup-fail-2', { type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() });

      const result = await exec.checkPendingOrderFills();
      await exec.checkPendingOrderFills();

      assert.equal(result.filled, 0);
      assert.equal(result.cancelled, 0);
      assert.equal(exec.getPendingCounts().entries, 2, 'null semantics unchanged: both orders stay tracked');
      const lookupLogs = warnings.filter(w => w.includes('getOrder failed') && w.includes('401 unauthorized'));
      assert.equal(lookupLogs.length, 1, 'one rate-limited warning with the error message');
      assert.ok(lookupLogs[0].includes('lookup-fail-1'), 'warning names the order id');
      exec.clearTimers();
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }
  });
});

describe('order-executor placements carry a fund-scoped client order id', () => {
  const { isEngineClientOrderId } = require('../src/engine/engine-client-order-id');
  const { loadPlacementIntents } = require('../src/storage/placement-intent-storage');

  const EXCHANGE = 'coinbase';
  // One fund per test: a failed placement leaves its intent blocking that fund.
  let fundSeq = 0;
  const nextPair = () => `CLIENT-ID-TEST-${++fundSeq}`;
  const configFor = (over = {}) => ({
    entryOffsetBps: 10,
    entryMaxRetries: 3,
    orderStaleMs: 30000,

    maxOpenOrders: 20,
    ...over,
  });
  const unknownError = (clientOrderId) =>
    Object.assign(new Error('unknown order outcome'), { status: 'unknown', unknownOutcome: true, clientOrderId });

  /**
   * Adapter stub that records, per placement call, the client order id sent
   * and the client order id its durable intent carried at dispatch time.
   */
  const recordingAdapter = (PAIR, respond) => {
    const sent = [];
    const place = (side) => async (_productId, _size, _price, options = {}) => {
      const dispatching = loadPlacementIntents(EXCHANGE, PAIR);
      sent.push({ side, clientOrderId: options.clientOrderId, intentClientOrderIds: dispatching.map(i => i.clientOrderId) });
      return respond(side, options, sent.length);
    };
    return {
      sent,
      adapter: {
        placeLimitBuy: place('buy'),
        placeLimitSell: place('sell'),
        getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
        getBidAsk: async () => ({ bid: 100_000, ask: 100_010 }),
      },
    };
  };

  const assertTagged = (PAIR) => (call) => {
    assert.ok(isEngineClientOrderId(call.clientOrderId, EXCHANGE, PAIR), `tagged id expected, got ${call.clientOrderId}`);
    assert.deepEqual(call.intentClientOrderIds, [call.clientOrderId], 'the durable intent carries the id that is sent');
  };

  it('entry bid, body TP and ladder rung each send a tagged id recorded on their intent', async (t) => {
    const clock = useVirtualClock(t); // entry bid's fixed post-place verify delay
    const PAIR = nextPair();
    const { sent, adapter } = recordingAdapter(PAIR, (side, _o, n) => ({ success: true, orderId: `${side}-${n}` }));
    const exec = createOrderExecutor(EXCHANGE, configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC', {}, PAIR);

    await clock.run(exec.placeEntryBid(1000, 100_000, 100_010));
    await exec.placeBodyTpOrder(0.01, 106_000, 'body-a');
    await clock.run(exec.placeLadderOrders([{ index: 0, price: 90_000, sizeUsdc: 900, assetQty: 0.01 }]));

    assert.equal(sent.length, 3);
    sent.forEach(assertTagged(PAIR));
    assert.equal(new Set(sent.map(c => c.clientOrderId)).size, 3, 'each logical order has its own id');
    exec.clearTimers();
  });

  it('an unknown outcome is reconciled by the same id that was sent', async () => {
    const lookups = [];
    const PAIR = nextPair();
    const { sent, adapter } = recordingAdapter(PAIR, (_side, options) => { throw unknownError(options.clientOrderId); });
    adapter.findOrderByClientOrderId = async (clientOrderId) => {
      lookups.push(clientOrderId);
      return { orderId: 'real-body-tp', status: 'OPEN', filledSize: 0 };
    };
    const exec = createOrderExecutor(EXCHANGE, configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC', {}, PAIR);

    const result = await exec.placeBodyTpOrder(0.01, 106_000, 'body-b');

    assert.equal(result.success, true);
    assert.equal(sent.length, 1, 'never re-placed');
    assertTagged(PAIR)(sent[0]);
    assert.deepEqual(lookups, [sent[0].clientOrderId]);
  });

  it('an entry bid re-placed after a post-only rejection gets a new tagged id', async (t) => {
    const clock = useVirtualClock(t);
    const PAIR = nextPair();
    const { sent, adapter } = recordingAdapter(PAIR, (_side, _o, n) => (n === 1
      ? { success: false, errorMessage: 'INVALID_LIMIT_PRICE_POST_ONLY' }
      : { success: true, orderId: 'entry-2' }));
    const exec = createOrderExecutor(EXCHANGE, configFor(), exchangeAdapterFixture(adapter), 'BTC-USDC', {}, PAIR);

    const result = await clock.run(exec.placeEntryBid(1000, 100_000, 100_010));

    assert.equal(result.success, true);
    assert.equal(sent.length, 2);
    sent.forEach(assertTagged(PAIR));
    assert.notEqual(sent[0].clientOrderId, sent[1].clientOrderId);
    exec.clearTimers();
  });
});

describe('safeCancelOrder is exposed for untracked orders (startup orphan cancels)', () => {
  it('polls an acknowledged cancel to its terminal status and reports the executed quantity', async (t) => {
    const clock = useVirtualClock(t);
    let polls = 0;
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => (++polls < 3 ? { status: 'OPEN', filledSize: 0 } : { status: 'CANCELLED', filledSize: 0.002, side: 'SELL' }),
    };
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    assert.equal(typeof exec.safeCancelOrder, 'function');
    const result = await clock.run(exec.safeCancelOrder('orphan-1'));
    assert.equal(result.cancelled, true);
    assert.equal(result.filledSize, 0.002);
    assert.equal(polls, 3, 'kept polling until terminal');
    assert.deepEqual(exec.getPendingOrdersList(), [], 'an untracked order is not tracked by the cancel');
  });

  it('reports unresolved when the order never reaches a terminal status', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = { cancelOrder: async () => ({ success: true }), getOrder: async () => ({ status: 'OPEN', filledSize: 0 }) };
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    assert.deepEqual(await clock.run(exec.safeCancelOrder('orphan-2')), { cancelled: false, filled: false, filledSize: 0 });
  });
});

describe('safeCancelOrder — adapter.cancelOrder() rejections (issue #2809)', () => {
  it('queries getOrder and returns filled details when cancelOrder() rejects on an already-filled order', async () => {
    let cancelCalls = 0;
    let getOrderCalls = 0;
    const adapter = {
      cancelOrder: async () => {
        cancelCalls++;
        throw Object.assign(new Error('Crypto.com API error: NO_ACTIVE_ORDER (code: 316)'), { code: 316 });
      },
      getOrder: async () => {
        getOrderCalls++;
        return {
          status: 'FILLED',
          filledSize: 0.015,
          filledValue: 1500,
          averageFilledPrice: 100000,
          totalFees: 3.75,
        };
      },
    };
    const exec = createOrderExecutor('cryptocom', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USD', {});
    const result = await exec.safeCancelOrder('filled-order-1');
    assert.deepEqual(result, {
      cancelled: false,
      filled: true,
      filledSize: 0.015,
      filledValue: 1500,
      averageFilledPrice: 100000,
      totalFees: 3.75,
    });
    assert.equal(cancelCalls, 1, 'stops immediately once getOrder confirms FILLED');
    assert.equal(getOrderCalls, 1);
  });

  it('returns cancelled with fill details when cancelOrder() rejects on an already-cancelled order', async () => {
    const adapter = {
      cancelOrder: async () => {
        throw Object.assign(new Error('Gemini API 400: Bad Request (OrderNotFound)'), { status: 400 });
      },
      getOrder: async () => ({
        status: 'CANCELLED',
        filledSize: 0.004,
        filledValue: 400,
        averageFilledPrice: 100000,
        totalFees: 1.0,
      }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USD', {});
    const result = await exec.safeCancelOrder('cancelled-order-1');
    assert.deepEqual(result, {
      cancelled: true,
      filled: false,
      filledSize: 0.004,
      filledValue: 400,
      averageFilledPrice: 100000,
      totalFees: 1.0,
    });
  });

  it('retries boundedly on transient cancelOrder() rejections while order stays OPEN, then succeeds or returns unresolved', async (t) => {
    const clock = useVirtualClock(t);
    let cancelCalls = 0;
    let getOrderCalls = 0;
    const retryingAdapter = {
      cancelOrder: async () => {
        cancelCalls++;
        if (cancelCalls < 2) throw Object.assign(new Error('Gemini API 503: Service Unavailable'), { status: 503 });
        return { success: true };
      },
      getOrder: async () => {
        getOrderCalls++;
        return cancelCalls < 2
          ? { status: 'OPEN', filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0 };
      },
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(retryingAdapter), 'BTC-USD', {});
    const okResult = await clock.run(exec.safeCancelOrder('transient-ok'));
    assert.equal(okResult.cancelled, true);
    assert.equal(okResult.filled, false);
    assert.equal(cancelCalls, 2);
    assert.equal(getOrderCalls, 2);

    let exhaustedCalls = 0;
    const failingAdapter = {
      cancelOrder: async () => {
        exhaustedCalls++;
        throw Object.assign(new Error('Crypto.com API 503: Service Unavailable'), { status: 503 });
      },
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    };
    const exec2 = createOrderExecutor('cryptocom', baseConfig(), exchangeAdapterFixture(failingAdapter), 'BTC-USD', {});
    const failResult = await clock.run(exec2.safeCancelOrder('transient-fail'));
    assert.deepEqual(failResult, { cancelled: false, filled: false, filledSize: 0 });
    assert.equal(exhaustedCalls, 3, 'initial attempt + maxAckRetries (2)');
  });

  it('propagates auth-denied errors immediately and preserves AUTH_DENIED latching', async () => {
    const authErrors = [
      Object.assign(new Error('Crypto.com API error: IP_ILLEGAL (code: 40103)'), { code: 40103, responseData: { code: 40103 } }),
      Object.assign(new Error('Crypto.com API error: UNAUTHORIZED (code: 40101)'), { code: 40101, responseData: { code: 40101 } }),
      Object.assign(new Error('Gemini API 401: Unauthorized'), { status: 401 }),
      Object.assign(new Error('Gemini API 403: Forbidden'), { status: 403 }),
    ];

    for (const authErr of authErrors) {
      let getOrderCalls = 0;
      let cancelCalls = 0;
      const healthMonitor = createHealthMonitor('cryptocom', REGIME_DEFAULTS);
      const rawAdapter = {
        cancelOrder: async () => { cancelCalls++; throw authErr; },
        getOrder: async () => { getOrderCalls++; return { status: 'FILLED', filledSize: 0.01 }; },
      };
      const instrumented = instrumentAdapterForHealth(rawAdapter, healthMonitor);
      const exec = createOrderExecutor('cryptocom', baseConfig(), instrumented, 'BTC-USD', {});

      await assert.rejects(() => exec.safeCancelOrder('auth-denied-order'), (err) => err === authErr);
      assert.equal(cancelCalls, 1, 'must not retry on auth denial');
      assert.equal(getOrderCalls, 0, 'must not fall through to getOrder on auth denial');
      assert.equal(healthMonitor.getState().mode, 'AUTH_DENIED', 'health monitor must latch AUTH_DENIED');
    }
  });

  it('cancelAllLadderOrders records filled rungs in unbookedFills when cancelOrder() rejects and propagates auth denial', async () => {
    const adapter = {
      cancelOrder: async (orderId) => {
        if (orderId === 'rung-filled') {
          throw Object.assign(new Error('Crypto.com API error: NO_ACTIVE_ORDER (code: 316)'), { code: 316 });
        }
        if (orderId === 'rung-cancelled') {
          throw Object.assign(new Error('Gemini API 400: Bad Request (OrderNotFound)'), { status: 400 });
        }
        return { success: true };
      },
      getOrder: async (orderId) => {
        if (orderId === 'rung-filled') {
          return {
            status: 'FILLED',
            side: 'BUY',
            filledSize: 0.01,
            filledValue: 900,
            averageFilledPrice: 90000,
            totalFees: 2.25,
          };
        }
        return { status: 'CANCELLED', side: 'BUY', filledSize: 0 };
      },
    };
    const exec = createOrderExecutor('cryptocom', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USD', {});
    exec.restorePendingOrder('rung-filled', { type: 'ladder_entry', price: 90000, size: 0.01, sizeUsdc: 900, placedAt: Date.now() });
    exec.restorePendingOrder('rung-cancelled', { type: 'ladder_entry', price: 88000, size: 0.01, sizeUsdc: 880, placedAt: Date.now() });

    const sweep = await exec.cancelAllLadderOrders();
    assert.equal(sweep.cancelled, 1);
    assert.equal(sweep.remainingTracked, 1, 'filled rung stays tracked for polling');
    assert.equal(sweep.unbookedFills.length, 1);
    assert.equal(sweep.unbookedFills[0].orderId, 'rung-filled');
    assert.equal(sweep.unbookedFills[0].filledSize, 0.01);
    assert.equal(sweep.unbookedFills[0].cost, 902.25);

    let authCancelCalls = 0;
    const authErr = Object.assign(new Error('Crypto.com API error: IP_ILLEGAL (code: 40103)'), { code: 40103 });
    const authExec = createOrderExecutor('cryptocom', baseConfig(), exchangeAdapterFixture({
      cancelOrder: async () => { authCancelCalls++; throw authErr; },
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    }), 'BTC-USD', {});
    authExec.restorePendingOrder('rung-1', { type: 'ladder_entry', price: 90000, size: 0.01, sizeUsdc: 900, placedAt: Date.now() });
    authExec.restorePendingOrder('rung-2', { type: 'ladder_entry', price: 88000, size: 0.01, sizeUsdc: 880, placedAt: Date.now() });

    await assert.rejects(() => authExec.cancelAllLadderOrders(), (err) => err === authErr);
    assert.ok(authCancelCalls <= 2, 'starts no cancel once the auth refusal is known');
  });

  /** Run one cancel against an order that never settles, recording when each request went out. */
  const traceUnsettledCancel = async (t, { sweep, success }) => {
    const clock = useVirtualClock(t);
    const start = Date.now();
    const cancels = [];
    const reads = [];
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture({
      cancelOrder: async () => { cancels.push(Date.now() - start); return { success }; },
      getOrder: async () => { reads.push(Date.now() - start); return { status: 'OPEN', filledSize: 0 }; },
    }), 'BTC-USDC', {});
    if (sweep) exec.restorePendingOrder('rung-unsettled', { type: 'ladder_entry', price: 51000, size: 0.01, sizeUsdc: 510, placedAt: Date.now() });
    const result = await clock.run(sweep ? exec.cancelAllLadderOrders() : exec.safeCancelOrder('rung-unsettled'));
    return { cancels, reads, result, exec };
  };

  for (const sweep of [false, true]) {
    const path = sweep ? 'the ladder sweep' : 'a single cancel';
    it(`never re-sends an acknowledged cancel from ${path}`, async (t) => {
      const { cancels, reads, result, exec } = await traceUnsettledCancel(t, { sweep, success: true });
      assert.deepEqual(cancels, [0]);
      assert.deepEqual(reads, [500, 1500, 2500, 3500, 4500, 5500]);
      if (sweep) assert.equal(exec.getPendingLadderOrders().length, 1);
      else assert.deepEqual(result, { cancelled: false, filled: false, filledSize: 0 });
    });

    it(`retries a refused cancel twice from ${path}`, async (t) => {
      const { cancels, reads, result, exec } = await traceUnsettledCancel(t, { sweep, success: false });
      assert.deepEqual(cancels, [0, 1000, 2000]);
      assert.deepEqual(reads, [0, 1000, 2000]);
      if (sweep) assert.equal(exec.getPendingLadderOrders().length, 1);
      else assert.deepEqual(result, { cancelled: false, filled: false, filledSize: 0 });
    });
  }

  it('ladder sweep stops retrying a refused cancel when a later status read is refused for auth', async (t) => {
    const clock = useVirtualClock(t);
    const authErr = Object.assign(new Error('Gemini API 401: Unauthorized'), { status: 401 });
    let cancelCalls = 0;
    let readCalls = 0;
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture({
      cancelOrder: async () => { cancelCalls++; return { success: false }; },
      getOrder: async () => {
        if (++readCalls > 1) throw authErr;
        return { status: 'OPEN', filledSize: 0 };
      },
    }), 'BTC-USD', {});
    exec.restorePendingOrder('rung-auth-retry', { type: 'ladder_entry', price: 51000, size: 0.01, sizeUsdc: 510, placedAt: Date.now() });

    await assert.rejects(() => clock.run(exec.cancelAllLadderOrders()), (err) => err === authErr);
    assert.equal(cancelCalls, 2);
    assert.equal(exec.getPendingLadderOrders().length, 1);
  });

  for (const success of [true, false]) {
    const kind = success ? 'an acknowledged' : 'a refused';
    const authErr = Object.assign(new Error('Gemini API 401: Unauthorized'), { status: 401 });
    const refusedReadExec = () => createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture({
      cancelOrder: async () => ({ success }),
      getOrder: async () => { throw authErr; },
    }), 'BTC-USD', {});

    it(`ladder sweep rethrows an auth refusal from the status read after ${kind} cancel`, async (t) => {
      const clock = useVirtualClock(t);
      const exec = refusedReadExec();
      exec.restorePendingOrder('rung-auth-read', { type: 'ladder_entry', price: 51000, size: 0.01, sizeUsdc: 510, placedAt: Date.now() });
      await assert.rejects(() => clock.run(exec.cancelAllLadderOrders()), (err) => err === authErr);
      assert.equal(exec.getPendingLadderOrders().length, 1);
    });

    it(`single cancel treats an auth refusal from the status read after ${kind} cancel as unknown`, async (t) => {
      const clock = useVirtualClock(t);
      assert.deepEqual(await clock.run(refusedReadExec().safeCancelOrder('order-auth-read')),
        { cancelled: false, filled: false, filledSize: 0 });
    });
  }

  it('recovers filled, cancelled, and transient cancel rejections end-to-end through real Crypto.com and Gemini adapters', async (t) => {
    const clock = useVirtualClock(t);
    const originalFetch = global.fetch;
    const tmpKeys = path.join(os.tmpdir(), `order-exec-cancel-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(tmpKeys, JSON.stringify({ apiKey: 'test-key', apiSecret: 'test-secret' }));

    try {
      // 1. Crypto.com: already-filled (code 316), already-cancelled (40401), transient 503 then fill
      const cryptocom = createCryptocomAdapter(tmpKeys);
      const cryptocomExec = createOrderExecutor('cryptocom', baseConfig(), cryptocom, 'BTC-USD', {});
      let cryptoCancelAttempt = 0;

      global.fetch = fetchFixture(async (_url, opts) => {
        const req = parseFixtureJson(opts.body);
        if (req.method === 'private/cancel-order') {
          if (req.params.order_id === 'c-filled') {
            return { ok: false, status: 500, statusText: 'Internal Server Error', text: async () => JSON.stringify({ code: 316, message: 'NO_ACTIVE_ORDER' }) };
          }
          if (req.params.order_id === 'c-cancelled') {
            return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ code: 40401, message: 'NOT_FOUND' }) };
          }
          cryptoCancelAttempt++;
          return { ok: false, status: 503, statusText: 'Service Unavailable', text: async () => JSON.stringify({ message: 'temporarily unavailable' }) };
        }
        if (req.method === 'private/get-order-detail') {
          if (req.params.order_id === 'c-filled') {
            return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ code: 0, result: { order_info: { order_id: 'c-filled', status: 'FILLED', quantity: '0.02', cumulative_quantity: '0.02', avg_price: '95000', cumulative_value: '1900', cumulative_fee: '3.8' } } }) };
          }
          if (req.params.order_id === 'c-cancelled') {
            return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ code: 0, result: { order_info: { order_id: 'c-cancelled', status: 'CANCELED', quantity: '0.02', cumulative_quantity: '0', avg_price: '0', cumulative_value: '0', cumulative_fee: '0' } } }) };
          }
          return {
            ok: true, status: 200, statusText: 'OK',
            text: async () => JSON.stringify({
              code: 0,
              result: {
                order_info: cryptoCancelAttempt < 2
                  ? { order_id: 'c-transient', status: 'ACTIVE', quantity: '0.02', cumulative_quantity: '0' }
                  : { order_id: 'c-transient', status: 'FILLED', quantity: '0.02', cumulative_quantity: '0.02', avg_price: '94000', cumulative_value: '1880', cumulative_fee: '2' },
              },
            }),
          };
        }
        throw new Error(`unexpected cryptocom method ${req.method}`);
      });

      const cFilled = await clock.run(cryptocomExec.safeCancelOrder('c-filled'));
      assert.deepEqual(cFilled, { cancelled: false, filled: true, filledSize: 0.02, filledValue: 1900, averageFilledPrice: 95000, totalFees: 3.8 });

      const cCancelled = await clock.run(cryptocomExec.safeCancelOrder('c-cancelled'));
      assert.deepEqual(cCancelled, { cancelled: true, filled: false, filledSize: 0, filledValue: 0, averageFilledPrice: 0, totalFees: 0 });

      const cTransient = await clock.run(cryptocomExec.safeCancelOrder('c-transient'));
      assert.deepEqual(cTransient, { cancelled: false, filled: true, filledSize: 0.02, filledValue: 1880, averageFilledPrice: 94000, totalFees: 2 });
      assert.equal(cryptoCancelAttempt, 2);

      // 2. Gemini: already-filled (OrderNotFound HTTP 400), already-cancelled (OrderAlreadyCancelled), transient Maintenance then cancel
      const gemini = createGeminiAdapter(tmpKeys);
      const geminiExec = createOrderExecutor('gemini', baseConfig(), gemini, 'BTC-USD', {});
      let geminiCancelAttempt = 0;

      global.fetch = fetchFixture(async (url, opts) => {
        const endpoint = new URL(url).pathname;
        const payload = JSON.parse(Buffer.from(opts.headers['X-GEMINI-PAYLOAD'], 'base64').toString());
        if (endpoint === '/v1/order/cancel') {
          if (payload.order_id === 'g-filled') {
            return { ok: false, status: 400, statusText: 'Bad Request', text: async () => JSON.stringify({ result: 'error', reason: 'OrderNotFound', message: 'Order g-filled could not be found' }) };
          }
          if (payload.order_id === 'g-cancelled') {
            return { ok: false, status: 400, statusText: 'Bad Request', text: async () => JSON.stringify({ result: 'error', reason: 'OrderAlreadyCancelled', message: 'Order is already cancelled' }) };
          }
          geminiCancelAttempt++;
          if (geminiCancelAttempt === 1) {
            return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ result: 'error', reason: 'Maintenance', message: 'Try again later' }) };
          }
          return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ order_id: 'g-transient', is_cancelled: true }) };
        }
        if (endpoint === '/v1/order/status') {
          if (payload.order_id === 'g-filled') {
            return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ order_id: 'g-filled', symbol: 'btcusd', side: 'sell', is_live: false, is_cancelled: false, original_amount: '0.01', executed_amount: '0.01', avg_execution_price: '96000', timestampms: 1750000000000 }) };
          }
          if (payload.order_id === 'g-cancelled') {
            return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ order_id: 'g-cancelled', symbol: 'btcusd', side: 'sell', is_live: false, is_cancelled: true, original_amount: '0.01', executed_amount: '0.003', avg_execution_price: '96000', timestampms: 1750000000000 }) };
          }
          return {
            ok: true, status: 200, statusText: 'OK',
            text: async () => JSON.stringify(
              geminiCancelAttempt < 2
                ? { order_id: 'g-transient', symbol: 'btcusd', side: 'sell', is_live: true, is_cancelled: false, original_amount: '0.01', executed_amount: '0', avg_execution_price: '0', timestampms: 1750000000000 }
                : { order_id: 'g-transient', symbol: 'btcusd', side: 'sell', is_live: false, is_cancelled: true, original_amount: '0.01', executed_amount: '0', avg_execution_price: '0', timestampms: 1750000000000 },
            ),
          };
        }
        throw new Error(`unexpected gemini endpoint ${endpoint}`);
      });

      const gFilled = await clock.run(geminiExec.safeCancelOrder('g-filled'));
      assert.deepEqual(gFilled, { cancelled: false, filled: true, filledSize: 0.01, filledValue: 960, averageFilledPrice: 96000, totalFees: 0 });

      const gCancelled = await clock.run(geminiExec.safeCancelOrder('g-cancelled'));
      assert.deepEqual(gCancelled, { cancelled: true, filled: false, filledSize: 0.003, filledValue: 288, averageFilledPrice: 96000, totalFees: 0 });

      const gTransient = await clock.run(geminiExec.safeCancelOrder('g-transient'));
      assert.deepEqual(gTransient, { cancelled: true, filled: false, filledSize: 0, filledValue: 0, averageFilledPrice: 0, totalFees: 0 });
      assert.equal(geminiCancelAttempt, 2);
    } finally {
      global.fetch = originalFetch;
      fs.rmSync(tmpKeys, { force: true });
    }
  });
});

describe('checkPendingOrderFills bounded concurrency', () => {
  it('batches getOrder lookups up to 8 concurrent calls and bounds peak concurrency', async () => {
    /** @type {Map<string, PromiseWithResolvers<any>>} */
    const gates = new Map();
    const started = [];
    let inFlight = 0;
    let peakInFlight = 0;

    const adapter = {
      getOrder: async (orderId) => {
        started.push(orderId);
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        const gate = Promise.withResolvers();
        gates.set(orderId, gate);
        try {
          return await gate.promise;
        } finally {
          inFlight--;
        }
      },
      cancelOrder: async () => { throw new Error('cancelOrder should not be called'); },
      placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
      placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
      getOrderFills: async () => [],
    };

    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    for (let i = 0; i < 12; i++) {
      exec.restorePendingOrder(`batch-${i}`, { type: 'entry', placedAt: Date.now() });
    }

    try {
      const pollPromise = exec.checkPendingOrderFills();
      await Promise.resolve();
      assert.equal(started.length, 8, 'first batch must launch 8 concurrent getOrder lookups (fails if sequential)');
      assert.equal(inFlight, 8, 'all 8 lookups in batch 1 must be in flight simultaneously');

      // Resolve batch 1 in reverse order.
      for (let i = 7; i >= 0; i--) {
        gates.get(`batch-${i}`).resolve({ status: 'OPEN', side: 'BUY', filledSize: 0 });
      }
      await new Promise(setImmediate);

      assert.equal(started.length, 12, 'second batch must launch the remaining 4 lookups after batch 1 completes');
      assert.equal(inFlight, 4);
      assert.equal(peakInFlight, 8, 'peak concurrency must remain bounded at 8');

      for (let i = 11; i >= 8; i--) {
        gates.get(`batch-${i}`).resolve({ status: 'OPEN', side: 'BUY', filledSize: 0 });
      }

      const result = await pollPromise;
      assert.equal(result.polled, 12);
      assert.equal(result.statuses.size, 12);
      assert.equal(peakInFlight, 8);
    } finally {
      exec.clearTimers();
    }
  });

  it('preserves deterministic fill booking order, lookupError statuses, polled counts, and body_tp partial watermarks under failures and out-of-order completion', async () => {
    /** @type {Map<string, PromiseWithResolvers<any>>} */
    const gates = new Map();
    const bookedOrderIds = [];
    const cancelledOrderIds = [];
    let pollRound = 1;

    const adapter = {
      getOrder: async (orderId) => {
        if (pollRound === 2) {
          if (orderId === 'ord-tp') return { status: 'OPEN', side: 'SELL', filledSize: 0.002 };
          return { status: 'OPEN', side: 'BUY', filledSize: 0 };
        }
        const gate = Promise.withResolvers();
        gates.set(orderId, gate);
        return gate.promise;
      },
      cancelOrder: async () => { throw new Error('cancelOrder should not be called'); },
      placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
      placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
      getOrderFills: async () => [],
    };

    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
      isAttachedBodyTp: (id) => id === 'ord-tp',
      onFillDetected: (orderId) => { bookedOrderIds.push(orderId); },
      onEntryCancelled: (orderId) => { cancelledOrderIds.push(orderId); },
    });

    const snapshotOrder = ['ord-fill-1', 'ord-err', 'ord-tp', 'ord-fill-2', 'ord-cancel', 'ord-open'];
    exec.restorePendingOrder('ord-fill-1', { type: 'entry', placedAt: Date.now() });
    exec.restorePendingOrder('ord-err', { type: 'entry', placedAt: Date.now() });
    exec.restorePendingOrder('ord-tp', { type: 'body_tp', placedAt: Date.now() });
    exec.restorePendingOrder('ord-fill-2', { type: 'entry', placedAt: Date.now() });
    exec.restorePendingOrder('ord-cancel', { type: 'entry', placedAt: Date.now() });
    exec.restorePendingOrder('ord-open', { type: 'entry', placedAt: Date.now() });

    try {
      const pollPromise = exec.checkPendingOrderFills();
      await Promise.resolve();
      assert.equal(gates.size, 6, 'all 6 lookups must be in flight together');

      // Complete lookups out of snapshot order, with an error completing first and ord-fill-1 completing last.
      const lookupErr = new Error('exchange timeout');
      gates.get('ord-err').reject(lookupErr);
      gates.get('ord-fill-2').resolve({ status: 'FILLED', side: 'BUY', filledSize: 0.02, averageFilledPrice: 90000 });
      gates.get('ord-cancel').resolve({ status: 'CANCELLED', side: 'BUY', filledSize: 0 });
      gates.get('ord-open').resolve({ status: 'OPEN', side: 'BUY', filledSize: 0 });
      gates.get('ord-tp').resolve({ status: 'OPEN', side: 'SELL', filledSize: 0.005 });
      gates.get('ord-fill-1').resolve({ status: 'FILLED', side: 'BUY', filledSize: 0.01, averageFilledPrice: 91000 });

      const first = await pollPromise;
      assert.equal(first.filled, 2);
      assert.equal(first.cancelled, 1);
      assert.equal(first.polled, 5, 'failed lookup must not increment polled liveness count');
      assert.deepEqual(bookedOrderIds, ['ord-fill-1', 'ord-fill-2'], 'fills must book in deterministic snapshot order');
      assert.deepEqual(cancelledOrderIds, ['ord-cancel']);
      assert.deepEqual([...first.statuses.keys()], snapshotOrder, 'statuses map must preserve snapshot order');
      assert.deepEqual(first.statuses.get('ord-err'), { lookupError: lookupErr });
      const firstTp = first.statuses.get('ord-tp');
      assert.ok(firstTp && 'filledSize' in firstTp);
      assert.equal(firstTp.filledSize, 0.005);

      // Second poll under-reports ord-tp filledSize: high-water mark must be preserved.
      pollRound = 2;
      const second = await exec.checkPendingOrderFills();
      const secondTp = second.statuses.get('ord-tp');
      assert.ok(secondTp && 'filledSize' in secondTp);
      assert.equal(secondTp.filledSize, 0.005, 'body_tp partial high-water mark must survive under-reporting');
    } finally {
      exec.clearTimers();
    }
  });
});


describe('placeTakerBuy — a buy that fills at once, never above a set price', () => {
  const { loadPlacementIntents, getBlockingPlacementIntents } = require('../src/storage/placement-intent-storage');

  const EXCHANGE = 'coinbase';
  const BOUGHT = 0.001998; // $100 at the 50,050 limit
  const filled = { status: 'FILLED', side: 'BUY', completionPercentage: 100, filledSize: BOUGHT, filledValue: 99.9, averageFilledPrice: 50_000, totalFees: 0.15 };
  const resting = (filledSize = 0) => ({ status: 'OPEN', side: 'BUY', completionPercentage: filledSize / BOUGHT * 100, filledSize });
  const cancelledWith = (filledSize) => ({ status: 'CANCELLED', side: 'BUY', completionPercentage: filledSize / BOUGHT * 100, filledSize });

  // One fund per test: an unresolved placement leaves its intent blocking that fund.
  let fundSeq = 0;
  /**
   * @param {import('node:test').TestContext} t
   * @param {import('./helpers/exchange-adapter-fixture').AdapterFixture} [adapter]
   */
  const setup = (t, adapter = {}) => {
    const clock = useVirtualClock(t);
    const pair = `TAKER-BUY-TEST-${++fundSeq}`;
    const placed = [];
    const fills = [];
    const cancelledEntries = [];
    const exec = createOrderExecutor(EXCHANGE, baseConfig(), exchangeAdapterFixture({
      getOrder: async () => filled,
      placeLimitBuy: async (_productId, size, price, options = {}) => {
        placed.push({ size, price, postOnly: options.postOnly, clientOrderId: options.clientOrderId });
        return { success: true, orderId: `taker-${placed.length}` };
      },
      ...adapter,
    }), 'BTC-USDC', {
      onFillDetected: (orderId, status) => { fills.push({ orderId, filledSize: status.filledSize }); },
      onEntryCancelled: (orderId, info) => { cancelledEntries.push({ orderId, ...info }); },
    }, pair);
    t.after(() => exec.clearTimers());
    return { clock, pair, placed, fills, cancelledEntries, exec, intents: () => loadPlacementIntents(EXCHANGE, pair) };
  };

  it('places one crossing limit buy and books its fill once', async (t) => {
    const { clock, placed, fills, exec, intents } = setup(t);

    const result = await clock.run(exec.placeTakerBuy(100, 50_000));

    assert.equal(placed.length, 1);
    assert.equal(placed[0].price, 50_050);
    assert.ok(Math.abs(placed[0].size - 100 / 50_050) < 1e-8);
    assert.equal(placed[0].postOnly, false);
    assert.deepEqual(result, { success: true, filled: true, orderId: 'taker-1', price: 50_050, assetQty: BOUGHT });
    assert.deepEqual(fills, [{ orderId: 'taker-1', filledSize: BOUGHT }]);
    assert.equal(exec.getPendingCounts().entries, 0);
    assert.deepEqual(intents(), []);

    await clock.advance(11_000);
    assert.equal(fills.length, 1, 'the 10 second check finds nothing left to book');
  });

  it('hands the accepted order over while its placement intent is on disk and the order is tracked', async (t) => {
    const { clock, placed, exec, intents } = setup(t);
    const handOffs = [];

    await clock.run(exec.placeTakerBuy(100, 50_000, {
      onAccepted: (accepted) => {
        handOffs.push({ accepted, intents: intents(), tracked: exec.getPendingEntries().has(accepted.orderId) });
      },
    }));

    assert.equal(handOffs.length, 1);
    const [{ accepted, intents: [intent, ...others], tracked }] = handOffs;
    assert.deepEqual(accepted, { orderId: 'taker-1', price: 50_050, assetQty: BOUGHT, staleMs: 10_000 });
    assert.equal(tracked, true, 'a fill reported while the intent is being cleared must find the order');
    assert.deepEqual(others, []);
    assert.equal(intent.action, 'entry_bid');
    assert.equal(intent.side, 'buy');
    assert.equal(intent.staleMs, 10_000);
    assert.equal(intent.sizeUsdc, 100);
    assert.equal(intent.clientOrderId, placed[0].clientOrderId);
    assert.deepEqual(intents(), [], 'released once the order has an owner');
  });

  it('leaves a fill the WebSocket already booked during the wait alone', async (t) => {
    const { clock, fills, exec } = setup(t);
    const pending = exec.placeTakerBuy(100, 50_000);
    await clock.advance(300);
    assert.equal(exec.getPendingCounts().entries, 1);
    exec.handleOrderFill('taker-1'); // what the engine does once it has booked the WebSocket fill

    const result = await clock.run(pending);

    assert.equal(result.success, true);
    assert.equal(result.filled, true);
    assert.deepEqual(fills, []);
    await clock.advance(11_000);
    assert.deepEqual(fills, []);
  });

  it('cancels the unfilled rest after 10 seconds, not before, and books the filled half', async (t) => {
    const half = BOUGHT / 2;
    const cancels = [];
    const { clock, placed, fills, cancelledEntries, exec } = setup(t, {
      getOrder: async () => (cancels.length ? cancelledWith(half) : resting(half)),
      cancelOrder: async (orderId) => { cancels.push(orderId); return { success: true }; },
    });

    const result = await clock.run(exec.placeTakerBuy(100, 50_000));
    assert.equal(result.success, true);
    assert.equal(result.filled, undefined);
    assert.equal(exec.getPendingCounts().entries, 1);

    await clock.advance(8_250); // 9 s after placement
    assert.deepEqual(cancels, []);
    await clock.advance(1_000);
    assert.deepEqual(cancels, ['taker-1']);
    await clock.advance(600); // the cancel is confirmed by a second read
    assert.deepEqual(fills, [{ orderId: 'taker-1', filledSize: half }]);
    assert.deepEqual(cancelledEntries, [{ orderId: 'taker-1', filledSize: half }]);
    assert.equal(exec.getPendingCounts().entries, 0);
    assert.equal(placed.length, 1, 'the rest is not bought again');
  });

  it('keeps tracking an order it could not look up, and books it at the 10 second check', async (t) => {
    let readable = false;
    const { clock, fills, exec } = setup(t, {
      getOrder: async () => { if (!readable) throw new Error('order lookup down'); return filled; },
    });
    const result = await clock.run(exec.placeTakerBuy(100, 50_000));
    assert.equal(result.success, true);
    assert.equal(result.filled, undefined);
    assert.equal(exec.getPendingCounts().entries, 1);

    readable = true;
    await clock.advance(10_000);
    assert.deepEqual(fills, [{ orderId: 'taker-1', filledSize: BOUGHT }]);
  });

  it('books what an order bought before the exchange cancelled its rest', async (t) => {
    const { clock, fills, exec } = setup(t, { getOrder: async () => cancelledWith(0.0005) });
    const result = await clock.run(exec.placeTakerBuy(100, 50_000));
    assert.equal(result.success, true, 'an order that bought something is not a failed one');
    await clock.advance(10_000);
    assert.deepEqual(fills, [{ orderId: 'taker-1', filledSize: 0.0005 }]);
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  it('reports an order cancelled before it bought anything, and does not try again', async (t) => {
    const { clock, placed, fills, cancelledEntries, exec } = setup(t, { getOrder: async () => cancelledWith(0) });

    const result = await clock.run(exec.placeTakerBuy(100, 50_000));

    assert.equal(result.success, false);
    assert.ok(result.errorMessage);
    assert.equal(result.pending, undefined);
    assert.deepEqual(cancelledEntries, [{ orderId: 'taker-1', filledSize: 0 }]);
    assert.equal(exec.getPendingCounts().entries, 0);
    await clock.advance(11_000);
    assert.equal(placed.length, 1);
    assert.deepEqual(fills, []);
    assert.equal(cancelledEntries.length, 1);
  });

  it('never buys from the fund\'s own take-profit', async (t) => {
    const { clock, placed, exec } = setup(t);
    exec.restoreBodyTpOrder('body-far', 'tp-far', 0.002, 60_000);
    exec.restoreBodyTpOrder('body-near', 'tp-near', 0.002, 50_000);

    const refused = await clock.run(exec.placeTakerBuy(100, 50_000));
    assert.equal(refused.success, false);
    assert.equal(refused.ownSell, true);
    assert.equal(placed.length, 0);

    exec.restoreBodyTpOrder('body-near', 'tp-near', 0.002, 50_020);
    const below = await clock.run(exec.placeTakerBuy(100, 50_000));
    assert.equal(below.success, true);
    assert.equal(placed[0].price, 50_019.99, 'one tick below the take-profit');
  });

  it('sends nothing when entries are closed or there is no ask', async (t) => {
    const { exec, placed, intents } = setup(t);
    const closed = await exec.placeTakerBuy(100, 50_000, { isAdmitted: () => false });
    assert.equal(closed.success, false);
    assert.equal(closed.notAdmitted, true);
    assert.deepEqual(await exec.placeTakerBuy(100, 0), { success: false, errorMessage: 'invalid ask' });
    assert.equal(placed.length, 0);
    assert.deepEqual(intents(), []);
  });

  it('reports a clean rejection once, leaving nothing tracked and nothing blocking', async (t) => {
    let calls = 0;
    const { clock, exec, intents } = setup(t, {
      placeLimitBuy: async () => { calls++; return { success: false, errorMessage: 'INSUFFICIENT_FUND' }; },
    });
    const handedOff = [];
    const result = await clock.run(exec.placeTakerBuy(100, 50_000, { onAccepted: ({ orderId }) => { handedOff.push(orderId); } }));
    assert.deepEqual(result, { success: false, errorMessage: 'INSUFFICIENT_FUND' });
    assert.equal(calls, 1);
    assert.deepEqual(handedOff, []);
    assert.equal(exec.getPendingCounts().total, 0);
    assert.deepEqual(intents(), []);
  });

  describe('when the exchange\'s answer is lost', () => {
    /** @type {NonNullable<import('./helpers/exchange-adapter-fixture').AdapterFixture['placeLimitBuy']>} */
    const lost = async (_productId, _size, _price, options) => {
      throw Object.assign(new Error('socket disconnected'), { status: 'unknown', unknownOutcome: true, clientOrderId: options?.clientOrderId });
    };

    it('stays pending behind a blocking intent when the order cannot be looked up', async (t) => {
      const { clock, pair, fills, exec } = setup(t, {
        placeLimitBuy: lost,
        findOrderByClientOrderId: async () => { throw new Error('lookup down'); },
      });
      const result = await clock.run(exec.placeTakerBuy(100, 50_000));
      assert.equal(result.success, false);
      assert.equal(result.pending, true);
      const [blocking, ...others] = getBlockingPlacementIntents(EXCHANGE, pair);
      assert.equal(blocking.id, result.intentId);
      assert.deepEqual(others, []);
      assert.equal(exec.getPendingCounts().total, 0);
      assert.deepEqual(fills, []);
    });

    it('hands over and books an order found by its client order id', async (t) => {
      const { clock, fills, exec, intents } = setup(t, {
        placeLimitBuy: lost,
        findOrderByClientOrderId: async () => ({ orderId: 'found-1', status: 'FILLED', filledSize: BOUGHT, originalSize: BOUGHT }),
      });
      const handedOff = [];
      const result = await clock.run(exec.placeTakerBuy(100, 50_000, { onAccepted: (accepted) => { handedOff.push(accepted); } }));
      assert.deepEqual(result, { success: true, filled: true, orderId: 'found-1', price: 50_050, assetQty: BOUGHT });
      assert.deepEqual(handedOff, [{ orderId: 'found-1', price: 50_050, assetQty: BOUGHT, staleMs: 10_000 }]);
      assert.deepEqual(fills, [{ orderId: 'found-1', filledSize: BOUGHT }]);
      assert.deepEqual(intents(), []);
    });
  });

  it('leaves an order its owner could not record to placement recovery alone', async (t) => {
    const { clock, pair, placed, fills, cancelledEntries, exec } = setup(t);
    const result = await clock.run(exec.placeTakerBuy(100, 50_000, { onAccepted: () => { throw new Error('disk full'); } }));

    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    const [blocking] = getBlockingPlacementIntents(EXCHANGE, pair);
    assert.equal(blocking.id, result.intentId);
    assert.equal(blocking.orderId, 'taker-1', 'recovery adopts the accepted order from its intent');
    assert.equal(exec.getPendingCounts().total, 0);
    await clock.advance(11_000);
    assert.equal(placed.length, 1);
    assert.deepEqual(fills, [], 'no second path books it');
    assert.deepEqual(cancelledEntries, []);
  });
});

describe('checkPendingOrderFills open-orders snapshot-first', () => {
  const { markIncomplete } = require('../src/adapters/base-adapter');

  /**
   * @param {Partial<import('../src/types').OpenOrder> & {orderId: string}} fields
   * @returns {import('../src/types').OpenOrder}
   */
  const openOrder = (fields) => ({
    productId: 'BTC-USDC',
    side: 'BUY',
    status: 'OPEN',
    size: 0.01,
    originalSize: 0.01,
    price: 90000,
    filledSize: 0,
    filledSizeKnown: true,
    createdTime: '2026-01-01T00:00:00.000Z',
    ...fields,
  });

  it('satisfies untouched resting entries, ladder rungs, and attached body TPs in 1 getOpenOrders call and 0 getOrder calls across all exchanges', async () => {
    for (const [exchange, productId] of [['coinbase', 'BTC-USDC'], ['gemini', 'BTC-USD'], ['cryptocom', 'BTC-USD']]) {
      let openOrdersCalls = 0;
      const openOrdersArgs = [];
      const getOrderCalls = [];
      const openSnapshot = [
        openOrder({ orderId: 'entry-1', productId, side: 'BUY', size: 0.01, originalSize: 0.01, price: 90000 }),
        openOrder({ orderId: 'ladder-1', productId, side: 'BUY', size: 0.02, originalSize: 0.02, price: 89000 }),
        openOrder({ orderId: 'tp-1', productId, side: 'SELL', size: 0.015, originalSize: 0.015, price: 95000 }),
      ];
      const adapter = {
        getOpenOrders: async (pid) => {
          openOrdersCalls++;
          openOrdersArgs.push(pid);
          return openSnapshot;
        },
        getOrder: async (orderId) => {
          getOrderCalls.push(orderId);
          return { status: 'OPEN', side: 'BUY', filledSize: 0 };
        },
        cancelOrder: async () => { throw new Error('cancelOrder should not be called'); },
        placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
        placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
        getOrderFills: async () => [],
      };

      const exec = createOrderExecutor(exchange, baseConfig(), exchangeAdapterFixture(adapter), productId, {
        isAttachedBodyTp: (id) => id === 'tp-1',
      });
      exec.restorePendingOrder('entry-1', { type: 'entry', placedAt: Date.now() });
      exec.restorePendingOrder('ladder-1', { type: 'ladder_entry', placedAt: Date.now() });
      exec.restorePendingOrder('tp-1', { type: 'body_tp', placedAt: Date.now() });

      try {
        const result = await exec.checkPendingOrderFills();
        assert.equal(openOrdersCalls, 1, `${exchange}: must fetch exactly 1 getOpenOrders snapshot`);
        assert.deepEqual(openOrdersArgs, [productId], `${exchange}: must pass productId to getOpenOrders`);
        assert.deepEqual(getOrderCalls, [], `${exchange}: quiet tick must issue 0 getOrder calls`);
        assert.equal(result.polled, 3, `${exchange}: each snapshot-verified order must increment polled`);
        assert.equal(result.filled, 0);
        assert.equal(result.cancelled, 0);
        assert.deepEqual([...result.statuses.keys()], ['entry-1', 'ladder-1', 'tp-1']);
        const tpStatus = result.statuses.get('tp-1');
        assert.ok(tpStatus && 'status' in tpStatus);
        assert.equal(tpStatus.status, 'OPEN');
        assert.equal(tpStatus.filledSize, 0);
      } finally {
        exec.clearTimers();
      }
    }
  });

  it('fetches targeted getOrder details only for absent, non-open, or advancing-partial orders and books fills from OrderDetails', async () => {
    let openOrdersCalls = 0;
    const getOrderCalls = [];
    const booked = [];
    const cancelledEntries = [];

    const adapter = {
      getOpenOrders: async () => {
        openOrdersCalls++;
        return [
          openOrder({ orderId: 'quiet-1', side: 'BUY', size: 0.01, originalSize: 0.01, price: 90000 }),
          openOrder({ orderId: 'partial-adv', side: 'BUY', size: 0.005, originalSize: 0.01, price: 89500, filledSize: 0.005 }),
          openOrder({ orderId: 'non-open', side: 'BUY', status: 'CANCELLED', size: 0, originalSize: 0.01, price: 89000 }),
          openOrder({ orderId: 'quiet-tp', side: 'SELL', size: 0.01, originalSize: 0.01, price: 95000 }),
        ];
      },
      getOrder: async (orderId) => {
        getOrderCalls.push(orderId);
        if (orderId === 'absent-filled') {
          return {
            orderId,
            productId: 'BTC-USDC',
            side: 'BUY',
            status: 'FILLED',
            filledSize: 0.01,
            filledValue: 900,
            averageFilledPrice: 90000,
            completionPercentage: 100,
            totalFees: 1.35,
            createdTime: '2026-01-01T00:00:00.000Z',
          };
        }
        if (orderId === 'partial-adv') {
          return {
            orderId,
            productId: 'BTC-USDC',
            side: 'BUY',
            status: 'PARTIALLY_FILLED',
            filledSize: 0.005,
            filledValue: 447.5,
            averageFilledPrice: 89500,
            completionPercentage: 50,
            totalFees: 0.67,
            createdTime: '2026-01-01T00:00:00.000Z',
          };
        }
        if (orderId === 'non-open') {
          return {
            orderId,
            productId: 'BTC-USDC',
            side: 'BUY',
            status: 'CANCELLED',
            filledSize: 0,
            filledValue: 0,
            averageFilledPrice: 0,
            completionPercentage: 0,
            totalFees: 0,
            createdTime: '2026-01-01T00:00:00.000Z',
          };
        }
        throw new Error(`unexpected getOrder(${orderId})`);
      },
      cancelOrder: async () => { throw new Error('cancelOrder should not be called'); },
      placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
      placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
      getOrderFills: async () => [],
    };

    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
      isAttachedBodyTp: (id) => id === 'quiet-tp',
      onFillDetected: (orderId, fill) => { booked.push({ orderId, fill }); },
      onEntryCancelled: (orderId, info) => { cancelledEntries.push({ orderId, info }); },
    });

    const snapshotOrder = ['quiet-1', 'absent-filled', 'partial-adv', 'non-open', 'quiet-tp'];
    exec.restorePendingOrder('quiet-1', { type: 'ladder_entry', placedAt: Date.now() });
    exec.restorePendingOrder('absent-filled', { type: 'entry', placedAt: Date.now() });
    exec.restorePendingOrder('partial-adv', { type: 'ladder_entry', placedAt: Date.now() });
    exec.restorePendingOrder('non-open', { type: 'entry', placedAt: Date.now() });
    exec.restorePendingOrder('quiet-tp', { type: 'body_tp', placedAt: Date.now() });

    try {
      const result = await exec.checkPendingOrderFills();
      assert.equal(openOrdersCalls, 1);
      assert.deepEqual(getOrderCalls, ['absent-filled', 'partial-adv', 'non-open']);
      assert.equal(result.filled, 1);
      assert.equal(result.cancelled, 1);
      assert.equal(result.polled, 5);
      assert.deepEqual([...result.statuses.keys()], snapshotOrder, 'statuses map must preserve snapshot order');
      assert.equal(booked.length, 2);
      assert.equal(booked[0].orderId, 'absent-filled');
      assert.equal(booked[0].fill.filledValue, 900);
      assert.equal(booked[0].fill.averageFilledPrice, 90000);
      assert.equal(booked[0].fill.totalFees, 1.35);
      assert.equal(booked[1].orderId, 'partial-adv');
      assert.equal(booked[1].fill.isPartialFill, true);
      assert.equal(booked[1].fill.filledValue, 447.5);
      assert.equal(booked[1].fill.totalFees, 0.67);
      assert.deepEqual(cancelledEntries, [{ orderId: 'non-open', info: { filledSize: 0 } }]);
    } finally {
      exec.clearTimers();
    }
  });

  it('skips getOrder for non-advancing partials unless retryable or regressed, and always polls attached body TPs with any partial history', async () => {
    const getOrderCalls = [];
    let failEntryRetryOnce = true;
    let snapshotBodyTpFilled = 0.004;
    /** @type {Partial<import('../src/types').OpenOrder>} */
    let retryableSummary = { status: 'PARTIALLY_FILLED', size: 0.007, filledSize: 0.003, filledSizeKnown: true };
    /** @type {Partial<import('../src/types').OpenOrder>} */
    let settledSummary = { status: 'PARTIALLY_FILLED', size: 0.006, filledSize: 0.004, filledSizeKnown: true };
    const booked = [];

    const adapter = {
      getOpenOrders: async () => [
        openOrder({ orderId: 'entry-settled-partial', side: 'BUY', originalSize: 0.01, price: 90000, ...settledSummary }),
        openOrder({ orderId: 'entry-retryable', side: 'BUY', originalSize: 0.01, price: 89000, ...retryableSummary }),
        openOrder({ orderId: 'detached-tp', side: 'SELL', status: 'PARTIALLY_FILLED', size: 0.008, originalSize: 0.01, price: 95000, filledSize: 0.002 }),
        openOrder({ orderId: 'attached-tp', side: 'SELL', status: 'OPEN', size: 0.01 - snapshotBodyTpFilled, originalSize: 0.01, price: 96000, filledSize: snapshotBodyTpFilled }),
      ],
      getOrder: async (orderId) => {
        getOrderCalls.push(orderId);
        if (orderId === 'entry-settled-partial') return { status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.004, filledValue: 360, averageFilledPrice: 90000, totalFees: 0.5 };
        if (orderId === 'entry-retryable') return { status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.003, filledValue: 267, averageFilledPrice: 89000, totalFees: 0.4 };
        if (orderId === 'detached-tp') return { status: 'PARTIALLY_FILLED', side: 'SELL', filledSize: 0.002, filledValue: 190, averageFilledPrice: 95000, totalFees: 0.3 };
        if (orderId === 'attached-tp') return { status: 'OPEN', side: 'SELL', filledSize: snapshotBodyTpFilled, filledValue: snapshotBodyTpFilled * 96000, averageFilledPrice: 96000, totalFees: 0.2 };
        throw new Error(`unexpected getOrder(${orderId})`);
      },
      cancelOrder: async () => { throw new Error('cancelOrder should not be called'); },
      placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
      placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
      getOrderFills: async () => [],
    };

    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
      isAttachedBodyTp: (id) => id === 'attached-tp',
      onFillDetected: (orderId, fill) => {
        booked.push({ orderId, filledSize: fill.filledSize });
        if (orderId === 'entry-retryable' && failEntryRetryOnce) {
          failEntryRetryOnce = false;
          return Promise.resolve(false);
        }
        return Promise.resolve(true);
      },
    });
    exec.restorePendingOrder('entry-settled-partial', { type: 'entry', placedAt: Date.now() });
    exec.restorePendingOrder('entry-retryable', { type: 'ladder_entry', placedAt: Date.now() });
    exec.restorePendingOrder('detached-tp', { type: 'body_tp', placedAt: Date.now() });
    exec.restorePendingOrder('attached-tp', { type: 'body_tp', placedAt: Date.now() });

    try {
      // Tick 1: all 4 orders have advancing partials (known=0) -> all 4 hit getOrder.
      // entry-retryable gets partial 0.003 and onFillDetected returns false -> queued in retryablePartials.
      await exec.checkPendingOrderFills();
      await new Promise(setImmediate); // flush async onFillDetected outcomes
      assert.deepEqual(getOrderCalls, ['entry-settled-partial', 'entry-retryable', 'detached-tp', 'attached-tp']);
      getOrderCalls.length = 0;

      // Tick 2: entry-settled-partial and detached-tp match known positive partials and are NOT retryable -> skip getOrder.
      // entry-retryable open-order summary regresses to stale OPEN/0 while getOrder still reports 0.003 ->
      // must NOT skip detail, must call getOrder and retry booking.
      // attached-tp has known partial > 0 -> must call getOrder even when snapshot under-reports filledSize=0.
      retryableSummary = { status: 'OPEN', size: 0.01, filledSize: 0, filledSizeKnown: true };
      snapshotBodyTpFilled = 0;
      const tick2 = await exec.checkPendingOrderFills();
      await new Promise(setImmediate);
      assert.deepEqual(getOrderCalls, ['entry-retryable', 'attached-tp']);
      assert.equal(tick2.polled, 4);
      const attachedStatus = tick2.statuses.get('attached-tp');
      assert.ok(attachedStatus && 'filledSize' in attachedStatus);
      assert.equal(attachedStatus.filledSize, 0.004, 'attached body_tp watermark must survive snapshot under-reporting');
      assert.equal(booked.filter(b => b.orderId === 'entry-retryable').length, 2, 'retryable partial must be re-offered via getOrder even when summary says OPEN/0');
      getOrderCalls.length = 0;

      // Tick 3: entry-retryable succeeded on tick 2 (no longer in retryablePartials),
      // but its summary STILL says OPEN/0 against known positive 0.003, and
      // entry-settled-partial also regresses to OPEN/0 against known positive 0.004 ->
      // both must fall back to getOrder rather than trusting a regressed 0 summary.
      settledSummary = { status: 'OPEN', size: 0.01, filledSize: 0, filledSizeKnown: true };
      const tick3 = await exec.checkPendingOrderFills();
      assert.deepEqual(getOrderCalls, ['entry-settled-partial', 'entry-retryable', 'attached-tp']);
      assert.equal(tick3.polled, 4);
      getOrderCalls.length = 0;

      // Tick 4: once summaries match the known positive watermarks again, only attached-tp needs getOrder.
      settledSummary = { status: 'PARTIALLY_FILLED', size: 0.006, filledSize: 0.004, filledSizeKnown: true };
      retryableSummary = { status: 'PARTIALLY_FILLED', size: 0.007, filledSize: 0.003, filledSizeKnown: true };
      const tick4 = await exec.checkPendingOrderFills();
      assert.deepEqual(getOrderCalls, ['attached-tp']);
      assert.equal(tick4.polled, 4);
    } finally {
      exec.clearTimers();
    }
  });

  it('falls back to getOrder when adapter open-orders responses omit, corrupt, or contradict filled amounts even before a watermark', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const { fetchFixture } = require('./helpers/fetch-fixture');
    const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');
    const { createGeminiAdapter } = require('../src/adapters/gemini/api');
    const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

    const origFetch = global.fetch;
    const tempFiles = [];
    const writeTmp = (name, obj) => {
      const p = path.join(os.tmpdir(), `${name}-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(p, JSON.stringify(obj));
      tempFiles.push(p);
      return p;
    };

    try {
      // 1. Coinbase: missing filled_size, malformed filled_size, and PARTIALLY_FILLED with 0 must all fall back to getOrder,
      //    while explicit OPEN + filled_size "0" takes the fast path.
      const { privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });
      const cbAdapter = createCoinbaseAdapter(writeTmp('cb-snap', { name: 'organizations/t/apiKeys/k', privateKey }));
      const cbDetailRequests = [];
      global.fetch = fetchFixture(async (url) => {
        const u = String(url);
        if (u.includes('/orders/historical/batch')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              orders: [
                {
                  order_id: 'cb-quiet',
                  product_id: 'BTC-USDC',
                  side: 'BUY',
                  status: 'OPEN',
                  filled_size: '0',
                  created_time: '2026-01-01T00:00:00Z',
                  order_configuration: { limit_limit_gtc: { base_size: '0.01', limit_price: '90000' } },
                },
                {
                  order_id: 'cb-missing-amt',
                  product_id: 'BTC-USDC',
                  side: 'BUY',
                  status: 'OPEN',
                  created_time: '2026-01-01T00:00:00Z',
                  order_configuration: { limit_limit_gtc: { base_size: '0.01', limit_price: '90000' } },
                },
                {
                  order_id: 'cb-malformed-amt',
                  product_id: 'BTC-USDC',
                  side: 'BUY',
                  status: 'OPEN',
                  filled_size: 'N/A',
                  created_time: '2026-01-01T00:00:00Z',
                  order_configuration: { limit_limit_gtc: { base_size: '0.01', limit_price: '90000' } },
                },
                {
                  order_id: 'cb-inconsistent',
                  product_id: 'BTC-USDC',
                  side: 'BUY',
                  status: 'PARTIALLY_FILLED',
                  filled_size: '0',
                  created_time: '2026-01-01T00:00:00Z',
                  order_configuration: { limit_limit_gtc: { base_size: '0.01', limit_price: '90000' } },
                },
              ],
              has_next: false,
            }),
          };
        }
        const m = /\/orders\/historical\/([^?]+)/.exec(u);
        assert.ok(m, `unexpected Coinbase URL: ${u}`);
        cbDetailRequests.push(m[1]);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            order: {
              order_id: m[1],
              product_id: 'BTC-USDC',
              side: 'BUY',
              status: 'PARTIALLY_FILLED',
              filled_size: '0.003',
              filled_value: '270',
              average_filled_price: '90000',
              completion_percentage: '30',
              total_fees: '0.27',
              created_time: '2026-01-01T00:00:00Z',
            },
          }),
        };
      });

      const cbBooked = [];
      const cbExec = createOrderExecutor('coinbase', baseConfig(), cbAdapter, 'BTC-USDC', {
        onFillDetected: (orderId, fill) => { cbBooked.push({ orderId, filledSize: fill.filledSize }); },
      });
      cbExec.restorePendingOrder('cb-quiet', { type: 'entry', placedAt: Date.now() });
      cbExec.restorePendingOrder('cb-missing-amt', { type: 'entry', placedAt: Date.now() });
      cbExec.restorePendingOrder('cb-malformed-amt', { type: 'ladder_entry', placedAt: Date.now() });
      cbExec.restorePendingOrder('cb-inconsistent', { type: 'entry', placedAt: Date.now() });
      try {
        const res = await cbExec.checkPendingOrderFills();
        assert.equal(res.polled, 4);
        assert.deepEqual(cbDetailRequests, ['cb-missing-amt', 'cb-malformed-amt', 'cb-inconsistent']);
        assert.deepEqual(cbBooked.map(b => b.orderId), ['cb-missing-amt', 'cb-malformed-amt', 'cb-inconsistent']);
      } finally {
        cbExec.clearTimers();
      }

      // 2. Gemini: absent executed_amount and inconsistent remaining_amount < original_amount with executed_amount "0"
      //    must fall back to getOrder, while explicit executed_amount "0" with matching remaining_amount takes fast path.
      const gemAdapter = createGeminiAdapter(writeTmp('gem-snap', { apiKey: 'test-key', apiSecret: 'test-secret' }));
      const gemDetailRequests = [];
      global.fetch = fetchFixture(async (url, opts) => {
        const u = String(url);
        if (u.endsWith('/v1/orders')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify([
              { order_id: '701', symbol: 'btcusd', side: 'buy', is_live: true, executed_amount: '0', original_amount: '0.01', remaining_amount: '0.01', price: '90000', timestampms: 1750000000000 },
              { order_id: '702', symbol: 'btcusd', side: 'buy', is_live: true, original_amount: '0.01', remaining_amount: '0.01', price: '90000', timestampms: 1750000000000 },
              { order_id: '703', symbol: 'btcusd', side: 'buy', is_live: true, executed_amount: '0', original_amount: '0.01', remaining_amount: '0.007', price: '90000', timestampms: 1750000000000 },
            ]),
          };
        }
        assert.ok(u.endsWith('/v1/order/status'), `unexpected Gemini URL: ${u}`);
        const payload = JSON.parse(Buffer.from(opts.headers['X-GEMINI-PAYLOAD'], 'base64').toString('utf8'));
        gemDetailRequests.push(String(payload.order_id));
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({
            order_id: payload.order_id,
            symbol: 'btcusd',
            side: 'buy',
            is_live: true,
            executed_amount: '0.003',
            original_amount: '0.01',
            remaining_amount: '0.007',
            avg_execution_price: '90000',
            price: '90000',
            timestampms: 1750000000000,
          }),
        };
      });

      const gemBooked = [];
      const gemExec = createOrderExecutor('gemini', baseConfig(), gemAdapter, 'BTC-USD', {
        onFillDetected: (orderId, fill) => { gemBooked.push({ orderId, filledSize: fill.filledSize }); },
      });
      gemExec.restorePendingOrder('701', { type: 'entry', placedAt: Date.now() });
      gemExec.restorePendingOrder('702', { type: 'entry', placedAt: Date.now() });
      gemExec.restorePendingOrder('703', { type: 'ladder_entry', placedAt: Date.now() });
      try {
        const res = await gemExec.checkPendingOrderFills();
        assert.equal(res.polled, 3);
        assert.deepEqual(gemDetailRequests, ['702', '703']);
        assert.deepEqual(gemBooked.map(b => b.orderId), ['702', '703']);
      } finally {
        gemExec.clearTimers();
      }

      // 3. Crypto.com: absent cumulative_quantity/filled_quantity must fall back to getOrder,
      //    while explicit cumulative_quantity "0" takes the fast path.
      const cdcAdapter = createCryptocomAdapter(writeTmp('cdc-snap', { apiKey: 'test-key', apiSecret: 'test-secret' }));
      const cdcDetailRequests = [];
      global.fetch = fetchFixture(async (url, opts) => {
        const body = JSON.parse(String(opts.body));
        if (body.method === 'private/get-open-orders') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify({
              code: 0,
              result: {
                data: [
                  { order_id: 'cdc-quiet', instrument_name: 'BTC_USD', side: 'BUY', status: 'ACTIVE', quantity: '0.01', cumulative_quantity: '0', price: '90000', create_time: 1750000000000 },
                  { order_id: 'cdc-missing-amt', instrument_name: 'BTC_USD', side: 'BUY', status: 'ACTIVE', quantity: '0.01', price: '90000', create_time: 1750000000000 },
                ],
              },
            }),
          };
        }
        assert.equal(body.method, 'private/get-order-detail');
        cdcDetailRequests.push(String(body.params.order_id));
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({
            code: 0,
            result: {
              order_info: {
                order_id: body.params.order_id,
                instrument_name: 'BTC_USD',
                side: 'BUY',
                status: 'ACTIVE',
                quantity: '0.01',
                cumulative_quantity: '0.003',
                avg_price: '90000',
                cumulative_value: '270',
                create_time: 1750000000000,
              },
            },
          }),
        };
      });

      const cdcBooked = [];
      const cdcExec = createOrderExecutor('cryptocom', baseConfig(), cdcAdapter, 'BTC-USD', {
        onFillDetected: (orderId, fill) => { cdcBooked.push({ orderId, filledSize: fill.filledSize }); },
      });
      cdcExec.restorePendingOrder('cdc-quiet', { type: 'entry', placedAt: Date.now() });
      cdcExec.restorePendingOrder('cdc-missing-amt', { type: 'entry', placedAt: Date.now() });
      try {
        const res = await cdcExec.checkPendingOrderFills();
        assert.equal(res.polled, 2);
        assert.deepEqual(cdcDetailRequests, ['cdc-missing-amt']);
        assert.deepEqual(cdcBooked.map(b => b.orderId), ['cdc-missing-amt']);
      } finally {
        cdcExec.clearTimers();
      }
    } finally {
      global.fetch = origFetch;
      for (const f of tempFiles) fs.rmSync(f, { force: true });
    }
  });

  it('logs a warning and falls back to per-order getOrder when getOpenOrders throws or returns a non-array, and keeps polled=0 if fallback fails or pendingOrders is empty', async () => {
    const warnings = [];
    const origWarn = console.warn;
    const origLog = console.log;
    const capture = (...args) => { warnings.push(args.map(String).join(' ')); };
    console.warn = capture;
    console.log = capture;
    try {
      // Case 1: getOpenOrders throws -> logs warning, falls back to getOrder, books fill.
      const booked = [];
      const throwAdapter = {
        getOpenOrders: async () => { throw new Error('503 service unavailable'); },
        getOrder: async () => ({ status: 'FILLED', side: 'BUY', filledSize: 0.01, filledValue: 900, averageFilledPrice: 90000, totalFees: 1 }),
        cancelOrder: async () => { throw new Error('nope'); },
        placeLimitBuy: async () => { throw new Error('nope'); },
        placeLimitSell: async () => { throw new Error('nope'); },
        getOrderFills: async () => [],
      };
      const throwExec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(throwAdapter), 'BTC-USD', {
        onFillDetected: (orderId, fill) => { booked.push({ orderId, fill }); },
      });
      throwExec.restorePendingOrder('o-throw', { type: 'entry', placedAt: Date.now() });
      const throwRes = await throwExec.checkPendingOrderFills();
      throwExec.clearTimers();
      assert.equal(throwRes.filled, 1);
      assert.equal(throwRes.polled, 1);
      assert.equal(booked.length, 1);
      assert.ok(warnings.some(w => w.includes('getOpenOrders failed')), 'must log warning when getOpenOrders throws');

      // Case 2: getOpenOrders returns non-array -> logs warning, falls back to getOrder.
      warnings.length = 0;
      const nonArrayAdapter = {
        getOpenOrders: async () => ({ orders: [] }),
        getOrder: async () => ({ status: 'OPEN', side: 'BUY', filledSize: 0 }),
        cancelOrder: async () => { throw new Error('nope'); },
        placeLimitBuy: async () => { throw new Error('nope'); },
        placeLimitSell: async () => { throw new Error('nope'); },
        getOrderFills: async () => [],
      };
      const nonArrayExec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(nonArrayAdapter), 'BTC-USDC', {});
      nonArrayExec.restorePendingOrder('o-non-array', { type: 'entry', placedAt: Date.now() });
      const nonArrayRes = await nonArrayExec.checkPendingOrderFills();
      nonArrayExec.clearTimers();
      assert.equal(nonArrayRes.polled, 1);
      assert.ok(warnings.some(w => w.includes('returned non-array')), 'must log warning when getOpenOrders returns non-array');

      // Case 3: Both getOpenOrders and fallback getOrder fail -> polled must stay 0.
      const deadAdapter = {
        getOpenOrders: async () => { throw new Error('REST down'); },
        getOrder: async () => { throw new Error('REST down'); },
        cancelOrder: async () => { throw new Error('nope'); },
        placeLimitBuy: async () => { throw new Error('nope'); },
        placeLimitSell: async () => { throw new Error('nope'); },
        getOrderFills: async () => [],
      };
      const deadExec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(deadAdapter), 'BTC-USD', {});
      deadExec.restorePendingOrder('o-dead', { type: 'entry', placedAt: Date.now() });
      const deadRes = await deadExec.checkPendingOrderFills();
      deadExec.clearTimers();
      assert.equal(deadRes.polled, 0, 'polled must stay 0 when both getOpenOrders and getOrder fail');

      // Case 4: pendingOrders empty -> neither getOpenOrders nor getOrder is called, polled === 0.
      let calledEmpty = 0;
      const emptyAdapter = {
        getOpenOrders: async () => { calledEmpty++; return []; },
        getOrder: async () => { calledEmpty++; return null; },
        cancelOrder: async () => { throw new Error('nope'); },
        placeLimitBuy: async () => { throw new Error('nope'); },
        placeLimitSell: async () => { throw new Error('nope'); },
        getOrderFills: async () => [],
      };
      const emptyExec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(emptyAdapter), 'BTC-USDC', {});
      const emptyRes = await emptyExec.checkPendingOrderFills();
      emptyExec.clearTimers();
      assert.equal(calledEmpty, 0, 'must not call getOpenOrders or getOrder when pendingOrders is empty');
      assert.equal(emptyRes.polled, 0);
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }
  });

  it('handles truncated snapshots marked incomplete=true by trusting present untouched orders and verifying absent orders via getOrder', async () => {
    const getOrderCalls = [];
    const adapter = {
      getOpenOrders: async () => markIncomplete([
        openOrder({ orderId: 'present-1', side: 'BUY', size: 0.01, originalSize: 0.01, price: 90000 }),
      ], 'budget'),
      getOrder: async (orderId) => {
        getOrderCalls.push(orderId);
        return { orderId, productId: 'BTC-USDC', side: 'BUY', status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0, completionPercentage: 0, createdTime: '2026-01-01T00:00:00.000Z' };
      },
      cancelOrder: async () => { throw new Error('nope'); },
      placeLimitBuy: async () => { throw new Error('nope'); },
      placeLimitSell: async () => { throw new Error('nope'); },
      getOrderFills: async () => [],
    };

    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    exec.restorePendingOrder('present-1', { type: 'ladder_entry', placedAt: Date.now() });
    exec.restorePendingOrder('truncated-absent', { type: 'ladder_entry', placedAt: Date.now() });

    try {
      const result = await exec.checkPendingOrderFills();
      assert.deepEqual(getOrderCalls, ['truncated-absent'], 'only absent order must fall back to getOrder');
      assert.equal(result.polled, 2);
      assert.equal(result.filled, 0);
      assert.equal(result.cancelled, 0);
      assert.equal(exec.getPendingCounts().total, 2, 'absent order still open on exchange must remain tracked');
    } finally {
      exec.clearTimers();
    }
  });
});

describe('safeCancelOrder — authoritative terminal cancel response fast-path', () => {
  it('settles immediately without sleeping or polling getOrder on CANCELLED, partial-fill CANCELLED, and FILLED responses', async (t) => {
    const clock = useVirtualClock(t);
    let getOrderCalls = 0;
    /** @type {Record<string, any>} */
    const responses = {
      'ord-clean': {
        success: true,
        order: { orderId: 'ord-clean', productId: 'btcusd', side: 'BUY', status: 'CANCELLED', filledSize: 0, filledValue: 0, averageFilledPrice: 0, completionPercentage: 0, totalFees: 0, createdTime: '2026-01-01T00:00:00.000Z' },
      },
      'ord-partial': {
        success: true,
        order: { orderId: 'ord-partial', productId: 'btcusd', side: 'BUY', status: 'CANCELLED', filledSize: 0.004, filledValue: 200, averageFilledPrice: 50000, completionPercentage: 40, totalFees: 0, createdTime: '2026-01-01T00:00:00.000Z' },
      },
      'ord-filled': {
        success: false,
        order: { orderId: 'ord-filled', productId: 'btcusd', side: 'BUY', status: 'FILLED', filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, completionPercentage: 100, totalFees: 0, createdTime: '2026-01-01T00:00:00.000Z' },
      },
    };
    const adapter = {
      cancelOrder: async (orderId) => responses[orderId],
      getOrder: async () => { getOrderCalls++; throw new Error('getOrder should not be called'); },
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USD', {});
    const startedAt = clock.now();

    const clean = await clock.run(exec.safeCancelOrder('ord-clean'));
    const partial = await clock.run(exec.safeCancelOrder('ord-partial'));
    const filled = await clock.run(exec.safeCancelOrder('ord-filled'));

    assert.equal(clock.now() - startedAt, 0, 'must not sleep 500ms when cancel response is terminal');
    assert.equal(getOrderCalls, 0, 'must not poll getOrder when cancel response is terminal');
    assert.equal(clean.cancelled, true);
    assert.equal(clean.filled, false);
    assert.equal(clean.filledSize, 0);
    assert.equal(partial.cancelled, true);
    assert.equal(partial.filled, false);
    assert.equal(partial.filledSize, 0.004);
    assert.equal(partial.filledValue, 200);
    assert.equal(partial.averageFilledPrice, 50000);
    assert.equal(filled.cancelled, false);
    assert.equal(filled.filled, true);
    assert.equal(filled.filledSize, 0.01);
    assert.equal(filled.filledValue, 500);
    exec.clearTimers();
  });
});

describe('cancelAllLadderOrders — two-phase batch cancel, authoritative batch verify, and terminal responses', () => {
  const { markIncomplete } = require('../src/adapters/base-adapter');

  const restoreRungs = (exec, count, prefix = 'rung') => {
    for (let i = 0; i < count; i++) {
      exec.restorePendingOrder(`${prefix}-${i}`, {
        type: 'ladder_entry',
        price: 50000 - i * 100,
        size: 0.01,
        sizeUsdc: 500,
        ladderIndex: i,
        placedAt: Date.now(),
      });
    }
  };

  it('Coinbase 30-rung clean cancel uses 2 REST calls (1 cancelOrders + 1 getOrders) and 700ms at 100ms RTT', async (t) => {
    const clock = useVirtualClock(t);
    let cancelOrdersCalls = 0;
    let cancelOrderCalls = 0;
    let getOrdersCalls = 0;
    let getOpenOrdersCalls = 0;
    let getOrderCalls = 0;
    const adapter = {
      cancelOrders: async (orderIds) => {
        cancelOrdersCalls++;
        await new Promise((r) => setTimeout(r, 100));
        return orderIds.map((orderId) => ({ orderId, success: true }));
      },
      cancelOrder: async () => { cancelOrderCalls++; return { success: true }; },
      getOrders: async (orderIds) => {
        getOrdersCalls++;
        await new Promise((r) => setTimeout(r, 100));
        return orderIds.map((orderId) => ({
          orderId,
          productId: 'BTC-USDC',
          side: 'BUY',
          status: /** @type {const} */ ('CANCELLED'),
          filledSize: 0,
          filledValue: 0,
          averageFilledPrice: 0,
          completionPercentage: 0,
          totalFees: 0,
          createdTime: '2026-01-01T00:00:00.000Z',
        }));
      },
      getOpenOrders: async () => { getOpenOrdersCalls++; return []; },
      getOrder: async () => { getOrderCalls++; return { status: 'CANCELLED', filledSize: 0, side: 'BUY' }; },
    };
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
    restoreRungs(exec, 30, 'cb');

    const startedAt = clock.now();
    const res = await clock.run(exec.cancelAllLadderOrders());
    const elapsedMs = clock.now() - startedAt;

    assert.equal(res.cancelled, 30);
    assert.equal(res.remainingTracked, 0);
    assert.equal(cancelOrdersCalls, 1);
    assert.equal(cancelOrderCalls, 0);
    assert.equal(getOrdersCalls, 1);
    assert.equal(getOpenOrdersCalls, 0, 'must not rely on open-orders snapshot');
    assert.equal(getOrderCalls, 0);
    assert.equal(elapsedMs, 700, `expected 100ms batch cancel + 500ms verify + 100ms batch getOrders = 700ms, got ${elapsedMs}ms`);
    exec.clearTimers();
  });

  it('Gemini 30-rung clean cancel uses 30 REST calls (terminal responses, 0 getOrders/getOrder) and 400ms at 100ms RTT', async (t) => {
    const clock = useVirtualClock(t);
    let cancelOrderCalls = 0;
    let getOpenOrdersCalls = 0;
    let getOrderCalls = 0;
    const adapter = {
      cancelOrder: async (orderId) => {
        cancelOrderCalls++;
        await new Promise((r) => setTimeout(r, 100));
        return {
          success: true,
          order: { orderId, productId: 'btcusd', side: 'BUY', status: /** @type {const} */ ('CANCELLED'), filledSize: 0, filledValue: 0, averageFilledPrice: 0, completionPercentage: 0, totalFees: 0, createdTime: '2026-01-01T00:00:00.000Z' },
        };
      },
      getOpenOrders: async () => { getOpenOrdersCalls++; return []; },
      getOrder: async () => { getOrderCalls++; return { status: 'CANCELLED', filledSize: 0, side: 'BUY' }; },
    };
    const exec = createOrderExecutor('gemini', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USD', {});
    restoreRungs(exec, 30, 'gem');

    const startedAt = clock.now();
    const res = await clock.run(exec.cancelAllLadderOrders());
    const elapsedMs = clock.now() - startedAt;

    assert.equal(res.cancelled, 30);
    assert.equal(res.remainingTracked, 0);
    assert.equal(cancelOrderCalls, 30);
    assert.equal(getOpenOrdersCalls, 0);
    assert.equal(getOrderCalls, 0);
    assert.equal(elapsedMs, 400, `expected ceil(30/8)*100ms = 400ms, got ${elapsedMs}ms`);
    exec.clearTimers();
  });

  it('Crypto.com 30-rung clean cancel shares one 500ms verify sleep and queries authoritative getOrder for all 30 rungs (1300ms at 100ms RTT)', async (t) => {
    const clock = useVirtualClock(t);
    let cancelOrderCalls = 0;
    let getOpenOrdersCalls = 0;
    let getOrderCalls = 0;
    const adapter = {
      cancelOrder: async () => {
        cancelOrderCalls++;
        await new Promise((r) => setTimeout(r, 100));
        return { success: true };
      },
      getOpenOrders: async () => { getOpenOrdersCalls++; return []; },
      getOrder: async () => {
        getOrderCalls++;
        await new Promise((r) => setTimeout(r, 100));
        return { status: 'CANCELLED', filledSize: 0, side: 'BUY' };
      },
    };
    const exec = createOrderExecutor('cryptocom', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USD', {});
    restoreRungs(exec, 30, 'cdc');

    const startedAt = clock.now();
    const res = await clock.run(exec.cancelAllLadderOrders());
    const elapsedMs = clock.now() - startedAt;

    assert.equal(res.cancelled, 30);
    assert.equal(res.remainingTracked, 0);
    assert.equal(cancelOrderCalls, 30);
    assert.equal(getOpenOrdersCalls, 0, 'must never infer execution-free cancel from empty open snapshot');
    assert.equal(getOrderCalls, 30, 'every rung must receive authoritative terminal details');
    assert.equal(elapsedMs, 1300, `expected 400ms cancels + 500ms shared verify + 400ms getOrders = 1300ms, got ${elapsedMs}ms`);
    exec.clearTimers();
  });

  it('never treats ack + empty open-order snapshot as execution-free cancel when late/unobserved full and partial fills exist', async (t) => {
    const clock = useVirtualClock(t);
    const booked = [];
    const getOrderCalls = [];
    let getOpenOrdersCalls = 0;
    const adapter = {
      cancelOrders: async (orderIds) => orderIds.map((orderId) => ({ orderId, success: true })),
      cancelOrder: async () => ({ success: true }),
      getOpenOrders: async () => { getOpenOrdersCalls++; return []; },
      getOrder: async (orderId) => {
        getOrderCalls.push(orderId);
        if (orderId === 'late-0') {
          return {
            orderId,
            status: 'FILLED',
            side: 'BUY',
            filledSize: 0.01,
            filledValue: 500,
            averageFilledPrice: 50000,
            totalFees: 0.5,
          };
        }
        return {
          orderId,
          status: 'CANCELLED',
          side: 'BUY',
          filledSize: 0.004,
          filledValue: 199.6,
          averageFilledPrice: 49900,
          totalFees: 0.2,
        };
      },
    };
    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
      onFillDetected: async (orderId, status) => {
        booked.push({ orderId, status: status.status, filledSize: status.filledSize, isPartialFill: status.isPartialFill });
      },
    });
    restoreRungs(exec, 2, 'late'); // late-0 (full fill), late-1 (canceled partial); no WS/partialFillTracker signal yet

    const res = await clock.run(exec.cancelAllLadderOrders());

    assert.equal(getOpenOrdersCalls, 0);
    assert.deepEqual(getOrderCalls.sort(), ['late-0', 'late-1'], 'must query authoritative terminal details for both rungs');
    assert.equal(res.cancelled, 1, 'only the canceled partial counts as cancelled');
    assert.equal(res.remainingTracked, 1, 'full fill must remain tracked for polling/accounting');
    assert.equal(res.partialFills, 1);
    assert.deepEqual(res.partialFillOrderIds, ['late-1']);
    assert.ok(Math.abs(res.partialFillsCost - 199.8) < 1e-9, `expected partialFillsCost ~199.8, got ${res.partialFillsCost}`);
    assert.equal(res.partialFillReservations.length, 1);
    assert.equal(res.partialFillReservations[0].orderId, 'late-1');
    assert.equal(res.unbookedFills.length, 1);
    assert.equal(res.unbookedFills[0].orderId, 'late-0');
    assert.equal(res.unbookedFills[0].filledSize, 0.01);
    assert.equal(res.unbookedFills[0].cost, 500.5);
    assert.deepEqual(booked, [{ orderId: 'late-1', status: 'CANCELLED', filledSize: 0.004, isPartialFill: true }]);
    assert.deepEqual(exec.getPendingLadderOrders().map((o) => o.orderId), ['late-0']);
    exec.clearTimers();
  });

  it('settles terminal batch getOrders results (clean, full fill, partial) and falls back to targeted getOrder for rejected, lagging, or missing rungs without re-issuing acked cancels', async (t) => {
    const clock = useVirtualClock(t);
    const booked = [];
    const getOrderCalls = [];
    const reCancelCalls = [];
    let lagChecks = 0;

    const adapter = {
      cancelOrders: async (orderIds) => orderIds.map((orderId) => ({
        orderId,
        // mix-1 rejected cancel; all others acked
        success: orderId !== 'mix-1',
      })),
      cancelOrder: async (orderId) => {
        reCancelCalls.push(orderId);
        return { success: true };
      },
      getOrders: async (orderIds) => {
        assert.deepEqual(orderIds, ['mix-0', 'mix-2', 'mix-3', 'mix-4', 'mix-5']);
        return [
          { orderId: 'mix-0', productId: 'BTC-USDC', side: 'BUY', status: /** @type {const} */ ('CANCELLED'), filledSize: 0, filledValue: 0, averageFilledPrice: 0, completionPercentage: 0, totalFees: 0, createdTime: '2026-01-01T00:00:00.000Z' },
          { orderId: 'mix-2', productId: 'BTC-USDC', side: 'BUY', status: /** @type {const} */ ('CANCELLED'), filledSize: 0.004, filledValue: 199.2, averageFilledPrice: 49800, completionPercentage: 40, totalFees: 0.2, createdTime: '2026-01-01T00:00:00.000Z' },
          { orderId: 'mix-3', productId: 'BTC-USDC', side: 'BUY', status: /** @type {const} */ ('OPEN'), filledSize: 0, filledValue: 0, averageFilledPrice: 0, completionPercentage: 0, totalFees: 0, createdTime: '2026-01-01T00:00:00.000Z' },
          { orderId: 'mix-4', productId: 'BTC-USDC', side: 'BUY', status: /** @type {const} */ ('FILLED'), filledSize: 0.01, filledValue: 496, averageFilledPrice: 49600, completionPercentage: 100, totalFees: 0.5, createdTime: '2026-01-01T00:00:00.000Z' },
          // mix-5 intentionally omitted from batch -> must fall back to getOrder
        ];
      },
      getOrder: async (orderId) => {
        getOrderCalls.push(orderId);
        if (orderId === 'mix-1') {
          return { status: 'FILLED', side: 'BUY', filledSize: 0.01, filledValue: 499, averageFilledPrice: 49900, totalFees: 0.5 };
        }
        if (orderId === 'mix-3') {
          lagChecks++;
          return lagChecks < 2
            ? { status: 'OPEN', side: 'BUY', filledSize: 0 }
            : { status: 'CANCELLED', side: 'BUY', filledSize: 0 };
        }
        if (orderId === 'mix-5') {
          return { status: 'CANCELLED', side: 'BUY', filledSize: 0.002, filledValue: 99, averageFilledPrice: 49500, totalFees: 0.1 };
        }
        return { status: 'CANCELLED', side: 'BUY', filledSize: 0 };
      },
    };

    const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
      onFillDetected: async (orderId, status) => {
        booked.push({ orderId, status: status.status, filledSize: status.filledSize });
      },
    });
    restoreRungs(exec, 6, 'mix');

    const res = await clock.run(exec.cancelAllLadderOrders());

    assert.equal(res.cancelled, 4, 'mix-0, mix-2, mix-3, mix-5 cancelled');
    assert.equal(res.remainingTracked, 2, 'mix-1 and mix-4 full fills stay tracked for polling');
    assert.equal(res.partialFills, 2);
    assert.deepEqual(res.partialFillOrderIds, ['mix-2', 'mix-5']);
    assert.deepEqual(res.unbookedFills.map((f) => f.orderId), ['mix-1', 'mix-4']);
    assert.deepEqual(reCancelCalls, [], 'acked lagging rung mix-3 must NEVER be re-cancelled');
    assert.ok(!getOrderCalls.includes('mix-0') && !getOrderCalls.includes('mix-2') && !getOrderCalls.includes('mix-4'),
      'terminal batch-verified rungs must skip getOrder');
    assert.ok(getOrderCalls.includes('mix-1') && getOrderCalls.includes('mix-3') && getOrderCalls.includes('mix-5'));
    assert.deepEqual(booked.map((b) => [b.orderId, b.filledSize]), [['mix-2', 0.004], ['mix-5', 0.002]]);
    exec.clearTimers();
  });

  it('never trusts an incomplete=true or throwing getOrders batch and falls back to targeted getOrder', async (t) => {
    const clock = useVirtualClock(t);
    for (const mode of ['incomplete', 'throws']) {
      const getOrderCalls = [];
      const adapter = {
        cancelOrders: async (orderIds) => orderIds.map((orderId) => ({ orderId, success: true })),
        cancelOrder: async () => ({ success: true }),
        getOrders: async () => {
          if (mode === 'throws') throw new Error('temporary 503');
          return markIncomplete([
            { orderId: 'inc-0', productId: 'BTC-USDC', side: 'BUY', status: /** @type {const} */ ('CANCELLED'), filledSize: 0, filledValue: 0, averageFilledPrice: 0, completionPercentage: 0, totalFees: 0, createdTime: '2026-01-01T00:00:00.000Z' },
          ], 'page-budget');
        },
        getOrder: async (orderId) => {
          getOrderCalls.push(orderId);
          return orderId === 'inc-1'
            ? { status: 'FILLED', side: 'BUY', filledSize: 0.01, filledValue: 499, averageFilledPrice: 49900, totalFees: 0 }
            : { status: 'CANCELLED', side: 'BUY', filledSize: 0 };
        },
      };
      const exec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {});
      restoreRungs(exec, 3, 'inc');

      const res = await clock.run(exec.cancelAllLadderOrders());

      assert.deepEqual(getOrderCalls.sort(), ['inc-0', 'inc-1', 'inc-2'], `mode=${mode} must verify all rungs via getOrder`);
      assert.equal(res.cancelled, 2);
      assert.equal(res.remainingTracked, 1, 'filled rung must not be silently dropped');
      assert.equal(res.unbookedFills.length, 1);
      assert.equal(res.unbookedFills[0].orderId, 'inc-1');
      exec.clearTimers();
    }
  });

  it('propagates auth denial from cancelOrders and getOrders without untracking unverified rungs', async (t) => {
    const clock = useVirtualClock(t);
    const authErr = Object.assign(new Error('Coinbase API 401: Unauthorized'), { status: 401 });

    // 1. Auth denial in batch cancelOrders
    let batchGetCalls = 0;
    let getOrderCalls = 0;
    const batchAuthExec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture({
      cancelOrders: async () => { throw authErr; },
      cancelOrder: async () => ({ success: true }),
      getOrders: async () => { batchGetCalls++; return []; },
      getOrder: async () => { getOrderCalls++; return { status: 'CANCELLED', filledSize: 0 }; },
    }), 'BTC-USDC', {});
    restoreRungs(batchAuthExec, 3, 'ba');
    await assert.rejects(() => clock.run(batchAuthExec.cancelAllLadderOrders()), (err) => err === authErr);
    assert.equal(batchGetCalls, 0);
    assert.equal(getOrderCalls, 0);
    assert.equal(batchAuthExec.getPendingCounts().ladderEntries, 3);
    batchAuthExec.clearTimers();

    // 2. Auth denial in Phase B getOrders
    const getOrdersAuthExec = createOrderExecutor('coinbase', baseConfig(), exchangeAdapterFixture({
      cancelOrders: async (ids) => ids.map((orderId) => ({ orderId, success: true })),
      cancelOrder: async () => ({ success: true }),
      getOrders: async () => { throw authErr; },
      getOrder: async () => { getOrderCalls++; return { status: 'CANCELLED', filledSize: 0 }; },
    }), 'BTC-USDC', {});
    restoreRungs(getOrdersAuthExec, 3, 'sa');
    await assert.rejects(() => clock.run(getOrdersAuthExec.cancelAllLadderOrders()), (err) => err === authErr);
    assert.equal(getOrderCalls, 0, 'must not hammer getOrder after getOrders auth denial');
    assert.equal(getOrdersAuthExec.getPendingCounts().ladderEntries, 3);
    getOrdersAuthExec.clearTimers();
  });
});

