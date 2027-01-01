const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const protocol = require('../src/ipc/ipc-protocol');
const { apps } = require('../ecosystem.config.cjs');
const engineMainPath = require.resolve('../src/engine/engine-main');
const ipcServerPath = require.resolve('../src/ipc/ipc-server');

// Modules the harness runs for real. Load them before any fake is installed so
// they bind their real dependencies, and keep the real lifecycle registration
// for the fake that wraps it.
const { createTransactionsReadView } = require('../src/ledger/transactions-regime-query');
const { registerEngineLifecycleHandlers: registerLifecycleHandlers } = require('../src/engine/engine-lifecycle-handlers');
const { createRealtimeProxy } = require('../src/ipc/realtime-proxy');
const { createBtcTickListener } = require('../src/btc-tick-filter');
const { createMarketDataRegistry } = require('../src/engine/market-data-registry');
const { registerEngineBackupHandlers } = require('../src/engine/engine-backup-window');
const engineMaintenance = require('../src/engine/engine-maintenance');
const chartData = require('../src/storage/chart-data-buffer');
const { createIsolatedDataDir } = require('./test-data-dir');
const { useVirtualClock } = require('./virtual-clock');
const { getExchangeKeysPath } = require('../src/config/fund-paths');
require('../src/ledger/unaccounted-fills-jobs');
require('../src/ipc/regime-ipc-handlers');
require('../src/gateway/ai-security');

/**
 * Load a production module with some of its dependencies replaced through
 * `require.cache`. Every module first loaded inside the window (the target and
 * any real dependency it pulls in) is evicted afterwards, so no fake leaks into
 * a later harness or test; a module a test does not fake loads for real.
 */
const requireWithFakes = (target, fakes) => {
  const before = new Set(Object.keys(require.cache));
  const replaced = new Map();
  for (const [request, exports] of Object.entries(fakes)) {
    const filename = require.resolve(request);
    replaced.set(filename, require.cache[filename]);
    require.cache[filename] = { id: filename, filename, loaded: true, exports, children: [], paths: [] };
  }
  try {
    return require(target);
  } finally {
    for (const key of Object.keys(require.cache)) if (!before.has(key)) delete require.cache[key];
    for (const [filename, original] of replaced) if (original) require.cache[filename] = original;
  }
};

// Run the engine with fake listeners, exchange adapters, config and ledgers.
// The stopped-fund fixture can opt into real backup handlers and chart buffering.
const createHarness = (exchange = 'coinbase', failFirst = false, stopped = false, { marketData, loadCredentials = () => { throw new Error('API keys not configured'); }, adapterFactory = null, recoverDcaImport = () => ({ recovered: false }), chartRemovalGate = null, fundState = () => ({ state: null, error: null }), resolveConfiguredPair = (_, pair) => ({ pair }) } = {}) => {
  const servers = [];
  const logs = [];
  const calls = [];
  const constructedPairs = [];
  const autoResumedPairs = [];
  const marketEvents = [];
  const chartRemovals = [];
  // One ordered log across teardown steps and outbound frames, for ordering assertions.
  const events = [];
  const owners = new Map();
  const hooks = {};
  const runningFlags = [];
  class MockServer extends EventEmitter {
    constructor(options) { super(); this.options = options; this.closed = false; servers.push(this); }
    bind() {
      if (owners.has(this.options.port)) {
        this.emit('error', Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }));
        return;
      }
      owners.set(this.options.port, this);
      this.emit('listening');
    }
    close(callback) {
      this.closed = true;
      if (owners.get(this.options.port) === this) owners.delete(this.options.port);
      this.emit('close');
      callback?.();
    }
  }
  const logger = { info: (message) => logs.push(message), warn: () => {}, error: () => {} };
  const ipcDependencies = {
    '../src/ipc/ws-server': { ...require('../src/ipc/ws-server'), WebSocketServer: MockServer },
    '../src/storage/pending-writes': { trackPendingWrite: (_, run) => Promise.resolve().then(run) },
    '../src/logger': { createContextLogger: () => logger },
    '../src/engine/engine-maintenance': marketData ? engineMaintenance : { setEngineMaintenance: () => { calls.push('maintenance'); }, refuseDuringMaintenance: () => null },
  };
  const { createIPCServer } = requireWithFakes(ipcServerPath, ipcDependencies);
  const ipcOptions = {};
  const ipc = createIPCServer(12345, 'test', ipcOptions);
  const send = (type, channel, payload = {}) => {
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.bufferedAmount = 0;
    socket.sendEncoded = (frame, callback) => {
      const message = JSON.parse(String(frame.subarray(frame[1] < 126 ? 2 : frame[1] === 126 ? 4 : 10)));
      socket.frames.push(message);
      events.push(`frame:${message.channel}`);
      callback?.();
    };
    socket.frames = [];
    socket.close = () => {};
    socket.terminate = () => {};
    servers.at(-1).emit('connection', socket);
    hooks.socket = socket;
    socket.emit('message', protocol.serialize(protocol.createMessage(type, channel, payload, { exchange, pair: 'BTC-USD' })));
    return socket.frames;
  };
  const { promise: fundStarted, resolve: finishFund } = Promise.withResolvers();
  let pageRows = Array.from({ length: 250 }, (_, i) => ({ tradeId: `t${i}`, orderId: `o${i}`, timestamp: i + 1, side: 'buy', size: 0.01, price: 10, quoteAmount: 0.1 }));
  const ledgerPath = path.join(os.tmpdir(), `critical-mass-engine-ledger-${process.pid}-${Math.random()}.json`);
  fs.writeFileSync(ledgerPath, 'initial-ledger');
  let ledgerCreations = 0;
  let ledgerLoads = 0;
  const makePageLedger = () => {
    ledgerCreations++;
    const view = createTransactionsReadView(() => pageRows, () => `instance-${ledgerCreations}`);
    const ledger = { load: () => { ledgerLoads++; }, getAllFills: () => pageRows,
      getFillPage: query => view.query(query), getFillAggregates: () => view.aggregates() };
    ledger.load(); // createFillLedger loads synchronously before returning.
    return ledger;
  };
  const makeRunningReadView = createTransactionsReadView(() => pageRows, () => 'running');
  const dependencies = {
    '../src/logger': { createContextLogger: () => logger },
    '../src/config/config-utils': {
      initializeConfig: () => { calls.push('config'); },
      getRegimeConfig: () => marketData ? { enabled: true } : {},
      getFundConfig: () => { calls.push('fund-config'); return {}; },
      getFundsForExchange: () => { calls.push('funds'); return failFirst ? ['BTC-USD', 'ETH-USD'] : ['BTC-USD']; },
      resolveConfiguredPair,
      isDryRunFund: () => false,
      getDefaultPair: () => 'BTC-USD',
      getBaseCurrency: (pair) => pair.split('-')[0],
    },
    '../src/regime/regime-engine': { createRegimeEngine: (_, pair, config, callbacks) => {
      calls.push('construct');
      constructedPairs.push(pair);
      hooks.engineCallbacks = callbacks;
      return { isDryRun: false, start: () => { calls.push('trade'); if (failFirst && pair === 'BTC-USD') return Promise.reject(new Error('fetch failed')); return fundStarted; }, stop: async () => { calls.push('cleanup'); events.push('engine.stop'); }, getStatus: () => hooks.engineStatus ?? {}, getHealth: () => ({ isRunning: true, health: null }), getFillPage: query => makeRunningReadView.query(query), getFillAggregates: () => makeRunningReadView.aggregates(), getFills: () => pageRows, getFillStats: () => ({}) };
    } },
    '../src/engine/market-data-service': marketData || {
      getMarketDataService: () => null,
      stopMarketDataService: (exchange, pair) => { marketEvents.push(['stop', exchange, pair]); events.push('market.stop'); },
      startMarketDataService: async (exchange, pair) => { marketEvents.push(['start', exchange, pair]); },
    },
    '../src/storage/chart-data-buffer': marketData ? chartData : {
      getChartDataBuffer: () => ({ processStatus: () => {} }),
      removeChartDataBuffer: async (exchange, pair) => {
        chartRemovals.push(`${exchange}/${pair}`);
        events.push('chart');
        await chartRemovalGate?.promise;
      },
    },
    '../src/ledger/fill-ledger': { createFillLedger: makePageLedger, getFillLedgerPath: () => ledgerPath },
    '../src/ledger/manual-trade-import': {},
    '../src/ipc/ipc-server': { createIPCServer: (port, name, options) => { Object.assign(ipcOptions, options); return ipc; } },
    '../src/ipc/realtime-proxy': { createRealtimeProxy, forwardTradeEvents: () => {} },
    '../src/shared-utils': {
      fundKey: (name, pair) => `${name}::${pair}`,
      fundLabel: (name, pair) => `${name}/${pair}`,
      saveRegimeRunningFlag: (_, pair, running) => { runningFlags.push([pair, running]); events.push(`flag:${running}`); },
      shouldAutoResumeRegime: (_, pair) => { calls.push('running-flag'); autoResumedPairs.push(pair); return !stopped; },
    },
    '../src/engine/engine-stop-all': { createEngineStopAllHandler: () => async () => ({ success: true }) },
    '../src/engine/engine-maintenance': { getEngineMaintenance: () => null },
    '../src/engine/engine-backup-window': { registerEngineBackupHandlers: marketData ? registerEngineBackupHandlers : () => {} },
    '../src/storage/pending-writes': { drainPendingWrites: async () => ({ drained: true }) },
    '../src/engine/engine-lifecycle-handlers': { registerEngineLifecycleHandlers: (registry, deps) => registerLifecycleHandlers(registry, { ...deps, setTimer: () => ({ unref() {} }), clearTimer: () => {} }) },
    '../src/engine/engine-recalculate-handler': { registerEngineRecalculateHandler: () => {} },
    '../src/config/layout-preflight': {
      guardCurrentLayout: () => { calls.push('layout-preflight'); return true; },
    },
    '../src/backup/restore-apply': { guardIncompleteRestore: () => { calls.push('restore'); hooks.onRecovery?.(); } },
    '../src/dca-legacy/dca-conversion-transaction': { recoverDcaImport },
    '../src/regime/regime-state-store': { LIFECYCLE: { CLOSED: 'closed' }, loadFundRegimeState: () => { calls.push('state'); return {}; }, loadRegimeStateSafe: () => { calls.push('state'); return {}; }, loadFundRegimeStateReadOnlySafe: () => fundState() },
    '../src/adapters': { getAdapter: () => { calls.push('adapter'); return adapterFactory ? adapterFactory() : { hasValidKeys: () => true, loadCredentials }; } },
    '../src/engine/process-guard': { registerProcessGuards: () => {} },
    '../src/engine/ipc-port-defaults': { resolveIpcPort: () => 12345 },
    '../src/engine/engine-shutdown': { createEngineShutdown: () => ({ shutdown: async () => 0, isStopping: () => false }) },
  };
  const exits = [];
  const { env } = apps.find(app => app.env.EXCHANGE_NAME === exchange);
  const processMock = { env: { ...env }, on: () => {}, exit: (code) => exits.push(code) };
  // Each run loads a fresh engine-main bound to this harness's fakes; the
  // module itself starts nothing until runEngine is called.
  const run = () => requireWithFakes(engineMainPath, dependencies).runEngine({ proc: processMock });
  hooks.addPersistedFill = () => {
    pageRows = [...pageRows, { tradeId: `t${pageRows.length}`, orderId: 'stopped-order', timestamp: pageRows.length + 1, side: 'buy', size: 0.01, price: 10, quoteAmount: 0.1 }];
    fs.appendFileSync(ledgerPath, '-new-fill');
  };
  return { hooks, runningFlags, ipc, ipcOptions, createIPCServer, servers, logs, calls, constructedPairs, autoResumedPairs, marketEvents, chartRemovals, events, send, finishFund, exits, run, ledgerPath, getLedgerCreations: () => ledgerCreations, getLedgerLoads: () => ledgerLoads };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('IPC bind ownership and exchange startup', () => {
  it('relays a trimmed handler error when the exchange key file is absent', async (t) => {
    const keysPath = getExchangeKeysPath('coinbase');
    fs.rmSync(keysPath, { force: true });
    const h = createHarness('coinbase');
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;

    const message = h.ipcOptions.redactHandlerError('X\n    at /private/engine.js:12', 'coinbase');
    assert.equal(message, 'X');
  });

  it('keeps handler errors fail-closed when the existing key file cannot be parsed', async (t) => {
    const keysPath = getExchangeKeysPath('coinbase');
    fs.mkdirSync(path.dirname(keysPath), { recursive: true });
    fs.writeFileSync(keysPath, '{invalid');
    t.after(() => fs.rmSync(keysPath, { force: true }));
    const h = createHarness('coinbase', false, false, {
      loadCredentials: () => { throw new Error('Failed to parse API keys file: corrupted or invalid JSON'); },
    });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;

    assert.throws(() => h.ipcOptions.redactHandlerError('possibly-sensitive error', 'COINBASE'), /Failed to parse API keys file/);
  });

  it('keeps handler errors fail-closed for a dangling key-file symlink', async (t) => {
    const keysPath = getExchangeKeysPath('coinbase');
    fs.mkdirSync(path.dirname(keysPath), { recursive: true });
    fs.symlinkSync(path.join(path.dirname(keysPath), 'missing-key-target'), keysPath);
    t.after(() => fs.rmSync(keysPath, { force: true }));
    const h = createHarness('coinbase', false, false, {
      loadCredentials: () => { throw new Error('credential file unreadable'); },
    });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;

    assert.throws(() => h.ipcOptions.redactHandlerError('possibly-sensitive error', 'coinbase'), /credential file unreadable/);
  });

  it('does not treat adapter construction failures as missing-key errors', async (t) => {
    const h = createHarness('coinbase', false, false, {
      adapterFactory: () => { throw new Error('unsupported adapter configuration'); },
    });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;

    assert.throws(() => h.ipcOptions.redactHandlerError('possibly-sensitive error', 'coinbase'), /unsupported adapter configuration/);
  });

  it('continues scrubbing credentials from handler errors when keys are valid', async (t) => {
    const keysPath = getExchangeKeysPath('coinbase');
    fs.mkdirSync(path.dirname(keysPath), { recursive: true });
    fs.writeFileSync(keysPath, '{"apiKey":"fixture-key","apiSecret":"fixture-secret"}');
    t.after(() => fs.rmSync(keysPath, { force: true }));
    const h = createHarness('coinbase', false, false, {
      loadCredentials: () => ({ apiKey: 'fixture-key', apiSecret: 'fixture-secret' }),
    });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;

    const message = h.ipcOptions.redactHandlerError('Rejected fixture-key and fixture-secret\n    at /private/engine.js:12', 'coinbase');
    assert.equal(message, 'Rejected [REDACTED] and [REDACTED]');
    assert.equal(message.includes('fixture-key'), false);
    assert.equal(message.includes('fixture-secret'), false);
  });

  it('reconnects stopped-fund status and chart updates after a backup', async (t) => {
    const clock = useVirtualClock(t);
    const isolated = createIsolatedDataDir('cm-backup-stopped-status');
    const fund = { exchange: 'coinbase', pair: 'BTC-USD' };
    const marketData = createMarketDataRegistry({
      createMarketDataService: () => {
        let onStatusUpdate = null;
        let onSample = null;
        return {
          start: async () => ({ success: true }),
          stop: () => { onStatusUpdate = onSample = null; },
          setOnStatusUpdate: (callback, options) => { onStatusUpdate = callback; onSample = options.onSample; },
          hasStatusCallback: () => onStatusUpdate !== null,
          emitStatus: (status) => { onSample?.(status); onStatusUpdate?.(status); },
        };
      },
      isSupported: (exchange) => exchange === fund.exchange,
      serviceKey: (exchange, pair) => `${exchange}::${pair}`,
    });
    const h = createHarness(fund.exchange, false, true, { marketData });
    t.after(async () => {
      h.ipc.stop();
      marketData.stopAllMarketDataServices();
      await chartData.removeAllChartDataBuffers();
      isolated.cleanup();
      engineMaintenance.setEngineMaintenance({ active: false });
      engineMaintenance.setEngineBackupPaused(false);
    });
    const done = h.run();
    h.servers[0].bind();
    await done;
    await settle();

    const frames = h.send('ping', 'ping');
    const request = async (channel, payload) => {
      const response = h.send('request', channel, payload);
      const deadline = performance.now() + 5000;
      while (!response.some((frame) => frame.type === 'response') && performance.now() < deadline) {
        await settle();
      }
      return response.find((frame) => frame.type === 'response')?.payload;
    };
    const bootService = marketData.getMarketDataService(fund.exchange, fund.pair);
    assert.equal(bootService?.hasStatusCallback(), true, 'the boot service publishes stopped status');
    const beforeBackup = { isRunning: false, market: { lastPrice: 60000 } };
    bootService.emitStatus(beforeBackup);
    assert.equal((await request('engine:maintenance', { active: true, kind: 'backup' })).success, true);
    assert.deepEqual(await request('engine:backup-pause'), { success: true, quiesced: true });
    assert.equal(marketData.getMarketDataService(fund.exchange, fund.pair), undefined);
    assert.equal((await request('engine:backup-resume')).success, true);
    assert.equal((await request('engine:maintenance', { active: false })).success, true);

    const restarted = marketData.getMarketDataService(fund.exchange, fund.pair);
    assert.equal(restarted?.hasStatusCallback(), true, 'the restarted service publishes stopped status');
    assert.notEqual(restarted, bootService);
    await clock.advance(1000);
    const afterBackup = { isRunning: false, market: { lastPrice: 60001 } };
    restarted.emitStatus(afterBackup);
    assert.deepEqual(frames.filter((frame) => frame.channel === 'regime:status').map((frame) => frame.payload),
      [{ ...fund, status: beforeBackup }, { ...fund, status: afterBackup }]);
    assert.deepEqual(chartData.getChartData(fund.exchange, fund.pair).priceHistory.map((point) => point.price), [60000, 60001]);
  });

  it('does not restart market data after a backup for a fund closed during it', async (t) => {
    let lifecycle = 'draining';
    const starts = [];
    const fund = { exchange: 'coinbase', pair: 'BTC-USD' };
    const marketData = {
      getMarketDataService: () => null,
      stopMarketDataService: () => {},
      startMarketDataService: async (_exchange, pair) => { starts.push(pair); return { success: true }; },
      getActiveMarketDataFunds: () => [fund],
      stopAllMarketDataServices: () => {},
      drainMarketDataStarts: async () => {},
    };
    const h = createHarness('coinbase', false, true, { marketData, fundState: () => ({ state: { position: { lifecycle } }, error: null }) });
    const done = h.run();
    t.after(() => {
      h.ipc.stop();
      engineMaintenance.setEngineMaintenance({ active: false });
      engineMaintenance.setEngineBackupPaused(false);
    });
    h.servers[0].emit('listening');
    await done;
    await settle();
    const request = async (channel, payload) => {
      const frames = h.send('request', channel, payload);
      for (let i = 0; i < 20 && !frames.length; i++) await settle();
      return frames[0]?.payload;
    };
    assert.equal((await request('engine:maintenance', { active: true, kind: 'backup' })).success, true);
    assert.equal((await request('engine:backup-pause')).success, true);
    lifecycle = 'closed';
    assert.equal((await request('engine:backup-resume')).success, true);
    assert.deepEqual(starts, ['BTC-USD'], 'only the boot start');
  });

  it('publishes fund health and status frames without a separate regime change broadcast', async (t) => {
    const h = createHarness();
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;

    const frames = h.send('ping', 'ping');
    const callbacks = h.hooks.engineCallbacks;
    const fund = { exchange: 'coinbase', pair: 'BTC-USD' };
    const status = { isRunning: true, regime: { mode: 'TREND' } };
    assert.equal(callbacks.onRegimeChange, undefined);
    callbacks.onHealthChange('AUTH_DENIED', 'api_key_denied');
    callbacks.onStatusUpdate(status);

    assert.deepEqual(frames.filter(frame => frame.type === 'event').map(frame => [frame.channel, frame.payload]), [
      ['regime:health', { ...fund, mode: 'AUTH_DENIED', reason: 'api_key_denied', message: 'api_key_denied' }],
      ['regime:status', { ...fund, status }],
    ]);
  });

  it('lifecycle-closed teardown stops the engine, clears its running flag, buffers and market service, then broadcasts regime:closed', async (t) => {
    const chartRemovalGate = Promise.withResolvers();
    const h = createHarness('coinbase', false, false, { chartRemovalGate });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;

    const frames = h.send('ping', 'ping');
    const onLifecycleClosed = h.hooks.engineCallbacks.onLifecycleClosed;
    const marketStopsBefore = h.marketEvents.filter(([kind]) => kind === 'stop').length;
    const mark = h.events.length;
    const closing = onLifecycleClosed();
    await settle();
    assert.deepEqual(h.chartRemovals, ['coinbase/BTC-USD'], 'chart buffer removal is in progress');
    assert.equal(frames.filter((frame) => frame.channel === 'regime:closed').length, 0, 'no close event before the chart buffer is removed');
    chartRemovalGate.resolve();
    await closing;
    assert.deepEqual(h.events.slice(mark), ['engine.stop', 'flag:false', 'market.stop', 'chart', 'frame:regime:closed'],
      'teardown finishes before regime:closed is broadcast');

    assert.equal(h.calls.filter((call) => call === 'cleanup').length, 1, 'engine.stop() ran once');
    assert.deepEqual(h.runningFlags.at(-1), ['BTC-USD', false], 'running flag cleared');
    assert.equal(h.marketEvents.filter(([kind]) => kind === 'stop').length, marketStopsBefore + 1, 'market data service stopped');
    assert.deepEqual(h.marketEvents.at(-1), ['stop', 'coinbase', 'BTC-USD']);
    assert.deepEqual(h.chartRemovals, ['coinbase/BTC-USD'], 'chart buffer removed');
    assert.deepEqual(frames.filter((frame) => frame.type === 'event' && frame.channel === 'regime:closed').map((frame) => frame.payload),
      [{ exchange: 'coinbase', pair: 'BTC-USD', isDryRun: false }]);

    // The registry entry is gone, so a repeated close is a no-op.
    await onLifecycleClosed();
    assert.equal(h.calls.filter((call) => call === 'cleanup').length, 1, 'closed engine is no longer registered');
    assert.equal(frames.filter((frame) => frame.channel === 'regime:closed').length, 1);
  });

  // Boot a stopped fund with a fake market-data service whose starts are recorded.
  const bootStopped = async (t, options) => {
    const starts = [];
    const stops = [];
    const marketData = {
      getMarketDataService: () => null,
      stopMarketDataService: (_exchange, pair) => { stops.push(pair); },
      startMarketDataService: async (_exchange, pair) => { starts.push(pair); },
    };
    const h = createHarness('coinbase', false, true, { marketData, ...options });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    await done;
    await settle();
    return { h, starts, stops };
  };

  for (const [name, result, expected] of /** @type {Array<[string, {state: object|null, error: string|null}, string[]]>} */ ([
    ['closed', { state: { position: { lifecycle: 'closed' } }, error: null }, []],
    ['draining', { state: { position: { lifecycle: 'draining' } }, error: null }, ['BTC-USD']],
    ['unreadable', { state: null, error: 'corrupt state' }, ['BTC-USD']],
  ])) {
    it(`starts passive market data at boot according to a ${name} saved state`, async (t) => {
      const { h, starts } = await bootStopped(t, { fundState: () => result });
      assert.deepEqual(starts, expected);
      assert.deepEqual(h.exits, []);
    });
  }

  it('tears down a removed fund that is no longer configured', async (t) => {
    let configured = true;
    const { h, stops } = await bootStopped(t, {
      resolveConfiguredPair: (_, pair) => (configured ? { pair } : { pair: null, error: 'Unknown configured fund' }),
    });
    configured = false;
    const frames = h.send('request', 'regime:fund-removed');
    await settle();
    assert.deepEqual(frames[0].payload, { success: true, exchange: 'coinbase', pair: 'BTC-USD' });
    assert.deepEqual(stops, ['BTC-USD']);
  });

  it('keeps a fund offline when its boot DCA import recovery throws, while the sibling fund still starts', async (t) => {
    const starts = [];
    const marketData = {
      getMarketDataService: () => null,
      stopMarketDataService: () => {},
      startMarketDataService: async (exchange, pair) => { starts.push(pair); },
    };
    const h = createHarness('coinbase', true, false, {
      marketData,
      recoverDcaImport: (_exchange, pair) => {
        if (pair === 'BTC-USD') throw new Error('journal unreadable');
        return { recovered: false };
      },
    });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    const assertIsolated = () => {
      assert.deepEqual(h.constructedPairs, ['ETH-USD'], 'only the sibling fund builds an engine');
      assert.equal(h.calls.filter((call) => call === 'trade').length, 1, 'only the sibling fund starts trading');
      assert.deepEqual(h.autoResumedPairs, ['ETH-USD'], 'the failed fund is not auto-resumed');
      assert.deepEqual(starts, [], 'the failed fund starts no passive market data service');
    };
    await settle();
    assertIsolated();

    // Re-check once the sibling has finished booting, so a late start of the failed fund would also fail.
    h.finishFund({ success: true });
    await done;
    await settle();
    assertIsolated();
    assert.deepEqual(h.exits, []);
  });

  it('resolves only on listening, keeps start idempotent and logs then', async () => {
    const h = createHarness();
    const started = h.ipc.start();
    assert.equal(h.ipc.start(), started);
    assert.equal(h.servers.length, 1);
    assert.equal(h.servers[0].options.host, '127.0.0.1');
    let resolved = false;
    started.then(() => { resolved = true; });
    await settle();
    assert.equal(resolved, false);
    assert.equal(h.logs.length, 0);
    h.servers[0].emit('listening');
    await started;
    assert.equal(h.logs.filter((line) => line.includes('listening')).length, 1);
    h.ipc.stop();
  });

  it('rejects and cleans a failed listener, without touching its existing owner', async () => {
    const h = createHarness();
    const owner = h.ipc.start();
    h.servers[0].bind();
    await owner;
    const duplicate = h.createIPCServer(12345, 'duplicate');
    const failure = assert.rejects(duplicate.start(), { code: 'EADDRINUSE' });
    h.servers[1].bind();
    await failure;
    assert.equal(h.servers[1].closed, true);
    assert.equal(h.servers[0].closed, false);
    h.servers[1].emit('listening');
    assert.equal(h.logs.filter((line) => line.includes('listening')).length, 1);
    h.ipc.stop();
    const retry = duplicate.start();
    assert.equal(h.servers.length, 3);
    h.servers[2].bind();
    await retry;
    duplicate.stop();
  });

  it('rejects a pending bind when stopped instead of leaving startup waiting', async () => {
    const h = createHarness();
    const started = h.ipc.start();
    const rejection = assert.rejects(started, /stopped before listening/);
    h.ipc.stop();
    await rejection;
    assert.equal(h.servers[0].closed, true);
  });

  for (const exchange of ['coinbase', 'gemini', 'cryptocom']) {
    it(`${exchange} exits on occupied port before recovery, data or exchange activity`, async () => {
      const h = createHarness(exchange);
      const done = h.run();
      assert.deepEqual(h.calls, []);
      h.servers[0].emit('error', Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }));
      await done;
      assert.deepEqual(h.exits, [1]);
      assert.deepEqual(h.calls, []);
      assert.equal(h.servers[0].closed, true);
    });

    it(`${exchange} contains a failed fund and starts the next fund through the shared supervisor`, async () => {
      const h = createHarness(exchange, true);
      const done = h.run();
      h.servers[0].emit('listening');
      await settle();
      assert.equal(h.calls.filter(call => call === 'trade').length, 2);
      assert.equal(h.calls.filter(call => call === 'cleanup').length, 1);
      h.finishFund({ success: true });
      await done;
      assert.deepEqual(h.exits, []);
      h.ipc.stop();
    });

    it(`${exchange} starts once after binding and blocks requests only during boot recovery`, async () => {
      const h = createHarness(exchange);
      let mutations = 0;
      h.ipc.onRequest('mutate', async () => { mutations++; return { success: true }; });
      const refusals = [];
      h.hooks.onRecovery = () => {
        for (const [type, channel] of [['request', 'mutate'], ['request', 'regime:fills'], ['request', 'regime:stop'], ['request', 'regime:status'], ['request', 'engine:maintenance']]) {
          refusals.push(h.send(type, channel)[0]?.payload?.code);
        }
        assert.equal(h.send('ping', 'ping')[0].type, 'pong');
      };
      const done = h.run();
      assert.deepEqual(h.calls, []);
      h.servers[0].emit('listening');
      await settle();
      assert.deepEqual(refusals, Array(5).fill('engine-initializing'));
      assert.equal(mutations, 0);
      assert.deepEqual(h.calls, ['restore', 'layout-preflight', 'config', 'funds', 'running-flag', 'state', 'adapter', 'fund-config', 'construct', 'trade']);
      await done;
      assert.deepEqual(h.exits, []);
      const frames = h.send('request', 'mutate');
      await settle();
      assert.equal(frames[0].payload.success, true);
      assert.equal(mutations, 1);
      h.finishFund({ success: true });
      await settle();
      assert.equal(h.calls.filter((call) => call === 'trade').length, 1);
      h.ipc.stop();
    });

    // Issue #1554: a slow first auto-resume must not hold the IPC gate shut.
    it(`${exchange} admits stop and status while a fund's first auto-resume is pending`, async () => {
      const h = createHarness(exchange);
      const done = h.run();
      h.servers[0].emit('listening');
      await done;
      await settle();
      assert.equal(h.calls.filter((call) => call === 'trade').length, 1, 'engine.start() is in flight');
      const statusFrames = h.send('request', 'regime:status');
      const stopFrames = h.send('request', 'regime:stop');
      const maintenanceFrames = h.send('request', 'engine:maintenance');
      await settle();
      assert.ok(maintenanceFrames[0]);
      assert.notEqual(maintenanceFrames[0].payload?.code, 'engine-initializing');
      assert.equal(statusFrames[0].payload.success, true, JSON.stringify(statusFrames[0]?.payload));
      assert.notEqual(statusFrames[0].payload.code, 'engine-initializing');
      // The stop is admitted and its intent recorded before the start resolves;
      // it replies once the supervisor has torn the cancelled attempt down.
      assert.deepEqual(h.runningFlags, [['BTC-USD', false]]);
      assert.equal(stopFrames.filter((frame) => frame.type === 'response').length, 0);
      h.finishFund({ success: true });
      // The socket also receives pushed status events, so pick out the reply.
      const reply = () => stopFrames.find((frame) => frame.type === 'response');
      for (let i = 0; i < 5 && !reply(); i++) await settle();
      assert.equal(reply().payload.success, true, JSON.stringify(reply()?.payload));
      assert.equal(h.calls.filter((call) => call === 'cleanup').length, 1);
      assert.equal(h.runningFlags.some(([, running]) => running), false);
      h.ipc.stop();
    });
  }
});

describe('engine stop handover', () => {
  it('refuses regime actions until the standalone service has taken over', async (t) => {
    const handover = Promise.withResolvers();
    let stopping = false;
    const marketData = {
      getMarketDataService: () => null,
      stopMarketDataService: () => {},
      startMarketDataService: async () => { if (stopping) await handover.promise; return { success: true }; },
    };
    const h = createHarness('coinbase', false, false, { marketData });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;
    await settle();

    stopping = true;
    const stopFrames = h.send('request', 'regime:stop');
    await settle();
    const closeFrames = h.send('request', 'regime:close');
    await settle();
    assert.equal(stopFrames.length, 0, 'stop is still handing over');
    assert.equal(closeFrames[0].payload.statusCode, 409, JSON.stringify(closeFrames[0].payload));
    assert.match(closeFrames[0].payload.error, /stopping/);

    handover.resolve();
    for (let i = 0; i < 5 && !stopFrames.length; i++) await settle();
    assert.equal(stopFrames[0].payload.success, true, JSON.stringify(stopFrames[0].payload));
  });
});

describe('stopped-fund status carries the start state (#3735)', () => {
  const fund = { exchange: 'coinbase', pair: 'BTC-USD' };
  const statuses = frames => frames.filter((frame) => frame.channel === 'regime:status').map((frame) => frame.payload.status);

  it('adds it to the status the market data service pushes', async (t) => {
    let onStatusUpdate = null;
    const marketData = {
      getMarketDataService: () => ({ setOnStatusUpdate: (callback) => { onStatusUpdate = callback; }, getStatus: () => ({}) }),
      stopMarketDataService: () => {},
      startMarketDataService: async () => ({ success: true }),
    };
    const h = createHarness('coinbase', true, false, { marketData });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;
    for (let i = 0; i < 20 && !onStatusUpdate; i++) await settle();

    const frames = h.send('ping', 'ping');
    onStatusUpdate({ isRunning: false, market: { lastPrice: 1 } });
    const [pushed] = statuses(frames);
    assert.equal(pushed.startup?.state, 'retrying');
    assert.equal(pushed.market.lastPrice, 1);
  });

  it('pushes a block that happened before the gateway connected', async (t) => {
    const h = createHarness('coinbase', false, false, { adapterFactory: () => ({ hasValidKeys: () => false }) });
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    await done;
    for (let i = 0; i < 5; i++) await settle();

    const frames = h.send(protocol.MSG_TYPE.SUBSCRIBE, 'subscribe');
    const pushed = frames.find((frame) => frame.channel === 'regime:status')?.payload;
    assert.deepEqual({ exchange: pushed?.exchange, pair: pushed?.pair }, fund);
    assert.equal(pushed.status.isRunning, false);
    assert.equal(pushed.status.startup.state, 'blocked');
    assert.match(pushed.status.startup.error, /API keys/);
  });
});

describe('status demand in the engine process (#3813)', () => {
  const fund = { exchange: 'coinbase', pair: 'BTC-USD' };
  const NOBODY = { clients: false, all: false, pairs: [] };
  const BROWSING = { ...NOBODY, clients: true };
  const WATCHING = { ...BROWSING, pairs: ['BTC-USD'] };
  const market = { lastPrice: 61000, volume24h: 5, atr1m: 3 };
  const pushed = (frames) => frames.filter((frame) => frame.channel === 'regime:status').map((frame) => frame.payload);
  // One gateway connection, which may send its demand many times.
  const connect = (h, demand) => {
    const frames = h.send(protocol.MSG_TYPE.STATUS_DEMAND, 'status', demand);
    const { socket } = h.hooks;
    return { frames, socket, say: (next) => socket.emit('message', protocol.serialize(protocol.createMessage(protocol.MSG_TYPE.STATUS_DEMAND, 'status', next))) };
  };
  const startRunning = async (t, exchange = 'coinbase') => {
    const h = createHarness(exchange);
    const done = h.run();
    t.after(() => h.ipc.stop());
    h.servers[0].emit('listening');
    h.finishFund({ success: true });
    await done;
    h.hooks.engineStatus = { isRunning: true, market };
    return h;
  };

  it('answers the first browser, a newly opened page and a reconnected gateway at once', async (t) => {
    const h = await startRunning(t);
    const full = { ...fund, status: h.hooks.engineStatus };
    const { getStatusDemand } = h.hooks.engineCallbacks;
    assert.equal(getStatusDemand(), 'stream', 'streams until a gateway says otherwise');

    const gateway = connect(h, NOBODY);
    assert.equal(getStatusDemand(), 'none');
    assert.deepEqual(pushed(gateway.frames), []);
    gateway.say(BROWSING);
    assert.equal(getStatusDemand(), 'changes');
    assert.deepEqual(pushed(gateway.frames), [full], 'the gateway learns the fund\'s state for its first browser');
    gateway.say(WATCHING);
    assert.equal(getStatusDemand(), 'stream');
    assert.deepEqual(pushed(gateway.frames), [full, full], 'a page does not wait for the next tick');
    gateway.say({ ...WATCHING, pairs: ['BTC-USD', 'ETH-USD'] });
    gateway.say(NOBODY);
    assert.equal(pushed(gateway.frames).length, 2, 'another fund\'s page, or the last browser leaving, pushes nothing');

    gateway.socket.emit('close');
    assert.equal(getStatusDemand(), 'stream');
    assert.deepEqual(pushed(connect(h, BROWSING).frames), [full], 'a restarted gateway has seen no fund yet');
  });

  it('keeps Coinbase BTC ticks flowing to the gateway for a running fund nobody watches', async (t) => {
    const h = await startRunning(t);
    const gateway = connect(h, NOBODY);
    const ticks = [];
    const onTick = createBtcTickListener({ getDefaultPair: () => 'BTC-USD', candleCache: { processTick: (name, price, _at, volume) => ticks.push([name, price, volume]) } });
    for (const demand of [NOBODY, BROWSING]) {
      gateway.say(demand);
      gateway.frames.length = 0;
      h.hooks.engineCallbacks.onMarketSample({ market, regime: { mode: 'HARVEST' } });
      assert.deepEqual(pushed(gateway.frames), [{ ...fund, market: { lastPrice: 61000, volume24h: 5 } }]);
      for (const frame of gateway.frames) onTick('coinbase', frame);
    }
    gateway.say(WATCHING);
    gateway.frames.length = 0;
    h.hooks.engineCallbacks.onMarketSample({ market, regime: { mode: 'HARVEST' } });
    assert.deepEqual(pushed(gateway.frames), [], 'the streamed status carries the price itself');
    assert.deepEqual(ticks, [['coinbase', 61000, 5], ['coinbase', 61000, 5]]);
  });

  it('sends no price tick for a fund of another exchange', async (t) => {
    const h = await startRunning(t, 'gemini');
    const gateway = connect(h, NOBODY);
    h.hooks.engineCallbacks.onMarketSample({ market, regime: { mode: 'HARVEST' } });
    assert.deepEqual(pushed(gateway.frames), []);
  });

  it('samples the chart and the BTC tick for a stopped fund nobody watches, and pushes its status when a page opens', async (t) => {
    const clock = useVirtualClock(t);
    const isolated = createIsolatedDataDir('cm-status-demand-stopped');
    let wired = null;
    const service = {
      setOnStatusUpdate: (_callback, options) => { wired = options; },
      getStatus: () => ({ market, regime: { mode: 'HARVEST' } }),
    };
    const h = createHarness('coinbase', false, true, {
      marketData: { getMarketDataService: () => service, stopMarketDataService: () => {}, startMarketDataService: async () => ({ success: true }) },
    });
    t.after(async () => {
      h.ipc.stop();
      await chartData.removeAllChartDataBuffers();
      isolated.cleanup();
    });
    const done = h.run();
    h.servers[0].emit('listening');
    await done;
    for (let i = 0; i < 20 && !wired; i++) await settle();

    const gateway = connect(h, NOBODY);
    assert.equal(wired.getStatusDemand(), 'none');
    for (const lastPrice of [61000, 61001]) {
      wired.onSample({ market: { ...market, lastPrice }, regime: { mode: 'HARVEST', since: 1 } });
      await clock.advance(1000);
    }
    assert.deepEqual(pushed(gateway.frames).map((payload) => payload.market), [{ lastPrice: 61000, volume24h: 5 }, { lastPrice: 61001, volume24h: 5 }]);
    const chart = chartData.getChartData('coinbase', 'BTC-USD');
    assert.deepEqual(chart.priceHistory.map(({ price, atr1m }) => [price, atr1m]), [[61000, 3], [61001, 3]]);
    assert.deepEqual(chart.regimeHistory.map(({ mode }) => mode), ['HARVEST']);

    gateway.frames.length = 0;
    gateway.say(WATCHING);
    const [{ status }] = pushed(gateway.frames);
    assert.equal(status.isRunning, false);
    assert.equal(status.market.lastPrice, 61000);
  });
});

describe('engine-main module load', () => {
  it('starts no IPC server, timer or signal handler until runEngine runs', () => {
    const created = [];
    const signals = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'];
    const listeners = () => signals.map((name) => process.listenerCount(name));
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    const before = { listeners: listeners(), timers: timers() };
    const engineMain = requireWithFakes(engineMainPath, { '../src/ipc/ipc-server': { createIPCServer: () => { created.push(1); } } });
    assert.equal(typeof engineMain.runEngine, 'function');
    assert.equal(engineMain.SHUTDOWN_WATCHDOG_MS, 22000);
    assert.deepEqual(created, []);
    assert.deepEqual({ listeners: listeners(), timers: timers() }, before);
  });
});

describe('engine regime:fills paging', () => {
  for (const stopped of [false, true]) {
    it(`returns bounded consecutive pages with stable revision when ${stopped ? 'stopped' : 'running'}`, async (t) => {
      const h = createHarness('coinbase', false, stopped);
      t.after(() => fs.rmSync(h.ledgerPath, { force: true }));
      const done = h.run();
      h.servers[0].emit('listening');
      await settle();
      if (!stopped) h.finishFund({ success: true });
      await done;
      const read = async payload => {
        const frames = h.send('request', 'regime:fills', payload);
        await settle();
        return frames[0].payload;
      };
      const first = await read({ paged: true });
      assert.equal(first.running, !stopped, JSON.stringify(first));
      assert.equal(first.fills.length, 100);
      const second = await read({ paged: true, page: 1, revision: first.revision });
      assert.equal(second.revision, first.revision);
      assert.equal(second.pageInfo.page, 1);
      assert.equal(second.fills.length, 100);
      assert.equal(second.fills.some(row => first.fills.some(other => row.tradeId === other.tradeId)), false);
      assert.equal(h.getLedgerCreations(), stopped ? 1 : 0);
      assert.equal(h.getLedgerLoads(), stopped ? 1 : 0);
      if (stopped) {
        h.hooks.addPersistedFill();
        const refreshed = await read({ paged: true });
        assert.equal(refreshed.fills.length, 100);
        assert.equal(refreshed.pageInfo.total, 251);
        assert.equal(h.getLedgerCreations(), 2);
        assert.equal(h.getLedgerLoads(), 2);
        const refreshedAggregateFrames = h.send('request', 'regime:fills:cycles');
        await settle();
        const refreshedAggregates = refreshedAggregateFrames[0].payload;
        assert.equal(refreshedAggregates.fillCount, 251);
        assert.equal(h.getLedgerCreations(), 2);
      }
      const oversized = await read({ paged: true, pageSize: 1000 });
      assert.equal(oversized.fills.length, 100);
      const options = await read({ paged: true, cycleOptionsPaged: true, cycleLimit: 1, cycleSearch: 'cycle' });
      assert.ok(options.cycleIds.length <= 1);
      assert.equal(options.cycleOptionsInfo.limit, 1);
      assert.equal(options.revision, stopped ? 'instance-2' : first.revision);
      const unpaged = await read({});
      assert.equal(unpaged.statusCode, 400);
      assert.equal(unpaged.error, 'paged=true required');
      assert.equal(unpaged.fills, undefined);
      const aggregateFrames = h.send('request', 'regime:fills:cycles');
      await settle();
      const aggregate = aggregateFrames[0].payload;
      assert.equal(aggregate.running, !stopped);
      assert.equal(aggregate.fillCount, stopped ? 251 : 250);
      assert.equal(aggregate.buyCount, stopped ? 251 : 250);
      assert.equal(aggregate.sellCount, 0);
      assert.equal(aggregate.cycles[0].entryCount, stopped ? 251 : 250);
      assert.equal(aggregate.detailFills.length <= 500, true);
      assert.equal(aggregate.revision, stopped ? 'instance-2' : first.revision);
      h.ipc.stop();
    });
  }

  it('reuses the cached standalone ledger for stopped-fund unaccounted-fills scans until the file changes', async (t) => {
    const h = createHarness('coinbase', false, true);
    t.after(() => fs.rmSync(h.ledgerPath, { force: true }));
    const done = h.run();
    h.servers[0].emit('listening');
    await settle();
    await done;
    // The scan's job fails fast on the fake adapter, which is fine here: only
    // the ledger resolution in the handler is under test (#3814).
    const scan = async () => {
      h.send('request', 'regime:unaccounted-fills', { startDate: '2026-01-01' });
      await settle();
    };
    await scan();
    assert.equal(h.getLedgerCreations(), 1);
    await scan();
    await scan();
    assert.equal(h.getLedgerCreations(), 1, 'unchanged file must reuse the cached ledger');
    assert.equal(h.getLedgerLoads(), 1);
    h.hooks.addPersistedFill();
    await scan();
    assert.equal(h.getLedgerCreations(), 2, 'a changed file must reload the ledger');
    assert.equal(h.getLedgerLoads(), 2);
    h.ipc.stop();
  });
});
