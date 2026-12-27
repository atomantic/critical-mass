// @ts-check
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { placeAndCommitLadder } = require('../src/regime/ladder-admission');

const makeFixture = (overrides = {}) => {
  /** @type {Array<any>} */
  const calls = [];
  /** @type {Array<string>} */
  const logs = [];
  /** @type {Array<any>} */
  const events = [];

  const positionState = /** @type {any} */ ({
    ladderActive: false,
    ladderPlacedAt: null,
    ladderLowerBound: 0,
    pendingLadderOrders: [],
    entryModeOverride: 'reactive',
    ...(overrides.positionState || {}),
  });

  const ctx = {
    positionState,
    marketState: { lastPrice: 100 },
    cycleResetGeneration: 3,
    ...(overrides.ctx || {}),
  };

  const ladder = /** @type {any} */ ({
    levels: [
      { price: 99, sizeUsdc: 50, assetQty: 0.5, ladderIndex: 0 },
      { price: 98, sizeUsdc: 100, assetQty: 1.02, ladderIndex: 1 },
    ],
    lowerBound: 98,
    lowerBoundPct: 2,
    totalBudget: 150,
    ...(overrides.ladder || {}),
  });

  const defaultResult = {
    orders: [
      { orderId: 'rung-0', price: 99, sizeUsdc: 50, assetQty: 0.5, ladderIndex: 0 },
      { orderId: 'rung-1', price: 98, sizeUsdc: 100, assetQty: 1.02, ladderIndex: 1 },
    ],
    failedCount: 0,
  };

  const isAdmitted = overrides.isAdmitted || (() => true);

  const opts = {
    exchange: 'coinbase',
    ctx,
    ladder,
    ladderCalculator: {
      getSummary: (/** @type {any} */ l) => `${l.levels.length} rungs`,
    },
    orderExecutor: {
      placeLadderOrders: async (/** @type {any[]} */ levels, /** @type {any} */ placeOpts) => {
        calls.push(['placeLadderOrders', levels.length, placeOpts.isAdmitted === isAdmitted]);
        return overrides.placeResult ? overrides.placeResult() : defaultResult;
      },
    },
    cashPacing: {
      noteCommitted: (/** @type {number} */ amount) => {
        calls.push(['noteCommitted', amount]);
      },
    },
    logger: {
      info: (/** @type {string} */ msg) => {
        logs.push(msg);
        calls.push(['log', msg]);
      },
    },
    tradeEvents: {
      emitTradeEvent: (/** @type {string} */ type, /** @type {string} */ ex, /** @type {string} */ summary, /** @type {any} */ data) => {
        events.push({ type, ex, summary, data });
        calls.push(['emitTradeEvent', type]);
      },
    },
    isAdmitted,
    abandonLadderPlacedAcrossReset: async (/** @type {number} */ gen, /** @type {string} */ label) => {
      calls.push(['abandonReset', gen, label]);
      return Boolean(overrides.abandonReset);
    },
    abandonLadderPlacedDuringDrain: async (/** @type {any[]} */ orders, /** @type {string} */ label) => {
      calls.push(['abandonDrain', orders.length, label]);
      return Boolean(overrides.abandonDrain);
    },
    saveLiveState: () => {
      calls.push(['saveLiveState']);
    },
    isDryRun: true,
    label: 'Ladder placement',
    logPrefix: 'Building ladder',
    placedPrefix: 'Ladder placed',
    ...(overrides.opts || {}),
  };

  return { opts, ctx, positionState, calls, logs, events };
};

describe('placeAndCommitLadder', () => {
  it('defers live rung persistence to batch commit, drops empty cancels and rolls back a failed commit', async () => {
    const { opts, positionState } = makeFixture();
    opts.isDryRun = false;
    opts.entryModeOverride = 'ladder';
    const snapshots = [];
    opts.saveLiveState = () => {
      const ids = positionState.pendingLadderOrders.map(rung => rung.orderId);
      if (ids.includes('failed')) throw new Error('ENOSPC');
      snapshots.push(ids);
    };
    opts.orderExecutor.placeLadderOrders = async (_levels, options) => {
      const rung = { orderId: 'empty', price: 99, assetQty: 0.5, sizeUsdc: 50, ladderIndex: 0, placedAt: 123 };
      options.onAccepted(rung);
      assert.equal(positionState.ladderActive, true);
      assert.equal(positionState.ladderPlacedAt, 123);
      assert.equal(positionState.entryModeOverride, 'ladder');
      assert.deepEqual(snapshots, [], 'onAccepted must not synchronously flush state per rung');
      options.onEmptyCancel('empty');
      assert.deepEqual(snapshots, [], 'pre-commit empty cancel must not flush state');
      options.onAccepted({ ...rung, orderId: 'failed' });
      assert.throws(() => options.onBatchCommit(), /ENOSPC/);
      return { orders: [], failedCount: 2, pending: true };
    };
    const outcome = await placeAndCommitLadder(opts);
    assert.equal(outcome.result.pending, true);
    assert.deepEqual(snapshots, []);
    assert.deepEqual(positionState.pendingLadderOrders, []);
    assert.equal(positionState.ladderActive, false);
    assert.equal(positionState.ladderPlacedAt, null);
    assert.equal(positionState.ladderLowerBound, 0);
    assert.equal(positionState.entryModeOverride, 'reactive');
  });

  it('keeps an older rung and its metadata when every replacement cancels empty', async () => {
    const older = { orderId: 'older', price: 95, sizeUsdc: 50, assetQty: 0.5, ladderIndex: 0, placedAt: 10 };
    const { opts, positionState } = makeFixture({
      positionState: { ladderActive: true, ladderPlacedAt: 10, ladderLowerBound: 95, pendingLadderOrders: [null, older] },
    });
    opts.isDryRun = false;
    opts.orderExecutor.placeLadderOrders = async (_levels, options) => {
      options.onAccepted({ ...older, orderId: 'replacement', price: 98, placedAt: 20 });
      options.onEmptyCancel('replacement');
      return { orders: [], failedCount: 1 };
    };
    await placeAndCommitLadder(opts);
    assert.deepEqual(positionState.pendingLadderOrders, [older]);
    assert.equal(positionState.ladderPlacedAt, 10);
    assert.equal(positionState.ladderLowerBound, 95);
    assert.equal(positionState.ladderActive, true);
  });

  it('saves a rung accepted across a reset without activating its old ladder', async () => {
    const { opts, ctx, positionState } = makeFixture({ abandonReset: true });
    opts.isDryRun = false;
    opts.entryModeOverride = 'ladder';
    opts.orderExecutor.placeLadderOrders = async (_levels, options) => {
      ctx.cycleResetGeneration++;
      const rung = { orderId: 'late', price: 99, assetQty: 0.5, sizeUsdc: 50, ladderIndex: 0, placedAt: 123 };
      options.onAccepted(rung);
      assert.deepEqual(positionState.pendingLadderOrders, [rung]);
      assert.equal(positionState.ladderActive, false);
      assert.equal(positionState.ladderPlacedAt, null);
      assert.equal(positionState.ladderLowerBound, 0);
      assert.equal(positionState.entryModeOverride, 'reactive');
      return { orders: [rung], failedCount: 0 };
    };
    const outcome = await placeAndCommitLadder(opts);
    assert.equal(outcome.status, 'abandoned_reset');
  });

  it('keeps a settled live rung out of the drain sweep and final pending state', async () => {
    const { opts, positionState, calls } = makeFixture();
    opts.isDryRun = false;
    opts.orderExecutor.placeLadderOrders = async (_levels, options) => {
      const rung = { orderId: 'filled', price: 99, assetQty: 0.5, sizeUsdc: 50, ladderIndex: 0, placedAt: 123 };
      options.onAccepted(rung);
      // A terminal WebSocket fill consumes the saved ownership during verification.
      positionState.pendingLadderOrders = [];
      positionState.totalAsset = rung.assetQty;
      return { orders: [rung], failedCount: 0 };
    };
    const outcome = await placeAndCommitLadder(opts);
    assert.equal(outcome.status, 'placed');
    assert.deepEqual(positionState.pendingLadderOrders, []);
    assert.ok(calls.some(call => call[0] === 'abandonDrain' && call[1] === 0));
  });

  it('commits state, pacing, summary log, telemetry, and persistence in exact order on success', async () => {
    const { opts, positionState, calls, events } = makeFixture();

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'placed');
    assert.equal(outcome.message, 'Ladder placed: 2 levels from $100.00 to $98.0000');
    assert.equal(positionState.ladderActive, true);
    assert.equal(typeof positionState.ladderPlacedAt, 'number');
    assert.equal(positionState.ladderLowerBound, 98);
    assert.deepEqual(positionState.pendingLadderOrders.map((/** @type {any} */ o) => o.orderId), ['rung-0', 'rung-1']);
    // Undefined entryModeOverride leaves existing value untouched
    assert.equal(positionState.entryModeOverride, 'reactive');

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'ladder_placed');
    assert.equal(events[0].ex, 'coinbase');
    assert.equal(events[0].summary, '2 levels to $98.0000');
    assert.deepEqual(events[0].data, {
      levels: 2,
      topPrice: 100,
      bottomPrice: 98,
      lowerBoundPct: 2,
      totalBudget: 150,
      failedCount: 0,
    });
    assert.equal('manual' in events[0].data, false);

    assert.deepEqual(calls, [
      ['log', '📊 [coinbase] Building ladder: 2 rungs'],
      ['placeLadderOrders', 2, true],
      ['abandonReset', 3, 'Ladder placement'],
      ['abandonDrain', 2, 'Ladder placement'],
      ['noteCommitted', 150],
      ['log', '📊 [coinbase] Ladder placed: 2 levels from $100.00 to $98.0000'],
      ['emitTradeEvent', 'ladder_placed'],
      ['saveLiveState'],
    ]);
  });

  it('retains deduped pending orders, updates entryModeOverride (including null), emits manual flag, and formats failedCount', async () => {
    const { opts, positionState, events } = makeFixture({
      positionState: {
        pendingLadderOrders: [
          { orderId: 'unbooked-1', price: 97, sizeUsdc: 25 },
          { orderId: 'rung-0', price: 99, sizeUsdc: 50 },
        ],
        entryModeOverride: 'reactive',
      },
      placeResult: () => ({
        orders: [
          { orderId: 'rung-0', price: 99, sizeUsdc: 50 },
          { orderId: 'rung-1', price: 98, sizeUsdc: 100 },
        ],
        failedCount: 1,
      }),
      opts: {
        label: 'Ladder rebuild',
        logPrefix: 'Rebuilding ladder',
        placedPrefix: 'Ladder rebuilt',
        retainPendingOrders: true,
        entryModeOverride: null,
        manual: true,
      },
    });

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'placed');
    assert.equal(outcome.message, 'Ladder rebuilt: 2 levels from $100.00 to $98.0000 (1 failed)');
    assert.deepEqual(
      positionState.pendingLadderOrders.map((/** @type {any} */ o) => o.orderId),
      ['unbooked-1', 'rung-0', 'rung-1'],
    );
    assert.equal(positionState.entryModeOverride, null);
    assert.equal(events[0].data.manual, true);
    assert.equal(events[0].data.failedCount, 1);
  });

  it('returns abandoned_reset before checking drain and does not commit state', async () => {
    const { opts, positionState, calls, events } = makeFixture({ abandonReset: true, abandonDrain: true });

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'abandoned_reset');
    assert.equal(positionState.ladderActive, false);
    assert.equal(events.length, 0);
    assert.deepEqual(calls, [
      ['log', '📊 [coinbase] Building ladder: 2 rungs'],
      ['placeLadderOrders', 2, true],
      ['abandonReset', 3, 'Ladder placement'],
    ]);
  });

  it('returns abandoned_drain after reset check passes and does not commit state', async () => {
    const { opts, positionState, calls, events } = makeFixture({ abandonDrain: true });

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'abandoned_drain');
    assert.equal(positionState.ladderActive, false);
    assert.equal(events.length, 0);
    assert.deepEqual(calls, [
      ['log', '📊 [coinbase] Building ladder: 2 rungs'],
      ['placeLadderOrders', 2, true],
      ['abandonReset', 3, 'Ladder placement'],
      ['abandonDrain', 2, 'Ladder placement'],
    ]);
  });

  it('returns not_admitted when notAdmitted is true and no orders were placed', async () => {
    const { opts, positionState, calls, events } = makeFixture({
      placeResult: () => ({ orders: [], failedCount: 0, notAdmitted: true }),
    });

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'not_admitted');
    assert.equal(outcome.result.notAdmitted, true);
    assert.equal(positionState.ladderActive, false);
    assert.equal(events.length, 0);
    assert.ok(!calls.some((c) => c[0] === 'saveLiveState'));
  });

  it('commits placed rungs even when notAdmitted is true after partial placement', async () => {
    const { opts, positionState } = makeFixture({
      placeResult: () => ({
        orders: [{ orderId: 'rung-0', price: 99, sizeUsdc: 50 }],
        failedCount: 0,
        notAdmitted: true,
      }),
    });

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'placed');
    assert.equal(positionState.ladderActive, true);
    assert.deepEqual(positionState.pendingLadderOrders.map((/** @type {any} */ o) => o.orderId), ['rung-0']);
  });

  it('returns empty_orders when no orders were placed and notAdmitted is false', async () => {
    const { opts, positionState, calls, events } = makeFixture({
      placeResult: () => ({ orders: [], failedCount: 2, pending: false }),
    });

    const outcome = await placeAndCommitLadder(opts);

    assert.equal(outcome.status, 'empty_orders');
    assert.equal(outcome.result.failedCount, 2);
    assert.equal(positionState.ladderActive, false);
    assert.equal(events.length, 0);
    assert.ok(!calls.some((c) => c[0] === 'saveLiveState'));
  });
});
