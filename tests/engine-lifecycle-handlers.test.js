// @ts-check
/**
 * Tests for src/engine/engine-lifecycle-handlers.js (issue #504): the extracted
 * `regime:start` / `regime:stop` IPC handlers.
 *
 * These invoke the real, unmodified `registerEngineLifecycleHandlers`
 * production code through a fake IPC registrar (mirroring
 * src/ipc/ipc-server.js's `onRequest(channel, handler)` surface) — no
 * handler source is copied or re-evaluated here. Only the handlers'
 * *dependencies* (engine factory, market-data functions, persistence,
 * callbacks) are faked, so the handover — engine drained and flushed before
 * the standalone market-data service starts, and that service stopped before
 * an engine is built — is exercised directly instead of only through
 * HTTP-proxy tests (which stub IPC entirely) or isolated market-data-service
 * tests (which never invoke these handlers).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { registerEngineLifecycleHandlers } = require('../src/engine/engine-lifecycle-handlers');
const { interpretFundReply } = require('../src/gateway/runtime-health');
const { createEngineShutdown } = require('../src/engine/engine-shutdown');
const { ENGINE_DOWN_GRACE_MS } = require('../src/gateway/engine-down-alert');
const { fundKey, fundLabel } = require('../src/shared-utils');
const { LIFECYCLE } = require('../src/regime/regime-state-store');

const EXCHANGE = 'coinbase';
const PAIR_A = 'BTC-USD';
const PAIR_B = 'ETH-USD';
const INVALID_PAIR = 'NOPE-USD';

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

/**
 * Fake IPC registrar. Captures the exact handler functions
 * registerEngineLifecycleHandlers registers, keyed by channel, so tests can
 * invoke the real production callbacks directly.
 */
const createFakeRegistry = () => {
  const handlers = new Map();
  return { onRequest: (channel, handler) => handlers.set(channel, handler), handlers };
};

/**
 * Fake regime engine whose start()/stop() outcomes a test controls. Pushes
 * its own start/stop calls into the shared `calls` log (tagged with the
 * fund they belong to) so tests can assert ordering against the
 * market-data-service calls the handlers also make.
 * @param {Array<object>} calls
 * @param {string} exchange
 * @param {string} pair
 * @param {{startResult?: {success: boolean, error?: string, autoClosed?: boolean},
 *   stopResult?: {error?: string}, stopThrows?: Error|null,
 *   status?: {mode?: string, isRunning?: boolean}}} [options]
 */
const createFakeEngine = (calls, exchange, pair, { startResult = { success: true }, stopResult = {}, stopThrows = null, status = { mode: 'RUNNING' } } = {}) => ({
  start: async () => {
    calls.push({ op: 'engine.start', exchange, pair });
    return startResult;
  },
  stop: async () => {
    calls.push({ op: 'engine.stop', exchange, pair });
    if (stopThrows) throw stopThrows;
    return stopResult;
  },
  getStatus: () => status,
  getFillLedger: () => ({ marker: 'fill-ledger', exchange, pair }),
});

/**
 * Build a fresh set of injected dependencies plus a shared ordered `calls`
 * log, so each test can assert exactly which side effects the real
 * regime:start/regime:stop handlers triggered, in what order, without
 * touching real exchanges, disk, or PM2.
 */
const createHarness = (overrides = {}) => {
  const regimeEngines = new Map();
  const runningFlags = new Map(); // fundKey -> boolean
  const lifecycleByKey = new Map(); // fundKey -> lifecycle string
  const invalidKeysExchanges = new Set(); // exchanges whose adapter reports no valid keys
  const calls = []; // ordered log of side-effecting dependency calls
  const marketDataQueues = new Map(); // fundKey -> array of results, shifted per call
  const engineFactories = new Map(); // fundKey -> () => fake engine

  const resolvePair = (exchange, pair) => {
    if (pair === INVALID_PAIR) throw new Error(`Unknown configured fund for ${exchange}: ${pair}`);
    return pair;
  };

  const getFundConfig = (exchange, pair) => ({ exchange, pair, marker: 'fund-config' });

  const getAdapter = (exchange) => ({
    hasValidKeys: () => !invalidKeysExchanges.has(exchange),
  });

  const loadFundRegimeState = (exchange, pair) => ({
    position: { lifecycle: lifecycleByKey.get(fundKey(exchange, pair)) || LIFECYCLE.ACTIVE },
  });

  const createRegimeEngine = (exchange, pair, fundConfig, callbacks) => {
    calls.push({ op: 'createRegimeEngine', exchange, pair, fundConfig, callbacks });
    const factory = engineFactories.get(fundKey(exchange, pair));
    assert.ok(factory, `test harness: no engine factory configured for ${fundKey(exchange, pair)}`);
    return factory();
  };

  const createEngineCallbacks = (exchange, pair) => ({ marker: 'callbacks', exchange, pair });

  const startMarketDataService = async (exchange, pair) => {
    // Record whether the engine still held the fund when the consumer started.
    calls.push({ op: 'startMarketDataService', exchange, pair, engineRegistered: regimeEngines.has(fundKey(exchange, pair)) });
    const queue = marketDataQueues.get(fundKey(exchange, pair)) || [];
    const next = queue.length ? queue.shift() : { success: true };
    if (next instanceof Error) throw next;
    return next;
  };

  const stopMarketDataService = (exchange, pair) => {
    calls.push({ op: 'stopMarketDataService', exchange, pair });
  };

  const invalidateStandaloneLedger = (exchange, pair) => {
    calls.push({ op: 'invalidateStandaloneLedger', exchange, pair });
  };

  const saveRegimeRunningFlag = (exchange, pair, isRunning) => {
    calls.push({ op: 'saveRegimeRunningFlag', exchange, pair, isRunning });
    runningFlags.set(fundKey(exchange, pair), isRunning);
  };

  const deps = {
    regimeEngines,
    resolvePair,
    fundKey,
    fundLabel,
    logger: silentLogger,
    getFundConfig,
    getAdapter,
    loadFundRegimeState,
    LIFECYCLE,
    createRegimeEngine,
    createEngineCallbacks,
    startMarketDataService,
    stopMarketDataService,
    invalidateStandaloneLedger,
    saveRegimeRunningFlag,
  };

  const registry = createFakeRegistry();
  const lifecycle = registerEngineLifecycleHandlers(registry, { ...deps, ...overrides });

  return {
    ...lifecycle,
    start: registry.handlers.get('regime:start'),
    stop: registry.handlers.get('regime:stop'),
    regimeEngines,
    runningFlags,
    lifecycleByKey,
    invalidKeysExchanges,
    calls,
    marketDataQueues,
    engineFactories,
  };
};

/** Index of the first call matching `op` (and optional `pair`), or -1. */
const firstIndex = (calls, op, pair) =>
  calls.findIndex((c) => c.op === op && (pair === undefined || c.pair === pair));

const callsFor = (calls, pair) => calls.filter((c) => c.pair === pair);

const countOf = (calls, op, pair) => calls.filter((c) => c.op === op && c.pair === pair).length;

describe('engine-lifecycle-handlers', () => {
  describe('regime:start', () => {
    it('refuses to start a fund that already has a registered engine', async () => {
      const h = createHarness();
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: false, error: 'Regime engine already running for this fund' });
      assert.equal(firstIndex(h.calls, 'createRegimeEngine'), -1);
    });

    it('refuses to start a closed fund', async () => {
      const h = createHarness();
      h.lifecycleByKey.set(fundKey(EXCHANGE, PAIR_A), LIFECYCLE.CLOSED);

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: false, error: 'Fund is closed — click Reopen in the fund header, then Start', needsOperator: true });
      assert.equal(firstIndex(h.calls, 'createRegimeEngine'), -1);
    });

    // issue #860 — a fund with an interrupted DCA import must never trade on
    // the mixed generation: recovery runs first and an unsafe one blocks.
    it('runs DCA import recovery before starting and refuses when it cannot complete', async () => {
      const recoveries = [];
      const h = createHarness({
        recoverPendingImport: (exchange, pair) => {
          recoveries.push(pair);
          throw new Error('fill-ledger.json changed outside the DCA import');
        },
      });

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(recoveries, [PAIR_A]);
      assert.equal(result.success, false);
      assert.equal(result.needsOperator, true);
      assert.match(result.error, /interrupted DCA import/);
      assert.equal(firstIndex(h.calls, 'createRegimeEngine'), -1);
    });

    it('refuses to start without valid API keys', async () => {
      const h = createHarness();
      h.invalidKeysExchanges.add(EXCHANGE);

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: false, error: 'API keys not configured for this exchange', needsOperator: true });
      assert.equal(firstIndex(h.calls, 'createRegimeEngine'), -1);
    });

    it('returns a sanitized error and registers nothing when the engine factory throws (corrupt ledger)', async () => {
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => {
        throw new Error('regime-state file is corrupted or unreadable: unexpected token');
      });

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.equal(result.success, false);
      assert.match(result.error, /Fill ledger init failed for coinbase\/BTC-USD/);
      assert.doesNotMatch(result.error, /unexpected token/); // internals stay out of the IPC response
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
    });

    it('does not claim a running fund when engine.start() rejects the start', async () => {
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () =>
        createFakeEngine(h.calls, EXCHANGE, PAIR_A, { startResult: { success: false, error: 'exchange unreachable' } }));

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: false, error: 'exchange unreachable' });
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
      assert.equal(firstIndex(h.calls, 'saveRegimeRunningFlag'), -1);
      // Passive monitoring is restored only after the failed engine released the ledger.
      const restoreIdx = firstIndex(h.calls, 'startMarketDataService', PAIR_A);
      assert.ok(restoreIdx > firstIndex(h.calls, 'engine.stop', PAIR_A), 'standalone consumer restored after engine teardown');
      assert.equal(h.calls[restoreIdx].engineRegistered, false);
    });

    it('does not strand a registered engine when engine.start() throws instead of resolving (issue #679 follow-up)', async () => {
      // engine.start() is expected to resolve { success: false, error } on a
      // handled failure (the sibling test above), but an unguarded async call
      // deep in startup recovery (e.g. issue #679 hardened getOrderFills to
      // reject rather than silently return a partial fill set) can still
      // escape it as a genuine rejection. The engine was already registered
      // in regimeEngines before start() was awaited (so regime:stop can find
      // it mid-start) — the handler must still unregister it on a throw, or
      // it is stranded as "already running" forever with no orders watched.
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => ({
        start: async () => { throw new Error('getOrderFills: fills incomplete for order-1: 0.5 of 1.5'); },
        stop: async () => ({}),
        getStatus: () => ({ mode: 'RUNNING' }),
        getFillLedger: () => ({ marker: 'fill-ledger', exchange: EXCHANGE, pair: PAIR_A }),
      }));

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.equal(result.success, false);
      assert.match(result.error, /Engine startup failed for coinbase\/BTC-USD/);
      assert.doesNotMatch(result.error, /fills incomplete/); // internals stay out of the IPC response
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false, 'a thrown start() must not leave the engine registered');
      assert.equal(firstIndex(h.calls, 'saveRegimeRunningFlag'), -1);
      assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 1, 'passive monitoring restored once');

      // A second start attempt must be able to proceed — it must NOT see
      // "already running" from the stranded registration.
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () =>
        createFakeEngine(h.calls, EXCHANGE, PAIR_A, { startResult: { success: true } }));
      const retryResult = await h.start({}, EXCHANGE, PAIR_A);
      assert.equal(retryResult.success, true);
    });

    it('does not claim a running fund when the start auto-closes a drained fund', async () => {
      const cleaned = [];
      const h = createHarness({ cleanupClosedFund: async (...args) => { cleaned.push(args); } });
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () =>
        createFakeEngine(h.calls, EXCHANGE, PAIR_A, { startResult: { success: true, autoClosed: true } }));

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: true, exchange: EXCHANGE, pair: PAIR_A, autoClosed: true });
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
      assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), false);
      assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 0, 'a closed fund gets no passive consumer');
      assert.deepEqual(cleaned, [[EXCHANGE, PAIR_A]]);
    });

    it('on success, transfers the fund from the standalone service to the engine and persists the running flag', async () => {
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.equal(result.success, true);
      assert.equal(result.exchange, EXCHANGE);
      assert.equal(result.pair, PAIR_A);
      assert.deepEqual(result.status, { mode: 'RUNNING' });
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true);
      const stopIdx = firstIndex(h.calls, 'stopMarketDataService', PAIR_A);
      const createIdx = firstIndex(h.calls, 'createRegimeEngine', PAIR_A);
      assert.ok(stopIdx > -1 && stopIdx < createIdx, 'standalone service stopped before the engine starts');
      assert.ok(firstIndex(h.calls, 'invalidateStandaloneLedger', PAIR_A) > stopIdx);
      assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 0, 'no standalone consumer while the engine owns the fund');
      assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), true);
    });

    it('restores passive monitoring when the engine factory throws', async () => {
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => { throw new Error('corrupted ledger'); });

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.equal(result.success, false);
      assert.equal(result.needsOperator, true);
      assert.ok(firstIndex(h.calls, 'startMarketDataService', PAIR_A) > firstIndex(h.calls, 'stopMarketDataService', PAIR_A));
    });

    it('keeps the failed engine as sole owner and starts no consumer when its cleanup fails', async () => {
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () =>
        createFakeEngine(h.calls, EXCHANGE, PAIR_A, { startResult: { success: false, error: 'boom' }, stopThrows: new Error('still owns socket') }));

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.equal(result.success, false);
      assert.equal(result.needsOperator, true);
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true, 'ownership retained');
      assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 0, 'no second writer');
    });

    it('rejects with no side effects when the pair does not resolve to a configured fund', async () => {
      const h = createHarness();

      await assert.rejects(h.start({}, EXCHANGE, INVALID_PAIR));

      assert.equal(h.regimeEngines.size, 0);
      assert.equal(h.calls.length, 0);
    });

    it('leaves an unrelated fund untouched when starting a different pair', async () => {
      const h = createHarness();
      const engineB = createFakeEngine(h.calls, EXCHANGE, PAIR_B);
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_B), engineB);
      h.runningFlags.set(fundKey(EXCHANGE, PAIR_B), true);
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      await h.start({}, EXCHANGE, PAIR_A);

      assert.equal(h.regimeEngines.get(fundKey(EXCHANGE, PAIR_B)), engineB);
      assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_B)), true);
      assert.equal(callsFor(h.calls, PAIR_B).length, 0);
    });

    it('refuses to start while a stopped-fund ledger write owns the files, retryably and with no side effects', async () => {
      let writing = true;
      const h = createHarness({ isFundWriting: (exchange, pair) => writing && exchange === EXCHANGE && pair === PAIR_A });
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      const refused = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(refused, {
        success: false,
        error: 'A ledger write is in progress for this fund — click Start again once it finishes',
        retryable: true,
      });
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
      assert.equal(h.calls.length, 0, 'no engine, market-data, ledger or flag side effects while the write owns the files');

      writing = false;
      const admitted = await h.start({}, EXCHANGE, PAIR_A);
      assert.equal(admitted.success, true, 'the same start succeeds once the write finishes');
    });

    it('unwinds a start whose running-flag handover throws after engine.start() succeeded', async () => {
      const flagWrites = [];
      const h = createHarness({
        saveRegimeRunningFlag: (_exchange, _pair, isRunning) => {
          flagWrites.push(isRunning);
          if (isRunning) throw new Error('EACCES: regime-running flag not writable');
        },
      });
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      const result = await h.start({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, {
        success: false,
        error: 'Engine startup handover failed — operator action required',
        needsOperator: true,
      });
      assert.ok(firstIndex(h.calls, 'engine.start', PAIR_A) > -1, 'engine.start() succeeded before the handover failed');
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false, 'the failed engine is released from the registry');
      assert.ok(firstIndex(h.calls, 'engine.stop', PAIR_A) > firstIndex(h.calls, 'engine.start', PAIR_A), 'the engine is stopped during unwind');
      const restore = h.calls.filter((c) => c.op === 'startMarketDataService' && c.pair === PAIR_A);
      assert.equal(restore.length, 1, 'passive monitoring restored once');
      assert.equal(restore[0].engineRegistered, false, 'monitoring restarts only after the engine is released');
      // The failed handover is the only flag write: unwinding writes no flag of its own.
      assert.deepEqual(flagWrites, [true]);
    });
  });

  describe('regime:stop', () => {
    it('coalesces concurrent stops onto one teardown that waits for beforeStop before stopping the engine', async () => {
      /** @type {PromiseWithResolvers<void>} */
      const backupRecovery = Promise.withResolvers();
      let beforeStopCalls = 0;
      const h = createHarness({
        beforeStop: () => { beforeStopCalls++; return backupRecovery.promise; },
      });
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      const first = h.stop({}, EXCHANGE, PAIR_A);
      const second = h.stop({}, EXCHANGE, PAIR_A);

      // Let any premature continuation run before asserting the engine was held back.
      await settle();
      assert.equal(beforeStopCalls, 1, 'beforeStop runs once for the coalesced stops');
      assert.equal(countOf(h.calls, 'engine.stop', PAIR_A), 0, 'the engine is not stopped before beforeStop settles');

      backupRecovery.resolve();
      const [a, b] = await Promise.all([first, second]);

      assert.equal(a, b);
      assert.equal(a.success, true);
      assert.equal(countOf(h.calls, 'engine.stop', PAIR_A), 1, 'the engine is stopped exactly once');
      assert.ok(firstIndex(h.calls, 'engine.stop', PAIR_A) > -1);
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
    });

    it('returns failure when no engine is registered for the fund', async () => {
      const h = createHarness();

      const result = await h.stop({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: false, error: 'Regime engine not running for this fund' });
      assert.equal(h.calls.length, 0);
    });

    it('drains and flushes the engine before the standalone service starts, then releases ownership', async () => {
      const drains = [];
      const h = createHarness({ drainFundWrites: async (exchange, pair) => { drains.push(pair); return { drained: true }; } });
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      const result = await h.stop({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: true, exchange: EXCHANGE, pair: PAIR_A, stopped: true });
      assert.deepEqual(drains, [PAIR_A]);

      const stopIdx = firstIndex(h.calls, 'engine.stop', PAIR_A);
      const startIdx = firstIndex(h.calls, 'startMarketDataService', PAIR_A);
      const flagIdx = firstIndex(h.calls, 'saveRegimeRunningFlag', PAIR_A);

      assert.ok(stopIdx > -1 && startIdx > -1 && flagIdx > -1);
      assert.ok(stopIdx < startIdx, 'the standalone service starts only after the engine has flushed');
      assert.ok(stopIdx < flagIdx && flagIdx < startIdx, 'stop intent is persisted before the handover (#1552)');
      assert.equal(h.calls[startIdx].engineRegistered, true, 'the engine keeps the fund until the transfer completes');
      assert.ok(firstIndex(h.calls, 'invalidateStandaloneLedger', PAIR_A) > startIdx);

      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
      assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), false);
      assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 1);
    });

    it('keeps an already-stopped fund stopped when a second regime:stop arrives', async () => {
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => createFakeEngine(h.calls, EXCHANGE, PAIR_A));
      assert.equal((await h.start({}, EXCHANGE, PAIR_A)).success, true);
      assert.equal((await h.stop({}, EXCHANGE, PAIR_A)).success, true);

      const second = await h.stop({}, EXCHANGE, PAIR_A);

      assert.deepEqual(second, { success: false, error: 'Regime engine not running for this fund' });
      assert.deepEqual(h.getStartStatus(EXCHANGE, PAIR_A), { state: 'stopped', error: null, nextRetryAt: null });
      const health = interpretFundReply({ success: true, status: { health: { mode: 'STOPPED' }, isRunning: false }, startup: h.getStartStatus(EXCHANGE, PAIR_A) });
      assert.equal(health.status, 'stopped');
      assert.equal(health.startup.state, 'stopped');
    });

    it('keeps a running fund running and records no startup error when its engine fails to stop', async () => {
      const h = createHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => createFakeEngine(h.calls, EXCHANGE, PAIR_A, { stopResult: { error: 'flush failed' } }));
      assert.equal((await h.start({}, EXCHANGE, PAIR_A)).success, true);

      assert.deepEqual(await h.stop({}, EXCHANGE, PAIR_A), { success: false, error: 'flush failed' });
      assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'running');
      assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).error, null);
    });

    for (const [label, makeStopBehavior] of /** @type {const} */ ([
      ['engine.stop() rejects', () => ({ stopThrows: new Error('flush failed') })],
      ['engine.stop() resolves with {error}', () => ({ stopResult: { error: 'flush failed' } })],
    ])) {
      it(`on ${label}: returns failure, retains ownership, starts no second writer, and does not persist false`, async () => {
        const h = createHarness();
        h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createFakeEngine(h.calls, EXCHANGE, PAIR_A, makeStopBehavior()));

        const result = await h.stop({}, EXCHANGE, PAIR_A);

        assert.deepEqual(result, { success: false, error: 'flush failed' });
        assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true, 'entry must be retained after a failed stop');
        assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 0, 'no standalone writer while the engine still owns the ledger');
        assert.equal(firstIndex(h.calls, 'saveRegimeRunningFlag', PAIR_A), -1, 'a failed stop must not persist running=false');
        assert.equal(firstIndex(h.calls, 'invalidateStandaloneLedger', PAIR_A), -1);
      });
    }

    it('publishes writes that finish after stop() saved, before the consumer loads the ledger', async () => {
      const h = createHarness({ drainFundWrites: async () => { h.calls.push({ op: 'drain', pair: PAIR_A }); return { drained: true }; } });
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), {
        ...createFakeEngine(h.calls, EXCHANGE, PAIR_A, { status: { isRunning: true } }),
        flushForBackup: () => h.calls.push({ op: 'flush', pair: PAIR_A }),
      });

      assert.equal((await h.stop({}, EXCHANGE, PAIR_A)).success, true);
      const order = ['engine.stop', 'drain', 'flush', 'startMarketDataService'].map((op) => firstIndex(h.calls, op, PAIR_A));
      assert.ok(order.every((i, n) => i > -1 && (n === 0 || i > order[n - 1])), `stop → drain → flush → consumer, got ${order}`);
    });

    it('does not flush an engine that was never running and keeps ownership when the final flush fails', async () => {
      const notRunning = createHarness();
      let flushed = false;
      notRunning.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), {
        ...createFakeEngine(notRunning.calls, EXCHANGE, PAIR_A, { status: { isRunning: false } }),
        flushForBackup: () => { flushed = true; },
      });
      assert.equal((await notRunning.stop({}, EXCHANGE, PAIR_A)).success, true);
      assert.equal(flushed, false, 'a partially started, unrecovered engine must not overwrite disk');

      const failing = createHarness();
      failing.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), {
        ...createFakeEngine(failing.calls, EXCHANGE, PAIR_A, { status: { isRunning: true } }),
        flushForBackup: () => { throw new Error('ENOSPC'); },
      });
      assert.deepEqual(await failing.stop({}, EXCHANGE, PAIR_A), { success: false, error: 'ENOSPC' });
      assert.equal(failing.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true);
      assert.equal(countOf(failing.calls, 'startMarketDataService', PAIR_A), 0);
    });

    it('retains ownership and starts no consumer when accepted fund writes cannot be confirmed drained', async () => {
      const h = createHarness({ drainFundWrites: async () => ({ drained: false }) });
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      const result = await h.stop({}, EXCHANGE, PAIR_A);

      assert.deepEqual(result, { success: false, error: 'Fund writers are still draining' });
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true);
      assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 0);
      assert.equal(firstIndex(h.calls, 'saveRegimeRunningFlag', PAIR_A), -1);
    });

    for (const [label, outcome] of [
      ['reports failure (corrupt ledger the flush could not repair)', { success: false, error: 'ledger corrupt' }],
      ['rejects', new Error('candles unavailable')],
    ]) {
      it(`still completes the stop when the post-stop consumer ${label}`, async () => {
        const h = createHarness();
        h.marketDataQueues.set(fundKey(EXCHANGE, PAIR_A), [outcome]);
        h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createFakeEngine(h.calls, EXCHANGE, PAIR_A));

        const result = await h.stop({}, EXCHANGE, PAIR_A);

        // The operator's stop intent wins: a missing passive consumer is
        // reported via warning logs, not surfaced as a failed stop.
        assert.deepEqual(result, { success: true, exchange: EXCHANGE, pair: PAIR_A, stopped: true });
        assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 1, 'one attempt, after the flush');
        assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
        assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), false);
      });
    }

    it('rejects with no side effects when the pair does not resolve to a configured fund', async () => {
      const h = createHarness();
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createFakeEngine(h.calls, EXCHANGE, PAIR_A));

      await assert.rejects(h.stop({}, EXCHANGE, INVALID_PAIR));

      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true);
      assert.equal(h.calls.length, 0);
    });

    it('leaves an unrelated fund untouched when stopping a different pair', async () => {
      const h = createHarness();
      const engineA = createFakeEngine(h.calls, EXCHANGE, PAIR_A);
      const engineB = createFakeEngine(h.calls, EXCHANGE, PAIR_B);
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), engineA);
      h.regimeEngines.set(fundKey(EXCHANGE, PAIR_B), engineB);
      h.runningFlags.set(fundKey(EXCHANGE, PAIR_B), true);

      await h.stop({}, EXCHANGE, PAIR_A);

      assert.equal(h.regimeEngines.get(fundKey(EXCHANGE, PAIR_B)), engineB);
      assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_B)), true);
      assert.equal(callsFor(h.calls, PAIR_B).length, 0);
    });

    // issue #1552 — the handover to the standalone consumer can take minutes
    // on a slow exchange. A restart inside it must not resume the fund on the
    // next boot, nor flush the stopped engine's stale ledger over fills the
    // consumer recovered.
    describe('restart during the standalone handover (#1552)', () => {
      /** A fund engine that reports isRunning until stop() and flushes into `calls`. */
      const createStatefulEngine = (calls) => {
        let running = true;
        return {
          start: async () => ({ success: true }),
          stop: async () => { calls.push({ op: 'engine.stop', pair: PAIR_A }); running = false; return {}; },
          getStatus: () => ({ isRunning: running }),
          flushForBackup: () => calls.push({ op: 'flush', pair: PAIR_A, running }),
        };
      };

      it('clears the running flag before the handover completes', async () => {
        const handover = Promise.withResolvers();
        const h = createHarness({
          startMarketDataService: async (exchange, pair) => {
            h.calls.push({ op: 'startMarketDataService', pair });
            return handover.promise;
          },
        });
        h.runningFlags.set(fundKey(EXCHANGE, PAIR_A), true);
        h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createStatefulEngine(h.calls));

        const stopping = h.stop({}, EXCHANGE, PAIR_A);
        await settle();

        assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 1, 'handover is in progress');
        assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), false, 'stop intent is durable before the handover resolves');
        assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true, 'the engine still holds the fund during the transfer');

        handover.resolve({ success: true });
        assert.equal((await stopping).success, true);
        assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
        assert.equal(countOf(h.calls, 'saveRegimeRunningFlag', PAIR_A), 1, 'the flag is written once');
      });

      it('a shutdown during a pending handover leaves the flag cleared and does not flush the stopped engine', async () => {
        const handover = Promise.withResolvers();
        const h = createHarness({
          startMarketDataService: async (exchange, pair) => {
            h.calls.push({ op: 'startMarketDataService', pair });
            return handover.promise;
          },
        });
        h.runningFlags.set(fundKey(EXCHANGE, PAIR_A), true);
        h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createStatefulEngine(h.calls));
        // A second fund that is genuinely running still owes its final flush.
        let otherFlushed = 0;
        h.regimeEngines.set(fundKey(EXCHANGE, PAIR_B), {
          stop: async () => ({}),
          getStatus: () => ({ isRunning: true }),
          flushForBackup: () => { otherFlushed++; },
        });

        void h.stop({}, EXCHANGE, PAIR_A);
        await settle();
        assert.equal(countOf(h.calls, 'flush', PAIR_A), 1, 'stopFund published the final generation once');

        const exitCodes = [];
        const coordinator = createEngineShutdown({
          regimeEngines: h.regimeEngines,
          cancelStarts: h.cancelStarts,
          settleStarts: h.settleStarts,
          // The accepted regime:stop never finishes inside the IPC drain window.
          drainPendingWrites: async () => ({ drained: false, pending: [{ label: 'ipc:regime:stop' }] }),
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          exit: (code) => exitCodes.push(code),
          watchdogMs: 1000,
        });
        await coordinator.shutdown('SIGTERM');

        assert.deepEqual(exitCodes, [0]);
        assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), false, 'the fund must not auto-resume on the next boot');
        assert.equal(countOf(h.calls, 'flush', PAIR_A), 1, 'shutdown must not flush the already-stopped engine');
        assert.equal(otherFlushed, 1, 'running engines still receive the post-drain flush');
        handover.resolve({ success: true });
      });

      it('keeps the stopped engine registered and starts no consumer when the flag write fails', async () => {
        const h = createHarness({
          saveRegimeRunningFlag: () => { throw new Error('EACCES'); },
        });
        h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), createStatefulEngine(h.calls));

        await assert.rejects(h.stop({}, EXCHANGE, PAIR_A), /EACCES/);

        assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true, 'retrying Stop completes the handover');
        assert.equal(countOf(h.calls, 'startMarketDataService', PAIR_A), 0);
      });
    });
  });
});

const settle = () => new Promise(resolve => setImmediate(resolve));
const retryHarness = (overrides = {}) => {
  // Retry timers and the one outage-alert timer are told apart by their delay
  // (no backoff step equals the alert grace period).
  const timers = new Map();
  const alertTimers = new Map();
  const alerts = [];
  let timerId = 0;
  const h = createHarness({
    setTimer: (run, delay) => {
      const id = ++timerId;
      (delay === ENGINE_DOWN_GRACE_MS ? alertTimers : timers).set(id, { run, delay });
      return id;
    },
    clearTimer: id => { timers.delete(id); alertTimers.delete(id); },
    isPaused: () => false,
    alert: (exchange, message, data) => alerts.push({ exchange, message, data }),
    ...overrides,
  });
  const runNext = async (map) => {
    const [id, timer] = map.entries().next().value;
    map.delete(id);
    timer.run();
    await settle();
  };
  return {
    ...h,
    timers,
    alertTimers,
    alerts,
    fire: () => runNext(timers),
    /** The two-minute grace period ran out. */
    expireGrace: () => runNext(alertTimers),
  };
};

describe('automatic fund startup supervision', () => {
  it('isolates a transient failure, cleans it before retry, and recovers once', async () => {
    const h = retryHarness();
    /** @type {PromiseWithResolvers<void>} */
    const cleanup = Promise.withResolvers();
    let attempts = 0;
    h.runningFlags.set(fundKey(EXCHANGE, PAIR_A), true);
    h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => {
      attempts++;
      return attempts === 1 ? {
        start: async () => { throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }); },
        stop: () => cleanup.promise,
      } : createFakeEngine(h.calls, EXCHANGE, PAIR_A);
    });
    h.engineFactories.set(fundKey(EXCHANGE, PAIR_B), () => createFakeEngine(h.calls, EXCHANGE, PAIR_B));
    const failed = h.autoResumeFund(EXCHANGE, PAIR_A);
    await settle();
    assert.equal(h.timers.size, 0, 'no retry before failed ownership is released');
    assert.equal((await h.start({}, EXCHANGE, PAIR_A)).success, false);
    assert.equal((await h.autoResumeFund(EXCHANGE, PAIR_B)).success, true);
    cleanup.resolve();
    assert.equal((await failed).success, false);
    assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), true);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'retrying');
    assert.equal(h.timers.size, 1);
    assert.equal([...h.timers.values()][0].delay, 5000);
    await h.fire();
    assert.equal(attempts, 2);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'running');
    assert.equal(h.timers.size, 0);
  });

  for (const mode of ['stop', 'shutdown']) {
    it(`${mode} fences a late successful start and prevents replacement until cleanup`, async () => {
      const h = retryHarness();
      const ready = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const cleaned = Promise.withResolvers();
      let stops = 0;
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => ({ start: () => ready.promise, stop: () => { stops++; return cleaned.promise; } }));
      const started = h.autoResumeFund(EXCHANGE, PAIR_A);
      await settle();
      const stopped = mode === 'stop' ? h.stop({}, EXCHANGE, PAIR_A) : h.cancelStarts({ shutdown: true });
      ready.resolve({ success: true });
      await settle();
      assert.equal(stops, 1);
      assert.equal((await h.start({}, EXCHANGE, PAIR_A)).success, false);
      cleaned.resolve();
      await Promise.all([started, stopped]);
      assert.equal(h.regimeEngines.size, 0);
      assert.equal(h.timers.size, 0);
      assert.equal(h.calls.some(c => c.op === 'saveRegimeRunningFlag' && c.isRunning), false);
    });
  }

  it('cancels a retry on explicit stop and lets a manual start replace a pending retry', async () => {
    const h = retryHarness();
    let attempts = 0;
    h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => ({ start: async () => { attempts++; throw new Error('fetch failed'); }, stop: async () => {} }));
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    assert.equal(h.timers.size, 1);
    const staleCallback = [...h.timers.values()][0].run;
    assert.equal((await h.stop({}, EXCHANGE, PAIR_A)).success, true);
    staleCallback();
    await settle();
    assert.equal(attempts, 1);
    assert.equal(h.runningFlags.get(fundKey(EXCHANGE, PAIR_A)), false);
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    await h.start({}, EXCHANGE, PAIR_A);
    assert.equal(attempts, 3);
    // The replaced timer is gone; the failed manual Start keeps retrying (#3735).
    assert.equal(h.timers.size, 1);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'retrying');
    await h.cancelStarts({ shutdown: true });
  });

  it('caps exponential retry delays and keeps one timer', async () => {
    const h = retryHarness();
    h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => ({ start: async () => { throw new Error('fetch failed'); }, stop: async () => {} }));
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]) {
      assert.equal(h.timers.size, 1);
      assert.equal([...h.timers.values()][0].delay, delay);
      await h.fire();
    }
    await h.cancelStarts({ shutdown: true });
  });

  for (const failure of ['corrupt', 'auth', 'cleanup']) {
    it(`blocks ${failure} failures without releasing unsafe ownership or retrying`, async () => {
      const h = retryHarness();
      h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => {
        if (failure === 'corrupt') throw new Error('corrupted ledger');
        return { start: async () => { throw Object.assign(new Error(failure === 'auth' ? 'unauthorized' : 'fetch failed'), { status: failure === 'auth' ? 401 : 503 }); }, stop: async () => { if (failure === 'cleanup') throw new Error('still owns socket'); } };
      });
      await h.autoResumeFund(EXCHANGE, PAIR_A);
      assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'blocked');
      assert.equal(h.timers.size, 0);
      assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), failure === 'cleanup');
    });
  }
});


it('holds retry ownership while accepted fund callbacks drain', async () => {
  const drain = Promise.withResolvers();
  const h = retryHarness({ drainFundWrites: () => drain.promise });
  h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => ({ start: async () => { throw new Error('fetch failed'); }, stop: async () => {} }));
  const started = h.autoResumeFund(EXCHANGE, PAIR_A);
  await settle();
  assert.equal(h.regimeEngines.size, 1);
  assert.equal(h.timers.size, 0);
  assert.equal((await h.start({}, EXCHANGE, PAIR_A)).success, false);
  drain.resolve({ drained: true });
  await started;
  assert.equal(h.regimeEngines.size, 0);
  assert.equal(h.timers.size, 1);
});

it('defers retries during maintenance and backup pause even after the maintenance TTL ends', async () => {
  const { setEngineMaintenance, setEngineBackupPaused } = require('../src/engine/engine-maintenance');
  const h = retryHarness({ isPaused: undefined });
  let attempts = 0;
  h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => ({ start: async () => { attempts++; throw new Error('fetch failed'); }, stop: async () => {} }));
  try {
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    setEngineMaintenance({ active: true, kind: 'backup', reason: 'backup test' });
    await h.fire();
    assert.equal(attempts, 1);
    setEngineBackupPaused(true);
    setEngineMaintenance({ active: false });
    await h.fire();
    assert.equal(attempts, 1);
    setEngineBackupPaused(false);
    await h.fire();
    assert.equal(attempts, 2);
  } finally {
    setEngineMaintenance({ active: false });
    setEngineBackupPaused(false);
    await h.cancelStarts({ shutdown: true });
  }
});

it('admits the internal backup-resume start while paused but defers its retries (#1025)', async () => {
  let paused = true;
  const h = retryHarness({ isPaused: () => paused });
  let attempts = 0;
  h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => ({ start: async () => { attempts++; throw new Error('fetch failed'); }, stop: async () => {} }));
  assert.equal((await h.autoResumeFund(EXCHANGE, PAIR_A)).success, false);
  assert.equal(attempts, 0, 'public automatic starts stay gated');
  await h.resumeAfterBackup(EXCHANGE, PAIR_A);
  assert.equal(attempts, 1);
  assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'retrying');
  await h.fire();
  assert.equal(attempts, 1, 'retry waits for the pause to end');
  assert.equal(h.timers.size, 1);
  paused = false;
  await h.fire();
  assert.equal(attempts, 2);
  assert.equal(h.timers.size, 1, 'still one timer per fund');
  await h.cancelStarts({ shutdown: true });
  assert.equal(h.timers.size, 0);
});

describe('expectedDryRun admission guard', () => {
  it('rejects regime:start with 409 when mode drifted without side effects or creating supervisor entry', async () => {
    const h = createHarness({
      getFundConfig: (exchange, pair) => ({ exchange, pair, dryRun: false }),
      isDryRunFund: () => false,
    });
    h.engineFactories.set(fundKey(EXCHANGE, PAIR_A), () => createFakeEngine(h.calls, EXCHANGE, PAIR_A));

    const rejected = await h.start({ expectedDryRun: true }, EXCHANGE, PAIR_A);
    assert.equal(rejected.success, false);
    assert.equal(rejected.statusCode, 409);
    assert.match(rejected.error, /Fund mode is Live, expected Dry-Run/);
    assert.equal(h.calls.length, 0);
    assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), false);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A), null);

    const badPayload = await h.start({ expectedDryRun: 'true' }, EXCHANGE, PAIR_A);
    assert.equal(badPayload.success, false);
    assert.equal(badPayload.statusCode, 400);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A), null);

    // Matching expectedDryRun succeeds and passes the verified config snapshot
    const ok = await h.start({ expectedDryRun: false }, EXCHANGE, PAIR_A);
    assert.equal(ok.success, true);
    assert.equal(countOf(h.calls, 'createRegimeEngine', PAIR_A), 1);
    assert.equal(countOf(h.calls, 'engine.start', PAIR_A), 1);
  });

  it('preserves the exact matching config snapshot verified in supervisor for createRegimeEngine', async () => {
    let configReads = 0;
    const firstSnapshot = { exchange: EXCHANGE, pair: PAIR_A, dryRun: true, tag: 'verified-snapshot' };
    const driftedSnapshot = { exchange: EXCHANGE, pair: PAIR_A, dryRun: false, tag: 'drifted-snapshot' };
    /** @type {any} */
    let receivedConfig = null;
    const h = createHarness({
      getFundConfig: () => {
        configReads++;
        return configReads === 1 ? firstSnapshot : driftedSnapshot;
      },
      isDryRunFund: () => configReads <= 1,
      createRegimeEngine: (exchange, pair, fundConfig) => {
        receivedConfig = fundConfig;
        return createFakeEngine(h.calls, exchange, pair);
      },
    });

    const ok = await h.start({ expectedDryRun: true }, EXCHANGE, PAIR_A);
    assert.equal(ok.success, true);
    assert.equal(configReads, 1, 'getFundConfig must be read once and reused from supervisor');
    assert.strictEqual(receivedConfig, firstSnapshot);
  });

  it('rejects regime:stop with 409 when running engine mode mismatches expectedDryRun without calling beforeStop', async () => {
    let beforeStopCalls = 0;
    const h = createHarness({
      beforeStop: () => { beforeStopCalls++; },
    });
    const engine = {
      ...createFakeEngine(h.calls, EXCHANGE, PAIR_A, { status: { mode: 'RUNNING', isRunning: true } }),
      isDryRun: false,
    };
    h.regimeEngines.set(fundKey(EXCHANGE, PAIR_A), engine);

    const rejected = await h.stop({ expectedDryRun: true }, EXCHANGE, PAIR_A);
    assert.equal(rejected.success, false);
    assert.equal(rejected.statusCode, 409);
    assert.match(rejected.error, /Fund mode is Live, expected Dry-Run/);
    assert.equal(beforeStopCalls, 0);
    assert.equal(countOf(h.calls, 'engine.stop', PAIR_A), 0);
    assert.equal(h.regimeEngines.has(fundKey(EXCHANGE, PAIR_A)), true);

    const ok = await h.stop({ expectedDryRun: false }, EXCHANGE, PAIR_A);
    assert.equal(ok.success, true);
    assert.equal(beforeStopCalls, 1);
    assert.equal(countOf(h.calls, 'engine.stop', PAIR_A), 1);
  });

  for (const kind of ['auto', 'backup']) {
    it(`leaves pending LIVE ${kind}-resume retry timer, running flag, and entry unchanged on stale PAPER stop/start`, async () => {
      let beforeStopCalls = 0;
      let shouldFail = true;
      const h = retryHarness({
        getFundConfig: (exchange, pair) => ({ exchange, pair, dryRun: false }),
        isDryRunFund: () => false,
        beforeStop: () => { beforeStopCalls++; },
      });
      const key = fundKey(EXCHANGE, PAIR_A);
      h.runningFlags.set(key, true);
      h.engineFactories.set(key, () => (shouldFail
        ? { start: async () => { throw new Error('fetch failed'); }, stop: async () => {} }
        : { ...createFakeEngine(h.calls, EXCHANGE, PAIR_A), isDryRun: false }));

      if (kind === 'auto') {
        await h.autoResumeFund(EXCHANGE, PAIR_A);
      } else {
        await h.resumeAfterBackup(EXCHANGE, PAIR_A);
      }

      assert.equal(h.timers.size, 1);
      const [initialTimerId] = [...h.timers.keys()];
      const initialStatus = h.getStartStatus(EXCHANGE, PAIR_A);
      assert.equal(initialStatus?.state, 'retrying');
      assert.equal(h.runningFlags.get(key), true);

      // 1) Stale PAPER stop (expectedDryRun=true) must reject 409 before beforeStop/cancel/flag clear
      const stopRejected = await h.stop({ expectedDryRun: true }, EXCHANGE, PAIR_A);
      assert.equal(stopRejected.success, false);
      assert.equal(stopRejected.statusCode, 409);
      assert.match(stopRejected.error, /Fund mode is Live, expected Dry-Run/);
      assert.equal(beforeStopCalls, 0);
      assert.equal(h.timers.size, 1);
      assert.equal([...h.timers.keys()][0], initialTimerId);
      assert.equal(h.runningFlags.get(key), true);
      assert.deepEqual(h.getStartStatus(EXCHANGE, PAIR_A), initialStatus);

      // 2) Stale PAPER start (expectedDryRun=true) must reject 409 before cancelling/replacing entry
      const startRejected = await h.start({ expectedDryRun: true }, EXCHANGE, PAIR_A);
      assert.equal(startRejected.success, false);
      assert.equal(startRejected.statusCode, 409);
      assert.match(startRejected.error, /Fund mode is Live, expected Dry-Run/);
      assert.equal(h.timers.size, 1);
      assert.equal([...h.timers.keys()][0], initialTimerId);
      assert.equal(h.runningFlags.get(key), true);
      assert.deepEqual(h.getStartStatus(EXCHANGE, PAIR_A), initialStatus);

      // 3) Preserved retry timer still recovers and starts the LIVE engine
      shouldFail = false;
      await h.fire();
      assert.equal(h.timers.size, 0);
      assert.equal(h.regimeEngines.has(key), true);
      assert.equal(h.getStartStatus(EXCHANGE, PAIR_A)?.state, 'running');
      assert.equal(h.runningFlags.get(key), true);
    });
  }

  it('cancels pending LIVE retry on matching expectedDryRun=false stop', async () => {
    let beforeStopCalls = 0;
    const h = retryHarness({
      getFundConfig: (exchange, pair) => ({ exchange, pair, dryRun: false }),
      isDryRunFund: () => false,
      beforeStop: () => { beforeStopCalls++; },
    });
    const key = fundKey(EXCHANGE, PAIR_A);
    h.runningFlags.set(key, true);
    h.engineFactories.set(key, () => ({ start: async () => { throw new Error('fetch failed'); }, stop: async () => {} }));

    await h.autoResumeFund(EXCHANGE, PAIR_A);
    assert.equal(h.timers.size, 1);

    const stopped = await h.stop({ expectedDryRun: false }, EXCHANGE, PAIR_A);
    assert.equal(stopped.success, true);
    assert.equal(beforeStopCalls, 1);
    assert.equal(h.timers.size, 0);
    assert.equal(h.runningFlags.get(key), false);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A)?.state, 'stopped');
  });
});

describe('alerts for an automatically started fund that does not start (#3735)', () => {
  const KEY = fundKey(EXCHANGE, PAIR_A);
  const SECRET_PATH = '/Users/someone/data/coinbase/BTC-USD/regime-state.json';

  /** A fund whose engine start fails with `h.failure` until it is set to null. */
  const outage = (failure, overrides = {}) => {
    const h = retryHarness(overrides);
    const box = { failure, attempts: 0 };
    h.engineFactories.set(KEY, () => ({
      start: async () => {
        box.attempts++;
        if (box.failure) throw box.failure;
        return { success: true };
      },
      stop: async () => {},
      getStatus: () => ({ isRunning: !box.failure }),
    }));
    return Object.assign(h, { box });
  };
  const network = () => new Error(`fetch failed reading ${SECRET_PATH}`);
  const refused = () => Object.assign(new Error(`API 401 at ${SECRET_PATH}`), { status: 401 });
  const actions = h => h.alerts.map(a => a.data.action);

  const assertFixedText = (h) => {
    for (const alert of h.alerts) {
      assert.equal(alert.exchange, EXCHANGE);
      assert.ok(alert.message.includes(PAIR_A), alert.message);
      assert.deepEqual(Object.keys(alert.data).sort(), ['action', 'pair']);
      assert.doesNotMatch(JSON.stringify(alert), /Users|regime-state|fetch failed|401/);
    }
  };

  it('sends one alert when a start is blocked, and leaves no timer', async () => {
    const h = outage(refused());
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'blocked');
    assert.deepEqual(actions(h), ['fund-start-blocked']);
    assertFixedText(h);
    assert.equal(h.timers.size, 0);
    assert.equal(h.alertTimers.size, 0);
  });

  it('sends nothing when a retry succeeds inside the grace period', async () => {
    const h = outage(network());
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    assert.equal(h.alertTimers.size, 1);
    h.box.failure = null;
    await h.fire();
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'running');
    assert.deepEqual(h.alerts, []);
    assert.equal(h.timers.size, 0);
    assert.equal(h.alertTimers.size, 0);
  });

  it('sends one alert and one follow-up for a longer outage', async () => {
    const h = outage(network());
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    await h.fire();
    assert.equal(h.alertTimers.size, 1, 'the grace period runs from the first attempt, not from each retry');
    await h.expireGrace();
    assert.deepEqual(actions(h), ['fund-start-stalled']);
    await h.fire();
    assert.deepEqual(actions(h), ['fund-start-stalled']);
    assert.equal(h.alertTimers.size, 0);
    h.box.failure = null;
    await h.fire();
    assert.deepEqual(actions(h), ['fund-start-stalled', 'fund-start-recovered']);
    assertFixedText(h);
    assert.equal(h.timers.size, 0);
    assert.equal(h.alertTimers.size, 0);
  });

  it('does not alert again when an alerted outage then blocks', async () => {
    const h = outage(network());
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    await h.expireGrace();
    h.box.failure = refused();
    await h.fire();
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'blocked');
    assert.deepEqual(actions(h), ['fund-start-stalled']);
    assert.equal(h.timers.size, 0);
    assert.equal(h.alertTimers.size, 0);
  });

  it('alerts when the first attempt is still running after the grace period', async () => {
    const h = retryHarness();
    const ready = Promise.withResolvers();
    h.engineFactories.set(KEY, () => ({ start: () => ready.promise, stop: async () => {}, getStatus: () => ({}) }));
    const started = h.autoResumeFund(EXCHANGE, PAIR_A);
    await settle();
    await h.expireGrace();
    assert.deepEqual(actions(h), ['fund-start-stalled']);
    ready.resolve({ success: true });
    await started;
    assert.deepEqual(actions(h), ['fund-start-stalled', 'fund-start-recovered']);
  });

  for (const [name, cancel] of /** @type {Array<[string, (h: any) => Promise<any>]>} */ ([
    ['Stop', h => h.stop({}, EXCHANGE, PAIR_A)],
    ['cancelAll', h => h.cancelStarts({ clearDesired: true })],
    ['shutdown', h => h.cancelStarts({ shutdown: true })],
  ])) {
    for (const alerted of [false, true]) {
      it(`${name} sends nothing and leaves no timer (alert already sent: ${alerted})`, async () => {
        const h = outage(network());
        await h.autoResumeFund(EXCHANGE, PAIR_A);
        if (alerted) await h.expireGrace();
        const sent = h.alerts.length;
        await cancel(h);
        assert.equal(h.alerts.length, sent);
        assert.equal(h.timers.size, 0);
        assert.equal(h.alertTimers.size, 0);
      });
    }
  }

  for (const alerted of [false, true]) {
    it(`a manual Start that fails on the network keeps retrying the same outage (alert already sent: ${alerted})`, async () => {
      const h = outage(network());
      await h.autoResumeFund(EXCHANGE, PAIR_A);
      if (alerted) await h.expireGrace();
      assert.equal((await h.start({}, EXCHANGE, PAIR_A)).success, false);
      assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'retrying');
      assert.equal(h.timers.size, 1);
      assert.equal(h.alertTimers.size, alerted ? 0 : 1, 'the first attempt time is carried over, not restarted');
      if (!alerted) await h.expireGrace();
      assert.deepEqual(actions(h), ['fund-start-stalled']);
      h.box.failure = null;
      await h.fire();
      assert.deepEqual(actions(h), ['fund-start-stalled', 'fund-start-recovered']);
    });
  }

  it('a manual Start from blocked is a plain manual start: no retry and no alert', async () => {
    const h = outage(refused());
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    h.box.failure = network();
    await h.start({}, EXCHANGE, PAIR_A);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'blocked');
    assert.equal(h.timers.size, 0);
    assert.equal(h.alertTimers.size, 0);
    h.box.failure = null;
    await h.start({}, EXCHANGE, PAIR_A);
    assert.deepEqual(actions(h), ['fund-start-blocked']);
  });

  it('a manual Start that is refused keeps the retry it replaced', async () => {
    const h = retryHarness();
    let result = { success: false, error: 'fetch failed' };
    h.engineFactories.set(KEY, () => ({ start: async () => result, stop: async () => {}, getStatus: () => ({}) }));
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    result = /** @type {any} */ ({ success: false, statusCode: 409, error: 'Refused' });
    assert.equal((await h.start({}, EXCHANGE, PAIR_A)).statusCode, 409);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'retrying');
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).error, 'fetch failed');
    assert.equal(h.timers.size, 1);
    assert.equal(h.alertTimers.size, 1);
  });

  it('treats a refused automatic retry as before, even after a manual Start joined the outage', async () => {
    const h = retryHarness();
    let result = /** @type {any} */ ({ success: false, error: 'fetch failed' });
    h.engineFactories.set(KEY, () => ({ start: async () => result, stop: async () => {}, getStatus: () => ({}) }));
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    await h.start({}, EXCHANGE, PAIR_A);
    result = { success: false, statusCode: 409, error: 'Refused' };
    await h.fire();
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'stopped');
    assert.equal(h.timers.size, 0);
    assert.equal(h.alertTimers.size, 0);
  });

  it('does not repeat an alert the start attempt already sent (unreadable saved state)', async () => {
    const h = retryHarness();
    h.engineFactories.set(KEY, () => ({
      start: async () => ({ success: false, error: `unreadable ${SECRET_PATH}`, needsOperator: true, alerted: true }),
      stop: async () => {},
      getStatus: () => ({}),
    }));
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    assert.equal(h.getStartStatus(EXCHANGE, PAIR_A).state, 'blocked');
    assert.deepEqual(h.alerts, []);
    assert.equal(h.alertTimers.size, 0);
  });

  it('alerts once when the saved state throws before the engine is built', async () => {
    const h = retryHarness({ loadFundRegimeState: () => { throw new Error(`corrupted ${SECRET_PATH}`); } });
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    assert.deepEqual(actions(h), ['fund-start-blocked']);
    assertFixedText(h);
  });

  it('reports each change of the start state so a stopped status can be pushed', async () => {
    let paused = false;
    const seen = [];
    let read = /** @type {(exchange: string, pair: string) => any} */ (() => null);
    const h = outage(network(), {
      isPaused: () => paused,
      onStartStateChange: (exchange, pair) => seen.push(read(exchange, pair)?.state),
    });
    read = h.getStartStatus;
    await h.autoResumeFund(EXCHANGE, PAIR_A);
    assert.deepEqual(seen, ['starting', 'retrying']);
    seen.length = 0;
    paused = true;
    await h.fire();
    assert.deepEqual(seen, ['retrying'], 'a deferred retry has a new time');
    seen.length = 0;
    await h.stop({}, EXCHANGE, PAIR_A);
    assert.deepEqual(seen, ['stopped']);
  });
});
