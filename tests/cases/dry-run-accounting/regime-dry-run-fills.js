// @ts-check
const { heldFromLastDay } = require('../../../src/regime/minimum-buy-rules');
const { createInitialRegimePositionState } = require('../../../src/regime/regime-state-store');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const celestialHierarchy = require('../../../src/regime/celestial-hierarchy');
const { roundAsset, roundUSDC, roundPrice } = require('../../../src/regime/volatility-utils');
const { createDryRunFillHandlers } = require('../../../src/regime/regime-dry-run-fills');

const makeHarness = () => {
  const calls = [];
  const events = [];
  const config = { maxUsdcDeployed: 1000, maxCelestialBodies: 10, maxOpenOrders: 50 };
  let positionState = {
    ...createInitialRegimePositionState(),
    celestialBodies: [], cycleBuys: 0, cyclesCompleted: 0, pendingLadderOrders: [], ladderActive: true,
  };
  const orderExecutor = {
    getPendingCounts: () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 0 }),
    cancelBodyTpOrder: async (...a) => { calls.push(['cancel', ...a]); return { cancelled: true, filled: false }; },
    removeBodyTracking: (id) => calls.push(['removeTracking', id]),
  };
  const handlers = createDryRunFillHandlers({
    ctx: {
      exchange: 'test', pair: 'X-USD', baseCurrency: 'X', config, positionState,
      logger: { info() {}, warn() {}, error() {} },
      getOrderExecutor: () => orderExecutor,
      getPriceIncrement: () => 0.01,
      placeBodyTp: async (body) => { calls.push(['placeTp', body.id]); body.tpOrderId = `tp-${body.id}`; return true; },
    },
    celestialHierarchy,
    tradeEvents: { emitTradeEvent: (...a) => events.push(a) },
    resetCycle: async () => { calls.push(['reset']); positionState.cycleBuys = 0; return {}; },
    recordBodyFillForOptimizer: (fill) => calls.push(['optimizer', fill]),
    recordCycleForSizeOptimizer: async () => { calls.push(['sizeOptimizer']); },
    saveDryRunState: () => calls.push(['save']),
    resaveAfterSizeOptimizerDryRun: () => calls.push(['resave']),
    roundPrice, roundAsset, roundUSDC, fmtPrice: String,
    calculateDynamicTpPercent: () => 1,
  });
  return { handlers, calls, events, config, getState: () => positionState };
};

describe('regime dry-run fill handlers', () => {
  it('onBuyFill creates a body, places its TP, clears the pending ladder order, and saves', async () => {
    const h = makeHarness();
    h.getState().pendingLadderOrders = [{ orderId: 'b1' }];
    await h.handlers.onBuyFill('b1', 1, 100, 100);
    const s = h.getState();
    assert.equal(s.celestialBodies.length, 1);
    assert.equal(s.cycleBuys, 1);
    assert.equal(s.lastEntryPrice, 100);
    assert.equal(s.lastFilledBuy?.orderId, 'b1');
    assert.equal(s.ladderActive, false);
    assert.ok(h.calls.some(c => c[0] === 'placeTp'));
    assert.equal(h.calls.at(-1)[0], 'save');
    assert.equal(h.events[0][0], 'buy_filled');
  });

  it('onBuyFill records the purchase at its cost, once per fill', async () => {
    const h = makeHarness();
    const s = h.getState();
    const startedAt = Date.now();
    s.minimumBuy = { startedAt, boughtUsdc: 0, lastBuyAt: null };
    await h.handlers.onBuyFill('b1', 1, 100, 100.25);
    assert.deepEqual(s.minimumBuy, { startedAt, boughtUsdc: 100.25, lastBuyAt: s.lastEntryTime });
    assert.equal(heldFromLastDay(s.celestialBodies, Date.now()), 100.25);
    // A sale takes the buy off the day, not off the window.
    await h.handlers.onSellFill(s.celestialBodies?.[0].tpOrderId, 0.5, 101, 50.5, 5);
    assert.equal(s.minimumBuy.boughtUsdc, 100.25);
    assert.equal(heldFromLastDay(s.celestialBodies, Date.now()), 0);
  });

  it('onSellFill closes the body cycle, grows capital by pnl, and resets', async () => {
    const h = makeHarness();
    await h.handlers.onBuyFill('b1', 1, 100, 100);
    const body = h.getState().celestialBodies[0];
    await h.handlers.onSellFill(body.tpOrderId, 0.5, 101, 50.5, 5);
    const s = h.getState();
    assert.equal(s.celestialBodies.length, 0);
    assert.equal(s.cyclesCompleted, 1);
    assert.equal(h.config.maxUsdcDeployed, 1005);
    assert.ok(!h.calls.some(c => c[0] === 'updateConfig'), 'paper capital growth must not write config.json (#2516)');
    assert.ok(h.calls.some(c => c[0] === 'reset'));
    assert.ok(h.events.some(e => e[0] === 'body_tp_filled'));
    assert.equal(h.calls.at(-1)[0], 'save');
  });

  it('records each completed body TP with its cycle-close flag', async () => {
    const h = makeHarness();
    await h.handlers.onBuyFill('b1', 1, 100, 100);
    const state = h.getState();
    const first = state.celestialBodies[0];
    state.celestialBodies.push({ ...first, id: 'b2', tpOrderId: 'tp-b2' });

    await h.handlers.onSellFill(first.tpOrderId, 0.5, 101, 50.5, 5);
    assert.equal(state.cyclesCompleted, 0);
    assert.deepEqual(h.calls.filter(c => c[0] === 'optimizer'), [
      ['optimizer', { entryPrice: 100, fillPrice: 101, closesCycle: false }],
    ]);
    await h.handlers.onSellFill('tp-b2', 0.5, 102, 51, 6);
    assert.equal(state.cyclesCompleted, 1);
    assert.deepEqual(h.calls.filter(c => c[0] === 'optimizer').at(-1), [
      'optimizer', { entryPrice: 100, fillPrice: 102, closesCycle: true },
    ]);
    assert.equal(h.calls.filter(c => c[0] === 'sizeOptimizer').length, 1);
  });

  it('onSellFill for a sell no body owns closes no cycle and grows no capital (live untracked rule)', async () => {
    const h = makeHarness();
    Object.assign(h.getState(), { totalAsset: 2, avgCostBasis: 100, totalCostBasis: 200, cycleBuys: 2 });
    await h.handlers.onSellFill('unknown', 1, 101, 101, 3);
    assert.equal(h.getState().cyclesCompleted, 0);
    assert.equal(h.config.maxUsdcDeployed, 1000);
    assert.ok(!h.events.some(e => e[0] === 'tp_filled'));
    assert.ok(!h.calls.some(c => c[0] === 'reset'));
  });
});
