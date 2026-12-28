// @ts-check
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-engine-status');
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { DEFAULT_FEE_RATE_PER_SIDE } = require('../shared/fee-defaults.mjs');
const { buildStoppedRegimeStatus } = require('../src/regime/regime-status');
const dryRunState = require('../src/engine/dry-run-state');

const engines = [];
const makeEngine = (dryRun = false) => {
  const engine = createRegimeEngine('coinbase', `__status-${engines.length}__`, {
    productId: 'BTC-USDC', dryRun,
  });
  engines.push(engine);
  return engine;
};

after(() => {
  for (const engine of engines) engine._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

describe('engine status projection', () => {
  for (const [label, buildFor] of Object.entries({
    running: (position) => {
      const engine = makeEngine();
      Object.assign(engine._getPositionState(), position);
      return { status: engine.getStatus(), source: engine._getPositionState() };
    },
    stopped: (position) => {
      const saved = { position, regime: null };
      const status = buildStoppedRegimeStatus('coinbase', 'BTC-USDC', {
        dryRun: false, regimeState: saved, config: { productId: 'BTC-USDC' },
        fillLedger: { getDerivedRealizedPnL: () => ({ realizedPnL: 0, realizedAssetPnL: 0 }) },
      });
      return { status, source: saved.position };
    },
    'dry-run': (position) => {
      dryRunState.forceSave('coinbase', { isDryRun: true, position, executor: null }, 'BTC-USDC');
      const status = buildStoppedRegimeStatus('coinbase', 'BTC-USDC', { dryRun: true, config: { productId: 'BTC-USDC' } });
      return { status, source: dryRunState.peekState('coinbase', 'BTC-USDC').position };
    },
  })) {
    it(`keeps a ${label} fund's status small however many buys a body holds (#3448)`, () => {
      const sizes = [10, 1000].map((buys) => {
        const body = {
          id: 'body-1', tier: 'moon', tpOrderId: 'tp-1', tpPrice: 110, assetQty: 1, costBasis: 100, avgPrice: 100,
          assetOnOrder: 0.9, sourceOrderIds: Array.from({ length: buys }, (_, i) => `buy-${i}`),
          buyOrders: Array.from({ length: buys }, (_, i) => ({ orderId: `buy-${i}`, price: 100, assetQty: 1 / buys, sizeUsdc: 100 / buys, filledAt: i })),
        };
        const { status, source } = buildFor({ celestialBodies: [body], completedMergeTps: [{ orderId: 'old-tp' }] });
        assert.equal('celestialBodies' in status.position, false);
        assert.equal('completedMergeTps' in status.position, false);
        assert.equal(status.celestial.bodies[0].buyOrderCount, buys);
        assert.equal(source.celestialBodies[0].buyOrders.length, buys, 'building status does not change the source state');
        assert.equal(source.completedMergeTps.length, 1);
        return JSON.stringify(status).length;
      });
      assert.ok(Math.max(...sizes) < 20_000, `status sizes ${sizes}`);
      assert.ok(Math.abs(sizes[1] - sizes[0]) < 100, `status sizes ${sizes}`);
    });
  }

  it('reports the held cycle mode when it differs from the configured mode (#2714)', () => {
    const engine = makeEngine();
    const position = engine._getPositionState();
    const config = engine._getConfig();

    position.totalAsset = 1;
    config.entryMode = 'ladder';
    assert.equal(engine.getStatus().entryMode, 'reactive');

    position.ladderActive = true;
    config.entryMode = 'reactive';
    assert.equal(engine.getStatus().entryMode, 'ladder');
  });

  it('values the held position at the snapshot price after a fill between ticks (#2642)', () => {
    const engine = makeEngine();
    const position = engine._getPositionState();
    engine._test.setOrderExecutor({
      capabilities: { liveReconciliation: true },
      getPendingOrdersList: () => [],
      getPendingCounts: () => ({ total: 0 }),
      getEffectiveStaleMs: () => 0,
    });
    engine._getMarketState().lastPrice = 70;
    // The last tick valued 3 coins / $160 at $70; a sell then left 2 coins / $110.
    position.unrealizedPnL = 50;
    position.celestialBodies = [{ id: 'b1', tier: 'MOON', assetQty: 2, costBasis: 110, avgPrice: 55 }];
    position.totalAsset = 2;
    position.totalCostBasis = 110;
    const status = engine.getStatus();
    assert.equal(status.position.unrealizedPnL, 30);
  });

  it('enriches live body TPs and retains each untracked persisted TP once', () => {
    const engine = makeEngine();
    const position = engine._getPositionState();
    const body = {
      id: 'body-1', tier: 'MOON', tpOrderId: 'tp-1', assetQty: 2,
      costBasis: 200, avgPrice: 100, tpPrice: 110, assetOnOrder: 1.9,
    };
    position.celestialBodies = [body, { ...body, id: 'body-2', tpOrderId: 'tp-2' }];
    const orders = [
      { orderId: 'entry-1', type: 'entry', price: 90, staleMs: 0, status: 'open' },
      { orderId: 'tp-1', type: 'take_profit', price: 110, size: 1.9, status: 'open' },
    ];
    engine._test.setOrderExecutor({
      capabilities: { liveReconciliation: true },
      getPendingOrdersList: () => orders,
      getPendingCounts: () => ({ entries: 1, total: 2 }),
      getEffectiveStaleMs: () => 1234,
    });

    const status = engine.getStatus();
    assert.equal('celestialBodies' in status.position, false);
    assert.equal(position.celestialBodies.length, 2, 'the engine position keeps its bodies');
    assert.strictEqual(status.market, engine._getMarketState());
    assert.strictEqual(status.pendingOrders[0], orders[0]);
    assert.deepEqual(status.pendingOrders.map(order => order.orderId), ['entry-1', 'tp-1', 'tp-2']);
    const tp = status.pendingOrders[1];
    assert.equal(tp.type, 'body_tp');
    assert.equal(tp.tpPercent, '10.00');
    assert.equal(tp.bodyId, body.id);
    assert.equal(tp.bodyCostBasis, 200);
    assert.equal(tp.bodyBtcQty, 2);
    assert.equal(tp.estCostBasis, 190);
    assert.equal(tp.estSellFee, 209 * DEFAULT_FEE_RATE_PER_SIDE);
    assert.equal(tp.estPnl, 209 - tp.estSellFee - body.costBasis);
    assert.ok(Math.abs(tp.estHoldback - 0.1) < 1e-10);
    assert.equal(status.celestial.expectedGainAtTarget, tp.estPnl + status.pendingOrders[2].estPnl);
    assert.equal(orders[1].type, 'take_profit', 'enrichment must not mutate executor orders');
    assert.equal(status.pendingEntryStaleMs, 0);
    assert.equal(status.effectiveStaleMs, 1234);
    assert.equal(status.isRunning, false, 'an existing stopped engine retains pending TP reporting');
  });

  it('reads replacement executors, runtime flags and updated configuration after refreshing accounting', () => {
    const engine = makeEngine();
    const position = engine._getPositionState();
    engine.getFillLedger().getDerivedRealizedPnL = () => ({
      realizedPnL: 42, realizedAssetPnL: 0.25,
    });
    const installExecutor = staleMs => engine._test.setOrderExecutor({
      capabilities: { liveReconciliation: true },
      getPendingOrdersList: () => {
        assert.equal(position.realizedPnL, 42, 'accounting refresh precedes status assembly');
        return [{ orderId: 'entry', type: 'entry', staleMs }];
      },
      getPendingCounts: () => ({ entries: 1, total: 1 }),
      getEffectiveStaleMs: () => staleMs,
    });
    delete engine._getConfig().feeRate;
    installExecutor(123);
    assert.equal(engine.getStatus().config.feeRatePerSide, DEFAULT_FEE_RATE_PER_SIDE);
    assert.equal(engine.getStatus().effectiveStaleMs, 123);

    installExecutor(456);
    engine._test.setRunning(true);
    Object.assign(engine._getConfig(), { feeRate: 0, ladderAutoSwitch: true, ladderAutoSwitchVolMult: 2 });
    Object.assign(engine._getMarketState(), { volBaseline: 1, realizedVol: 3 });
    const status = engine.getStatus();
    assert.equal(status.isRunning, true);
    assert.equal(status.effectiveStaleMs, 456);
    assert.equal(status.pendingEntryStaleMs, 456);
    assert.equal(status.config.feeRatePerSide, 0);
    assert.equal(status.entryMode, 'ladder');
    assert.equal(status.autoSwitch.volExpansion, 3);
    assert.equal(status.position.realizedAssetPnL, 0.25);
    assert.equal('heldAssetCostBasis' in status.position, false);
  });

  it('uses dry-run orders for stale timing while preserving the separate simulated payload', () => {
    const engine = makeEngine(true);
    const body = { id: 'paper', tier: 'moon', tpOrderId: 'paper-tp', assetQty: 2, costBasis: 200, avgPrice: 100 };
    engine._getPositionState().celestialBodies = [body];
    const entry = { orderId: 'sim-entry', type: 'entry', staleMs: 987 };
    const tp = { orderId: body.tpOrderId, type: 'body_tp', price: 150, size: 1.5, status: 'open' };
    const dryRun = { pendingOrders: [entry, tp] };
    engine._getConfig().feeRate = 0;
    engine._getConfig().orderStaleMs = 654;
    engine._test.setOrderExecutor({
      capabilities: { liveReconciliation: false },
      getPendingOrdersList: () => { throw new Error('live order lookup in dry-run'); },
      getDryRunState: () => dryRun,
      getPendingCounts: () => ({ entries: 1, total: 1 }),
    });
    const status = engine.getStatus();
    assert.equal(status.isDryRun, true);
    assert.strictEqual(status.dryRun.pendingOrders[0], entry);
    const simulated = status.dryRun.pendingOrders[1];
    assert.equal(simulated.estPnl, 25);
    assert.equal(simulated.estCostBasis, 150);
    assert.equal(simulated.estSellFee, 0);
    assert.equal(simulated.estHoldback, 0.5);
    assert.equal(status.celestial.expectedGainAtTarget, simulated.estPnl);
    assert.equal('estPnl' in tp, false);
    assert.deepEqual(status.pendingOrders, []);
    assert.deepEqual(status.placementIntents, []);
    assert.equal(status.pendingEntryStaleMs, 987);
    assert.equal(status.effectiveStaleMs, 654);
  });

  it('status macro carries the recovery levels', () => {
    const engine = makeEngine();
    const levels = { ema200h: 1, ema20d: 2, ema50d: 3, asOf: 4 };
    engine._test.setMacroRegime({
      getState: () => ({}),
      getRecoveryLevels: () => levels,
    });
    assert.deepEqual(engine.getStatus().macro.recoveryLevels, levels);
    engine._test.setMacroRegime(null);
  });

  it('reports the aggressiveness controller at top level, null while macro is off', () => {
    const engine = makeEngine();
    assert.equal(engine.getStatus().aggressiveness, null);
    engine._getConfig().macroEnabled = true;
    engine._test.setMacroRegime({
      getState: () => ({}), getRecoveryLevels: () => null, getDailyCandles: () => [],
    });
    assert.equal(Object.hasOwn(engine.getStatus().macro, 'autoAggressiveness'), false, 'the retired Auto multiplier is gone');
    const status = engine.getStatus().aggressiveness;
    assert.equal(status.active, true);
    assert.equal(status.inactiveReason, null);
    assert.equal(status.recommendation, null, 'nothing is recommended before the first macro update');
    assert.deepEqual(status.pacing, { enabled: false, multiplier: 1, ladderShare: 1 });
    assert.equal(status.advisory, null);
    engine._test.setMacroRegime(null);
    engine._getConfig().macroEnabled = false;
  });
});
