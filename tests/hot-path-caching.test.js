// @ts-check
/**
 * Regression tests for hot-path caching and idle-work elimination (#2825):
 * 1. Deep-frozen read-only config cache & configFormat===2 single-stat fast path
 * 2. Stat-keyed placement-intents cache + single regime-state read on stopped IPC status
 * 3. Zero JSON.stringify on idle / unsubscribed realtime-bus broadcasts
 * 4. Stat-keyed exchange credential cache + Coinbase ES256 KeyObject reuse
 * 5. Serving GET /api/:exchange/candles from candleCache when fresh and covered
 */
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const pathsModule = require('../src/config/paths');
const fundPaths = require('../src/config/fund-paths');
const configReader = require('../src/config/config-reader');
const configUtils = require('../src/config/config-utils');
const placementIntents = require('../src/storage/placement-intent-storage');
const { seedPlacementIntent } = require('./helpers/seed-placement-intent');
const { createRealtimeBus } = require('../src/gateway/realtime-bus');
const { createKeyFileLoader, validateStandardExchangeKeys } = require('../src/adapters/key-validation');
const { generateJWT, getAuthHeaders } = require('../src/adapters/coinbase/auth');
const jwt = require('../src/jwt');
const { createCandleCache } = require('../src/storage/candle-cache');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const regimeStateStore = require('../src/regime/regime-state-store');
const fundStateStorage = require('../src/storage/fund-state-storage');
const { LIFECYCLE, closeDrainedEmptyPosition, createInitialRegimePositionState } = regimeStateStore;

const completeConfig = (overrides = {}) => ({
  configFormat: 2,
  global: {
    schedulerInterval: 30000,
    ...(overrides.global || {}),
  },
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': {
          productId: 'BTC-USDC',
          dryRun: true,
          regime: { maxUsdcDeployed: 1000, minOrderUsd: 10 },
        },
        'ETH-USDC': {
          productId: 'ETH-USDC',
          dryRun: false,
          regime: { maxUsdcDeployed: 500, minOrderUsd: 10 },
        },
      },
    },
    ...(overrides.exchanges || {}),
  },
});

describe('hot-path config caching (#2825)', () => {
  const originalDataDir = pathsModule.DATA_DIR;
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let userConfigFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-hot-cache-'));
    pathsModule.DATA_DIR = tmpDir;
    userConfigFile = path.join(tmpDir, 'config.json');
    fs.writeFileSync(userConfigFile, JSON.stringify(completeConfig(), null, 2));
    configUtils.invalidateConfigCache();
  });

  afterEach(() => {
    mock.restoreAll();
    configUtils.invalidateConfigCache();
    pathsModule.DATA_DIR = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('read-only config accessors do not call structuredClone and only stat data/config.json once cached', () => {
    // Warm the cache on the complete (configFormat === 2) file.
    assert.equal(configUtils.isDryRunFund('coinbase', 'BTC-USDC'), true);

    const cloneSpy = mock.method(globalThis, 'structuredClone');
    const existsSpy = mock.method(fs, 'existsSync');
    const statSpy = mock.method(fs, 'statSync');
    const readSpy = mock.method(fs, 'readFileSync');

    assert.equal(configUtils.isDryRunFund('coinbase', 'BTC-USDC'), true);
    assert.equal(configUtils.isDryRunFund('coinbase', 'ETH-USDC'), false);
    assert.equal(configUtils.isDryRunFund('coinbase', 'SOL-USDC'), false);
    assert.equal(configUtils.getFundConfig('coinbase', 'BTC-USDC').productId, 'BTC-USDC');
    assert.equal(configUtils.getRegimeConfig('coinbase', 'BTC-USDC').maxUsdcDeployed, 1000);
    assert.deepEqual(configUtils.getFundsForExchange('coinbase'), ['BTC-USDC', 'ETH-USDC']);
    assert.deepEqual(configUtils.getConfiguredExchanges(), ['coinbase']);
    assert.equal(configUtils.getConfiguredFunds().length, 2);
    assert.equal(configUtils.getGlobalConfig().schedulerInterval, 30000);
    assert.equal(configUtils.getDefaultPair('coinbase'), 'BTC-USDC');
    assert.equal(configUtils.getUpDownConfig().priceSource, 'coinbase');

    assert.equal(cloneSpy.mock.callCount(), 0, 'read-only accessors must not structuredClone');
    assert.equal(readSpy.mock.callCount(), 0, 'must not re-read disk when config is unchanged');
    assert.equal(existsSpy.mock.callCount(), 0, 'must skip legacy base config existsSync once configFormat===2');
    // Every statSync call must target only data/config.json (never root config.json or legacy snapshot).
    assert.ok(statSpy.mock.callCount() > 0);
    for (const call of statSpy.mock.calls) {
      assert.equal(String(call.arguments[0]), userConfigFile);
    }
  });

  it('caches a deeply-frozen normalized config while loadConfig() still returns a mutable clone', () => {
    const readOnly = configReader.loadConfigReadOnly();
    assert.equal(Object.isFrozen(readOnly), true);
    assert.equal(Object.isFrozen(readOnly.exchanges), true);
    assert.equal(Object.isFrozen(readOnly.exchanges.coinbase.pairs['BTC-USDC'].regime), true);

    const mutable = configUtils.loadConfig();
    assert.equal(Object.isFrozen(mutable), false);
    mutable.exchanges.coinbase.pairs['BTC-USDC'].dryRun = false;
    assert.equal(configUtils.isDryRunFund('coinbase', 'BTC-USDC'), true, 'mutating loadConfig() must not affect cache');
  });

  it('invalidates the cached config when data/config.json changes on disk (size, mtime, or atomic inode replacement)', () => {
    assert.equal(configUtils.isDryRunFund('coinbase', 'BTC-USDC'), true);

    // Change size & content on disk.
    const updated = completeConfig();
    updated.exchanges.coinbase.pairs['BTC-USDC'].dryRun = false;
    updated.exchanges.coinbase.pairs['BTC-USDC'].regime.maxUsdcDeployed = 2500;
    fs.writeFileSync(userConfigFile, JSON.stringify(updated, null, 2));

    assert.equal(configUtils.isDryRunFund('coinbase', 'BTC-USDC'), false);
    assert.equal(configUtils.getRegimeConfig('coinbase', 'BTC-USDC').maxUsdcDeployed, 2500);

    // Same-size atomic rename-replace with identical mtime still invalidates via inode change.
    const before = fs.statSync(userConfigFile);
    const sameSize = completeConfig();
    sameSize.exchanges.coinbase.pairs['BTC-USDC'].dryRun = false;
    sameSize.exchanges.coinbase.pairs['BTC-USDC'].regime.maxUsdcDeployed = 3500;
    const tmpReplace = `${userConfigFile}.tmp-replace`;
    fs.writeFileSync(tmpReplace, JSON.stringify(sameSize, null, 2));
    fs.utimesSync(tmpReplace, before.atime, before.mtime);
    fs.renameSync(tmpReplace, userConfigFile);
    assert.equal(fs.statSync(userConfigFile).size, before.size);
    assert.equal(configUtils.getRegimeConfig('coinbase', 'BTC-USDC').maxUsdcDeployed, 3500);

    // Same-size in-place rewrite with preserved mtime still invalidates via ctime change.
    const beforeInPlace = fs.statSync(userConfigFile);
    const sameSizeInPlace = completeConfig();
    sameSizeInPlace.exchanges.coinbase.pairs['BTC-USDC'].dryRun = false;
    sameSizeInPlace.exchanges.coinbase.pairs['BTC-USDC'].regime.maxUsdcDeployed = 4500;
    fs.writeFileSync(userConfigFile, JSON.stringify(sameSizeInPlace, null, 2));
    fs.utimesSync(userConfigFile, beforeInPlace.atime, beforeInPlace.mtime);
    assert.equal(fs.statSync(userConfigFile).size, beforeInPlace.size);
    assert.equal(fs.statSync(userConfigFile).ino, beforeInPlace.ino);
    assert.equal(configUtils.getRegimeConfig('coinbase', 'BTC-USDC').maxUsdcDeployed, 4500);
  });
});

describe('placement-intents caching (#2825)', () => {
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  /** @type {string} */
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intents-cache-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    placementIntents.invalidatePlacementIntentsCache();
  });

  afterEach(() => {
    mock.restoreAll();
    placementIntents.invalidatePlacementIntentsCache();
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not re-read or re-parse placement-intents.json while unchanged', async () => {
    const intent = await seedPlacementIntent({
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      action: 'entry_bid',
      side: 'buy',
      price: 100000,
      size: 0.001,
    });
    assert.equal(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC').length, 1);

    const readSpy = mock.method(fs, 'readFileSync');
    const parseSpy = mock.method(JSON, 'parse');
    for (let i = 0; i < 5; i++) {
      const rows = placementIntents.describePlacementIntents('coinbase', 'BTC-USDC');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, intent.id);
    }
    assert.equal(readSpy.mock.callCount(), 0);
    assert.equal(parseSpy.mock.callCount(), 0);

    // Resolving writes an empty intents array; subsequent reads still hit cache without disk reads.
    placementIntents.resolvePlacementIntent('coinbase', 'BTC-USDC', intent.id);
    assert.deepEqual(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC'), []);
    readSpy.mock.resetCalls();
    parseSpy.mock.resetCalls();
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC'), []);
    }
    assert.equal(readSpy.mock.callCount(), 0);
    assert.equal(parseSpy.mock.callCount(), 0);
  });

  it('invalidates on external file edits (including same-size rewrite with restored mtime) and deletion', () => {
    const file = placementIntents.getPlacementIntentsFile('coinbase', 'BTC-USDC');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const mkDoc = (id) => JSON.stringify({
      version: 1,
      intents: [{ id, status: 'unresolved', exchange: 'coinbase', pair: 'BTC-USDC', createdAt: 1000 }],
    });

    fs.writeFileSync(file, mkDoc('aaaa'));
    assert.equal(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC')[0].id, 'aaaa');

    // Same-size rewrite with mtime restored (ctime/ino still changes).
    const before = fs.statSync(file);
    fs.writeFileSync(file, mkDoc('bbbb'));
    fs.utimesSync(file, before.atime, before.mtime);
    assert.equal(fs.statSync(file).size, before.size);
    assert.equal(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC')[0].id, 'bbbb');

    // Deletion clears cache.
    fs.rmSync(file);
    assert.deepEqual(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC'), []);
  });

  it('never caches a corrupt file and recovers once repaired', () => {
    const file = placementIntents.getPlacementIntentsFile('coinbase', 'BTC-USDC');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ broken');
    assert.equal(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC')[0].id, 'unreadable-intent-file');

    fs.writeFileSync(file, JSON.stringify({ version: 1, intents: [] }));
    assert.deepEqual(placementIntents.describePlacementIntents('coinbase', 'BTC-USDC'), []);
  });
});

describe('stopped-fund regime:status avoids double regime-state read (#2825)', () => {
  afterEach(() => mock.restoreAll());

  it('passes the already-loaded savedState into buildStoppedRegimeStatus without re-reading regime-state.json', async () => {
    const handlers = new Map();
    const state = {
      position: { ...createInitialRegimePositionState(), lifecycle: LIFECYCLE.ACTIVE },
      regime: { mode: 'HARVEST', since: 100 },
      isDryRun: false,
    };
    const deps = {
      regimeEngines: new Map(),
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}:${pair}`,
      fundLabel: () => 'test fund',
      logger: () => ({ info() {}, warn() {}, error() {} }),
      ioProxy: { emit() {} },
      getFundConfig: () => ({ dryRun: false, productId: 'BTC-USDC' }),
      isDryRunFund: () => false,
      getStartStatus: () => null,
      loadRegimeStateSafe: () => ({ state, error: null }),
      getMarketDataService: () => null,
      closeDrainedEmptyPosition,
      LIFECYCLE,
      saveFundRegimeState: () => {},
      saveRegimeRunningFlag: () => {},
    };
    registerRegimeIpcHandlers({ onRequest: (ch, h) => handlers.set(ch, h) }, deps);

    const readSpy = mock.method(fs, 'readFileSync');
    const result = await handlers.get(IPC_CHANNELS.REGIME_STATUS)({}, 'coinbase', 'BTC-USDC');
    assert.equal(result.success, true);
    assert.equal(result.running, false);
    const regimeStateReads = readSpy.mock.calls.filter((c) => String(c.arguments[0]).endsWith('regime-state.json'));
    assert.equal(regimeStateReads.length, 0, 'buildStoppedRegimeStatus must reuse savedState instead of re-reading regime-state.json');
  });
});

describe('stopped-fund regime:status routes through read-only cache', () => {
  const originalDataDir = pathsModule.DATA_DIR;
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let stateFile;

  const EX = 'coinbase';
  const PAIR = 'ETH-USDC';

  /**
   * @param {Record<string, any>} [overrides]
   * @param {Record<string, any>} [regime]
   */
  const writeState = (overrides = {}, regime = { mode: 'HARVEST', since: 1000 }) => {
    const position = {
      ...createInitialRegimePositionState(),
      celestialBodies: [{ id: 'b1', tier: 'MOON', tpOrderId: 'tp-1', assetQty: 0.01, costBasis: 100, avgPrice: 10000, tpPrice: 10500 }],
      totalAsset: 0.01,
      totalCostBasis: 100,
      ...overrides,
    };
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ position, regime }, null, 2));
  };

  /**
   * @param {Record<string, any>} [extraDeps]
   */
  const createStatusHandler = (extraDeps = {}) => {
    const handlers = new Map();
    const deps = {
      regimeEngines: new Map(),
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}:${pair}`,
      fundLabel: (exchange, pair) => `${exchange}/${pair}`,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      ioProxy: { emit() {} },
      getFundConfig: (exchange, pair) => configUtils.getFundConfig(exchange, pair),
      isDryRunFund: () => false,
      getStartStatus: () => null,
      loadRegimeStateSafe: regimeStateStore.loadRegimeStateSafe,
      loadFundRegimeStateReadOnlySafe: regimeStateStore.loadFundRegimeStateReadOnlySafe,
      loadFundRegimeState: regimeStateStore.loadFundRegimeState,
      saveFundRegimeState: regimeStateStore.saveFundRegimeState,
      getMarketDataService: () => null,
      closeDrainedEmptyPosition,
      LIFECYCLE,
      saveRegimeRunningFlag: () => {},
      ...extraDeps,
    };
    registerRegimeIpcHandlers({ onRequest: (ch, h) => handlers.set(ch, h) }, deps);
    return handlers.get(IPC_CHANNELS.REGIME_STATUS);
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-ro-cache-'));
    pathsModule.DATA_DIR = tmpDir;
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(completeConfig(), null, 2));
    configUtils.invalidateConfigCache();
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    stateFile = regimeStateStore.getRegimeStateFile(EX, PAIR);
    regimeStateStore.evictFundRegimeStateReadOnly(EX, PAIR);
    placementIntents.invalidatePlacementIntentsCache();
  });

  afterEach(() => {
    mock.restoreAll();
    regimeStateStore.evictFundRegimeStateReadOnly(EX, PAIR);
    placementIntents.invalidatePlacementIntentsCache();
    configUtils.invalidateConfigCache();
    pathsModule.DATA_DIR = originalDataDir;
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('performs one initial disk read and zero subsequent readFileSync/JSON.parse calls for an unchanged stopped live fund', async () => {
    writeState();
    const handler = createStatusHandler();

    const readSpy = mock.method(fs, 'readFileSync');
    const parseSpy = mock.method(JSON, 'parse');

    const first = await handler({}, EX, PAIR);
    assert.equal(first.success, true);
    const initialStateReads = readSpy.mock.calls.filter((c) => String(c.arguments[0]) === stateFile).length;
    assert.equal(initialStateReads, 1, 'initial status poll reads regime-state.json once');

    readSpy.mock.resetCalls();
    parseSpy.mock.resetCalls();

    for (let i = 0; i < 10; i++) {
      const res = await handler({}, EX, PAIR);
      assert.equal(res.success, true);
      assert.equal(res.running, false);
    }

    const subsequentStateReads = readSpy.mock.calls.filter((c) => String(c.arguments[0]) === stateFile).length;
    assert.equal(subsequentStateReads, 0, 'subsequent polls must not readFileSync regime-state.json');
    assert.equal(parseSpy.mock.callCount(), 0, 'subsequent polls must not JSON.parse while files are unchanged');
  });

  it('returns a payload deep-equal to the uncached load path, reflects external edits, and invalidates on save or draining auto-close', async () => {
    writeState({ lifecycle: LIFECYCLE.ACTIVE, lifecycleReason: 'initial' });
    const cachedHandler = createStatusHandler();
    const uncachedHandler = createStatusHandler({
      loadFundRegimeStateReadOnlySafe: regimeStateStore.loadRegimeStateSafe,
    });

    const cachedFirst = await cachedHandler({}, EX, PAIR);
    const uncachedFirst = await uncachedHandler({}, EX, PAIR);
    assert.deepEqual(cachedFirst, uncachedFirst);
    const cachedSecond = await cachedHandler({}, EX, PAIR);
    assert.deepEqual(cachedSecond, uncachedFirst);

    // External edit on disk is reflected on the very next poll.
    writeState({ lifecycle: LIFECYCLE.ACTIVE, lifecycleReason: 'external-edit' });
    const afterExternalEdit = await cachedHandler({}, EX, PAIR);
    assert.equal(afterExternalEdit.status.lifecycle.lifecycleReason, 'external-edit');

    // saveFundRegimeState immediately invalidates the read-only cache.
    const loaded = regimeStateStore.loadFundRegimeState(EX, PAIR);
    loaded.position.lifecycleReason = 'saved-via-store';
    regimeStateStore.saveFundRegimeState(EX, PAIR, loaded);
    const afterSave = await cachedHandler({}, EX, PAIR);
    assert.equal(afterSave.status.lifecycle.lifecycleReason, 'saved-via-store');

    // LIFECYCLE.DRAINING empty fund re-reads uncached state, auto-closes, and invalidates the cache.
    writeState({ lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, totalCostBasis: 0, celestialBodies: [] });
    let uncachedReReads = 0;
    const drainingHandler = createStatusHandler({
      loadRegimeStateSafe: (/** @type {string} */ ex, /** @type {string} */ p) => {
        uncachedReReads += 1;
        return regimeStateStore.loadRegimeStateSafe(ex, p);
      },
    });
    const closedRes = await drainingHandler({}, EX, PAIR);
    assert.equal(closedRes.success, true);
    assert.equal(uncachedReReads, 1, 'draining fund must re-read fresh uncached state before auto-closing');
    assert.equal(closedRes.status.lifecycle.lifecycle, LIFECYCLE.CLOSED);
    // Next poll reads the newly persisted CLOSED state from disk (cache was invalidated by saveFundRegimeState).
    const nextPoll = await drainingHandler({}, EX, PAIR);
    assert.equal(nextPoll.status.lifecycle.lifecycle, LIFECYCLE.CLOSED);
    assert.equal(uncachedReReads, 1, 'once closed, subsequent polls do not trigger uncached re-reads');
  });

  it('returns corrupt-file error without caching and recovers immediately once repaired', async () => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{ corrupt json');
    const handler = createStatusHandler();

    const errRes = await handler({}, EX, PAIR);
    assert.equal(errRes.success, false);
    assert.equal(errRes.running, false);
    assert.equal(errRes.status, null);
    assert.match(errRes.error, /corrupted or unreadable/);
    assert.equal(fundStateStorage.readOnlyRegimeCacheSize(), 0, 'corrupt state must not be cached');

    writeState({ lifecycle: LIFECYCLE.ACTIVE });
    const recovered = await handler({}, EX, PAIR);
    assert.equal(recovered.success, true);
    assert.equal(recovered.status.lifecycle.lifecycle, LIFECYCLE.ACTIVE);
  });

  it('returns the same stateError response when the uncached draining re-read fails', async () => {
    writeState({ lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, totalCostBasis: 0, celestialBodies: [] });
    const handler = createStatusHandler({
      loadRegimeStateSafe: () => ({ state: null, error: 're-read disk failure' }),
    });
    const res = await handler({}, EX, PAIR);
    assert.deepEqual(res, {
      success: false,
      exchange: EX,
      pair: PAIR,
      running: false,
      status: null,
      error: 're-read disk failure',
      startup: null,
    });
  });
});

describe('realtime-bus idle serialization (#2825)', () => {
  afterEach(() => mock.restoreAll());

  it('performs zero JSON.stringify when no clients are connected', () => {
    const bus = createRealtimeBus();
    const stringifySpy = mock.method(JSON, 'stringify');

    const payload = {
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      status: {
        isRunning: true,
        isDryRun: false,
        lifecycle: { lifecycle: 'active' },
        position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 5, realizedAssetPnL: 0, totalAsset: 0.1, totalCostBasis: 100, assetOnOrder: 0.1 },
        pendingOrders: [],
      },
    };
    bus.emit('regime:status', payload);
    bus.emit('regime:status', {
      ...payload,
      status: { ...payload.status, position: { ...payload.status.position, cyclesCompleted: 2 } },
    });
    bus.emit('regime:closed', { exchange: 'coinbase', pair: 'BTC-USDC', isDryRun: false });
    bus.emit('regime:reopened', { exchange: 'coinbase', pair: 'BTC-USDC', isDryRun: false });
    bus.emit('custom:event', { hello: 'world' });
    bus.to('updown').emit('updown:signal', { dir: 'UP' });

    assert.equal(stringifySpy.mock.callCount(), 0, 'must perform zero JSON.stringify with zero connected sockets');
  });

  it('performs zero JSON.stringify for regime:status when connected clients are not subscribed to the room, and serializes once when multiple clients are subscribed', async (t) => {
    const server = http.createServer();
    const bus = createRealtimeBus({ httpServer: server });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    t.after(async () => {
      await bus.close();
      await new Promise((resolve) => { server.close(() => resolve(undefined)); server.closeAllConnections?.(); });
    });

    const connectClient = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/realtime`);
      const frames = [];
      await new Promise((resolve, reject) => {
        ws.addEventListener('error', reject, { once: true });
        ws.addEventListener('message', (ev) => {
          const msg = JSON.parse(String(ev.data));
          frames.push(msg);
          if (msg.t === 'open') resolve(undefined);
        });
      });
      t.after(() => ws.close());
      return { ws, frames };
    };

    const c1 = await connectClient();
    const c2 = await connectClient();

    const makeStatus = (price) => ({
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      status: {
        isRunning: true,
        isDryRun: false,
        lifecycle: { lifecycle: 'active' },
        market: { lastPrice: price },
        position: { cyclesCompleted: 1, cycleBuys: 1, realizedPnL: 0, realizedAssetPnL: 0, totalAsset: 0, totalCostBasis: 0, assetOnOrder: 0 },
        pendingOrders: [],
      },
    });

    // Establish initial regime:state baseline.
    bus.emit('regime:status', makeStatus(100000));

    // Neither client is subscribed to regime:status — steady-state price tick must do zero JSON.stringify.
    const stringifySpy = mock.method(JSON, 'stringify');
    bus.emit('regime:status', makeStatus(100001));
    assert.equal(stringifySpy.mock.callCount(), 0, 'unsubscribed clients must trigger zero JSON.stringify');

    // Subscribe both clients to the fund's status room.
    c1.ws.send(JSON.stringify({ t: 'sub', r: 'regime:status:coinbase:BTC-USDC' }));
    c2.ws.send(JSON.stringify({ t: 'sub', r: 'regime:status:all' }));
    // Wait until subscriptions are processed by the server.
    await new Promise((resolve) => setTimeout(resolve, 30));

    stringifySpy.mock.resetCalls();
    bus.emit('regime:status', makeStatus(100002));
    assert.equal(stringifySpy.mock.callCount(), 1, 'subscribed broadcast must serialize the frame exactly once across all matching sockets');

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(c1.frames.some((f) => f.e === 'regime:status' && f.p?.status?.market?.lastPrice === 100002));
    assert.ok(c2.frames.some((f) => f.e === 'regime:status' && f.p?.status?.market?.lastPrice === 100002));
  });
});

describe('exchange credential & Coinbase KeyObject caching (#2825)', () => {
  /** @type {string} */
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-cache-'));
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reuses cached credentials while keys file is unchanged and invalidates on update, deletion, or corruption', () => {
    const keysPath = path.join(tmpDir, 'gemini-keys.json');
    fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'key-aaaaaaaaaa', apiSecret: 'secret-1111111111' }));

    const loader = createKeyFileLoader({
      keysPath,
      label: 'Gemini',
      validate: validateStandardExchangeKeys,
      pick: (k) => ({ apiKey: k.apiKey || k.key, apiSecret: k.apiSecret || k.secret }),
      requiredMessage: 'missing',
    });

    assert.equal(loader.hasValidKeys(), true);
    assert.deepEqual(loader.loadCredentials(), { apiKey: 'key-aaaaaaaaaa', apiSecret: 'secret-1111111111' });

    const readSpy = mock.method(fs, 'readFileSync');
    const parseSpy = mock.method(JSON, 'parse');
    for (let i = 0; i < 5; i++) {
      assert.equal(loader.hasValidKeys(), true);
      assert.deepEqual(loader.loadCredentials(), { apiKey: 'key-aaaaaaaaaa', apiSecret: 'secret-1111111111' });
    }
    assert.equal(readSpy.mock.callCount(), 0);
    assert.equal(parseSpy.mock.callCount(), 0);

    // Same-size key rotation with restored mtime still invalidates via ctime/ino.
    const before = fs.statSync(keysPath);
    fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'key-bbbbbbbbbb', apiSecret: 'secret-2222222222' }));
    fs.utimesSync(keysPath, before.atime, before.mtime);
    assert.deepEqual(loader.loadCredentials(), { apiKey: 'key-bbbbbbbbbb', apiSecret: 'secret-2222222222' });

    // Corrupt file is never cached and recovers cleanly.
    fs.writeFileSync(keysPath, '{ corrupt');
    assert.equal(loader.hasValidKeys(), false);
    assert.throws(() => loader.loadCredentials(), /corrupted or invalid JSON/);
    fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'key-cccccccccc', apiSecret: 'secret-3333333333' }));
    assert.deepEqual(loader.loadCredentials(), { apiKey: 'key-cccccccccc', apiSecret: 'secret-3333333333' });

    // Deleting the file clears cached credentials immediately.
    fs.rmSync(keysPath);
    assert.equal(loader.hasValidKeys(), false);
    assert.throws(() => loader.loadCredentials(), /not configured/);
  });

  it('reuses Coinbase parsed ES256 KeyObject across JWT generations and refreshes when apiSecret rotates', () => {
    const pair1 = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'sec1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const pair2 = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'sec1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const createKeySpy = mock.method(crypto, 'createPrivateKey');

    const token1 = generateJWT('organizations/o/apiKeys/k1', pair1.privateKey, 'GET', '/api/v3/brokerage/accounts');
    assert.equal(createKeySpy.mock.callCount(), 1, 'first call parses the PEM once');

    const headers2 = getAuthHeaders('organizations/o/apiKeys/k1', pair1.privateKey, 'GET', '/api/v3/brokerage/orders');
    const token3 = generateJWT('organizations/o/apiKeys/k1', pair1.privateKey);
    assert.equal(createKeySpy.mock.callCount(), 1, 'subsequent calls with same secret reuse cached KeyObject');
    assert.ok(token1.split('.').length === 3 && headers2.Authorization.startsWith('Bearer ') && token3.split('.').length === 3);

    // Key rotation parses the new PEM once, then reuses it.
    const token4 = generateJWT('organizations/o/apiKeys/k2', pair2.privateKey, 'GET', '/api/v3/brokerage/accounts');
    assert.equal(createKeySpy.mock.callCount(), 2, 'new secret parses its own KeyObject');
    generateJWT('organizations/o/apiKeys/k2', pair2.privateKey, 'POST', '/api/v3/brokerage/orders');
    assert.equal(createKeySpy.mock.callCount(), 2, 'rotated KeyObject is cached too');

    // Verify token4 actually signed with pair2's key (not stale pair1).
    const [h, p, s] = token4.split('.');
    assert.equal(
      crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: pair2.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')),
      true,
    );
  });

  it('jwt.signJwt accepts a pre-parsed KeyObject directly and still rejects invalid KeyObjects', () => {
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const createKeySpy = mock.method(crypto, 'createPrivateKey');

    const token = jwt.signJwt({ iss: 'cdp', sub: 'k' }, ec.privateKey, { algorithm: 'ES256', header: { kid: 'k' } });
    assert.equal(createKeySpy.mock.callCount(), 0, 'pre-parsed KeyObject skips createPrivateKey');
    const [h, p, s] = token.split('.');
    assert.equal(
      crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')),
      true,
    );

    assert.throws(() => jwt.signJwt({ iss: 'cdp' }, ec.publicKey, { algorithm: 'ES256' }), /EC private key/);
    assert.throws(() => jwt.signJwt({ iss: 'cdp' }, rsa.privateKey, { algorithm: 'ES256' }), /prime256v1/);
  });
});

describe('GET /api/:exchange/candles candleCache integration (#2825)', () => {
  const originalDataDir = pathsModule.DATA_DIR;
  /** @type {string} */
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'candles-route-'));
    pathsModule.DATA_DIR = tmpDir;
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(completeConfig({
      exchanges: {
        gemini: { pairs: { BTCUSD: { productId: 'BTCUSD', dryRun: true } } },
      },
    }), null, 2));
    configUtils.invalidateConfigCache();
  });

  afterEach(() => {
    mock.restoreAll();
    configUtils.invalidateConfigCache();
    pathsModule.DATA_DIR = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mountExchangeRoutes = async (t, candleCache) => {
    const app = express();
    app.use(express.json());
    require('../src/routes/exchange-routes')(app, { exchangeIPCMap: {}, candleCache });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    t.after(() => new Promise((resolve) => { server.close(() => resolve(undefined)); server.closeAllConnections?.(); }));
    return `http://127.0.0.1:${port}`;
  };

  it('serves fresh Coinbase BTC-USDC candles from candleCache without calling adapter.getCandles', async (t) => {
    const nowMs = Date.now();
    const minuteMs = 60_000;
    const currentBucket = Math.floor(nowMs / minuteMs) * minuteMs;
    const completed = Array.from({ length: 120 }, (_, i) => ({
      timestamp: currentBucket - (120 - i) * minuteMs,
      open: 100000 + i,
      high: 100010 + i,
      low: 99990 + i,
      close: 100005 + i,
      volume: 1.5,
    }));
    const inProgress = { timestamp: currentBucket, open: 100200, high: 100250, low: 100190, close: 100220, volume: 0.4 };

    const candleCache = {
      getCandles: (ex, tf) => (ex === 'coinbase' && tf === '1m' ? completed : []),
      getCurrentCandle: (ex, tf) => (ex === 'coinbase' && tf === '1m' ? inProgress : null),
    };
    const adapters = require('../src/adapters');
    const getCandles = mock.fn(async () => []);
    mock.method(adapters, 'getAdapter', () => ({ getCandles }));

    const baseUrl = await mountExchangeRoutes(t, candleCache);
    const res = await fetch(`${baseUrl}/api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(getCandles.mock.callCount(), 0, 'fresh covered cache hit must not call adapter.getCandles');
    assert.ok(body.candles.length >= 59 && body.candles.length <= 61);
    assert.equal(body.candles[body.candles.length - 1].timestamp, currentBucket);
  });

  it('falls back to adapter.getCandles for stale cache, non-BTC products, non-coinbase exchanges, or windows larger than cached history', async (t) => {
    const nowMs = Date.now();
    const minuteMs = 60_000;
    const currentBucket = Math.floor(nowMs / minuteMs) * minuteMs;
    const freshCandles = Array.from({ length: 70 }, (_, i) => ({
      timestamp: currentBucket - (70 - i) * minuteMs,
      open: 100000, high: 100100, low: 99900, close: 100050, volume: 1,
    }));
    let candlesToReturn = freshCandles;
    const candleCache = {
      getCandles: (ex, tf) => (ex === 'coinbase' && tf === '1m' ? candlesToReturn : []),
      getCurrentCandle: () => null,
    };

    const adapters = require('../src/adapters');
    const restCandles = [{ timestamp: currentBucket, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }];
    const getCandles = mock.fn(async () => restCandles);
    mock.method(adapters, 'getAdapter', () => ({ getCandles }));

    const baseUrl = await mountExchangeRoutes(t, candleCache);

    // 1. Non-BTC product on Coinbase (ETH-USDC) -> must hit adapter.
    let res = await fetch(`${baseUrl}/api/coinbase/candles?pair=ETH-USDC&granularity=ONE_MINUTE&limit=60`);
    assert.equal(res.status, 200);
    assert.equal(getCandles.mock.callCount(), 1);

    // 2. Non-Coinbase exchange (Gemini BTCUSD) -> must hit adapter.
    res = await fetch(`${baseUrl}/api/gemini/candles?pair=BTCUSD&granularity=ONE_MINUTE&limit=60`);
    assert.equal(res.status, 200);
    assert.equal(getCandles.mock.callCount(), 2);

    // 3. Window exceeds cached history (limit=120 while cache only has 70) -> must hit adapter.
    res = await fetch(`${baseUrl}/api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=120`);
    assert.equal(res.status, 200);
    assert.equal(getCandles.mock.callCount(), 3);

    // 4. Stale cached candles (last candle 10 minutes old) -> must hit adapter.
    candlesToReturn = freshCandles.map((c) => ({ ...c, timestamp: c.timestamp - 10 * minuteMs }));
    res = await fetch(`${baseUrl}/api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60`);
    assert.equal(res.status, 200);
    assert.equal(getCandles.mock.callCount(), 4);

    // 5. Non-contiguous cached candles (1-minute gap inside window) -> must hit adapter.
    candlesToReturn = freshCandles.filter((_, idx) => idx !== 50);
    res = await fetch(`${baseUrl}/api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60`);
    assert.equal(res.status, 200);
    assert.equal(getCandles.mock.callCount(), 5);

    // 6. Real createCandleCache exposes getCurrentCandle.
    const realCache = createCandleCache();
    assert.equal(typeof realCache.getCurrentCandle, 'function');
    realCache.processTick('coinbase', 100000, currentBucket + 5000, 100);
    assert.equal(realCache.getCurrentCandle('coinbase', '1m')?.open, 100000);
  });
});
