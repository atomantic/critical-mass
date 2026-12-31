// @ts-check
/**
 * Issue #2516 — dry-run funds must derive P&L/APY from simulated state (not the
 * live fill ledger) and must never write config.json.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { createEngineStatePersistence } = require('../src/regime/regime-state-persistence');
const { createDryRunExecutor } = require('../src/engine/dry-run-executor');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { decomposeReturns, valueHeldPosition } = require('../src/ledger/apy-calculator');
const { getUserConfigFile } = require('../src/config/config-reader');

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };

const makePersistence = ({ isDryRun, positionState, config = {}, executor = {}, ledgerDerived }) => createEngineStatePersistence(/** @type {any} */ ({
  ctx: {
    exchange: 'coinbase', pair: 'BTC-USDC', baseCurrency: 'BTC', fundLabel: 'x', isDryRun, config, logger,
    positionState,
    fillLedger: { getDerivedRealizedPnL: () => ledgerDerived },
    engineLocks: { isBackupFenced: () => false },
    tpPlacementInFlight: new Set(),
    macroRegime: null,
    marketState: {},
    getOrderExecutor: () => executor,
  },
  replacePositionState: noop, createInitialPositionState: () => ({}),
  tpOptimizer: { exportState: () => ({}) }, sizeOptimizer: { exportState: () => ({}) },
  regimeDetector: {}, healthMonitor: {},
  isExtendInFlight: () => false,
  persistEpisodeState: noop, restoreEpisodeState: noop,
}));

const liveLedger = { realizedPnL: 500, realizedAssetPnL: 0.5 };

describe('dry-run realized P&L derivation (#2516)', () => {
  const simulated = { realizedPnL: 12.5, realizedAssetPnL: 0.001 };

  it('reads simulated executor totals, ignoring the live ledger', () => {
    const positionState = /** @type {any} */ ({
      celestialBodies: [{ costBasis: 100 }, { costBasis: 50.5 }],
      celestialState: {},
    });
    const { refreshRealizedFromCyclePairs } = makePersistence({
      isDryRun: true, positionState, executor: { getSimulatedPnL: () => simulated }, ledgerDerived: liveLedger,
    });
    refreshRealizedFromCyclePairs();
    assert.equal(positionState.realizedPnL, 12.5);
    assert.equal(positionState.realizedAssetPnL, 0.001);
    assert.equal('heldAssetCostBasis' in positionState, false);
    assert.equal(valueHeldPosition(positionState, 1).cost, 150.5, 'held cost is the open dry-run bodies');
    assert.deepEqual(positionState.celestialState, {}, 'no realized mirror is written onto celestialState (#2644)');
  });

  it('charges an open dry-run body its cost in APY (it is not treated as pure profit)', () => {
    const positionState = /** @type {any} */ ({ celestialBodies: [{ assetQty: 0.01, costBasis: 1000 }] });
    const { refreshRealizedFromCyclePairs } = makePersistence({
      isDryRun: true, positionState,
      executor: { getSimulatedPnL: () => ({ realizedPnL: 0, realizedAssetPnL: 0 }) },
      ledgerDerived: { realizedPnL: 0, realizedAssetPnL: 0 },
    });
    refreshRealizedFromCyclePairs();
    // Body bought at 100k: at an unchanged price its unrealized return is ~0, not +$1000.
    const { unrealizedReturn } = decomposeReturns(
      { ...positionState, engineStartTime: Date.now() - 2 * 86_400_000 },
      { maxUsdcDeployed: 1000, depositedCapital: 1000 },
      { lastPrice: 100_000 },
    );
    assert.ok(Math.abs(unrealizedReturn) < 1e-6, `flat price => zero unrealized, got ${unrealizedReturn}`);
  });

  it('falls back to totalAsset/totalCostBasis without bodies', () => {
    const positionState = /** @type {any} */ ({ celestialBodies: [], totalAsset: 1, totalCostBasis: 77 });
    const { refreshRealizedFromCyclePairs } = makePersistence({
      isDryRun: true, positionState, executor: { getSimulatedPnL: () => simulated }, ledgerDerived: liveLedger,
    });
    refreshRealizedFromCyclePairs();
    const { unrealizedReturn } = decomposeReturns(
      { ...positionState, engineStartTime: Date.now() - 2 * 86_400_000 },
      { maxUsdcDeployed: 1000, depositedCapital: 1000 },
      { lastPrice: 100 },
    );
    // 1 coin at $100 against $77 cost, plus 0.001 reserves at $100.
    assert.equal(unrealizedReturn, 23.1);
  });

  it('live funds still derive from the ledger', () => {
    const positionState = /** @type {any} */ ({ celestialBodies: [{ costBasis: 1 }] });
    const { refreshRealizedFromCyclePairs } = makePersistence({
      isDryRun: false, positionState, executor: { getSimulatedPnL: () => simulated }, ledgerDerived: liveLedger,
    });
    refreshRealizedFromCyclePairs();
    assert.equal(positionState.realizedPnL, 500);
    assert.equal('heldAssetCostBasis' in positionState, false, 'the ledger open-buy cost does not reach the position (#2642)');
  });
});

describe('dry-run paper config lives in dry-run state (#2516)', () => {
  it('snapshots paper-tuned config and restores it on load', () => {
    const config = { maxUsdcDeployed: 1050, tpMinPercent: 0.4, baseSizeUsdc: 20 };
    const { snapshotDryRunState } = makePersistence({ isDryRun: true, positionState: {}, config, ledgerDerived: liveLedger, executor: { exportState: () => ({}) } });
    const snap = snapshotDryRunState();
    assert.deepEqual(snap.configOverrides, { maxUsdcDeployed: 1050, tpMinPercent: 0.4, baseSizeUsdc: 20 });
  });
});

describe('dry-run body TP: fees once, holdback from body qty (#2516)', () => {
  const config = { entryOffsetBps: 0, orderStaleMs: 60_000, holdbackRatio: 0.5, maxOpenOrders: 100, feeRate: 0.001 };

  it('prorates the body fee-inclusive cost to the TP size and holds back body.assetQty - sellQty', async () => {
    const exec = createDryRunExecutor('coinbase', { ...config }, { lastPrice: 0, regime: 'NEUTRAL' }, {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);
    // Merged body: avgPrice already includes fees (costBasis / assetQty).
    const bodyQty = 0.02;
    const bodyCost = 2002; // fee-inclusive
    const avgPrice = bodyCost / bodyQty;
    const sellQty = 0.0125; // tier holdbackScale kept 0.0075, not config.holdbackRatio * qty
    const tp = await exec.placeBodyTpOrder(sellQty, 110_000, 'b1', avgPrice, { bodyAssetQty: bodyQty, bodyCostBasis: bodyCost });
    const info = exec._test.getBodyByTpOrderId(/** @type {string} */ (tp.orderId));
    assert.ok(Math.abs(info.costBasis - bodyCost * (sellQty / bodyQty)) < 1e-9, 'no second entry fee on merged avgPrice');

    exec.checkTpFills(110_000);
    const filled = exec.getFilledOrders().find((o) => o.isBody);
    assert.ok(filled);
    assert.ok(Math.abs(filled.holdbackAsset - 0.0075) < 1e-9);
    assert.ok(Math.abs(exec.getSimulatedPnL().realizedAssetPnL - 0.0075) < 1e-9);
    // The filled TP pays back the whole body cost, like the live booking
    // (issue #3052): 0.0125 × 110000 × (1 − 0.001) − 2002.
    assert.ok(Math.abs(exec.getSimulatedPnL().realizedPnL - (1375 * 0.999 - bodyCost)) < 1e-6,
      `cash gained, got ${exec.getSimulatedPnL().realizedPnL}`);
  });
});

describe('dry-run never writes config.json (#2516)', () => {
  it('TP and size optimizer adjustments only change in-memory config', () => {
    const file = getUserConfigFile();
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const engine = createRegimeEngine('coinbase', 'ZZZ-USDC', { dryRun: true, productId: 'ZZZ-USDC' }, {});
    try {
      engine._test.handleTpAdjustment({ tpMinPercent: 0.7, tpMaxPercent: 1.4, holdbackRatio: 0.4, reason: 'test' });
      engine._test.handleSizeAdjustment({ baseSizeUsdc: 33, maxUsdcDeployed: 999, reason: 'test' });
      const cfg = engine._getConfig();
      assert.equal(cfg.tpMinPercent, 0.7);
      assert.equal(cfg.holdbackRatio, 0.4);
      assert.equal(cfg.maxUsdcDeployed, 999);
      const after = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      assert.equal(after, before, 'config.json must be untouched by dry-run optimizers');
    } finally {
      engine._test.clearTimers();
    }
  });
});
