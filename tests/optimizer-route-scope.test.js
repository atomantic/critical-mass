// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { SimulationRunCoordinator } = require('../src/simulation-run-coordinator');
const { OPTIMIZER_CACHE_VERSION, resolveOptimizerFees } = require('../src/simulation-policy');
const { DEFAULT_FEE_RATE_PER_SIDE } = require('../shared/fee-defaults.mjs');
const config = require('../src/config-utils');

const optimizerPath = require.resolve('../src/optimizer-engine');
const { compareOptimizerResults } = require(optimizerPath);
const pending = [];
require.cache[optimizerPath] = {
  id: optimizerPath,
  filename: optimizerPath,
  loaded: true,
  exports: {
    compareOptimizerResults,
    runOptimizer: (options) => new Promise((resolve, reject) => pending.push({ options, resolve, reject })),
    getTopResults: (results) => results,
  },
};
delete require.cache[require.resolve('../src/routes/backtest-routes')];
const originalGetFundConfig = config.getFundConfig;
let getTestFundConfig = originalGetFundConfig;
config.getFundConfig = (...args) => getTestFundConfig(...args);
const registerBacktestRoutes = require('../src/routes/backtest-routes');
config.getFundConfig = originalGetFundConfig;

const resultFor = (productId, totalValue) => ({
  productId,
  totalCombinations: 1,
  duration: 10,
  bestResult: { params: { intervalType: 'daily', sellMarkupPercent: 2 }, metrics: { totalValue } },
  results: [],
  config: {},
});

describe('optimizer route event scoping', () => {
  it('isolates concurrent runs and resolves fees by exchange and fund', async (t) => {
    t.after(() => { getTestFundConfig = originalGetFundConfig; });
    getTestFundConfig = (exchange, pair) => ({
      ...originalGetFundConfig(exchange, pair),
      ...(exchange === 'coinbase' && pair === 'BTC-USDC' ? { feeRate: 0.0025 } : {}),
      ...(exchange === 'gemini' && pair === 'BTCUSD' ? { feeRate: 0 } : {}),
    });
    pending.length = 0;
    let runHandler;
    const events = [];
    registerBacktestRoutes({
      get: () => {},
      delete: () => {},
      post: (path, handler) => { if (path.endsWith('/optimizer/run')) runHandler = handler; },
    }, {
      io: { emit: (name, payload) => events.push({ name, payload }) },
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp',
    });

    const responses = [];
        // Local: calls runHandler with exchange/pair/run arguments, not a request key.
    const invoke = (exchange, pair, _productId, runId) => runHandler(
      { params: { exchange }, query: { pair }, body: { forceRefresh: true, runId } },
      {
        status(code) { this.statusCode = code; return this; },
        json(body) { responses.push(body); return this; },
      },
    );
    await invoke('coinbase', 'BTC-USDC', 'BTC-USDC', 'client_run_123');
    await invoke('gemini', 'BTCUSD', 'BTCUSD');

    assert.equal(responses.length, 2);
    assert.equal(responses[0].runId, 'client_run_123');
    assert.notEqual(responses[0].runId, responses[1].runId);
    // The coordinator owns the promise lifecycle and schedules the expensive
    // work after the HTTP acknowledgement is sent.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pending[0].options.fees, { feePercent: 0.25, rebatePercent: 0 });
    assert.deepEqual(pending[1].options.fees, { feePercent: 0, rebatePercent: 0 });
    assert.deepEqual(resolveOptimizerFees(), { feePercent: DEFAULT_FEE_RATE_PER_SIDE * 100, rebatePercent: 0 });
    pending[0].options.onProgress({ current: 1, total: 1, percentComplete: 100, latestResult: resultFor('BTC-USDC', 101).bestResult });
    pending[1].options.onProgress({ current: 1, total: 1, percentComplete: 100, latestResult: resultFor('BTCUSD', 202).bestResult });
    pending[0].resolve(resultFor('BTC-USDC', 101));
    pending[1].resolve(resultFor('BTCUSD', 202));
    await new Promise(resolve => setImmediate(resolve));

    for (const event of events) {
      assert.ok(event.payload.runId, `${event.name} must include a run identity`);
      assert.ok(event.payload.exchange, `${event.name} must include an exchange`);
      assert.ok(event.payload.pair, `${event.name} must include a pair`);
    }
    const completed = events.filter(event => event.name === 'optimizer:complete');
    assert.deepStrictEqual(completed.map(event => event.payload.pair).sort(), ['BTC-USDC', 'BTCUSD']);
    assert.deepStrictEqual(completed.map(event => event.payload.bestResult.metrics.totalValue).sort(), [101, 202]);
  });

  it('rejects a body productId that disagrees with the pair-scoped fund', async () => {
    let optimizerHandler;
    let backtestHandler;
    registerBacktestRoutes({
      get: () => {},
      delete: () => {},
      post: (path, handler) => {
        if (path.endsWith('/optimizer/run')) optimizerHandler = handler;
        if (path.endsWith('/backtest/run')) backtestHandler = handler;
      },
    }, {
      io: { emit: () => {} }, readJSON: () => null, writeJSON: () => {}, DATA_DIR: '/tmp',
    });
    const response = () => ({
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    });
    const request = {
      params: { exchange: 'coinbase' },
      query: { pair: 'BTC-USDC' },
      body: { productId: 'ETH-USD', forceRefresh: true },
    };

    const optimizerRes = response();
    await optimizerHandler(request, optimizerRes);
    assert.equal(optimizerRes.statusCode, 400);
    assert.match(optimizerRes.body.error, /selected fund/);

    const backtestRes = response();
    await backtestHandler(request, backtestRes);
    assert.equal(backtestRes.statusCode, 400);
    assert.match(backtestRes.body.error, /selected fund/);
  });

  it('rejects a traversal pair before optimizer work is queued', async () => {
    const pendingBefore = pending.length;
    let optimizerHandler;
    registerBacktestRoutes({
      get: () => {}, delete: () => {},
      post: (path, handler) => { if (path.endsWith('/optimizer/run')) optimizerHandler = handler; },
    }, {
      io: { emit: () => {} }, readJSON: () => null, writeJSON: () => {}, DATA_DIR: '/tmp',
    });
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };

    await optimizerHandler({
      params: { exchange: 'coinbase' }, query: { pair: '../keys' }, body: {},
    }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /invalid pair/i);
    assert.equal(pending.length, pendingBefore);
  });

  it('rejects malformed and duplicate optimizer requests before another job starts', async () => {
    pending.length = 0;
    let optimizerHandler;
    const coordinator = new SimulationRunCoordinator();
    registerBacktestRoutes({
      get: () => {}, delete: () => {},
      post: (path, handler) => { if (path.endsWith('/optimizer/run')) optimizerHandler = handler; },
    }, {
      io: { emit: () => {} }, readJSON: () => null, writeJSON: () => {}, DATA_DIR: '/tmp', simulationCoordinator: coordinator,
    });
    const response = () => ({
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    });
    const request = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

    const malformed = response();
    await optimizerHandler(request({ intervals: ['daily', 'daily'] }), malformed);
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.body.code, 'INVALID_SIMULATION_REQUEST');
    assert.equal(pending.length, 0);

    const started = response();
    await optimizerHandler(request({ intervals: ['daily'], markups: [2], periods: ['30D'] }), started);
    assert.equal(started.body.success, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.length, 1);

    const duplicate = response();
    await optimizerHandler(request({ intervals: ['daily'], markups: [2], periods: ['30D'] }), duplicate);
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.body.code, 'SIMULATION_ALREADY_RUNNING');
    pending[0].resolve(resultFor('BTC-USDC', 101));
    await new Promise(resolve => setImmediate(resolve));
  });

  it('ignores cache entries from the old simulation model or a previous fund rate', async () => {
    let cacheHandler;
    let entry;
    registerBacktestRoutes({
      post: () => {}, delete: () => {},
      get: (path, handler) => { if (path.endsWith('/optimizer/cache')) cacheHandler = handler; },
    }, {
      io: { emit: () => {} },
      readJSON: () => entry,
      writeJSON: () => {}, DATA_DIR: '/tmp',
    });
    const request = { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' } };
    const current = { version: OPTIMIZER_CACHE_VERSION, cached: false, config: resolveOptimizerFees() };
    const read = async (cache) => {
      entry = cache;
      let result;
      await cacheHandler(request, { json(body) { result = body; } });
      return result.cached;
    };
    assert.equal(await read(current), true);
    assert.equal(await read({ ...current, version: undefined }), false);
    assert.equal(await read({ ...current, config: { ...current.config, feePercent: 0.25 } }), false);
  });

  it('reuses a current cache whose unused buy amounts were persisted', async () => {
    pending.length = 0;
    let optimizerHandler;
    registerBacktestRoutes({
      get: () => {}, delete: () => {},
      post: (path, handler) => { if (path.endsWith('/optimizer/run')) optimizerHandler = handler; },
    }, {
      io: { emit: () => {} },
      readJSON: () => ({
        version: OPTIMIZER_CACHE_VERSION,
        cached: false,
        fundSize: 10000,
        productId: 'BTC-USDC',
        config: {
          ...resolveOptimizerFees(),
          intervals: ['daily'], markups: [2], periods: ['30D'],
          buyAmounts: { '5min': 1, '10min': 2, '30min': 10, '1hour': 50, '4hour': 100, daily: 500 },
        },
      }),
      writeJSON: () => {}, DATA_DIR: '/tmp',
    });
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await optimizerHandler({
      params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' },
      body: { intervals: ['daily'], markups: [2], periods: ['30D'], buyAmounts: { daily: 500 } },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.cached, true);
    assert.equal(pending.length, 0);
  });
});

describe('optimizer streaming ranking matches completed ranking', () => {
  const record = (period, annualizedRoi, underCovered) => ({
    params: { intervalType: 'daily', sellMarkupPercent: 2, period, underCovered },
    metrics: { annualizedRoi, totalValue: 10_000 + annualizedRoi },
  });
  const covered = record('30D', 10, false);
  const uncovered = record('1Y', 20, true);
  const improved = record('60D', 15, false);
  const tied = record('90D', 15, false);
  const uncoveredImproved = record('90D', 30, true);
  const uncoveredTied = record('60D', 30, true);

  for (const { name, records, promotions } of [
    { name: 'covered result arrives first', records: [covered, uncovered], promotions: [covered] },
    { name: 'covered result arrives last', records: [uncovered, covered], promotions: [uncovered, covered] },
    { name: 'same coverage improvements and ties', records: [covered, improved, tied, covered], promotions: [covered, improved] },
    { name: 'all under-covered improvements and ties', records: [uncovered, uncoveredImproved, uncoveredTied, uncovered], promotions: [uncovered, uncoveredImproved] },
  ]) {
    it(name, async () => {
      pending.length = 0;
      let runHandler;
      const events = [];
      const writes = [];
      registerBacktestRoutes({
        get: () => {}, delete: () => {},
        post: (path, handler) => { if (path.endsWith('/optimizer/run')) runHandler = handler; },
      }, {
        io: { emit: (name, payload) => events.push({ name, payload }) },
        readJSON: () => null,
        writeJSON: (path, payload) => writes.push(payload),
        DATA_DIR: '/tmp',
      });
      let acknowledgement;
      runHandler({
        params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' },
        body: { forceRefresh: true, runId: 'ranking_run_338' },
      }, {
        json(body) { acknowledgement = body; return this; },
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(pending.length, 1);
      records.forEach((latestResult, index) => pending[0].options.onProgress({
        current: index + 1, total: records.length,
        percentComplete: (index + 1) / records.length * 100, latestResult,
      }));
      const sorted = [...records].sort(compareOptimizerResults);
      const result = { ...resultFor('BTC-USDC', 0), bestResult: sorted[0], results: sorted };
      pending[0].resolve(result);
      await new Promise(resolve => setImmediate(resolve));

      const winners = events.filter(event => event.name === 'optimizer:newBest');
      assert.deepEqual(winners.map(({ payload }) => ({ params: payload.params, metrics: payload.metrics })), promotions);
      const completed = events.filter(event => event.name === 'optimizer:complete');
      assert.equal(completed.length, 1);
      assert.equal(winners.at(-1).payload.params, completed[0].payload.bestResult.params);
      assert.equal(winners.at(-1).payload.metrics, completed[0].payload.bestResult.metrics);
      for (const { name, payload } of events) {
        assert.equal(payload.runId, acknowledgement.runId);
        assert.equal(payload.exchange, 'coinbase');
        assert.equal(payload.pair, 'BTC-USDC');
        if (name !== 'optimizer:complete') assert.equal(payload.requestKey, acknowledgement.requestKey);
      }
      assert.deepEqual(completed[0].payload.topResults, sorted);
      assert.deepEqual(writes, [completed[0].payload]);
    });
  }
});
