// @ts-check
'use strict';

/**
 * Incremental ledger-drift sweep watermark + daily full backstop tests.
 *
 * Verifies:
 *  - Full-history sweep when watermark is absent, older than engineStartTime, or
 *    lastFullSweepAt is >= 24h old.
 *  - Incremental sweep using Math.max(engineStartTime, watermarkMs - 300_000).
 *  - coveredThrough propagation into watermarkMs (and sweepStartedAt fallback).
 *  - Failed, incomplete, and aborted sweeps never advance watermarkMs or
 *    overwrite fillDrift.
 *  - Unresolved own orders persist across incremental sweeps and clear locally
 *    upon ledger import (exact tradeId or synthetic size-coverage), DCA
 *    conversion, dismissal, or external-order marking, emitting onset/cleared
 *    ledger_drift alerts.
 *  - Restart durability via regime-state.json persistence (clean resume vs
 *    oldestUnresolvedOwnMs rewind for own/unknown orders).
 *  - Permanent foreign orders never pin watermarkMs or trigger restart rewinds.
 *  - REST call count regression across 30-day to 180-day histories on
 *    Crypto.com, Coinbase, and Gemini (1 REST call per steady-state tick).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const DAY_MS = 24 * 60 * 60 * 1000;
const TICK_MS = 30 * 60 * 1000;
const OVERLAP_MS = 5 * 60 * 1000;

/** @type {any} */
let activeAdapter = null;

// Inject fake adapters module before requiring sync-fills / regime-drift-monitor.
const adaptersPath = require.resolve('../src/adapters');
require.cache[adaptersPath] = /** @type {any} */ ({
  id: adaptersPath,
  filename: adaptersPath,
  path: adaptersPath,
  loaded: true,
  exports: {
    getAdapter: () => activeAdapter,
  },
  children: [],
});
delete require.cache[require.resolve('../src/ledger/sync-fills')];
delete require.cache[require.resolve('../src/regime/regime-drift-monitor')];

const {
  createDriftMonitor,
  DRIFT_SWEEP_OVERLAP_MS,
  DRIFT_FULL_SWEEP_BACKSTOP_MS,
} = require('../src/regime/regime-drift-monitor');
const {
  createInitialRegimePositionState,
  createInitialRegimeState,
  saveFundRegimeState,
  loadFundRegimeState,
} = require('../src/regime/regime-state-store');
const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');
const { markIncomplete } = require('../src/adapters/base-adapter');
const { tradeEvents } = require('../src/trade-events');

/**
 * @param {string} tradeId
 * @param {string} orderId
 * @param {number} timestamp
 * @param {Partial<{side: 'buy'|'sell', size: number, price: number, quoteAmount: number, fee: number}>} [extra]
 */
const makeFill = (tradeId, orderId, timestamp, extra = {}) => ({
  tradeId,
  orderId,
  side: extra.side ?? 'buy',
  price: extra.price ?? 2500,
  size: extra.size ?? 0.01,
  quoteAmount: extra.quoteAmount ?? (extra.size ?? 0.01) * (extra.price ?? 2500),
  fee: extra.fee ?? 0.02,
  feeCurrency: 'USDC',
  timestamp,
  liquidityIndicator: 'MAKER',
});

/**
 * @param {Array<any>} initialRows
 */
const makeFillLedger = (initialRows = []) => {
  const rows = [...initialRows];
  return {
    rows,
    ingest(row) { rows.push(row); },
    getAllFills: () => rows,
    hasProcessedTrade: (/** @type {string} */ tid) => rows.some(r => r.tradeId === tid),
    getFillCount: () => rows.length,
    getFillsForOrder: (/** @type {string} */ orderId) => rows.filter(r => r.orderId === orderId),
    getDerivedRealizedPnL: () => ({ ledgerNetAsset: 0, heldOpenAssetQty: 0, realizedAssetPnL: 0, untrackedSellQty: 0 }),
  };
};

/**
 * @param {object} [opts]
 * @param {string} [opts.exchange]
 * @param {string} [opts.pair]
 * @param {number} [opts.engineStartTime]
 * @param {any} [opts.positionState]
 * @param {any} [opts.fillLedger]
 * @param {any} [opts.manualTradeStore]
 * @param {any} [opts.adapter]
 */
const makeHarness = (opts = {}) => {
  const exchange = opts.exchange ?? 'coinbase';
  const pair = opts.pair ?? 'ETH-USDC';
  const positionState = opts.positionState ?? {
    ...createInitialRegimePositionState(),
    engineStartTime: opts.engineStartTime ?? Date.parse('2026-01-01T00:00:00.000Z'),
  };
  const fillLedger = opts.fillLedger ?? makeFillLedger();
  const manualTradeStore = opts.manualTradeStore ?? {
    isFillDismissed: () => false,
    isExternalOrder: () => false,
  };
  /** @type {Array<{productId: string|undefined, since: number, options: any}>} */
  const calls = [];
  const adapter = opts.adapter ?? {
    getOrder: async () => ({ clientOrderId: null }),
    getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
    getReconciliationFills: async (/** @type {string|undefined} */ productId, /** @type {number} */ since, /** @type {any} */ options) => {
      calls.push({ productId, since, options });
      return [];
    },
  };
  activeAdapter = adapter;

  const monitor = createDriftMonitor({
    ctx: /** @type {any} */ ({
      exchange,
      pair,
      productId: pair,
      baseCurrency: pair.split('-')[0] || 'ETH',
      config: { outsideAccountActivity: true },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      positionState,
      fillLedger,
      productDetails: { baseMinSize: '0.0001' },
      getAdapter: () => adapter,
    }),
    getManualTradeStore: () => manualTradeStore,
  });

  return { monitor, positionState, fillLedger, manualTradeStore, adapter, calls, exchange, pair };
};

/**
 * Helper to run an async test body with a controllable Date.now() clock.
 * @param {number} initialNow
 * @param {(clock: {now: () => number, set: (ms: number) => void, advance: (ms: number) => void}) => Promise<void>} fn
 */
const withFakeNow = async (initialNow, fn) => {
  let current = initialNow;
  const origNow = Date.now;
  Date.now = () => current;
  try {
    await fn({
      now: () => current,
      set: (ms) => { current = ms; },
      advance: (ms) => { current += ms; },
    });
  } finally {
    Date.now = origNow;
  }
};

describe('incremental drift-sweep watermark and daily full backstop', () => {
  it('runs full history on sweep 1 and watermarkMs - 300_000 on sweep 2, using coveredThrough when provided', async () => {
    const t0 = Date.parse('2026-04-01T12:00:00.000Z');
    const engineStart = t0 - 90 * DAY_MS;

    await withFakeNow(t0, async (clock) => {
      /** @type {number[]} */
      const requestedSince = [];
      let nextCoveredThrough = t0 - 10_000;
      const adapter = {
        getOrder: async () => ({ clientOrderId: null }),
        getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
        getReconciliationFills: async (_pair, since) => {
          requestedSince.push(since);
          const fills = [];
          if (nextCoveredThrough != null) {
            Object.defineProperty(fills, 'coveredThrough', { value: nextCoveredThrough });
          }
          return fills;
        },
      };

      const { monitor, positionState } = makeHarness({
        exchange: 'cryptocom',
        pair: 'BTC-USDC',
        engineStartTime: engineStart,
        adapter,
      });

      // Sweep 1: no watermark yet -> full history from engineStartTime.
      await monitor.sweepLedgerDrift();
      assert.equal(requestedSince.length, 1);
      assert.equal(requestedSince[0], engineStart);
      assert.deepEqual(positionState.fillDriftSweep, {
        watermarkMs: t0 - 10_000,
        lastFullSweepAt: t0,
        oldestUnresolvedOwnMs: null,
      });

      // Sweep 2 (30 minutes later): incremental from watermarkMs - 300_000.
      clock.advance(TICK_MS);
      nextCoveredThrough = /** @type {any} */ (null); // Test fallback to sweepStartedAt
      await monitor.sweepLedgerDrift();
      assert.equal(requestedSince.length, 2);
      assert.equal(requestedSince[1], (t0 - 10_000) - DRIFT_SWEEP_OVERLAP_MS);
      assert.deepEqual(positionState.fillDriftSweep, {
        watermarkMs: t0 + TICK_MS,
        lastFullSweepAt: t0,
        oldestUnresolvedOwnMs: null,
      });
    });
  });

  it('leaves fillDrift, watermarkMs, and lastFullSweepAt unchanged on failed, incomplete, or aborted scans', async () => {
    const t0 = Date.parse('2026-04-01T12:00:00.000Z');
    const engineStart = t0 - 30 * DAY_MS;

    await withFakeNow(t0, async (clock) => {
      /** @type {'ok'|'fail'|'incomplete'|'abort-fetch'|'abort-classify'} */
      let mode = 'ok';
      let controller = new AbortController();
      const adapter = {
        getOrder: async () => {
          if (mode === 'abort-classify') controller.abort();
          return { clientOrderId: createEngineClientOrderId('coinbase', 'ETH-USDC') };
        },
        getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
        getReconciliationFills: async () => {
          if (mode === 'fail') throw new Error('network timeout');
          if (mode === 'incomplete') return markIncomplete([], 'malformed-page');
          if (mode === 'abort-fetch') {
            controller.abort();
            return [makeFill('t-abort', 'o-abort', clock.now())];
          }
          if (mode === 'abort-classify') {
            return [makeFill('t-classify', 'o-classify', clock.now())];
          }
          return [];
        },
      };

      const { monitor, positionState } = makeHarness({ engineStartTime: engineStart, adapter });

      // Initial clean sweep
      await monitor.sweepLedgerDrift();
      const baselineDrift = monitor.getFillDrift();
      const baselineSweep = { ...positionState.fillDriftSweep };

      // 1. Failed fetch
      clock.advance(TICK_MS);
      mode = 'fail';
      await monitor.sweepLedgerDrift();
      assert.equal(monitor.getFillDrift(), baselineDrift);
      assert.deepEqual(positionState.fillDriftSweep, baselineSweep);

      // 2. Incomplete scan
      clock.advance(TICK_MS);
      mode = 'incomplete';
      await monitor.sweepLedgerDrift();
      assert.equal(monitor.getFillDrift(), baselineDrift);
      assert.deepEqual(positionState.fillDriftSweep, baselineSweep);

      // 3. Aborted during fetch
      clock.advance(TICK_MS);
      mode = 'abort-fetch';
      controller = new AbortController();
      await monitor.sweepLedgerDrift(controller.signal);
      assert.equal(monitor.getFillDrift(), baselineDrift);
      assert.deepEqual(positionState.fillDriftSweep, baselineSweep);

      // 4. Aborted during classify
      clock.advance(TICK_MS);
      mode = 'abort-classify';
      controller = new AbortController();
      await monitor.sweepLedgerDrift(controller.signal);
      assert.equal(monitor.getFillDrift(), baselineDrift);
      assert.deepEqual(positionState.fillDriftSweep, baselineSweep);
    });
  });

  it('retains unresolved own orders across incremental sweeps and clears them locally upon import, synthetic coverage, DCA conversion, dismissal, or external marking', async (t) => {
    const t0 = Date.parse('2026-04-01T12:00:00.000Z');
    const engineStart = t0 - 30 * DAY_MS;
    const oldTs = t0 - 2 * 60 * 60 * 1000; // 2 hours before t0 (outside future incremental windows)

    const alerts = [];
    const listener = (/** @type {any} */ ev) => { if (ev.type === 'ledger_drift') alerts.push(ev); };
    tradeEvents.on('trade', listener);
    t.after(() => tradeEvents.removeListener('trade', listener));

    await withFakeNow(t0, async (clock) => {
      const ownTag = createEngineClientOrderId('coinbase', 'ETH-USDC');
      const exchangeFills = [
        makeFill('t-import', 'o-import', oldTs, { size: 0.05 }),
        // Partial fill order: 0.08 already in ledger, 0.02 missing on exchange
        makeFill('t-partial-booked', 'o-partial', oldTs + 1000, { size: 0.08 }),
        makeFill('t-partial-missing', 'o-partial', oldTs + 2000, { size: 0.02 }),
        makeFill('t-dca', 'o-dca', oldTs + 3000, { size: 0.03 }),
        makeFill('t-dismiss', 'o-dismiss', oldTs + 4000, { size: 0.04 }),
        makeFill('t-external', 'o-external', oldTs + 5000, { size: 0.06 }),
      ];

      /** @type {Set<string>} */
      const dismissed = new Set();
      /** @type {Set<string>} */
      const external = new Set();
      /** @type {number[]} */
      const requestedSince = [];

      const fillLedger = makeFillLedger([
        makeFill('t-partial-booked', 'o-partial', oldTs + 1000, { size: 0.08 }),
      ]);
      const manualTradeStore = {
        isFillDismissed: (/** @type {string} */ id) => dismissed.has(id),
        isExternalOrder: (/** @type {string} */ id) => external.has(id),
      };
      const adapter = {
        getOrder: async () => ({ clientOrderId: ownTag }),
        getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
        getReconciliationFills: async (_pair, since) => {
          requestedSince.push(since);
          return exchangeFills.filter(f => f.timestamp >= since);
        },
      };

      const { monitor, positionState } = makeHarness({
        engineStartTime: engineStart,
        fillLedger,
        manualTradeStore,
        adapter,
      });

      // Sweep 1 (full): discovers all 5 unresolved own orders
      await monitor.sweepLedgerDrift();
      assert.equal(monitor.getFillDrift()?.own.orders, 5);
      assert.equal(positionState.fillDriftSweep?.oldestUnresolvedOwnMs, oldTs);
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].message, /missing from the ledger/);

      // Sweep 2 (30 min later, incremental): exchange returns 0 fills in [t0-5m, t0+30m],
      // yet all 5 cached orders remain active (including o-partial where ledger has 0.08 < exchangeSize 0.10!)
      clock.advance(TICK_MS);
      await monitor.sweepLedgerDrift();
      assert.equal(requestedSince[1], t0 - OVERLAP_MS);
      assert.equal(monitor.getFillDrift()?.own.orders, 5);
      assert.equal(positionState.fillDriftSweep?.oldestUnresolvedOwnMs, oldTs);
      assert.equal(alerts.length, 1);

      // Operator resolves 3 orders locally:
      //  1) exact tradeId import for o-import
      //  2) synthetic size-coverage row for o-partial (0.08 + 0.02 = 0.10 covers exchangeSize 0.10)
      //  3) DCA conversion fill for o-dca
      fillLedger.ingest(makeFill('t-import', 'o-import', oldTs, { size: 0.05 }));
      fillLedger.ingest(makeFill('synthetic-o-partial', 'o-partial', oldTs + 2000, { size: 0.02 }));
      fillLedger.ingest(makeFill('dca-convert-buy-o-dca', 'o-dca', oldTs + 3000, { size: 0.03 }));

      // Sweep 3 (incremental): 3 resolved orders clear locally without a full exchange rescan
      clock.advance(TICK_MS);
      await monitor.sweepLedgerDrift();
      assert.equal(requestedSince[2], (t0 + TICK_MS) - OVERLAP_MS);
      assert.equal(monitor.getFillDrift()?.own.orders, 2);
      assert.deepEqual(
        [...(monitor.getFillDrift()?.own.orderIds || [])].sort(),
        ['o-dismiss', 'o-external']
      );
      assert.equal(positionState.fillDriftSweep?.oldestUnresolvedOwnMs, oldTs + 4000);
      assert.equal(alerts.length, 1);

      // Operator dismisses o-dismiss and marks o-external as outside the fund
      dismissed.add('o-dismiss');
      external.add('o-external');

      // Sweep 4 (incremental): all orders clear locally and cleared alert fires!
      clock.advance(TICK_MS);
      await monitor.sweepLedgerDrift();
      assert.equal(requestedSince[3], (t0 + 2 * TICK_MS) - OVERLAP_MS);
      assert.equal(monitor.getFillDrift()?.own.orders, 0);
      assert.equal(monitor.getFillDrift()?.fills, 0);
      assert.equal(positionState.fillDriftSweep?.oldestUnresolvedOwnMs, null);
      assert.equal(alerts.length, 2);
      assert.match(alerts[1].message, /cleared/);
    });
  });

  it('persists fillDriftSweep through regime-state.json: clean restarts resume incrementally, unresolved own/unknown rewinds once', async () => {
    const t0 = Date.parse('2026-04-01T12:00:00.000Z');
    const engineStart = t0 - 60 * DAY_MS;
    const unresolvedTs = t0 - 4 * 60 * 60 * 1000; // 4 hours ago
    const exchange = 'coinbase';
    const pair = 'ETH-USDC';
    const ownTag = createEngineClientOrderId(exchange, pair);

    await withFakeNow(t0, async (clock) => {
      // --- Part A: Clean fund persists watermark and resumes incrementally after restart ---
      /** @type {number[]} */
      const cleanCalls = [];
      const cleanAdapter = {
        getOrder: async () => ({ clientOrderId: null }),
        getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
        getReconciliationFills: async (_pair, since) => {
          cleanCalls.push(since);
          return [];
        },
      };

      const h1 = makeHarness({ exchange, pair, engineStartTime: engineStart, adapter: cleanAdapter });
      await h1.monitor.sweepLedgerDrift();
      assert.equal(cleanCalls[0], engineStart);

      // Persist to regime-state.json and reload into a fresh monitor (simulated restart)
      saveFundRegimeState(exchange, pair, { position: h1.positionState, regime: createInitialRegimeState() }, { force: true });
      const reloadedClean = loadFundRegimeState(exchange, pair);
      assert.deepEqual(reloadedClean.position.fillDriftSweep, {
        watermarkMs: t0,
        lastFullSweepAt: t0,
        oldestUnresolvedOwnMs: null,
      });

      clock.advance(TICK_MS);
      const h2 = makeHarness({
        exchange,
        pair,
        positionState: reloadedClean.position,
        adapter: cleanAdapter,
      });
      await h2.monitor.sweepLedgerDrift();
      assert.equal(cleanCalls[1], t0 - OVERLAP_MS, 'clean restart must resume from watermark - 5m, not engineStartTime');

      // --- Part B: Fund with unresolved own order rewinds first sweep after restart ---
      /** @type {number[]} */
      const driftCalls = [];
      const unresolvedFill = makeFill('t-own-restart', 'o-own-restart', unresolvedTs);
      const driftAdapter = {
        getOrder: async () => ({ clientOrderId: ownTag }),
        getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
        getReconciliationFills: async (_pair, since) => {
          driftCalls.push(since);
          return unresolvedFill.timestamp >= since ? [unresolvedFill] : [];
        },
      };

      const h3 = makeHarness({ exchange, pair, engineStartTime: engineStart, adapter: driftAdapter });
      await h3.monitor.sweepLedgerDrift();
      assert.equal(h3.monitor.getFillDrift()?.own.orders, 1);
      assert.equal(h3.positionState.fillDriftSweep?.oldestUnresolvedOwnMs, unresolvedTs);

      saveFundRegimeState(exchange, pair, { position: h3.positionState, regime: createInitialRegimeState() }, { force: true });
      const reloadedDrift = loadFundRegimeState(exchange, pair);

      // Restart 30 minutes later: first sweep rewinds to oldestUnresolvedOwnMs - 5m
      clock.advance(TICK_MS);
      const h4 = makeHarness({
        exchange,
        pair,
        positionState: reloadedDrift.position,
        adapter: driftAdapter,
      });
      await h4.monitor.sweepLedgerDrift();
      assert.equal(driftCalls[1], unresolvedTs - OVERLAP_MS, 'first sweep after restart rewinds to oldestUnresolvedOwnMs - 5m');
      assert.equal(h4.monitor.getFillDrift()?.own.orders, 1, 'unresolved own order is rediscovered before publishing fillDrift');

      // Subsequent sweep in the same process does NOT rewind again — uses watermark - 5m
      const watermarkAfterRestart = /** @type {number} */ (h4.positionState.fillDriftSweep?.watermarkMs);
      clock.advance(TICK_MS);
      await h4.monitor.sweepLedgerDrift();
      assert.equal(driftCalls[2], watermarkAfterRestart - OVERLAP_MS, 'subsequent sweep resumes from watermark - 5m');
      assert.equal(h4.monitor.getFillDrift()?.own.orders, 1, 'cached own order stays visible');
    });
  });

  it('never pins watermarkMs or triggers restart rewinds for permanent foreign orders', async () => {
    const t0 = Date.parse('2026-04-01T12:00:00.000Z');
    const engineStart = t0 - 90 * DAY_MS;
    const oldForeignTs = t0 - 45 * DAY_MS;

    await withFakeNow(t0, async (clock) => {
      /** @type {number[]} */
      const calls = [];
      const foreignFill = makeFill('t-foreign', 'o-foreign', oldForeignTs);
      const adapter = {
        getOrder: async () => ({ clientOrderId: null }), // untagged => foreign
        getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
        getReconciliationFills: async (_pair, since) => {
          calls.push(since);
          return foreignFill.timestamp >= since ? [foreignFill] : [];
        },
      };

      const h1 = makeHarness({ engineStartTime: engineStart, adapter });
      await h1.monitor.sweepLedgerDrift();
      assert.equal(h1.monitor.getFillDrift()?.orders, 1);
      assert.equal(h1.monitor.getFillDrift()?.own.orders, 0);
      assert.deepEqual(h1.positionState.fillDriftSweep, {
        watermarkMs: t0,
        lastFullSweepAt: t0,
        oldestUnresolvedOwnMs: null,
      });

      // Simulated restart with persisted fillDriftSweep: no rewind for foreign order
      clock.advance(TICK_MS);
      const restartedState = {
        ...createInitialRegimePositionState(),
        engineStartTime: engineStart,
        fillDriftSweep: { ...h1.positionState.fillDriftSweep },
      };
      const h2 = makeHarness({ positionState: restartedState, adapter });
      await h2.monitor.sweepLedgerDrift();
      assert.equal(calls[1], t0 - OVERLAP_MS, 'foreign order must not pin watermark or force rewind');
    });
  });

  it('runs a full-history backstop after 24 hours or when watermarkMs < engineStartTime', async () => {
    const t0 = Date.parse('2026-04-01T12:00:00.000Z');
    const engineStart = t0 - 90 * DAY_MS;

    await withFakeNow(t0, async (clock) => {
      /** @type {number[]} */
      const calls = [];
      const adapter = {
        getOrder: async () => ({ clientOrderId: null }),
        getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
        getReconciliationFills: async (_pair, since) => {
          calls.push(since);
          return [];
        },
      };

      const { monitor, positionState } = makeHarness({ engineStartTime: engineStart, adapter });

      // Initial full sweep at t0
      await monitor.sweepLedgerDrift();
      assert.equal(calls[0], engineStart);
      assert.equal(positionState.fillDriftSweep?.lastFullSweepAt, t0);

      // 23h 30m later -> still incremental
      clock.set(t0 + DRIFT_FULL_SWEEP_BACKSTOP_MS - TICK_MS);
      await monitor.sweepLedgerDrift();
      assert.equal(calls[1], t0 - OVERLAP_MS);
      assert.equal(positionState.fillDriftSweep?.lastFullSweepAt, t0);

      // Exactly 24h after t0 -> triggers full-history backstop and updates lastFullSweepAt
      clock.set(t0 + DRIFT_FULL_SWEEP_BACKSTOP_MS);
      await monitor.sweepLedgerDrift();
      assert.equal(calls[2], engineStart);
      assert.equal(positionState.fillDriftSweep?.lastFullSweepAt, t0 + DRIFT_FULL_SWEEP_BACKSTOP_MS);

      // If watermarkMs is earlier than engineStartTime -> forces full sweep
      clock.advance(TICK_MS);
      positionState.fillDriftSweep = {
        watermarkMs: engineStart - 1000,
        lastFullSweepAt: clock.now() - TICK_MS,
        oldestUnresolvedOwnMs: null,
      };
      await monitor.sweepLedgerDrift();
      assert.equal(calls[3], engineStart);
    });
  });

  it('reduces steady-state REST calls by 90%-99.7% (to 1 call/tick) across 30d-180d histories on Crypto.com, Coinbase, and Gemini', async () => {
    const t0 = Date.parse('2026-06-01T12:00:00.000Z');
    const scenarios = [
      { exchange: 'cryptocom', ageDays: 30, fillsPerDay: 50 },
      { exchange: 'cryptocom', ageDays: 90, fillsPerDay: 50 },
      { exchange: 'cryptocom', ageDays: 180, fillsPerDay: 110 },
      { exchange: 'coinbase', ageDays: 30, fillsPerDay: 160 },
      { exchange: 'coinbase', ageDays: 90, fillsPerDay: 110 },
      { exchange: 'coinbase', ageDays: 180, fillsPerDay: 110 },
      { exchange: 'gemini', ageDays: 30, fillsPerDay: 160 },
      { exchange: 'gemini', ageDays: 90, fillsPerDay: 110 },
      { exchange: 'gemini', ageDays: 180, fillsPerDay: 110 },
    ];

    for (const { exchange, ageDays, fillsPerDay } of scenarios) {
      await withFakeNow(t0, async (clock) => {
        const engineStart = t0 - ageDays * DAY_MS;
        const totalFills = ageDays * fillsPerDay;
        const step = (t0 - engineStart) / totalFills;
        const allFills = Array.from({ length: totalFills }, (_, i) =>
          makeFill(`t-${i}`, `o-${i}`, Math.floor(engineStart + i * step))
        );

        let restCalls = 0;
        const adapter = {
          getOrder: async () => ({ clientOrderId: null }),
          getAccountBalance: async () => ({ total: 0, available: 0, hold: 0 }),
          getReconciliationFills: async (_pair, since) => {
            const nowMs = clock.now();
            const windowFills = allFills.filter(f => f.timestamp >= since && f.timestamp <= nowMs);
            if (exchange === 'cryptocom') {
              const spanMs = Math.max(1, nowMs - since);
              const windows = Math.max(1, Math.ceil(spanMs / DAY_MS));
              const fillsPerWindow = windowFills.length / windows;
              const extraHalvings = fillsPerWindow > 100 ? Math.ceil(fillsPerWindow / 100) - 1 : 0;
              restCalls += windows * (1 + extraHalvings);
              const out = [...windowFills];
              Object.defineProperty(out, 'coveredThrough', { value: nowMs });
              return out;
            }
            if (exchange === 'coinbase') {
              restCalls += Math.max(1, Math.ceil(windowFills.length / 500));
              return [...windowFills];
            }
            // gemini: forward pagination at limit_trades=500
            restCalls += Math.max(1, Math.floor(windowFills.length / 500) + 1);
            return [...windowFills];
          },
        };

        const fillLedger = {
          getAllFills: () => allFills,
          hasProcessedTrade: () => true,
          getFillCount: () => allFills.length,
          getFillsForOrder: () => [],
          getDerivedRealizedPnL: () => ({ ledgerNetAsset: 0, heldOpenAssetQty: 0, realizedAssetPnL: 0, untrackedSellQty: 0 }),
        };

        const { monitor } = makeHarness({
          exchange,
          pair: 'BTC-USDC',
          engineStartTime: engineStart,
          fillLedger,
          adapter,
        });

        // Sweep 1: full history
        restCalls = 0;
        await monitor.sweepLedgerDrift();
        const fullCalls = restCalls;
        assert.ok(fullCalls >= 10, `${exchange} ${ageDays}d full sweep should take >=10 REST calls, got ${fullCalls}`);

        // Sweep 2 (30 minutes later): steady-state incremental
        clock.advance(TICK_MS);
        restCalls = 0;
        await monitor.sweepLedgerDrift();
        const incrementalCalls = restCalls;
        const reduction = (fullCalls - incrementalCalls) / fullCalls;

        assert.equal(incrementalCalls, 1, `${exchange} ${ageDays}d steady-state sweep must issue 1 REST call, got ${incrementalCalls}`);
        assert.ok(reduction >= 0.9, `${exchange} ${ageDays}d reduction should be >=90%, got ${(reduction * 100).toFixed(1)}%`);
      });
    }
  });
});
