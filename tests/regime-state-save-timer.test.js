// @ts-check
// The periodic state save of each running fund is phase-staggered (#3632), and
// a live shutdown save is forced past the unchanged-payload skip.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/wallet-backed-dry-run');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-state-save-timer');

const configUtils = require('../src/config/config-utils');
const oldUpdate = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = /** @type {any} */ (() => {});
const feed = require('../src/websocket-feed');
const oldFeed = feed.createWebSocketFeed;
feed.createWebSocketFeed = /** @type {any} */ (() => ({ connect: () => {}, disconnect: () => {} }));

// Observe both save paths. Installed before the engine modules capture them.
/** @type {{pair: string, force?: boolean}[]} */
let saves = [];
const regimeStateStore = require('../src/regime/regime-state-store');
const oldSaveLive = regimeStateStore.saveFundRegimeState;
regimeStateStore.saveFundRegimeState = (exchange, pair, bundle, options) => {
  saves.push({ pair, force: options?.force });
  oldSaveLive(exchange, pair, bundle, options);
};
const dryRunState = require('../src/engine/dry-run-state');
const oldSaveDry = dryRunState.saveState;
dryRunState.saveState = (exchange, state, pair) => {
  saves.push({ pair: String(pair) });
  oldSaveDry(exchange, state, pair);
};

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { computeFlushStaggerMs } = require('../src/storage/chart-data-buffer');
const { fundKey } = require('../src/shared-utils');
const { LIVE_STATE_SAVE_INTERVAL_MS, DRY_RUN_STATE_SAVE_INTERVAL_MS } = require('../src/timing-constants');

/** @type {any[]} */
const engines = [];
after(async () => {
  for (const eng of engines) { await eng.stop(); eng._test.clearTimers(); }
  configUtils.updateRegimeConfig = oldUpdate;
  feed.createWebSocketFeed = oldFeed;
  regimeStateStore.saveFundRegimeState = oldSaveLive;
  dryRunState.saveState = oldSaveDry;
  isolated.cleanup();
});

const makeEngine = (pair, dryRun) => {
  const eng = createRegimeEngine('coinbase', pair, { dryRun, productId: 'BTC-USDC' }, {});
  engines.push(eng);
  eng._test.setAdapter({
    getProductIncrements: async () => null, loadCredentials: () => ({}),
    getCandles: async () => [], getCurrentPrice: async () => 100,
    getAccountBalance: async () => ({ available: 0, hold: 0 }),
    getOpenOrders: async () => [], getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    getOrderFills: async () => [],
  });
  return eng;
};

for (const [mode, dryRun, intervalMs] of /** @type {const} */ ([
  ['live', false, LIVE_STATE_SAVE_INTERVAL_MS],
  ['dry-run', true, DRY_RUN_STATE_SAVE_INTERVAL_MS],
])) {
  describe(`${mode} state save timer (#3632)`, () => {
    const delayFor = (pair) => computeFlushStaggerMs(fundKey('coinbase', pair), intervalMs);
    const timerSaves = (pair) => saves.filter(s => s.pair === pair).length;

    it('first fires at the fund\'s own phase, then once per interval, and not after stop', async (t) => {
      const pair = `__timer_${mode}__`;
      const delay = delayFor(pair);
      assert.notEqual(delay, delayFor(`${pair}2`), 'sibling funds get different phases');
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
      const eng = makeEngine(pair, dryRun);
      assert.equal((await eng.start()).success, true);
      saves = [];

      t.mock.timers.tick(delay - 1);
      assert.equal(timerSaves(pair), 0);
      t.mock.timers.tick(1);
      assert.equal(timerSaves(pair), 1, 'first save at the stagger phase');
      t.mock.timers.tick(intervalMs - 1);
      assert.equal(timerSaves(pair), 1);
      t.mock.timers.tick(1);
      assert.equal(timerSaves(pair), 2, 'then once per interval');

      saves = [];
      await eng.stop();
      if (!dryRun) assert.deepEqual(saves, [{ pair, force: true }], 'the shutdown save is forced');
      saves = [];
      t.mock.timers.tick(intervalMs * 3);
      assert.equal(timerSaves(pair), 0);
    });

    it('a stop before the first save leaves no timer behind', async (t) => {
      const pair = `__early_${mode}__`;
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
      const eng = makeEngine(pair, dryRun);
      assert.equal((await eng.start()).success, true);
      await eng.stop();
      saves = [];
      t.mock.timers.tick(intervalMs * 3);
      assert.equal(timerSaves(pair), 0);
    });
  });
}
