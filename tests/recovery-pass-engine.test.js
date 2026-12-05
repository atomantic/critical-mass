// @ts-check
//
// Integration tests for the recovery pass's engine wiring (Recovery Targets,
// spec §5.10): the live reconcile tick runs the pass right after its TP safety
// net, through the real engine closures with mock exchange deps. The harness
// is the #196 one from tests/merge-fill-concurrency.test.js.
//
// Disk safety: the engine runs on a throwaway pair in a disposable data root,
// deleted in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-recovery-pass-test');

// Keep the suite away from the operator's shared fund config.
const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

const { createRegimeEngine } = require('../src/regime-engine');
const { createPositionSizer } = require('../src/position-sizer');
const { getTierConfig } = require('../src/celestial-hierarchy');
const { loadFundRegimeState } = require('../src/regime-state-store');
const { tradeEvents } = require('../src/trade-events');

const TEST_PAIR = '__test_recovery_pass__';
const LEVELS = { ema200h: 56500, ema20d: 58700, ema50d: 66400, asOf: 1 };

// Every engine the suite builds, so their background TTL timers can be cleared.
const engines = [];

after(() => {
  for (const eng of engines) eng._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

/** Mock exchange adapter; getOrder reports no partial fills by default. */
const makeAdapter = (over = {}) => ({
  getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
  getOrderFills: async () => [],
  getPositions: async () => [],
  ...over,
});

/** Mock order executor; cancels/places succeed by default. */
let tpCounter = 0;
const makeExecutor = (over = {}) => ({
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: `tp-new-${++tpCounter}` }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  getPendingCounts: () => ({ total: 0 }),
  isLadderOrder: () => false,
  getOrderPlacedAt: () => null,
  ...over,
});

/** A celestial body whose resting TP (when given) sits at avg × 1.01. */
const makeBody = (id, avgPrice, qty, tpOrderId = null) => ({
  id,
  tier: 'ASTEROID',
  assetQty: qty,
  costBasis: qty * avgPrice,
  avgPrice,
  tpPrice: tpOrderId ? avgPrice * 1.01 : 0,
  tpOrderId,
  assetOnOrder: 0,
  buyOrders: [{ orderId: `buy-${id}` }],
  sourceOrderIds: [],
});

/**
 * Build a running engine with mock deps and the given bodies.
 * @param {{ bodies?: Array, adapter?: Object, executor?: Object }} [opts]
 */
const makeEngine = ({ bodies = [], adapter, executor } = {}) => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter(makeAdapter(adapter || {}));
  eng._test.setOrderExecutor(makeExecutor(executor || {}));
  const pos = eng._getPositionState();
  pos.celestialBodies = bodies;
  pos.totalAsset = bodies.reduce((s, b) => s + b.assetQty, 0);
  engines.push(eng);
  return eng;
};

/**
 * The macro methods the engine calls in these tests, at the null-macro
 * defaults, plus the recovery levels.
 */
const fakeMacro = () => ({
  getRecoveryLevels: () => LEVELS,
  getMultipliers: () => ({ sizeMult: 1, tpMult: 1, offsetMult: 1 }),
  getState: () => null,
  stop: () => {},
  updateConfig: () => {},
});

/**
 * A running engine with Recovery Targets on, the fake macro and a price of
 * 44000, more than 10% under the test bodies' cost.
 * @param {{ bodies?: Array, adapter?: Object, executor?: Object }} [opts]
 */
const makeRecoveryEngine = (opts) => {
  const eng = makeEngine(opts);
  const config = eng._getConfig();
  config.macroEnabled = true;
  config.recoveryTargetsEnabled = true;
  eng._test.setMacroRegime(fakeMacro());
  eng._getMarketState().lastPrice = 44000;
  return eng;
};

/**
 * Size a body's resting TP as the reconcile pass expects, so that pass leaves
 * the order alone and only the recovery pass can move it.
 */
const sizeRestingTp = (eng, body) => {
  body.assetOnOrder = createPositionSizer('coinbase', eng._getConfig())
    .calculateTakeProfitSize(body.assetQty, body.avgPrice, body.tpPrice, getTierConfig(body.tier).holdbackScale).sellQty;
};

/**
 * The planet body: 0.1 BTC at 51405, resting TP at avg × 1.01. At 0.1 BTC its
 * floor is 51933.49, under the 200h EMA. (At 0.01 BTC, the 1-satoshi holdback
 * floor would lift it to 56689.95, above the 200h EMA.)
 */
const strandedPlanet = () => makeBody('planet', 51405, 0.1, 'tp-old');

/** Collect the trade events `run` emits. */
const captureTradeEvents = async (run) => {
  const events = [];
  const listener = (event) => events.push(event);
  tradeEvents.on('trade', listener);
  try {
    await run();
  } finally {
    tradeEvents.removeListener('trade', listener);
  }
  return events;
};

describe('recovery pass engine wiring', () => {
  it('the reconcile tick runs the recovery pass after the TP safety net', async () => {
    const cancels = [];
    const places = [];
    const planet = strandedPlanet();
    // Not stranded (44000 is within 10% of 45000): the safety net gives it a markup sell.
    const bare = makeBody('bare', 45000, 0.01);
    const eng = makeRecoveryEngine({
      bodies: [planet, bare],
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => { cancels.push([bodyId, orderId]); return { cancelled: true }; },
        placeBodyTpOrder: async (_qty, tpPrice, bodyId) => {
          places.push({ bodyId, tpPrice });
          return { success: true, orderId: `tp-new-${bodyId}` };
        },
      },
    });
    sizeRestingTp(eng, planet);

    const events = await captureTradeEvents(() => eng._test.reconcileThenEnsureTp());

    assert.deepEqual(cancels, [['planet', 'tp-old']]);
    assert.deepEqual(places.map((p) => p.bodyId), ['bare', 'planet'], 'the safety net places first, then the pass');
    assert.equal(places[1].tpPrice, 56500);
    assert.equal(planet.recovery.source, 'ema200h');
    assert.equal(planet.tpOrderId, 'tp-new-planet');
    assert.deepEqual(events.filter((e) => e.type === 'body_recovery_target').map((e) => e.data), [{
      pair: TEST_PAIR, bodyId: 'planet', tier: 'ASTEROID', source: 'ema200h', fromPrice: 51405 * 1.01, toPrice: 56500, kind: 'retarget',
    }]);
  });

  it('skips the pass after a failed metrics candle fetch, until one succeeds', async () => {
    let candlesFail = true;
    const planet = strandedPlanet();
    const eng = makeRecoveryEngine({
      bodies: [planet],
      adapter: { getCandles: async () => { if (candlesFail) throw new Error('candles offline'); return []; } },
    });

    await eng._test.updateMetrics();
    assert.equal((await eng._test.runRecoveryPass()).skipped, 'metrics-fetch-failed');
    assert.equal(planet.tpOrderId, 'tp-old');

    candlesFail = false;
    await eng._test.updateMetrics();
    assert.deepEqual((await eng._test.runRecoveryPass()).retargeted, ['planet']);

    eng._test.setLastMetricsFetchFailed(true);
    assert.equal((await eng._test.runRecoveryPass()).skipped, 'metrics-fetch-failed');
  });

  it('stranded state survives a save and reload', async () => {
    const planet = strandedPlanet();
    const recovery = { source: 'ema200h', targetPrice: 56500, strandedAt: 1_000, updatedAt: 2_000 };
    planet.recovery = structuredClone(recovery);
    const eng = makeRecoveryEngine({ bodies: [planet] });

    assert.equal(eng._test.saveLiveStateGuarded('test'), true);
    delete planet.recovery;

    // The state loadLiveState restores bodies from at start.
    const saved = loadFundRegimeState('coinbase', TEST_PAIR).position.celestialBodies;
    assert.deepEqual(saved.find((b) => b.id === 'planet').recovery, recovery);
  });

  it('turning the setting off hands stranded bodies to the operator at their resting price', async () => {
    const cancels = [];
    const planet = strandedPlanet();
    planet.tpPrice = 56500;
    planet.recovery = { source: 'ema200h', targetPrice: 56500, strandedAt: 1, updatedAt: 1 };
    const eng = makeRecoveryEngine({
      bodies: [planet],
      executor: { cancelBodyTpOrder: async (bodyId, orderId) => { cancels.push([bodyId, orderId]); return { cancelled: true }; } },
    });

    eng.updateConfig({ recoveryTargetsEnabled: false });

    assert.ok(Math.abs(planet.manualTpPct - (56500 / 51405 - 1) * 100) < 1e-9);
    assert.equal('recovery' in planet, false);
    assert.deepEqual(cancels, []);
    assert.equal(planet.tpOrderId, 'tp-old', 'the resting sell is untouched');
  });
});
