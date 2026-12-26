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
const { deferred } = require('./helpers/deferred');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-recovery-pass-test');

// Keep the suite away from the operator's shared fund config.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createPositionSizer } = require('../src/regime/position-sizer');
const { getTierConfig } = require('../src/regime/celestial-hierarchy');
const { loadFundRegimeState } = require('../src/regime/regime-state-store');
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

/** A body already stranded at the 200h EMA, its sell `tp-<id>` resting there. */
const trackedBody = (id, avgPrice, qty) => ({
  ...makeBody(id, avgPrice, qty, `tp-${id}`),
  tpPrice: 56500,
  mergeCount: 0,
  recovery: { source: 'ema200h', targetPrice: 56500, strandedAt: 1, updatedAt: 1 },
});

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

describe('auto-collapse through the real engine locks', () => {
  it('serializes manual edits and rechecks the setting before cancelling a merge leg', async () => {
    const lookupStarted = deferred();
    const releaseLookup = deferred();
    const cancels = [];
    const planet = trackedBody('planet', 51405, 0.1);
    const small = trackedBody('small', 50000, 0.05);
    let lookups = 0;
    const eng = makeRecoveryEngine({
      bodies: [planet, small],
      adapter: {
        getOrder: async () => {
          if (++lookups === 3) {
            lookupStarted.resolve(null);
            await releaseLookup.promise;
          }
          return { filledSize: 0, status: 'OPEN' };
        },
      },
      executor: {
        cancelBodyTpOrder: async (id) => { cancels.push(id); return { cancelled: true }; },
      },
    });
    for (const b of [planet, small]) sizeRestingTp(eng, b);

    const pass = eng._test.runRecoveryPass();
    await lookupStarted.promise;
    let manualEdit;
    try {
      manualEdit = await eng.setBodyTpPercent(small.id, 20);
      eng.updateConfig({ recoveryTargetsEnabled: false });
    } finally {
      releaseLookup.resolve(null);
    }
    const result = await pass;

    assert.equal(manualEdit.success, false);
    assert.match(manualEdit.message, /progress|busy/i);
    assert.equal(result.collapsed, null);
    assert.deepEqual(cancels, []);
    assert.equal(small.tpOrderId, 'tp-small');
    assert.ok('manualTpPct' in small && typeof small.manualTpPct === 'number' && small.manualTpPct > 0, 'turning recovery off hands the sell back unchanged');
  });

  it('a reconcile tick merges a same-source group into its largest body, smallest first', async () => {
    const cancels = [];
    const places = [];
    const planet = trackedBody('planet', 51405, 0.1);
    const small = trackedBody('small', 50000, 0.05);
    const mid = trackedBody('mid', 49675, 0.08);
    const eng = makeRecoveryEngine({
      bodies: [planet, small, mid],
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => { if (orderId) cancels.push([bodyId, orderId]); return { cancelled: true }; },
        placeBodyTpOrder: async (_qty, tpPrice, bodyId) => {
          places.push({ bodyId, tpPrice });
          return { success: true, orderId: `tp-merged-${places.length}` };
        },
      },
    });
    for (const b of [planet, small, mid]) sizeRestingTp(eng, b);

    const events = await captureTradeEvents(() => eng._test.reconcileThenEnsureTp());

    assert.deepEqual(eng._getPositionState().celestialBodies.map((b) => b.id), ['planet']);
    // Merge 1 cancels small and planet; merge 2 cancels mid (planet has no resting TP yet);
    // finally places one combined sell on planet.
    assert.deepEqual(cancels, [['small', 'tp-small'], ['planet', 'tp-planet'], ['mid', 'tp-mid']]);
    assert.deepEqual(places, [{ bodyId: 'planet', tpPrice: 56500 }]);
    assert.equal(planet.tpOrderId, 'tp-merged-1');
    assert.ok(Math.abs(planet.assetQty - 0.23) < 1e-12);
    assert.deepEqual({ ...planet.recovery, updatedAt: 0 }, { source: 'ema200h', targetPrice: 56500, strandedAt: 1, updatedAt: 0 },
      'the recompute settled the pending reshape');
    assert.deepEqual(events.filter((e) => e.type === 'body_auto_collapse').map((e) => e.data), [{
      pair: TEST_PAIR, count: 3, source: 'ema200h', targetBodyId: 'planet', tpPrice: 56500,
    }]);
    const { mergeInProgress, reconcileInProgress } = eng._test.getFlags();
    assert.deepEqual({ mergeInProgress, reconcileInProgress }, { mergeInProgress: false, reconcileInProgress: false }, 'both locks released');
  });

  it('places the combined TP and persists live state when a later merge throws after merge 1 succeeds', async () => {
    const cancels = [];
    const places = [];
    const planet = trackedBody('planet', 51405, 0.1);
    const small = trackedBody('small', 50000, 0.05);
    const mid = trackedBody('mid', 49675, 0.08);
    const eng = makeRecoveryEngine({
      bodies: [planet, small, mid],
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => {
          if (bodyId === 'mid') throw new Error('exchange cancel failed');
          if (orderId) cancels.push([bodyId, orderId]);
          return { cancelled: true };
        },
        placeBodyTpOrder: async (_qty, tpPrice, bodyId) => {
          places.push({ bodyId, tpPrice });
          return { success: true, orderId: `tp-merged-${places.length}` };
        },
      },
    });
    for (const b of [planet, small, mid]) sizeRestingTp(eng, b);

    const result = await eng._test.runRecoveryPass();

    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'planet', mergeIds: ['small'] });
    assert.deepEqual(eng._getPositionState().celestialBodies.map((b) => b.id), ['planet', 'mid']);
    assert.deepEqual(cancels, [['small', 'tp-small'], ['planet', 'tp-planet']]);
    assert.deepEqual(places, [{ bodyId: 'planet', tpPrice: 56500 }]);
    assert.equal(planet.tpOrderId, 'tp-merged-1');
    assert.equal(planet.recovery?.reshapePending, undefined);
    const saved = loadFundRegimeState('coinbase', TEST_PAIR).position.celestialBodies;
    assert.equal(saved.find((b) => b.id === 'planet')?.tpOrderId, 'tp-merged-1');
  });

  it('stops cleanly and still places a sell on the partially merged target when Recovery Targets turns off mid-collapse', async () => {
    const cancels = [];
    const places = [];
    const planet = trackedBody('planet', 51405, 0.1);
    const small = trackedBody('small', 50000, 0.05);
    const mid = trackedBody('mid', 49675, 0.08);
    let midLookups = 0;
    const eng = makeRecoveryEngine({
      bodies: [planet, small, mid],
      adapter: {
        getOrder: async (orderId) => {
          // 1st lookup is the pre-loop batch; 2nd lookup is inside merge 2 after merge 1 completed.
          if (orderId === 'tp-mid' && ++midLookups === 2) {
            eng.updateConfig({ recoveryTargetsEnabled: false });
          }
          return { filledSize: 0, status: 'OPEN' };
        },
      },
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => { if (orderId) cancels.push([bodyId, orderId]); return { cancelled: true }; },
        placeBodyTpOrder: async (_qty, tpPrice, bodyId) => {
          places.push({ bodyId, tpPrice });
          return { success: true, orderId: `tp-merged-${places.length}` };
        },
      },
    });
    for (const b of [planet, small, mid]) sizeRestingTp(eng, b);

    const result = await eng._test.runRecoveryPass();

    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'planet', mergeIds: ['small'] });
    assert.deepEqual(eng._getPositionState().celestialBodies.map((b) => b.id), ['planet', 'mid']);
    assert.deepEqual(cancels, [['small', 'tp-small'], ['planet', 'tp-planet']]);
    assert.equal(places.length, 1);
    assert.equal(places[0].bodyId, 'planet');
    assert.equal(planet.tpOrderId, 'tp-merged-1');
    assert.equal(mid.tpOrderId, 'tp-mid');
  });

  it('stops later merges and still protects the deferred target when a manual TP change lands mid-collapse', async () => {
    const cancels = [];
    const places = [];
    const planet = trackedBody('planet', 51405, 0.1);
    const small = trackedBody('small', 50000, 0.05);
    const mid = trackedBody('mid', 49675, 0.08);
    let midLookups = 0;
    const eng = makeRecoveryEngine({
      bodies: [planet, small, mid],
      adapter: {
        getOrder: async (orderId) => {
          // After merge 1 leaves planet without a TP, a manual TP change affects planet before merge 2 begins.
          if (orderId === 'tp-mid' && ++midLookups === 2) {
            delete planet.recovery;
            Object.assign(planet, { manualTpPct: 5 });
          }
          return { filledSize: 0, status: 'OPEN' };
        },
      },
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => { if (orderId) cancels.push([bodyId, orderId]); return { cancelled: true }; },
        placeBodyTpOrder: async (_qty, tpPrice, bodyId) => {
          places.push({ bodyId, tpPrice });
          return { success: true, orderId: `tp-merged-${places.length}` };
        },
      },
    });
    for (const b of [planet, small, mid]) sizeRestingTp(eng, b);

    const result = await eng._test.runRecoveryPass();

    assert.deepEqual(result.collapsed, { source: 'ema200h', targetId: 'planet', mergeIds: ['small'] });
    assert.deepEqual(eng._getPositionState().celestialBodies.map((b) => b.id), ['planet', 'mid']);
    assert.deepEqual(cancels, [['small', 'tp-small'], ['planet', 'tp-planet']]);
    assert.equal(places.length, 1);
    assert.equal(places[0].bodyId, 'planet');
    assert.equal(planet.tpOrderId, 'tp-merged-1');
    assert.equal(mid.tpOrderId, 'tp-mid');
  });
});

describe('the setting turned off or the engine stopped mid-pass', () => {
  it('a newly stranded sell in flight when the setting turns off ends as a manual target at that sell', async () => {
    const satellite = makeBody('satellite', 49675, 0.1, 'tp-old');
    const eng = makeRecoveryEngine({
      bodies: [satellite],
      executor: {
        placeBodyTpOrder: async () => {
          // The operator saves settings while the POST is in flight.
          eng.updateConfig({ recoveryTargetsEnabled: false });
          return { success: true, orderId: 'tp-new' };
        },
      },
    });
    sizeRestingTp(eng, satellite);

    await eng._test.runRecoveryPass();

    assert.equal(eng._getConfig().recoveryTargetsEnabled, false);
    assert.equal(satellite.tpOrderId, 'tp-new');
    assert.equal(satellite.tpPrice, 56500);
    assert.equal('recovery' in satellite, false, 'no recovery target with the setting off');
    assert.ok(Math.abs(satellite.manualTpPct - (56500 / 49675 - 1) * 100) < 1e-9, `manualTpPct ${satellite.manualTpPct}`);
    assert.equal(eng._test.planBodyTp(satellite).tpPrice, 56500, 'a later re-place keeps the sell where it rests');
  });

  it('turning the setting off mid-pass leaves the later bodies alone', async () => {
    const cancels = [];
    // first is far from its target, so the pass cancels and re-places it;
    // second rests within the step of the 200h EMA, so the pass would adopt it.
    const first = makeBody('first', 49675, 0.1, 'tp-first');
    const second = { ...makeBody('second', 51405, 0.1, 'tp-second'), tpPrice: 56400 };
    const eng = makeRecoveryEngine({
      bodies: [first, second],
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => {
          cancels.push([bodyId, orderId]);
          eng.updateConfig({ recoveryTargetsEnabled: false });
          return { cancelled: true };
        },
      },
    });
    sizeRestingTp(eng, first);
    sizeRestingTp(eng, second);

    const result = await eng._test.runRecoveryPass();

    assert.deepEqual(result.adopted, []);
    assert.deepEqual(cancels, [['first', 'tp-first']]);
    assert.equal(second.tpOrderId, 'tp-second');
    assert.equal('recovery' in second, false);
    assert.equal(Reflect.get(second, 'manualTpPct'), undefined);
    // first's sell was already cancelled: it is re-placed, at markup now that the setting is off.
    assert.ok(first.tpOrderId, 'a cancelled sell is always re-placed');
    assert.match(first.tpOrderId, /^tp-new-/);
    assert.ok(first.tpPrice < 56500, `re-placed at ${first.tpPrice}`);
    assert.equal('recovery' in first, false);
    assert.equal(first.manualTpPct, undefined);
  });

  it('stopping the engine mid-pass cancels nothing more and skips the collapse without a backoff', async () => {
    const cancels = [];
    const places = [];
    let stopOnCancel = true;
    // Two newly stranded bodies to re-place, then a pair ready to collapse.
    const fresh1 = makeBody('fresh1', 49675, 0.1, 'tp-fresh1');
    const fresh2 = makeBody('fresh2', 49675, 0.1, 'tp-fresh2');
    const a = trackedBody('a', 51405, 0.1);
    const b = trackedBody('b', 50000, 0.05);
    const eng = makeRecoveryEngine({
      bodies: [fresh1, fresh2, a, b],
      executor: {
        cancelBodyTpOrder: async (bodyId) => {
          cancels.push(bodyId);
          if (stopOnCancel) eng._test.setRunning(false);
          return { cancelled: true };
        },
        placeBodyTpOrder: async (_qty, tpPrice, bodyId) => {
          places.push([bodyId, tpPrice]);
          return { success: true, orderId: `tp-${bodyId}-${places.length}` };
        },
      },
    });
    for (const body of [fresh1, fresh2, a, b]) sizeRestingTp(eng, body);

    const stopped = await eng._test.runRecoveryPass();

    assert.deepEqual(cancels, ['fresh1'], 'no cancel after the stop');
    assert.deepEqual(places, [['fresh1', 56500]], 'the cancelled sell is still re-placed');
    assert.equal(fresh2.tpOrderId, 'tp-fresh2');
    assert.equal(stopped.collapsed, null);
    assert.equal(eng._getPositionState().celestialBodies.length, 4);

    // Running again: the collapse was skipped, not refused, so it does not back off.
    stopOnCancel = false;
    eng._test.setRunning(true);
    const resumed = await eng._test.runRecoveryPass();
    assert.equal(resumed.collapsed?.targetId, 'a');
    assert.deepEqual(eng._getPositionState().celestialBodies.map((x) => x.id), ['a']);
  });
});
