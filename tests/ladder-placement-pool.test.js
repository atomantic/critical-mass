// @ts-check
'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { placeAndCommitLadder } = require('../src/regime/ladder-admission');
const placementIntents = require('../src/storage/placement-intent-storage');
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');

const EXCHANGE = 'coinbase';
const PAIR = 'LADDER-POOL-USD';
const PRODUCT = 'LADDER-POOL-USD';

const executorConfig = {
  orderStaleMs: 30_000,
  entryOffsetBps: 5,
  entryMaxRetries: 1,
  maxIntervalMs: 60_000,
};

const makeLevels = (count, startPrice = 100_000) =>
  Array.from({ length: count }, (_, index) => ({
    index,
    price: startPrice - index * 100,
    sizeUsdc: 100,
    assetQty: 0.001,
  }));

const clearIntents = () => {
  const file = placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR);
  if (fs.existsSync(file)) fs.unlinkSync(file);
  placementIntents.invalidatePlacementIntentsCache(EXCHANGE, PAIR);
};

const makeCommitOpts = (executor, levels, overrides = {}) => {
  const positionState = /** @type {any} */ ({
    ladderActive: false,
    ladderPlacedAt: null,
    ladderLowerBound: 0,
    pendingLadderOrders: [],
    entryModeOverride: 'reactive',
    ...(overrides.positionState || {}),
  });
  let saveCalls = 0;
  const saveLiveState = overrides.saveLiveState || (() => { saveCalls++; });
  const opts = {
    exchange: EXCHANGE,
    ctx: {
      positionState,
      marketState: { lastPrice: levels[0]?.price ?? 100_000 },
      cycleResetGeneration: 1,
    },
    ladder: /** @type {any} */ ({
      levels,
      lowerBound: levels[levels.length - 1]?.price ?? 90_000,
      lowerBoundPct: 5,
      totalBudget: levels.reduce((sum, l) => sum + l.sizeUsdc, 0),
    }),
    ladderCalculator: { getSummary: (/** @type {any} */ l) => `${l.levels.length} rungs` },
    orderExecutor: executor,
    cashPacing: { noteCommitted: () => {} },
    logger: { info: () => {} },
    tradeEvents: { emitTradeEvent: () => {} },
    isAdmitted: overrides.isAdmitted || (() => true),
    abandonLadderPlacedAcrossReset: async () => false,
    abandonLadderPlacedDuringDrain: async () => false,
    saveLiveState,
    isDryRun: false,
    label: 'Ladder placement',
    logPrefix: 'Building ladder',
    placedPrefix: 'Ladder placed',
  };
  return { opts, positionState, getSaveCalls: () => saveCalls };
};

beforeEach(() => {
  clearIntents();
});

describe('bounded ladder placement pool, snapshot verify, and batch commit', () => {
  it('places a 20-rung ladder with <=8 concurrent placeLimitBuy calls, 1 getOpenOrders snapshot, 0 getOrder calls, 1 saveLiveState commit, and deterministic order', async () => {
    const levels = makeLevels(20);
    let inFlight = 0;
    let maxInFlight = 0;
    let openOrdersCalls = 0;
    let getOrderCalls = 0;
    /** @type {Map<string, {orderId: string, status: import('../src/engine/order-status').ExchangeOrderStatus}>} */
    const openBook = new Map();

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Vary delay inversely with price so workers complete out of order
        const delayMs = 8 + ((price / 100) % 5) * 4;
        await new Promise(resolve => setTimeout(resolve, delayMs));
        inFlight--;
        const orderId = `ord-${price}`;
        openBook.set(orderId, { orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      getOpenOrders: async () => {
        openOrdersCalls++;
        return Array.from(openBook.values());
      },
      getOrder: async () => {
        getOrderCalls++;
        return { status: 'OPEN', filledSize: 0 };
      },
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const { opts, positionState, getSaveCalls } = makeCommitOpts(executor, levels);

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'placed');
    assert.equal(outcome.result.orders.length, 20);
    assert.equal(outcome.result.failedCount, 0);
    assert.ok(maxInFlight > 1, `expected concurrent placement (maxInFlight=${maxInFlight})`);
    assert.ok(maxInFlight <= 8, `expected bounded concurrency <=8 (maxInFlight=${maxInFlight})`);
    assert.equal(openOrdersCalls, 1, 'expected exactly 1 getOpenOrders snapshot');
    assert.equal(getOrderCalls, 0, 'expected 0 per-rung getOrder calls when all rungs are in snapshot');
    assert.equal(getSaveCalls(), 1, 'expected exactly 1 saveLiveState batch commit');
    assert.deepEqual(
      outcome.result.orders.map(o => o.ladderIndex),
      levels.map(l => l.index),
      'returned orders must preserve input levels ordering',
    );
    assert.equal(positionState.pendingLadderOrders.length, 20);
    assert.deepEqual(placementIntents.loadPlacementIntents(EXCHANGE, PAIR), [], 'all deferred intents must be cleared after commit');
  });

  it('respects configurable concurrency option in placeLadderOrders', async () => {
    const levels = makeLevels(12);
    let inFlight = 0;
    let maxInFlight = 0;
    let waveReleased = false;
    /** @type {() => void} */
    let releaseWave = () => {};
    const firstWaveReady = new Promise((resolve) => {
      releaseWave = () => resolve(undefined);
    });
    const openBook = [];
    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight >= 3 && !waveReleased) {
          waveReleased = true;
          releaseWave();
        }
        if (!waveReleased) {
          await Promise.race([firstWaveReady, new Promise(resolve => setTimeout(resolve, 200))]);
        } else {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        inFlight--;
        const orderId = `ord-${price}`;
        openBook.push({ orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      getOpenOrders: async () => openBook,
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const result = await executor.placeLadderOrders(levels, { concurrency: 3 });

    assert.equal(result.orders.length, 12);
    assert.equal(maxInFlight, 3, 'pool must honor caller-configured concurrency');
  });

  it('falls back to targeted getOrder for rungs absent from getOpenOrders snapshot and removes empty post-only cancels via onEmptyCancel', async () => {
    const levels = makeLevels(5);
    const openBook = [];
    const targetedLookups = [];
    const emptyCancels = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        const orderId = `ord-${price}`;
        // Omit index 1 (empty cancel) and index 3 (cancelled with partial fill) from open snapshot
        if (price !== levels[1].price && price !== levels[3].price) {
          openBook.push({ orderId, status: 'OPEN' });
        }
        return { success: true, orderId };
      },
      getOpenOrders: async () => openBook,
      getOrder: async (orderId) => {
        targetedLookups.push(orderId);
        if (orderId === `ord-${levels[1].price}`) {
          return { status: 'CANCELLED', filledSize: 0 };
        }
        if (orderId === `ord-${levels[3].price}`) {
          return { status: 'CANCELLED', filledSize: 0.0004 };
        }
        return { status: 'OPEN', filledSize: 0 };
      },
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const result = await executor.placeLadderOrders(levels, {
      onEmptyCancel: (orderId) => { emptyCancels.push(orderId); },
    });

    assert.deepEqual(
      targetedLookups.sort(),
      [`ord-${levels[1].price}`, `ord-${levels[3].price}`].sort(),
      'only rungs missing from getOpenOrders snapshot should trigger getOrder',
    );
    assert.deepEqual(emptyCancels, [`ord-${levels[1].price}`], 'empty post-only cancel must invoke onEmptyCancel');
    assert.equal(result.failedCount, 1);
    assert.deepEqual(
      result.orders.map(o => o.ladderIndex),
      [0, 2, 3, 4],
      'partially-filled cancelled rung must be kept while empty cancelled rung is dropped',
    );
    assert.equal(executor.isLadderOrder(`ord-${levels[1].price}`), false);
    assert.equal(executor.isLadderOrder(`ord-${levels[3].price}`), true);
    assert.deepEqual(placementIntents.loadPlacementIntents(EXCHANGE, PAIR), []);
  });

  it('falls back to targeted getOrder for all accepted rungs when getOpenOrders throws', async () => {
    const levels = makeLevels(4);
    const targetedLookups = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => ({ success: true, orderId: `ord-${price}` }),
      getOpenOrders: async () => { throw new Error('503 service unavailable'); },
      getOrder: async (orderId) => {
        targetedLookups.push(orderId);
        return orderId === `ord-${levels[2].price}`
          ? { status: 'CANCELLED', filledSize: 0 }
          : { status: 'OPEN', filledSize: 0 };
      },
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const result = await executor.placeLadderOrders(levels);

    assert.equal(targetedLookups.length, 4, 'all accepted rungs must be checked when getOpenOrders fails');
    assert.equal(result.failedCount, 1);
    assert.deepEqual(result.orders.map(o => o.ladderIndex), [0, 1, 3]);
  });

  it('crash safety: when batch saveLiveState commit throws, rolls back in-memory state, leaves all accepted intents unresolved on disk, and blocks subsequent placements', async () => {
    const levels = makeLevels(6);
    let placeCalls = 0;
    const openBook = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        placeCalls++;
        const orderId = `ord-${price}`;
        openBook.push({ orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      getOpenOrders: async () => openBook,
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const olderRung = { orderId: 'retained-0', price: 80_000, sizeUsdc: 50, assetQty: 0.001, ladderIndex: 0, placedAt: 100 };
    const { opts, positionState } = makeCommitOpts(executor, levels, {
      positionState: {
        ladderActive: true,
        ladderPlacedAt: 100,
        ladderLowerBound: 80_000,
        pendingLadderOrders: [olderRung],
      },
      saveLiveState: () => { throw new Error('ENOSPC: no space left on device'); },
    });

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'empty_orders');
    assert.equal(outcome.result.pending, true);
    assert.equal(outcome.result.orders.length, 0);
    assert.equal(outcome.result.failedCount, 6);
    assert.equal(executor.getPendingCounts().ladderEntries, 0, 'in-memory executor pendingOrders must be rolled back');
    assert.deepEqual(positionState.pendingLadderOrders, [olderRung], 'pre-existing retained orders must survive rollback');
    assert.equal(positionState.ladderPlacedAt, 100, 'previous ladder metadata must be restored on rollback');

    const persisted = placementIntents.loadPlacementIntents(EXCHANGE, PAIR);
    assert.equal(persisted.length, 6, 'all 6 accepted placement intents must remain on disk');
    assert.ok(persisted.every(i => i.status === 'unresolved'), 'all accepted intents must be marked unresolved');
    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 6);

    // Subsequent placement must be refused before touching the exchange
    const callsBeforeRetry = placeCalls;
    const retry = await executor.placeLadderOrders(makeLevels(2));
    assert.equal(retry.pending, true);
    assert.equal(retry.orders.length, 0);
    assert.equal(placeCalls, callsBeforeRetry, 'unresolved batch intents must block subsequent placements');
  });

  it('halts unclaimed rungs when isAdmitted becomes false while recording in-flight accepted rungs', async () => {
    const levels = makeLevels(16);
    let admitted = true;
    let dispatched = 0;
    const openBook = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        dispatched++;
        if (dispatched === 2) admitted = false;
        await new Promise(resolve => setTimeout(resolve, 15));
        const orderId = `ord-${price}`;
        openBook.push({ orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      getOpenOrders: async () => openBook,
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const result = await executor.placeLadderOrders(levels, {
      concurrency: 4,
      isAdmitted: () => admitted,
    });

    assert.equal(result.notAdmitted, true);
    assert.equal(result.failedCount, 0);
    assert.ok(dispatched <= 4, `unclaimed rungs must not dispatch after admission drops (dispatched=${dispatched})`);
    assert.equal(result.orders.length, dispatched, 'all in-flight accepted rungs must be recorded');
    assert.equal(executor.getPendingCounts().ladderEntries, dispatched);
    assert.deepEqual(placementIntents.loadPlacementIntents(EXCHANGE, PAIR), []);
  });

  it('does not dispatch queued workers waiting on the intent journal when admission closes on the first POST, retiring only unsubmitted intents', async () => {
    const levels = makeLevels(4);
    let admitted = true;
    /** @type {Array<{price: number, admitted: boolean}>} */
    const invocations = [];
    const openBook = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        invocations.push({ price, admitted });
        admitted = false;
        const orderId = `ord-${price}`;
        openBook.push({ orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      getOpenOrders: async () => openBook,
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const result = await executor.placeLadderOrders(levels, {
      concurrency: 4,
      isAdmitted: () => admitted,
    });

    assert.deepEqual(
      invocations,
      [{ price: levels[0].price, admitted: true }],
      `expected zero POSTs after admission closed, got ${JSON.stringify(invocations)}`,
    );
    assert.equal(result.notAdmitted, true);
    assert.equal(result.failedCount, 0, 'refused rungs must not be counted as placement failures');
    assert.equal(result.orders.length, 1, 'already-dispatched first rung must stay tracked');
    assert.equal(result.orders[0].price, levels[0].price);
    assert.equal(executor.getPendingCounts().ladderEntries, 1);
    assert.deepEqual(placementIntents.loadPlacementIntents(EXCHANGE, PAIR), [], 'unsubmitted and accepted intents must all be retired');
  });

  it('retires only unsubmitted queued intents while keeping an in-flight first POST intent intact until batch commit', async () => {
    const levels = makeLevels(4);
    let admitted = true;
    /** @type {Array<{price: number, admitted: boolean}>} */
    const invocations = [];
    /** @type {() => void} */
    let releaseFirstPost = () => {};
    const firstPostStarted = new Promise((resolve) => {
      releaseFirstPost = () => resolve(undefined);
    });
    /** @type {() => void} */
    let finishFirstPost = () => {};
    const firstPostGate = new Promise((resolve) => {
      finishFirstPost = () => resolve(undefined);
    });
    const openBook = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        invocations.push({ price, admitted });
        admitted = false;
        releaseFirstPost();
        await firstPostGate;
        const orderId = `ord-${price}`;
        openBook.push({ orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      getOpenOrders: async () => openBook,
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const { opts, positionState, getSaveCalls } = makeCommitOpts(executor, levels, {
      isAdmitted: () => admitted,
    });
    const origPlace = executor.placeLadderOrders;
    opts.orderExecutor = {
      placeLadderOrders: (lvls, placeOpts) => origPlace(lvls, { ...placeOpts, concurrency: 4 }),
    };

    const runPromise = placeAndCommitLadder(opts);
    await firstPostStarted;
    // Wait long enough for the 3 queued workers to finish their journal lock/write
    // and retire their unsubmitted intents while worker 0 is still in flight.
    await new Promise(resolve => setTimeout(resolve, 40));

    const intentsWhileInFlight = placementIntents.loadPlacementIntents(EXCHANGE, PAIR);
    assert.equal(intentsWhileInFlight.length, 1, 'only the in-flight first worker intent may remain while queued workers abort');
    assert.equal(intentsWhileInFlight[0].price, levels[0].price);

    finishFirstPost();
    const outcome = await runPromise;

    assert.deepEqual(invocations, [{ price: levels[0].price, admitted: true }]);
    assert.equal(outcome.status, 'placed');
    assert.equal(outcome.result.notAdmitted, true);
    assert.equal(outcome.result.failedCount, 0);
    assert.equal(outcome.result.orders.length, 1);
    assert.equal(positionState.pendingLadderOrders.length, 1);
    assert.equal(getSaveCalls(), 1);
    assert.deepEqual(placementIntents.loadPlacementIntents(EXCHANGE, PAIR), []);
  });

  it('halts queued workers waiting on the intent journal when an earlier worker hits pending: true, with no subsequent exchange calls', async () => {
    const levels = makeLevels(4);
    /** @type {number[]} */
    const dispatchedPrices = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        dispatchedPrices.push(price);
        throw Object.assign(new Error('ETIMEDOUT'), {
          status: 'unknown',
          unknownOutcome: true,
          clientOrderId: `coid-halt-${price}`,
        });
      },
      findOrderByClientOrderId: async () => {
        throw new Error('lookup unavailable');
      },
      getOpenOrders: async () => [],
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const result = await executor.placeLadderOrders(levels, {
      concurrency: 4,
      isAdmitted: () => true,
    });

    assert.deepEqual(
      dispatchedPrices,
      [levels[0].price],
      `queued workers waiting on journal must not dispatch after unresolved halt, got ${JSON.stringify(dispatchedPrices)}`,
    );
    assert.equal(result.pending, true);
    assert.equal(result.notAdmitted, undefined, 'unresolved halt must not report notAdmitted when admission stayed open');
    assert.equal(result.orders.length, 0);
    assert.equal(result.failedCount, levels.length);
    const persisted = placementIntents.loadPlacementIntents(EXCHANGE, PAIR);
    assert.equal(persisted.length, 1, 'only the unresolved worker intent may remain on disk');
    assert.equal(persisted[0].status, 'unresolved');
    assert.equal(persisted[0].price, levels[0].price);
  });

  it('halts unclaimed rungs when a worker hits pending: true while still committing in-flight accepted rungs', async () => {
    const levels = makeLevels(16);
    let dispatched = 0;
    const openBook = [];

    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        const seq = ++dispatched;
        await new Promise(resolve => setTimeout(resolve, seq === 2 ? 5 : 20));
        if (seq === 2) {
          const err = Object.assign(new Error('ETIMEDOUT'), { status: 'unknown', unknownOutcome: true, clientOrderId: 'coid-timeout' });
          throw err;
        }
        const orderId = `ord-${price}`;
        openBook.push({ orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      findOrderByClientOrderId: async () => { throw new Error('lookup unavailable'); },
      getOpenOrders: async () => openBook,
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const { opts, positionState, getSaveCalls } = makeCommitOpts(executor, levels);
    const origPlace = executor.placeLadderOrders;
    opts.orderExecutor = {
      placeLadderOrders: (lvls, placeOpts) => origPlace(lvls, { ...placeOpts, concurrency: 4 }),
    };

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.result.pending, true);
    assert.ok(dispatched <= 4, `unclaimed rungs must not dispatch after pending halt (dispatched=${dispatched})`);
    assert.equal(outcome.result.orders.length, dispatched - 1, 'all other in-flight accepted rungs must be recorded');
    assert.equal(positionState.pendingLadderOrders.length, dispatched - 1);
    assert.equal(getSaveCalls(), 1, 'accepted in-flight rungs must still be durably committed once');
    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1, 'only the unresolved rung intent should remain blocking on disk');
  });

  it('regression: fails if placeLadderOrders reverts to sequential execution or per-rung saveLiveState flushes', async () => {
    const levels = makeLevels(16);
    const rttMs = 25;
    const openBook = [];
    const adapter = exchangeAdapterFixture({
      name: EXCHANGE,
      placeLimitBuy: async (_productId, _qty, price) => {
        await new Promise(resolve => setTimeout(resolve, rttMs));
        const orderId = `ord-${price}`;
        openBook.push({ orderId, status: 'OPEN' });
        return { success: true, orderId };
      },
      getOpenOrders: async () => {
        await new Promise(resolve => setTimeout(resolve, rttMs));
        return openBook;
      },
    });

    const executor = createOrderExecutor(EXCHANGE, executorConfig, adapter, PRODUCT, {}, PAIR);
    const { opts, getSaveCalls } = makeCommitOpts(executor, levels);

    const start = Date.now();
    const outcome = await placeAndCommitLadder(opts);
    const elapsedMs = Date.now() - start;

    assert.equal(outcome.status, 'placed');
    assert.equal(outcome.result.orders.length, 16);
    assert.equal(getSaveCalls(), 1, 'must perform 1 batch saveLiveState commit, not N per-rung saves');
    // Sequential 16 rungs * (25ms place + 25ms verify + 100ms sleep) = 2400ms;
    // 8-worker pool = 2 waves * 25ms + 25ms snapshot = ~75ms (+ I/O overhead).
    assert.ok(elapsedMs < 16 * rttMs, `expected concurrent placement faster than sequential ${16 * rttMs}ms, got ${elapsedMs}ms`);
  });
});
