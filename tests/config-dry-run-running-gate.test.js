// @ts-check
/**
 * PUT /api/:exchange/config refuses a Dry Run change while the fund is flagged
 * running (#2638), starting or stopping (#3675). The engine picks its paper or
 * live executor when it starts, so the mode may only change while the fund is
 * stopped. The refusal comes before any write: the config file stays
 * byte-identical. A running flag refuses without an engine request; a start or
 * stop in flight is the engine's answer.
 *
 * Real files in a private directory under the test wrapper's temp root; no
 * engine, exchange or live configuration is used.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pathsModule = require('../src/config/paths');
const fundPaths = require('../src/config/fund-paths');
const { invalidateConfigCache } = require('../src/config/config-utils');
const { CONFIG_FORMAT_KEY, CONFIG_FORMAT_VERSION } = require('../src/config/config-schema');
const { saveRegimeRunningFlag, shouldAutoResumeRegime } = require('../src/shared-utils');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS, IPC_ERROR_CODE } = require('../src/ipc/ipc-protocol');
const {
  createInitialRegimePositionState, createInitialRegimeState, saveFundRegimeState, loadFundRegimeState,
} = require('../src/regime/regime-state-store');
const dryRunState = require('../src/engine/dry-run-state');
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
    ['a Dry Run change with other settings', { dryRun: false, regime: { baseSizeUsdc: 25 } }],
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

  // The gateway route against the real engine-side handler, as the two processes
  // run it, minus the socket.
  const connectEngine = (deps = {}) => {
    const handlers = new Map();
    const regimeEngines = new Map();
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      regimeEngines,
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}/${pair}`,
      fundLabel: (exchange, pair) => `${exchange}/${pair}`,
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      isStartInFlight: () => false,
      ...deps,
    });
    app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (channel, payload, exchange, pair) => {
            calls.push([channel, payload]);
            return handlers.get(channel)(payload, exchange, pair);
          },
        },
      },
    });
    return regimeEngines;
  };

  for (const registered of [false, true]) {
    for (const [label, body] of [
      ['a Dry Run change', { dryRun: false }],
      ['a Dry Run change with other settings', { dryRun: false, regime: { baseSizeUsdc: 25 } }],
      ['a Dry Run change with a capital change', { dryRun: false, regime: { depositedCapital: 900 } }],
    ]) {
      it(`answers 409 to ${label} during a start ${registered ? 'after' : 'before'} the engine is registered, writing nothing (#3675)`, async () => {
        const regimeEngines = connectEngine({ isStartInFlight: () => true });
        if (registered) {
          regimeEngines.set(`coinbase/${REGIME_PAIR}`, { isDryRun: true, updateConfig: () => assert.fail('nothing may apply') });
        }
        const before = fs.readFileSync(configFile);

        const res = await put(REGIME_PAIR, body);

        assert.equal(res.statusCode, 409, JSON.stringify(res.body));
        assert.deepEqual(res.body, { success: false, error: DRY_RUN_ERROR });
        assert.ok(fs.readFileSync(configFile).equals(before), 'the config file must not change');
        assert.deepEqual(calls, [[IPC_CHANNELS.REGIME_UPDATE_CONFIG, { dryRun: false }]]);
      });
    }
  }

  it('answers 409 with the stopping message while a stop is in flight, writing nothing (#3675)', async () => {
    connectEngine({ isStopInFlight: () => true });
    const before = fs.readFileSync(configFile);

    const res = await put(REGIME_PAIR, { dryRun: false });

    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /Regime engine is stopping/);
    assert.ok(fs.readFileSync(configFile).equals(before), 'the config file must not change');
  });

  it('saves a Dry Run change on a stopped fund through the engine handler', async () => {
    connectEngine();

    const res = await put(REGIME_PAIR, { dryRun: false });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(stored()[REGIME_PAIR].dryRun, false);
  });

  it('puts capital sent with a Dry Run change into the newly selected mode', async () => {
    const position = () => ({ ...createInitialRegimePositionState(), depositedCapital: 500, originalCapital: 500 });
    saveFundRegimeState('coinbase', REGIME_PAIR, { position: position(), regime: createInitialRegimeState() });
    dryRunState.forceSave('coinbase', {
      isDryRun: true, position: position(),
      executor: { pendingOrders: [], filledOrders: [], simulatedTotalBought: 0, simulatedTotalSold: 0, orderIdCounter: 1 },
    }, REGIME_PAIR);
    connectEngine();

    const res = await put(REGIME_PAIR, { dryRun: false, regime: { depositedCapital: 900 } });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(stored()[REGIME_PAIR].dryRun, false);
    assert.equal(loadFundRegimeState('coinbase', REGIME_PAIR).position.depositedCapital, 900);
    assert.equal(dryRunState.peekState('coinbase', REGIME_PAIR).position.depositedCapital, 500);
  });

  const failingEngine = (code) => {
    app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: async () => { throw Object.assign(new Error('no answer'), { code }); } } },
    });
  };

  it('still saves a Dry Run change when the engine is unreachable', async () => {
    failingEngine(IPC_ERROR_CODE.TRANSPORT);

    const res = await put(REGIME_PAIR, { dryRun: false });

    assert.equal(res.statusCode, 503, JSON.stringify(res.body));
    assert.equal(res.body.persisted, true);
    assert.equal(stored()[REGIME_PAIR].dryRun, false);
  });

  for (const code of [IPC_ERROR_CODE.TIMEOUT, IPC_ERROR_CODE.HANDLER]) {
    it(`writes no Dry Run change when the engine is up but fails with ${code} (#3675)`, async () => {
      failingEngine(code);
      const before = fs.readFileSync(configFile);

      const res = await put(REGIME_PAIR, { dryRun: false });

      assert.equal(res.statusCode, 503, JSON.stringify(res.body));
      assert.equal(res.body.persisted, false);
      assert.equal(res.body.error, 'Nothing was saved because the engine did not confirm the change: no answer');
      assert.ok(fs.readFileSync(configFile).equals(before), 'the config file must not change');
    });
  }

  it('gives the engine\'s own reason when a backup, restore or boot refuses the request, writing nothing (#3675)', async () => {
    app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: {
        coinbase: { request: async () => ({ success: false, statusCode: 503, error: 'Engine is paused for a backup' }) },
      },
    });
    const before = fs.readFileSync(configFile);

    const res = await put(REGIME_PAIR, { dryRun: false });

    assert.equal(res.statusCode, 503, JSON.stringify(res.body));
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.error, 'Nothing was saved because the engine did not confirm the change: Engine is paused for a backup');
    assert.ok(fs.readFileSync(configFile).equals(before), 'the config file must not change');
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
