const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const {
  loadPlacementIntents, markPlacementIntentUnresolvedAsync,
} = require('../src/storage/placement-intent-storage');
const { seedPlacementIntent } = require('./helpers/seed-placement-intent');
const { parseFillsQuery } = require('../src/ledger/transactions-regime-query');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { getRegimeStateFile } = require('../src/regime/regime-state-store');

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
    stoppedFundWrites: { run: async (_exchange, _pair, _action, write) => write() },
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
    const unresolved = await seedPlacementIntent(fund);
    await markPlacementIntentUnresolvedAsync(EXCHANGE, PAIR, unresolved.id);
    const dispatching = await seedPlacementIntent(fund);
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

describe('body buy rows IPC', () => {
  const channel = IPC_CHANNELS.REGIME_BODY_BUYS;
  const row = { orderId: 'buy-1', price: 1, assetQty: 2, sizeUsdc: 2, filledAt: 3 };
  const state = { position: { celestialBodies: [{ id: 'body-1', buyOrders: [row] }] } };
  const reply = { success: true, ...fund, bodyBuys: { 'body-1': [row] } };

  it('reads a running engine, or the saved state of a stopped fund', async () => {
    const engine = { getBodyBuyOrders: () => reply.bodyBuys };
    assert.deepEqual(await register({ loadFundRegimeStateReadOnlySafe: () => assert.fail('running fund') }, engine)(channel), reply);
    const stopped = register({ isDryRunFund: () => false, loadFundRegimeStateReadOnlySafe: () => ({ state, error: null }) });
    assert.deepEqual(await stopped(channel), reply);
  });

  it('reads the paper position of a stopped dry-run fund and reports an unreadable state', async (t) => {
    t.mock.method(require('../src/engine/dry-run-state'), 'peekState', () => state);
    const dryRun = register({ isDryRunFund: () => true, loadFundRegimeStateReadOnlySafe: () => assert.fail('live file') });
    assert.deepEqual(await dryRun(channel), reply);
    const corrupt = register({ isDryRunFund: () => false, loadFundRegimeStateReadOnlySafe: () => ({ state: null, error: 'corrupt' }) });
    assert.deepEqual(await corrupt(channel), { success: false, ...fund, error: 'corrupt' });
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

  for (const [reason, guards, engine] of [
    [/starting/, { isStartInFlight: (ex, pair) => ex === EXCHANGE && pair === PAIR }],
    [/starting/, {}, { isStateRestored: () => false, reactivate: () => assert.fail('must not reactivate') }],
    [/write is in progress/, { stoppedFundWrites: { isWriting: (key) => key === fundKey(EXCHANGE, PAIR) } }],
    [/DCA import/, { isDcaImportPending: (ex, pair) => ex === EXCHANGE && pair === PAIR }],
  ]) {
    it(`refuses to reopen while blocked by ${reason.source}`, async () => {
      const call = register({
        isDryRunFund: () => false,
        loadRegimeStateSafe: () => assert.fail('must not load writable state'),
        ...guards,
      }, engine);
      const reply = await call(channel);
      assert.equal(reply.success, false);
      assert.equal(reply.retryable, true);
      assert.match(reply.error, reason);
    });
  }

  it('refuses a corrupt saved state with no path in the reply, and logs the detail', async () => {
    const file = getRegimeStateFile(EXCHANGE, PAIR);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    const persisted = mock.fn();
    const emitted = mock.fn();
    const error = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      saveFundRegimeState: persisted,
      ioProxy: { emit: emitted },
      logger: () => ({ error }),
      fundLabel: () => 'test',
    });

    try {
      assert.deepEqual(await call(channel), {
        success: false, ...fund, error: 'Saved regime state is corrupted or unreadable — see engine logs for details',
      });
      assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
    } finally {
      fs.rmSync(file);
    }
    assert.equal(persisted.mock.callCount(), 0);
    assert.equal(emitted.mock.callCount(), 0);
    assert.ok(error.mock.calls[0].arguments[0].includes(file), 'the path is logged server-side');
  });

  it('reopens a saved dry-run fund and emits its configured mode', async () => {
    const saved = makeSaved();
    const emitted = mock.fn();
    const persisted = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => ({ state: saved, error: null }),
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
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => ({ state: makeSaved(), error: null }),
      saveFundRegimeState: () => {},
      getFundConfig: () => ({ dryRun: false }),
      ioProxy: { emit: emitted },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });
    await call(channel);
    assert.deepEqual(argsOf(emitted)[0][1], { exchange: EXCHANGE, pair: PAIR, isDryRun: false });
  });

  it('reactivates a running draining fund in memory and keeps it running', async () => {
    const status = { isRunning: true, lifecycle: { lifecycle: 'active' } };
    const reactivate = mock.fn(() => ({ success: true, lifecycle: 'active' }));
    const emitted = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => assert.fail('must not load'),
      ioProxy: { emit: emitted },
    }, { reactivate, getStatus: () => status, isDryRun: false });

    assert.deepEqual(await call(channel), {
      success: true, lifecycle: 'active', ...fund, status,
    });
    assert.deepEqual(argsOf(reactivate), [[]]);
    assert.deepEqual(argsOf(emitted), [[
      'regime:reopened',
      { exchange: EXCHANGE, pair: PAIR, isDryRun: false, isRunning: true },
    ]]);
  });

  it('reports a running fund that is not draining without reading the saved file', async () => {
    const reactivate = mock.fn(() => ({ success: false, error: 'Fund is already active' }));
    const emitted = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => assert.fail('must not load'),
      ioProxy: { emit: emitted },
    }, { reactivate, getStatus: () => ({ isRunning: true }), isDryRun: false });

    assert.deepEqual(await call(channel), {
      success: false, error: 'Fund is already active', ...fund, status: { isRunning: true },
    });
    assert.equal(emitted.mock.callCount(), 0);
  });

  it('restarts passive market data for a reopened stopped fund', async () => {
    const startPassiveMarketData = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => ({ state: makeSaved(), error: null }),
      saveFundRegimeState: () => {},
      getFundConfig: () => ({}),
      ioProxy: { emit: () => {} },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
      startPassiveMarketData,
    });
    assert.equal((await call(channel)).success, true);
    assert.deepEqual(argsOf(startPassiveMarketData), [[EXCHANGE, PAIR]]);
  });

  it('reopens a stopped draining fund on disk', async () => {
    const saved = makeSaved('draining');
    const persisted = mock.fn();
    const emitted = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => ({ state: saved, error: null }),
      saveFundRegimeState: persisted,
      getFundConfig: () => ({ dryRun: false }),
      ioProxy: { emit: emitted },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });

    assert.equal((await call(channel)).success, true);
    assert.equal(saved.position.lifecycle, 'active');
    assert.equal(saved.position.lifecycleReason, null);
    assert.equal(argsOf(persisted).length, 1);
    assert.equal(argsOf(emitted)[0][1].isRunning, undefined);
  });

  it('refuses to reopen without a saved position, or when the fund is already active', async () => {
    const missingCall = register({ LIFECYCLE, isDryRunFund: () => false, loadRegimeStateSafe: () => ({ state: {}, error: null }) });
    assert.deepEqual(await missingCall(channel), { success: false, error: 'No saved regime state found' });

    const activeCall = register({ LIFECYCLE, isDryRunFund: () => false, loadRegimeStateSafe: () => ({ state: makeSaved(LIFECYCLE.ACTIVE), error: null }) });
    assert.match((await activeCall(channel)).error, /Fund is not closed or draining/);
  });

  it('enforces expectedLifecycle=draining atomically on stopped funds so an auto-closed fund is rejected with 409', async () => {
    const closedSaved = makeSaved('closed');
    const persisted = mock.fn();
    const emitted = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => ({ state: closedSaved, error: null }),
      saveFundRegimeState: persisted,
      getFundConfig: () => ({ dryRun: false }),
      ioProxy: { emit: emitted },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });

    const rejected = await call(channel, { expectedLifecycle: 'draining' });
    assert.equal(rejected.success, false);
    assert.equal(rejected.statusCode, 409);
    assert.match(rejected.error, /lifecycle is closed, expected draining/);
    assert.equal(closedSaved.position.lifecycle, 'closed');
    assert.equal(argsOf(persisted).length, 0);
    assert.equal(argsOf(emitted).length, 0);

    const invalid = await call(channel, { expectedLifecycle: 'active' });
    assert.equal(invalid.success, false);
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.error, /expectedLifecycle must be 'draining' or 'closed'/);
  });

  it('forwards expectedLifecycle=draining to a running engine and rejects expectedLifecycle=closed with 409', async () => {
    const status = { isRunning: true, lifecycle: { lifecycle: 'active' } };
    const reactivate = mock.fn(() => ({ success: true, lifecycle: 'active' }));
    const emitted = mock.fn();
    const call = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => assert.fail('must not load'),
      ioProxy: { emit: emitted },
    }, { reactivate, getStatus: () => status, isDryRun: false });

    const ok = await call(channel, { expectedLifecycle: 'draining' });
    assert.equal(ok.success, true);
    assert.deepEqual(argsOf(reactivate), [[{ expectedLifecycle: 'draining' }]]);

    const modeMismatchRunning = await call(channel, { expectedLifecycle: 'draining', expectedDryRun: true });
    assert.equal(modeMismatchRunning.success, false);
    assert.equal(modeMismatchRunning.statusCode, 409);
    assert.match(modeMismatchRunning.error, /Fund mode is Live, expected Dry-Run/);
    assert.equal(argsOf(reactivate).length, 1);

    const saved = makeSaved('draining');
    const persisted = mock.fn();
    const stoppedCall = register({
      LIFECYCLE,
      isDryRunFund: () => false,
      loadRegimeStateSafe: () => ({ state: saved, error: null }),
      saveFundRegimeState: persisted,
      getFundConfig: () => ({ dryRun: false }),
      ioProxy: { emit: () => {} },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });
    const modeMismatchStopped = await stoppedCall(channel, { expectedLifecycle: 'draining', expectedDryRun: true });
    assert.equal(modeMismatchStopped.success, false);
    assert.equal(modeMismatchStopped.statusCode, 409);
    assert.match(modeMismatchStopped.error, /Fund mode is Live, expected Dry-Run/);
    assert.equal(saved.position.lifecycle, 'draining');
    assert.equal(argsOf(persisted).length, 0);

    const invalidDryRun = await stoppedCall(channel, { expectedDryRun: 'true' });
    assert.equal(invalidDryRun.success, false);
    assert.equal(invalidDryRun.statusCode, 400);

    const mismatch = await call(channel, { expectedLifecycle: 'closed' });
    assert.equal(mismatch.success, false);
    assert.equal(mismatch.statusCode, 409);
    assert.equal(argsOf(reactivate).length, 1);
  });
});

it('refuses to persist stopped deposited capital while another write owns the fund', async () => {
  const call = register({
    isDryRunFund: () => false,
    stoppedFundWrites: { isWriting: (key) => key === fundKey(EXCHANGE, PAIR) },
    hasRegimeStateFile: () => assert.fail('must not reach persistence'),
  });
  const reply = await call(IPC_CHANNELS.REGIME_UPDATE_CONFIG, { depositedCapital: 100 });
  assert.equal(reply.success, false);
  assert.equal(reply.applied, false);
  assert.equal(reply.retryable, true);
  assert.match(reply.error, /write is in progress/);
});

describe('regime operator IPC', () => {
  const status = { isRunning: true };
  const mergedBody = { id: 'body-merged' };
  const finalBody = { id: 'body-final' };
  const replacementStatus = { isRunning: true, pendingOrders: [{ orderId: 'replacement-tp' }] };
  const updated = { success: true, message: 'TP updated' };
  const cases = [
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
      channel: IPC_CHANNELS.REGIME_PREVIEW_LADDER, method: 'previewLadder', payload: {},
      args: [], result: { success: true, preview: { levelCount: 1, levels: [{ price: 0.1 }] } },
      reply: { success: true, preview: { levelCount: 1, levels: [{ price: 0.1 }] }, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_PREVIEW_LADDER, method: 'previewLadder', payload: { floorPrice: 0.08 },
      args: [undefined, { floorPrice: 0.08 }], result: { success: true, preview: { levelCount: 0, levels: [] } },
      reply: { success: true, preview: { levelCount: 0, levels: [] }, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_REBUILD_LADDER, method: 'rebuildLadder', payload: { settings: { ladderSpacingMode: 'linear' }, floorPrice: 0.08 },
      args: [{ ladderSpacingMode: 'linear' }, { floorPrice: 0.08 }], result: { success: true, message: 'Ladder rebuilt' },
      reply: { success: true, message: 'Ladder rebuilt', status },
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
      channel: IPC_CHANNELS.REGIME_SET_BODY_TP, method: 'setBodyTpPrice', payload: { bodyId: 'body-1', limitPrice: 120 },
      args: ['body-1', 120], result: { ...updated, status: replacementStatus },
      reply: { ...updated, status: replacementStatus },
    },
    {
      channel: IPC_CHANNELS.REGIME_SET_BODY_TP, method: 'setBodyTpPercent', payload: { bodyId: 'body-1', tpPct: 2.5, sellNow: true },
      args: ['body-1', 2.5, { sellNow: true }], result: updated, reply: { ...updated, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_SET_BODY_TP, method: 'setBodyTpPrice', payload: { bodyId: 'body-1', limitPrice: 120, sellNow: true },
      args: ['body-1', 120, { sellNow: true }], result: updated, reply: { ...updated, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_SPLIT_BODY_PREVIEW, method: 'previewBodySplit', payload: { bodyId: 'body-1' },
      args: ['body-1'], result: { success: true, splits: [{ index: 1 }] }, reply: { success: true, splits: [{ index: 1 }], status },
    },
    {
      channel: IPC_CHANNELS.REGIME_SPLIT_BODY, method: 'splitBody', payload: { bodyId: 'body-1', movedOrderIds: ['buy-1'] },
      args: ['body-1', { movedOrderIds: ['buy-1'] }], result: { success: true, message: 'Body split' },
      reply: { success: true, message: 'Body split', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_CLEAR_BODY_TP, method: 'clearBodyManualTp', payload: { bodyId: 'body-1' },
      args: ['body-1'], result: updated, reply: { ...updated, status },
    },
  ];

  for (const { channel, method, payload, args, result, reply } of cases) {
    it(`${channel} delegates to ${method} with ${args.join(', ') || result?.message || 'no arguments'}`, async () => {
      const action = mock.fn(
        ['pause', 'resume', 'close', 'forceResumeDrawdown'].includes(method) ? () => result : async () => result,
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

describe('regime IPC while a fund stop is in flight', () => {
  const stopping = (exchange, pair) => exchange === EXCHANGE && pair === PAIR;
  // Any engine access or stopped-fund file access fails the test.
  const untouchable = () => new Proxy({}, { get: (_, name) => assert.fail(`must not use engine.${String(name)}`) });
  const noFileAccess = {
    isStartInFlight: () => false,
    isDryRunFund: () => assert.fail('must not read the fund mode'),
    loadRegimeStateSafe: () => assert.fail('must not load state'),
    hasRegimeStateFile: () => assert.fail('must not reach persistence'),
    describePlacementIntents: () => assert.fail('must not read placement intents'),
    resolvePlacementIntent: () => assert.fail('must not remove placement intents'),
  };
  const cases = [
    [IPC_CHANNELS.REGIME_CLOSE, {}, /retry once stop completes/],
    [IPC_CHANNELS.REGIME_DRY_RUN_RESET, {}, /retry once stop completes/],
    [IPC_CHANNELS.REGIME_SET_BODY_TP, { bodyId: 'body-1', tpPct: 2 }, /retry once stop completes/],
    [IPC_CHANNELS.REGIME_REOPEN, {}, /retry reopen/],
    [IPC_CHANNELS.REGIME_UPDATE_CONFIG, { depositedCapital: 100, dryRun: true }, /retry config update/, { applied: false }],
    [IPC_CHANNELS.REGIME_RECONCILE_PLACEMENT_INTENT, { intentId: 'intent-1', action: 'adopt' }, /reconciling placement intents/],
    [IPC_CHANNELS.REGIME_RECONCILE_PLACEMENT_INTENT, { intentId: 'intent-1', action: 'discard' }, /reconciling placement intents/],
  ];

  for (const [channel, payload, message, extra] of cases) {
    it(`${[channel, payload.action].filter(Boolean).join(' ')} refuses with and without a registered engine`, async () => {
      for (const engine of [untouchable(), undefined]) {
        const call = register({ ...noFileAccess, isStopInFlight: stopping }, engine);
        const { error, ...reply } = await call(channel, payload);
        assert.deepEqual(reply, { success: false, retryable: true, statusCode: 409, ...fund, ...extra });
        assert.match(error, message);
      }
    });
  }

  it('reports a still-registered engine as not running', async () => {
    let stopInFlight = true;
    const call = register(
      { isStopInFlight: () => stopInFlight, getStartStatus: () => ({ state: 'running' }) },
      { getStatus: () => ({}) },
    );
    assert.equal((await call(IPC_CHANNELS.REGIME_STATUS)).running, false);
    stopInFlight = false;
    assert.equal((await call(IPC_CHANNELS.REGIME_STATUS)).running, true);
  });

  it('uses the engine again after a stop fails', async () => {
    let stopInFlight = true;
    const close = mock.fn(() => ({ success: true }));
    const updateConfig = mock.fn();
    const call = register(
      { isStopInFlight: () => stopInFlight, isStartInFlight: () => false },
      { close, updateConfig, getStatus: () => ({}) },
    );
    assert.equal((await call(IPC_CHANNELS.REGIME_CLOSE)).statusCode, 409);
    stopInFlight = false;
    assert.equal((await call(IPC_CHANNELS.REGIME_CLOSE)).success, true);
    assert.deepEqual(await call(IPC_CHANNELS.REGIME_UPDATE_CONFIG, { maxUsdcDeployed: 5 }), { success: true, applied: true });
    assert.equal(close.mock.callCount(), 1);
    assert.deepEqual(argsOf(updateConfig), [[{ maxUsdcDeployed: 5 }]]);
  });
});

describe('regime query IPC', () => {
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
    [IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS, 'getStandaloneLedger', { startDate: '2026-01-01' }, { success: false, error }],
  ]) {
    it(`${channel} returns a structured error if the stopped fund ledger cannot load`, async () => {
      const loadLedger = mock.fn(() => { throw new Error(error); });
      const call = register({ parseFillsQuery, [loader]: loadLedger });

      assert.deepEqual(await call(channel, payload), reply);
      assert.deepEqual(argsOf(loadLedger), [[EXCHANGE, PAIR]]);
    });
  }

  // The unaccounted-fills scan is read-only, so it must reuse the cached
  // standalone ledger rather than invalidate it through getActiveLedger (#3814).
  describe('regime:unaccounted-fills ledger source', () => {
    const channel = IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS;
    const payload = { startDate: '2026-01-01' };
    const job = { success: true, pending: true, jobId: 'job-1' };

    it('reads a stopped fund through getStandaloneLedger and never invalidates the cache', async () => {
      const standaloneLedger = { name: 'standalone' };
      const getStandaloneLedger = mock.fn(() => standaloneLedger);
      const getActiveLedger = mock.fn(() => assert.fail('read-only scan must not use getActiveLedger'));
      const start = mock.fn(async () => job);
      const call = register({
        getStandaloneLedger,
        getActiveLedger,
        getManualTradeStore: () => ({}),
        unaccountedFillsJobs: { start },
      });

      assert.deepEqual(await call(channel, payload), { exchange: EXCHANGE, pair: PAIR, ...job });
      assert.deepEqual(argsOf(getStandaloneLedger), [[EXCHANGE, PAIR]]);
      assert.equal(start.mock.calls[0].arguments[0], `${fundKey(EXCHANGE, PAIR)}::${Date.parse(payload.startDate)}`);
    });

    it('scans a running fund through the engine ledger, not the standalone cache', async () => {
      const engineLedger = { name: 'engine' };
      const engine = { getFillLedger: mock.fn(() => engineLedger) };
      const getStandaloneLedger = mock.fn(() => assert.fail('running fund must use the engine ledger'));
      const getActiveLedger = mock.fn(() => assert.fail('running fund must not use getActiveLedger'));
      const call = register({
        getStandaloneLedger,
        getActiveLedger,
        getManualTradeStore: () => ({}),
        unaccountedFillsJobs: { start: async () => job },
      }, engine);

      assert.deepEqual(await call(channel, payload), { exchange: EXCHANGE, pair: PAIR, ...job });
      assert.equal(engine.getFillLedger.mock.callCount(), 1);
      assert.deepEqual(argsOf(getStandaloneLedger), []);
    });
  });
});

describe('regime fund removed IPC', () => {
  const channel = IPC_CHANNELS.REGIME_FUND_REMOVED;

  it('cleans up a fund that is no longer configured', async () => {
    const cleanupClosedFund = mock.fn(async () => {});
    const call = register({ resolvePair: () => assert.fail('a removed fund cannot be resolved'), cleanupClosedFund });
    assert.deepEqual(await call(channel), { success: true, exchange: EXCHANGE, pair: 'cro_usd' });
    assert.deepEqual(argsOf(cleanupClosedFund), [[EXCHANGE, 'cro_usd']]);
  });

  it('refuses a malformed pair or a fund with a running engine', async () => {
    const handlers = new Map();
    registerRegimeIpcHandlers({ onRequest: (name, handler) => handlers.set(name, handler) }, {
      regimeEngines: new Map([[fundKey(EXCHANGE, PAIR), {}]]),
      fundKey,
      cleanupClosedFund: () => assert.fail('must not clean up'),
    });
    for (const pair of [undefined, '../../x']) {
      assert.equal((await handlers.get(channel)({}, EXCHANGE, pair)).statusCode, 400);
    }
    assert.equal((await handlers.get(channel)({}, EXCHANGE, PAIR)).statusCode, 409);
  });
});

describe('regime dry-run reset IPC', () => {
  const channel = IPC_CHANNELS.REGIME_DRY_RUN_RESET;

  it('refuses a stopped fund', async () => {
    assert.deepEqual(await register()(channel), notRunning);
  });

  it('refuses a live fund without resetting it', async () => {
    const status = { isRunning: true };
    const call = register({}, {
      isDryRun: false,
      getStatus: () => status,
      resetDryRun: () => assert.fail('must not reset a live fund'),
    });
    assert.deepEqual(await call(channel), { ...fund, ...notDryRun, status });
  });

  it('returns the reset result and engine status', async () => {
    const status = { cyclesCompleted: 0 };
    const resetDryRun = mock.fn(() => true);
    const call = register({}, { isDryRun: true, getStatus: () => status, resetDryRun });

    assert.deepEqual(await call(channel), { ...fund, success: true, status });
    assert.deepEqual(argsOf(resetDryRun), [[]]);
  });
});

describe('regime manual-trade IPC', () => {
  const trades = [{ id: 'trade-1', status: 'pending' }];
  const cases = [
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, 'resumeBodyImport', { tradeId: 'trade-1' }, []],
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, 'checkPendingBuy', { tradeId: 'trade-1' }, []],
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

  /** The store's locks are covered by its own tests; here the work just runs. */
  const withBuyThenSellLock = (_buyOrderId, _sellKey, fn) => fn();

  it('deletes a dismissed trade inside the stopped-fund write fence', async () => {
    const actions = [];
    const trade = { id: 'trade-1', status: 'dismissed', tradeType: 'sell' };
    let inFence = false;
    const removedInFence = [];
    const removeTrade = mock.fn(() => { removedInFence.push(inFence); });
    const stoppedFundWrites = {
      run: mock.fn(async (_exchange, _pair, action, write) => {
        actions.push(action);
        inFence = true;
        try {
          return await write();
        } finally {
          inFence = false;
        }
      }),
    };
    const call = register({
      stoppedFundWrites,
      getManualTradeStore: () => ({ getById: () => trade, removeTrade, withBuyThenSellLock }),
      getActiveLedger: () => ({}),
    });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_MANUAL_TRADE_DELETE, { tradeId: ' trade-1 ' }), {
      success: true, ...fund, tradeId: 'trade-1',
    });
    assert.deepEqual(actions, ['manual trade delete']);
    assert.deepEqual(argsOf(stoppedFundWrites.run).map((args) => args.slice(0, 3)), [[EXCHANGE, PAIR, 'manual trade delete']]);
    assert.deepEqual(argsOf(removeTrade), [['trade-1']]);
    assert.deepEqual(removedInFence, [true]);
  });

  it('reports a failed manual trade delete as success false with the error', async () => {
    const call = register({
      getManualTradeStore: () => ({
        getById: () => ({ id: 'trade-1', status: 'dismissed', tradeType: 'sell' }),
        removeTrade: () => { throw new Error('disk full'); },
        withBuyThenSellLock,
      }),
      getActiveLedger: () => ({}),
    });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_MANUAL_TRADE_DELETE, { tradeId: 'trade-1' }), {
      success: false, error: 'disk full',
    });
  });

  it('restores dismissed fills by trimmed order id', async () => {
    const undismissFills = mock.fn(() => ['order-1', 'order-2']);
    const call = register({ getManualTradeStore: () => ({ undismissFills }) });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_UNDISMISS_FILLS, { orderIds: [' order-1 ', 'order-2'] }), {
      success: true, ...fund, restored: ['order-1', 'order-2'],
    });
    assert.deepEqual(argsOf(undismissFills), [[['order-1', 'order-2']]]);
  });

  it('reads trades from the selected fund store', async () => {
    const getAll = mock.fn(() => trades);
    const getManualTradeStore = mock.fn(() => ({ getAll, getDismissedOrderIds: () => ['order-1'] }));
    const call = register({ getManualTradeStore });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_MANUAL_TRADES), {
      success: true, ...fund, trades, dismissedOrderIds: ['order-1'], scanStartDate: null,
    });
    assert.deepEqual(argsOf(getManualTradeStore), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(getAll), [[]]);
  });

  it('attaches the cycle-pairing P&L to completed trades (#3088)', async () => {
    const stored = [
      { id: 'paired', status: 'completed', sellOrderId: 'sell-1' },
      { id: 'unpriced', status: 'completed', sellOrderId: 'sell-2' },
      { id: 'open', status: 'buy_pending', sellOrderId: 'sell-3' },
    ];
    const getSellRealizedPnL = mock.fn(() => new Map([['sell-1', 12.34], ['sell-2', null]]));
    const call = register({
      getManualTradeStore: () => ({ getAll: () => stored, getDismissedOrderIds: () => [] }),
      getStandaloneLedger: () => ({ getSellRealizedPnL }),
    });

    const reply = await call(IPC_CHANNELS.REGIME_MANUAL_TRADES);
    assert.deepEqual(reply.trades, [
      { id: 'paired', status: 'completed', sellOrderId: 'sell-1', realizedPnl: 12.34 },
      { id: 'unpriced', status: 'completed', sellOrderId: 'sell-2', realizedPnl: null },
      { id: 'open', status: 'buy_pending', sellOrderId: 'sell-3' },
    ]);
    assert.deepEqual(argsOf(getSellRealizedPnL), [[['sell-1', 'sell-2']]]);
  });

  it('marks completed trades when the ledger cannot price them (#3088)', async () => {
    const warn = mock.fn();
    const call = register({
      getManualTradeStore: () => ({ getDismissedOrderIds: () => [], getAll: () => [
        { id: 'paired', status: 'completed', sellOrderId: 'sell-1' },
        { id: 'open', status: 'buy_pending', sellOrderId: 'sell-3' },
      ] }),
      getStandaloneLedger: () => { throw new Error('ledger corrupt'); },
      logger: () => ({ warn }),
      fundLabel: () => 'test',
    });

    const reply = await call(IPC_CHANNELS.REGIME_MANUAL_TRADES);
    assert.equal(reply.success, true);
    assert.deepEqual(reply.trades, [
      { id: 'paired', status: 'completed', sellOrderId: 'sell-1', realizedPnlUnavailable: true },
      { id: 'open', status: 'buy_pending', sellOrderId: 'sell-3' },
    ]);
    assert.equal(warn.mock.callCount(), 1);
  });

  it('rejects invalid checks and retries before constructing the importer or sweeping intents', async () => {
    const getAdapter = mock.fn(() => assert.fail('invalid recovery request reached the exchange'));
    const createManualTradeImporter = mock.fn(() => assert.fail('invalid recovery request reached the importer'));
    const call = register({ getAdapter, createManualTradeImporter });

    for (const [channel, payload, error] of [
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, { tradeId: '   ' }, /tradeId/],
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, { tradeId: '   ' }, /tradeId/],
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, {}, /tradeId/],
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

  it('resume trims the trade id and skips both recovery sweeps', async () => {
    const reply = { success: true, trade: trades[0] };
    const resumeBodyImport = mock.fn(async () => reply);
    const call = register({
      getAdapter: () => ({}),
      getActiveLedger: () => ({}),
      getManualTradeStore: () => ({}),
      getFundConfig: () => ({}),
      logger: () => ({}),
      createManualTradeImporter: mock.fn(() => ({
        resumeBodyImport,
        recoverPendingBodyIntents: () => assert.fail('resume must not sweep body intents'),
        recoverPendingRecoveryIntents: () => assert.fail('resume must not sweep recovery intents'),
      })),
    });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, { tradeId: ' trade-1 ', unexpected: 'ignored' }), reply);
    assert.deepEqual(argsOf(resumeBodyImport), [[{ tradeId: 'trade-1' }]]);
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

describe('regime:health IPC', () => {
  const DASHBOARD_FIELDS = [
    'position', 'celestial', 'apy', 'pendingOrders', 'placementIntents',
    'market', 'regime', 'config', 'orders', 'fillTimeStats',
  ];

  it('returns minimal health status for running modes without invoking getStatus', async () => {
    for (const [mode, reason] of [['ACTIVE', null], ['SAFE', 'high_latency'], ['AUTH_DENIED', 'ip_blocked']]) {
      const getHealth = mock.fn(() => ({
        isRunning: true,
        health: {
          mode,
          reason,
          since: 1700000000000,
          denialScope: mode === 'AUTH_DENIED' ? 'account' : null,
          healthChecks: {
            wsConnected: true, lastTickerMs: 1700000000000, lastOrderUpdateMs: 1700000000000,
            restErrorCount: 0, rateLimitCount: 0, avgLatencyMs: 12, persistenceFailureCount: 0,
          },
        },
      }));
      const startup = { state: 'running', error: null, nextRetryAt: null };
      const call = register({
        getStartStatus: () => startup,
        describePlacementIntents: () => assert.fail('regime:health must not read placement intents'),
      }, {
        getHealth,
        getStatus: () => assert.fail('regime:health must not call engine.getStatus()'),
      });

      const reply = await call(IPC_CHANNELS.REGIME_HEALTH);
      assert.deepEqual(reply, {
        success: true,
        ...fund,
        running: true,
        status: { isRunning: true, health: { mode, reason } },
        startup,
      });
      assert.equal(getHealth.mock.callCount(), 1);
      for (const field of DASHBOARD_FIELDS) {
        assert.equal(field in reply.status, false, `running regime:health must omit ${field}`);
      }
      assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 300, `${mode} reply must stay under 300 bytes`);
    }
  });

  it('computes running with the same isStopInFlight and startup predicate as REGIME_STATUS', async () => {
    let stopInFlight = true;
    let startup = { state: 'running', error: null, nextRetryAt: null };
    const call = register(
      { isStopInFlight: () => stopInFlight, getStartStatus: () => startup },
      { getHealth: () => ({ isRunning: true, health: { mode: 'ACTIVE', reason: null } }) },
    );
    assert.equal((await call(IPC_CHANNELS.REGIME_HEALTH)).running, false);
    stopInFlight = false;
    assert.equal((await call(IPC_CHANNELS.REGIME_HEALTH)).running, true);
    startup = { state: 'starting', error: null, nextRetryAt: null };
    assert.equal((await call(IPC_CHANNELS.REGIME_HEALTH)).running, false);
  });

  it('returns minimal STOPPED payload without touching market service, auto-close, or stopped status synthesis', async () => {
    const startup = { state: 'stopped', error: null, nextRetryAt: null };
    const loadFundRegimeStateReadOnlySafe = mock.fn(() => ({
      state: { position: { lifecycle: 'draining', bodies: [] } },
      error: null,
    }));
    const call = register({
      getStartStatus: () => startup,
      isDryRunFund: () => false,
      loadFundRegimeStateReadOnlySafe,
      getMarketDataService: () => assert.fail('stopped regime:health must not call getMarketDataService'),
      closeDrainedEmptyPosition: () => assert.fail('stopped regime:health must not auto-close drained funds'),
      saveFundRegimeState: () => assert.fail('stopped regime:health must not write state'),
      describePlacementIntents: () => assert.fail('stopped regime:health must not read placement intents'),
    });

    const reply = await call(IPC_CHANNELS.REGIME_HEALTH);
    assert.deepEqual(reply, {
      success: true,
      ...fund,
      running: false,
      status: { isRunning: false, health: { mode: 'STOPPED' } },
      startup,
    });
    assert.equal(loadFundRegimeStateReadOnlySafe.mock.callCount(), 1);
    for (const field of DASHBOARD_FIELDS) {
      assert.equal(field in reply.status, false, `stopped regime:health must omit ${field}`);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 300, 'stopped reply must stay under 300 bytes');
  });

  it('propagates stopped-fund state-read errors with startup diagnostics', async () => {
    const startup = { state: 'blocked', error: 'Manual repair required', nextRetryAt: null };
    const errorLog = mock.fn();
    const call = register({
      getStartStatus: () => startup,
      isDryRunFund: () => false,
      fundLabel: (ex, p) => `${ex}/${p}`,
      logger: () => ({ error: errorLog }),
      loadFundRegimeStateReadOnlySafe: () => ({ state: null, error: 'Invalid JSON in regime-state.json' }),
      getMarketDataService: () => assert.fail('must not call getMarketDataService on state error'),
    });

    const reply = await call(IPC_CHANNELS.REGIME_HEALTH);
    assert.deepEqual(reply, {
      success: false,
      ...fund,
      running: false,
      status: null,
      error: 'Invalid JSON in regime-state.json',
      startup,
    });
    assert.equal(errorLog.mock.callCount(), 1);
  });
});
