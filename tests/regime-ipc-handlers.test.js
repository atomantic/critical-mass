const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const {
  loadPlacementIntents, markPlacementIntentUnresolved, recordPlacementIntent,
} = require('../src/placement-intent-storage');
const { parseFillsQuery } = require('../src/transactions-regime-query');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');

const EXCHANGE = 'cryptocom';
const PAIR = 'CRO_USD';
const fund = { exchange: EXCHANGE, pair: PAIR };
const fundKey = (exchange, pair) => `${exchange}/${pair}`;
const notRunning = { success: false, error: 'Regime engine not running' };
const notDryRun = { success: false, error: 'Not in dry-run mode' };

const register = (deps = {}, engine) => {
  const handlers = new Map();
  registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
    resolvePair: (exchange, pair) => {
      assert.equal(exchange, EXCHANGE);
      return pair.toUpperCase();
    },
    fundKey,
    regimeEngines: engine ? new Map([[fundKey(EXCHANGE, PAIR), engine]]) : new Map(),
    ...deps,
  });
  return (channel, payload = {}) => {
    const handler = handlers.get(channel);
    assert.ok(handler, `${channel} must be registered`);
    return handler(payload, EXCHANGE, 'cro_usd');
  };
};

const argsOf = (fn) => fn.mock.calls.map((call) => call.arguments);

describe('placement intent reconciliation IPC', () => {
  const channel = IPC_CHANNELS.REGIME_RECONCILE_PLACEMENT_INTENT;
  const discard = { intentId: 'intent-1', action: 'discard' };
  const isStartInFlight = () => false;

  it('validates direct IPC payloads before resolving the fund', async () => {
    const call = register({ resolvePair: () => assert.fail('invalid payload must not resolve a fund') });
    for (const intentId of [undefined, 123, '  \t']) {
      assert.deepEqual(await call(channel, { ...discard, intentId }), {
        success: false, statusCode: 400, error: 'intentId is required',
      });
    }
    assert.deepEqual(await call(channel, { ...discard, action: 'remove' }), {
      success: false, statusCode: 400, error: "action must be 'adopt' or 'discard'",
    });
  });

  it('discards just the selected blocking intent from a stopped fund on disk', async () => {
    const unresolved = recordPlacementIntent(fund);
    markPlacementIntentUnresolved(EXCHANGE, PAIR, unresolved.id);
    const dispatching = recordPlacementIntent(fund);
    const warn = mock.fn();
    const logger = mock.fn(() => ({ warn }));
    const call = register({ isStartInFlight, logger });

    // The stopped engine may still have a dispatch in flight. Leave it intact.
    const pending = await call(channel, { ...discard, intentId: dispatching.id });
    assert.equal(pending.statusCode, 404);
    assert.deepEqual(loadPlacementIntents(EXCHANGE, PAIR).map(intent => intent.id), [unresolved.id, dispatching.id]);

    assert.deepEqual(await call(channel, { ...discard, intentId: ` ${unresolved.id} ` }), {
      success: true, ...fund, message: 'Discarded the placement intent; placements resume when the engine starts',
    });
    assert.deepEqual(loadPlacementIntents(EXCHANGE, PAIR).map(intent => intent.id), [dispatching.id]);
    assert.deepEqual(argsOf(logger), [[EXCHANGE, PAIR]]);
    assert.equal(warn.mock.callCount(), 1);

    const missing = await call(channel, { ...discard, intentId: unresolved.id });
    assert.equal(missing.success, false);
    assert.equal(missing.statusCode, 404);
  });

  it('keeps adoption exclusive to the running engine', async () => {
    const call = register({
      describePlacementIntents: () => assert.fail('stopped adoption must not read placement intents'),
    });
    assert.deepEqual(await call(channel, { ...discard, action: 'adopt' }), notRunning);
  });

  it('blocks discard throughout startup, including after engine registration', async () => {
    const engine = { reconcilePlacementIntent: () => assert.fail('startup owns placement reconciliation') };
    for (const startingEngine of [undefined, engine]) {
      const startup = mock.fn(() => true);
      const call = register({
        isStartInFlight: startup,
        describePlacementIntents: () => assert.fail('discard must not read placement intents during startup'),
        resolvePlacementIntent: () => assert.fail('discard must not remove placement intents during startup'),
      }, startingEngine);

      const result = await call(channel, discard);
      assert.equal(result.success, false);
      assert.equal(result.statusCode, 409);
      assert.match(result.error, /starting/);
      assert.deepEqual(argsOf(startup), [[EXCHANGE, PAIR]]);
    }
  });

  it('delegates reconciliation to a running engine with the normalized ID', async () => {
    const reconcilePlacementIntent = mock.fn(async () => ({ success: true }));
    const status = { running: true };
    const call = register({ isStartInFlight }, { reconcilePlacementIntent, getStatus: () => status });

    assert.deepEqual(await call(channel, { ...discard, intentId: ' intent-1 ' }), { success: true, ...fund, status });
    assert.deepEqual(argsOf(reconcilePlacementIntent), [['intent-1', 'discard']]);
  });
});

describe('regime open-orders IPC', () => {
  const channel = IPC_CHANNELS.REGIME_OPEN_ORDERS;
  const position = { activeTpOrderId: 'saved-tp' };

  it('uses the running engine pending orders, including partial fills', async () => {
    const orders = [{ orderId: 'running-tp', filledSize: 0.25 }];
    const getStatus = mock.fn(() => ({ pendingOrders: orders }));
    const call = register({
      getMarketDataService: () => assert.fail('running fund must not consult the stopped market service'),
      loadRegimeStateSafe: () => assert.fail('running fund must not read persisted state'),
    }, { getStatus });

    assert.deepEqual(await call(channel), { running: true, orders });
    assert.deepEqual(argsOf(getStatus), [[]]);
  });

  it('returns stopped market-service orders without looking up the saved TP', async () => {
    const orders = [{ orderId: 'market-tp' }];
    const getOpenOrders = mock.fn(() => orders);
    const getMarketDataService = mock.fn(() => ({ getOpenOrders }));
    const loadRegimeStateSafe = mock.fn(() => ({ state: { position } }));
    const call = register({
      getMarketDataService,
      loadRegimeStateSafe,
      getAdapter: () => assert.fail('market-service orders must short-circuit the exchange lookup'),
    });

    assert.deepEqual(await call(channel), { running: false, orders, ...fund });
    assert.deepEqual(argsOf(getMarketDataService), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(loadRegimeStateSafe), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(getOpenOrders), [[]]);
  });

  const savedOrder = { orderId: 'saved-tp' };
  for (const [name, lookup, reply] of [
    ['returns the saved TP found on the exchange', { ok: true, order: savedOrder },
      { running: false, orders: [savedOrder], ...fund }],
    ['returns no orders for a missing saved TP', { ok: true, order: null },
      { running: false, orders: [], ...fund }],
    ['reports an exchange lookup outage as 503', { ok: false, error: 'Exchange lookup timed out' },
      { running: false, success: false, error: 'Exchange lookup timed out', statusCode: 503 }],
  ]) {
    it(name, async () => {
      const adapter = {};
      const fundLogger = {};
      const getAdapter = mock.fn(() => adapter);
      const logger = mock.fn(() => fundLogger);
      const lookupStoppedFundTpOrder = mock.fn(async () => lookup);
      const call = register({
        getMarketDataService: () => ({ getOpenOrders: () => [] }),
        loadRegimeStateSafe: () => ({ state: { position } }),
        getAdapter,
        logger,
        lookupStoppedFundTpOrder,
      });

      assert.deepEqual(await call(channel), reply);
      assert.deepEqual(argsOf(getAdapter), [[EXCHANGE]]);
      assert.deepEqual(argsOf(logger), [[EXCHANGE, PAIR]]);
      assert.deepEqual(argsOf(lookupStoppedFundTpOrder), [[{ adapter, position, ...fund, logger: fundLogger }]]);
    });
  }

  it('returns a saved-state corruption error before inspecting stopped orders', async () => {
    const error = 'Saved regime state is corrupt; repair it before restarting';
    const loadRegimeStateSafe = mock.fn(() => ({ state: null, error }));
    const call = register({
      loadRegimeStateSafe,
      getMarketDataService: () => ({
        getOpenOrders: () => assert.fail('corrupt state must be surfaced before reading orders'),
      }),
      getAdapter: () => assert.fail('corrupt state must not reach an exchange lookup'),
    });

    assert.deepEqual(await call(channel), { running: false, success: false, error });
    assert.deepEqual(argsOf(loadRegimeStateSafe), [[EXCHANGE, PAIR]]);
  });
});

describe('regime reopen IPC', () => {
  const channel = IPC_CHANNELS.REGIME_REOPEN;
  const LIFECYCLE = { ACTIVE: 'active', CLOSED: 'closed' };
  const makeSaved = (lifecycle = LIFECYCLE.CLOSED) => ({
    position: { lifecycle, lifecycleReason: 'operator closed' },
    regime: {},
    tpOptimizer: {},
    sizeOptimizer: {},
  });

  it('reopens a saved dry-run fund and emits its configured mode', async () => {
    const saved = makeSaved();
    const emitted = mock.fn();
    const persisted = mock.fn();
    const call = register({
      LIFECYCLE,
      loadFundRegimeState: () => saved,
      saveFundRegimeState: persisted,
      getFundConfig: () => ({ dryRun: true }),
      ioProxy: { emit: emitted },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });

    assert.deepEqual(await call(channel), { success: true, exchange: EXCHANGE, pair: PAIR, lifecycle: 'active' });
    assert.equal(saved.position.lifecycle, 'active');
    assert.equal(saved.position.lifecycleReason, null);
    assert.equal(argsOf(persisted).length, 1);
    assert.deepEqual(argsOf(emitted), [['regime:reopened', { exchange: EXCHANGE, pair: PAIR, isDryRun: true }]]);
  });

  it('emits false for a configured live fund', async () => {
    const emitted = mock.fn();
    const call = register({
      LIFECYCLE,
      loadFundRegimeState: () => makeSaved(),
      saveFundRegimeState: () => {},
      getFundConfig: () => ({ dryRun: false }),
      ioProxy: { emit: emitted },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });
    await call(channel);
    assert.deepEqual(argsOf(emitted)[0][1], { exchange: EXCHANGE, pair: PAIR, isDryRun: false });
  });

  it('refuses to reopen while running, without saved position, or when not closed', async () => {
    const runningCall = register({ LIFECYCLE, loadFundRegimeState: () => assert.fail('must not load') }, {});
    assert.equal((await runningCall(channel)).success, false);

    const missingCall = register({ LIFECYCLE, loadFundRegimeState: () => ({}) });
    assert.deepEqual(await missingCall(channel), { success: false, error: 'No saved regime state found' });

    const activeCall = register({ LIFECYCLE, loadFundRegimeState: () => makeSaved(LIFECYCLE.ACTIVE) });
    assert.match((await activeCall(channel)).error, /Fund is not closed/);
  });
});

describe('regime operator IPC', () => {
  const status = { isRunning: true };
  const mergedBody = { id: 'body-merged' };
  const finalBody = { id: 'body-final' };
  const replacementStatus = { isRunning: true, pendingOrders: [{ orderId: 'replacement-tp' }] };
  const updated = { success: true, message: 'TP updated' };
  const cases = [
    {
      channel: IPC_CHANNELS.REGIME_PAUSE, method: 'pause', payload: { reason: 'Operator review' },
      args: ['Operator review'], reply: { success: true, paused: true, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_PAUSE, method: 'pause', payload: {},
      args: ['Manual pause via API'], reply: { success: true, paused: true, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_RESUME, method: 'resume', payload: {},
      args: [], reply: { success: true, resumed: true, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_CLOSE, method: 'close', payload: { reason: 'Drain fund' },
      args: ['Drain fund'], result: { success: true, lifecycle: 'draining' },
      reply: { success: true, lifecycle: 'draining', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_FORCE_REGIME, method: 'forceRegime',
      payload: { regime: 'HARVEST', reason: 'Operator review' },
      args: ['HARVEST', 'Operator review'], reply: { success: true, regime: 'HARVEST', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_FORCE_REGIME, method: 'forceRegime', payload: { regime: 'HARVEST' },
      args: ['HARVEST', 'Forced via API'], reply: { success: true, regime: 'HARVEST', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_PREVIEW_LADDER, method: 'previewLadder', payload: {},
      args: [], result: { success: true, preview: { levelCount: 1, levels: [{ price: 0.1 }] } },
      reply: { success: true, preview: { levelCount: 1, levels: [{ price: 0.1 }] }, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_REBUILD_LADDER, method: 'rebuildLadder', payload: {},
      args: [], result: { success: true, message: 'Ladder rebuilt' },
      reply: { success: true, message: 'Ladder rebuilt', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_CANCEL_LADDER, method: 'cancelLadder', payload: {},
      args: [], result: { success: true, message: 'Ladder cancelled' },
      reply: { success: true, message: 'Ladder cancelled', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_RESET_CYCLE, method: 'resetCycleBuys', payload: {},
      args: [], result: { success: true, message: 'Cycle reset', status: replacementStatus },
      reply: { success: true, message: 'Cycle reset', status: replacementStatus },
    },
    {
      channel: IPC_CHANNELS.REGIME_RESET_CYCLE, method: 'resetCycleBuys', payload: {},
      args: [], result: { success: false, message: 'Cycle has no buys' },
      reply: { success: false, message: 'Cycle has no buys', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_RESUME_DRAWDOWN, method: 'forceResumeDrawdown', payload: {},
      args: [], result: { success: false, message: 'Drawdown still active' },
      reply: { success: false, message: 'Drawdown still active', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_ROLLUP_ALL, method: 'rollupAllBodies', payload: {},
      args: [], result: { success: true, message: 'Bodies merged', mergedCount: 3, finalBody },
      reply: { success: true, message: 'Bodies merged', mergedCount: 3, finalBody, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_ROLLUP_BODY, method: 'manualMergeBody', payload: { bodyId: 'body-1' },
      args: ['body-1'], result: { success: true, message: 'Body merged', mergedBody },
      reply: { success: true, message: 'Body merged', mergedBody, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_SET_BODY_TP, method: 'setBodyTpPercent', payload: { bodyId: 'body-1', tpPct: 2.5 },
      args: ['body-1', 2.5], result: updated, reply: { ...updated, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_SET_BODY_TP_PRICE, method: 'setBodyTpPrice', payload: { bodyId: 'body-1', limitPrice: 120 },
      args: ['body-1', 120], result: { ...updated, status: replacementStatus },
      reply: { ...updated, status: replacementStatus },
    },
  ];

  for (const { channel, method, payload, args, result, reply } of cases) {
    it(`${channel} delegates to ${method} with ${args.join(', ') || result?.message || 'no arguments'}`, async () => {
      const action = mock.fn(
        ['pause', 'resume', 'close', 'forceRegime', 'forceResumeDrawdown'].includes(method) ? () => result : async () => result,
      );
      const getStatus = mock.fn(() => status);
      const call = register({}, { [method]: action, getStatus });
      assert.deepEqual(await call(channel, payload), { ...fund, ...reply });
      assert.deepEqual(argsOf(action), [args]);
      assert.deepEqual(argsOf(getStatus), result?.status ? [] : [[]]);
    });
  }

  for (const channel of new Set(cases.map((entry) => entry.channel))) {
    it(`${channel} refuses a stopped fund`, async () => {
      assert.deepEqual(await register()(channel), notRunning);
    });
  }
});

describe('regime query IPC', () => {
  it('combines regime settings with fund-level dryRun and productId', async () => {
    const getRegimeConfig = mock.fn(() => ({ baseSizeUsdc: 10, dryRun: true, productId: 'legacy' }));
    const getFundConfig = mock.fn(() => ({ dryRun: false, productId: PAIR, enabled: true }));
    const call = register({ getRegimeConfig, getFundConfig });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_CONFIG), { baseSizeUsdc: 10, dryRun: false, productId: PAIR });
    assert.deepEqual(argsOf(getRegimeConfig), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(getFundConfig), [[EXCHANGE, PAIR]]);
  });

  const chartData = {
    priceHistory: [{ time: 1, value: 0.1 }],
    atrHistory: [{ time: 1, value: 0.01 }],
    regimeHistory: [{ time: 1, regime: 'HARVEST' }],
    ...fund, timestamp: 1,
  };

  for (const cached of [chartData, null]) {
    it(`returns ${cached ? 'cached chart data' : 'empty chart histories on a cache miss'}`, async () => {
      const getChartData = mock.fn(() => cached);
      const before = Date.now();
      const result = await register({ getChartData })(IPC_CHANNELS.REGIME_CHART_DATA);

      assert.deepEqual(result, cached ?? {
        priceHistory: [], atrHistory: [], regimeHistory: [], ...fund, timestamp: result.timestamp,
      });
      if (!cached) {
        assert.ok(Number.isInteger(result.timestamp));
        assert.ok(result.timestamp >= before && result.timestamp <= Date.now());
      }
      assert.deepEqual(argsOf(getChartData), [[EXCHANGE, PAIR]]);
    });
  }

  it('requires a job ID before forwarding an unaccounted-fills status lookup', async () => {
    const job = { success: true, pending: true, jobId: 'job-1' };
    const status = mock.fn(() => job);
    const call = register({ unaccountedFillsJobs: { status } });
    const channel = IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS_STATUS;

    assert.deepEqual(await call(channel), { success: false, error: 'jobId is required' });
    assert.deepEqual(argsOf(status), []);
    assert.deepEqual(await call(channel, { jobId: job.jobId }), { ...fund, ...job });
    assert.deepEqual(argsOf(status), [[job.jobId]]);
  });

  const error = 'Saved fill ledger is corrupt';
  for (const [channel, loader, payload, reply] of [
    [IPC_CHANNELS.REGIME_FILLS, 'getStandaloneLedger', { paged: true }, { running: false, success: false, error }],
    [IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS, 'getActiveLedger', { startDate: '2026-01-01' }, { success: false, error }],
  ]) {
    it(`${channel} returns a structured error if the stopped fund ledger cannot load`, async () => {
      const loadLedger = mock.fn(() => { throw new Error(error); });
      const call = register({ parseFillsQuery, [loader]: loadLedger });

      assert.deepEqual(await call(channel, payload), reply);
      assert.deepEqual(argsOf(loadLedger), [[EXCHANGE, PAIR]]);
    });
  }
});

describe('regime dry-run IPC', () => {
  const position = { cyclesCompleted: 3, realizedPnL: 8, unrealizedPnL: 5 };
  const state = { isDryRun: true, position, dryRun: { trades: [] }, regime: 'HARVEST', market: { lastPrice: 120 } };
  const log = [{ event: 'simulated fill' }];
  const pnl = { realized: 8, unrealized: 5 };
  const status = { cyclesCompleted: 0 };
  const cases = [
    [IPC_CHANNELS.REGIME_DRY_RUN_LOG, { limit: 12 }, { success: true, isDryRun: true, log }],
    [IPC_CHANNELS.REGIME_DRY_RUN_PNL, {}, {
      success: true, isDryRun: true, pnl, position, cyclesCompleted: 3, realizedPnL: 8, unrealizedPnL: 5,
    }],
    [IPC_CHANNELS.REGIME_DRY_RUN_RESET, {}, { success: true, status }],
    [IPC_CHANNELS.REGIME_DRY_RUN_STATE, {}, {
      success: true, isDryRun: true, dryRunState: state.dryRun, position, regime: 'HARVEST', market: state.market,
    }],
  ];

  for (const [channel, payload, expected] of cases) {
    it(`${channel} refuses a stopped fund`, async () => {
      assert.deepEqual(await register()(channel, payload), notRunning);
    });

    it(`${channel} refuses a live fund without touching simulation data`, async () => {
      const call = register({}, {
        isDryRun: false,
        getState: () => ({ isDryRun: false }),
        getDryRunLog: () => assert.fail('must not read a dry-run log on a live fund'),
        getDryRunPnL: () => assert.fail('must not read dry-run P&L on a live fund'),
        resetDryRun: () => assert.fail('must not reset a live fund'),
      });
      assert.deepEqual(await call(channel, payload), notDryRun);
    });

    it(`${channel} returns the simulation result`, async () => {
      const getDryRunLog = mock.fn(() => log);
      const getDryRunPnL = mock.fn(() => pnl);
      const resetDryRun = mock.fn(() => true);
      const call = register({}, {
        isDryRun: true,
        getState: () => state,
        getStatus: () => status,
        getDryRunLog,
        getDryRunPnL,
        resetDryRun,
      });

      assert.deepEqual(await call(channel, payload), expected);
      assert.deepEqual(argsOf(getDryRunLog), channel === IPC_CHANNELS.REGIME_DRY_RUN_LOG ? [[12]] : []);
      assert.deepEqual(argsOf(getDryRunPnL), channel === IPC_CHANNELS.REGIME_DRY_RUN_PNL ? [[]] : []);
      assert.deepEqual(argsOf(resetDryRun), channel === IPC_CHANNELS.REGIME_DRY_RUN_RESET ? [[]] : []);
    });
  }

  it('defaults the log limit when no IPC limit is supplied', async () => {
    const getDryRunLog = mock.fn(() => log);
    const call = register({}, { isDryRun: true, getDryRunLog });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_DRY_RUN_LOG), { success: true, isDryRun: true, log });
    assert.deepEqual(argsOf(getDryRunLog), [[100]]);
  });
});

describe('regime manual-trade IPC', () => {
  const trades = [{ id: 'trade-1', status: 'pending' }];
  const cases = [
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, 'resumeBodyImport', { tradeId: 'trade-1' }, []],
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, 'checkPendingBuy', { tradeId: 'trade-1' }, ['body', 'recovery']],
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_RETRY, 'retryRecovery',
      { tradeId: 'trade-1', existingBuyOrderId: 'replacement-buy' }, ['body', 'recovery']],
  ];

  for (const [channel, method, payload, normalized] of [
    [IPC_CHANNELS.REGIME_MANUAL_TRADE, 'importSell',
      { sellOrderId: ' sell-1 ', recoveryBuyPrice: ' 0.10 ' }, { sellOrderId: 'sell-1', recoveryBuyPrice: 0.1 }],
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_BUY, 'importBuy',
      { buyOrderId: ' buy-1 ' }, { buyOrderId: 'buy-1', createBody: true }],
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_PAIR, 'importPair',
      { buyOrderId: ' buy-1 ', sellOrderId: ' sell-1 ' }, { buyOrderId: 'buy-1', sellOrderId: 'sell-1' }],
  ]) {
    it(`${channel} wires live body callbacks and completes both sweeps before importing`, async () => {
      const steps = [];
      const body = { id: 'body-1' };
      const totals = { totalSize: 2 };
      const injected = { success: true, bodyId: body.id };
      const extended = { success: true };
      const reply = { success: true, tradeId: 'trade-1' };
      const engine = {
        injectBody: mock.fn(async function () {
          assert.equal(this, engine);
          return injected;
        }),
        extendBody: mock.fn(async function () {
          assert.equal(this, engine);
          return extended;
        }),
      };
      const importTrade = mock.fn(async () => {
        steps.push(method);
        return reply;
      });
      const createManualTradeImporter = mock.fn(({ injectBody, extendBody }) => ({
        recoverPendingBodyIntents: async () => {
          assert.equal(await injectBody(body), injected);
          steps.push('body recovered');
        },
        recoverPendingRecoveryIntents: async () => {
          assert.equal(await extendBody(body.id, totals, 'buy-1'), extended);
          steps.push('recovery reconciled');
        },
        [method]: importTrade,
      }));
      const call = register({
        createManualTradeImporter,
        getAdapter: () => ({}),
        getActiveLedger: () => ({}),
        getManualTradeStore: () => ({}),
        getFundConfig: () => ({}),
        logger: () => ({}),
      }, engine);

      assert.deepEqual(await call(channel, { ...payload, unexpected: 'ignored' }), reply);
      assert.deepEqual(steps, ['body recovered', 'recovery reconciled', method]);
      assert.deepEqual(argsOf(importTrade), [[normalized]]);
      assert.deepEqual(argsOf(engine.injectBody), [[body]]);
      assert.deepEqual(argsOf(engine.extendBody), [[body.id, totals, 'buy-1']]);
    });
  }

  it('reads trades from the selected fund store', async () => {
    const getAll = mock.fn(() => trades);
    const getManualTradeStore = mock.fn(() => ({ getAll }));
    const call = register({ getManualTradeStore });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_MANUAL_TRADES), { success: true, ...fund, trades });
    assert.deepEqual(argsOf(getManualTradeStore), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(getAll), [[]]);
  });

  it('rejects invalid checks and retries before constructing the importer or sweeping intents', async () => {
    const getAdapter = mock.fn(() => assert.fail('invalid recovery request reached the exchange'));
    const createManualTradeImporter = mock.fn(() => assert.fail('invalid recovery request reached the importer'));
    const call = register({ getAdapter, createManualTradeImporter });

    for (const [channel, payload, error] of [
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, { tradeId: '   ' }, /tradeId/],
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_RETRY, { tradeId: 'trade-1', recoveryBuyPrice: true }, /recoveryBuyPrice/],
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_RETRY, { tradeId: 'trade-1', existingBuyOrderId: '' }, /existingBuyOrderId/],
    ]) {
      const result = await call(channel, payload);
      assert.equal(result.success, false);
      assert.equal(result.statusCode, 400);
      assert.match(result.error, error);
    }
    assert.equal(getAdapter.mock.callCount(), 0);
    assert.equal(createManualTradeImporter.mock.callCount(), 0);
  });

  for (const [channel, method, payload, sweeps] of cases) {
    it(`${channel} delegates with ${sweeps.length ? 'both recovery sweeps completed first' : 'no recovery sweeps'}`, async () => {
      const steps = [];
      const completeSweep = async (sweep) => {
        await Promise.resolve();
        steps.push(sweep);
      };
      const reply = { success: true, trade: trades[0] };
      const action = mock.fn(async () => {
        steps.push(method);
        return reply;
      });
      const adapter = {};
      const fillLedger = {};
      const store = {};
      const fundConfig = { dryRun: true };
      const fundLogger = {};
      const createManualTradeImporter = mock.fn(() => ({
        [method]: action,
        recoverPendingBodyIntents: () => completeSweep('body'),
        recoverPendingRecoveryIntents: () => completeSweep('recovery'),
      }));
      const getActiveLedger = mock.fn(() => fillLedger);
      const call = register({
        getAdapter: () => adapter,
        getActiveLedger,
        getManualTradeStore: () => store,
        getFundConfig: () => fundConfig,
        logger: () => fundLogger,
        createManualTradeImporter,
      });

      assert.deepEqual(await call(channel, payload), reply);
      assert.deepEqual(steps, [...sweeps, method]);
      assert.deepEqual(argsOf(action), [[payload]]);
      assert.deepEqual(argsOf(getActiveLedger), [[EXCHANGE, PAIR]]);
      assert.deepEqual(argsOf(createManualTradeImporter), [[{
        ...fund, adapter, fillLedger, store, fundConfig, logger: fundLogger, injectBody: null, extendBody: null,
      }]]);
    });

    it(`${channel} returns a corrupt ledger error without starting the importer`, async () => {
      const error = 'Fill ledger is corrupt; restore it before retrying';
      const getActiveLedger = mock.fn(() => { throw new Error(error); });
      const call = register({
        getAdapter: () => ({}),
        getActiveLedger,
        createManualTradeImporter: () => assert.fail('corrupt ledger must not reach the importer'),
      });

      assert.deepEqual(await call(channel, payload), { success: false, error });
      assert.deepEqual(argsOf(getActiveLedger), [[EXCHANGE, PAIR]]);
    });
  }
});
