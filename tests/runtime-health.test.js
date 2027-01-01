// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_MAX_CONCURRENT_PROBES,
  buildRuntimeHealth,
  createRuntimeHealthMonitor,
  interpretFundReply,
} = require('../src/gateway/runtime-health');
const { summarizeUpDown } = require('../src/updown/health');
const { summarizeSentinel } = require('../src/sentinel');
const { createFundStartSupervisor } = require('../src/engine/fund-start-supervisor');

const envelope = (mode, extra = {}, running = true) => ({
  success: true, exchange: 'coinbase', pair: 'BTC-USDC', running,
  status: { isRunning: running, health: { mode, reason: extra.reason ?? null }, uptime: 12 },
});

const makeIPC = (handler, connected = true) => {
  const calls = [];
  return {
    calls,
    isConnected: () => connected,
    request: async (...args) => { calls.push(args); return handler(...args); },
  };
};

/**
 * @param {Parameters<typeof buildRuntimeHealth>[0]['exchangeIPCMap']} ipcs
 * @param {{funds?: {exchange: string, pair: string}[], enabled?: {exchange: string, pair: string}[],
 *   updown?: Parameters<typeof summarizeUpDown>[0], sentinel?: Parameters<typeof summarizeSentinel>[0],
 *   timeoutMs?: number, maxConcurrentProbes?: number, now?: () => number}} [options]
 */
const run = (ipcs, { funds, enabled, updown, sentinel, timeoutMs = 50, maxConcurrentProbes, now } = {}) => {
  const all = funds || [{ exchange: 'coinbase', pair: 'BTC-USDC' }];
  return buildRuntimeHealth({
    exchangeIPCMap: ipcs,
    getConfiguredFunds: () => all,
    getRequiredFunds: () => enabled || all,
    getFeatureHealth: () => ({
      updown: summarizeUpDown(updown || { running: true, priceFresh: true, priceAgeMs: 100, lastPrice: 1 }),
      sentinel: summarizeSentinel(sentinel || { running: true, feedState: 'healthy' }),
    }),
    timeoutMs,
    ...(maxConcurrentProbes !== undefined ? { maxConcurrentProbes } : {}),
    ...(now !== undefined ? { now } : {}),
  });
};

describe('interpretFundReply', () => {
  it('maps production envelopes', () => {
    assert.equal(interpretFundReply(envelope('ACTIVE')).status, 'ok');
    assert.equal(interpretFundReply(envelope('SAFE', { reason: 'ws' })).status, 'safe');
    assert.equal(interpretFundReply(envelope('SAFE', { reason: 'ws' })).reason, 'ws');
    assert.equal(interpretFundReply(envelope('AUTH_DENIED')).status, 'auth_denied');
    const stopped = interpretFundReply(envelope('STOPPED', {}, false));
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.isRunning, false);
    assert.equal(interpretFundReply(envelope('ACTIVE')).isRunning, true);
  });
  it('flags failure, missing status and malformed replies', () => {
    assert.equal(interpretFundReply({ success: false, status: null, error: 'bad state' }).status, 'error');
    assert.equal(interpretFundReply({ success: false, status: null, error: 'bad state' }).reason, 'bad state');
    assert.equal(interpretFundReply({ success: true, running: true }).status, 'error');
    assert.equal(interpretFundReply(null).status, 'error');
    assert.equal(interpretFundReply('x').status, 'error');
    assert.equal(interpretFundReply({ success: true, status: { health: {} } }).status, 'error');
    assert.equal(interpretFundReply({ success: true, status: { health: { mode: 'WAT' } } }).status, 'error');
  });
  it('keeps startup diagnostics when the engine reports a state-read failure', () => {
    const startup = { state: 'blocked', error: 'Repair state', nextRetryAt: null };
    const result = interpretFundReply({ success: false, status: null, error: 'Unreadable state', startup });
    assert.equal(result.status, 'error');
    assert.equal(result.reason, 'Unreadable state');
    assert.deepEqual(result.startup, startup);
  });
});

describe('buildRuntimeHealth', () => {
  it('probes each fund with an explicit pair and timeout', async () => {
    const ipc = makeIPC(() => envelope('ACTIVE'));
    const funds = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'coinbase', pair: 'ETH-USDC' }];
    const h = await run({ coinbase: ipc }, { funds });
    assert.deepEqual(ipc.calls.map((c) => [c[0], c[2], c[3], c[4]]),
      [['regime:health', 'coinbase', 'BTC-USDC', 50], ['regime:health', 'coinbase', 'ETH-USDC', 50]]);
    assert.equal(h.status, 'ok');
    assert.equal(h.engines.coinbase.status, 'ok');
    assert.equal(h.engines.coinbase.isRunning, true);
    assert.equal(h.funds.coinbase['ETH-USDC'].mode, 'ACTIVE');
  });

  for (const [mode, expected] of [['SAFE', 'safe'], ['AUTH_DENIED', 'auth_denied']]) {
    it(`${mode} degrades overall health and exposes mode`, async () => {
      const h = await run({ coinbase: makeIPC(() => envelope(mode, { reason: 'why' })) });
      assert.equal(h.status, 'degraded');
      assert.equal(h.engines.coinbase.status, expected);
      assert.equal(h.engines.coinbase.mode, mode);
      assert.equal(h.engines.coinbase.reason, 'why');
      assert.equal(h.funds.coinbase['BTC-USDC'].exchange, 'coinbase');
    });
  }

  it('failing non-default fund degrades its exchange and overall', async () => {
    const ipc = makeIPC((_c, _p, _e, pair) => (pair === 'ETH-USDC' ? envelope('SAFE') : envelope('ACTIVE')));
    const funds = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'coinbase', pair: 'ETH-USDC' }];
    const h = await run({ coinbase: ipc }, { funds });
    assert.equal(h.status, 'degraded');
    assert.equal(h.engines.coinbase.status, 'safe');
    assert.equal(h.funds.coinbase['BTC-USDC'].status, 'ok');
    assert.equal(h.funds.coinbase['ETH-USDC'].status, 'safe');
  });

  it('success:false, malformed, rejection and timeout all degrade', async () => {
    const cases = [
      [() => ({ success: false, status: null, error: 'unreadable' }), 'error'],
      [() => ({ success: true }), 'error'],
      [() => 'junk', 'error'],
      [() => { throw new Error('boom'); }, 'error'],
      [() => { throw new Error('IPC request timeout: regime:health (coinbase)'); }, 'timeout'],
    ];
    for (const [handler, status] of cases) {
      const h = await run({ coinbase: makeIPC(handler) });
      assert.equal(h.engines.coinbase.status, status);
      assert.equal(h.status, 'degraded');
    }
  });

  it('intentional stop is visible but not an outage', async () => {
    let h = await run({ coinbase: makeIPC(() => envelope('STOPPED', {}, false)) });
    assert.equal(h.status, 'ok');
    assert.equal(h.engines.coinbase.status, 'stopped');
    assert.equal(h.engines.coinbase.isRunning, false);
    h = await run({ coinbase: makeIPC(() => ({ ...envelope('STOPPED', {}, false),
      startup: { state: 'stopped', error: null, nextRetryAt: null } })) });
    assert.equal(h.status, 'ok', 'a supervised intentional stop is still healthy');
  });

  it('reports unfinished startup even when an engine object exposes ACTIVE health', async () => {
    const reply = { ...envelope('ACTIVE', {}, false), startup: { state: 'starting', error: null, nextRetryAt: null } };
    const h = await run({ coinbase: makeIPC(() => reply) });
    assert.equal(h.status, 'degraded');
    assert.equal(h.engines.coinbase.status, 'error');
    assert.equal(h.engines.coinbase.isRunning, false);
    assert.match(h.engines.coinbase.reason, /starting/);
    assert.deepEqual(h.funds.coinbase['BTC-USDC'].startup, reply.startup);
  });

  for (const retryable of [true, false]) {
    it(`surfaces real supervisor ${retryable ? 'retrying' : 'blocked'} state and recovers`, async () => {
      const exchange = 'coinbase';
      const pair = 'ETH-USDC';
      const key = `${exchange}/${pair}`;
      const engines = new Map();
      let succeed = false;
      let retry;
      const supervisor = createFundStartSupervisor({
        startAttempt: async () => {
          if (!succeed) return { success: false, error: 'Dependency unavailable', retryable, needsOperator: !retryable };
          engines.set(key, {});
          return { success: true };
        },
        fundKey: (e, p) => `${e}/${p}`, resolvePair: (_e, p) => p,
        regimeEngines: engines, saveRegimeRunningFlag: () => {},
        logger: () => ({ error() {} }), isPaused: () => null,
        setTimer: (callback, delay) => { retry = callback; return setTimeout(() => {}, delay).unref(); },
        clearTimer: clearTimeout,
      });
      await supervisor.autoResumeFund(exchange, pair);
      // Same envelope as the engine's regime:status handler: no engine
      // synthesizes STOPPED, while startup supervision travels separately.
      const ipc = makeIPC((_c, _p, _e, requestedPair) => requestedPair === pair ? {
        ...envelope(engines.has(key) ? 'ACTIVE' : 'STOPPED', {}, engines.has(key)),
        startup: supervisor.getStatus(exchange, pair),
      } : envelope('ACTIVE'));
      const funds = [{ exchange, pair: 'BTC-USDC' }, { exchange, pair }];
      let h = await run({ coinbase: ipc }, { funds });
      const failed = h.funds[exchange][pair];
      assert.equal(h.status, 'degraded');
      assert.equal(h.engines[exchange].status, 'error');
      assert.equal(failed.status, 'error');
      assert.equal(failed.isRunning, false);
      assert.match(failed.reason, /Dependency unavailable/);
      assert.equal(failed.startup.state, retryable ? 'retrying' : 'blocked');
      assert.equal(h.engines[exchange].startup.state, failed.startup.state);
      if (retryable) assert.ok(failed.startup.nextRetryAt > Date.now());
      else assert.equal(failed.startup.nextRetryAt, null);

      const down = await run({ coinbase: ipc }, { funds: [funds[1]], updown: { running: false }, sentinel: { running: false } });
      assert.equal(down.status, 'critical', 'no ready service remains');

      h = await run({ coinbase: ipc }, { funds, enabled: [funds[0]] });
      assert.equal(h.status, 'ok', 'disabled fund cannot degrade enabled funds');
      assert.equal(h.funds[exchange][pair].status, 'error', 'disabled failure remains visible');

      succeed = true;
      if (retryable) { retry(); await supervisor.settle(); }
      else await supervisor.startFund({}, exchange, pair);
      h = await run({ coinbase: ipc }, { funds });
      assert.equal(h.status, 'ok');
      assert.equal(h.funds[exchange][pair].status, 'ok');
      assert.equal(h.funds[exchange][pair].startup.state, 'running');
      assert.equal(h.funds[exchange][pair].startup.error, null);
    });
  }

  it('unconfigured exchange and disabled-fund failures are not outages', async () => {
    const gemini = makeIPC(() => { throw new Error('should not probe'); }, false);
    const h = await run({ coinbase: makeIPC(() => envelope('ACTIVE')), gemini });
    assert.equal(h.status, 'ok');
    assert.equal(h.engines.gemini.status, 'unconfigured');
    assert.equal(gemini.calls.length, 0);

    const funds = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'gemini', pair: 'BTC-USD' }];
    const h2 = await run({ coinbase: makeIPC(() => envelope('ACTIVE')), gemini: makeIPC(() => {}, false) },
      { funds, enabled: [funds[0]] });
    assert.equal(h2.status, 'ok');
    assert.equal(h2.engines.gemini.status, 'unreachable');
    assert.equal(h2.engines.gemini.required, false);
  });

  it('a required regime fund with an unreachable engine degrades; a stopped one does not', async () => {
    const funds = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'coinbase', pair: 'ETH-USDC' }];
    const down = makeIPC(() => { throw new Error('connect ECONNREFUSED'); });
    const h = await run({ coinbase: down }, { funds, enabled: [funds[0]] });
    assert.equal(h.status, 'degraded');
    assert.equal(h.funds.coinbase['BTC-USDC'].required, true);
    assert.equal(h.funds.coinbase['ETH-USDC'].required, false);
    const stopped = await run({ coinbase: makeIPC(() => envelope('STOPPED', {}, false)) }, { funds, enabled: [] });
    assert.equal(stopped.status, 'ok');
    assert.equal(stopped.funds.coinbase['ETH-USDC'].status, 'stopped');
  });

  it('a stopped fund still marked enabled in config does not degrade health when its engine is down (#2697)', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const pathsModule = require('../src/config/paths');
    const { CONFIG_FORMAT_KEY, CONFIG_FORMAT_VERSION } = require('../src/config/config-schema');
    const reloaded = ['../src/config/fund-paths', '../src/shared-utils', '../src/config/config-utils'].map((m) => require.resolve(m));
    const originalDataDir = pathsModule.DATA_DIR;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-health-required-'));
    try {
      // Re-require the modules that capture DATA_DIR so config and the running
      // flag resolve under this test's own data directory.
      pathsModule.DATA_DIR = dataDir;
      for (const mod of reloaded) delete require.cache[mod];
      const configUtils = require('../src/config/config-utils');
      const { saveRegimeRunningFlag } = require('../src/shared-utils');
      fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
        [CONFIG_FORMAT_KEY]: CONFIG_FORMAT_VERSION,
        exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } } } },
        global: {},
      }));
      configUtils.invalidateConfigCache();

      const down = () => makeIPC(() => { throw new Error('connect ECONNREFUSED'); }, false);
      const health = () => buildRuntimeHealth({
        exchangeIPCMap: { coinbase: down() },
        getConfiguredFunds: configUtils.getConfiguredFunds,
        getRequiredFunds: configUtils.getRequiredFunds,
        getFeatureHealth: () => ({
          updown: summarizeUpDown({ running: true, priceFresh: true, priceAgeMs: 100, lastPrice: 1 }),
          sentinel: summarizeSentinel({ running: true, feedState: 'healthy' }),
        }),
        timeoutMs: 50,
      });

      const stopped = await health();
      assert.deepEqual(configUtils.getRequiredFunds(), []);
      assert.equal(stopped.status, 'ok');
      assert.equal(stopped.funds.coinbase['BTC-USDC'].required, false);

      // Started (running flag set), the same unreachable engine degrades.
      saveRegimeRunningFlag('coinbase', 'BTC-USDC', true);
      const started = await health();
      assert.equal(started.status, 'degraded');
      assert.equal(started.funds.coinbase['BTC-USDC'].required, true);
    } finally {
      pathsModule.DATA_DIR = originalDataDir;
      for (const mod of reloaded) delete require.cache[mod];
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('unreachable enabled engine degrades; all down is critical', async () => {
    const h = await run({ coinbase: makeIPC(() => {}, false) }, { updown: { running: false }, sentinel: { running: false } });
    assert.equal(h.engines.coinbase.status, 'unreachable');
    assert.equal(h.status, 'critical');
    const h2 = await run({ coinbase: makeIPC(() => {}, false) });
    assert.equal(h2.status, 'degraded');
  });

  it('stale UpDown prices degrade and recover', async () => {
    const ipc = makeIPC(() => envelope('ACTIVE'));
    let h = await run({ coinbase: ipc }, { updown: { running: true, priceFresh: false, priceAgeMs: 90000, lastPrice: null } });
    assert.equal(h.status, 'degraded');
    assert.equal(h.engines.updown.status, 'degraded');
    assert.equal(h.engines.updown.priceAgeMs, 90000);
    h = await run({ coinbase: ipc }, { updown: { running: true, priceFresh: true, priceAgeMs: 10, lastPrice: 5 } });
    assert.equal(h.status, 'ok');
    assert.equal(h.engines.updown.status, 'ok');
    h = await run({ coinbase: ipc }, { updown: { running: false, priceFresh: false } });
    assert.equal(h.engines.updown.status, 'stopped');
    assert.equal(h.status, 'ok');
  });

  it('an UpDown price source hold degrades with its reason, however fresh the price', async () => {
    const ipc = makeIPC(() => envelope('ACTIVE'));
    for (const pauseReason of ['source-mismatch', 'setting-unreadable']) {
      const h = await run({ coinbase: ipc }, { updown: { running: true, priceFresh: true, priceAgeMs: 10, lastPrice: 5, pauseReason } });
      assert.equal(h.engines.updown.status, 'degraded', pauseReason);
      assert.equal(h.engines.updown.reason, pauseReason);
      assert.equal(h.status, 'degraded');
    }
    const ok = await run({ coinbase: ipc }, { updown: { running: true, priceFresh: true, priceAgeMs: 10, lastPrice: 5, pauseReason: 'candles-not-seeded' } });
    assert.equal(ok.engines.updown.status, 'ok', 'a warm-up pause is not a hold');
    assert.equal(ok.engines.updown.reason, null);
  });

  it('probes funds concurrently within maxConcurrentProbes and default concurrency cap', async () => {
    const funds = Array.from({ length: 6 }, (_, i) => ({ exchange: 'coinbase', pair: `ASSET${i}-USDC` }));
    for (const [limit, expectedPeak] of [[2, 2], [undefined, DEFAULT_MAX_CONCURRENT_PROBES]]) {
      let active = 0;
      let peak = 0;
      const gates = [];
      const ipc = makeIPC(async () => {
        peak = Math.max(peak, ++active);
        const gate = deferred();
        gates.push(gate);
        await gate.promise;
        active--;
        return envelope('ACTIVE');
      });
      const sweep = run({ coinbase: ipc }, { funds, maxConcurrentProbes: limit });
      await until(() => gates.length === expectedPeak);
      assert.equal(peak, expectedPeak);
      assert.equal(ipc.calls.length, expectedPeak);
      while (ipc.calls.length < funds.length || active > 0) {
        while (gates.length > 0) gates.shift().resolve();
        await new Promise((r) => setImmediate(r));
      }
      const h = await sweep;
      assert.equal(h.status, 'ok');
      assert.equal(peak, expectedPeak);
      assert.equal(ipc.calls.length, funds.length);
    }
  });

  it('preserves configured fund key order when probes resolve out of order', async () => {
    const pairs = ['BTC-USDC', 'ETH-USDC', 'SOL-USDC', 'LTC-USDC'];
    const funds = pairs.map((pair) => ({ exchange: 'coinbase', pair }));
    const gates = new Map(pairs.map((pair) => [pair, deferred()]));
    const ipc = makeIPC(async (_c, _p, _e, pair) => {
      await gates.get(pair).promise;
      return envelope('ACTIVE');
    });
    const sweep = run({ coinbase: ipc }, { funds, maxConcurrentProbes: 4 });
    await until(() => ipc.calls.length === 4);
    for (const pair of [...pairs].reverse()) {
      gates.get(pair).resolve();
      await new Promise((r) => setImmediate(r));
    }
    const h = await sweep;
    assert.deepEqual(Object.keys(h.funds.coinbase), pairs);
  });

  it('short-circuits queued probes to unreachable when IPC disconnects mid-sweep', async () => {
    const funds = Array.from({ length: 5 }, (_, i) => ({ exchange: 'coinbase', pair: `ASSET${i}-USDC` }));
    let connected = true;
    const hold0 = deferred();
    const hold1 = deferred();
    const ipc = makeIPC(async (_c, _p, _e, pair) => {
      if (pair === 'ASSET0-USDC') {
        await hold0.promise;
        connected = false;
        return envelope('ACTIVE');
      }
      await hold1.promise;
      return envelope('ACTIVE');
    });
    ipc.isConnected = () => connected;
    const sweep = run({ coinbase: ipc }, { funds, maxConcurrentProbes: 2 });
    await until(() => ipc.calls.length === 2);
    hold0.resolve();
    hold1.resolve();
    const h = await sweep;
    assert.equal(ipc.calls.length, 2, 'queued funds should not send IPC requests after disconnect');
    assert.equal(h.status, 'degraded');
    assert.equal(h.engines.coinbase.status, 'unreachable');
    assert.equal(h.engines.coinbase.connected, false);
    assert.equal(h.funds.coinbase['ASSET0-USDC'].status, 'ok');
    assert.equal(h.funds.coinbase['ASSET1-USDC'].status, 'ok');
    for (const pair of ['ASSET2-USDC', 'ASSET3-USDC', 'ASSET4-USDC']) {
      assert.equal(h.funds.coinbase[pair].status, 'unreachable');
      assert.equal(h.funds.coinbase[pair].reason, 'engine IPC not connected');
    }
  });

  it('short-circuits queued probes to timeout after an IPC timeout without waiting another window', async () => {
    const funds = Array.from({ length: 6 }, (_, i) => ({ exchange: 'coinbase', pair: `ASSET${i}-USDC` }));
    const hold = deferred();
    const timeoutMsg = 'IPC request timeout: regime:health (coinbase)';
    const ipc = makeIPC(async (_c, _p, _e, pair) => {
      if (pair === 'ASSET0-USDC') throw new Error(timeoutMsg);
      await hold.promise;
      throw new Error(timeoutMsg);
    });
    const sweep = run({ coinbase: ipc }, { funds, maxConcurrentProbes: 2 });
    await until(() => ipc.calls.length === 2);
    hold.resolve();
    const h = await sweep;
    assert.equal(ipc.calls.length, 2, 'queued funds should short-circuit after timeout');
    assert.equal(h.status, 'degraded');
    assert.equal(h.engines.coinbase.status, 'timeout');
    assert.equal(h.engines.coinbase.reason, timeoutMsg);
    for (const { pair } of funds) {
      assert.equal(h.funds.coinbase[pair].status, 'timeout');
      assert.equal(h.funds.coinbase[pair].reason, timeoutMsg);
    }
  });

  it('does not short-circuit remaining probes on fund-level error, safe, auth_denied, or stopped replies', async () => {
    const cases = [
      { pair: 'F0-USDC', handler: () => ({ success: false, status: null, error: 'bad state' }), expectedStatus: 'error' },
      { pair: 'F1-USDC', handler: () => { throw new Error('handler blew up'); }, expectedStatus: 'error' },
      { pair: 'F2-USDC', handler: () => envelope('SAFE', { reason: 'ws' }), expectedStatus: 'safe' },
      { pair: 'F3-USDC', handler: () => envelope('AUTH_DENIED', { reason: 'key' }), expectedStatus: 'auth_denied' },
      { pair: 'F4-USDC', handler: () => envelope('STOPPED', {}, false), expectedStatus: 'stopped' },
      { pair: 'F5-USDC', handler: () => envelope('ACTIVE'), expectedStatus: 'ok' },
    ];
    const handlers = new Map(cases.map(({ pair, handler }) => [pair, handler]));
    const funds = cases.map(({ pair }) => ({ exchange: 'coinbase', pair }));
    const ipc = makeIPC((_c, _p, _e, pair) => handlers.get(pair)());
    const h = await run({ coinbase: ipc }, { funds, maxConcurrentProbes: 2 });
    assert.equal(ipc.calls.length, cases.length, 'all funds must be probed');
    for (const { pair, expectedStatus } of cases) {
      assert.equal(h.funds.coinbase[pair].status, expectedStatus);
    }
  });
});

const { deferred, until, startEngineIpc } = require('./helpers/ipc-command-harness');
const { createIPCClient } = require('../src/ipc/ipc-client');
const { IPC_CHANNELS, IPC_ERROR_CODE } = require('../src/ipc/ipc-protocol');

const monitorDeps = (exchangeIPCMap, getConfiguredFunds, extra = {}) => ({
  exchangeIPCMap,
  getConfiguredFunds,
  getRequiredFunds: getConfiguredFunds,
  getFeatureHealth: () => ({
    updown: summarizeUpDown({ running: true, priceFresh: true }),
    sentinel: summarizeSentinel({ running: true, feedState: 'healthy' }),
  }),
  timeoutMs: 1000,
  ...extra,
});

describe('gateway runtime health monitor', () => {
  it('shares a sweep, snapshots fund configuration, and refreshes after completion', async () => {
    const hold = deferred();
    const configured = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'coinbase', pair: 'ETH-USDC' }];
    let active = 0;
    let peak = 0;
    const ipc = makeIPC(async () => {
      peak = Math.max(peak, ++active);
      await hold.promise;
      active--;
      return envelope('ACTIVE');
    });
    const monitor = createRuntimeHealthMonitor(monitorDeps({ coinbase: ipc }, () => configured));
    const first = monitor.getHealth();
    const concurrent = monitor.getHealth();
    assert.equal(first, concurrent, 'overlapping callers join the exact sweep promise');
    await until(() => ipc.calls.length === 2);
    configured[1].pair = 'SOL-USDC';
    configured.push({ exchange: 'coinbase', pair: 'LTC-USDC' });
    hold.resolve();
    const result = await first;
    assert.deepEqual(Object.keys(result.funds.coinbase), ['BTC-USDC', 'ETH-USDC']);
    assert.equal(peak, 2);
    assert.equal(ipc.calls.length, 2);
    assert.equal(result, await concurrent);
    const next = await monitor.getHealth();
    assert.deepEqual(Object.keys(next.funds.coinbase), ['BTC-USDC', 'SOL-USDC', 'LTC-USDC']);
    assert.equal(ipc.calls.length, 5, 'a completed sweep is not a cached result');
  });

  it('keeps different exchanges parallel and waits for all probes before releasing a failed sweep', async () => {
    const hold = deferred();
    let fail = true;
    const coinbase = makeIPC(() => envelope('ACTIVE'));
    coinbase.isConnected = () => { if (fail) throw new Error('connection lookup failed'); return true; };
    const gemini = makeIPC(async () => { await hold.promise; return envelope('ACTIVE'); });
    const configured = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'gemini', pair: 'BTC-USD' }];
    const monitor = createRuntimeHealthMonitor(monitorDeps({ coinbase, gemini }, () => configured));
    const first = monitor.getHealth();
    const rejection = assert.rejects(first, /connection lookup failed/);
    await until(() => gemini.calls.length === 1);
    assert.equal(monitor.getHealth(), first, "failed exchange cannot release another engine's pending sweep");
    hold.resolve();
    await rejection;
    fail = false;
    const healthy = await monitor.getHealth();
    assert.equal(healthy.status, 'ok');
    assert.equal(gemini.calls.length, 2);
  });

  it('waits for sibling exchange sweeps when an unexpected worker error occurs mid-sweep', async () => {
    const hold = deferred();
    let checks = 0;
    const coinbase = makeIPC(() => envelope('ACTIVE'));
    coinbase.isConnected = () => {
      checks++;
      if (checks >= 3) throw new Error('mid-sweep worker failure');
      return true;
    };
    const gemini = makeIPC(async () => { await hold.promise; return envelope('ACTIVE'); });
    const configured = [
      { exchange: 'coinbase', pair: 'BTC-USDC' },
      { exchange: 'coinbase', pair: 'ETH-USDC' },
      { exchange: 'gemini', pair: 'BTC-USD' },
    ];
    const monitor = createRuntimeHealthMonitor(monitorDeps({ coinbase, gemini }, () => configured, { maxConcurrentProbes: 1 }));
    const first = monitor.getHealth();
    const rejection = assert.rejects(first, /mid-sweep worker failure/);
    await until(() => gemini.calls.length === 1 && checks >= 3);
    assert.equal(monitor.getHealth(), first, 'worker error must wait for sibling exchange sweep to settle');
    hold.resolve();
    await rejection;
  });

  it('probes different exchanges concurrently', async () => {
    const hold = deferred();
    const coinbase = makeIPC(async () => { await hold.promise; return envelope('ACTIVE'); });
    const gemini = makeIPC(async () => { await hold.promise; return envelope('ACTIVE'); });
    const configured = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'gemini', pair: 'BTC-USD' }];
    const monitor = createRuntimeHealthMonitor(monitorDeps({ coinbase, gemini }, () => configured));
    const sweep = monitor.getHealth();
    await until(() => coinbase.calls.length === 1 && gemini.calls.length === 1);
    hold.resolve();
    assert.equal((await sweep).status, 'ok');
  });

  for (const count of [5, 8]) {
    it(`reports ${count} healthy funds through production IPC while leaving stop capacity available`, async (t) => {
      const hold = deferred();
      t.after(() => hold.resolve());
      let probes = 0;
      let active = 0;
      let peak = 0;
      const engine = await startEngineIpc((server) => {
        server.onRequest(IPC_CHANNELS.REGIME_HEALTH, async () => {
          probes++;
          peak = Math.max(peak, ++active);
          try { await hold.promise; return envelope('ACTIVE'); }
          finally { active--; }
        });
        server.onRequest(IPC_CHANNELS.REGIME_STOP, () => ({ success: true, stopped: true }));
      });
      t.after(() => engine.server.stop());
      const ipc = createIPCClient(engine.url, 'health-test');
      t.after(() => ipc.disconnect());
      ipc.connect();
      await until(() => ipc.isConnected(), 'health IPC connected');
      const configured = Array.from({ length: count }, (_, i) => ({ exchange: 'coinbase', pair: `ASSET${i}-USDC` }));
      const expectedConcurrency = Math.min(count, DEFAULT_MAX_CONCURRENT_PROBES);
      const monitor = createRuntimeHealthMonitor(monitorDeps({ coinbase: ipc }, () => configured));
      const sweeps = Array.from({ length: 12 }, () => monitor.getHealth());
      await until(() => probes === expectedConcurrency, 'bounded held health probes');
      assert.deepEqual(await ipc.request(IPC_CHANNELS.REGIME_STOP, {}, 'coinbase', configured[0].pair, 1000),
        { success: true, stopped: true });
      assert.equal(probes, expectedConcurrency, 'health callers stay within bounded engine probe concurrency');
      hold.resolve();
      const results = await Promise.all(sweeps);
      assert.equal(probes, count, 'each fund probed once despite overlapping health requests');
      assert.equal(peak, expectedConcurrency);
      for (const result of results) {
        assert.equal(result.status, 'ok');
        assert.equal(Object.keys(result.funds.coinbase).length, count);
        assert.ok(Object.values(result.funds.coinbase).every((fund) => fund.status === 'ok'));
      }
      assert.equal((await monitor.getHealth()).status, 'ok');
      assert.equal(probes, count * 2, 'next request performs a fresh production IPC sweep');
    });
  }
});

describe('runtime health with real regime:health IPC handler', () => {
  const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');

  /**
   * @param {{engines?: Map<string, any>, startStatus?: Record<string, any>,
   *   loadState?: (ex: string, p: string) => {state: any, error: string|null},
   *   isStopInFlight?: (ex: string, p: string) => boolean}} [opts]
   */
  const makeHandlerIpc = ({ engines = new Map(), startStatus = {}, loadState, isStopInFlight } = {}) => {
    /** @type {Map<string, Function>} */
    const handlers = new Map();
    registerRegimeIpcHandlers(
      { onRequest: (channel, handler) => handlers.set(channel, handler) },
      {
        regimeEngines: engines,
        resolvePair: (_ex, p) => p,
        fundKey: (ex, p) => `${ex}/${p}`,
        fundLabel: (ex, p) => `${ex}/${p}`,
        logger: () => ({ error() {}, warn() {}, info() {} }),
        getStartStatus: (ex, p) => startStatus[`${ex}/${p}`] ?? null,
        isDryRunFund: () => false,
        loadFundRegimeStateReadOnlySafe: loadState || (() => ({ state: { position: {} }, error: null })),
        isStopInFlight: isStopInFlight || (() => false),
        getMarketDataService: () => assert.fail('regime:health must not call getMarketDataService'),
        closeDrainedEmptyPosition: () => assert.fail('regime:health must not auto-close drained funds'),
        saveFundRegimeState: () => assert.fail('regime:health must not write state'),
        describePlacementIntents: () => assert.fail('regime:health must not read placement intents'),
      },
    );
    return makeIPC((channel, payload, exchange, pair) => {
      const handler = handlers.get(channel);
      assert.ok(handler, `${channel} must be registered`);
      return handler(payload, exchange, pair);
    });
  };

  it('produces identical health roll-ups for ACTIVE, SAFE, AUTH_DENIED, STOPPED, startup-pending, and unreadable state', async () => {
    const mockEngine = (mode, reason = null, isRunning = true) => ({
      getHealth: () => ({
        isRunning,
        health: {
          mode,
          reason,
          since: Date.now(),
          denialScope: mode === 'AUTH_DENIED' ? 'account' : null,
          healthChecks: { wsConnected: true, lastTickerMs: 1, lastOrderUpdateMs: 1, restErrorCount: 0, rateLimitCount: 0, avgLatencyMs: 5, persistenceFailureCount: 0 },
        },
      }),
      getStatus: () => assert.fail('regime:health must not call engine.getStatus()'),
    });

    const engines = new Map([
      ['coinbase/ACTIVE-USDC', mockEngine('ACTIVE')],
      ['coinbase/SAFE-USDC', mockEngine('SAFE', 'websocket_disconnected')],
      ['coinbase/AUTH-USDC', mockEngine('AUTH_DENIED', 'ip_not_allowed')],
      ['coinbase/STARTING-USDC', mockEngine('ACTIVE', null, true)],
    ]);
    const startStatus = {
      'coinbase/ACTIVE-USDC': { state: 'running', error: null, nextRetryAt: null },
      'coinbase/SAFE-USDC': { state: 'running', error: null, nextRetryAt: null },
      'coinbase/AUTH-USDC': { state: 'running', error: null, nextRetryAt: null },
      'coinbase/STARTING-USDC': { state: 'starting', error: null, nextRetryAt: null },
      'coinbase/STOPPED-USDC': { state: 'stopped', error: null, nextRetryAt: null },
      'coinbase/CORRUPT-USDC': { state: 'blocked', error: 'Repair state file', nextRetryAt: null },
    };
    const ipc = makeHandlerIpc({
      engines,
      startStatus,
      loadState: (_ex, p) => (p === 'CORRUPT-USDC'
        ? { state: null, error: 'Corrupted regime-state.json' }
        : { state: { position: {} }, error: null }),
    });
    const funds = [
      'ACTIVE-USDC', 'SAFE-USDC', 'AUTH-USDC', 'STARTING-USDC', 'STOPPED-USDC', 'CORRUPT-USDC',
    ].map((pair) => ({ exchange: 'coinbase', pair }));

    const h = await run({ coinbase: ipc }, { funds });
    assert.equal(h.status, 'degraded');
    assert.equal(h.funds.coinbase['ACTIVE-USDC'].status, 'ok');
    assert.equal(h.funds.coinbase['ACTIVE-USDC'].isRunning, true);
    assert.equal(h.funds.coinbase['SAFE-USDC'].status, 'safe');
    assert.equal(h.funds.coinbase['SAFE-USDC'].reason, 'websocket_disconnected');
    assert.equal(h.funds.coinbase['AUTH-USDC'].status, 'auth_denied');
    assert.equal(h.funds.coinbase['AUTH-USDC'].reason, 'ip_not_allowed');
    assert.equal(h.funds.coinbase['STARTING-USDC'].status, 'error');
    assert.equal(h.funds.coinbase['STARTING-USDC'].isRunning, false);
    assert.match(h.funds.coinbase['STARTING-USDC'].reason, /starting/);
    assert.equal(h.funds.coinbase['STOPPED-USDC'].status, 'stopped');
    assert.equal(h.funds.coinbase['STOPPED-USDC'].isRunning, false);
    assert.equal(h.funds.coinbase['CORRUPT-USDC'].status, 'error');
    assert.equal(h.funds.coinbase['CORRUPT-USDC'].reason, 'Corrupted regime-state.json');
    assert.deepEqual(h.funds.coinbase['CORRUPT-USDC'].startup, startStatus['coinbase/CORRUPT-USDC']);
  });
});

describe('mixed-revision regime:health compatibility fallback', () => {
  it('falls back to regime:status over production IPC when an older engine has no regime:health handler, and switches back after upgrade', async (t) => {
    const statusPairs = [];
    const healthPairs = [];
    const engine = await startEngineIpc((server) => {
      server.onRequest(IPC_CHANNELS.REGIME_STATUS, async (_payload, _exchange, pair) => {
        statusPairs.push(pair);
        return pair === 'SOL-USDC' ? envelope('STOPPED', {}, false) : envelope('ACTIVE');
      });
    });
    t.after(() => engine.server.stop());
    const ipc = createIPCClient(engine.url, 'legacy-engine');
    t.after(() => ipc.disconnect());
    ipc.connect();
    await until(() => ipc.isConnected(), 'legacy engine IPC connected');

    const funds = [
      { exchange: 'coinbase', pair: 'BTC-USDC' },
      { exchange: 'coinbase', pair: 'ETH-USDC' },
      { exchange: 'coinbase', pair: 'SOL-USDC' },
    ];
    const hLegacy = await run({ coinbase: ipc }, { funds, maxConcurrentProbes: 1 });
    assert.equal(hLegacy.status, 'ok');
    assert.equal(hLegacy.engines.coinbase.status, 'ok');
    assert.equal(hLegacy.funds.coinbase['BTC-USDC'].status, 'ok');
    assert.equal(hLegacy.funds.coinbase['ETH-USDC'].status, 'ok');
    assert.equal(hLegacy.funds.coinbase['SOL-USDC'].status, 'stopped');
    assert.deepEqual(statusPairs, ['BTC-USDC', 'ETH-USDC', 'SOL-USDC']);

    // Once the engine supports regime:health (e.g. after upgrade/restart),
    // the next sweep uses regime:health directly without calling regime:status.
    statusPairs.length = 0;
    engine.server.onRequest(IPC_CHANNELS.REGIME_HEALTH, async (_payload, _exchange, pair) => {
      healthPairs.push(pair);
      return pair === 'SOL-USDC' ? envelope('STOPPED', {}, false) : envelope('ACTIVE');
    });
    const hUpgraded = await run({ coinbase: ipc }, { funds, maxConcurrentProbes: 1 });
    assert.equal(hUpgraded.status, 'ok');
    assert.deepEqual(healthPairs, ['BTC-USDC', 'ETH-USDC', 'SOL-USDC']);
    assert.deepEqual(statusPairs, []);
  });

  it('reuses regime:status for remaining queued funds in the same sweep after unsupported-channel detection', async () => {
    const ipc = makeIPC((channel) => {
      if (channel === IPC_CHANNELS.REGIME_HEALTH) {
        throw Object.assign(new Error(`No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`), { code: IPC_ERROR_CODE.HANDLER });
      }
      return envelope('ACTIVE');
    });
    const funds = [
      { exchange: 'coinbase', pair: 'BTC-USDC' },
      { exchange: 'coinbase', pair: 'ETH-USDC' },
      { exchange: 'coinbase', pair: 'SOL-USDC' },
    ];
    const h = await run({ coinbase: ipc }, { funds, maxConcurrentProbes: 1 });
    assert.equal(h.status, 'ok');
    assert.deepEqual(ipc.calls.map((c) => [c[0], c[3]]), [
      [IPC_CHANNELS.REGIME_HEALTH, 'BTC-USDC'],
      [IPC_CHANNELS.REGIME_STATUS, 'BTC-USDC'],
      [IPC_CHANNELS.REGIME_STATUS, 'ETH-USDC'],
      [IPC_CHANNELS.REGIME_STATUS, 'SOL-USDC'],
    ]);
  });

  it('surfaces health errors and timeouts returned by the regime:status fallback', async () => {
    const fallbackTimeout = Object.assign(new Error('IPC request timeout: regime:status (coinbase)'), { code: IPC_ERROR_CODE.TIMEOUT });
    const ipcTimeout = makeIPC((channel) => {
      if (channel === IPC_CHANNELS.REGIME_HEALTH) {
        throw Object.assign(new Error(`No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`), { code: IPC_ERROR_CODE.HANDLER });
      }
      throw fallbackTimeout;
    });
    const funds = [
      { exchange: 'coinbase', pair: 'BTC-USDC' },
      { exchange: 'coinbase', pair: 'ETH-USDC' },
    ];
    const hTimeout = await run({ coinbase: ipcTimeout }, { funds, maxConcurrentProbes: 1 });
    assert.equal(hTimeout.status, 'degraded');
    assert.equal(hTimeout.engines.coinbase.status, 'timeout');
    assert.equal(hTimeout.funds.coinbase['ETH-USDC'].status, 'timeout');
    assert.equal(ipcTimeout.calls.length, 2, 'fallback timeout short-circuits queued probes');

    const ipcSafe = makeIPC((channel) => {
      if (channel === IPC_CHANNELS.REGIME_HEALTH) {
        throw Object.assign(new Error(`No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`), { code: IPC_ERROR_CODE.HANDLER });
      }
      return envelope('SAFE', { reason: 'ws' });
    });
    const hSafe = await run({ coinbase: ipcSafe });
    assert.equal(hSafe.status, 'degraded');
    assert.equal(hSafe.engines.coinbase.status, 'safe');
    assert.equal(hSafe.engines.coinbase.reason, 'ws');
  });

  it('does not fall back to regime:status on transport, timeout, uncoded, other handler, or health failures', async () => {
    const unsupportedMsg = `No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`;
    const cases = [
      {
        name: 'timeout error',
        handler: () => { throw Object.assign(new Error('IPC request timeout: regime:health (coinbase)'), { code: IPC_ERROR_CODE.TIMEOUT }); },
        expectedStatus: 'timeout',
      },
      {
        name: 'timeout error with spoofed message',
        handler: () => { throw Object.assign(new Error(unsupportedMsg), { code: IPC_ERROR_CODE.TIMEOUT }); },
        expectedStatus: 'timeout',
      },
      {
        name: 'transport error',
        handler: () => { throw Object.assign(new Error('IPC connection closed (coinbase)'), { code: IPC_ERROR_CODE.TRANSPORT }); },
        expectedStatus: 'error',
      },
      {
        name: 'transport error with spoofed message',
        handler: () => { throw Object.assign(new Error(unsupportedMsg), { code: IPC_ERROR_CODE.TRANSPORT }); },
        expectedStatus: 'error',
      },
      {
        name: 'uncoded error with unsupported message',
        handler: () => { throw new Error(unsupportedMsg); },
        expectedStatus: 'error',
      },
      {
        name: 'other handler error',
        handler: () => { throw Object.assign(new Error('Internal server error'), { code: IPC_ERROR_CODE.HANDLER }); },
        expectedStatus: 'error',
      },
      {
        name: 'unsupported error for a different channel',
        handler: () => { throw Object.assign(new Error('No handler for channel: regime:status'), { code: IPC_ERROR_CODE.HANDLER }); },
        expectedStatus: 'error',
      },
      {
        name: 'health failure reply',
        handler: () => ({ success: false, status: null, error: 'Corrupted state' }),
        expectedStatus: 'error',
      },
      {
        name: 'SAFE reply',
        handler: () => envelope('SAFE', { reason: 'ws' }),
        expectedStatus: 'safe',
      },
    ];

    for (const { name, handler, expectedStatus } of cases) {
      const ipc = makeIPC((channel) => {
        if (channel === IPC_CHANNELS.REGIME_STATUS) {
          assert.fail(`must not fall back to regime:status for ${name}`);
        }
        return handler();
      });
      const h = await run({ coinbase: ipc });
      assert.equal(h.status, 'degraded', name);
      assert.equal(h.engines.coinbase.status, expectedStatus, name);
      assert.deepEqual(ipc.calls.map((c) => c[0]), [IPC_CHANNELS.REGIME_HEALTH], name);
    }
  });

  it('passes only the remaining monotonic per-fund budget to the regime:status fallback', async () => {
    let clock = 1000;
    const ipc = makeIPC((channel, _payload, _exchange, pair, timeoutMs) => {
      if (channel === IPC_CHANNELS.REGIME_HEALTH) {
        clock += 30.4;
        throw Object.assign(new Error(`No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`), { code: IPC_ERROR_CODE.HANDLER });
      }
      if (pair === 'BTC-USDC') {
        assert.equal(timeoutMs, 19, 'fallback must receive floored remaining budget (50 - 30.4 = 19ms)');
      }
      return envelope('ACTIVE');
    });
    const funds = [
      { exchange: 'coinbase', pair: 'BTC-USDC' },
      { exchange: 'coinbase', pair: 'ETH-USDC' },
    ];
    const h = await run({ coinbase: ipc }, { funds, timeoutMs: 50, maxConcurrentProbes: 1, now: () => clock });
    assert.equal(h.status, 'ok');
    assert.deepEqual(ipc.calls.map((c) => [c[0], c[3], c[4]]), [
      [IPC_CHANNELS.REGIME_HEALTH, 'BTC-USDC', 50],
      [IPC_CHANNELS.REGIME_STATUS, 'BTC-USDC', 19],
      [IPC_CHANNELS.REGIME_STATUS, 'ETH-USDC', 50],
    ]);

    // When a 30ms legacy reply would exceed the 20ms remaining from a 50ms budget,
    // the fallback receives 20ms and surfaces timeout rather than succeeding past budget.
    let clockExceed = 2000;
    const ipcExceed = makeIPC((channel, _payload, exchange, _pair, timeoutMs) => {
      if (channel === IPC_CHANNELS.REGIME_HEALTH) {
        clockExceed += 30;
        throw Object.assign(new Error(`No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`), { code: IPC_ERROR_CODE.HANDLER });
      }
      assert.equal(timeoutMs, 20);
      if (30 > timeoutMs) {
        throw Object.assign(new Error(`IPC request timeout: ${channel} (${exchange})`), { code: IPC_ERROR_CODE.TIMEOUT });
      }
      return envelope('ACTIVE');
    });
    const hExceed = await run({ coinbase: ipcExceed }, { timeoutMs: 50, now: () => clockExceed });
    assert.equal(hExceed.status, 'degraded');
    assert.equal(hExceed.engines.coinbase.status, 'timeout');
    assert.equal(hExceed.funds.coinbase['BTC-USDC'].status, 'timeout');
    assert.deepEqual(ipcExceed.calls.map((c) => [c[0], c[4]]), [
      [IPC_CHANNELS.REGIME_HEALTH, 50],
      [IPC_CHANNELS.REGIME_STATUS, 20],
    ]);
  });

  it('returns the normal timeout result without dispatching fallback when per-fund budget is exhausted', async () => {
    for (const elapsed of [49.6, 50, 65]) {
      let clock = 5000;
      const ipc = makeIPC((channel) => {
        if (channel === IPC_CHANNELS.REGIME_STATUS) {
          assert.fail(`must not dispatch regime:status when budget is exhausted (elapsed=${elapsed}ms)`);
        }
        clock += elapsed;
        throw Object.assign(new Error(`No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`), { code: IPC_ERROR_CODE.HANDLER });
      });
      const funds = [
        { exchange: 'coinbase', pair: 'BTC-USDC' },
        { exchange: 'coinbase', pair: 'ETH-USDC' },
      ];
      const h = await run({ coinbase: ipc }, { funds, timeoutMs: 50, maxConcurrentProbes: 1, now: () => clock });
      assert.equal(h.status, 'degraded', `elapsed=${elapsed}`);
      assert.equal(h.engines.coinbase.status, 'timeout', `elapsed=${elapsed}`);
      assert.equal(h.funds.coinbase['BTC-USDC'].status, 'timeout', `elapsed=${elapsed}`);
      assert.equal(h.funds.coinbase['BTC-USDC'].reason, 'IPC request timeout: regime:status (coinbase)', `elapsed=${elapsed}`);
      assert.equal(h.funds.coinbase['BTC-USDC'].mode, null, `elapsed=${elapsed}`);
      assert.equal(h.funds.coinbase['BTC-USDC'].isRunning, false, `elapsed=${elapsed}`);
      assert.equal(h.funds.coinbase['BTC-USDC'].uptime, null, `elapsed=${elapsed}`);
      assert.equal(h.funds.coinbase['BTC-USDC'].startup, null, `elapsed=${elapsed}`);
      assert.equal(h.funds.coinbase['ETH-USDC'].status, 'timeout', `queued fund short-circuits on timeout (elapsed=${elapsed})`);
      assert.deepEqual(ipc.calls.map((c) => [c[0], c[3], c[4]]), [
        [IPC_CHANNELS.REGIME_HEALTH, 'BTC-USDC', 50],
      ], `elapsed=${elapsed}`);
    }
  });
});
