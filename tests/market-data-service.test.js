// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { createMarketDataService } = require('../src/engine/market-data-service');
const { ingestNewFillsForOrder, INGEST_RETRY_REASON, settleCancelledOrder } = require('../src/engine/stopped-fund-order-tracker');
const { createTimerTracker, createOrderMailbox, ORDER_CONSUMER_CONCURRENCY } = require('../src/engine/order-mailbox');
const { createHealthMonitor, instrumentAdapterForHealth, isRateLimitError } = require('../src/engine/health-monitor');
const { getPendingWrites } = require('../src/storage/pending-writes');
const { deferred } = require('./helpers/deferred');
const { calculateRealizedVol, VOL_BASELINE_WINDOW } = require('../src/regime/volatility-utils');

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

/**
 * Fake adapter where getOrderFills can be programmed per-test.
 * @param {Array<Array|Error>} responses - One entry per call. Array => fills, Error => throw.
 */
const makeAdapter = (responses) => {
  let i = 0;
  return {
    getOrderFills: async () => {
      const r = responses[Math.min(i, responses.length - 1)];
      i += 1;
      if (r instanceof Error) throw r;
      return r;
    },
  };
};

/**
 * Fake fillLedger that mimics ingestFill's idempotent-on-tradeId contract,
 * the skipPersist option (real ledger auto-persists per fill unless
 * skipPersist is set), and getFillsForOrder for ledger-derived watermark
 * computations in production code.
 */
const makeLedger = () => {
  const seen = new Set();
  const ingested = []; // { tradeId, orderPlacedAt, skipPersist }
  const byOrder = new Map(); // orderId -> [{ size, netFee, quoteAmount }]
  let persistCalls = 0;
  return {
    seen,
    ingested,
    get persistCalls() { return persistCalls; },
    ingestFill: (fill, orderPlacedAt = null, options = {}) => {
      const tradeId = fill.tradeId || fill.trade_id;
      if (seen.has(tradeId)) return { ingested: false, fill: null };
      seen.add(tradeId);
      ingested.push({ tradeId, orderPlacedAt, skipPersist: !!options.skipPersist });
      const orderId = fill.orderId || fill.order_id;
      if (orderId) {
        if (!byOrder.has(orderId)) byOrder.set(orderId, []);
        byOrder.get(orderId).push({
          size: parseFloat(fill.size) || 0,
          netFee: parseFloat(fill.totalCommission || fill.commission || 0) - parseFloat(fill.rebate || 0),
          quoteAmount: (parseFloat(fill.price) || 0) * (parseFloat(fill.size) || 0),
        });
      }
      if (!options.skipPersist) persistCalls += 1;
      return { ingested: true, fill };
    },
    getFillsForOrder: (orderId) => byOrder.get(orderId) || [],
    persist: () => { persistCalls += 1; },
  };
};

/**
 * Record every FILLED finalization a service performs, as the aggregates it
 * settled with. The service exposes no fill callback (position state is the
 * engine's job), so this watches the tracked-order record itself:
 * finalizing an order writes status / filledSize / filledPrice / fees and
 * then stamps filledAt — once per finalization, and nowhere else. Each
 * filledAt write is therefore one finalization, so a re-finalized order
 * shows up as a second entry rather than being hidden by the final state.
 * Covers orders tracked before and after the call.
 * @param {any} svc - createMarketDataService instance
 * @returns {Array<{orderId: string, type: string, size: number, price: number, fees: number}>}
 */
const captureFinalizedFills = (svc) => {
  const fills = [];
  const trackedOrders = svc._test.trackedOrders;
  const watch = (orderId, order) => {
    let filledAt = order.filledAt;
    Object.defineProperty(order, 'filledAt', {
      configurable: true,
      enumerable: true,
      get: () => filledAt,
      set: (value) => {
        filledAt = value;
        fills.push({ orderId, type: order.type, size: order.filledSize, price: order.filledPrice, fees: order.fees });
      },
    });
    return order;
  };
  for (const [orderId, order] of trackedOrders) watch(orderId, order);
  const set = trackedOrders.set.bind(trackedOrders);
  trackedOrders.set = (orderId, order) => set(orderId, watch(orderId, order));
  return fills;
};

const makeFill = (tradeId, size = 0.5) => ({
  tradeId,
  orderId: 'order-1',
  side: 'sell',
  price: 70000,
  size,
  totalCommission: 0.1,
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ingestNewFillsForOrder', () => {
  let ledger;
  let trackedOrder;

  beforeEach(() => {
    ledger = makeLedger();
    trackedOrder = {
      type: 'take_profit',
      placedAt: Date.now(),
      status: 'open',
      // lastIngestedFilledSize starts unset so default-0 path is exercised
    };
  });

  it('skips work when cumulative size has not advanced beyond watermark', async () => {
    const adapter = makeAdapter([new Error('should not be called')]);
    trackedOrder.lastIngestedFilledSize = 1.0;

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 1.0, 'partial fill'
    );

    assert.deepEqual(result, { outcome: 'already-covered', recordedSize: 1.0, ingestedCount: 0 });
    assert.equal(ledger.ingested.length, 0);
    assert.equal(trackedOrder.lastIngestedFilledSize, 1.0);
  });

  it('skips a malformed fill, keeps valid siblings, and does not advance the watermark past the gap (#875)', async () => {
    const { FillValidationError } = require('../src/ledger/fill-ledger');
    const realIngest = ledger.ingestFill;
    ledger.ingestFill = (fill, ...rest) => {
      if (fill.tradeId === 'bad') throw new FillValidationError('price must be a finite positive number', fill);
      return realIngest(fill, ...rest);
    };
    const adapter = makeAdapter([[makeFill('bad', 0.3), makeFill('t1', 0.2)]]);

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.5, 'partial fill'
    );

    assert.equal(result.outcome, 'short');
    assert.equal(result.ingestedCount, 1);
    assert.equal(trackedOrder.lastIngestedFilledSize, 0.2);
  });

  it('on a partial fill, ingests the new fill and advances the watermark', async () => {
    const adapter = makeAdapter([[makeFill('t1', 0.4)]]);

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.4, 'partial fill'
    );

    assert.equal(result.outcome, 'covered');
    assert.equal(result.recordedSize, 0.4);
    assert.equal(result.ingestedCount, 1);
    assert.equal(ledger.ingested.length, 1);
    assert.equal(ledger.ingested[0].tradeId, 't1');
    assert.equal(trackedOrder.lastIngestedFilledSize, 0.4);
    assert.equal(ledger.persistCalls, 1, 'one trailing persist, not one per fill');
  });

  it('uses skipPersist + a single trailing persist regardless of fill count', async () => {
    // Three new fills in one update — without skipPersist this would be 3
    // synchronous JSON rewrites on the hot path.
    const adapter = makeAdapter([[makeFill('t1', 0.2), makeFill('t2', 0.3), makeFill('t3', 0.5)]]);

    await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 1.0, 'FILLED'
    );

    assert.equal(ledger.ingested.length, 3);
    assert.ok(ledger.ingested.every((x) => x.skipPersist === true), 'each ingestFill must pass skipPersist');
    assert.equal(ledger.persistCalls, 1, 'exactly one persist per call, regardless of fill count');
  });

  it('does not double-count when the terminal FILLED event re-fetches an already-ingested partial', async () => {
    // First partial: ledger learns about t1
    const adapter = makeAdapter([
      [makeFill('t1', 0.4)],                           // partial: returns 1 fill
      [makeFill('t1', 0.4), makeFill('t2', 0.6)],       // FILLED: returns both
    ]);

    const partial = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.4, 'partial fill'
    );
    assert.equal(partial.ingestedCount, 1);

    const filled = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 1.0, 'FILLED'
    );

    assert.equal(filled.outcome, 'covered');
    assert.equal(filled.recordedSize, 1.0);
    assert.equal(filled.ingestedCount, 1, 't1 should be deduped, only t2 newly ingested');
    assert.equal(ledger.ingested.length, 2);
    assert.equal(trackedOrder.lastIngestedFilledSize, 1.0);
  });

  it('does not advance watermark on adapter failure (so next event retries)', async () => {
    const adapter = makeAdapter([new Error('network down')]);

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.5, 'partial fill'
    );

    assert.equal(result.outcome, 'fetch-failed');
    assert.equal(result.error, 'network down');
    assert.equal(result.ingestedCount, 0);
    assert.equal(ledger.ingested.length, 0);
    assert.equal(trackedOrder.lastIngestedFilledSize ?? 0, 0,
      'watermark must NOT advance — next WS update should retry the fetch');
  });

  it('preserves fill-recovery warning text while appending fund and order context', async () => {
    const adapter = makeAdapter([new Error('network down')]);
    const lines = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = (line) => lines.push(line);
    console.warn = (line) => lines.push(line);
    console.error = (line) => lines.push(line);

    try {
      await ingestNewFillsForOrder(
        { adapter, fillLedger: ledger, exchange: 'coinbase', pair: 'BTC-USDC' },
        'order-1', trackedOrder, 0.5, 'partial fill'
      );
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    }

    assert.equal(
      lines[0],
      '⚠️ [coinbase] Failed to fetch fills for order-1: network down — will retry on next update {"exchange":"coinbase","pair":"BTC-USDC","orderId":"order-1","error":"network down"}'
    );
  });

  it('on adapter failure, reconciles watermark from ledger so post-restart with already-recorded fills does not trigger retry', async () => {
    // Scenario: an order was fully ingested before a process restart.
    // After restart, trackedOrder is recreated with lastIngestedFilledSize=0
    // even though fills are on disk. A WS event arrives, adapter is
    // transiently down. Without reconciliation, the caller would schedule
    // a retry chain for an order that's already fully recorded.
    const adapter = makeAdapter([new Error('network down')]);
    // Pre-populate the ledger to mimic disk-loaded state from a prior run.
    ledger.ingestFill({ tradeId: 't1', orderId: 'order-1', side: 'sell', price: 70000, size: 0.5, totalCommission: 0.05 }, null, { skipPersist: true });

    // trackedOrder.lastIngestedFilledSize is unset (post-restart).
    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.5, 'FILLED'
    );

    assert.equal(result.outcome, 'already-covered',
      'ledger already covers WS cumulative — caller must not retry');
    assert.equal(result.recordedSize, 0.5);
    assert.equal(trackedOrder.lastIngestedFilledSize, 0.5,
      'watermark reconciled from ledger after adapter failure');
  });

  it('on adapter failure, bails post-stop without writing to ledger or trackedOrder', async () => {
    // Service stops while getOrderFills is in flight and rejects. The
    // catch block must not call persist() or mutate lastIngestedFilledSize
    // — those would corrupt a replacement service that has taken over the
    // exchange/pair after stop.
    let stopped = false;
    const adapter = {
      getOrderFills: async () => {
        stopped = true; // simulate service.stop() during await
        throw new Error('network down');
      },
    };
    let persistCalls = 0;
    const guardLedger = {
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [{ size: 0.5 }],
      getRecordedSizeForOrder: () => 0.5,
      persist: () => { persistCalls += 1; },
    };

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: guardLedger, exchange: 'coinbase', isStopped: () => stopped },
      'order-1', trackedOrder, 0.5, 'FILLED'
    );

    assert.equal(result.outcome, 'fetch-failed', 'must bail post-stop');
    assert.equal(persistCalls, 0, 'must not persist post-stop (could clobber replacement service)');
    assert.equal(trackedOrder.lastIngestedFilledSize ?? 0, 0,
      'must not advance watermark on a stopped service');
  });

  it('does not advance watermark when persist() throws (durability hole guard)', async () => {
    // Fills land in the in-memory ledger but persist() fails. If we
    // advanced the watermark, ingestFill's tradeId dedup would mean a
    // retry sees no NEW fills (ingestedCount=0), and without an
    // unconditional persist call the disk would never catch up. The
    // helper must signal persist-failed so the caller retries, AND
    // unconditionally call persist on retries to flush the queue.
    const adapter = makeAdapter([[makeFill('t1', 0.4)]]);
    let persistCalls = 0;
    const failingLedger = {
      ingestFill: (fill) => {
        const tradeId = fill.tradeId;
        if (ledger.seen.has(tradeId)) return { ingested: false, fill: null };
        ledger.seen.add(tradeId);
        ledger.ingested.push({ tradeId, orderPlacedAt: null });
        return { ingested: true, fill };
      },
      persist: () => {
        persistCalls += 1;
        throw new Error('disk full');
      },
    };

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: failingLedger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.4, 'partial fill'
    );

    assert.equal(result.outcome, 'persist-failed', 'persist failure must be distinct from fetch-failed');
    assert.equal(result.error, 'disk full');
    assert.equal(persistCalls, 1, 'persist was attempted');
    assert.equal(trackedOrder.lastIngestedFilledSize ?? 0, 0,
      'watermark must NOT advance when persist failed — caller relies on this to retry');
  });

  it('distinguishes fetch-failed from persist-failed on the adapter-error recovery path', async () => {
    // Adapter throws; recovery persist also throws. Must surface
    // persist-failed (not fetch-failed) so callers/log reasons split the
    // two failure modes that used to share fetched=false.
    const adapter = makeAdapter([new Error('network down')]);
    const failingLedger = {
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => { throw new Error('disk full'); },
    };

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: failingLedger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.5, 'FILLED'
    );

    assert.equal(result.outcome, 'persist-failed');
    assert.equal(result.error, 'disk full');
  });

  it('does not advance watermark when adapter returns empty fills (Coinbase post-FILLED race)', async () => {
    const adapter = makeAdapter([[]]);

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.5, 'FILLED'
    );

    assert.equal(result.outcome, 'no-fills-yet');
    assert.equal(result.recordedSize, 0);
    assert.equal(result.ingestedCount, 0);
    assert.equal(trackedOrder.lastIngestedFilledSize ?? 0, 0,
      'watermark must NOT advance on empty response — caller relies on this to retry');
  });

  it('on empty-fills early return, still persists to flush in-memory state from a prior failed persist', async () => {
    // Scenario: a previous call ingested fills into memory but persist
    // threw (memory ahead of disk). On the next call, adapter returns
    // [] (Coinbase race). Without persisting on the empty-fills path,
    // disk would never catch up to memory.
    const adapter = makeAdapter([[]]);
    let persistAttempts = 0;
    const dirtyLedger = {
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      persist: () => { persistAttempts += 1; },
    };

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: dirtyLedger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.5, 'FILLED'
    );

    assert.equal(result.outcome, 'no-fills-yet');
    assert.equal(persistAttempts, 1, 'must attempt persist on empty-fills path to flush prior in-memory state');
  });

  it('watermark advances by ledger-recorded size, NOT WS-reported cumulative (Gemini partial-history adapter case)', async () => {
    // Adapter returns only one fill (0.3) even though WS-reported
    // cumulative is 0.7. With the old behavior, watermark would jump to
    // 0.7 and suppress future retries, permanently dropping the missing
    // 0.4. With the fix, watermark = recordedSize (0.3), so the next
    // call still sees cumulative > watermark and retries.
    const adapter = makeAdapter([[makeFill('t1', 0.3)]]);

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'gemini' },
      'order-1', trackedOrder, 0.7, 'partial fill'
    );

    assert.equal(result.outcome, 'short');
    assert.equal(result.recordedSize, 0.3);
    assert.equal(trackedOrder.lastIngestedFilledSize, 0.3,
      'watermark must reflect actual ledger contents (0.3), not WS cumulative (0.7), so retries can catch the missing 0.4');
  });

  it('returns fetch-failed if isStopped() flips during the adapter fetch', async () => {
    let stopped = false;
    const adapter = {
      getOrderFills: async () => {
        stopped = true; // simulate service.stop() during await
        return [makeFill('t1', 0.4)];
      },
    };

    const result = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase', isStopped: () => stopped },
      'order-1', trackedOrder, 0.4, 'partial fill'
    );

    assert.equal(result.outcome, 'fetch-failed', 'must bail post-stop');
    assert.equal(ledger.ingested.length, 0, 'must not write to fillLedger after stop');
    assert.equal(trackedOrder.lastIngestedFilledSize ?? 0, 0, 'watermark must not advance');
  });

  it('passes placedAt for buy orders (entry/ladder) so fill-time tracking works', async () => {
    const adapter = makeAdapter([[makeFill('t1', 0.4)]]);
    trackedOrder.type = 'ladder_entry';
    trackedOrder.placedAt = 1700000000000;

    await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.4, 'partial fill'
    );

    assert.equal(ledger.ingested[0].orderPlacedAt, 1700000000000,
      'buy orders should pass placedAt so 7-day fill-time stats include them');
  });

  it('passes null placedAt for sell orders (TP)', async () => {
    const adapter = makeAdapter([[makeFill('t1', 0.4)]]);
    trackedOrder.type = 'take_profit';
    trackedOrder.placedAt = 1700000000000;

    await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.4, 'partial fill'
    );

    assert.equal(ledger.ingested[0].orderPlacedAt, null,
      'sell-order placedAt should not flow into the ledger');
  });

  it('handles a series of partial events without re-ingesting prior fills', async () => {
    const adapter = makeAdapter([
      [makeFill('t1', 0.3)],
      [makeFill('t1', 0.3), makeFill('t2', 0.4)],
      [makeFill('t1', 0.3), makeFill('t2', 0.4), makeFill('t3', 0.3)],
    ]);

    const r1 = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.3, 'partial fill'
    );
    const r2 = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 0.7, 'partial fill'
    );
    const r3 = await ingestNewFillsForOrder(
      { adapter, fillLedger: ledger, exchange: 'coinbase' },
      'order-1', trackedOrder, 1.0, 'FILLED'
    );

    assert.equal(r1.outcome, 'covered');
    assert.equal(r1.ingestedCount, 1);
    assert.equal(r2.outcome, 'covered');
    assert.equal(r2.ingestedCount, 1);
    assert.equal(r3.outcome, 'covered');
    assert.equal(r3.ingestedCount, 1);
    assert.equal(ledger.ingested.length, 3);
    assert.deepEqual(ledger.ingested.map(x => x.tradeId), ['t1', 't2', 't3']);
    assert.equal(trackedOrder.lastIngestedFilledSize, 1.0);
  });
});

describe('INGEST_RETRY_REASON', () => {
  it('labels no-fills-yet identically for partial and FILLED retry paths', async () => {
    // Both schedulePartialRetry and scheduleFilledRetry must pull the
    // same operator-facing string from INGEST_RETRY_REASON so logs do
    // not disagree about an empty-fills race.
    assert.equal(INGEST_RETRY_REASON['no-fills-yet'], 'has no fills yet');

    const captureReasons = async (status, filledSize) => {
      const lines = [];
      const original = { log: console.log, warn: console.warn, info: console.info };
      console.log = (line) => lines.push(String(line));
      console.warn = (line) => lines.push(String(line));
      console.info = (line) => lines.push(String(line));
      const svc = createMarketDataService('coinbase');
      try {
        svc._test.injectAdapter({ getOrderFills: async () => [] });
        svc._test.injectFillLedger({
          ingestFill: () => ({ ingested: false, fill: null }),
          getFillsForOrder: () => [],
          getRecordedSizeForOrder: () => 0,
          persist: () => {},
        });
        svc._test.injectProductId('BTC-USDC');
        svc.trackOrder('order-NF', { type: 'take_profit', price: 70000, size: 1.0, placedAt: Date.now() });
        await svc._test.handleOrderUpdate({
          orderId: 'order-NF', status, filledSize, averageFilledPrice: 70000, totalFees: 0,
        });
      } finally {
        console.log = original.log;
        console.warn = original.warn;
        console.info = original.info;
        svc.stop();
      }
      return lines.filter((l) => l.includes('has no fills yet'));
    };

    const partialLines = await captureReasons('OPEN', 0.5);
    const filledLines = await captureReasons('FILLED', 0.5);
    assert.ok(partialLines.length >= 1, 'partial path must log the shared no-fills-yet reason');
    assert.ok(filledLines.length >= 1, 'FILLED path must log the shared no-fills-yet reason');
    assert.ok(partialLines.every((l) => l.includes(INGEST_RETRY_REASON['no-fills-yet'])));
    assert.ok(filledLines.every((l) => l.includes(INGEST_RETRY_REASON['no-fills-yet'])));
  });
});

// ---------------------------------------------------------------------------
// settleCancelledOrder: regression coverage for the cancel/fail catch-up path
// ---------------------------------------------------------------------------

describe('settleCancelledOrder', () => {
  let ledger;
  let trackedOrder;
  let markSettledCalls;
  let untrackCalls;
  let scheduledTimeouts; // [{ fn, delay }]

  beforeEach(() => {
    ledger = makeLedger();
    trackedOrder = { type: 'take_profit', placedAt: Date.now(), status: 'open' };
    markSettledCalls = [];
    untrackCalls = [];
    scheduledTimeouts = [];
  });

  const makeDeps = (adapter) => ({
    adapter,
    fillLedger: ledger,
    exchange: 'coinbase',
    markSettled: (id) => { markSettledCalls.push(id); },
    untrackOrder: (id) => { untrackCalls.push(id); },
    retryDelayBaseMs: 30000,
    retryDelayMaxMs: 300000,
    untrackDelayMs: 60000,
    scheduleTimeout: (fn, delay) => { scheduledTimeouts.push({ fn, delay }); return scheduledTimeouts.length; },
  });

  it('settles immediately when there were no unrecorded partials', async () => {
    const adapter = makeAdapter([new Error('should not be called')]);
    trackedOrder.lastIngestedFilledSize = 0;

    const result = await settleCancelledOrder(
      makeDeps(adapter), 'order-1', trackedOrder, 'CANCELLED', 0
    );

    assert.deepEqual(result, { settledNow: true, retryScheduled: false });
    assert.equal(trackedOrder.status, 'cancelled');
    assert.deepEqual(markSettledCalls, ['order-1']);
    assert.equal(scheduledTimeouts.length, 1, 'one untrack delay scheduled');
    assert.equal(scheduledTimeouts[0].delay, 60000);
  });

  it('settles after successful catch-up when partials were unrecorded', async () => {
    const adapter = makeAdapter([[makeFill('t1', 0.3)]]);

    const result = await settleCancelledOrder(
      makeDeps(adapter), 'order-1', trackedOrder, 'CANCELLED', 0.3
    );

    assert.deepEqual(result, { settledNow: true, retryScheduled: false });
    assert.equal(ledger.ingested.length, 1, 'partial caught up before settle');
    assert.deepEqual(markSettledCalls, ['order-1']);
    assert.equal(trackedOrder.lastIngestedFilledSize, 0.3);
  });

  it('does NOT settle when adapter fetch fails on cancel with unrecorded partials — schedules retry instead', async () => {
    const adapter = makeAdapter([new Error('network down')]);

    const result = await settleCancelledOrder(
      makeDeps(adapter), 'order-1', trackedOrder, 'CANCELLED', 0.3
    );

    assert.deepEqual(result, { settledNow: false, retryScheduled: true });
    assert.equal(markSettledCalls.length, 0, 'must not settle yet — markSettled is sticky');
    assert.equal(untrackCalls.length, 0, 'must not untrack yet');
    assert.equal(trackedOrder.status, 'cancelled',
      'status must flip immediately so getOrderStatus filters out the phantom open row during retry window');
    assert.equal(scheduledTimeouts.length, 1, 'one retry scheduled');
    assert.equal(scheduledTimeouts[0].delay, 30000);
  });

  it('does NOT settle when adapter returns [] on cancel with unrecorded partials (post-event race) — schedules retry', async () => {
    const adapter = makeAdapter([[]]);

    const result = await settleCancelledOrder(
      makeDeps(adapter), 'order-1', trackedOrder, 'CANCELLED', 0.3
    );

    assert.deepEqual(result, { settledNow: false, retryScheduled: true });
    assert.equal(markSettledCalls.length, 0, 'must not settle on empty fills response');
    assert.equal(scheduledTimeouts.length, 1);
  });

  it('retry callback ingests fills then settles + untracks', async () => {
    // First call (synchronous in handleOrderUpdate path) fails; the
    // scheduled retry succeeds.
    const adapter = makeAdapter([new Error('transient'), [makeFill('t1', 0.3)]]);

    await settleCancelledOrder(
      makeDeps(adapter), 'order-1', trackedOrder, 'CANCELLED', 0.3
    );

    assert.equal(scheduledTimeouts.length, 1);
    // Run the retry callback (recursive settleCancelledOrder with attempt=1)
    await scheduledTimeouts[0].fn();

    assert.equal(ledger.ingested.length, 1, 'retry must ingest the previously-missed fill');
    assert.deepEqual(markSettledCalls, ['order-1'], 'retry must settle');
    // Untrack is scheduled via finalSettle (60s TTL), not synchronous
    assert.equal(scheduledTimeouts.length, 2, 'retry then untrack-delay');
    assert.equal(scheduledTimeouts[1].delay, 60000);
    await scheduledTimeouts[1].fn();
    assert.deepEqual(untrackCalls, ['order-1'], 'untrack TTL fires');
  });

  it('keeps retrying indefinitely with exponential backoff capped at retryDelayMaxMs', async () => {
    // Every attempt fails. Engine-restart reconciliation does NOT recover
    // cancelled-with-partials, so dropping fills after a budget would
    // lose them permanently. Retries continue with exponential backoff
    // up to a cap (here: 120s) and only stop on success or service stop.
    const adapter = makeAdapter([
      new Error('boom'), new Error('boom'), new Error('boom'),
      new Error('boom'), new Error('boom'),
    ]);

    const deps = { ...makeDeps(adapter), retryDelayBaseMs: 30000, retryDelayMaxMs: 120000 };
    await settleCancelledOrder(deps, 'order-1', trackedOrder, 'CANCELLED', 0.3);

    // attempt 0 -> next delay 30000 * 2^0 = 30000
    assert.equal(scheduledTimeouts[0].delay, 30000);
    await scheduledTimeouts[0].fn();
    // attempt 1 -> 30000 * 2 = 60000
    assert.equal(scheduledTimeouts[1].delay, 60000);
    await scheduledTimeouts[1].fn();
    // attempt 2 -> 30000 * 4 = 120000 (= cap)
    assert.equal(scheduledTimeouts[2].delay, 120000);
    await scheduledTimeouts[2].fn();
    // attempt 3 -> 30000 * 8 = 240000, but capped at 120000
    assert.equal(scheduledTimeouts[3].delay, 120000, 'backoff capped at retryDelayMaxMs');
    await scheduledTimeouts[3].fn();
    assert.equal(scheduledTimeouts[4].delay, 120000, 'still capped on subsequent attempts');

    // markSettled never fires while retries continue — order is not leaked
    // because the factory cancels these timers on stop().
    assert.equal(markSettledCalls.length, 0, 'never settle while retries are pending');
  });

  it('eventual success during the retry chain ingests fills and settles', async () => {
    // First three attempts fail, fourth succeeds.
    const adapter = makeAdapter([
      new Error('boom'), new Error('boom'), new Error('boom'),
      [makeFill('t1', 0.3)],
    ]);

    const deps = makeDeps(adapter);
    await settleCancelledOrder(deps, 'order-1', trackedOrder, 'CANCELLED', 0.3);
    await scheduledTimeouts[0].fn();
    await scheduledTimeouts[1].fn();
    await scheduledTimeouts[2].fn();

    assert.equal(ledger.ingested.length, 1, 'fill ingested on eventual success');
    assert.deepEqual(markSettledCalls, ['order-1'], 'settles on success');
  });

  it('keeps retrying when adapter returns partial history (ledger short of WS-reported cumulative)', async () => {
    // Gemini/Crypto.com case: adapter returns only some of the order's
    // fills (0.3 of a 1.0 cancel). With the old behavior (`fillsCount > 0`
    // = success), the chain would settle and lose the missing 0.7. With
    // the fix (`recordedSize < filledSize` = still needs catchup), the
    // chain retries.
    const adapter = makeAdapter([[makeFill('t1', 0.3)]]);

    const result = await settleCancelledOrder(
      makeDeps(adapter), 'order-1', trackedOrder, 'CANCELLED', 1.0
    );

    assert.deepEqual(result, { settledNow: false, retryScheduled: true },
      'must NOT settle when ledger covers only 0.3 of the 1.0 cancelled cumulative');
    assert.equal(markSettledCalls.length, 0, 'order not settled yet — retry pending');
    assert.equal(scheduledTimeouts.length, 1, 'retry scheduled');
  });

  it('cancel retry chain reads the mutable target so a replayed CANCELLED can advance filledSize mid-flight', async () => {
    // First attempt fails (adapter throws); retry is scheduled.
    // Meanwhile a replayed CANCELLED advances filledSize 0.3 -> 0.7.
    // The retry must read the new target and ingest enough fills to
    // cover 0.7 — not stop short at the captured 0.3.
    const adapter = makeAdapter([
      new Error('boom'),                                  // attempt 0
      [makeFill('t1', 0.3), makeFill('t2', 0.4)],          // attempt 1 — full set covering 0.7
    ]);

    const target = { filledSize: 0.3 };
    const deps = { ...makeDeps(adapter), getCurrentFilledSize: () => target.filledSize };

    const r = await settleCancelledOrder(deps, 'order-1', trackedOrder, 'CANCELLED', 0.3);
    assert.equal(r.retryScheduled, true);
    assert.equal(ledger.ingested.length, 0);

    // Replayed CANCELLED with larger cumulative — advance the target.
    target.filledSize = 0.7;

    // Run the queued retry. With the fix, the chain re-reads target=0.7,
    // calls ingest with cumulativeFilledSize=0.7, and ingests both fills
    // (covering the full 0.7). Without the fix, it would use the captured
    // 0.3 and settle as soon as ledger covered 0.3 (stopping short).
    await scheduledTimeouts[0].fn();

    assert.equal(ledger.ingested.length, 2,
      'retry must observe target=0.7 and ingest the full set, not stop at 0.3');
    assert.deepEqual(markSettledCalls, ['order-1']);
  });

  it('cancel retry routes through enqueueWork when provided so replays serialize', async () => {
    // Verifies T32 wiring: settleCancelledOrder's retry callback uses
    // deps.enqueueWork (when provided) so a replayed CANCELLED arriving
    // during the retry window doesn't start a parallel chain.
    const adapter = makeAdapter([new Error('boom'), [makeFill('t1', 0.3)]]);
    const enqueueLog = [];
    const fakeEnqueueWork = async (key, work) => {
      enqueueLog.push(key);
      return work();
    };

    const deps = { ...makeDeps(adapter), enqueueWork: fakeEnqueueWork };
    await settleCancelledOrder(deps, 'order-1', trackedOrder, 'CANCELLED', 0.3);

    // First synchronous call failed, retry scheduled.
    assert.equal(scheduledTimeouts.length, 1);
    assert.equal(enqueueLog.length, 0, 'no enqueue yet — first call ran inline');

    await scheduledTimeouts[0].fn();

    assert.deepEqual(enqueueLog, ['order-1'], 'retry callback routed through enqueueWork');
    assert.deepEqual(markSettledCalls, ['order-1'], 'retry settled via the queue');
  });

  it('FAILED status follows the same path as CANCELLED', async () => {
    const adapter = makeAdapter([new Error('boom')]);

    const result = await settleCancelledOrder(
      makeDeps(adapter), 'order-1', trackedOrder, 'FAILED', 0.5
    );

    assert.equal(result.retryScheduled, true);
    assert.equal(markSettledCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// createTimerTracker: regression coverage for service-stop timer cancellation
// (T8 — preventing post-stop callbacks from writing to a stale fillLedger)
// ---------------------------------------------------------------------------

describe('createTimerTracker', () => {
  it('cancelAll prevents pending callbacks from firing', async () => {
    const tracker = createTimerTracker();
    let fired = 0;
    tracker.trackedSetTimeout(() => { fired += 1; }, 25);
    tracker.trackedSetTimeout(() => { fired += 1; }, 30);

    assert.equal(tracker.size(), 2, 'two pending timers');
    assert.equal(tracker.cancelAll(), 2, 'cancelAll returns count cancelled');

    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(fired, 0, 'cancelled timers must not fire');
    assert.equal(tracker.size(), 0, 'tracker is drained after cancelAll');
  });

  it('removes IDs from the pending set when callbacks fire normally', async () => {
    const tracker = createTimerTracker();
    let fired = 0;
    tracker.trackedSetTimeout(() => { fired += 1; }, 5);

    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(fired, 1, 'callback fired');
    assert.equal(tracker.size(), 0, 'fired callback was removed from tracker');
  });

  it('trackedSetTimeout no-ops after cancelAll so callbacks cannot reschedule themselves', async () => {
    // Guards against the race where a callback fires just before stop()
    // and, before being clearTimeout-able, invokes trackedSetTimeout to
    // chain another retry (e.g. settleCancelledOrder's recursion). Once
    // stopped, new schedules must be rejected outright.
    const tracker = createTimerTracker();
    let postStopFired = 0;

    tracker.cancelAll();
    assert.equal(tracker.isStopped(), true);

    const id = tracker.trackedSetTimeout(() => { postStopFired += 1; }, 5);
    assert.equal(id, null, 'trackedSetTimeout returns null after stop instead of scheduling');

    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(postStopFired, 0, 'rejected schedule must not fire');
    assert.equal(tracker.size(), 0, 'rejected schedule must not enter pending set');
  });

  it('isStopped reflects state + post-stop already-queued callbacks bail before invoking fn', async () => {
    // This guards against the race where setTimeout's callback is already
    // queued (between firing and clearTimeout being called). The wrapped
    // callback must check the stopped flag and skip fn() to prevent
    // post-stop writes through user callbacks.
    const tracker = createTimerTracker();
    let fired = 0;

    // Schedule a 0ms timer so the callback is queued immediately.
    tracker.trackedSetTimeout(() => { fired += 1; }, 0);

    assert.equal(tracker.isStopped(), false);
    // Cancel synchronously before yielding to the event loop. Even if a
    // 0ms timer fires before clearTimeout could reach it (in some races),
    // the wrapped callback's stopped check prevents fn() from running.
    tracker.cancelAll();
    assert.equal(tracker.isStopped(), true);

    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(fired, 0, 'cancelAll must prevent fn from running, even via the stopped flag');
  });

  it('integrates with settleCancelledOrder retry chain — cancelAll stops the chain', async () => {
    // This exercises the full factory pattern: pass tracker.trackedSetTimeout
    // as deps.scheduleTimeout. After cancelAll, the retry recursion stops.
    const tracker = createTimerTracker();
    let fillFetches = 0;
    const adapter = {
      getOrderFills: async () => { fillFetches += 1; throw new Error('boom'); },
    };
    const ledger = makeLedger();
    const trackedOrder = { type: 'take_profit', placedAt: Date.now(), status: 'open' };

    const deps = {
      adapter,
      fillLedger: ledger,
      exchange: 'coinbase',
      markSettled: () => {},
      untrackOrder: () => {},
      retryDelayBaseMs: 10,
      retryDelayMaxMs: 20,
      untrackDelayMs: 10,
      scheduleTimeout: tracker.trackedSetTimeout,
    };

    await settleCancelledOrder(deps, 'order-1', trackedOrder, 'CANCELLED', 0.3);

    // First synchronous attempt threw → 1 fetch, 1 retry scheduled.
    assert.equal(fillFetches, 1);
    assert.equal(tracker.size(), 1, 'one retry timer pending');

    // Simulate service stop before the retry fires.
    tracker.cancelAll();

    // Wait long enough that an uncancelled retry would have fired and
    // chained another adapter call.
    await new Promise(resolve => setTimeout(resolve, 60));

    assert.equal(fillFetches, 1, 'retry must NOT have fired after cancelAll');
    assert.equal(trackedOrder.status, 'cancelled', 'status flip on initial call still applied');
  });
});

// ---------------------------------------------------------------------------
// createOrderMailbox: per-orderId serialization (T28 — partial / FILLED /
// CANCELLED for the same order must run in order) with bounded, coalesced
// retained work (issue #1026)
// ---------------------------------------------------------------------------

// Helper: a deferred promise with explicit resolve handle
const tick = () => new Promise(r => setImmediate(r));
const pendingOrderWrites = () => getPendingWrites().filter(w => w.label.startsWith('market-order:')).length;

describe('createOrderMailbox', () => {
  it('serializes work for the same key in post order', async () => {
    const mb = createOrderMailbox();
    const log = [];
    const a = deferred();
    const b = deferred();

    const p1 = mb.post('order-1', 'a', async () => {
      log.push('a:start');
      await a.promise;
      log.push('a:end');
    });
    const p2 = mb.post('order-1', 'b', async () => {
      log.push('b:start');
      await b.promise;
      log.push('b:end');
    });

    await tick();
    assert.deepEqual(log, ['a:start'], 'b must not start until a finishes');

    a.resolve();
    await p1;
    await tick();
    assert.deepEqual(log, ['a:start', 'a:end', 'b:start'], 'b starts only after a ends');

    b.resolve();
    await p2;
    assert.deepEqual(log, ['a:start', 'a:end', 'b:start', 'b:end']);
  });

  it('different keys run concurrently', async () => {
    const mb = createOrderMailbox();
    const log = [];
    const a = deferred();

    const p1 = mb.post('order-1', 'u', async () => {
      log.push('a:start');
      await a.promise;
      log.push('a:end');
    });
    const p2 = mb.post('order-2', 'u', async () => { log.push('b:run'); });

    await p2;
    assert.ok(log.includes('a:start'), 'order-1 work started');
    assert.ok(log.includes('b:run'), 'order-2 ran without waiting for order-1');
    assert.ok(!log.includes('a:end'), 'order-1 still in flight');

    a.resolve();
    await p1;
  });

  it('a failure rejects its own callers but does not poison the key', async () => {
    const mb = createOrderMailbox();
    const log = [];

    const p1 = mb.post('order-1', 'u', async () => { throw new Error('boom'); });
    await assert.rejects(p1, /boom/);
    const p2 = mb.post('order-1', 'u', async () => { log.push('ran'); });

    await p2;
    await tick();
    assert.deepEqual(log, ['ran'], 'later work must run after a failed pass');
    assert.equal(mb.stats().keys, 0, 'key released once its mailbox drains');
  });

  it('partial then FILLED for the same order: FILLED observes the partial-advanced watermark', async () => {
    const mb = createOrderMailbox();
    const watermark = { value: 0 };
    const log = [];
    const partialFetchDone = deferred();

    mb.post('order-1', 'update', async () => {
      log.push('partial:fetch');
      await partialFetchDone.promise;
      watermark.value = 0.4;
      log.push('partial:done');
    });
    await tick();
    const filledP = mb.post('order-1', 'filled-retry', async () => {
      log.push('filled:read-watermark');
      assert.equal(watermark.value, 0.4, 'FILLED must observe partial-advanced watermark');
      log.push('filled:done');
    });

    await tick();
    assert.deepEqual(log, ['partial:fetch'], 'FILLED must wait for partial');

    partialFetchDone.resolve();
    await filledP;
    assert.deepEqual(log, ['partial:fetch', 'partial:done', 'filled:read-watermark', 'filled:done']);
  });

  it('coalesces a sustained burst for one key into one pending merged snapshot', async () => {
    const mb = createOrderMailbox();
    const hold = deferred();
    const seen = [];
    const run = async (payload) => { seen.push(payload); if (seen.length === 1) await hold.promise; };
    const merge = (pending, next) => Math.max(pending, next);

    const first = mb.post('order-1', 'update', run, { payload: 0 });
    await tick(); // first pass is now awaiting
    const before = pendingOrderWrites();

    const promises = new Set();
    for (let i = 1; i <= 20_000; i += 1) promises.add(mb.post('order-1', 'update', run, { payload: i, merge }));

    assert.equal(promises.size, 1, 'every coalesced caller shares one promise');
    assert.deepEqual(mb.stats(), { keys: 1, pendingSlots: 1, active: 1, ready: 0 },
      'one active pass plus one pending snapshot, regardless of arrivals');
    assert.equal(pendingOrderWrites(), before, 'no pending-write entry per arrival');

    hold.resolve();
    await first;
    await [...promises][0];
    assert.deepEqual(seen, [0, 20_000], 'exactly one further pass with the merged (highest) snapshot');
    await tick();
    assert.equal(mb.stats().keys, 0);
  });

  it('runs at most `concurrency` keys at once and lists each ready key once', async () => {
    const mb = createOrderMailbox({ concurrency: 4 });
    const hold = deferred();
    let running = 0;
    let peak = 0;
    const run = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await hold.promise;
      running -= 1;
    };

    const all = [];
    for (let k = 0; k < 10; k += 1) {
      for (let i = 0; i < 50; i += 1) all.push(mb.post(`order-${k}`, 'update', run, { payload: i, merge: (_p, n) => n }));
    }
    await tick();
    assert.equal(running, 4, 'only four consumers start');
    assert.deepEqual(mb.stats(), { keys: 10, pendingSlots: 6, active: 4, ready: 6 },
      'six waiting keys, each listed once with one slot');

    hold.resolve();
    await Promise.all(all);
    assert.equal(peak, 4, 'never more than four concurrent consumers');
    await tick();
    assert.equal(mb.stats().keys, 0);
  });

  it('keeps one pending slot per retry kind', async () => {
    const mb = createOrderMailbox();
    const hold = deferred();
    const log = [];
    mb.post('order-1', 'update', async () => { await hold.promise; });
    await tick();
    for (let i = 0; i < 1000; i += 1) mb.post('order-1', 'filled-retry', async () => { log.push(`retry-${i}`); });
    assert.equal(mb.stats().pendingSlots, 1);
    hold.resolve();
    await mb.post('order-1', 'filled-retry', async () => { log.push('latest'); });
    assert.deepEqual(log, ['latest'], 'only the latest retry work runs');
  });

  it('stop settles pending callers and the in-flight key, and later posts resolve immediately', async () => {
    const mb = createOrderMailbox();
    const hold = deferred();
    let pendingRan = false;
    const active = mb.post('order-1', 'update', async () => { await hold.promise; return 'done'; });
    await tick();
    const queued = mb.post('order-1', 'update', async () => { pendingRan = true; });
    const otherHold = deferred();
    const waiting = [];
    for (let k = 0; k < 6; k += 1) waiting.push(mb.post(`order-w${k}`, 'update', async () => { await otherHold.promise; }));
    await tick();

    const joined = mb.stop();
    assert.equal(await queued, undefined, 'pending caller resolves without running');
    await Promise.all(waiting.slice(4)); // the two keys that never got a consumer
    assert.equal(await mb.post('order-2', 'update', async () => { throw new Error('must not run'); }), undefined);

    hold.resolve();
    otherHold.resolve();
    assert.equal(await active, 'done', 'in-flight work completes normally');
    await joined;
    assert.equal(pendingRan, false);
    assert.equal(mb.stats().keys, 0, 'ownership of every key released');
  });
});

describe('handleOrderUpdate under a feed burst (issue #1026)', () => {
  const makeSvc = (getOrderFills) => {
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter({ getOrderFills });
    const ledger = makeLedger();
    svc._test.injectFillLedger(ledger);
    svc._test.injectProductId('BTC-USDC');
    const fills = captureFinalizedFills(svc);
    return { svc, ledger, fills };
  };
  const fill = (tradeId, orderId, size) => ({ tradeId, orderId, side: 'sell', price: 70000, size, totalCommission: 0.01 });

  it('a held fetch plus 20,001 updates for one order retains constant work', async () => {
    const release = deferred();
    let fetches = 0;
    const { svc, ledger } = makeSvc(async () => {
      fetches += 1;
      if (fetches === 1) {
        await release.promise;
        return [fill('t1', 'order-B', 0.1)];
      }
      return [fill('t1', 'order-B', 0.1), fill('t2', 'order-B', 0.2)];
    });
    svc.trackOrder('order-B', { type: 'take_profit', price: 70000, size: 1, placedAt: Date.now() });

    const first = svc._test.handleOrderUpdate({ orderId: 'order-B', status: 'OPEN', filledSize: 0.1, averageFilledPrice: 70000, totalFees: 0.01 });
    while (fetches === 0) await tick();
    const before = pendingOrderWrites();

    const callers = new Set();
    for (let i = 0; i < 20_001; i += 1) {
      callers.add(svc._test.handleOrderUpdate({
        orderId: 'order-B', status: 'OPEN', filledSize: i === 20_000 ? 0.3 : 0.1, averageFilledPrice: 70000, totalFees: 0.01,
      }));
    }
    await tick();
    assert.equal(fetches, 1, 'one active REST fetch');
    assert.equal(pendingOrderWrites(), before, 'pending writes do not grow with arrivals');
    assert.equal(svc._test.orderMailbox.stats().pendingSlots, 1, 'one pending merged snapshot');

    release.resolve();
    await first;
    await Promise.all(callers);
    assert.equal(fetches, 2, 'exactly one further pass after the held fetch');
    assert.deepEqual([...ledger.seen].sort(), ['t1', 't2'], 'larger cumulative from the burst was ingested');
    await tick();
    assert.equal(svc._test.orderMailbox.stats().keys, 0);
    svc.stop();
  });

  it('a FILLED correction arriving during a fetch books once with the latest aggregates', async () => {
    const release = deferred();
    let fetches = 0;
    const { svc, ledger, fills } = makeSvc(async () => {
      fetches += 1;
      if (fetches === 1) {
        await release.promise;
        return [fill('f1', 'order-F', 0.2)];
      }
      return [fill('f1', 'order-F', 0.2), fill('f2', 'order-F', 0.4)];
    });
    svc.trackOrder('order-F', { type: 'take_profit', price: 70000, size: 0.6, placedAt: Date.now() });

    const first = svc._test.handleOrderUpdate({ orderId: 'order-F', status: 'OPEN', filledSize: 0.2, averageFilledPrice: 70000, totalFees: 0.02 });
    while (fetches === 0) await tick();
    const burst = [];
    for (let i = 0; i < 5000; i += 1) {
      burst.push(svc._test.handleOrderUpdate({ orderId: 'order-F', status: 'OPEN', filledSize: 0.2, averageFilledPrice: 70000, totalFees: 0.02 }));
    }
    burst.push(svc._test.handleOrderUpdate({ orderId: 'order-F', status: 'FILLED', filledSize: 0.6, averageFilledPrice: 70100, totalFees: 0.06 }));
    // Trailing placeholder snapshots must not downgrade the terminal or its fee.
    burst.push(svc._test.handleOrderUpdate({ orderId: 'order-F', status: 'FILLED', filledSize: 0.6, averageFilledPrice: 0, totalFees: 0 }));
    burst.push(svc._test.handleOrderUpdate({ orderId: 'order-F', status: 'OPEN', filledSize: 0.6, averageFilledPrice: 0, totalFees: 0 }));

    release.resolve();
    await first;
    await Promise.all(burst);
    assert.equal(fills.length, 1, 'exactly one terminal finalization');
    assert.equal(fills[0].size, 0.6);
    assert.equal(fills[0].price, 70100);
    assert.equal(fills[0].fees, 0.06);
    assert.equal(ledger.ingested.length, 2, 'each trade booked once');

    // A late duplicate after finalize stays a no-op.
    await svc._test.handleOrderUpdate({ orderId: 'order-F', status: 'FILLED', filledSize: 0.6, averageFilledPrice: 70100, totalFees: 0.06 });
    assert.equal(fills.length, 1);
    svc.stop();
  });

  it('a CANCELLED-then-reclassified FILLED during a fetch finalizes as a fill', async () => {
    const release = deferred();
    let fetches = 0;
    const { svc, fills } = makeSvc(async () => {
      fetches += 1;
      if (fetches === 1) await release.promise;
      return [fill('c1', 'order-C', 0.5)];
    });
    svc.trackOrder('order-C', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    const first = svc._test.handleOrderUpdate({ orderId: 'order-C', status: 'OPEN', filledSize: 0.1, averageFilledPrice: 70000, totalFees: 0.01 });
    while (fetches === 0) await tick();
    const a = svc._test.handleOrderUpdate({ orderId: 'order-C', status: 'CANCELLED', filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0, completionPercentage: 60 });
    const b = svc._test.handleOrderUpdate({ orderId: 'order-C', status: 'CANCELLED', filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05, completionPercentage: 100 });
    const c = svc._test.handleOrderUpdate({ orderId: 'order-C', status: 'CANCELLED', filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0, completionPercentage: 60 });

    release.resolve();
    await Promise.all([first, a, b, c]);
    assert.equal(fills.length, 1, 'reclassified fill fires once');
    assert.equal(fills[0].size, 0.5);
    assert.equal(fills[0].fees, 0.05);
    svc.stop();
  });

  it('across many orders no more than four REST-backed consumers run at once', async () => {
    const release = deferred();
    let inFlight = 0;
    let peak = 0;
    const { svc, ledger } = makeSvc(async (orderId) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await release.promise;
      inFlight -= 1;
      return [fill(`m-${orderId}`, orderId, 0.1)];
    });
    const all = [];
    for (let k = 0; k < 12; k += 1) {
      svc.trackOrder(`order-M${k}`, { type: 'take_profit', price: 70000, size: 0.1, placedAt: Date.now() });
    }
    for (let i = 0; i < 100; i += 1) {
      for (let k = 0; k < 12; k += 1) {
        all.push(svc._test.handleOrderUpdate({ orderId: `order-M${k}`, status: 'OPEN', filledSize: 0.1, averageFilledPrice: 70000, totalFees: 0.01 }));
      }
    }
    await tick();
    await tick();
    assert.equal(inFlight, ORDER_CONSUMER_CONCURRENCY);
    assert.equal(svc._test.orderMailbox.stats().ready, 12 - ORDER_CONSUMER_CONCURRENCY, 'each waiting order listed once');

    release.resolve();
    await Promise.all(all);
    assert.equal(peak, ORDER_CONSUMER_CONCURRENCY);
    assert.equal(ledger.ingested.length, 12, 'every order ingested once');
    svc.stop();
  });

  it('stop during a held fetch settles every caller and releases the order key', async () => {
    const release = deferred();
    let fetches = 0;
    const { svc } = makeSvc(async () => {
      fetches += 1;
      await release.promise;
      return [];
    });
    svc.trackOrder('order-S', { type: 'take_profit', price: 70000, size: 1, placedAt: Date.now() });
    const first = svc._test.handleOrderUpdate({ orderId: 'order-S', status: 'OPEN', filledSize: 0.1, averageFilledPrice: 70000, totalFees: 0 });
    while (fetches === 0) await tick();
    const queued = svc._test.handleOrderUpdate({ orderId: 'order-S', status: 'FILLED', filledSize: 1, averageFilledPrice: 70000, totalFees: 0.1 });

    svc.stop();
    assert.equal(await queued, undefined, 'queued caller settles on stop');
    release.resolve();
    await first;
    await tick();
    assert.equal(fetches, 1, 'queued work never ran after stop');
    assert.equal(svc._test.orderMailbox.stats().keys, 0);
    assert.equal(getPendingWrites().filter(w => w.label === 'market-order:order-S').length, 0, 'ownership released');
  });
});

// ---------------------------------------------------------------------------
// Integration: handleOrderUpdate via the real factory (uses _test hooks)
//
// These cover the regression points one layer up from the helpers — the
// terminal-status guard at the top of processOrderUpdate had previously
// blocked replayed CANCELLED events from reaching the mutable-target
// update logic, even when a retry chain was still in flight.
// ---------------------------------------------------------------------------

describe('handleOrderUpdate integration: replayed CANCELLED reaches target update during retry chain', () => {
  it('replayed CANCELLED with larger filledSize advances the in-flight retry target via processOrderUpdate', async () => {
    // First CANCELLED: filledSize=0.3, fetch fails → retry scheduled.
    // Replayed CANCELLED: filledSize=0.7 — must reach the cancel branch
    // and update the pending target so the retry catches up to 0.7.
    let callIdx = 0;
    const responses = [
      new Error('boom'),                                   // attempt 0 fails
      [{ tradeId: 't1', orderId: 'order-X', side: 'sell', price: 70000, size: 0.3, totalCommission: 0.05 },
       { tradeId: 't2', orderId: 'order-X', side: 'sell', price: 70000, size: 0.4, totalCommission: 0.05 }], // retry: full set
    ];
    const fakeAdapter = {
      getOrderFills: async () => {
        const r = responses[Math.min(callIdx, responses.length - 1)];
        callIdx += 1;
        if (r instanceof Error) throw r;
        return r;
      },
    };

    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingestedTradeIds = [];
    const fakeLedger = {
      ingestFill: (fill) => {
        const tradeId = fill.tradeId;
        if (ingestedTradeIds.includes(tradeId)) return { ingested: false, fill: null };
        ingestedTradeIds.push(tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => ingestedTradeIds.map(id => ({ size: id === 't1' ? 0.3 : 0.4 })),
      getRecordedSizeForOrder: () => ingestedTradeIds.reduce((s, id) => s + (id === 't1' ? 0.3 : 0.4), 0),
      persist: () => {},
    };
    svc._test.injectFillLedger(fakeLedger);
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-X', { type: 'take_profit', price: 70000, size: 0.7, placedAt: Date.now() });

    // First CANCELLED at 0.3 — fetch fails, retry scheduled.
    await svc._test.handleOrderUpdate({ orderId: 'order-X', status: 'CANCELLED', filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0 });

    const pending = svc._test.pendingTerminalRetries.get('order-X');
    assert.ok(pending, 'retry must be pending after first cancel failed');
    assert.equal(pending.filledSize, 0.3, 'initial target captured');

    // Replayed CANCELLED at 0.7 — must update the target despite the
    // settled-status guard (status was flipped to 'cancelled' on the first
    // call's settleCancelledOrder attempt 0).
    await svc._test.handleOrderUpdate({ orderId: 'order-X', status: 'CANCELLED', filledSize: 0.7, averageFilledPrice: 70000, totalFees: 0 });

    assert.equal(svc._test.pendingTerminalRetries.get('order-X').filledSize, 0.7,
      'replayed CANCELLED must advance the mutable target the in-flight retry reads');

    // Cleanup so timers don't leak into other tests
    svc.stop();
  });

  it('pre-populates pendingTerminalRetries before first CANCELLED await so race-arriving replays update target', async () => {
    // Block getOrderFills until the test resolves the deferred — gives
    // us a window between status flip and await resolution to fire a
    // replayed CANCELLED. Without the pre-population fix, the replay
    // would see status='cancelled' AND no pendingTerminalRetries entry,
    // hit the settled-status guard, and be dropped.
    let resolveFetch;
    const firstFetch = new Promise((resolve) => { resolveFetch = resolve; });
    let firstCallStarted = false;
    const fakeAdapter = {
      getOrderFills: async () => {
        firstCallStarted = true;
        await firstFetch;
        throw new Error('boom');
      },
    };

    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);

    const fakeLedger = {
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    };
    svc._test.injectFillLedger(fakeLedger);
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-Z', { type: 'take_profit', price: 70000, size: 0.7, placedAt: Date.now() });

    // Fire-and-forget the first CANCELLED — its handler will await the
    // deferred fetch.
    const firstP = svc._test.handleOrderUpdate({
      orderId: 'order-Z', status: 'CANCELLED', filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0,
    });

    // Wait until the first call has reached the await
    await new Promise(r => setImmediate(r));
    while (!firstCallStarted) await new Promise(r => setImmediate(r));

    // Verify pre-population happened synchronously during the first call.
    let target = svc._test.pendingTerminalRetries.get('order-Z');
    assert.ok(target, 'pendingTerminalRetries must be populated synchronously, before the first await');
    assert.equal(target.filledSize, 0.3, 'pre-populated with first call\'s filledSize');

    // Replayed CANCELLED with larger filledSize. Don't await — the
    // replay queues behind the first call (order-mailbox serialization),
    // which is itself blocked on resolveFetch. We only need to verify
    // the synchronous prelude advances the target.
    svc._test.handleOrderUpdate({
      orderId: 'order-Z', status: 'CANCELLED', filledSize: 0.7, averageFilledPrice: 70000, totalFees: 0,
    });

    target = svc._test.pendingTerminalRetries.get('order-Z');
    assert.equal(target.filledSize, 0.7,
      'replay during the first await must advance the pre-populated target via the synchronous prelude');

    // Let the first call finish (it will throw + schedule retry, which
    // serves as the resolution path for the queued replay too).
    resolveFetch();
    await firstP;

    svc.stop();
  });

  it('replayed FILLED during retry await updates target with new aggregates (price/fees)', async () => {
    // First FILLED: filledSize=0.3, avgPrice=70000, fees=0.05.
    //  - getOrderFills returns subset (0.3) → ledger short of (in
    //    reality, also 0.3 — but we test the target replay path).
    //  Wait, simpler: schedule a retry. Then a replayed FILLED arrives
    //  with larger filledSize=0.7, avgPrice=70500, fees=0.10. The
    //  in-flight retry's target must reflect those updated aggregates.
    let callIdx = 0;
    const responses = [
      new Error('boom'),                                   // attempt 0 fails → retry
      [{ tradeId: 't1', orderId: 'order-Y', side: 'sell', price: 70000, size: 0.3, totalCommission: 0.05 },
       { tradeId: 't2', orderId: 'order-Y', side: 'sell', price: 70500, size: 0.4, totalCommission: 0.05 }],
    ];
    const fakeAdapter = {
      getOrderFills: async () => {
        const r = responses[Math.min(callIdx, responses.length - 1)];
        callIdx += 1;
        if (r instanceof Error) throw r;
        return r;
      },
    };

    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);

    const ingestedTradeIds = new Set();
    const fakeLedger = {
      ingestFill: (fill) => {
        if (ingestedTradeIds.has(fill.tradeId)) return { ingested: false, fill: null };
        ingestedTradeIds.add(fill.tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingestedTradeIds).map(id => ({ size: id === 't1' ? 0.3 : 0.4 })),
      getRecordedSizeForOrder: () => Array.from(ingestedTradeIds).reduce((s, id) => s + (id === 't1' ? 0.3 : 0.4), 0),
      persist: () => {},
    };
    svc._test.injectFillLedger(fakeLedger);
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-Y', { type: 'take_profit', price: 70000, size: 0.7, placedAt: Date.now() });

    const fills = captureFinalizedFills(svc);

    // First FILLED at 0.3 with avg=70000 — fetch fails, retry scheduled.
    await svc._test.handleOrderUpdate({
      orderId: 'order-Y', status: 'FILLED',
      filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0.05,
    });

    const target = svc._test.pendingTerminalRetries.get('order-Y');
    assert.ok(target, 'retry should be pending');
    assert.equal(target.filledSize, 0.3);
    assert.equal(target.averageFilledPrice, 70000);

    // Replayed FILLED at 0.7 with new aggregates — must update target
    // synchronously (handleOrderUpdate prelude) before the retry can
    // settle against stale 0.3/70000.
    await svc._test.handleOrderUpdate({
      orderId: 'order-Y', status: 'FILLED',
      filledSize: 0.7, averageFilledPrice: 70500, totalFees: 0.10,
    });

    assert.equal(target.filledSize, 0.7,
      'replay must advance target.filledSize synchronously');
    assert.equal(target.averageFilledPrice, 70500,
      'replay must update averageFilledPrice on FILLED');
    assert.equal(target.totalFees, 0.10,
      'replay must update totalFees on FILLED');

    svc.stop();
  });

  it('replayed CANCELLED with larger cumulative restarts catchup after the prior chain has settled', async () => {
    // Adapters that synthesize getOrderFills from recent-trade queries
    // (Gemini, Crypto.com) can return only a partial history on the first
    // cancel and the rest later. Without keeping the pendingTerminalRetries
    // entry alive after the first synchronous settle, the replay would hit
    // the settled-status guard and the missing fills would be lost.
    //
    // First CANCELLED at 0.3 — getOrderFills returns [t1=0.3] → settles cleanly.
    // Replayed CANCELLED at 0.7 — getOrderFills now returns [t1=0.3, t2=0.4]
    // (the adapter's recent-trade window has expanded). The cancel branch
    // must detect target.settled=true + larger filledSize, restart catchup,
    // and ingest the missing 0.4.
    let callIdx = 0;
    const responses = [
      [{ tradeId: 't1', orderId: 'order-W', side: 'sell', price: 70000, size: 0.3, totalCommission: 0.05 }],
      [{ tradeId: 't1', orderId: 'order-W', side: 'sell', price: 70000, size: 0.3, totalCommission: 0.05 },
       { tradeId: 't2', orderId: 'order-W', side: 'sell', price: 70000, size: 0.4, totalCommission: 0.05 }],
    ];
    const fakeAdapter = {
      getOrderFills: async () => {
        const r = responses[Math.min(callIdx, responses.length - 1)];
        callIdx += 1;
        return r;
      },
    };

    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Map(); // tradeId -> size
    const fakeLedger = {
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.set(fill.tradeId, fill.size);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested.values()).map(size => ({ size })),
      getRecordedSizeForOrder: () => Array.from(ingested.values()).reduce((s, sz) => s + sz, 0),
      persist: () => {},
    };
    svc._test.injectFillLedger(fakeLedger);
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-W', { type: 'take_profit', price: 70000, size: 0.7, placedAt: Date.now() });

    // First CANCELLED at 0.3 — settles cleanly with [t1].
    await svc._test.handleOrderUpdate({ orderId: 'order-W', status: 'CANCELLED', filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0 });

    const afterFirst = svc._test.pendingTerminalRetries.get('order-W');
    assert.ok(afterFirst, 'entry must stay alive after first settle (do not delete)');
    assert.equal(afterFirst.settled, true, 'wrapped markSettled must flip target.settled');
    assert.equal(afterFirst.filledSize, 0.3, 'target tracks the prior settle\'s cumulative');
    assert.equal(ingested.size, 1, 'first settle ingested t1 only');

    // Replayed CANCELLED at 0.7 — must restart catchup and ingest t2.
    await svc._test.handleOrderUpdate({ orderId: 'order-W', status: 'CANCELLED', filledSize: 0.7, averageFilledPrice: 70000, totalFees: 0 });

    assert.equal(ingested.size, 2, 'restart catchup must ingest the missing t2');
    assert.ok(ingested.has('t2'), 't2 must be in the ledger');
    const afterReplay = svc._test.pendingTerminalRetries.get('order-W');
    assert.equal(afterReplay.filledSize, 0.7, 'target.filledSize advanced to replay\'s cumulative');
    assert.equal(afterReplay.settled, true, 'restarted chain settled cleanly');

    svc.stop();
  });

  it('CANCELLED replay arriving DURING the prior chain still triggers a restart when the chain settled at the smaller value', async () => {
    // Race: handleOrderUpdate's synchronous prelude advances target.filledSize
    // for the in-flight retry to read on its next attempt — but the chain's
    // attempt-0 path uses the parameter passed at call time, not the target.
    // If the chain happens to settle on attempt 0 (adapter returned just
    // enough on the first try), the prelude-advanced target.filledSize is
    // then "ahead" of what the ledger actually covers. The cancel branch
    // must compare against trackedOrder.lastIngestedFilledSize (the real
    // watermark), not target.filledSize, so the gap is still detected and
    // restart catch-up runs.
    let resolveFirstFetch;
    const firstFetch = new Promise((resolve) => { resolveFirstFetch = resolve; });
    let callIdx = 0;
    const fakeAdapter = {
      getOrderFills: async () => {
        const idx = callIdx;
        callIdx += 1;
        if (idx === 0) {
          // First call: block until the test fires the replay, then return
          // just enough to settle attempt 0 at filledSize=0.3.
          await firstFetch;
          return [{ tradeId: 't1', orderId: 'order-V', side: 'sell', price: 70000, size: 0.3, totalCommission: 0.05 }];
        }
        // Second call (restart catchup): full set covering 0.7.
        return [
          { tradeId: 't1', orderId: 'order-V', side: 'sell', price: 70000, size: 0.3, totalCommission: 0.05 },
          { tradeId: 't2', orderId: 'order-V', side: 'sell', price: 70000, size: 0.4, totalCommission: 0.05 },
        ];
      },
    };

    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Map();
    const fakeLedger = {
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.set(fill.tradeId, fill.size);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested.values()).map(size => ({ size })),
      getRecordedSizeForOrder: () => Array.from(ingested.values()).reduce((s, sz) => s + sz, 0),
      persist: () => {},
    };
    svc._test.injectFillLedger(fakeLedger);
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-V', { type: 'take_profit', price: 70000, size: 0.7, placedAt: Date.now() });

    // Fire-and-forget the first CANCELLED — chain is blocked on resolveFirstFetch.
    const firstP = svc._test.handleOrderUpdate({ orderId: 'order-V', status: 'CANCELLED', filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0 });

    // Wait until the chain has reached the await.
    while (callIdx === 0) await new Promise(r => setImmediate(r));

    // Replayed CANCELLED at 0.7 — synchronous prelude advances target.filledSize
    // to 0.7 immediately. The replay's processOrderUpdate queues behind the
    // first call's still-running settleCancelledOrder.
    const secondP = svc._test.handleOrderUpdate({ orderId: 'order-V', status: 'CANCELLED', filledSize: 0.7, averageFilledPrice: 70000, totalFees: 0 });

    const targetMidFlight = svc._test.pendingTerminalRetries.get('order-V');
    assert.equal(targetMidFlight.filledSize, 0.7, 'prelude advanced target.filledSize to 0.7 synchronously');

    // Let the first chain's fetch resolve. Attempt 0 settles at filledSize=0.3
    // (the call-time parameter), even though target.filledSize is now 0.7.
    resolveFirstFetch();
    await firstP;
    await secondP;

    // The replay's processOrderUpdate ran after the first chain settled.
    // It must have detected the ledger gap (lastIngestedFilledSize=0.3 < 0.7)
    // and restarted catch-up to fetch t2.
    assert.equal(ingested.size, 2, 'restart catchup must run despite target.filledSize being equal to replay filledSize');
    assert.ok(ingested.has('t2'), 't2 must be ingested by the restart');

    svc.stop();
  });

  it('replayed FILLED with same filledSize but improved aggregates updates target.averageFilledPrice/totalFees', async () => {
    // On reconnect, Coinbase may replay a terminal FILLED event with the
    // same cumulative filledSize but more complete averageFilledPrice/
    // totalFees (the original may have arrived before WS-side aggregation
    // finalized). The synchronous prelude must update aggregates even
    // when filledSize is unchanged, otherwise finalize runs
    // with stale values.
    const fakeAdapter = {
      getOrderFills: async () => { throw new Error('keep retry pending'); },
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-U', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    // First FILLED at 0.5 with placeholder aggregates — fetch fails, retry pending.
    await svc._test.handleOrderUpdate({
      orderId: 'order-U', status: 'FILLED',
      filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05,
    });

    const target = svc._test.pendingTerminalRetries.get('order-U');
    assert.ok(target, 'retry must be pending');
    assert.equal(target.averageFilledPrice, 70000, 'initial aggregates captured');
    assert.equal(target.totalFees, 0.05);

    // Replayed FILLED with SAME filledSize=0.5 but updated aggregates —
    // the prelude must overwrite the prior values so a settle in the
    // retry chain finalizes with the corrected price/fees.
    await svc._test.handleOrderUpdate({
      orderId: 'order-U', status: 'FILLED',
      filledSize: 0.5, averageFilledPrice: 70500, totalFees: 0.10,
    });

    assert.equal(target.filledSize, 0.5, 'filledSize unchanged');
    assert.equal(target.averageFilledPrice, 70500,
      'replay must update averageFilledPrice even when filledSize is unchanged');
    assert.equal(target.totalFees, 0.10,
      'replay must update totalFees even when filledSize is unchanged');

    svc.stop();
  });

  it('replayed FILLED with placeholder totalFees=0 does NOT clobber a previously-correct nonzero fee total', async () => {
    // websocket-feed normalizes a missing total_fees field to 0. Without
    // a truthy guard, the prelude would overwrite a valid existing fee
    // with the placeholder zero on the replay, causing finalize
    // to report fees=0 even though the original event had the correct
    // value.
    const fakeAdapter = {
      getOrderFills: async () => { throw new Error('keep retry pending'); },
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-S', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    // First FILLED with valid totalFees=0.05 — fetch fails, retry pending.
    await svc._test.handleOrderUpdate({
      orderId: 'order-S', status: 'FILLED',
      filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05,
    });

    const target = svc._test.pendingTerminalRetries.get('order-S');
    assert.ok(target);
    assert.equal(target.totalFees, 0.05);

    // Replayed FILLED with placeholder totalFees=0 — must NOT overwrite.
    await svc._test.handleOrderUpdate({
      orderId: 'order-S', status: 'FILLED',
      filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0,
    });

    assert.equal(target.totalFees, 0.05,
      'placeholder totalFees=0 must not clobber valid existing nonzero fees');

    svc.stop();
  });

  it('partial retry timer reschedules to the fresh attempt delay when a larger WS update arrives', async () => {
    // A pending partial retry that's already backed off to a long delay
    // (e.g. attempt=5 → 32s+) shouldn't sit on that stale delay when a
    // fresh exchange WS update arrives reporting a larger cumulative —
    // the entry must re-arm with the new (smaller) attempt's delay so
    // the new partial gets ingested promptly. The stale timer is left to
    // fire and no-op (the freshly armed timer fires first, consuming the
    // entry; the stale callback bails on the missing-entry check).
    const svc = createMarketDataService('coinbase');
    let scheduledDelays = [];
    // Wrap timerTracker.trackedSetTimeout via the module's _test pattern is
    // not exposed; instead, observe the `console.log` line which includes
    // the delay. Easier: just check that an extra timer is pending after
    // re-arm by counting tracker.size before and after.
    svc._test.injectAdapter({ getOrderFills: async () => { throw new Error('keep retry pending'); } });
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-R', { type: 'take_profit', price: 70000, size: 1.0, placedAt: Date.now() });

    // Pre-populate an entry simulating a chain that's burned 5 attempts
    // and is sitting on a long-delay timer. We don't actually schedule
    // the timer here (the entry alone is enough to verify re-arm logic
    // pre-existing-timer count).
    svc._test.pendingPartialRetries.set('order-R', { filledSize: 0.3, attempt: 5 });
    const baselineTimers = svc._test.timerTracker.size();

    // Fresh WS update at 0.7. Adapter fails so schedulePartialRetry runs
    // with attempt=1. The existing-entry branch must:
    //   1. Reset entry.attempt to 1.
    //   2. Re-arm the timer (so the new attempt=1's smaller delay is
    //      what gets honored, not the stale long delay).
    await svc._test.handleOrderUpdate({
      orderId: 'order-R', status: 'OPEN',
      filledSize: 0.7, averageFilledPrice: 70000, totalFees: 0,
    });

    const entry = svc._test.pendingPartialRetries.get('order-R');
    assert.equal(entry.attempt, 1, 'attempt reset to fresh budget');
    assert.equal(entry.filledSize, 0.7);
    assert.ok(svc._test.timerTracker.size() > baselineTimers,
      'a new timer was armed for the fresh attempt');

    svc.stop();
  });

  for (const status of ['EXPIRED', 'failed', 'REJECTED', 'canceled']) {
    it(`books the executed quantity and settles a stopped fund's ${status} order`, async (t) => {
      const svc = createMarketDataService('coinbase');
      t.after(() => svc.stop());
      const ledger = makeLedger();
      svc._test.injectFillLedger(ledger);
      svc._test.injectAdapter(makeAdapter([[{ tradeId: 't1', orderId: 'stopped-tp', side: 'sell', price: 70000, size: 0.3 }]]));
      svc._test.injectProductId('BTC-USDC');
      svc.trackOrder('stopped-tp', { type: 'take_profit', price: 70000, size: 1, placedAt: Date.now() });
      const event = { orderId: 'stopped-tp', filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0 };

      await svc._test.handleOrderUpdate({ ...event, status: 'FUTURE_STATUS', completionPercentage: 100 });
      assert.equal(svc._test.pendingTerminalRetries.has('stopped-tp'), false);
      assert.equal(svc._test.trackedOrders.get('stopped-tp').filledAt, undefined);

      await svc._test.handleOrderUpdate({ ...event, status });
      assert.equal(ledger.getFillsForOrder('stopped-tp').reduce((sum, fill) => sum + fill.size, 0), 0.3);
      assert.ok(svc._test.pendingTerminalRetries.get('stopped-tp')?.settled);
    });
  }

  it('completionPercentage >= 100 is treated as FILLED even when status is OPEN', async () => {
    // Coinbase can flip completionPercentage to 100 a tick before status
    // flips to FILLED. order-executor.js already treats
    // completionPercentage>=100 as filled; the market-data-service
    // must too, otherwise the brief window where status=OPEN but
    // completion=100 keeps the order in the partial branch and it never
    // reaches the FILLED retry/finalize path while the engine is stopped.
    const fakeAdapter = {
      getOrderFills: async () => [
        { tradeId: 't1', orderId: 'order-Pct', side: 'sell', price: 70000, size: 0.5, totalCommission: 0.05 },
      ],
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Set();
    svc._test.injectFillLedger({
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.add(fill.tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested).map(() => ({ size: 0.5 })),
      getRecordedSizeForOrder: () => ingested.size * 0.5,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-Pct', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    const fills = captureFinalizedFills(svc);

    await svc._test.handleOrderUpdate({
      orderId: 'order-Pct', status: 'OPEN',
      filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05,
      completionPercentage: 100,
    });

    assert.equal(ingested.size, 1, 'completion=100 must trigger the FILLED catch-up (terminal path)');
    assert.equal(fills.length, 1, 'the order must finalize for completion>=100');
    assert.equal(fills[0].size, 0.5);

    svc.stop();
  });

  // EXPIRED must behave like CANCELLED when it lands on a pending FILLED
  // retry chain: the terminal cancel path owns catch-up, the order stays
  // settled, and the FILLED retry timer no longer fires a fill.
  for (const terminal of ['CANCELLED', 'EXPIRED']) {
    it(`${terminal} arriving during a pending FILLED retry settles the order and stops the FILLED chain`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let calls = 0;
      const svc = createMarketDataService('coinbase');
      svc._test.injectAdapter({
        getOrderFills: async () => {
          calls += 1;
          if (calls === 1) throw new Error('boom'); // FILLED attempt 0 fails -> retry armed
          return [{ tradeId: 't1', orderId: 'order-Par', side: 'sell', price: 70000, size: 0.5, totalCommission: 0.05 }];
        },
      });
      const ingested = new Set();
      svc._test.injectFillLedger({
        ingestFill: (fill) => {
          if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
          ingested.add(fill.tradeId);
          return { ingested: true, fill };
        },
        getFillsForOrder: () => Array.from(ingested).map(() => ({ size: 0.5 })),
        getRecordedSizeForOrder: () => ingested.size * 0.5,
        persist: () => {},
      });
      svc._test.injectProductId('BTC-USDC');
      svc.trackOrder('order-Par', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });
      const fills = captureFinalizedFills(svc);

      await svc._test.handleOrderUpdate({ orderId: 'order-Par', status: 'FILLED', filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05 });
      assert.equal(fills.length, 0, 'FILLED catch-up failed; retry pending');
      assert.ok(svc._test.pendingTerminalRetries.get('order-Par')?.timerId != null, 'FILLED retry timer armed');

      await svc._test.handleOrderUpdate({ orderId: 'order-Par', status: terminal, filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0 });
      assert.equal(svc.getOrderStatus('order-Par'), terminal.toLowerCase());
      assert.equal(ingested.size, 1, 'terminal cancel path caught up the fills');

      t.mock.timers.tick(10_000);
      await tick();
      assert.equal(fills.length, 0, `${terminal} must stop the FILLED chain; no FILLED finalization`);
      assert.equal(svc.getOrderStatus('order-Par'), terminal.toLowerCase(), 'order stays settled');
      svc.stop();
    });
  }

  it('OPEN+completionPercentage=100 with zero aggregates is NOT classified as terminal (waits for FILLED with real data)', async () => {
    // Coinbase's WS can briefly emit an OPEN event with completion=100
    // before averageFilledPrice / totalFees are populated on that
    // message. Treating it as terminal would finalize with stale zeros
    // (avgPrice=0, fees=0) and the later FILLED replay carrying the
    // real aggregates would be dropped by the settled-order guard.
    // classifyTerminal must require averageFilledPrice>0 alongside
    // completion=100 so the partial branch holds the order until the
    // proper FILLED event arrives.
    const fakeAdapter = {
      // If we erroneously treated the OPEN+100 event as terminal, the
      // FILLED branch would call ingestNewFillsForOrder and then
      // finalize. With the fix in place, the partial branch does not
      // schedule any FILLED retry, so the adapter should not be hit
      // for the FILLED path — but partial-fill ingestion still fetches.
      getOrderFills: async () => [
        { tradeId: 't-pre', orderId: 'order-Early', side: 'sell', price: 70000, size: 0.5, totalCommission: 0.05 },
      ],
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Set();
    svc._test.injectFillLedger({
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.add(fill.tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested).map(() => ({ size: 0.5 })),
      getRecordedSizeForOrder: () => ingested.size * 0.5,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-Early', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    const fills = captureFinalizedFills(svc);

    // Early WS event: OPEN with completion=100 but aggregates not yet populated.
    await svc._test.handleOrderUpdate({
      orderId: 'order-Early', status: 'OPEN',
      filledSize: 0.5, averageFilledPrice: 0, totalFees: 0,
      completionPercentage: 100,
    });

    assert.equal(fills.length, 0,
      'must NOT finalize while aggregates are unpopulated — would lock in stale zero price/fees');
    assert.equal(svc._test.pendingTerminalRetries.has('order-Early'), false,
      'must NOT eagerly create a terminal target — order stays in partial branch');

    // Now the proper FILLED event arrives with real aggregates.
    await svc._test.handleOrderUpdate({
      orderId: 'order-Early', status: 'FILLED',
      filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05,
      completionPercentage: 100,
    });

    assert.equal(fills.length, 1, 'FILLED with real aggregates must finalize');
    assert.equal(fills[0].price, 70000, 'finalize uses the real averageFilledPrice');
    assert.equal(fills[0].fees, 0.05, 'finalize uses the real totalFees');

    svc.stop();
  });

  it('CANCELLED status with completionPercentage>=100 is classified as FILLED (cancel-after-fill race)', async () => {
    // Mirror of order-executor.js's ordering.
    // When a cancel races with a fill that has just completed, the
    // exchange may report status=CANCELLED with completionPercentage=100.
    // Routing this to the cancel branch would skip finalization
    // and miss a real fill — the fill detection must win over cancel
    // detection in classifyTerminal.
    const fakeAdapter = {
      getOrderFills: async () => [
        { tradeId: 't1', orderId: 'order-CF', side: 'sell', price: 70000, size: 0.4, totalCommission: 0.04 },
      ],
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Set();
    svc._test.injectFillLedger({
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.add(fill.tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested).map(() => ({ size: 0.4 })),
      getRecordedSizeForOrder: () => ingested.size * 0.4,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-CF', { type: 'take_profit', price: 70000, size: 0.4, placedAt: Date.now() });

    const fills = captureFinalizedFills(svc);

    await svc._test.handleOrderUpdate({
      orderId: 'order-CF', status: 'CANCELLED',
      filledSize: 0.4, averageFilledPrice: 70000, totalFees: 0.04,
      completionPercentage: 100,
    });

    assert.equal(fills.length, 1, 'CANCELLED+completion=100 must finalize as FILLED (cancel-after-fill race)');
    assert.equal(fills[0].size, 0.4);
    assert.equal(ingested.size, 1, 'fill from cancel-after-fill race must be ingested via FILLED branch');

    svc.stop();
  });

  it('CANCELLED+completionPercentage=100 with totalFees=0 still routes to FILLED branch (cancel-after-fill, no placeholder-fee gate)', async () => {
    // Status-aware totalFees gate: the OPEN+completion=100 placeholder-fee
    // protection must NOT extend to terminal-status events. A cancel-after-
    // fill replay with status='CANCELLED', completionPercentage=100,
    // averageFilledPrice>0, totalFees=0 is genuinely terminal (the
    // exchange has finalized) — gating it on totalFees>0 would mis-route
    // it into the cancel branch and skip finalization for a
    // real fill.
    const fakeAdapter = {
      getOrderFills: async () => [
        { tradeId: 't-caf', orderId: 'order-CAF', side: 'sell', price: 70000, size: 0.4, totalCommission: 0 },
      ],
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Set();
    svc._test.injectFillLedger({
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.add(fill.tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested).map(() => ({ size: 0.4 })),
      getRecordedSizeForOrder: () => ingested.size * 0.4,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-CAF', { type: 'take_profit', price: 70000, size: 0.4, placedAt: Date.now() });

    const fills = captureFinalizedFills(svc);

    // Cancel-after-fill: terminal status with completion=100 and price
    // populated, but fees came through as the websocket-feed placeholder 0.
    await svc._test.handleOrderUpdate({
      orderId: 'order-CAF', status: 'CANCELLED',
      filledSize: 0.4, averageFilledPrice: 70000, totalFees: 0,
      completionPercentage: 100,
    });

    assert.equal(fills.length, 1,
      'cancel-after-fill must finalize as a fill regardless of placeholder totalFees=0');
    assert.equal(fills[0].size, 0.4);
    assert.equal(ingested.size, 1, 'fill must reach the ledger via the FILLED branch');

    svc.stop();
  });

  it('two synchronous FILLED events for the same order merge aggregates instead of dropping the larger one', async () => {
    // websocket-feed.js:316-336 iterates event.orders synchronously without
    // awaiting onOrderUpdate, so two terminal events for the same order can
    // arrive in the same WS batch — both handleOrderUpdate prelude calls
    // run before any queued processOrderUpdate executes. Without eager
    // target creation in the prelude, the first processOrderUpdate creates
    // the target with event-1 aggregates and finalizes (clearing the
    // entry); event 2 then hits the settled-status guard and is dropped,
    // losing its larger filledSize / corrected price-fee aggregates.
    const fakeAdapter = {
      getOrderFills: async () => [
        { tradeId: 't-merge-1', orderId: 'order-Race', side: 'sell', price: 70500, size: 0.6, totalCommission: 0.06 },
      ],
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Set();
    svc._test.injectFillLedger({
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.add(fill.tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested).map(() => ({ size: 0.6 })),
      getRecordedSizeForOrder: () => ingested.size * 0.6,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-Race', { type: 'take_profit', price: 70000, size: 0.6, placedAt: Date.now() });

    const fills = captureFinalizedFills(svc);

    // Fire BOTH events synchronously (no await between them) — mirrors the
    // websocket-feed iteration. Event 2 carries the larger cumulative and
    // corrected price/fees that a post-reconnect replay would deliver.
    const p1 = svc._test.handleOrderUpdate({
      orderId: 'order-Race', status: 'FILLED',
      filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0.03,
    });
    const p2 = svc._test.handleOrderUpdate({
      orderId: 'order-Race', status: 'FILLED',
      filledSize: 0.6, averageFilledPrice: 70500, totalFees: 0.06,
    });
    await Promise.all([p1, p2]);

    assert.equal(fills.length, 1, 'exactly one finalization runs for the merged terminal');
    assert.equal(fills[0].size, 0.6, 'finalize must use the LARGER filledSize from event 2, not 0.3 from event 1');
    assert.equal(fills[0].price, 70500, 'finalize must use event 2\'s corrected averageFilledPrice');
    assert.equal(fills[0].fees, 0.06, 'finalize must use event 2\'s corrected totalFees');

    svc.stop();
  });

  it('duplicate FILLED replay arriving after finalize does NOT finalize the order again', async () => {
    // After finalizeFilledOrder runs, the trackedOrders entry stays for 60s
    // (untrack TTL) and pendingTerminalRetries gets cleared. Without the
    // settled-status guard in handleOrderUpdate's prelude, a duplicate
    // FILLED replay in that window would recreate pendingTerminalRetries;
    // processOrderUpdate would then see inRetryChain=true and bypass the
    // settled-status guard, calling finalizeFilledOrder a second time for
    // the same execution.
    const fakeAdapter = {
      getOrderFills: async () => [
        { tradeId: 't-dup-1', orderId: 'order-Dup', side: 'sell', price: 70000, size: 0.5, totalCommission: 0.05 },
      ],
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    const ingested = new Set();
    svc._test.injectFillLedger({
      ingestFill: (fill) => {
        if (ingested.has(fill.tradeId)) return { ingested: false, fill: null };
        ingested.add(fill.tradeId);
        return { ingested: true, fill };
      },
      getFillsForOrder: () => Array.from(ingested).map(() => ({ size: 0.5 })),
      getRecordedSizeForOrder: () => ingested.size * 0.5,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-Dup', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    const fills = captureFinalizedFills(svc);

    // First FILLED — finalize records the fill, marks settled, schedules untrack.
    await svc._test.handleOrderUpdate({
      orderId: 'order-Dup', status: 'FILLED',
      filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05,
    });
    assert.equal(fills.length, 1, 'first FILLED finalizes');
    assert.equal(svc._test.pendingTerminalRetries.has('order-Dup'), false,
      'pendingTerminalRetries cleared by clearPendingRetry after finalize');

    // Duplicate FILLED replay arrives in the 60s window before untrack TTL
    // deletes the trackedOrders entry. Must be dropped by the settled-status
    // guard, NOT re-finalized.
    await svc._test.handleOrderUpdate({
      orderId: 'order-Dup', status: 'FILLED',
      filledSize: 0.5, averageFilledPrice: 70000, totalFees: 0.05,
    });
    assert.equal(fills.length, 1,
      'duplicate FILLED replay must NOT finalize again');
    assert.equal(svc._test.pendingTerminalRetries.has('order-Dup'), false,
      'prelude must not eagerly recreate pendingTerminalRetries for an already-settled order');

    svc.stop();
  });

  it('FILLED retry replay during in-flight chain re-arms the timer instead of waiting on stale backoff', async () => {
    // Same concern as the cancel-side re-arm: an in-flight FILLED retry
    // may be sitting on a long stale backoff (5-min cap after many failed
    // attempts). When a fresh WS replay arrives, scheduleFilledRetry
    // (called from processOrderUpdate's FILLED branch via the outcome
    // retry path) must cancel the prior timer and arm a new one with the fresh
    // attempt's smaller delay. On Gemini/Crypto.com, waiting on the stale
    // timer can let missing fills age out of the recent-trade window.
    const fakeAdapter = {
      getOrderFills: async () => { throw new Error('boom'); },
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-M', { type: 'take_profit', price: 70000, size: 0.7, placedAt: Date.now() });

    // First FILLED at 0.3 — fetch fails, retry timer scheduled.
    await svc._test.handleOrderUpdate({
      orderId: 'order-M', status: 'FILLED',
      filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0.05,
    });
    const target = svc._test.pendingTerminalRetries.get('order-M');
    assert.ok(target, 'retry pending');
    const firstTimerId = target.timerId;
    assert.ok(firstTimerId != null, 'first timer id captured on target');

    // Replay at 0.7 — must cancel prior timer and arm a fresh one.
    await svc._test.handleOrderUpdate({
      orderId: 'order-M', status: 'FILLED',
      filledSize: 0.7, averageFilledPrice: 70500, totalFees: 0.10,
    });

    const targetAfter = svc._test.pendingTerminalRetries.get('order-M');
    assert.ok(targetAfter.timerId != null, 'a new retry timer was armed');
    assert.notEqual(targetAfter.timerId, firstTimerId,
      'retry timer was re-armed after replay (id changed)');
    assert.equal(targetAfter.filledSize, 0.7);
    assert.equal(targetAfter.averageFilledPrice, 70500);
    assert.equal(targetAfter.totalFees, 0.10);

    svc.stop();
  });

  it('cancel-retry replay during in-flight chain re-arms the timer instead of waiting on stale backoff', async () => {
    // First CANCELLED at 0.3 fails repeatedly; chain backs off. A replay
    // at 0.7 arrives while a long-delay retry timer is pending. The
    // cancel branch must restart the chain (which cancels the stale
    // timer in startCancelCatchup's prelude) so the fresh exchange data
    // is processed promptly rather than waiting on the stale backoff.
    // Without this, on Gemini/Crypto.com the missing fills could age
    // out of the adapter's recent-trade window before the next retry.
    const fakeAdapter = {
      getOrderFills: async () => { throw new Error('boom'); },
    };
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter(fakeAdapter);
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-N', { type: 'take_profit', price: 70000, size: 0.7, placedAt: Date.now() });

    // First CANCELLED at 0.3 — chain starts, fails, schedules retry timer.
    await svc._test.handleOrderUpdate({
      orderId: 'order-N', status: 'CANCELLED',
      filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0,
    });
    const target = svc._test.pendingTerminalRetries.get('order-N');
    assert.ok(target, 'retry must be pending');
    const firstTimerId = target.timerId;
    assert.ok(firstTimerId != null, 'retry timer id captured on target');

    // Replay at 0.7 — must restart the chain. The prior timer should be
    // cancelled, a new one armed.
    await svc._test.handleOrderUpdate({
      orderId: 'order-N', status: 'CANCELLED',
      filledSize: 0.7, averageFilledPrice: 70000, totalFees: 0,
    });

    const targetAfter = svc._test.pendingTerminalRetries.get('order-N');
    assert.ok(targetAfter.timerId != null, 'a new retry timer was armed');
    assert.notEqual(targetAfter.timerId, firstTimerId,
      'retry timer was re-armed after replay (id changed)');
    assert.equal(targetAfter.filledSize, 0.7, 'target advanced to replay\'s cumulative');

    svc.stop();
  });

  it('partial retry timer cancels the previously-armed timer when re-arming on a fresh WS update', async () => {
    // Without cancelling the prior timer, a sustained adapter outage with
    // many WS updates would accumulate one pending timer per update in
    // timerTracker, growing the pending set unboundedly and later flooding
    // the queue with stale no-op callbacks.
    const svc = createMarketDataService('coinbase');
    svc._test.injectAdapter({ getOrderFills: async () => { throw new Error('keep retry pending'); } });
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-P', { type: 'take_profit', price: 70000, size: 1.0, placedAt: Date.now() });

    // First WS partial — schedules a timer.
    await svc._test.handleOrderUpdate({
      orderId: 'order-P', status: 'OPEN',
      filledSize: 0.3, averageFilledPrice: 70000, totalFees: 0,
    });
    const afterFirst = svc._test.timerTracker.size();
    const firstTimerId = svc._test.pendingPartialRetries.get('order-P').timerId;
    assert.ok(firstTimerId != null, 'first timer id stored on entry');

    // Several more partials with growing cumulative — each must re-arm
    // and cancel the prior timer, NOT pile up new timers in the tracker.
    for (const fs of [0.4, 0.5, 0.6, 0.7]) {
      await svc._test.handleOrderUpdate({
        orderId: 'order-P', status: 'OPEN',
        filledSize: fs, averageFilledPrice: 70000, totalFees: 0,
      });
    }

    assert.equal(svc._test.timerTracker.size(), afterFirst,
      'timerTracker size must not grow on each fresh WS update — old timer cancelled before new one armed');

    svc.stop();
  });

  it('partial retry attempt counter resets when a fresh WS update reports a larger cumulative', async () => {
    // Without resetting attempt, an entry that's burned through most of
    // its 5-attempt budget would inherit the near-exhausted count when a
    // larger partial arrives, giving up after one or two tries on the
    // new larger value.
    const svc = createMarketDataService('coinbase');
    // Fail every fetch so retries stay scheduled (we only inspect the entry).
    svc._test.injectAdapter({ getOrderFills: async () => { throw new Error('boom'); } });
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-T', { type: 'take_profit', price: 70000, size: 1.0, placedAt: Date.now() });

    // Manually pre-populate the partial-retry entry to mimic a chain
    // that's already burned 4 attempts. (Easier than driving 4 timers.)
    svc._test.pendingPartialRetries.set('order-T', { filledSize: 0.3, attempt: 4 });

    // Fresh WS partial at 0.7 — adapter fails, schedulePartialRetry is
    // invoked with attempt=1. The existing-entry branch must reset
    // attempt to 1 (fresh budget for the new larger cumulative).
    await svc._test.handleOrderUpdate({
      orderId: 'order-T', status: 'OPEN',
      filledSize: 0.7, averageFilledPrice: 70000, totalFees: 0,
    });

    const entry = svc._test.pendingPartialRetries.get('order-T');
    assert.ok(entry, 'partial retry entry must remain');
    assert.equal(entry.filledSize, 0.7, 'filledSize advanced to fresh cumulative');
    assert.equal(entry.attempt, 1,
      'attempt counter reset so the new larger partial gets a fresh budget');

    svc.stop();
  });
});

// ---------------------------------------------------------------------------
// startMarketDataService cold-start corruption handling
// ---------------------------------------------------------------------------
// Verifies that a corrupt on-disk fill-ledger surfaces as a {success:false}
// return from service.start() rather than an unhandled rejection. The
// regime:stop IPC handler depends on this contract — without it, an
// operator can't shut a fund down via the API when the ledger file is
// corrupt, and a partial migration can leave callers in an inconsistent
// state.
describe('service.start() cold-start fill-ledger corruption', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const fundPaths = require('../src/config/fund-paths');
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mds-corrupt-test-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
  });

  afterEach(() => {
    // Restore in afterEach so a failed assertion mid-test can't leak the
    // module-level patch into later tests in this file/run.
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('service.start() returns {success:false} on corrupt cold-start ledger instead of throwing', async () => {
    // Use a non-real exchange name so getDefaultPair() returns null and
    // the fill-ledger path resolution falls through to 'default' — which
    // is where we write the corrupt file. A real exchange name like
    // 'coinbase' would have getDefaultPair return e.g. 'BTC-USDC' from
    // real config and miss our corruption injection.
    const exchange = 'test-mds-corrupt';
    const dir = path.join(tmpDir, exchange, 'default');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fill-ledger.json'), '<<< not valid json >>>');

    // createMarketDataService doesn't auto-load — start() does. Without the
    // try/catch around createFillLedger inside start(), this would reject
    // with the cold-start throw and abort callers like the regime:stop
    // IPC handler.
    const svc = createMarketDataService(exchange);
    let result;
    await assert.doesNotReject(async () => { result = await svc.start(); });
    assert.equal(result?.success, false);
    assert.match(result?.error || '', /Fill ledger init failed/);

    svc.stop();
  });
});

// ---------------------------------------------------------------------------
// updateMetrics + regime classification pipeline (issue #102)
// ---------------------------------------------------------------------------
// Three bugs fixed together:
//  1. adapters return bare Candle[] arrays — the old code read
//     result.value?.candles and never assigned anything, so metrics stayed 0.
//  2. regimeDetector.update() does not exist — the correct call is
//     classify(marketState), which needs a vwap field.
//  3. calculateAllMetrics was passed lastPrice as prevBaseline (poisoning the
//     vol EMA with a ~$100k price) with config omitted, and the code read
//     metrics.vwapDistance — a key calculateAllMetrics never returns.
describe('updateMetrics + regime classification (issue #102)', () => {
  const { createRegimeDetector } = require('../src/regime/regime-detector');

  /**
   * Build a bare Candle[] array the way all three adapters return them
   * (coinbase/gemini/cryptocom): { timestamp, open, high, low, close, volume }.
   * Slight zig-zag around basePrice so ATR / realizedVol are non-zero.
   */
  const makeCandles = (count, intervalSec, basePrice = 100) => {
    const nowMs = Date.now();
    const candles = [];
    for (let i = 0; i < count; i++) {
      const drift = (i % 2 === 0 ? 1 : -1) * 0.5;
      const close = basePrice + drift;
      candles.push({
        timestamp: nowMs - (count - i) * intervalSec * 1000,
        open: basePrice,
        high: close + 0.5,
        low: basePrice - 1,
        close,
        volume: 10,
      });
    }
    return candles;
  };

  const makeCandleAdapter = (candles1m, candles5m) => ({
    getCandles: async (_productId, _start, _end, granularity) =>
      granularity === 'ONE_MINUTE' ? candles1m : candles5m,
  });

  it('populates marketState metrics from bare candle arrays (no .candles wrapper)', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    const ms = svc._test.marketState;
    assert.ok(ms.atr1m > 0, `atr1m must populate from bare arrays, got ${ms.atr1m}`);
    assert.ok(ms.atr5m > 0, `atr5m must populate, got ${ms.atr5m}`);
    assert.ok(ms.realizedVol > 0, `realizedVol must populate, got ${ms.realizedVol}`);
    assert.ok(ms.volBaseline > 0, `volBaseline must populate, got ${ms.volBaseline}`);
    assert.ok(ms.vwap > 0, `vwap must populate, got ${ms.vwap}`);
    assert.ok(ms.momentum && typeof ms.momentum.magnitude === 'number', 'momentum must populate');
  });

  it('derives volBaseline from the 1-minute candles on the vol scale, not from lastPrice (baseline poisoning)', async () => {
    const svc = createMarketDataService('coinbase');
    const candles1m = makeCandles(240, 60);
    /** @type {Array<{start: number, end: number, granularity: string}>} */
    const requests = [];
    const adapter = {
      getCandles: async (_productId, start, end, granularity) => {
        requests.push({ start, end, granularity });
        return granularity === 'ONE_MINUTE' ? [...candles1m] : makeCandles(48, 300);
      },
    };

    // Old bug: lastPrice (~100k) was passed as prevBaseline, so the EMA
    // produced ~0.9 * 100000 and volExpansion collapsed to ~0 forever.
    svc._test.marketState.lastPrice = 100000;

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    const first = svc._test.marketState.volBaseline;
    assert.ok(first > 0 && first < 100, `volBaseline must be on the realizedVol scale, got ${first}`);
    assert.equal(first, calculateRealizedVol([...candles1m], VOL_BASELINE_WINDOW), 'baseline is the 4 h 1-minute realized vol');

    // The baseline's 4 h window is what the 1-minute fetch asks for (#2913).
    const oneMinute = requests.find(r => r.granularity === 'ONE_MINUTE');
    assert.ok(oneMinute, 'updateMetrics must fetch 1-minute candles');
    assert.equal(oneMinute.end - oneMinute.start, VOL_BASELINE_WINDOW * 60);

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.equal(svc._test.marketState.volBaseline, first, 'the same window gives the same baseline');
  });

  it('derives vwapDistance locally as (lastPrice - vwap) / atr1m', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));
    svc._test.marketState.lastPrice = 105;

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    const ms = svc._test.marketState;
    assert.notEqual(ms.vwapDistance, undefined, 'vwapDistance must not be undefined');
    const expected = (ms.lastPrice - ms.vwap) / ms.atr1m;
    assert.ok(Math.abs(ms.vwapDistance - expected) < 1e-12,
      `vwapDistance ${ms.vwapDistance} must equal (lastPrice - vwap)/atr1m = ${expected}`);
  });

  it('does NOT update metrics when the 5m candle fetch fails (would zero vwap and misclassify)', async () => {
    const svc = createMarketDataService('coinbase');
    // First, a healthy run to populate metrics.
    const healthy = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));
    svc._test.marketState.lastPrice = 105;
    await svc._test.updateMetrics(healthy, 'BTC-USDC');
    const goodVwap = svc._test.marketState.vwap;
    const goodAtr5m = svc._test.marketState.atr5m;
    assert.ok(goodVwap > 0 && goodAtr5m > 0, 'precondition: healthy run populated vwap/atr5m');

    // Now a run where only the 5m fetch fails (returns empty). vwap/atr5m derive
    // from candles5m — proceeding would zero them while atr1m stays positive,
    // and the next ticker would classify with vwap=0. The guard must keep the
    // prior metrics instead (issue #102 / codex review).
    const partial = {
      getCandles: async (_p, _s, _e, granularity) =>
        granularity === 'ONE_MINUTE' ? makeCandles(60, 60) : [],
    };
    await svc._test.updateMetrics(partial, 'BTC-USDC');
    assert.equal(svc._test.marketState.vwap, goodVwap, 'vwap must be preserved, not zeroed, on 5m fetch failure');
    assert.equal(svc._test.marketState.atr5m, goodAtr5m, 'atr5m must be preserved on 5m fetch failure');
  });

  it('classifies once per metrics refresh, not per ticker (#3061)', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));
    let classifyCalls = 0;
    svc._test.injectRegimeDetector({
      classify: () => { classifyCalls += 1; return 'HARVEST'; },
      getMode: () => 'HARVEST',
    });

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.equal(classifyCalls, 1, 'one classify per metrics refresh');

    for (let i = 0; i < 50; i++) {
      svc._test.handleTicker({ price: 100 + i * 0.01, bid: 99.9, ask: 100.1 });
    }
    assert.equal(classifyCalls, 1, '50 tickers between refreshes must not classify');

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.equal(classifyCalls, 2, 'the next refresh classifies once more');
  });

  it('updateMetrics classifies via the REAL regime detector without throwing (no .update())', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));

    // Real detector — exposes classify/getMode but NOT update(). The old
    // code called regimeDetector.update(...) which would TypeError inside
    // the ws 'message' listener and crash the process once atr1m > 0.
    svc._test.injectRegimeDetector(createRegimeDetector('coinbase', {
      volExpansionMult: 1.5,
      volContractionMult: 1.0,
      momentumMult: 1.0,
      trendConfirmationPeriods: 3,
      harvestScale: 1.0,
      cautionScale: 0.5,
      trendScale: 0.0,
    }));

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.ok(svc._test.marketState.atr1m > 0, 'precondition: metrics populated so the classify branch runs');

    assert.doesNotThrow(() => {
      svc._test.handleTicker({ price: 100.5, bid: 100.4, ask: 100.6 });
    });
    assert.ok(['HARVEST', 'CAUTION', 'TREND'].includes(svc._test.regimeState.mode),
      `regimeState.mode must be a valid mode, got ${svc._test.regimeState.mode}`);
  });

  it('updateMetrics passes the full marketState (with vwap) to classify', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));

    let captured = null;
    svc._test.injectRegimeDetector({
      classify: (ms) => { captured = ms; return 'HARVEST'; },
      getMode: () => 'HARVEST',
    });

    svc._test.handleTicker({ price: 101, bid: 100.9, ask: 101.1 });
    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    assert.ok(captured, 'classify must be invoked once atr1m > 0');
    assert.equal(captured.lastPrice, 101, 'classify sees the latest tick price');
    assert.ok(captured.vwap > 0, 'classify input must carry vwap (not vwapDistance-only)');
    assert.ok(captured.volBaseline > 0, 'classify input must carry volBaseline');
  });

  it('skips classification while atr1m is 0 (metrics not yet populated)', () => {
    const svc = createMarketDataService('coinbase');
    let classifyCalls = 0;
    svc._test.injectRegimeDetector({
      classify: () => { classifyCalls += 1; return 'HARVEST'; },
      getMode: () => 'HARVEST',
    });

    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 });

    assert.equal(classifyCalls, 0, 'no classification before metrics populate');
    assert.equal(svc._test.marketState.lastPrice, 100, 'ticker still updates price');
  });
});

// ---------------------------------------------------------------------------
// Candle ordering: consumers must sort oldest-first before metrics (issue #203)
// ---------------------------------------------------------------------------
describe('updateMetrics sorts newest-first adapter candles oldest-first (issue #203)', () => {
  // A strictly RISING series in oldest→newest order. Fed newest-first (the real
  // Coinbase/Gemini order), the un-sorted metrics path read the oldest candle as
  // "current" and inverted momentum to 'down' while price was actually rising.
  const risingOldestFirst = (count, intervalSec, base = 100, step = 1) => {
    const nowMs = Date.now();
    const out = [];
    for (let i = 0; i < count; i++) {
      const close = base + i * step;
      out.push({
        timestamp: nowMs - (count - i) * intervalSec * 1000,
        open: close - step,
        high: close + 0.5,
        low: close - step - 0.5,
        close,
        volume: 10,
      });
    }
    return out;
  };

  it('reports UP momentum for a rising series delivered newest-first', async () => {
    const svc = createMarketDataService('coinbase');
    const oldest1m = risingOldestFirst(60, 60);
    const oldest5m = risingOldestFirst(48, 300);
    // Deliver newest-first, exactly as the Coinbase/Gemini adapters do.
    const newestFirst1m = [...oldest1m].reverse();
    const newestFirst5m = [...oldest5m].reverse();
    const adapter = {
      getCandles: async (_p, _s, _e, granularity) =>
        granularity === 'ONE_MINUTE' ? newestFirst1m : newestFirst5m,
    };

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    assert.equal(
      svc._test.marketState.momentum.direction,
      'up',
      'rising price must read as UP momentum after oldest-first sort',
    );
    assert.ok(svc._test.marketState.momentum.magnitude > 0, 'momentum magnitude must be non-zero');
  });

  it('produces identical metrics whether candles arrive oldest- or newest-first', async () => {
    const oldest1m = risingOldestFirst(60, 60);
    const oldest5m = risingOldestFirst(48, 300);

    const svcOldest = createMarketDataService('coinbase');
    await svcOldest._test.updateMetrics({
      getCandles: async (_p, _s, _e, g) => (g === 'ONE_MINUTE' ? [...oldest1m] : [...oldest5m]),
    }, 'BTC-USDC');

    const svcNewest = createMarketDataService('coinbase');
    await svcNewest._test.updateMetrics({
      getCandles: async (_p, _s, _e, g) => (g === 'ONE_MINUTE' ? [...oldest1m].reverse() : [...oldest5m].reverse()),
    }, 'BTC-USDC');

    assert.equal(svcOldest._test.marketState.momentum.direction, svcNewest._test.marketState.momentum.direction);
    assert.ok(Math.abs(svcOldest._test.marketState.atr1m - svcNewest._test.marketState.atr1m) < 1e-9, 'atr1m order-invariant');
    assert.ok(Math.abs(svcOldest._test.marketState.recentSwing - svcNewest._test.marketState.recentSwing) < 1e-9, 'recentSwing order-invariant');
  });
});

// ---------------------------------------------------------------------------
// volume24h carried from ticker into marketState (issue #202)
// ---------------------------------------------------------------------------
describe('handleTicker carries volume24h into marketState (issue #202)', () => {
  it('initial marketState has a volume24h field defaulting to 0', () => {
    const svc = createMarketDataService('coinbase');
    assert.equal(svc._test.marketState.volume24h, 0);
  });

  it('copies data.volume24h from the ticker into marketState', () => {
    const svc = createMarketDataService('coinbase');
    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1, volume24h: 12345.67 });
    assert.equal(svc._test.marketState.volume24h, 12345.67, 'ticker volume24h must reach marketState');
  });

  it('keeps the prior volume24h when a tick omits it', () => {
    const svc = createMarketDataService('coinbase');
    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1, volume24h: 500 });
    svc._test.handleTicker({ price: 101, bid: 100.9, ask: 101.1 }); // no volume24h
    assert.equal(svc._test.marketState.volume24h, 500, 'missing volume24h must not zero the prior value');
  });
});

describe('stopped-fund status stream with an unreadable regime-state.json', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const fundPaths = require('../src/config/fund-paths');
  const regimeStateStore = require('../src/regime/regime-state-store');
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  /** @type {string|null} */
  let tmpDir = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mds-corrupt-state-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(/** @type {string} */ (tmpDir), exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  it('pauses the status stream instead of throwing out of the ticker handler, and resumes once the file loads', (t) => {
    const stateFile = regimeStateStore.getRegimeStateFile('coinbase', 'BTC-USD');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{ not valid json');
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);

    const svc = createMarketDataService('coinbase', 'BTC-USD');
    const emitted = [];
    svc.setOnStatusUpdate((status) => emitted.push(status));

    // A throw here escapes the WebSocket message listener and exits the engine.
    assert.doesNotThrow(() => svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 }));
    assert.equal(emitted.length, 0);

    fs.rmSync(stateFile);
    now += 2000;
    svc._test.handleTicker({ price: 101, bid: 100.9, ask: 101.1 });
    assert.equal(emitted.length, 1, 'the stream resumes once the state file loads again');
  });
});

// ---------------------------------------------------------------------------
// Health-monitor instrumentation (issue #228 — follow-up to #211/#225, which
// wired recordRestError/recordRateLimit/recordRestLatency into regime-engine.js
// but left market-data-service.js uninstrumented).
// ---------------------------------------------------------------------------

/** Fake health monitor that just records what was called, for unit tests. */
const makeHealthSpy = () => {
  const calls = { latency: [], error: 0, rateLimit: 0, authDenied: 0, authCleared: 0 };
  return {
    calls,
    recordRestLatency: (ms) => calls.latency.push(ms),
    recordRestError: () => { calls.error += 1; },
    recordRateLimit: () => { calls.rateLimit += 1; },
    recordAuthDenied: () => { calls.authDenied += 1; },
    clearAuthDenied: () => { calls.authCleared += 1; },
  };
};

describe('instrumentAdapterForHealth (issue #228)', () => {
  it('records latency on a successful instrumented call (getOrderFills)', async () => {
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getOrderFills: async () => ['ok'] }, monitor);
    const result = await adapter.getOrderFills('order-1');
    assert.deepEqual(result, ['ok']);
    assert.equal(monitor.calls.latency.length, 1);
    assert.equal(monitor.calls.error, 0);
    assert.equal(monitor.calls.rateLimit, 0);
  });

  it('records latency on a successful instrumented call (getCandles)', async () => {
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getCandles: async () => [] }, monitor);
    await adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE');
    assert.equal(monitor.calls.latency.length, 1);
    assert.equal(monitor.calls.error, 0);
  });

  it('records a generic REST error and re-throws it', async () => {
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getOrderFills: async () => { throw new Error('boom'); } }, monitor);
    await assert.rejects(() => adapter.getOrderFills('order-1'), /boom/);
    assert.equal(monitor.calls.error, 1);
    assert.equal(monitor.calls.rateLimit, 0);
    assert.equal(monitor.calls.latency.length, 1, 'latency must still be recorded on failure');
  });

  it('classifies a 429-shaped error as a rate limit, not a generic error', async () => {
    const monitor = makeHealthSpy();
    const err = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const adapter = instrumentAdapterForHealth({ getCandles: async () => { throw err; } }, monitor);
    await assert.rejects(() => adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE'));
    assert.equal(monitor.calls.rateLimit, 1);
    assert.equal(monitor.calls.error, 0);
  });

  it('passes through methods outside the instrumented REST surface untouched', () => {
    const loadCredentials = () => ({ apiKey: 'k', apiSecret: 's' });
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ loadCredentials, getCandles: async () => [] }, monitor);
    assert.equal(adapter.loadCredentials, loadCredentials, 'non-REST method must be the original reference');
  });

  it('is a no-op passthrough when adapter or monitor is missing', () => {
    const adapter = { getCandles: async () => [] };
    assert.equal(instrumentAdapterForHealth(adapter, null), adapter);
    assert.equal(instrumentAdapterForHealth(null, makeHealthSpy()), null);
  });
});

describe('isRateLimitError (issue #228)', () => {
  it('detects rate limits via status, statusCode, response.status, or message', () => {
    assert.equal(isRateLimitError({ status: 429 }), true);
    assert.equal(isRateLimitError({ statusCode: 429 }), true);
    assert.equal(isRateLimitError({ response: { status: 429 } }), true);
    assert.equal(isRateLimitError({ message: 'HTTP 429 rate limit exceeded' }), true);
    assert.equal(isRateLimitError({ message: 'rate-limited' }), true);
  });

  it('does not misclassify generic errors as rate limits', () => {
    assert.equal(isRateLimitError({ status: 500, message: 'server error' }), false);
    assert.equal(isRateLimitError(new Error('timeout')), false);
    assert.equal(isRateLimitError(null), false);
  });
});

describe('createMarketDataService: health monitor wiring (issue #228)', () => {
  it('getHealthState() is null before start()/injection', () => {
    const svc = createMarketDataService('coinbase');
    assert.equal(svc.getHealthState(), null);
  });

  it('getHealthState() surfaces the feed user-channel status (issue #1382)', () => {
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor({ getState: () => ({ mode: 'ACTIVE' }) });
    assert.equal(svc.getHealthState().userChannel, null, 'null with no feed');
    let userChannel = 'degraded';
    svc._test.injectWsFeed({ getStatus: () => ({ connected: true, reconnectAttempts: 0, userChannel }) });
    assert.deepEqual(svc.getHealthState(), { mode: 'ACTIVE', userChannel: 'degraded' });
    userChannel = 'subscribed';
    assert.equal(svc.getHealthState().userChannel, 'subscribed');
  });

  it('a REST error from getOrderFills (via handleOrderUpdate -> ingestNewFillsForOrder) reaches the injected health monitor', async () => {
    const monitor = makeHealthSpy();
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor(monitor);
    svc._test.injectAdapter({ getOrderFills: async () => { throw new Error('adapter unavailable'); } });
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-health-1', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    await svc._test.handleOrderUpdate({
      orderId: 'order-health-1', status: 'OPEN', filledSize: 0.5, averageFilledPrice: 0, totalFees: 0,
    });

    assert.equal(monitor.calls.error, 1, 'generic adapter failure must call recordRestError');
    assert.equal(monitor.calls.rateLimit, 0);
    assert.ok(monitor.calls.latency.length >= 1, 'latency must be recorded even on failure');

    svc.stop();
  });

  it('a 429-shaped error from getOrderFills calls recordRateLimit instead of recordRestError', async () => {
    const monitor = makeHealthSpy();
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor(monitor);
    const rateLimitErr = Object.assign(new Error('Too Many Requests'), { status: 429 });
    svc._test.injectAdapter({ getOrderFills: async () => { throw rateLimitErr; } });
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-health-2', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    await svc._test.handleOrderUpdate({
      orderId: 'order-health-2', status: 'OPEN', filledSize: 0.5, averageFilledPrice: 0, totalFees: 0,
    });

    assert.equal(monitor.calls.rateLimit, 1);
    assert.equal(monitor.calls.error, 0);

    svc.stop();
  });

  it('a successful getOrderFills call records latency with no errors', async () => {
    const monitor = makeHealthSpy();
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor(monitor);
    svc._test.injectAdapter({
      getOrderFills: async () => [{ tradeId: 't1', orderId: 'order-health-3', side: 'sell', price: 70000, size: 0.5, totalCommission: 0.05 }],
    });
    svc._test.injectFillLedger({
      ingestFill: (fill) => ({ ingested: true, fill }),
      getFillsForOrder: () => [{ size: 0.5 }],
      getRecordedSizeForOrder: () => 0.5,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');
    svc.trackOrder('order-health-3', { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });

    await svc._test.handleOrderUpdate({
      orderId: 'order-health-3', status: 'OPEN', filledSize: 0.5, averageFilledPrice: 0, totalFees: 0,
    });

    assert.equal(monitor.calls.error, 0);
    assert.equal(monitor.calls.rateLimit, 0);
    assert.equal(monitor.calls.latency.length, 1);

    svc.stop();
  });

  it('updateMetrics REST errors from getCandles feed the injected health monitor', async () => {
    const monitor = makeHealthSpy();
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor(monitor);

    // updateMetrics receives its adapter as a direct argument (not via
    // getActiveAdapter), mirroring the real start()/setInterval call sites —
    // so instrument it the same way production code does via getActiveAdapter().
    svc._test.injectAdapter({ getCandles: async () => { throw new Error('candles unavailable'); } });
    const adapter = svc._test.getActiveAdapter();

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    assert.equal(monitor.calls.error, 2, 'both the 1m and 5m getCandles calls fail independently');
    assert.equal(monitor.calls.latency.length, 2);

    svc.stop();
  });

  it('getHealthState() reflects a real health monitor after a REST error burst crosses the threshold', async () => {
    const config = {
      maxRestErrors: 2, maxRateLimits: 100, maxLatencyMs: 999999,
      staleDataMs: 999999999, staleOrdersMs: 999999999, safeRecoveryMs: 999999999,
    };
    const monitor = createHealthMonitor('coinbase', config);
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor(monitor);
    svc._test.injectAdapter({ getOrderFills: async () => { throw new Error('adapter unavailable'); } });
    svc._test.injectFillLedger({
      ingestFill: () => ({ ingested: false, fill: null }),
      getFillsForOrder: () => [],
      getRecordedSizeForOrder: () => 0,
      persist: () => {},
    });
    svc._test.injectProductId('BTC-USDC');

    for (const orderId of ['order-health-4a', 'order-health-4b', 'order-health-4c']) {
      svc.trackOrder(orderId, { type: 'take_profit', price: 70000, size: 0.5, placedAt: Date.now() });
      await svc._test.handleOrderUpdate({ orderId, status: 'OPEN', filledSize: 0.5, averageFilledPrice: 0, totalFees: 0 });
    }

    assert.equal(svc.getHealthState().healthChecks.restErrorCount, 3);
    // checkHealth() is what actually flips mode to SAFE; recording alone
    // only accumulates counters, mirroring health-monitor.js's checkHealth
    // gate used by the live regime engine (regime-engine.js:3222).
    monitor.checkHealth({ openOrderCount: 0 });
    assert.equal(svc.getHealthState().mode, 'SAFE', 'error burst above maxRestErrors must trip SAFE mode on checkHealth()');

    svc.stop();
  });
});

// ---------------------------------------------------------------------------
// startMarketDataService / stopMarketDataService lifecycle races (issue #415)
// ---------------------------------------------------------------------------
// A service is only registered in the settled map after `await service.start()`
// resolves — a window spanning a WS connect plus a REST candle fetch. A stop
// issued inside that window used to be a silent no-op, so the fund ended up
// running both a live regime engine and an orphaned market data service, each
// with its own fillLedger persisting a full snapshot over the other's writes.
// These tests drive that interleaving by gating the adapter's getCandles call
// (the last await inside start()).
describe('startMarketDataService stop-during-start cancellation (issue #415)', () => {
  const MDS_PATH = require.resolve('../src/engine/market-data-service');
  const STUBBED = {
    adapters: require.resolve('../src/adapters'),
    wsFeed: require.resolve('../src/websocket-feed'),
    fillLedger: require.resolve('../src/ledger/fill-ledger'),
    regimeStateStore: require.resolve('../src/regime/regime-state-store'),
    health: require.resolve('../src/engine/health-monitor'),
  };

  const EXCHANGE = 'test-mds-415';

  /** @type {Record<string, any>} */
  let savedCache;
  /** @type {any} */
  let mds;
  /** Services created so far — one WS feed is built per service.start(). */
  let servicesCreated;
  /** Times any service's stop() ran (stop() is the only wsFeed.disconnect() caller). */
  let stopCount;
  /** Mutable holder so each start in a test gets its own gated adapter. */
  /** @type {any} */
  let currentAdapter;
  /** @type {Array<() => void>} */
  let gateReleases;
  /** @type {Array<Promise<any>>} */
  let pendingStarts;

  /**
   * Start a service whose start() parks on the REST candle fetch until
   * release() is called. Registered for afterEach cleanup so a failed
   * assertion can't leak a live 60s metrics interval into the test run.
   * @returns {{ started: Promise<any>, reached: Promise<void>, release: () => void }}
   */
  const beginGatedStart = () => {
    /** @type {() => void} */
    let release;
    /** @type {() => void} */
    let markReached;
    const gate = new Promise((resolve) => { release = /** @type {any} */ (resolve); });
    const reached = new Promise((resolve) => { markReached = /** @type {any} */ (resolve); });

    currentAdapter = {
      loadCredentials: () => ({ apiKey: 'k', apiSecret: 's' }),
      getCandles: async () => {
        markReached();
        await gate;
        return [];
      },
    };
    gateReleases.push(() => release());

    const started = mds.startMarketDataService(EXCHANGE);
    pendingStarts.push(started);
    return { started, reached, release: () => release() };
  };

  beforeEach(() => {
    savedCache = {};
    for (const p of [...Object.values(STUBBED), MDS_PATH]) {
      savedCache[p] = require.cache[p];
    }

    servicesCreated = 0;
    stopCount = 0;
    currentAdapter = null;
    gateReleases = [];
    pendingStarts = [];

    const realAdapters = require('../src/adapters');
    const realHealth = require('../src/engine/health-monitor');

    /** @param {string} p @param {any} exports */
    const stub = (p, exports) => {
      require.cache[p] = /** @type {any} */ ({ id: p, filename: p, loaded: true, exports });
    };

    stub(STUBBED.adapters, {
      ...realAdapters,
      isSupported: () => true,
      getAdapter: () => currentAdapter,
    });
    // Identity instrumentation: the health wrapper only adds REST telemetry,
    // which is irrelevant to a lifecycle race.
    stub(STUBBED.health, { ...realHealth, instrumentAdapterForHealth: (/** @type {any} */ a) => a });
    stub(STUBBED.wsFeed, {
      createWebSocketFeed: () => {
        servicesCreated += 1;
        return {
          connect: () => {},
          disconnect: () => { stopCount += 1; },
        };
      },
    });
    // Keep the race off the real data directory entirely.
    stub(STUBBED.fillLedger, { createFillLedger: () => ({ persist: () => {}, ingestFill: () => {} }) });
    stub(STUBBED.regimeStateStore, { evictFundRegimeStateReadOnly: () => {}, loadFundRegimeState: () => ({ position: { celestialBodies: [] } }) });

    delete require.cache[MDS_PATH];
    mds = require('../src/engine/market-data-service');
  });

  afterEach(async () => {
    // Drain every gate and stop every service before restoring the cache, so
    // a mid-test assertion failure can't leave a metrics interval running and
    // hang the whole file.
    mds.stopAllMarketDataServices();
    for (const release of gateReleases) release();
    await Promise.allSettled(pendingStarts);
    mds.stopAllMarketDataServices();

    for (const [p, entry] of Object.entries(savedCache)) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  it('stopMarketDataService mid-start tears the service down and never registers it', async () => {
    const first = beginGatedStart();
    await first.reached; // start() is parked on the REST candle fetch

    // The settled map is still empty — this is exactly the blind spot.
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined, 'not registered yet');
    mds.stopMarketDataService(EXCHANGE);

    first.release();
    const result = await first.started;

    assert.equal(result.success, false, 'a cancelled start must not report success');
    assert.equal(result.error, 'stopped during start');
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined,
      'cancelled start must never publish its service');
    assert.equal(stopCount, 1, 'the orphaned service must be stopped exactly once');
  });

  it('stopAllMarketDataServices cancels in-flight starts too', async () => {
    const first = beginGatedStart();
    await first.reached;

    mds.stopAllMarketDataServices();

    first.release();
    const result = await first.started;

    assert.equal(result.success, false);
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined,
      'SIGTERM path must not leak a service that was still connecting');
    assert.equal(stopCount, 1, 'the in-flight service must be stopped exactly once');
  });

  it('a later start for the same key still succeeds (the guard does not poison the key)', async () => {
    const first = beginGatedStart();
    await first.reached;
    mds.stopMarketDataService(EXCHANGE);
    first.release();
    assert.equal((await first.started).success, false);

    const second = beginGatedStart();
    await second.reached;
    second.release();

    assert.equal((await second.started).success, true, 'a fresh start after a cancel must work');
    assert.ok(mds.getMarketDataService(EXCHANGE), 'the new service is registered');
    assert.equal(stopCount, 1, 'only the cancelled service was stopped');

    mds.stopAllMarketDataServices();
    assert.equal(stopCount, 2);
  });

  it('a start issued while a cancelled start is still settling is not coalesced onto it', async () => {
    const first = beginGatedStart();
    await first.reached;

    // Stop lands mid-start, then the fund is immediately restarted — the
    // regime:stop → handover sequence. Coalescing the restart onto the
    // doomed first start would leave the fund with no service at all.
    mds.stopMarketDataService(EXCHANGE);

    const second = beginGatedStart();
    await second.reached;
    assert.equal(servicesCreated, 2, 'the restart must build its own service');

    first.release();
    assert.equal((await first.started).success, false);

    second.release();
    assert.equal((await second.started).success, true);
    assert.ok(mds.getMarketDataService(EXCHANGE), 'the restart is the surviving service');
    assert.equal(stopCount, 1, 'only the cancelled service was stopped');
  });

  it('concurrent starts with no stop in between still coalesce onto one service', async () => {
    const first = beginGatedStart();
    // Second caller overlaps the first; the coalescing map must absorb it.
    const alsoStarted = mds.startMarketDataService(EXCHANGE);
    pendingStarts.push(alsoStarted);

    await first.reached;
    assert.equal(servicesCreated, 1, 'overlapping starts must share one service');

    first.release();
    assert.equal((await first.started).success, true);
    assert.equal((await alsoStarted).success, true);

    mds.stopAllMarketDataServices();
    assert.equal(stopCount, 1, 'only one service was ever created');
  });
});

// ---------------------------------------------------------------------------
// Exclusive fill-ledger handover (issue #1008)
// ---------------------------------------------------------------------------
// The engine and this service each load their own ledger and every persist
// replaces the whole file, so ownership must transfer without overlap. These
// drive a real service over a real ledger in disposable storage: the fence
// must join in-flight starts and order work before a replacement may load the
// ledger, and a fresh service must recover fills from the handover gap.
describe('fenceMarketDataService + handover gap recovery (issue #1008)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const fundPaths = require('../src/config/fund-paths');
  const MDS_PATH = require.resolve('../src/engine/market-data-service');
  const STUBBED = {
    adapters: require.resolve('../src/adapters'),
    wsFeed: require.resolve('../src/websocket-feed'),
    regimeStateStore: require.resolve('../src/regime/regime-state-store'),
    health: require.resolve('../src/engine/health-monitor'),
  };
  const EXCHANGE = 'test-mds-1008';
  const TP = 'tp-gap';
  const originalDir = fundPaths.getExchangeDataDir;

  /** @type {Record<string, any>} */
  let savedCache;
  /** @type {any} */
  let mds;
  /** @type {any} */
  let adapter;
  /** @type {any} */
  let feedConfig;
  let root;

  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const gate = () => {
    /** @type {() => void} */
    let open = () => {};
    const promise = new Promise((resolve) => { open = /** @type {any} */ (resolve); });
    return { promise, open };
  };
  const openLedger = () => require('../src/ledger/fill-ledger').createFillLedger(EXCHANGE, 'BTC-USDC', undefined, { quiet: true });
  const tradeIdsOnDisk = () => openLedger().getAllFills().map((f) => f.tradeId).sort();
  const filled = { orderId: TP, status: 'FILLED', filledSize: 1, averageFilledPrice: 110, totalFees: 0.1, completionPercentage: 100 };
  const tpFill = { tradeId: 'G1', orderId: TP, side: 'sell', price: 110, size: 1, totalCommission: 0.1 };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mds-1008-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(root, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    openLedger().ingestFill({ tradeId: 'A', orderId: 'buy-a', side: 'buy', price: 100, size: 1, totalCommission: 0.1 });

    savedCache = {};
    for (const p of [...Object.values(STUBBED), MDS_PATH]) savedCache[p] = require.cache[p];
    feedConfig = null;
    adapter = {
      loadCredentials: () => ({ apiKey: 'k', apiSecret: 's' }),
      getCandles: async () => [],
      getOrder: async () => ({ ...filled, status: 'OPEN', filledSize: 0, completionPercentage: 0 }),
      getOrderFills: async () => [],
    };
    const realAdapters = require('../src/adapters');
    const realHealth = require('../src/engine/health-monitor');
    /** @param {string} p @param {any} exports */
    const stub = (p, exports) => { require.cache[p] = /** @type {any} */ ({ id: p, filename: p, loaded: true, exports }); };
    stub(STUBBED.adapters, { ...realAdapters, isSupported: () => true, getAdapter: () => adapter });
    stub(STUBBED.health, { ...realHealth, instrumentAdapterForHealth: (/** @type {any} */ a) => a });
    stub(STUBBED.wsFeed, { createWebSocketFeed: (/** @type {any} */ _exchange, /** @type {any} */ config) => {
      feedConfig = config;
      return { connect: () => {}, disconnect: () => {} };
    } });
    stub(STUBBED.regimeStateStore, { evictFundRegimeStateReadOnly: () => {}, loadFundRegimeState: () => ({
      position: { celestialBodies: [{ id: 'body-1', tpOrderId: TP, tpPrice: 110, assetOnOrder: 1 }] },
    }) });
    delete require.cache[MDS_PATH];
    mds = require('../src/engine/market-data-service');
  });

  afterEach(async () => {
    await mds.fenceMarketDataService(EXCHANGE, undefined, 1000);
    for (const [p, entry] of Object.entries(savedCache)) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
    fundPaths.getExchangeDataDir = originalDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('recovers a fill that executed between owners exactly once, even when the feed replays it', async () => {
    adapter.getOrder = async () => filled;
    adapter.getOrderFills = async () => [tpFill];

    const result = await mds.startMarketDataService(EXCHANGE);

    assert.equal(result.success, true);
    assert.deepEqual(result.gapRecovery, { checked: 1, failed: [] });
    assert.deepEqual(tradeIdsOnDisk(), ['A', 'G1'], 'gap fill booked before the transfer is reported complete');

    await feedConfig.onOrderUpdate(filled);
    assert.deepEqual(tradeIdsOnDisk(), ['A', 'G1'], 'no duplicate booking from the replay');
  });

  it('anchors the ledger on the persisted active cycle instead of the finished one with holdback', async () => {
    // cycle-1 closed with holdback (sells < buys) — load()'s guess picks it.
    openLedger().ingestFill({ tradeId: 'S0', orderId: 'sell-0', side: 'sell', price: 110, size: 0.9, totalCommission: 0.1 });
    const state = require('../src/regime/regime-state-store');
    require.cache[STUBBED.regimeStateStore].exports = { ...state, loadFundRegimeState: () => ({
      position: {
        activeCycleId: 'cycle-2',
        activeCycleStartedAt: Date.now(),
        celestialBodies: [{ id: 'body-1', tpOrderId: TP, tpPrice: 110, assetOnOrder: 1 }],
      },
    }) };
    delete require.cache[MDS_PATH];
    mds = require('../src/engine/market-data-service');
    adapter.getOrderFills = async () => [tpFill];

    assert.equal((await mds.startMarketDataService(EXCHANGE)).success, true);
    await feedConfig.onOrderUpdate(filled);

    const g1 = openLedger().getAllFills().find((f) => f.tradeId === 'G1');
    assert.equal(g1.cycleId, 'cycle-2');
  });

  it('reports orders it could not confirm without failing the start', async () => {
    adapter.getOrder = async () => { throw new Error('API 503'); };

    const result = await mds.startMarketDataService(EXCHANGE);

    assert.equal(result.success, true);
    assert.deepEqual(result.gapRecovery, { checked: 0, failed: [TP] });
  });

  it('fence joins order work already in flight and leaves the ledger to the next owner', async () => {
    assert.equal((await mds.startMarketDataService(EXCHANGE)).success, true);
    const fetch = gate();
    adapter.getOrderFills = async () => { await fetch.promise; return [tpFill]; };
    const accepted = feedConfig.onOrderUpdate(filled);
    await settle();

    let fenced = false;
    const fence = mds.fenceMarketDataService(EXCHANGE).then((r) => { fenced = true; return r; });
    await settle();
    assert.equal(fenced, false, 'a replacement may not load the ledger while the fetch is in flight');
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined, 'no longer reachable as the fund consumer');

    fetch.open();
    await accepted;
    assert.deepEqual(await fence, { drained: true });

    // The replacement owner writes; nothing from the fenced service follows.
    const next = openLedger();
    next.ingestFill({ tradeId: 'E', orderId: 'buy-e', side: 'buy', price: 100, size: 1, totalCommission: 0.1 });
    await settle();
    assert.deepEqual(tradeIdsOnDisk(), ['A', 'E']);
  });

  it('fence reports drained:false when the in-flight work does not settle in time', async () => {
    assert.equal((await mds.startMarketDataService(EXCHANGE)).success, true);
    const fetch = gate();
    adapter.getOrderFills = async () => { await fetch.promise; return []; };
    const accepted = feedConfig.onOrderUpdate(filled);
    await settle();

    assert.equal((await mds.fenceMarketDataService(EXCHANGE, undefined, 20)).drained, false);

    fetch.open();
    await accepted;
  });

  it('fence joins a start still connecting, so it never recovers the gap or registers', async () => {
    const candles = gate();
    let lookups = 0;
    adapter.getCandles = async () => { await candles.promise; return []; };
    adapter.getOrder = async () => { lookups += 1; return filled; };
    const started = mds.startMarketDataService(EXCHANGE);
    await settle();

    let fenced = false;
    const fence = mds.fenceMarketDataService(EXCHANGE).then((r) => { fenced = true; return r; });
    await settle();
    assert.equal(fenced, false, 'the start must settle before a replacement may load');

    candles.open();
    assert.deepEqual(await started, { success: false, error: 'stopped during start' });
    assert.deepEqual(await fence, { drained: true });
    assert.equal(lookups, 0, 'a fenced service runs no gap recovery');
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined);
    assert.deepEqual(tradeIdsOnDisk(), ['A']);
  });
});

// The benchmark baseline keeps the pre-cursor callback/scan semantics verbatim.
// Drive the actual factory hooks rather than a source-extracted replacement.
describe('passive trade flow cursor (issue #1735)', () => {
  const createLegacy = () => {
    const rows = [];
    return {
      add(data) {
        if (!data?.price || !data?.size || !data?.side) return;
        const now = Date.now();
        rows.push({ price: data.price, size: parseFloat(data.size), side: data.side, timestamp: now });
        while (rows.length > 0 && rows[0].timestamp < now - 300_000) rows.shift();
      },
      flow(windowMs) {
        const cutoff = Date.now() - windowMs;
        let buyVolume = 0, sellVolume = 0, tradeCount = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i];
          if (row.timestamp < cutoff) break;
          if (row.side === 'buy') buyVolume += row.size;
          else sellVolume += row.size;
          tradeCount++;
        }
        const total = buyVolume + sellVolume;
        return { buyVolume, sellVolume, tradeCount, imbalance: total > 0 ? (buyVolume - sellVolume) / total : 0 };
      },
      rows: () => rows,
    };
  };

  it('matches boundary, invalid arrival, burst, rollback and idle-gap flows', (t) => {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const svc = createMarketDataService('coinbase', 'BTC-USD');
    const baseline = createLegacy();
    const check = () => {
      for (const windowMs of [60_000, 300_000]) {
        assert.deepEqual(svc._test.computeTradeFlow(windowMs), baseline.flow(windowMs));
      }
      const flow60 = baseline.flow(60_000);
      const market = svc.getMarketState().tradeFlow;
      assert.equal(market.tradeCount60s, flow60.tradeCount);
      assert.equal(market.buyVolume60s, flow60.buyVolume);
      assert.equal(market.sellVolume60s, flow60.sellVolume);
      assert.equal(market.imbalance300s, baseline.flow(300_000).imbalance);
      assert.deepEqual(svc._test.getTradeFlowStorage().rows, baseline.rows());
    };
    const arrive = (delta, data) => {
      now += delta;
      svc._test.handleTrade(data);
      baseline.add(data);
      check();
    };
    const buy = { price: 100, size: '0.25', side: 'buy', timestamp: 0 };
    arrive(0, buy);
    arrive(60_000, { ...buy, side: 'sell' }); // cutoff is inclusive
    arrive(1, buy);
    arrive(239_999, buy); // exactly the five-minute boundary
    arrive(1, buy); // consumes the original row
    arrive(-300_001, buy); // consumed rows must never reappear after rollback
    for (const data of [null, {}, { ...buy, size: 0 }, { ...buy, price: 0 }, { ...buy, side: '' }]) {
      arrive(400_000, data); // rejected arrivals must not trigger pruning
    }
    for (const size of ['0', 'bad', '-2', '1.5']) arrive(0, { ...buy, size });
    arrive(0, { ...buy, side: 'unknown' }); // existing non-buy classification
    for (let i = 0; i < 100; i++) arrive(0, { ...buy, side: i % 2 ? 'buy' : 'sell' });
    now += 400_000;
    check(); // status-only idle gap keeps reverse-scan semantics
    arrive(0, buy);
  });

  it('compacts long streams and releases the stale prefix after an idle gap', (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const svc = createMarketDataService('coinbase', 'BTC-USD');
    const baseline = createLegacy();
    let compactions = 0;
    let previousHead = 0;
    for (let i = 0; i < 36_000; i++) {
      now = i * 100;
      const trade = { price: 100, size: String(1 + i % 3), side: i % 2 ? 'buy' : 'sell' };
      svc._test.handleTrade(trade);
      baseline.add(trade);
      // Inspect at intervals; slicing the live rows is intentionally off the hot path.
      if (i % 1000 !== 0) continue;
      const storage = svc._test.getTradeFlowStorage();
      if (storage.head < previousHead) compactions++;
      previousHead = storage.head;
      assert.ok(storage.head < 4096 || storage.head < storage.rows.length);
      assert.equal(storage.backingLength, storage.head + storage.rows.length);
      assert.deepEqual(storage.rows, baseline.rows());
      for (const windowMs of [60_000, 300_000]) {
        assert.deepEqual(svc._test.computeTradeFlow(windowMs), baseline.flow(windowMs));
      }
    }
    assert.ok(compactions >= 3, 'the stream must exercise repeated prefix compaction');
    // Accumulate a larger live burst so the following gap must compact immediately.
    for (let i = 0; i < 5000; i++) svc._test.handleTrade({ price: 100, size: '1', side: 'buy' });
    now += 300_001;
    svc._test.handleTrade({ price: 100, size: '2', side: 'sell' });
    const storage = svc._test.getTradeFlowStorage();
    assert.equal(storage.head, 0);
    assert.equal(storage.backingLength, 1);
    assert.deepEqual(svc._test.computeTradeFlow(300_000), {
      buyVolume: 0, sellVolume: 2, tradeCount: 1, imbalance: -1,
    });
  });
});

// ---------------------------------------------------------------------------
// Module split (issue #1975)
// ---------------------------------------------------------------------------
// market-data-service.js keeps its public exports after its order mailbox,
// stopped-fund order tracker and registry moved to their own files.
describe('market-data-service module split (issue #1975)', () => {
  it('exports the service API (moved helpers are imported from their owning modules)', () => {
    const mds = require('../src/engine/market-data-service');
    for (const name of [
      'createMarketDataService', 'getActiveMarketDataFunds', 'drainMarketDataStarts', 'startMarketDataService',
      'stopMarketDataService', 'fenceMarketDataService', 'getMarketDataService', 'stopAllMarketDataServices',
    ]) {
      assert.equal(typeof mds[name], 'function', `${name} is still exported`);
    }
  });

  it('exposes no fill callback on the service', () => {
    const svc = createMarketDataService('coinbase');
    assert.equal('setOnOrderFill' in svc, false);
    assert.equal('setOnOrderFill' in svc._test, false);
  });

  it('each registry owns its own services and uses the collaborators it was given', async () => {
    const { createMarketDataRegistry } = require('../src/engine/market-data-registry');
    /** @type {Array<any>} */
    const built = [];
    /** @param {(exchange: string) => boolean} isSupported */
    const makeRegistry = (isSupported) => createMarketDataRegistry({
      isSupported,
      serviceKey: (exchange, pair) => `${exchange}::${pair || 'default'}`,
      createMarketDataService: () => {
        const service = { stopped: 0, start: async () => ({ success: true }), stop: () => { service.stopped += 1; } };
        built.push(service);
        return service;
      },
    });

    const unsupported = makeRegistry(() => false);
    assert.deepEqual(await unsupported.startMarketDataService('x', 'BTC-USDC'), {
      success: false, error: 'Market data service not supported for x',
    });
    assert.equal(built.length, 0, 'an unsupported exchange never builds a service');

    const first = makeRegistry(() => true);
    const second = makeRegistry(() => true);
    assert.equal((await first.startMarketDataService('x', 'BTC-USDC')).success, true);
    assert.equal(first.getMarketDataService('x', 'BTC-USDC'), built[0]);
    assert.equal(second.getMarketDataService('x', 'BTC-USDC'), undefined, 'registries do not share state');
    assert.deepEqual(first.getActiveMarketDataFunds(), [{ exchange: 'x', pair: 'BTC-USDC' }]);
    assert.deepEqual(second.getActiveMarketDataFunds(), []);

    first.stopMarketDataService('x', 'BTC-USDC');
    assert.equal(built[0].stopped, 1);
    assert.equal(first.getMarketDataService('x', 'BTC-USDC'), undefined);
  });
});
