const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { LIFECYCLE, closeDrainedEmptyPosition, returnPositionToActive } = require('../src/regime/regime-state-store');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');

describe('closeDrainedEmptyPosition (issue #1131)', () => {
  it('closes a draining position with no asset and no bodies', () => {
    const position = { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [], cyclesCompleted: 7 };
    assert.equal(closeDrainedEmptyPosition(position, 1234), true);
    assert.equal(position.lifecycle, LIFECYCLE.CLOSED);
    assert.equal(position.lifecycleChangedAt, 1234);
    assert.equal(position.lifecycleClosedCycle, 7);
  });

  it('closes over a stale ladderActive flag when no rung is saved, and clears it', () => {
    const position = { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, ladderActive: true, pendingLadderOrders: [] };
    assert.equal(closeDrainedEmptyPosition(position), true);
    assert.equal(position.lifecycle, LIFECYCLE.CLOSED);
    assert.equal(position.ladderActive, false);
  });

  it('leaves a draining position with bodies, asset, or resting buys untouched', () => {
    for (const extra of [
      { celestialBodies: [{}] },
      { totalAsset: 0.5 },
      { pendingEntryOrders: [{ orderId: 'e-1' }] },
      { pendingLadderOrders: [{ orderId: 'l-1' }] },
      { orphanGate: { orders: { o1: {} } } },
    ]) {
      const position = { lifecycle: LIFECYCLE.DRAINING, ...extra };
      assert.equal(closeDrainedEmptyPosition(position), false);
      assert.equal(position.lifecycle, LIFECYCLE.DRAINING);
      assert.equal(position.lifecycleChangedAt, undefined);
    }
  });

  it('returns a draining or closed position to active and leaves an active one', () => {
    const draining = { lifecycle: LIFECYCLE.DRAINING, lifecycleReason: 'winding down', totalAsset: 2 };
    assert.equal(returnPositionToActive(draining, 50), true);
    assert.equal(draining.lifecycle, LIFECYCLE.ACTIVE);
    assert.equal(draining.lifecycleChangedAt, 50);
    assert.equal(draining.lifecycleReason, null);
    assert.equal(draining.totalAsset, 2);

    const closed = { lifecycle: LIFECYCLE.CLOSED, lifecycleReason: 'done' };
    assert.equal(returnPositionToActive(closed), true);
    assert.equal(closed.lifecycle, LIFECYCLE.ACTIVE);

    const active = { lifecycle: LIFECYCLE.ACTIVE, lifecycleReason: 'keep' };
    assert.equal(returnPositionToActive(active), false);
    assert.equal(active.lifecycleReason, 'keep');
    assert.equal(returnPositionToActive(null), false);
  });

  it('ignores non-draining and missing positions', () => {
    assert.equal(closeDrainedEmptyPosition(null), false);
    const active = { lifecycle: LIFECYCLE.ACTIVE, totalAsset: 0 };
    assert.equal(closeDrainedEmptyPosition(active), false);
    assert.equal(active.lifecycle, LIFECYCLE.ACTIVE);
  });
});

describe('regime:status runtime behavior', () => {
  const makeStatusHandler = ({ engine, startup, state, stateError, configuredDryRun = true, getManualTradeStore, guards } = {}) => {
    const handlers = new Map();
    const writes = [];
    const emitted = [];
    const deps = {
      regimeEngines: new Map(engine ? [['coinbase:BTC-USD', engine]] : []),
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}:${pair}`,
      fundLabel: () => 'test fund',
      logger: () => ({ info() {}, error() {} }),
      ioProxy: { emit: (...args) => emitted.push(args) },
      getFundConfig: () => ({ dryRun: configuredDryRun }),
      isDryRunFund: () => false,
      getStartStatus: () => startup,
      loadRegimeStateSafe: () => ({ state, error: stateError }),
      getMarketDataService: () => null,
      getManualTradeStore,
      closeDrainedEmptyPosition,
      LIFECYCLE,
      saveFundRegimeState: (...args) => writes.push(['state', ...args]),
      saveRegimeRunningFlag: (...args) => writes.push(['running', ...args]),
      ...guards,
    };
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, deps);
    return { read: () => handlers.get(IPC_CHANNELS.REGIME_STATUS)({}, 'coinbase', 'BTC-USD'), writes, emitted };
  };

  it('persists a drained empty stopped fund before clearing its running flag', async () => {
    const state = { position: { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [] } };
    const { read, writes, emitted } = makeStatusHandler({ state });
    const result = await read();
    assert.deepEqual(writes.map(([kind]) => kind), ['state', 'running']);
    assert.equal(writes[0][3].position.lifecycle, LIFECYCLE.CLOSED);
    assert.deepEqual(writes[1].slice(1), ['coinbase', 'BTC-USD', false]);
    assert.equal(result.success, true);
    assert.equal(result.running, false);
    assert.ok(result.status);
    assert.deepEqual(emitted, [['regime:closed', { exchange: 'coinbase', pair: 'BTC-USD', isDryRun: true }]]);
  });

  it('tears down an auto-closed fund and survives a failed chart flush', async () => {
    const state = { position: { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [] } };
    const cleaned = [];
    const errors = [];
    const { read, emitted } = makeStatusHandler({ state, guards: {
      cleanupClosedFund: async (...args) => { cleaned.push(args); throw new Error('flush failed'); },
      logger: () => ({ info() {}, warn: (message) => errors.push(message), error() {} }),
    } });
    assert.equal((await read()).success, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(cleaned, [['coinbase', 'BTC-USD']]);
    assert.equal(emitted.length, 1);
    assert.match(errors[0], /flush failed/);
  });

  it('emits false for an auto-closed live fund', async () => {
    const state = { position: { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [] } };
    const { read, emitted } = makeStatusHandler({ state, configuredDryRun: false });
    await read();
    assert.deepEqual(emitted, [['regime:closed', { exchange: 'coinbase', pair: 'BTC-USD', isDryRun: false }]]);
  });

  it('does not write stopped non-empty, resting-buy, or active funds', async () => {
    for (const position of [
      { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0.5, celestialBodies: [] },
      { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [{ id: 'b-1', tier: 'moon' }] },
      { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [], pendingEntryOrders: [{ orderId: 'e-1' }] },
      { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [], pendingLadderOrders: [{ orderId: 'l-1' }] },
      { lifecycle: LIFECYCLE.ACTIVE, totalAsset: 0, celestialBodies: [] },
    ]) {
      const { read, writes, emitted } = makeStatusHandler({ state: { position } });
      const result = await read();
      assert.equal(result.success, true);
      assert.deepEqual(writes, []);
      assert.deepEqual(emitted, []);
    }
  });

  it('leaves a stopped live fund draining while a placement is unresolved (#3168)', async () => {
    const state = { position: { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [] } };
    const trades = [{ status: 'buy_pending' }];
    const { read, writes } = makeStatusHandler({ state, configuredDryRun: false, getManualTradeStore: () => ({ getAll: () => trades }) });
    await read();
    assert.deepEqual(writes, []);
    trades.length = 0;
    await read();
    assert.deepEqual(writes.map(([kind]) => kind), ['state', 'running']);
  });

  for (const [reason, guards] of Object.entries({
    'DCA import recovery': { isDcaImportPending: (ex, pair) => ex === 'coinbase' && pair === 'BTC-USD' },
    'a stopped-fund write': { stoppedFundWrites: { isWriting: (key) => key === 'coinbase:BTC-USD' } },
    'startup': { isStartInFlight: (ex, pair) => ex === 'coinbase' && pair === 'BTC-USD' },
    'restore recovery': { hasRestoreForExchange: (ex) => ex === 'coinbase' },
  })) {
    it(`reports a draining fund without auto-closing during ${reason}`, async () => {
      const state = { position: { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [] } };
      const { read, writes, emitted } = makeStatusHandler({ state, guards });
      assert.equal((await read()).success, true);
      assert.equal(state.position.lifecycle, LIFECYCLE.DRAINING);
      assert.deepEqual(writes, []);
      assert.deepEqual(emitted, []);
    });
  }

  it('returns corrupt-state details without writing', async () => {
    const startup = { state: 'stopped' };
    const { read, writes } = makeStatusHandler({ state: null, stateError: 'corrupt state', startup });
    assert.deepEqual(await read(), {
      success: false, exchange: 'coinbase', pair: 'BTC-USD', running: false,
      status: null, error: 'corrupt state', startup,
    });
    assert.deepEqual(writes, []);
  });

  it('computes running from engine presence and startup state', async () => {
    for (const [startup, running] of [[undefined, true], [{ state: 'running' }, true], [{ state: 'starting' }, false]]) {
      const engine = { getStatus: () => ({ healthy: true }) };
      const { read } = makeStatusHandler({ engine, startup });
      assert.deepEqual(await read(), {
        success: true, exchange: 'coinbase', pair: 'BTC-USD', running,
        status: { healthy: true }, startup,
      });
    }
  });

  it('puts the start state inside the status of a fund with no running engine (#3735)', async () => {
    const startup = { state: 'retrying', error: 'fetch failed', nextRetryAt: 123 };
    const state = { position: { lifecycle: LIFECYCLE.ACTIVE, totalAsset: 0, celestialBodies: [] } };
    const stopped = await makeStatusHandler({ state, startup }).read();
    assert.deepEqual(stopped.status.startup, startup);
    assert.deepEqual(stopped.startup, startup, 'runtime health reads the top-level field');

    const starting = { state: 'starting', error: null, nextRetryAt: null };
    const building = await makeStatusHandler({ startup: starting, engine: { getStatus: () => ({ isRunning: false }) } }).read();
    assert.deepEqual(building.status.startup, starting);

    const running = await makeStatusHandler({ startup: { state: 'running' }, engine: { getStatus: () => ({ isRunning: true }) } }).read();
    assert.equal(Object.hasOwn(running.status, 'startup'), false);
  });
});
