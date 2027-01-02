// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// issue #2576 — the legacy single take-profit is retired. Every load path drops
// activeTpOrderId/lastTpPrice; a saved core position becomes a body that keeps
// the old order as its own tpOrderId, so a resting legacy TP is never orphaned.

const regimeStateStorePath = require.resolve('../../../src/regime/regime-state-store');
const fundPaths = require('../../../src/config/fund-paths');
const configUtils = require('../../../src/config/config-utils');
const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;

/** @type {string|null} */
let tmpDir = null;

const freshModule = () => {
  delete require.cache[regimeStateStorePath];
  return require('../../../src/regime/regime-state-store');
};

const writeState = (st, position) => {
  const file = st.getRegimeStateFile('cb', 'BTC-USD');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ position, regime: {} }));
};

const corePosition = () => ({
  totalAsset: 0.02, totalCostBasis: 1000, avgCostBasis: 50000, assetOnOrder: 0.018,
  activeTpOrderId: 'legacy-core-tp', lastTpPrice: 51000, lastEntryTime: 1700000000000,
  cyclesCompleted: 4, celestialBodies: [],
});

describe('legacy take-profit retirement on load (#2576)', () => {
  beforeEach(/** @param {import('node:test').TestContext} t */ (t) => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'regime-state-legacy-tp-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(/** @type {string} */ (tmpDir), exchange);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    t.mock.method(configUtils, 'getRegimeConfig', () => ({ maxUsdcDeployed: 10000 }));
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
    delete require.cache[regimeStateStorePath];
  });

  for (const [label, load] of /** @type {const} */ ([
    ['loadRegimeState', (st) => st.loadRegimeState('cb', 'BTC-USD')],
    ['loadRegimeStateSafe', (st) => st.loadRegimeStateSafe('cb', 'BTC-USD').state],
    ['loadFundRegimeStateReadOnly', (st) => st.loadFundRegimeStateReadOnly('cb', 'BTC-USD')],
  ])) {
    it(`${label}: a saved core TP becomes the migrated body's own tpOrderId`, () => {
      const st = freshModule();
      writeState(st, corePosition());
      const { position } = load(st);
      assert.equal(position.celestialBodies.length, 1);
      const [body] = position.celestialBodies;
      assert.equal(body.tpOrderId, 'legacy-core-tp', 'the resting order stays owned, so it is neither orphaned nor sold twice');
      assert.equal(body.tpPrice, 51000);
      assert.equal(body.assetQty, 0.02);
      assert.equal(body.costBasis, 1000);
      assert.equal('activeTpOrderId' in position, false);
      assert.equal('lastTpPrice' in position, false);
    });
  }

  it('drops the pointer when bodies already exist, leaving each body\'s own TP', () => {
    const st = freshModule();
    writeState(st, {
      ...corePosition(),
      celestialBodies: [{ id: 'b1', tier: 'asteroid', assetQty: 0.02, costBasis: 1000, avgPrice: 50000, tpOrderId: 'legacy-core-tp', tpPrice: 51000, assetOnOrder: 0.018 }],
    });
    const { position } = st.loadRegimeState('cb', 'BTC-USD');
    assert.deepEqual(position.celestialBodies.map(b => b.tpOrderId), ['legacy-core-tp']);
    assert.equal('activeTpOrderId' in position, false);
    assert.equal('lastTpPrice' in position, false);
  });

  it('a fresh position carries no legacy TP fields', () => {
    const st = freshModule();
    const position = st.createInitialRegimePositionState();
    assert.equal('activeTpOrderId' in position, false);
    assert.equal('lastTpPrice' in position, false);
  });
});
