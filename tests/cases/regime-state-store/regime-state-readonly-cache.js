// @ts-check
/**
 * Read-only parsed regime-state cache used by the stopped-fund status builder
 * (issue #1976). Covers: no re-read/re-parse while the file is unchanged,
 * operator edits showing up, payload equality with the uncached path, cache
 * entries never being mutated, freshness after a save, and
 * bounded/evicted entries.
 */
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const fundPaths = require('../../../src/config/fund-paths');
const store = require('../../../src/regime/regime-state-store');
const storage = require('../../../src/storage/fund-state-storage');
const { buildStoppedRegimeStatus } = require('../../../src/regime/regime-status');

const EX = 'coinbase';
const PAIR = 'BTC-USD';

const makeLedger = () => ({
  getDerivedRealizedPnL: () => ({ realizedPnL: 4.2, realizedAssetPnL: 0.0001 }),
  getAllFills: () => [{ price: 100000, timestamp: 1000 }],
});
const config = { productId: PAIR, maxUsdcDeployed: 10000 };

const build = (extra = {}) => buildStoppedRegimeStatus(EX, PAIR, {
  config, fillLedger: makeLedger(), market: { lastPrice: 101000 }, ...extra,
});

describe('read-only regime-state cache (issue #1976)', () => {
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let stateFile;

  const writeState = (overrides = {}, regime = { mode: 'HARVEST', since: 5 }) => {
    const position = {
      ...store.createInitialRegimePositionState(),
      celestialBodies: [{ id: 'b1', tier: 'MOON', tpOrderId: 'tp-1', assetQty: 0.001, costBasis: 100, avgPrice: 100000, tpPrice: 105000 }],
      ...overrides,
    };
    fs.writeFileSync(stateFile, JSON.stringify({ position, regime }, null, 2));
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'regime-ro-cache-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    stateFile = store.getRegimeStateFile(EX, PAIR);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    store.evictFundRegimeStateReadOnly(EX, PAIR);
  });

  afterEach(() => {
    mock.restoreAll();
    store.evictFundRegimeStateReadOnly(EX, PAIR);
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does no readFileSync/JSON.parse of the state file while it is unchanged', () => {
    writeState();
    build(); // warm
    const readSpy = mock.method(fs, 'readFileSync');
    const parseSpy = mock.method(JSON, 'parse');
    for (let i = 0; i < 5; i++) build();
    const stateReads = readSpy.mock.calls.filter((c) => String(c.arguments[0]) === stateFile);
    assert.equal(stateReads.length, 0);
    assert.equal(parseSpy.mock.calls.length, 0);
  });

  it('shows an operator edit that changes the size on the next build', () => {
    writeState({ lifecycle: 'active' });
    assert.equal(build().position.lifecycle, 'active');
    writeState({ lifecycle: 'draining', lifecycleReason: 'operator edit' });
    const status = build();
    assert.equal(status.position.lifecycle, 'draining');
    assert.equal(status.lifecycle.lifecycleReason, 'operator edit');
  });

  it('shows a same-size rewrite even when mtime is restored (ctime/inode signature)', () => {
    writeState({ lifecycleReason: 'aaaa' });
    assert.equal(build().position.lifecycleReason, 'aaaa');
    const before = fs.statSync(stateFile);
    writeState({ lifecycleReason: 'bbbb' });
    fs.utimesSync(stateFile, before.atime, before.mtime);
    assert.equal(fs.statSync(stateFile).size, before.size);
    assert.equal(build().position.lifecycleReason, 'bbbb');
  });

  it('re-reads after the max age even when the stat signature is unchanged', () => {
    writeState();
    const domain = {
      createInitialRegimePositionState: store.createInitialRegimePositionState,
      createInitialRegimeState: store.createInitialRegimeState,
      migrateLegacyPositionFields: () => {},
      migrateRegimePosition: () => {},
    };
    const t0 = 1_000_000;
    storage.loadRegimeStateReadOnly(EX, PAIR, domain, { now: t0 });
    const readSpy = mock.method(fs, 'readFileSync');
    storage.loadRegimeStateReadOnly(EX, PAIR, domain, { now: t0 + 9_000 });
    assert.equal(readSpy.mock.calls.length, 0);
    storage.loadRegimeStateReadOnly(EX, PAIR, domain, { now: t0 + 11_000 });
    assert.equal(readSpy.mock.calls.length, 1);
  });

  it('emits a payload deep-equal to the uncached load path', () => {
    writeState({ lifecycle: 'draining', realizedPnL: -999 }, { mode: 'TREND', since: 9 });
    const cachedStatus = build();
    const uncachedStatus = build({ regimeState: store.loadFundRegimeState(EX, PAIR) });
    assert.deepEqual(cachedStatus, uncachedStatus);
    assert.deepEqual(build(), uncachedStatus); // and again from the warm cache
  });

  it('two builds from one cache entry are equal, and mutating a result never leaks into the next', () => {
    writeState();
    const first = build();
    const snapshot = structuredClone(first);
    first.position.realizedPnL = 123456;
    first.celestial.bodies[0].costBasis = 99999;
    first.celestial.bodies.push({ id: 'evil', tier: 'MOON' });
    first.regime.mode = 'MUTATED';
    const second = build();
    assert.deepEqual(second, snapshot);
    const third = build();
    assert.deepEqual(third, second);
  });

  it('does not mutate a caller-supplied regimeState', () => {
    const regimeState = { position: { lifecycle: 'active', celestialBodies: [], realizedPnL: -999 }, regime: null, isDryRun: false };
    const before = structuredClone(regimeState);
    build({ regimeState });
    assert.deepEqual(regimeState, before);
  });

  it('returns the newly committed position after a cached read', () => {
    writeState({ celestialBodies: [{ id: 'disk-body', tier: 'MOON' }] });
    const prior = store.loadFundRegimeStateReadOnly(EX, PAIR);
    const position = { ...prior.position, celestialBodies: [{ id: 'mem-body', tier: 'MOON' }] };
    storage.saveFundRegimeState(EX, PAIR, { position, regime: prior.regime });
    const saved = store.loadFundRegimeStateReadOnly(EX, PAIR);
    assert.equal(saved.position.celestialBodies[0].id, 'mem-body');
    assert.equal(prior.position.celestialBodies[0].id, 'disk-body');
  });

  it('keeps one entry per fund file, never caches a missing file, and drops entries on evict/removal', () => {
    const base = storage.readOnlyRegimeCacheSize();
    build(); // no file yet
    assert.equal(storage.readOnlyRegimeCacheSize(), base);
    writeState();
    build();
    build();
    assert.equal(storage.readOnlyRegimeCacheSize(), base + 1);
    assert.equal(store.evictFundRegimeStateReadOnly(EX, PAIR), true);
    assert.equal(storage.readOnlyRegimeCacheSize(), base);
    build();
    assert.equal(storage.readOnlyRegimeCacheSize(), base + 1);
    fs.rmSync(stateFile); // fund removed
    build();
    assert.equal(storage.readOnlyRegimeCacheSize(), base);
  });

  it('sweeps entries of funds nobody polls any more when another fund loads', () => {
    const domain = {
      createInitialRegimePositionState: store.createInitialRegimePositionState,
      createInitialRegimeState: store.createInitialRegimeState,
      migrateLegacyPositionFields: () => {},
      migrateRegimePosition: () => {},
    };
    writeState();
    const otherFile = store.getRegimeStateFile(EX, 'ETH-USD');
    fs.mkdirSync(path.dirname(otherFile), { recursive: true });
    fs.writeFileSync(otherFile, JSON.stringify({ position: {}, regime: {} }));
    const t0 = 5_000_000;
    storage.loadRegimeStateReadOnly(EX, 'ETH-USD', domain, { now: t0 });
    const base = storage.readOnlyRegimeCacheSize();
    storage.loadRegimeStateReadOnly(EX, PAIR, domain, { now: t0 + 30_000 });
    assert.equal(storage.readOnlyRegimeCacheSize(), base + 1); // ETH still fresh enough
    storage.loadRegimeStateReadOnly(EX, PAIR, domain, { now: t0 + 61_000 }); // PAIR reload: max-age expired -> insert
    assert.equal(storage.readOnlyRegimeCacheSize(), 1); // abandoned ETH entry swept
    store.evictFundRegimeStateReadOnly(EX, 'ETH-USD');
  });

  it('returns the same deeply frozen reference on cache hits without cloning', () => {
    writeState();
    const cloneSpy = mock.method(globalThis, 'structuredClone');
    const first = store.loadFundRegimeStateReadOnly(EX, PAIR);
    const second = store.loadFundRegimeStateReadOnly(EX, PAIR);

    assert.equal(first, second, 'consecutive cache hits must reuse the same frozen reference');
    assert.equal(cloneSpy.mock.calls.length, 0, 'read-only loader must not call structuredClone');
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(first.position), true);
    assert.equal(Object.isFrozen(first.position.celestialBodies), true);
    assert.equal(Object.isFrozen(first.position.celestialBodies[0]), true);
    assert.equal(Object.isFrozen(first.regime), true);

    assert.throws(() => {
      'use strict';
      first.position.realizedPnL = 999;
    }, TypeError);
    assert.throws(() => {
      'use strict';
      first.position.celestialBodies[0].costBasis = 999;
    }, TypeError);
    assert.throws(() => {
      'use strict';
      first.position.celestialBodies.push({ id: 'mutated' });
    }, TypeError);
    assert.throws(() => {
      'use strict';
      first.regime.mode = 'MUTATED';
    }, TypeError);
  });

  it('returns a deeply frozen initial state when no state file exists', () => {
    const missing = store.loadFundRegimeStateReadOnly(EX, PAIR);
    assert.equal(Object.isFrozen(missing), true);
    assert.equal(Object.isFrozen(missing.position), true);
    assert.equal(Object.isFrozen(missing.position.celestialBodies), true);
    assert.equal(Object.isFrozen(missing.regime), true);
  });

  it('keeps nested stopped-status fields read-only and isolated from cache corruption', () => {
    writeState({
      celestialState: { bodiesCompleted: 3, stateVersion: 1 },
      pendingEntryOrders: [{ orderId: 'entry-1', price: 98000, assetQty: 0.001, sizeUsdc: 98 }],
      pendingLadderOrders: [{ orderId: 'ladder-1', price: 95000, assetQty: 0.002, sizeUsdc: 190 }],
      drawdownGuard: { peakEquity: 10500, pausedUntil: null },
      macroRegime: { bias: 'neutral', updatedAt: 1000 },
    }, { mode: 'HARVEST', since: 5, meta: { source: 'persisted' } });

    const first = build();
    const snapshot = structuredClone(first);

    // Nested fields carried through from the frozen cache stay deeply frozen,
    // so accidental caller mutation fails fast instead of poisoning the cache.
    assert.equal(Object.isFrozen(first.position.celestialState), true);
    assert.equal(Object.isFrozen(first.position.pendingEntryOrders), true);
    assert.equal(Object.isFrozen(first.position.pendingEntryOrders[0]), true);
    assert.equal(Object.isFrozen(first.position.pendingLadderOrders), true);
    assert.equal(Object.isFrozen(first.position.drawdownGuard), true);
    assert.equal(Object.isFrozen(first.position.macroRegime), true);
    assert.equal(Object.isFrozen(first.regime.meta), true);

    assert.throws(() => {
      'use strict';
      first.position.celestialState.bodiesCompleted = 999;
    }, TypeError);
    assert.throws(() => {
      'use strict';
      first.position.pendingEntryOrders.push({ orderId: 'evil' });
    }, TypeError);
    assert.throws(() => {
      'use strict';
      first.position.pendingEntryOrders[0].price = 1;
    }, TypeError);
    assert.throws(() => {
      'use strict';
      first.position.drawdownGuard.peakEquity = 0;
    }, TypeError);
    assert.throws(() => {
      'use strict';
      first.regime.meta.source = 'mutated';
    }, TypeError);

    // Serialization (IPC/HTTP/socket) works cleanly with frozen nested references,
    // and subsequent builds remain identical to the original snapshot.
    assert.deepEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(snapshot)));
    assert.deepEqual(build(), snapshot);
  });

  it('does not cache a corrupt file and recovers once it is repaired', () => {
    fs.writeFileSync(stateFile, '{ not json');
    assert.throws(() => build(), /corrupted/);
    assert.equal(storage.readOnlyRegimeCacheSize(), 0);
    writeState();
    assert.equal(build().isRunning, false);
  });
});
