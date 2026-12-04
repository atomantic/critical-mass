// @ts-check
/**
 * A stopped dry-run fund reports its paper position and P&L from
 * dry-run-state.json, and never opens the live fill ledger or the live
 * regime-state.json (#2648). The spies wrap the modules before a fresh
 * require of regime-status, which destructures them at load.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const fundPaths = require('../src/fund-paths');
const regimeStateStore = require('../src/regime-state-store');
const fillLedgerModule = require('../src/fill-ledger');
const configUtils = require('../src/config-utils');
const dryRunState = require('../src/dry-run-state');

const calls = { liveState: 0, cachedLedger: 0, freshLedger: 0 };
const originals = {
  getExchangeDataDir: fundPaths.getExchangeDataDir,
  loadFundRegimeStateReadOnly: regimeStateStore.loadFundRegimeStateReadOnly,
  getCachedFillLedger: fillLedgerModule.getCachedFillLedger,
  createFillLedger: fillLedgerModule.createFillLedger,
  getFundConfig: configUtils.getFundConfig,
  loadConfig: configUtils.loadConfig,
};
let fundDryRun = true;

regimeStateStore.loadFundRegimeStateReadOnly = (...args) => { calls.liveState++; return originals.loadFundRegimeStateReadOnly(...args); };
fillLedgerModule.getCachedFillLedger = (...args) => { calls.cachedLedger++; return originals.getCachedFillLedger(...args); };
fillLedgerModule.createFillLedger = (...args) => { calls.freshLedger++; return originals.createFillLedger(...args); };
configUtils.getFundConfig = (...args) => ({ ...originals.getFundConfig(...args), dryRun: fundDryRun });
configUtils.loadConfig = () => ({ exchanges: { coinbase: { pairs: { 'BTC-USD': { productId: 'BTC-USD', dryRun: fundDryRun } } } } });

const statusPath = require.resolve('../src/regime-status');
delete require.cache[statusPath];
const { buildStoppedRegimeStatus } = require('../src/regime-status');

describe('buildStoppedRegimeStatus — dry-run fund (#2648)', () => {
  /** @type {string|null} */
  let tmpDir = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'regime-status-dry-run-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(/** @type {string} */ (tmpDir), exchange);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    fundDryRun = true;
    calls.liveState = 0;
    calls.cachedLedger = 0;
    calls.freshLedger = 0;
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originals.getExchangeDataDir;
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  const saveLiveState = (overrides = {}) => regimeStateStore.saveRegimeState(
    { ...regimeStateStore.createInitialRegimePositionState(), totalAsset: 7, realizedPnL: 555, ...overrides },
    { mode: 'harvest' }, 'coinbase', null, null, 'BTC-USD');

  const assertLiveNeverRead = () => {
    assert.deepEqual(calls, { liveState: 0, cachedLedger: 0, freshLedger: 0 });
  };

  it('reports the saved paper position, config overrides and isDryRun without opening live data', () => {
    saveLiveState();
    const position = {
      ...regimeStateStore.createInitialRegimePositionState(),
      totalAsset: 0.5, totalCostBasis: 25000, avgCostBasis: 50000,
      realizedPnL: 12.5, realizedAssetPnL: 0.0002, cycleBuys: 2,
    };
    dryRunState.forceSave('coinbase', {
      isDryRun: true,
      executor: /** @type {any} */ ({ pendingOrders: [] }),
      position,
      configOverrides: { maxUsdcDeployed: 4321 },
    }, 'BTC-USD');

    const status = buildStoppedRegimeStatus('coinbase', 'BTC-USD', { market: { lastPrice: 52000 } });

    assert.ok(status);
    assert.equal(status.isDryRun, true);
    assert.equal(status.isRunning, false);
    assert.equal(status.position.totalAsset, 0.5);
    assert.equal(status.position.realizedPnL, 12.5);
    assert.equal(status.position.realizedAssetPnL, 0.0002);
    assert.equal(status.position.unrealizedPnL, 0.5 * 52000 - 25000);
    assert.equal(status.market.lastPrice, 52000);
    assertLiveNeverRead();
  });

  it('values unrealized at 0 with no ticker instead of falling back to a ledger price', () => {
    dryRunState.forceSave('coinbase', {
      isDryRun: true,
      executor: /** @type {any} */ ({ pendingOrders: [] }),
      position: { ...regimeStateStore.createInitialRegimePositionState(), totalAsset: 0.5, totalCostBasis: 25000 },
    }, 'BTC-USD');

    const status = buildStoppedRegimeStatus('coinbase', 'BTC-USD', {});

    assert.equal(status.position.unrealizedPnL, 0);
    assert.equal(status.market, null);
    assertLiveNeverRead();
  });

  it('returns an empty initial position for a fund with no file, even when a live position exists', () => {
    saveLiveState();

    const status = buildStoppedRegimeStatus('coinbase', 'BTC-USD', {});

    assert.equal(status.isDryRun, true);
    assert.equal(status.position.totalAsset, 0);
    assert.equal(status.position.realizedPnL, 0);
    assertLiveNeverRead();
  });

  it('returns null from the HTTP offline fallback shape when no dry-run file exists', () => {
    saveLiveState();
    assert.equal(buildStoppedRegimeStatus('coinbase', 'BTC-USD', { mode: 'ENGINE_DOWN', requireExistingState: true }), null);
    assertLiveNeverRead();
  });

  it('keeps showing a snapshot older than the engine restore limit and re-reads it after a change', () => {
    const snapshot = (totalAsset) => ({
      isDryRun: true,
      executor: /** @type {any} */ ({ pendingOrders: [] }),
      position: { ...regimeStateStore.createInitialRegimePositionState(), totalAsset },
    });
    dryRunState.forceSave('coinbase', snapshot(1), 'BTC-USD');
    const file = dryRunState.getStateFile('coinbase', 'BTC-USD');
    const write = (totalAsset, mtime) => {
      fs.writeFileSync(file, dryRunState.serializeFundState({ ...snapshot(totalAsset), savedAt: Date.now() - 30 * 86400000 }));
      fs.utimesSync(file, mtime, mtime);
    };

    write(1, 1_000_000);
    assert.equal(buildStoppedRegimeStatus('coinbase', 'BTC-USD', {}).position.totalAsset, 1);
    write(2, 2_000_000);
    assert.equal(buildStoppedRegimeStatus('coinbase', 'BTC-USD', {}).position.totalAsset, 2);
    assertLiveNeverRead();
  });

  it('still reads the live state and ledger for a live fund', () => {
    fundDryRun = false;
    saveLiveState();

    const status = buildStoppedRegimeStatus('coinbase', 'BTC-USD', {});

    assert.equal(status.isDryRun, false);
    assert.equal(status.position.totalAsset, 7);
    assert.equal(calls.liveState, 1);
    assert.equal(calls.cachedLedger, 1);
  });
});
