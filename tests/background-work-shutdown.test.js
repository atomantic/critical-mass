// @ts-check
/**
 * Accepted optimizer runs answer their HTTP
 * request early, so the gateway shutdown drain must own them independently of
 * the socket. These tests use the production route modules and shutdown
 * coordinator with a deferred synthetic optimizer and an
 * injected exit; no real provider, exchange or process manager is contacted.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { SimulationRunCoordinator } = require('../src/simulation-run-coordinator');
const { createGatewayShutdown } = require('../src/gateway-shutdown');

const optimizerPath = require.resolve('../src/optimizer-engine');
const { compareOptimizerResults } = require(optimizerPath);
const pendingOptimizers = [];
require.cache[optimizerPath] = {
  id: optimizerPath,
  filename: optimizerPath,
  loaded: true,
  exports: {
    compareOptimizerResults,
    runOptimizer: () => new Promise((resolve, reject) => pendingOptimizers.push({ resolve, reject })),
    getTopResults: (results) => results,
  },
};
const registerBacktestRoutes = require('../src/routes/backtest-routes');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const makeGateway = (timeoutMs = 30_000) => {
  /** @type {string[]} */
  const calls = [];
  const gateway = createGatewayShutdown({
    cancelSchedules: () => {},
    stopProducers: () => {},
    stopNotifier: () => {},
    disconnectIPC: () => {},
    closeListeners: () => { calls.push('listeners'); },
    log: () => {},
    exit: (code) => calls.push(`exit:${code}`),
    timeoutMs,
  });
  return { gateway, calls };
};

describe('optimizer runs are owned by the gateway shutdown drain', () => {
  const resultFor = (totalValue) => ({
    productId: 'BTC-USDC',
    totalCombinations: 1,
    duration: 10,
    bestResult: { params: { intervalType: 'daily', sellMarkupPercent: 2 }, metrics: { totalValue } },
    results: [],
    config: {},
  });

  const setup = ({ timeoutMs } = {}) => {
    pendingOptimizers.length = 0;
    const { gateway, calls } = makeGateway(timeoutMs);
    const record = (entry) => calls.push(entry);
    let optimizerHandler;
    registerBacktestRoutes({
      get: () => {},
      delete: () => {},
      post: (route, handler) => { if (route.endsWith('/optimizer/run')) optimizerHandler = handler; },
    }, {
      io: { emit: (name) => { if (name === 'optimizer:complete' || name === 'optimizer:error') record(name); } },
      readJSON: () => null,
      writeJSON: () => record('cache-write'),
      DATA_DIR: '/tmp',
      simulationCoordinator: new SimulationRunCoordinator(),
      trackBackgroundWork: gateway.track,
    });
    const start = async () => {
      const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await optimizerHandler({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body: { forceRefresh: true } }, res);
      return res;
    };
    return { gateway, calls, start };
  };

  it('publishes cache and completion before listener closure and successful exit', async () => {
    const { gateway, calls, start } = setup();
    const response = await start();
    assert.equal(response.body.streaming, true);
    await settle();
    assert.equal(pendingOptimizers.length, 1);

    const shutdown = gateway.shutdown('SIGTERM');
    assert.equal(gateway.shutdown('SIGINT'), shutdown);
    await settle();
    await settle();
    assert.deepEqual(calls, [], 'no cache write, listener closure or exit while the job is unfinished');

    pendingOptimizers[0].resolve(resultFor(101));
    assert.equal(await shutdown, 0);
    assert.deepEqual(calls, ['cache-write', 'optimizer:complete', 'listeners', 'exit:0']);
  });

  it('settles the owner on failure and still emits the existing error event', async () => {
    const { gateway, calls, start } = setup();
    await start();
    await settle();

    const shutdown = gateway.shutdown('SIGTERM');
    pendingOptimizers[0].reject(new Error('simulation failed'));
    assert.equal(await shutdown, 0);
    assert.deepEqual(calls, ['optimizer:error', 'listeners', 'exit:0']);
  });

  it('exits nonzero at the deadline when the job never finishes', async () => {
    const { gateway, calls, start } = setup({ timeoutMs: 50 });
    await start();
    await settle();

    assert.equal(await gateway.shutdown('SIGTERM'), 1);
    assert.deepEqual(calls, ['exit:1']);
    pendingOptimizers[0].resolve(resultFor(101));
    await settle();
  });
});
