// Issue #1604: the persistence cluster lives in regime-state-persistence.js.
// Pins the factory's contract in isolation; the engine-level behavior is
// covered by engine-persistence-resilience / sigusr1-reload-inflight tests.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getRegimeStateFile, loadFundRegimeState, saveFundRegimeState } = require('../../../src/regime/regime-state-store');

const { createEngineStatePersistence, RELOADABLE_STATE_FIELDS } = require('../../../src/regime/regime-state-persistence');

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const make = (overrides = {}) => {
  const positionState = { realizedPnL: 999, realizedAssetPnL: 999, celestialState: {} };
  const derived = { realizedPnL: 12.5, realizedAssetPnL: 0.25 };
  const flags = { mutating: false, ladderBusy: false };
  const deps = {
    exchange: 'coinbase', pair: '__test1604__', baseCurrency: 'BTC', fundLabel: 'coinbase/__test1604__',
    isDryRun: false, logger: noopLogger,
    positionState, replacePositionState: () => {}, createInitialPositionState: () => ({}),
    fillLedger: { getDerivedRealizedPnL: () => derived, isDirty: () => false },
    tpOptimizer: {}, sizeOptimizer: {}, regimeDetector: {}, macroRegime: null, marketState: {},
    healthMonitor: {},
    engineLocks: { isMutatingPosition: () => flags.mutating, isLadderBusy: () => flags.ladderBusy, isBackupFenced: () => false, getFlags: () => ({}) },
    tpPlacementInFlight: new Set(), completedMergeTpOrders: new Map(), isExtendInFlight: () => false,
    getOrderExecutor: () => ({}),
    persistEpisodeState: () => {}, restoreEpisodeState: () => {},
    ...overrides,
  };
  const {
    replacePositionState, createInitialPositionState, tpOptimizer, sizeOptimizer, regimeDetector,
    healthMonitor, isExtendInFlight, persistEpisodeState, restoreEpisodeState,
    ...ctx
  } = deps;
  const api = createEngineStatePersistence({
    ctx, replacePositionState, createInitialPositionState, tpOptimizer, sizeOptimizer,
    regimeDetector, healthMonitor, isExtendInFlight,
    persistEpisodeState, restoreEpisodeState,
  });
  return { api, positionState, derived, flags };
};

describe('createEngineStatePersistence (issue #1604)', () => {
  it('exposes the extracted persistence functions', () => {
    const { api } = make();
    for (const name of [
      'snapshotDryRunState', 'saveDryRunState', 'saveDryRunStateGuarded', 'loadDryRunState',
      'refreshRealizedFromCyclePairs', 'syncActiveCycleIdAfterRecalc', 'resyncLiveCycleCountersAfterRecalc',
      'saveLiveState', 'saveLiveStateGuarded', 'describeReloadBlocker', 'reloadStateFromDisk', 'loadLiveState',
    ]) assert.equal(typeof api[name], 'function', name);
    assert.deepEqual([...RELOADABLE_STATE_FIELDS], ['celestialState']);
  });

  it('refreshRealizedFromCyclePairs assigns (never accumulates) the ledger-derived P&L', () => {
    const { api, positionState } = make();
    api.refreshRealizedFromCyclePairs();
    api.refreshRealizedFromCyclePairs();
    assert.equal(positionState.realizedPnL, 12.5);
    assert.equal(positionState.realizedAssetPnL, 0.25);
    assert.equal('heldAssetCostBasis' in positionState, false, 'the ledger open-buy cost is not copied onto the position (#2642)');
    assert.equal('bodiesRealizedPnL' in positionState.celestialState, false, 'no realized mirror on celestialState (#2644)');
  });

  it('describeReloadBlocker reports the first blocker in priority order, else null', () => {
    const tpPlacementInFlight = new Set();
    let extending = false;
    let dirty = false;
    const { api, flags } = make({
      tpPlacementInFlight, isExtendInFlight: () => extending,
      fillLedger: { getDerivedRealizedPnL: () => ({}), isDirty: () => dirty },
    });
    assert.equal(api.describeReloadBlocker(), null);
    dirty = true;
    assert.match(api.describeReloadBlocker(), /unsaved/);
    extending = true;
    assert.match(api.describeReloadBlocker(), /extend/);
    tpPlacementInFlight.add('x');
    assert.match(api.describeReloadBlocker(), /take-profit placement/);
    flags.ladderBusy = true;
    assert.match(api.describeReloadBlocker(), /ladder/);
    flags.mutating = true;
    assert.match(api.describeReloadBlocker(), /merge, reconcile, or fill/);
  });

  it('live save/load are no-ops for a dry-run fund, and dry-run save/load for a live fund', () => {
    const dry = make({ isDryRun: true }).api;
    assert.equal(dry.loadLiveState(), false);
    assert.equal(dry.saveLiveState(), undefined);
    const live = make().api;
    assert.equal(live.loadDryRunState(), false);
    assert.equal(live.saveDryRunState(), undefined);
  });

  it('restores any saved live state, and nothing when the file is missing', (t) => {
    const stateFile = getRegimeStateFile('coinbase', '__test1604__');
    let saved = null;
    const { existsSync, readFileSync } = fs;
    t.mock.method(fs, 'existsSync', (file) => file === stateFile ? saved !== null : existsSync(file));
    t.mock.method(fs, 'readFileSync', (file, ...args) => file === stateFile ? JSON.stringify(saved) : readFileSync(file, ...args));
    const applied = [];
    const { api, positionState } = make({
      replacePositionState: (position) => {
        Object.assign(positionState, position);
        applied.push(position);
      },
      regimeDetector: { restoreState() {} },
    });

    assert.equal(api.loadLiveState(), false);
    assert.equal(applied.length, 0);
    for (const position of [
      {},
      { realizedPnL: -15 },
      { pendingEntryOrders: [{ orderId: 'resting-entry' }] },
      { lifecycle: 'closed' },
      { orphanGate: { orders: { orphan: { matchedBodyIds: ['body'], maxExecuted: 0, reason: 'unresolved', since: 1 } } } },
    ]) {
      saved = { position };
      assert.equal(api.loadLiveState(), true);
      const restored = applied.at(-1);
      assert.equal(restored.totalAsset, 0);
      assert.equal(restored.cyclesCompleted, 0);
      assert.equal(restored.minimumBuy, null);
      for (const [field, value] of Object.entries(position)) assert.deepEqual(restored[field], value);
    }
  });

  it('warns about retired startup cancellation IDs and drops the key on save', (t) => {
    const exchange = 'coinbase';
    const pair = '__test2715__';
    const stateFile = getRegimeStateFile(exchange, pair);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      position: { _cancelOnStartup: ['stale-sell', 'stale-buy'] },
      regime: {},
    }));

    const warn = t.mock.method(console, 'warn', () => {});
    const loaded = loadFundRegimeState(exchange, pair);
    assert.equal(Object.hasOwn(loaded.position, '_cancelOnStartup'), false);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /stale-sell.*stale-buy/);

    saveFundRegimeState(exchange, pair, loaded);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(Object.hasOwn(saved.position, '_cancelOnStartup'), false);
    loadFundRegimeState(exchange, pair);
    assert.equal(warn.mock.callCount(), 1);
  });

  it('drops the retired list of recent buys and save counter', () => {
    const [exchange, pair] = ['coinbase', '__testrecentbuys__'];
    const stateFile = getRegimeStateFile(exchange, pair);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ position: { _saveVersion: 1, recentBuys: [{ at: 1, usdc: 5 }] }, regime: {} }));
    const { position } = loadFundRegimeState(exchange, pair);
    assert.equal(Object.hasOwn(position, 'recentBuys'), false);
    assert.equal(Object.hasOwn(position, '_saveVersion'), false);
  });

  it('syncActiveCycleIdAfterRecalc translates an existing marker through the rename map', () => {
    const { api, positionState } = make();
    positionState.activeCycleId = 'cycle-1';
    assert.equal(api.syncActiveCycleIdAfterRecalc({ idMap: { 'cycle-1': 'cycle-4' } }), true);
    assert.equal(positionState.activeCycleId, 'cycle-4');
    assert.equal(api.syncActiveCycleIdAfterRecalc({ idMap: {} }), false);
  });

  it('resyncLiveCycleCountersAfterRecalc does nothing without attributed orphans', () => {
    const { api } = make();
    assert.equal(api.resyncLiveCycleCountersAfterRecalc({ liveCycleOrphansAttributed: 0 }), false);
    assert.equal(api.resyncLiveCycleCountersAfterRecalc(undefined), false);
  });

  describe('cycle-buys auto-reset baseline (#2487)', () => {
    const ledgerAt = (cycleId, allBuys) => ({
      getDerivedRealizedPnL: () => ({}), isDirty: () => false,
      rebuildPositionFromFills: () => ({ cycleBuys: allBuys }),
      getCurrentCycleAllBuysCount: () => allBuys,
      getCurrentCycleId: () => cycleId,
    });

    it('resyncLiveCycleCountersAfterRecalc keeps the post-reset count after an orphan resync', () => {
      const { api, positionState } = make({ fillLedger: ledgerAt('cycle-3', 982) });
      positionState.cycleBuysBaseline = { cycleId: 'cycle-3', count: 980 };
      assert.equal(api.resyncLiveCycleCountersAfterRecalc({ liveCycleOrphansAttributed: 1 }), true);
      assert.equal(positionState.cycleBuys, 2);
    });

    it('syncActiveCycleIdAfterRecalc carries the baseline through a renumbering so the resync still nets it out', () => {
      const { api, positionState } = make({ fillLedger: ledgerAt('cycle-4', 982) });
      positionState.activeCycleId = 'cycle-3';
      positionState.cycleBuysBaseline = { cycleId: 'cycle-3', count: 980 };
      const recalc = { idMap: { 'cycle-3': 'cycle-4' }, liveCycleOrphansAttributed: 1 };
      assert.equal(api.syncActiveCycleIdAfterRecalc(recalc), true);
      assert.deepEqual(positionState.cycleBuysBaseline, { cycleId: 'cycle-4', count: 980 });
      api.resyncLiveCycleCountersAfterRecalc(recalc);
      assert.equal(positionState.cycleBuys, 2);
    });
  });
});
