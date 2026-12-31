// @ts-check
//
// Issue #3168: closing a RUNNING fund that holds nothing must reach `closed`.
// With no position there is no take-profit whose cycle reset could close it, so
// the close sweep and the reconcile tick (metrics tick for dry-run) do it, and
// only once nothing can still buy or book for the fund.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createIsolatedDataDir } = require('./test-data-dir');
require('./virtual-clock').skipRealDelays();
const isolated = createIsolatedDataDir('cm-drained-empty-close');

const configUtils = require('../src/config/config-utils');
const oldUpdate = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { LIFECYCLE, loadRegimeState, getRegimeStateFile } = require('../src/regime/regime-state-store');
const { recordPlacementIntentIfUnblockedAsync, resolvePlacementIntent } = require('../src/storage/placement-intent-storage');
const { tradeEvents } = require('../src/trade-events');

let seq = 0;
const closedByPair = new Map();
const onTrade = (event) => { if (event.type === 'fund_closed') closedByPair.get(event.data?.pair).events++; };
tradeEvents.on('trade', onTrade);
const cleanups = [];
after(() => {
  for (const clean of cleanups) clean();
  tradeEvents.off('trade', onTrade);
  configUtils.updateRegimeConfig = oldUpdate;
  isolated.cleanup();
});

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

/**
 * A running fund with an optional resting entry bid, plus close counters.
 * @param {{adapter?: Object, bid?: boolean, dryRun?: boolean, callbacks?: Object}} [opts]
 */
const makeFund = ({ adapter = {}, bid = false, dryRun = false, callbacks = {} } = {}) => {
  const pair = `DRAIN${seq++}-USD`;
  const closed = { callbacks: 0, events: 0 };
  const eng = createRegimeEngine('coinbase', pair, { dryRun, productId: pair }, {
    ...callbacks,
    onLifecycleClosed: () => { closed.callbacks++; },
  });
  closedByPair.set(pair, closed);
  const pos = eng._getPositionState();
  const mockAdapter = /** @type {any} */ ({
    name: 'coinbase',
    getOrder: async (orderId) => ({ orderId, side: 'BUY', status: 'CANCELLED', filledSize: 0 }),
    cancelOrder: async () => ({ success: true }),
    getOpenOrders: async () => [],
    getOrderFills: async () => [],
    getCandles: async () => { throw new Error('offline (test)'); },
    ...adapter,
  });
  eng._test.setRunning(true);
  eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
  eng._test.setAdapter(mockAdapter);
  let exec = eng._test.getOrderExecutor();
  if (!dryRun) {
    exec = createOrderExecutor('coinbase', eng._getConfig(), mockAdapter, pair, {
      onFillDetected: (orderId, status) => eng._test.handlePolledFill(orderId, status),
      onEntryCancelled: (orderId, info) => eng._test.handleEntryCancelled(orderId, info),
    }, pair);
    eng._test.setOrderExecutor(exec);
  }
  if (bid) {
    const placedAt = Date.now();
    pos.pendingEntryOrders = [{ orderId: 'bid-1', price: 100, assetQty: 1, sizeUsdc: 100, placedAt }];
    exec.restorePendingOrder('bid-1', { type: 'entry', price: 100, size: 1, sizeUsdc: 100, placedAt });
  }
  cleanups.push(() => { exec.clearTimers(); eng._test.clearTimers(); });
  const close = async () => {
    assert.equal(eng.close('test').success, true);
    await eng._test.getCloseCancelSweep();
    await settle();
  };
  const tick = async () => { await eng._test.reconcileThenEnsureTp(); await settle(); };
  const assertDraining = (why) => {
    assert.equal(pos.lifecycle, LIFECYCLE.DRAINING, why);
    assert.deepEqual(closed, { callbacks: 0, events: 0 }, why);
  };
  const assertClosedOnce = () => {
    assert.equal(pos.lifecycle, LIFECYCLE.CLOSED);
    assert.deepEqual(closed, { callbacks: 1, events: 1 });
  };
  return { eng, pair, pos, close, tick, assertDraining, assertClosedOnce };
};

describe('closing a running fund that holds nothing (issue #3168)', () => {
  for (const bid of [false, true]) {
    it(`closes once at the end of the sweep ${bid ? 'after cancelling its resting bid' : 'with no resting bid'}`, async () => {
      const fund = makeFund({ bid });
      await fund.close();
      fund.assertClosedOnce();
      assert.equal(loadRegimeState('coinbase', fund.pair)?.position?.lifecycle, LIFECYCLE.CLOSED);
      await fund.tick();
      await fund.eng._test.resetCycle();
      await settle();
      fund.assertClosedOnce();
    });
  }

  it('stays draining while a cancel is refused, then closes on the tick that sees the bid gone', async () => {
    let status = 'OPEN';
    const fund = makeFund({
      bid: true,
      adapter: {
        cancelOrder: async () => ({ success: false, error: 'refused' }),
        getOrder: async (orderId) => ({ orderId, side: 'BUY', status, filledSize: 0 }),
      },
    });
    await fund.close();
    fund.assertDraining('refused cancel');
    await fund.tick();
    fund.assertDraining('bid still open');
    status = 'CANCELLED';
    await fund.tick();
    await fund.tick();
    fund.assertClosedOnce();
  });

  it('closes over a ladderActive flag left set after the last rung was removed', async () => {
    const fund = makeFund();
    fund.eng._test.setFillInProgress(1);
    await fund.close();
    fund.eng._test.setFillInProgress(0);
    fund.pos.ladderActive = true;
    await fund.tick();
    fund.assertClosedOnce();
    assert.equal(fund.pos.ladderActive, false);
  });

  /** A draining fund whose one ladder rung refused its first cancel. */
  const makeStuckRung = async (cancelOrder) => {
    const exchange = { refuse: true, status: 'OPEN', cancels: 0 };
    const fund = makeFund({
      adapter: {
        cancelOrder: async () => {
          exchange.cancels++;
          if (exchange.refuse) throw new Error('HTTP 503');
          return cancelOrder(exchange);
        },
        getOrder: async (orderId) => ({ orderId, side: 'BUY', status: exchange.status, filledSize: 0 }),
      },
    });
    const placedAt = Date.now();
    fund.pos.ladderActive = true;
    fund.pos.pendingLadderOrders = [{ orderId: 'rung-1', price: 90, assetQty: 1, sizeUsdc: 90, ladderIndex: 0, placedAt }];
    fund.eng._test.getOrderExecutor().restorePendingOrder('rung-1', { type: 'ladder_entry', price: 90, size: 1, sizeUsdc: 90, placedAt });
    await fund.close();
    fund.assertDraining('cancel failed');
    return { fund, exchange };
  };

  it('cancels a ladder rung again on the next tick after its cancel failed', async () => {
    const { fund, exchange } = await makeStuckRung((ex) => { ex.status = 'CANCELLED'; return { success: true }; });
    const before = exchange.cancels;
    await fund.tick();
    assert.ok(exchange.cancels > before, 'the tick retries the cancel');
    fund.assertDraining('still refused');

    exchange.refuse = false;
    fund.eng._test.setFillInProgress(1);
    const held = exchange.cancels;
    await fund.tick();
    assert.equal(exchange.cancels, held, 'no retry while a fill is in flight');
    fund.eng._test.setFillInProgress(0);
    await fund.tick();
    assert.equal(exchange.status, 'CANCELLED');
    fund.assertClosedOnce();
  });

  it('a retry sweep never overlaps itself and does not block reactivate', async () => {
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    const { fund, exchange } = await makeStuckRung(async (ex) => { await gate.promise; ex.status = 'CANCELLED'; return { success: true }; });
    exchange.refuse = false;
    const before = exchange.cancels;
    const first = fund.eng._test.reconcileThenEnsureTp();
    await settle();
    const sweep = fund.eng._test.getCloseCancelSweep();
    assert.ok(sweep, 'the retry is in flight');
    await fund.tick();
    assert.equal(fund.eng._test.getCloseCancelSweep(), sweep);
    assert.equal(exchange.cancels, before + 1, 'a second tick starts no second sweep');

    assert.equal(fund.eng.reactivate().success, true);
    gate.resolve();
    await first;
    await settle();
    assert.equal(fund.pos.lifecycle, LIFECYCLE.ACTIVE);
    assert.equal(fund.pos.ladderActive, false, 'the cancelled rung leaves no stale ladder');
    assert.deepEqual(fund.pos.pendingLadderOrders, []);
  });

  it('keeps a bid it cannot verify, and never closes over one that filled during the cancel', async () => {
    const unverified = makeFund({ bid: true, adapter: { getOrder: async () => { throw new Error('timeout'); } } });
    await unverified.close();
    await unverified.tick();
    unverified.assertDraining('order status unknown');

    const filled = makeFund({
      bid: true,
      adapter: {
        getOrder: async (orderId) => ({
          orderId, side: 'BUY', status: 'FILLED', filledSize: 1, filledValue: 100, averageFilledPrice: 100, completionPercentage: 100,
        }),
        getOrderFills: async (orderId) => [{ tradeId: 't-1', orderId, side: 'buy', price: 100, size: 1, quoteAmount: 100, fee: 0, timestamp: Date.now() }],
        placeLimitSell: async () => ({ success: true, orderId: 'tp-1' }),
      },
    });
    await filled.close();
    assert.equal(filled.pos.celestialBodies.length, 1, 'the late buy is booked into a body');
    filled.assertDraining('the fund holds a body');
  });

  it('defers to anything that may still buy or book, then closes once it clears', async () => {
    const manualTrades = [];
    const callbacks = { getManualTradeStore: () => ({ getAll: () => manualTrades }) };
    /** @type {Array<[string, (f: ReturnType<typeof makeFund>) => any, (f: ReturnType<typeof makeFund>, held: any) => void]>} */
    const blockers = [
      ['a body', (f) => { f.pos.celestialBodies = [{ id: 'body-1', tier: 'moon', assetQty: 0, costBasis: 0 }]; }, (f) => { f.pos.celestialBodies = []; }],
      ['a placement intent', (f) => recordPlacementIntentIfUnblockedAsync({
        exchange: 'coinbase', pair: f.pair, side: 'buy', action: 'manual', size: 1, price: 100,
      }), (f, held) => { resolvePlacementIntent('coinbase', f.pair, held.intent.id); }],
      ['a gated orphan sell', (f) => { f.pos.orphanGate = { orders: { o1: { matchedBodyIds: [], maxExecuted: 0 } } }; }, (f) => { delete f.pos.orphanGate; }],
      ['a pending manual buy', () => { manualTrades.push({ status: 'buy_pending' }); }, () => { manualTrades.length = 0; }],
      ['an in-flight fill', (f) => f.eng._test.setFillInProgress(1), (f) => f.eng._test.setFillInProgress(0)],
      ['an untracked open order', (f) => f.eng._test.getOrderExecutor().restoreBodyTpOrder('gone', 'tp-x', 1, 110), (f) => f.eng._test.getOrderExecutor().removeBodyTracking('tp-x')],
    ];
    for (const [name, hold, release] of blockers) {
      const fund = makeFund({ callbacks });
      const held = await hold(fund);
      await fund.close();
      fund.assertDraining(name);
      release(fund, held);
      await fund.tick();
      fund.assertClosedOnce();
    }
  });

  it('a take-profit cycle reset also waits for an unresolved placement', async () => {
    const fund = makeFund();
    fund.pos.lifecycle = LIFECYCLE.DRAINING;
    const held = /** @type {any} */ (await recordPlacementIntentIfUnblockedAsync({
      exchange: 'coinbase', pair: fund.pair, side: 'buy', action: 'manual', size: 1, price: 100,
    }));
    await fund.eng._test.resetCycle();
    await settle();
    fund.assertDraining('intent open at the reset');
    resolvePlacementIntent('coinbase', fund.pair, held.intent.id);
    await fund.tick();
    fund.assertClosedOnce();
  });

  it('a reactivate refused during the sweep can be retried before the fund closes', async () => {
    for (const retry of [true, false]) {
      const gate = Promise.withResolvers();
      const fund = makeFund({ bid: true, adapter: { cancelOrder: () => gate.promise } });
      assert.equal(fund.eng.close('test').success, true);
      const sweep = fund.eng._test.getCloseCancelSweep();
      assert.match(fund.eng.reactivate().error, /Try again/);
      gate.resolve({ success: true });
      await sweep;
      await settle();
      fund.assertDraining('left open for the retry');
      if (retry) assert.equal(fund.eng.reactivate().success, true);
      await fund.tick();
      if (retry) assert.equal(fund.pos.lifecycle, LIFECYCLE.ACTIVE);
      else fund.assertClosedOnce();
    }
  });

  it('stays draining and retries when the closed state cannot be saved', async (t) => {
    const fund = makeFund();
    fund.eng._test.setFillInProgress(1);
    await fund.close();
    fund.eng._test.setFillInProgress(0);
    const rename = fs.renameSync;
    const stateFile = getRegimeStateFile('coinbase', fund.pair);
    const failWrite = t.mock.method(fs, 'renameSync', (source, target) => {
      if (target === stateFile) throw new Error('ENOSPC: injected');
      return rename(source, target);
    });
    await fund.tick();
    fund.assertDraining('save failed');
    failWrite.mock.restore();
    await fund.tick();
    fund.assertClosedOnce();
  });

  it('closes a dry-run fund at the end of the sweep, or on a later metrics tick', async () => {
    const direct = makeFund({ dryRun: true });
    await direct.close();
    direct.assertClosedOnce();

    const deferredClose = makeFund({ dryRun: true });
    deferredClose.eng._test.setFillInProgress(1);
    await deferredClose.close();
    deferredClose.assertDraining('fill in flight');
    deferredClose.eng._test.setFillInProgress(0);
    deferredClose.eng._test.startMetricsUpdater();
    await settle();
    deferredClose.assertClosedOnce();
    await deferredClose.eng.stop(); // clears the metrics interval
  });
});
