// @ts-check
//
// Issue #3169: resetting a paper fund must return it to its saved settings with
// APY tracking running, not keep the capital and tuning the old run grew.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-dry-run-reset');

const feedModule = require('../src/websocket-feed');
const oldFeed = feedModule.createWebSocketFeed;
feedModule.createWebSocketFeed = /** @type {any} */ (() => ({ connect: () => {}, disconnect: () => {} }));

// Lets a test drop a key from the saved config the reset reads. Installed
// before the engine modules capture getRegimeConfig.
const configUtils = require('../src/config/config-utils');
const realGetRegimeConfig = configUtils.getRegimeConfig;
/** @type {string[]} */
let dropFromSaved = [];
configUtils.getRegimeConfig = (exchange, pair) => {
  const config = /** @type {Record<string, any>} */ ({ ...realGetRegimeConfig(exchange, pair) });
  for (const key of dropFromSaved) delete config[key];
  return /** @type {any} */ (config);
};
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { getRegimeConfig } = require('../src/config/config-utils');
const { PRESET_KEYS, DEFAULT_AGGRESSIVENESS_PRESETS } = require('../src/config/regime-preset-contract');
const dryRunState = require('../src/engine/dry-run-state');

const PAIR = 'RESET-USD';
const engines = [];
after(() => {
  configUtils.getRegimeConfig = realGetRegimeConfig;
  for (const eng of engines) eng._test.clearTimers();
  feedModule.createWebSocketFeed = oldFeed;
  isolated.cleanup();
});
const makeEngine = (dryRun) => {
  const eng = createRegimeEngine('coinbase', PAIR, { dryRun, productId: PAIR }, {});
  engines.push(eng);
  eng._test.setAdapter({
    loadCredentials: () => ({}),
    getProductIncrements: async () => null,
    getCandles: async () => { throw new Error('offline (test)'); },
  });
  return eng;
};
const TUNED = {
  maxUsdcDeployed: 12345, tpMinPercent: 3.3, tpMaxPercent: 9.9, holdbackRatio: 0.77,
  baseSizeUsdc: 321, maxCycleBuys: 77, depositedCapital: 4321,
};
const pick = (config) => Object.fromEntries(Object.keys(TUNED).map(key => [key, config[key]]));

describe('resetDryRun (issue #3169)', () => {
  it('restores the saved config, clears both optimizers and restarts APY tracking', () => {
    const saved = pick(getRegimeConfig('coinbase', PAIR));
    const eng = makeEngine(true);
    const config = eng._getConfig();
    Object.assign(config, TUNED, { tpAutoManaged: true, sizeAutoManaged: true });
    const pos = eng._getPositionState();
    Object.assign(pos, { engineStartTime: 1000, depositedCapital: 4321, cyclesCompleted: 9 });
    eng.flushForBackup();
    const before = /** @type {any} */ (dryRunState.loadState('coinbase', PAIR));
    assert.equal(before.configOverrides.maxUsdcDeployed, 12345);

    const resetAt = Date.now();
    assert.equal(eng.resetDryRun(), true);

    assert.deepEqual(pick(config), saved);
    assert.ok(Number(pos.engineStartTime) >= resetAt, 'APY tracking starts at the reset');
    assert.equal(pos.initialCapital, saved.maxUsdcDeployed);
    assert.equal(pos.cyclesCompleted, 0);
    assert.equal(dryRunState.loadState('coinbase', PAIR), null);

    // What the next save writes, and so what a restart restores.
    eng.flushForBackup();
    const next = /** @type {any} */ (dryRunState.loadState('coinbase', PAIR));
    assert.equal(next.configOverrides.maxUsdcDeployed, saved.maxUsdcDeployed);
    assert.equal(next.configOverrides.tpMinPercent, saved.tpMinPercent);
  });

  it('drops optimizer history, and a restart keeps the reset', async () => {
    const saved = pick(getRegimeConfig('coinbase', PAIR));
    const first = makeEngine(true);
    Object.assign(first._getConfig(), TUNED);
    first.flushForBackup();
    const state = /** @type {any} */ (dryRunState.loadState('coinbase', PAIR));
    state.tpOptimizer.volSamples = [{ impliedTpPct: 2, timestamp: 1 }];
    state.sizeOptimizer.recentCycles = [{ stepsUsed: 4, completedAt: 1, availableBalance: 10 }];
    dryRunState.forceSave('coinbase', state, PAIR);

    const eng = makeEngine(true);
    assert.equal((await eng.start()).success, true);
    assert.equal(eng._getConfig().tpMinPercent, TUNED.tpMinPercent, 'the paper tuning was restored');
    eng.flushForBackup();
    assert.equal(/** @type {any} */ (dryRunState.loadState('coinbase', PAIR)).sizeOptimizer.recentCycles.length, 1);
    eng.resetDryRun();
    await eng.stop();

    const after = /** @type {any} */ (dryRunState.loadState('coinbase', PAIR));
    assert.deepEqual(after.tpOptimizer.volSamples, []);
    assert.deepEqual(after.sizeOptimizer.recentCycles, []);
    const restarted = makeEngine(true);
    await restarted.start();
    assert.deepEqual(pick(restarted._getConfig()), saved);
    await restarted.stop();
  });

  it('returns the aggressiveness level and every preset value to the saved config', () => {
    const eng = makeEngine(true);
    const config = eng._getConfig();
    Object.assign(config, DEFAULT_AGGRESSIVENESS_PRESETS.maximum, { aggressiveness: 'maximum' });
    dropFromSaved = ['mergeProximityScale'];
    try {
      assert.equal(eng.resetDryRun(), true);
    } finally {
      dropFromSaved = [];
    }
    const saved = getRegimeConfig('coinbase', PAIR);
    assert.equal(config.aggressiveness, saved.aggressiveness);
    for (const key of PRESET_KEYS.filter(k => k !== 'mergeProximityScale')) assert.equal(config[key], saved[key], key);
    assert.equal(Object.hasOwn(config, 'mergeProximityScale'), false, 'a value absent from the saved config becomes absent');
  });

  it('refuses a live fund and changes nothing', () => {
    const eng = makeEngine(false);
    const config = eng._getConfig();
    Object.assign(config, TUNED);
    Object.assign(eng._getPositionState(), { engineStartTime: 1000, cyclesCompleted: 9 });
    const position = structuredClone(eng._getPositionState());
    assert.equal(eng.resetDryRun(), false);
    assert.deepEqual(pick(config), TUNED);
    assert.deepEqual(eng._getPositionState(), position);
  });
});
