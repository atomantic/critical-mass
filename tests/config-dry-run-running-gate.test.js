// @ts-check
/**
 * PUT /api/:exchange/config refuses a Dry Run change while the fund is flagged
 * running (#2638). The engine picks its paper or live executor when it starts,
 * so the mode may only change while the fund is stopped. The refusal comes
 * before any write: the config file stays byte-identical and no engine request
 * is sent.
 *
 * Real files in a private directory under the test wrapper's temp root; no
 * engine, exchange or live configuration is used.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pathsModule = require('../src/paths');
const fundPaths = require('../src/fund-paths');
const { invalidateConfigCache } = require('../src/config-utils');
const { CONFIG_FORMAT_KEY, CONFIG_FORMAT_VERSION } = require('../src/config-schema');
const { saveRegimeRunningFlag, shouldAutoResumeRegime } = require('../src/shared-utils');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { createFakeApp, invoke } = require('./helpers/route-harness');

const REGIME_PAIR = 'BTC-USDC';
const DCA_PAIR = 'ETH-USDC';
const CONFIG = {
  global: { schedulerInterval: 30000 },
  exchanges: {
    coinbase: {
      pairs: {
        [REGIME_PAIR]: { productId: 'BTC-USDC', enabled: true, dryRun: true, regime: { enabled: true, baseSizeUsdc: 50 } },
        // A Simple DCA fund: no regime block, so nothing ever writes its regime running flag.
        [DCA_PAIR]: { productId: 'ETH-USDC', enabled: true, dryRun: true, totalAllocation: 500 },
      },
    },
  },
};
const DRY_RUN_ERROR = 'Stop the fund before changing Dry Run. The mode is chosen when the engine starts.';

describe('Dry Run changes only while the fund is stopped (#2638)', () => {
  const originalDataDir = pathsModule.DATA_DIR;
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  /** @type {string} */
  let root;
  /** @type {string} */
  let configFile;
  /** @type {unknown[][]} */
  let calls;
  /** @type {ReturnType<typeof createFakeApp>} */
  let app;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-dry-run-gate-'));
    pathsModule.DATA_DIR = root;
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(root, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ [CONFIG_FORMAT_KEY]: CONFIG_FORMAT_VERSION, ...CONFIG }, null, 2));
    invalidateConfigCache();
    calls = [];
    app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: async (...args) => { calls.push(args); return { success: true, applied: true }; } } },
      parseTSV: () => [], calculateCostBasis: () => ({}), getNextTradeInfo: () => ({}),
    });
  });

  afterEach(() => {
    pathsModule.DATA_DIR = originalDataDir;
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    invalidateConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const put = (pair, body) => invoke(app, 'PUT /api/:exchange/config', {
    params: { exchange: 'coinbase' }, query: { pair }, body,
  });
  const stored = () => JSON.parse(fs.readFileSync(configFile, 'utf8')).exchanges.coinbase.pairs;
  const markRunning = (pair) => {
    saveRegimeRunningFlag('coinbase', pair, true);
    assert.equal(shouldAutoResumeRegime('coinbase', pair), true, 'precondition: the running flag is under the temp data dir');
  };

  for (const [label, body] of [
    ['a Dry Run change', { dryRun: false }],
    ['a Dry Run change with other settings', { dryRun: false, enabled: false, regime: { baseSizeUsdc: 25 } }],
  ]) {
    it(`answers 409 to ${label} on a running fund and leaves the config file byte-identical`, async () => {
      markRunning(REGIME_PAIR);
      const before = fs.readFileSync(configFile);

      const res = await put(REGIME_PAIR, body);

      assert.equal(res.statusCode, 409, JSON.stringify(res.body));
      assert.deepEqual(res.body, { success: false, error: DRY_RUN_ERROR });
      assert.ok(fs.readFileSync(configFile).equals(before), 'the config file must not change');
      assert.deepEqual(calls, [], 'no engine request is sent');
    });
  }

  it('accepts the same Dry Run value on a running fund', async () => {
    markRunning(REGIME_PAIR);

    const res = await put(REGIME_PAIR, { dryRun: true, regime: { baseSizeUsdc: 25 } });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.applied, true);
    assert.equal(stored()[REGIME_PAIR].regime.baseSizeUsdc, 25);
    assert.equal(stored()[REGIME_PAIR].dryRun, true);
  });

  it('saves a Dry Run change on a stopped fund and reports it applied', async () => {
    const res = await put(REGIME_PAIR, { dryRun: false });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { success: true, persisted: true, applied: true, config: res.body.config });
    assert.equal(res.body.config.dryRun, false);
    assert.equal(stored()[REGIME_PAIR].dryRun, false);
  });

  it('never blocks a Simple DCA fund, which has no regime running flag', async () => {
    markRunning(REGIME_PAIR); // another fund running on the same exchange does not matter
    assert.equal(shouldAutoResumeRegime('coinbase', DCA_PAIR), false);

    const res = await put(DCA_PAIR, { dryRun: false });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.applied, true);
    assert.equal(stored()[DCA_PAIR].dryRun, false);
  });
});
