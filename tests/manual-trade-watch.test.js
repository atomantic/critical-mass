// @ts-check
//
// Issue #3090: a filled manual recovery buy is booked and announced by the
// engine's reconcile tick, with no Check Status request. Real engine closures,
// real ledger and manual-trade store in a disposable data root, fake adapter.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-manual-trade-watch');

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

/** A running engine whose fund has one sell-first trade with a pending recovery buy. */
const setup = (pair, orderStatus) => {
  let clock = 1_000_000;
  const calls = { getOrder: 0 };
  const adapter = {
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
  store.recordRecoveryBuy(sell.id, 'recovery-1', 90000, 1);

  /** @type {any} */
  let engine;
  engine = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {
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
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => { release = () => resolve(undefined); });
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
});
