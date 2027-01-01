// @ts-check
//
// Issue #3090: a filled manual recovery buy is booked and announced by the
// engine's reconcile tick, with no Check Status request. Real engine closures,
// real ledger and manual-trade store in a disposable data root, fake adapter.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-manual-trade-watch');

const { LIFECYCLE } = require('../src/regime/regime-state-store');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createManualTradeStore, STATUS } = require('../src/ledger/manual-trade-store');
const { createManualTradeImporter } = require('../src/ledger/manual-trade-import');
const { createPendingManualTradeSettler } = require('../src/ledger/manual-trade-watch');
const { tradeEvents } = require('../src/trade-events');

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  isolatedData.cleanup();
});

const logger = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * A running engine whose fund has one sell-first manual recovery.
 * @param {string} pair
 * @param {{status: string, filledSize: number}} orderStatus
 * @param {{findOrderByClientOrderId?: () => Promise<{orderId: string, status: string, filledSize: number}>}} [options]
 */
const setup = (pair, orderStatus, { findOrderByClientOrderId = undefined } = {}) => {
  let clock = 1_000_000;
  const calls = { getOrder: 0 };
  const adapter = {
    findOrderByClientOrderId,
    getOrder: async () => {
      calls.getOrder += 1;
      return { side: 'buy', productId: pair, ...orderStatus };
    },
    getOrderFills: async () => (orderStatus.status === 'FILLED' || orderStatus.filledSize > 0
      ? [{ tradeId: `${pair}-t1`, orderId: 'recovery-1', productId: pair, side: 'buy', price: 90000, size: 1, commission: 1, tradeTime: '2026-01-01T00:00:00Z' }]
      : []),
  };

  const store = createManualTradeStore('coinbase', pair);
  const sell = store.addManualSell({
    sellOrderId: `${pair}-sell`, sellPrice: 100000, sellSize: 1, sellQuoteAmount: 100000,
    sellTimestamp: 1, sellFillTradeIds: [],
  });
  if (findOrderByClientOrderId) {
    store.recordRecoveryIntent(sell.id, { productId: pair, price: 90000, size: 1 });
  } else {
    store.recordRecoveryBuy(sell.id, 'recovery-1', 90000, 1);
  }

  /** @type {any} */
  let engine;
  engine = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {
    getManualTradeStore: () => store,
    settlePendingManualTrades: createPendingManualTradeSettler({
      getStore: () => store,
      getImporter: () => createManualTradeImporter({
        exchange: 'coinbase', pair, adapter, fillLedger: engine.getFillLedger(), store,
        fundConfig: { productId: pair }, logger,
      }),
      logger,
      now: () => clock,
    }),
  });
  engines.push(engine);
  engine._test.setRunning(true);
  engine._test.setAdapter(adapter);
  engine._test.setOrderExecutor({
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0, statuses: new Map() }),
    getPendingOrdersList: () => [],
    capabilities: {},
    getPendingCounts: () => ({ total: 0 }),
  });

  const events = [];
  const onTrade = (event) => { if (event.type.startsWith('manual_recovery_')) events.push(event); };
  tradeEvents.on('trade', onTrade);

  return {
    store, engine, events, calls, tradeId: sell.id,
    tick: async () => { await engine._test.reconcileThenEnsureTp(); clock += 61_000; },
    advance: (ms) => { clock += ms; },
    done: () => tradeEvents.off('trade', onTrade),
  };
};

describe('pending manual trades on the reconcile tick (#3090)', () => {
  it('books a filled recovery buy once and notifies once', async () => {
    const t = setup('__watch_filled__', { status: 'FILLED', filledSize: 1 });
    await t.tick();
    await t.tick();
    t.done();

    assert.equal(t.store.getById(t.tradeId)?.status, STATUS.COMPLETED);
    assert.equal(t.engine.getFillLedger().getFillsForOrder('recovery-1').length, 1);
    assert.deepEqual(t.events.map((e) => e.type), ['manual_recovery_filled']);
    assert.equal(t.calls.getOrder, 1);
  });

  it('settles an unconfirmed recovery so an empty draining fund can close', async () => {
    let exchangeAvailable = false;
    let lookups = 0;
    const t = setup('__watch_unconfirmed__', { status: 'FILLED', filledSize: 1 }, {
      findOrderByClientOrderId: async () => {
        lookups += 1;
        if (!exchangeAvailable) throw new Error('Exchange unavailable');
        return { orderId: 'recovery-1', status: 'FILLED', filledSize: 1 };
      },
    });
    const position = t.engine._test.getPositionState();
    position.lifecycle = LIFECYCLE.DRAINING;
    try {
      await t.engine._test.reconcileThenEnsureTp();
      assert.equal(position.lifecycle, LIFECYCLE.DRAINING);
      assert.equal(t.store.getById(t.tradeId)?.status, STATUS.SELL_RECORDED);
      assert.ok(t.store.getById(t.tradeId)?.recoveryIntent);

      exchangeAvailable = true;
      t.advance(59_000);
      await t.engine._test.reconcileThenEnsureTp();
      assert.equal(lookups, 1);
      t.advance(1_000);
      await t.engine._test.reconcileThenEnsureTp();

      assert.equal(lookups, 2);
      assert.equal(t.store.getById(t.tradeId)?.status, STATUS.COMPLETED);
      assert.equal(t.store.getById(t.tradeId)?.recoveryIntent, null);
      assert.equal(t.engine.getFillLedger().getFillsForOrder('recovery-1').length, 1);
      assert.equal(position.lifecycle, LIFECYCLE.CLOSED);
    } finally {
      t.done();
    }
  });

  it('skips dismissed trades with a recovery intent', async () => {
    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => [{ id: 'dismissed', status: STATUS.DISMISSED, recoveryIntent: { clientOrderId: 'old' } }] }),
      getImporter: () => assert.fail('a dismissed trade should not be checked'),
      logger,
    });
    await settle();
  });

  it('announces a cancelled recovery buy once', async () => {
    const t = setup('__watch_cancelled__', { status: 'CANCELLED', filledSize: 0 });
    await t.tick();
    await t.tick();
    t.done();

    assert.equal(t.store.getById(t.tradeId)?.status, STATUS.BUY_CANCELLED);
    assert.deepEqual(t.events.map((e) => e.type), ['manual_recovery_cancelled']);
  });

  it('checks a still-open order at most once a minute', async () => {
    const t = setup('__watch_open__', { status: 'OPEN', filledSize: 0 });
    await t.engine._test.reconcileThenEnsureTp();
    t.advance(30_000);
    await t.engine._test.reconcileThenEnsureTp();
    assert.equal(t.calls.getOrder, 1);
    t.advance(30_000);
    await t.engine._test.reconcileThenEnsureTp();
    t.done();

    assert.equal(t.calls.getOrder, 2);
    assert.equal(t.store.getById(t.tradeId)?.status, STATUS.BUY_PENDING);
    assert.equal(t.events.length, 0);
  });

  it('does not start a second lookup while a slow pass is still running', async () => {
    let lookups = 0;
    /** @type {PromiseWithResolvers<void>} */
    const { promise: gate, resolve: release } = Promise.withResolvers();
    let clock = 0;
    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => [{ id: 'slow', status: STATUS.BUY_PENDING }] }),
      getImporter: () => ({ checkPendingBuy: () => { lookups += 1; return gate; } }),
      logger,
      now: () => clock,
    });
    const first = settle();
    clock += 61_000;
    await settle();
    release();
    await first;

    assert.equal(lookups, 1);
  });

  it('starts no further lookup once the fund stops', async () => {
    let running = true;
    let lookups = 0;
    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => [{ id: 'a', status: STATUS.BUY_PENDING }, { id: 'b', status: STATUS.TP_PENDING }] }),
      getImporter: () => ({ checkPendingBuy: async () => { lookups += 1; running = false; } }),
      logger,
    });
    await settle(() => running);

    assert.equal(lookups, 1);
  });

  it('checks due trades with bounded concurrency (default 4) and builds one importer per pass', async () => {
    const trades = Array.from({ length: 10 }, (_, idx) => ({
      id: `t-${idx}`,
      status: idx % 2 === 0 ? STATUS.BUY_PENDING : STATUS.TP_PENDING,
    }));
    let importerBuilds = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    /** @type {string[]} */
    const checked = [];
    /** @type {Array<() => void>} */
    const waiters = [];

    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => trades }),
      getImporter: () => {
        importerBuilds += 1;
        return {
          checkPendingBuy: async ({ tradeId }) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            const { promise, resolve } = Promise.withResolvers();
            waiters.push(() => resolve(undefined));
            await promise;
            inFlight -= 1;
            checked.push(tradeId);
          },
        };
      },
      logger,
    });

    const pass = settle();
    // Flush microtasks so secondary workers claim their first trades.
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(inFlight, 4, 'default concurrency caps active lookups at 4');
    assert.equal(importerBuilds, 1, 'importer constructed once per pass');

    while (checked.length < trades.length) {
      const release = waiters.shift();
      if (release) release();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await pass;

    assert.equal(importerBuilds, 1);
    assert.equal(maxInFlight, 4);
    assert.deepEqual([...checked].sort(), trades.map((t) => t.id).sort());
  });

  it('honors custom concurrency and skips getImporter when stopped or nothing is due', async () => {
    let storeCalls = 0;
    let importerBuilds = 0;
    const stoppedSettle = createPendingManualTradeSettler({
      getStore: () => { storeCalls += 1; return { getAll: () => [{ id: 'a', status: STATUS.BUY_PENDING }] }; },
      getImporter: () => { importerBuilds += 1; return { checkPendingBuy: async () => {} }; },
      logger,
    });
    await stoppedSettle(() => false);
    assert.equal(storeCalls, 0);
    assert.equal(importerBuilds, 0);

    const emptySettle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => [{ id: 'done', status: STATUS.COMPLETED }] }),
      getImporter: () => { importerBuilds += 1; return { checkPendingBuy: async () => {} }; },
      logger,
    });
    await emptySettle(() => true);
    assert.equal(importerBuilds, 0);

    const trades = Array.from({ length: 6 }, (_, idx) => ({ id: `c-${idx}`, status: STATUS.BUY_PENDING }));
    let inFlight = 0;
    let maxInFlight = 0;
    const customSettle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => trades }),
      getImporter: () => {
        importerBuilds += 1;
        return {
          checkPendingBuy: async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setImmediate(resolve));
            inFlight -= 1;
          },
        };
      },
      logger,
      concurrency: 2,
    });
    await customSettle();
    assert.equal(importerBuilds, 1);
    assert.equal(maxInFlight, 2);
  });

  it('finishes in-flight lookups on async mid-pass stop without marking unstarted trades checked', async () => {
    let clock = 1_000_000;
    let running = true;
    const trades = Array.from({ length: 8 }, (_, idx) => ({ id: `m-${idx}`, status: STATUS.BUY_PENDING }));
    /** @type {string[]} */
    const started = [];
    /** @type {string[]} */
    const finished = [];
    /** @type {Array<() => void>} */
    const gates = [];

    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => trades }),
      getImporter: () => ({
        checkPendingBuy: async ({ tradeId }) => {
          started.push(tradeId);
          if (gates.length < 3 && started.length <= 3) {
            const { promise, resolve } = Promise.withResolvers();
            gates.push(() => resolve(undefined));
            await promise;
          }
          finished.push(tradeId);
        },
      }),
      logger,
      now: () => clock,
      concurrency: 3,
    });

    const firstPass = settle(() => running);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.deepEqual(started, ['m-0', 'm-1', 'm-2']);

    // Flip running asynchronously mid-flight; a concurrent settle() is still guarded.
    running = false;
    await settle(() => true);
    assert.deepEqual(started, ['m-0', 'm-1', 'm-2']);

    for (const release of gates) release();
    await firstPass;

    assert.deepEqual(started, ['m-0', 'm-1', 'm-2']);
    assert.deepEqual(finished, ['m-0', 'm-1', 'm-2']);

    // Restarting immediately (same clock, < 60s) must check only the unstarted trades.
    running = true;
    await settle(() => running);
    assert.deepEqual(started, ['m-0', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7']);
    assert.equal(finished.length, 8);
  });

  it('isolates per-trade failures across concurrent workers', async () => {
    const trades = Array.from({ length: 6 }, (_, idx) => ({ id: `e-${idx}`, status: STATUS.BUY_PENDING }));
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const succeeded = [];
    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => trades }),
      getImporter: () => ({
        checkPendingBuy: async ({ tradeId }) => {
          await new Promise((resolve) => setImmediate(resolve));
          if (tradeId === 'e-1' || tradeId === 'e-4') throw new Error(`boom ${tradeId}`);
          succeeded.push(tradeId);
        },
      }),
      logger: { warn: (msg) => warnings.push(msg) },
    });

    await settle();
    assert.equal(warnings.length, 2);
    assert.deepEqual([...succeeded].sort(), ['e-0', 'e-2', 'e-3', 'e-5']);
  });

  it('isolates transient getImporter failure to the failed trade with cooldown while remaining trades run concurrently', async () => {
    let clock = 1_000_000;
    const trades = Array.from({ length: 6 }, (_, idx) => ({ id: `tf-${idx}`, status: STATUS.BUY_PENDING }));
    let importerBuilds = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const checked = [];
    /** @type {Array<() => void>} */
    const waiters = [];

    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => trades }),
      getImporter: () => {
        importerBuilds += 1;
        if (importerBuilds === 1) throw new Error('transient importer init failure');
        return {
          checkPendingBuy: async ({ tradeId }) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            const { promise, resolve } = Promise.withResolvers();
            waiters.push(() => resolve(undefined));
            await promise;
            inFlight -= 1;
            checked.push(tradeId);
          },
        };
      },
      logger: { warn: (msg) => warnings.push(msg) },
      now: () => clock,
    });

    const firstPass = settle();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(inFlight, 4, 'remaining trades still use bounded concurrency of 4');
    assert.equal(importerBuilds, 2, 'retries once after transient failure and caches the successful build');

    while (checked.length < trades.length - 1) {
      const release = waiters.shift();
      if (release) release();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await firstPass;

    assert.equal(importerBuilds, 2);
    assert.equal(maxInFlight, 4);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /tf-0/);
    assert.match(warnings[0], /transient importer init failure/);
    assert.deepEqual([...checked].sort(), ['tf-1', 'tf-2', 'tf-3', 'tf-4', 'tf-5']);

    // Failed trade is marked checked and respects the 60s cooldown before retrying.
    clock += 30_000;
    await settle();
    assert.equal(importerBuilds, 2);
    assert.equal(checked.length, 5);

    // Once the cooldown elapses, all still-pending trades (including tf-0) are retried.
    clock += 30_000;
    const secondPass = settle();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    while (checked.length < 5 + trades.length) {
      const release = waiters.shift();
      if (release) release();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await secondPass;
    assert.equal(importerBuilds, 3);
    assert.ok(checked.includes('tf-0'));
  });

  it('applies per-row warning and cooldown backoff on persistent getImporter failure', async () => {
    let clock = 1_000_000;
    const trades = Array.from({ length: 4 }, (_, idx) => ({ id: `pf-${idx}`, status: STATUS.BUY_PENDING }));
    let importerBuilds = 0;
    /** @type {string[]} */
    const warnings = [];

    const settle = createPendingManualTradeSettler({
      getStore: () => ({ getAll: () => trades }),
      getImporter: () => {
        importerBuilds += 1;
        throw new Error('persistent importer init failure');
      },
      logger: { warn: (msg) => warnings.push(msg) },
      now: () => clock,
    });

    await settle();
    assert.equal(importerBuilds, 4);
    assert.equal(warnings.length, 4);
    for (const { id } of trades) {
      assert.ok(warnings.some((w) => w.includes(id) && w.includes('persistent importer init failure')));
    }

    // Immediate and mid-interval ticks must not hammer getImporter again.
    await settle();
    clock += 59_999;
    await settle();
    assert.equal(importerBuilds, 4);
    assert.equal(warnings.length, 4);

    // After the 60s cadence backoff elapses, the pass retries once per due row.
    clock += 1;
    await settle();
    assert.equal(importerBuilds, 8);
    assert.equal(warnings.length, 8);
  });
});
