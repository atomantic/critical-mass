// @ts-check
/**
 * Issue #2517 — one depositedCapital precedence for APY and drawdown, kept
 * current by deposits, withdrawals and DCA conversions.
 */
const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { resolveDepositedCapital } = require('../src/ledger/deposited-capital');
const { calculateApyMetrics, initializeApyTracking } = require('../src/ledger/apy-calculator');
const { resolveDrawdownCapitalBase, computeFundEquity } = require('../src/regime/risk-manager');
const {
  createInitialRegimePositionState, createInitialRegimeState,
  loadFundRegimeState, saveFundRegimeState, getRegimeStateFile,
} = require('../src/regime/regime-state-store');
const dryRunState = require('../src/engine/dry-run-state');
const { buildStoppedRegimeStatus } = require('../src/regime/regime-status');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const configUtils = require('../src/config/config-utils');

const DAY = 86_400_000;
const market = { lastPrice: 100_000 };

const apyPrincipal = (position, config) => calculateApyMetrics(
  { celestialBodies: [], engineStartTime: Date.now() - DAY, realizedPnL: 0, ...position },
  { maxUsdcDeployed: 10_000, ...config },
  market,
).depositedCapital;

describe('resolveDepositedCapital', () => {
  it('prefers position, then config, then legacy originalCapital only when depositedCapital is absent', () => {
    assert.equal(resolveDepositedCapital({ depositedCapital: 10_000 }, { depositedCapital: 5000 }), 10_000);
    assert.equal(resolveDepositedCapital({ depositedCapital: 0 }, { depositedCapital: 5000 }), 5000);
    assert.equal(resolveDepositedCapital({ originalCapital: 400 }, {}), 400);
    assert.equal(resolveDepositedCapital({ depositedCapital: null, originalCapital: 400 }, {}), 400);
    assert.equal(resolveDepositedCapital({}, {}), 0);
    assert.equal(resolveDepositedCapital(undefined, undefined), 0);
  });

  it('ignores stale originalCapital when depositedCapital is explicitly 0 (#2838)', () => {
    assert.equal(resolveDepositedCapital({ depositedCapital: 0, originalCapital: 1000 }, { depositedCapital: 0 }), 0);
    assert.equal(resolveDepositedCapital({ depositedCapital: 0, originalCapital: 1000 }, {}), 0);
    assert.equal(resolveDepositedCapital({ originalCapital: 1000 }, { depositedCapital: 0 }), 0);
  });
});

describe('APY and drawdown share one principal (#2517)', () => {
  /** @type {[string, {depositedCapital?: number}, {depositedCapital: number}, number][]} */
  const cases = [
    ['deposit ($5k -> $10k)', { depositedCapital: 10_000 }, { depositedCapital: 5000 }, 10_000],
    ['withdrawal ($10k -> $4k)', { depositedCapital: 4000 }, { depositedCapital: 10_000 }, 4000],
    ['DCA conversion attributed capital', { depositedCapital: 7500 }, { depositedCapital: 5000 }, 7500],
    ['config-only seed', {}, { depositedCapital: 5000 }, 5000],
  ];
  for (const [name, position, config, expected] of cases) {
    it(name, () => {
      assert.equal(apyPrincipal(position, config), expected);
      assert.equal(resolveDrawdownCapitalBase(position, { maxUsdcDeployed: 10_000, ...config }), expected);
    });
  }
});

describe('updateConfig keeps config.depositedCapital in step (#2517)', () => {
  it('maxUsdcDeployed deposit and withdrawal update position and config; dry-run never writes config.json', (t) => {
    const writes = [];
    t.mock.method(configUtils, 'updateRegimeConfig', (_e, _p, updates) => { writes.push(updates); return {}; });
    // regime-engine destructures updateRegimeConfig at require time, so load a fresh copy.
    const enginePath = require.resolve('../src/regime/regime-engine');
    delete require.cache[enginePath];
    const { createRegimeEngine: freshCreate } = require('../src/regime/regime-engine');
    t.after(() => { delete require.cache[enginePath]; });

    const live = freshCreate('coinbase', 'ZZZ-USDC', {}, {});
    Object.assign(live._getConfig(), { dryRun: false, maxUsdcDeployed: 5000, depositedCapital: 5000 });
    t.after(() => live._test.clearTimers());
    live._getPositionState().depositedCapital = 5000;

    live.updateConfig({ maxUsdcDeployed: 10_000 });
    assert.equal(live._getPositionState().depositedCapital, 10_000);
    assert.equal(live._getConfig().depositedCapital, 10_000);
    assert.deepEqual(writes, [{ depositedCapital: 10_000 }]);
    assert.equal(apyPrincipal(live._getPositionState(), live._getConfig()), 10_000);

    live.updateConfig({ maxUsdcDeployed: 6000 });
    assert.equal(live._getPositionState().depositedCapital, 6000);
    assert.equal(live._getConfig().depositedCapital, 6000);
    assert.deepEqual(writes[1], { depositedCapital: 6000 });

    writes.length = 0;
    const dry = freshCreate('coinbase', 'ZZZ-USDC', { dryRun: true }, {});
    Object.assign(dry._getConfig(), { maxUsdcDeployed: 5000, depositedCapital: 5000 });
    t.after(() => dry._test.clearTimers());
    dry._getPositionState().depositedCapital = 5000;
    dry.updateConfig({ maxUsdcDeployed: 8000 });
    assert.equal(dry._getPositionState().depositedCapital, 8000);
    assert.deepEqual(writes, []);
  });

  it('auto-derived principal excludes credited realizedPnL when maxUsdcDeployed is edited (#2837)', (t) => {
    const writes = [];
    t.mock.method(configUtils, 'updateRegimeConfig', (_e, _p, updates) => { writes.push(updates); return {}; });
    const enginePath = require.resolve('../src/regime/regime-engine');
    delete require.cache[enginePath];
    const { createRegimeEngine: freshCreate } = require('../src/regime/regime-engine');
    t.after(() => { delete require.cache[enginePath]; });

    // Principal $1000 + $500 realized profit -> maxUsdcDeployed = $1500, depositedCapital = 0 (auto-derive).
    const live = freshCreate('coinbase', 'ZZZ-USDC', {}, {});
    Object.assign(live._getConfig(), { dryRun: false, maxUsdcDeployed: 1500, depositedCapital: 0 });
    t.after(() => live._test.clearTimers());
    const ledger = live.getFillLedger();
    ledger.ingestFill({ tradeId: 't-sell-2837', orderId: 'o-sell-2837', side: 'sell', price: '1500', size: '1', fee: '0' }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('o-sell-2837', { bodyPnl: 500, bodyHoldbackAsset: 0 });
    Object.assign(live._getPositionState(), { depositedCapital: 0, originalCapital: 0, realizedPnL: 500 });

    // Operator deposits +$500 (maxUsdcDeployed 1500 -> 2000): principal must become $1500, not $2000.
    live.updateConfig({ maxUsdcDeployed: 2000 });
    assert.equal(live._getPositionState().depositedCapital, 1500);
    assert.equal(live._getConfig().depositedCapital, 1500);
    assert.deepEqual(writes, [{ depositedCapital: 1500 }]);
    assert.deepEqual(computeFundEquity(live._getPositionState(), live._getConfig(), 100), {
      capitalBase: 1500,
      equity: 2000,
    });
  });

  it('setting depositedCapital: 0 invokes auto-derive rather than falling back to stale originalCapital (#2838)', (t) => {
    const enginePath = require.resolve('../src/regime/regime-engine');
    delete require.cache[enginePath];
    const { createRegimeEngine: freshCreate } = require('../src/regime/regime-engine');
    t.after(() => { delete require.cache[enginePath]; });

    const live = freshCreate('coinbase', 'AUTODERIVE-USDC', {}, {});
    Object.assign(live._getConfig(), { dryRun: false, maxUsdcDeployed: 1200, depositedCapital: 1000 });
    t.after(() => live._test.clearTimers());
    const ledger = live.getFillLedger();
    ledger.ingestFill({ tradeId: 't-sell-2838-a', orderId: 'o-sell-2838-a', side: 'sell', price: '1500', size: '1', fee: '0' }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('o-sell-2838-a', { bodyPnl: 500, bodyHoldbackAsset: 0 });
    Object.assign(live._getPositionState(), {
      engineStartTime: Date.now() - DAY,
      depositedCapital: 1000,
      originalCapital: 1000,
      realizedPnL: 500,
    });

    // Direct depositedCapital: 0 reset clears stale originalCapital and auto-derives 1200 - 500 = 700.
    live.updateConfig({ depositedCapital: 0 });
    assert.equal(live._getPositionState().depositedCapital, 0);
    assert.equal(live._getPositionState().originalCapital, 0);
    assert.equal(live._getConfig().depositedCapital, 0);
    assert.equal(apyPrincipal(live._getPositionState(), live._getConfig()), 700);
    assert.deepEqual(computeFundEquity(live._getPositionState(), live._getConfig(), 100), {
      capitalBase: 700,
      equity: 1200,
    });

    // Also works when config.depositedCapital was ALREADY 0 (default) while positionState held startup deposit.
    Object.assign(live._getPositionState(), { depositedCapital: 1000, originalCapital: 1000 });
    live.updateConfig({ depositedCapital: 0 });
    assert.equal(live._getPositionState().depositedCapital, 0);
    assert.equal(live._getPositionState().originalCapital, 0);
    assert.equal(apyPrincipal(live._getPositionState(), live._getConfig()), 700);
  });

  it('withdrawing principal down to $0 stays in house-money mode without snapping up to originalCapital (#2838)', (t) => {
    const writes = [];
    t.mock.method(configUtils, 'updateRegimeConfig', (_e, _p, updates) => { writes.push(updates); return {}; });
    const enginePath = require.resolve('../src/regime/regime-engine');
    delete require.cache[enginePath];
    const { createRegimeEngine: freshCreate } = require('../src/regime/regime-engine');
    t.after(() => { delete require.cache[enginePath]; });

    // Fund started with $1000 principal (stamping originalCapital=1000), earned $1500 profit -> maxUsdcDeployed=2500.
    const live = freshCreate('coinbase', 'HOUSE-USDC', {}, {});
    Object.assign(live._getConfig(), { dryRun: false, maxUsdcDeployed: 2500, depositedCapital: 1000 });
    t.after(() => live._test.clearTimers());
    const ledger = live.getFillLedger();
    ledger.ingestFill({ tradeId: 't-sell-2838-h', orderId: 'o-sell-2838-h', side: 'sell', price: '2500', size: '1', fee: '0' }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('o-sell-2838-h', { bodyPnl: 1500, bodyHoldbackAsset: 0 });
    Object.assign(live._getPositionState(), {
      engineStartTime: Date.now() - DAY,
      depositedCapital: 1000,
      originalCapital: 1000,
      realizedPnL: 1500,
    });

    // Withdraw $1000 principal via maxUsdcDeployed 2500 -> 1500.
    live.updateConfig({ maxUsdcDeployed: 1500 });
    assert.equal(live._getPositionState().depositedCapital, 0);
    assert.equal(live._getPositionState().originalCapital, 0);
    assert.equal(live._getConfig().depositedCapital, 0);
    assert.deepEqual(writes, [{ depositedCapital: 0 }]);
    assert.equal(apyPrincipal(live._getPositionState(), live._getConfig()), 0);
    assert.deepEqual(computeFundEquity(live._getPositionState(), live._getConfig(), 100), {
      capitalBase: 0,
      equity: 1500,
    });

    // Restarting via initializeApyTracking keeps depositedCapital === 0.
    initializeApyTracking(live._getPositionState(), live._getConfig(), 'coinbase', () => [], 'HOUSE-USDC');
    assert.equal(live._getPositionState().depositedCapital, 0);

    // CapitalAdjust-style withdrawal ({ depositedCapital: 0, maxUsdcDeployed: 1500 }) when config.depositedCapital was already 0.
    Object.assign(live._getConfig(), { maxUsdcDeployed: 2500, depositedCapital: 0 });
    Object.assign(live._getPositionState(), { depositedCapital: 1000, originalCapital: 1000, realizedPnL: 1500 });
    live.updateConfig({ depositedCapital: 0, maxUsdcDeployed: 1500 });
    assert.equal(live._getPositionState().depositedCapital, 0);
    assert.equal(live._getPositionState().originalCapital, 0);
    assert.equal(apyPrincipal(live._getPositionState(), live._getConfig()), 0);
    assert.deepEqual(computeFundEquity(live._getPositionState(), live._getConfig(), 100), {
      capitalBase: 0,
      equity: 1500,
    });
  });
});

describe('legacy on-disk state migration vs explicit depositedCapital: 0 (#2838)', () => {
  it('migrates missing depositedCapital from legacy originalCapital unless config overrides it, and preserves explicit 0', () => {
    const exchange = 'coinbase';
    const writeRaw = (pair, position) => {
      const stateFile = getRegimeStateFile(exchange, pair);
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ position, regime: createInitialRegimeState() }));
    };

    // Legacy file with originalCapital only (no depositedCapital key) -> migrates to 9000.
    writeRaw('LEGACY-A-USDC', { originalCapital: 9000, realizedPnL: 0 });
    assert.equal(loadFundRegimeState(exchange, 'LEGACY-A-USDC').position.depositedCapital, 9000);

    // Modern file with explicit depositedCapital: 0 and stale originalCapital: 1000 -> stays 0.
    writeRaw('EXPLICIT0-USDC', { depositedCapital: 0, originalCapital: 1000, realizedPnL: 1500 });
    const loaded = loadFundRegimeState(exchange, 'EXPLICIT0-USDC').position;
    assert.equal(loaded.depositedCapital, 0);
    assert.equal(resolveDepositedCapital(loaded, { depositedCapital: 0 }), 0);
  });
});

describe('stopped-fund depositedCapital edits (#2838)', () => {
  const fundKey = (exchange, pair) => `${exchange}/${pair}`;

  const registerStoppedUpdate = (deps = {}) => {
    const handlers = new Map();
    registerRegimeIpcHandlers({ onRequest: (ch, fn) => handlers.set(ch, fn) }, {
      regimeEngines: new Map(),
      resolvePair: (_ex, p) => p,
      fundKey,
      isDryRunFund: () => false,
      isStartInFlight: () => false,
      convertingFunds: new Set(),
      isDcaImportPending: () => false,
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      fundLabel: (ex, p) => `${ex}/${p}`,
      ...deps,
    });
    return handlers.get(IPC_CHANNELS.REGIME_UPDATE_CONFIG);
  };

  it('persists live stopped-fund depositedCapital edit immediately for stopped status/APY and after engine start', async () => {
    const exchange = 'coinbase';
    const pair = 'STOPPED-LIVE-USDC';
    const seedPosition = {
      ...createInitialRegimePositionState(),
      engineStartTime: Date.now() - DAY,
      depositedCapital: 5000,
      originalCapital: 5000,
    };
    saveFundRegimeState(exchange, pair, { position: seedPosition, regime: createInitialRegimeState() });

    const updateConfig = registerStoppedUpdate();
    const res = await updateConfig({ depositedCapital: 8000 }, exchange, pair);
    assert.deepEqual(res, { success: true, applied: true });

    // Disk state updated and stale originalCapital cleared.
    const onDisk = loadFundRegimeState(exchange, pair).position;
    assert.equal(onDisk.depositedCapital, 8000);
    assert.equal(onDisk.originalCapital, 0);
    // The change is recorded (#2920) and reloads from the state file.
    assert.deepEqual(onDisk.capitalHistory.map((e) => e.depositedCapital), [5000, 8000]);

    // Stopped status/APY reflects the edit immediately.
    const stoppedStatus = buildStoppedRegimeStatus(exchange, pair, {
      dryRun: false,
      config: { maxUsdcDeployed: 5000, depositedCapital: 8000, productId: pair },
      market,
    });
    assert.equal(stoppedStatus.apy.depositedCapital, 8000);

    // Starting the fund (load + initializeApyTracking) keeps 8000.
    const startPos = loadFundRegimeState(exchange, pair).position;
    initializeApyTracking(startPos, { maxUsdcDeployed: 5000, depositedCapital: 8000 }, exchange, () => [], pair);
    assert.equal(startPos.depositedCapital, 8000);

    // Editing to 0 (auto-derive) while stopped clears originalCapital and auto-derives immediately + on start.
    const zeroRes = await updateConfig({ depositedCapital: 0 }, exchange, pair);
    assert.deepEqual(zeroRes, { success: true, applied: true });
    const zeroDisk = loadFundRegimeState(exchange, pair).position;
    assert.equal(zeroDisk.depositedCapital, 0);
    assert.equal(zeroDisk.originalCapital, 0);

    const autoStatus = buildStoppedRegimeStatus(exchange, pair, {
      dryRun: false,
      config: { maxUsdcDeployed: 6200, depositedCapital: 0, productId: pair },
      fillLedger: { getDerivedRealizedPnL: () => ({ realizedPnL: 500, realizedAssetPnL: 0 }), getAllFills: () => [] },
      market,
    });
    assert.equal(autoStatus.apy.depositedCapital, 5700);

    const startAutoPos = { ...loadFundRegimeState(exchange, pair).position, realizedPnL: 500 };
    initializeApyTracking(startAutoPos, { maxUsdcDeployed: 6200, depositedCapital: 0 }, exchange, () => [], pair);
    assert.equal(startAutoPos.depositedCapital, 5700);
  });

  it('does not create a premature regime-state.json for a brand-new stopped fund', async () => {
    const exchange = 'coinbase';
    const pair = 'BRANDNEW-STOPPED-USDC';
    const stateFile = getRegimeStateFile(exchange, pair);
    assert.equal(fs.existsSync(stateFile), false);

    const updateConfig = registerStoppedUpdate();
    const res = await updateConfig({ depositedCapital: 6500 }, exchange, pair);
    assert.deepEqual(res, { success: true, applied: true });
    assert.equal(fs.existsSync(stateFile), false);

    const stoppedStatus = buildStoppedRegimeStatus(exchange, pair, {
      dryRun: false,
      config: { maxUsdcDeployed: 6500, depositedCapital: 6500, productId: pair },
      market,
    });
    assert.equal(stoppedStatus.apy.depositedCapital, 6500);
  });

  it('persists stopped dry-run depositedCapital edits to dry-run-state.json without touching live state', async () => {
    const exchange = 'coinbase';
    const pair = 'STOPPED-DRY-USDC';
    const liveFile = getRegimeStateFile(exchange, pair);
    assert.equal(fs.existsSync(liveFile), false);

    dryRunState.forceSave(exchange, {
      isDryRun: true,
      executor: { pendingOrders: [], filledOrders: [], simulatedRealizedPnL: 0, simulatedRealizedAssetPnL: 0, simulatedTotalBought: 0, simulatedTotalSold: 0, orderIdCounter: 1 },
      position: {
        ...createInitialRegimePositionState(),
        engineStartTime: Date.now() - DAY,
        depositedCapital: 5000,
        originalCapital: 5000,
      },
      configOverrides: { maxUsdcDeployed: 5000 },
    }, pair);

    // Prime peekCache before editing so same-ms / same-size cache invalidation is exercised too.
    assert.equal(dryRunState.peekState(exchange, pair).position.depositedCapital, 5000);

    const updateConfig = registerStoppedUpdate({ isDryRunFund: () => true });
    const res = await updateConfig({ depositedCapital: 8000, maxUsdcDeployed: 8000 }, exchange, pair);
    assert.deepEqual(res, { success: true, applied: true });
    assert.equal(fs.existsSync(liveFile), false, 'dry-run edit must never create live regime-state.json');

    const stoppedStatus = buildStoppedRegimeStatus(exchange, pair, {
      dryRun: true,
      config: { maxUsdcDeployed: 8000, depositedCapital: 8000, productId: pair },
      market,
    });
    assert.equal(stoppedStatus.apy.depositedCapital, 8000);
    assert.equal(stoppedStatus.apy.maxUsdcDeployed, 8000);
    assert.equal(dryRunState.peekState(exchange, pair).position.originalCapital, 0);
  });

  it('refuses stopped depositedCapital edits when invalid, starting, converting DCA, or state is corrupt', async () => {
    const exchange = 'coinbase';
    const pair = 'STOPPED-GUARD-USDC';

    const baseUpdate = registerStoppedUpdate();
    assert.equal((await baseUpdate({ depositedCapital: -100 }, exchange, pair)).applied, false);
    assert.equal((await baseUpdate({ depositedCapital: Number.NaN }, exchange, pair)).applied, false);

    const startingUpdate = registerStoppedUpdate({ isStartInFlight: () => true });
    assert.equal((await startingUpdate({ depositedCapital: 2000 }, exchange, pair)).applied, false);

    const dcaUpdate = registerStoppedUpdate({ convertingFunds: new Set([fundKey(exchange, pair)]) });
    assert.equal((await dcaUpdate({ depositedCapital: 2000 }, exchange, pair)).applied, false);

    const corruptUpdate = registerStoppedUpdate({
      hasRegimeStateFile: () => true,
      loadRegimeStateSafe: () => ({ state: null, error: 'regime-state.json is corrupted' }),
    });
    const corruptRes = await corruptUpdate({ depositedCapital: 2000 }, exchange, pair);
    assert.deepEqual(corruptRes, { success: false, applied: false, error: 'regime-state.json is corrupted' });
  });

  it('refuses capital updates while a registered engine is starting before state restore completes (#2838)', async (t) => {
    const exchange = 'coinbase';
    const pair = 'STARTING-GUARD-USDC';
    const existingBody = { id: 'body-keep', assetQty: 0.5, costBasis: 2500 };
    saveFundRegimeState(exchange, pair, {
      position: {
        ...createInitialRegimePositionState(),
        depositedCapital: 5000,
        originalCapital: 5000,
        celestialBodies: [existingBody],
        totalAsset: 0.5,
        totalCostBasis: 2500,
      },
      regime: createInitialRegimeState(),
    });

    // Simulate an engine registered in regimeEngines while start() is parked on getProductIncrements().
    let releaseIncrements;
    const incrementsGate = new Promise((resolve) => { releaseIncrements = resolve; });
    const { createRegimeEngine } = require('../src/regime/regime-engine');
    const engine = createRegimeEngine(exchange, pair, {
      dryRun: false,
      regime: { maxUsdcDeployed: 5000, depositedCapital: 5000 },
    }, {});
    t.after(() => engine._test.clearTimers());
    engine._test.setAdapter({
      getProductIncrements: () => incrementsGate,
    });

    const startPromise = engine.start();
    // Wait a tick so startImpl enters getProductIncrements().
    await Promise.resolve();
    assert.equal(engine.isStateRestored(), false);

    // Direct updateConfig during pre-restore startup must not overwrite disk with blank positionState.
    engine.updateConfig({ depositedCapital: 8000 });
    const diskAfterDirect = loadFundRegimeState(exchange, pair).position;
    assert.equal(diskAfterDirect.depositedCapital, 5000);
    assert.equal(diskAfterDirect.celestialBodies.length, 1);

    // IPC handler also refuses capital updates while starting instead of reporting applied: true.
    let called = false;
    const handlers = new Map();
    registerRegimeIpcHandlers({ onRequest: (ch, fn) => handlers.set(ch, fn) }, {
      regimeEngines: new Map([[fundKey(exchange, pair), {
        isDryRun: false,
        isStateRestored: () => false,
        updateConfig: () => { called = true; },
      }]]),
      resolvePair: (_ex, p) => p,
      fundKey,
      isStartInFlight: () => true,
    });
    const ipcUpdate = handlers.get(IPC_CHANNELS.REGIME_UPDATE_CONFIG);
    const ipcRes = await ipcUpdate({ depositedCapital: 8000 }, exchange, pair);
    assert.equal(ipcRes.success, false);
    assert.equal(ipcRes.applied, false);
    assert.equal(called, false);

    // Cleanly unblock and finish the parked startPromise (fails fast on stub adapter, leaving disk intact).
    releaseIncrements(null);
    await startPromise.catch(() => {});
  });

  it('persists updated dry-run configOverrides.maxUsdcDeployed before saveDryRunState (#2838)', (t) => {
    const exchange = 'coinbase';
    const pair = 'DRY-OVERRIDES-USDC';
    const snapshots = [];
    t.mock.method(dryRunState, 'saveState', (_ex, snapshot) => {
      snapshots.push(structuredClone(snapshot));
    });
    const { createRegimeEngine } = require('../src/regime/regime-engine');
    const dry = createRegimeEngine(exchange, pair, {
      dryRun: true,
      regime: { maxUsdcDeployed: 2500, depositedCapital: 1000 },
    }, {});
    t.after(() => dry._test.clearTimers());
    Object.assign(dry._getPositionState(), { depositedCapital: 1000, originalCapital: 1000, realizedPnL: 1500 });

    // CapitalAdjust withdrawal: depositedCapital -> 0, maxUsdcDeployed -> 1500.
    dry.updateConfig({ depositedCapital: 0, maxUsdcDeployed: 1500 });
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].position.depositedCapital, 0);
    assert.equal(snapshots[0].position.originalCapital, 0);
    assert.equal(snapshots[0].configOverrides.maxUsdcDeployed, 1500);

    // Max-only deposit: maxUsdcDeployed 1500 -> 2000 must also snapshot 2000 in configOverrides.
    dry.updateConfig({ maxUsdcDeployed: 2000 });
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].position.depositedCapital, 500);
    assert.equal(snapshots[1].configOverrides.maxUsdcDeployed, 2000);
  });
});

describe('updateConfig records capital history (#2920)', () => {
  it('a maxUsdcDeployed edit and an explicit depositedCapital edit each append one entry; no-ops append none', (t) => {
    t.mock.method(configUtils, 'updateRegimeConfig', () => ({}));
    const enginePath = require.resolve('../src/regime/regime-engine');
    delete require.cache[enginePath];
    const { createRegimeEngine: freshCreate } = require('../src/regime/regime-engine');
    t.after(() => { delete require.cache[enginePath]; });

    const live = freshCreate('coinbase', 'ZZZ-USDC', {}, {});
    Object.assign(live._getConfig(), { dryRun: false, maxUsdcDeployed: 5000, depositedCapital: 5000 });
    t.after(() => live._test.clearTimers());
    const position = live._getPositionState();
    position.depositedCapital = 5000;
    position.engineStartTime = Date.now() - 10 * DAY;

    live.updateConfig({ maxUsdcDeployed: 5000 });
    assert.equal(live._getPositionState().capitalHistory, undefined);

    live.updateConfig({ maxUsdcDeployed: 10_000 });
    const afterMax = live._getPositionState().capitalHistory;
    assert.equal(afterMax.length, 2, 'seeded prior principal plus the change');
    assert.equal(afterMax[0].depositedCapital, 5000);
    assert.equal(afterMax[1].depositedCapital, 10_000);

    live.updateConfig({ depositedCapital: 4000, maxUsdcDeployed: 4000 });
    const afterDirect = live._getPositionState().capitalHistory;
    assert.equal(afterDirect.length, 3);
    assert.equal(afterDirect[2].depositedCapital, 4000);
  });
});
