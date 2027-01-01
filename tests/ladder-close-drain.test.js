// @ts-check
//
// Issue #2810:
// 1. close() must cancel resting ladder_entry buy orders on both live and
//    dry-run executors (while leaving body_tp sell orders untouched so
//    existing bodies still drain), retain any rung that fails to cancel in
//    positionState.pendingLadderOrders (with a warning log), and persist live
//    state.
// 2. handleEntryCancelled() must prune zero-fill cancelled ladder_entry orders
//    from positionState.pendingLadderOrders immediately while preserving the
//    knownFilledSize > 0 guard.
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createIsolatedDataDir } = require('./test-data-dir');
require('./virtual-clock').skipRealDelays();
const isolated = createIsolatedDataDir('cm-ladder-close-drain');

const configUtils = require('../src/config/config-utils');
const oldUpdate = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const feedModule = require('../src/websocket-feed');
const oldFeed = feedModule.createWebSocketFeed;
feedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const dryRunState = require('../src/engine/dry-run-state');
const oldForceSave = dryRunState.forceSave;
dryRunState.forceSave = () => {};

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOrderExecutor } = require('../src/engine/order-executor');
const {
  LIFECYCLE,
  createInitialRegimePositionState,
  createInitialRegimeState,
  getRegimeStateFile,
  loadRegimeState,
  saveFundRegimeState,
} = require('../src/regime/regime-state-store');

const engines = [];
const executors = [];
after(async () => {
  for (const exec of executors) exec.clearTimers();
  for (const eng of engines) {
    await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = oldUpdate;
  feedModule.createWebSocketFeed = oldFeed;
  dryRunState.forceSave = oldForceSave;
  isolated.cleanup();
});

const captureWarnings = async (fn) => {
  const lines = [];
  const orig = console.warn;
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    await fn();
  } finally {
    console.warn = orig;
  }
  return lines;
};

/**
 * Create a live-mode engine backed by a real createOrderExecutor and a
 * caller-supplied mock adapter. No network calls.
 */
const makeLiveEngine = (pair, adapter) => {
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: 'BTC-USDC' }, {});
  engines.push(eng);
  Object.assign(eng._getConfig(), {
    entryMode: 'ladder',
    ladderAutoSwitch: false,
    maxUsdcDeployed: 2000,
    depositedCapital: 2000,
    baseSizeUsdc: 50,
    maxAssetExposure: 0,
    maxCycleBuys: 100,
    maxOpenOrders: 50,
  });
  Object.assign(eng._getMarketState(), {
    lastPrice: 100, ath: 100, athLastUpdate: Date.now(), bid: 99.99, ask: 100.01, atr1m: 0.5, volBaseline: 0.01, realizedVol: 0.01,
  });
  const exec = createOrderExecutor('coinbase', eng._getConfig(), adapter, 'BTC-USDC', {
    onFillDetected: (orderId, status) => eng._test.handlePolledFill(orderId, status),
    onEntryCancelled: (orderId, info) => eng._test.handleEntryCancelled(orderId, info),
  }, pair);
  executors.push(exec);
  eng._test.setAdapter(adapter);
  eng._test.setOrderExecutor(exec);
  eng._test.setRunning(true);
  return { eng, exec };
};

const seedLadderAndBodyTp = (eng, exec, rungs, bodyTp = null) => {
  const pos = eng._getPositionState();
  pos.ladderActive = true;
  pos.ladderPlacedAt = Date.now() - 10_000;
  pos.ladderLowerBound = Math.min(...rungs.map(r => r.price));
  pos.pendingLadderOrders = rungs.map(r => ({ ...r }));
  for (const r of rungs) {
    exec.restorePendingOrder(r.orderId, {
      type: 'ladder_entry',
      price: r.price,
      size: r.assetQty,
      sizeUsdc: r.sizeUsdc,
      ladderIndex: r.ladderIndex,
      placedAt: r.placedAt,
    });
  }
  if (bodyTp) {
    pos.celestialBodies = [{
      id: bodyTp.bodyId,
      tier: 'planet',
      assetQty: bodyTp.assetQty,
      assetOnOrder: bodyTp.assetQty,
      costBasis: bodyTp.costBasis,
      avgPrice: bodyTp.costBasis / bodyTp.assetQty,
      tpOrderId: bodyTp.orderId,
      tpPrice: bodyTp.price,
      sourceOrderIds: ['buy-seed-1'],
    }];
    pos.totalAsset = bodyTp.assetQty;
    exec.restoreBodyTpOrder(bodyTp.bodyId, bodyTp.orderId, bodyTp.assetQty, bodyTp.price);
  }
};

describe('close() cancels resting ladder buy orders (issue #2810)', () => {
  it('cancels all resting ladder_entry orders on live executor, leaves body_tp untouched, and persists state', async () => {
    const pair = '__test2810_live_clean__';
    const cancelledIds = [];
    const adapter = {
      cancelOrder: async (orderId) => {
        cancelledIds.push(orderId);
        return { success: true };
      },
      getOrder: async (orderId) => ({ orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 10000 }),
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const { eng, exec } = makeLiveEngine(pair, adapter);
    const now = Date.now();
    seedLadderAndBodyTp(
      eng,
      exec,
      [
        { orderId: 'rung-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now },
        { orderId: 'rung-1', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 1, placedAt: now },
        { orderId: 'rung-2', price: 92, assetQty: 1, sizeUsdc: 92, ladderIndex: 2, placedAt: now },
      ],
      { bodyId: 'body-drain-1', orderId: 'tp-keep-1', assetQty: 0.5, costBasis: 50, price: 105 },
    );

    const res = eng.close('operator drain');
    assert.equal(res.success, true);
    assert.equal(res.lifecycle, LIFECYCLE.DRAINING);

    await eng._test.getCloseCancelSweep();

    assert.deepEqual(cancelledIds.sort(), ['rung-0', 'rung-1', 'rung-2'], 'every ladder rung must be cancelled on exchange');
    assert.equal(exec.getPendingCounts().ladderEntries, 0, 'no ladder orders should remain in executor tracking');
    assert.equal(exec.getPendingCounts().bodies, 1, 'body TP sell order must remain tracked');
    assert.equal(exec.isBodyTpOrder('tp-keep-1'), true, 'body TP sell order must stay untouched');

    const pos = eng._getPositionState();
    assert.equal(pos.lifecycle, LIFECYCLE.DRAINING);
    assert.equal(pos.ladderActive, false, 'ladderActive clears when all rungs cancel');
    assert.equal(pos.ladderPlacedAt, null);
    assert.equal(pos.ladderLowerBound, 0);
    assert.deepEqual(pos.pendingLadderOrders, []);

    const persisted = loadRegimeState('coinbase', pair);
    assert.equal(persisted?.position?.lifecycle, LIFECYCLE.DRAINING);
    assert.equal(persisted?.position?.ladderActive, false);
    assert.deepEqual(persisted?.position?.pendingLadderOrders, []);
    assert.equal(persisted?.position?.celestialBodies?.[0]?.tpOrderId, 'tp-keep-1');

    const resumed = eng.reactivate();
    assert.equal(resumed.success, true);
    assert.equal(resumed.lifecycle, LIFECYCLE.ACTIVE);
    assert.equal(pos.lifecycle, LIFECYCLE.ACTIVE);
    assert.equal(pos.lifecycleReason, null);
    assert.equal(exec.isBodyTpOrder('tp-keep-1'), true, 'reactivating must leave the body TP in place');
    assert.equal(loadRegimeState('coinbase', pair)?.position?.lifecycle, LIFECYCLE.ACTIVE);
    assert.equal(eng.reactivate().error, 'Fund is already active');
  });

  it('refuses to reactivate while the close cancel sweep is still running', async () => {
    const pair = '__test2810_reactivate_during_sweep__';
    const { promise: cancelGate, resolve: releaseCancel } = Promise.withResolvers();
    const adapter = {
      cancelOrder: () => cancelGate,
      getOrder: async (orderId) => ({ orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 10000 }),
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };
    const { eng } = makeLiveEngine(pair, adapter);
    seedLadderAndBodyTp(eng, eng._test.getOrderExecutor(), [
      { orderId: 'rung-hold', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: Date.now() },
    ]);

    assert.equal(eng.close('operator drain').success, true);
    const early = eng.reactivate();
    assert.equal(early.success, false);
    assert.match(early.error, /cancelling buy orders/);
    assert.equal(eng._getPositionState().lifecycle, LIFECYCLE.DRAINING);

    releaseCancel({ success: true });
    await eng._test.getCloseCancelSweep();
    assert.equal(eng.reactivate().success, true);
    assert.equal(eng._getPositionState().lifecycle, LIFECYCLE.ACTIVE);
  });

  it('keeps a live fund draining when reactivation cannot save and allows retry', async (t) => {
    const pair = '__test2810_reactivate_save_failure__';
    const { eng } = makeLiveEngine(pair, {});
    const position = eng._getPositionState();
    position.totalAsset = 1; // an empty fund would close at the end of the sweep (#3168)
    assert.equal(eng.close('operator drain').success, true);
    await eng._test.getCloseCancelSweep();

    const changedAt = position.lifecycleChangedAt;
    const stateFile = getRegimeStateFile('coinbase', pair);
    const rename = fs.renameSync;
    const failStateWrite = t.mock.method(fs, 'renameSync', (source, target) => {
      if (target === stateFile) throw new Error('ENOSPC: injected state write failure');
      return rename(source, target);
    });
    const result = eng.reactivate();

    assert.equal(result.success, false);
    assert.match(result.error, /ENOSPC/);
    assert.equal(position.lifecycle, LIFECYCLE.DRAINING);
    assert.equal(position.lifecycleChangedAt, changedAt);
    assert.equal(position.lifecycleReason, 'operator drain');
    assert.equal(loadRegimeState('coinbase', pair).position.lifecycle, LIFECYCLE.DRAINING);

    failStateWrite.mock.restore();
    assert.equal(eng.reactivate().success, true);
    assert.equal(position.lifecycle, LIFECYCLE.ACTIVE);
    assert.equal(loadRegimeState('coinbase', pair).position.lifecycle, LIFECYCLE.ACTIVE);
  });

  it('retains any rung that fails to cancel during close() in pendingLadderOrders and logs a warning', async () => {
    const pair = '__test2810_live_partial_fail__';
    const failId = 'rung-stuck-1';
    const adapter = {
      cancelOrder: async (orderId) => {
        if (orderId === failId) return { success: false, error: 'exchange timeout' };
        return { success: true };
      },
      getOrder: async (orderId) => (
        orderId === failId
          ? { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
          : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
      ),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 10000 }),
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const { eng, exec } = makeLiveEngine(pair, adapter);
    const now = Date.now();
    seedLadderAndBodyTp(
      eng,
      exec,
      [
        { orderId: 'rung-ok-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now },
        { orderId: failId, price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 1, placedAt: now },
        { orderId: 'rung-ok-2', price: 92, assetQty: 1, sizeUsdc: 92, ladderIndex: 2, placedAt: now },
      ],
      { bodyId: 'body-drain-2', orderId: 'tp-keep-2', assetQty: 0.5, costBasis: 50, price: 105 },
    );

    const warnings = await captureWarnings(async () => {
      assert.equal(eng.close('operator drain').success, true);
      await eng._test.getCloseCancelSweep();
    });

    assert.equal(exec.getPendingCounts().ladderEntries, 1, 'failed rung stays tracked in executor');
    assert.equal(exec.getPendingCounts().bodies, 1, 'body TP stays untouched');

    const pos = eng._getPositionState();
    assert.deepEqual(
      pos.pendingLadderOrders.map(o => o.orderId),
      [failId],
      'only the uncancelled rung must remain in pendingLadderOrders'
    );
    assert.equal(pos.ladderActive, true, 'ladderActive remains true while an uncancelled rung is still resting');
    assert.equal(pos.ladderLowerBound, 95, 'the ladder floor moves to the lowest remaining rung');

    const persisted = loadRegimeState('coinbase', pair);
    assert.deepEqual(
      persisted?.position?.pendingLadderOrders?.map(o => o.orderId),
      [failId],
      'retained uncancelled rung must be persisted to disk'
    );
    assert.equal(persisted?.position?.ladderActive, true);

    assert.ok(
      warnings.some(line => line.includes('failed to cancel during close')),
      `expected a warning about failed ladder cancel during close, got: ${JSON.stringify(warnings)}`
    );
  });

  it('retains a rung that filled during close() and a rung with a known partial fill', async () => {
    const adapter = {
      cancelOrder: async (orderId) => (
        orderId === 'rung-filled-1' ? { success: false, error: 'already filled' } : { success: true }
      ),
      getOrder: async (orderId) => (
        orderId === 'rung-filled-1'
          ? { orderId, status: 'FILLED', filledSize: 1, filledValue: 95, side: 'BUY' }
          : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
      ),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 10000 }),
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const { eng, exec } = makeLiveEngine('__test3742_live_filled_partial__', adapter);
    const now = Date.now();
    seedLadderAndBodyTp(eng, exec, [
      { orderId: 'rung-ok-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now },
      { orderId: 'rung-filled-1', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 1, placedAt: now },
    ]);
    // Never restored into the executor: the close sweep must not attempt it.
    eng._getPositionState().pendingLadderOrders.push(
      { orderId: 'rung-partial-2', price: 92, assetQty: 1, sizeUsdc: 92, ladderIndex: 2, placedAt: now, knownFilledSize: 0.4 },
    );

    eng.close('operator drain');
    await eng._test.getCloseCancelSweep();

    const pos = eng._getPositionState();
    assert.deepEqual(pos.pendingLadderOrders.map(o => o.orderId), ['rung-filled-1', 'rung-partial-2']);
    assert.equal(pos.ladderActive, true);
    assert.equal(pos.ladderLowerBound, 92);
  });

  it('retains uncancelled rungs and logs a warning without unhandled rejection if cancelAllLadderOrders throws', async () => {
    const pair = '__test2810_live_throw__';
    const adapter = {
      cancelOrder: async (orderId) => {
        if (orderId === 'rung-ok-0') return { success: true };
        const err = Object.assign(new Error('403 forbidden'), { status: 403, isAuthDenied: true });
        throw err;
      },
      getOrder: async (orderId) => (
        orderId === 'rung-ok-0'
          ? { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
          : { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
      ),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 10000 }),
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const { eng, exec } = makeLiveEngine(pair, adapter);
    const now = Date.now();
    seedLadderAndBodyTp(eng, exec, [
      { orderId: 'rung-ok-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now },
      { orderId: 'rung-403-1', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 1, placedAt: now },
    ]);

    const warnings = await captureWarnings(async () => {
      assert.equal(eng.close('operator drain').success, true);
      await eng._test.getCloseCancelSweep();
    });

    const pos = eng._getPositionState();
    assert.deepEqual(pos.pendingLadderOrders.map(o => o.orderId), ['rung-403-1']);
    assert.equal(pos.ladderActive, true);
    assert.ok(
      warnings.some(line => line.includes('Failed to cancel ladder orders during close')),
      `expected warning on thrown cancel, got: ${JSON.stringify(warnings)}`
    );
  });

  it('cancels all resting ladder_entry orders on dry-run executor while leaving body_tp untouched', async () => {
    const eng = createRegimeEngine('coinbase', '__test2810_dryrun__', { dryRun: true, productId: 'BTC-USDC' }, {});
    engines.push(eng);
    const adapter = {
      getProductIncrements: async () => null,
      getCurrentPrice: async () => 100,
      loadCredentials: () => ({}),
      getCandles: async () => { throw new Error('offline (test)'); },
      getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 100_000 }),
    };
    eng._test.setAdapter(adapter);
    assert.equal((await eng.start()).success, true);

    Object.assign(eng._getConfig(), {
      entryMode: 'ladder',
      ladderAutoSwitch: false,
      maxUsdcDeployed: 1000,
      depositedCapital: 1000,
      baseSizeUsdc: 50,
      maxAssetExposure: 0,
      maxCycleBuys: 100,
      maxOpenOrders: 50,
    });
    Object.assign(eng._getMarketState(), {
      lastPrice: 100, ath: 100, athLastUpdate: Date.now(), bid: 99.99, ask: 100.01, atr1m: 0.5, volBaseline: 0.01, realizedVol: 0.01,
    });
    const health = eng._test.getHealth();
    health.mode = 'ACTIVE';
    health.reason = null;

    await eng._test.evaluateLadderEntry();

    const exec = eng._test.getOrderExecutor();
    const pos = eng._getPositionState();
    assert.ok(exec.getPendingCounts().ladderEntries > 0, 'dry-run ladder must place resting rungs');
    assert.equal(pos.ladderActive, true);
    assert.ok(pos.pendingLadderOrders.length > 0);

    // Also place a body TP sell order that must stay open during drain
    const tpRes = await exec.placeBodyTpOrder(0.5, 105, 'dry-body-1', 100);
    assert.equal(tpRes.success, true);
    assert.equal(exec.getPendingCounts().bodies, 1);

    const closeRes = eng.close('dry-run drain');
    assert.equal(closeRes.success, true);
    assert.equal(closeRes.lifecycle, LIFECYCLE.DRAINING);

    await eng._test.getCloseCancelSweep();

    assert.equal(exec.getPendingCounts().ladderEntries, 0, 'all dry-run ladder rungs must be cancelled');
    assert.equal(exec.getPendingCounts().bodies, 1, 'dry-run body TP sell order must remain open');
    assert.equal(pos.ladderActive, false);
    assert.equal(pos.ladderPlacedAt, null);
    assert.equal(pos.ladderLowerBound, 0);
    assert.deepEqual(pos.pendingLadderOrders, []);
  });

  it('serializes on the ladder lock so rungs placed just before close() hits admission are also cancelled', async () => {
    const pair = '__test2810_mid_placement__';
    let placeSeq = 0;
    /** @type {PromiseWithResolvers<void>} */
    const { promise: firstVerifyReady, resolve: releaseFirstVerify } = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const { promise: gateSecondRung, resolve: continueSecondRung } = Promise.withResolvers();
    const cancelledIds = [];

    const placedIds = [];
    const adapter = {
      getAccountBalance: async () => ({ available: 100_000 }),
      placeLimitBuy: async () => {
        const orderId = `mid-rung-${placeSeq++}`;
        placedIds.push(orderId);
        return { success: true, orderId };
      },
      getOrder: async (orderId) => {
        if (cancelledIds.includes(orderId)) {
          return { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' };
        }
        if (orderId === 'mid-rung-0') {
          releaseFirstVerify();
          await gateSecondRung;
        }
        return { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' };
      },
      cancelOrder: async (orderId) => {
        cancelledIds.push(orderId);
        return { success: true };
      },
      getOrderFills: async () => [],
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const { eng, exec } = makeLiveEngine(pair, adapter);
    const health = eng._test.getHealth();
    health.mode = 'ACTIVE';
    health.reason = null;

    const placement = eng._test.evaluateLadderEntry();
    await firstVerifyReady;

    // Close arrives while evaluateLadderEntry holds the ladder lock during placement/verify.
    assert.equal(eng.close('mid-placement drain').success, true);
    const sweep = eng._test.getCloseCancelSweep();

    continueSecondRung();
    await placement;
    await sweep;

    assert.ok(placedIds.length >= 1, 'at least one rung must have been placed before close');
    assert.deepEqual([...cancelledIds].sort(), [...placedIds].sort(), 'every already-placed rung must be cancelled once placement releases the ladder lock');
    assert.equal(exec.getPendingCounts().ladderEntries, 0);
    assert.equal(eng._getPositionState().ladderActive, false);
    assert.deepEqual(eng._getPositionState().pendingLadderOrders, []);
  });

  it('retries cancelling remaining resting ladder rungs when close() is called again while already DRAINING', async () => {
    const pair = '__test2810_retry_close__';
    const failId = 'rung-flaky-1';
    let allowCancel = false;
    const adapter = {
      cancelOrder: async (orderId) => {
        if (orderId === failId && !allowCancel) return { success: false, error: 'temporary timeout' };
        return { success: true };
      },
      getOrder: async (orderId) => (
        orderId === failId && !allowCancel
          ? { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
          : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
      ),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 10000 }),
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const { eng, exec } = makeLiveEngine(pair, adapter);
    const now = Date.now();
    seedLadderAndBodyTp(eng, exec, [
      { orderId: 'rung-clean-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now },
      { orderId: failId, price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 1, placedAt: now },
    ]);

    assert.equal(eng.close('first attempt').success, true);
    await eng._test.getCloseCancelSweep();
    assert.deepEqual(eng._getPositionState().pendingLadderOrders.map(o => o.orderId), [failId]);
    assert.equal(eng._getPositionState().ladderActive, true);

    // Exchange recovers; calling close() again while DRAINING re-runs the sweep.
    allowCancel = true;
    const retryRes = eng.close('retry attempt');
    assert.equal(retryRes.success, false);
    assert.equal(retryRes.error, 'Fund is already draining');
    await eng._test.getCloseCancelSweep();

    assert.equal(exec.getPendingCounts().ladderEntries, 0);
    assert.deepEqual(eng._getPositionState().pendingLadderOrders, []);
    assert.equal(eng._getPositionState().ladderActive, false);
    const persisted = loadRegimeState('coinbase', pair);
    assert.deepEqual(persisted?.position?.pendingLadderOrders, []);
    assert.equal(persisted?.position?.ladderActive, false);
  });

  it('cancels newly placed rungs immediately when close() fires mid-rebuildLadder()', async () => {
    const pair = '__test2810_mid_rebuild__';
    let placeSeq = 0;
    /** @type {PromiseWithResolvers<void>} */
    const { promise: firstVerifyReady, resolve: releaseFirstVerify } = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const { promise: gateSecondRung, resolve: continueSecondRung } = Promise.withResolvers();
    const cancelledIds = [];

    const placedIds = [];
    const adapter = {
      getAccountBalance: async () => ({ available: 100_000 }),
      placeLimitBuy: async () => {
        const orderId = `rebuild-rung-${placeSeq++}`;
        placedIds.push(orderId);
        return { success: true, orderId };
      },
      getOrder: async (orderId) => {
        if (cancelledIds.includes(orderId)) {
          return { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' };
        }
        if (orderId === 'rebuild-rung-0') {
          releaseFirstVerify();
          await gateSecondRung;
        }
        return { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' };
      },
      cancelOrder: async (orderId) => {
        cancelledIds.push(orderId);
        return { success: true };
      },
      getOrderFills: async () => [],
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const { eng, exec } = makeLiveEngine(pair, adapter);
    const rebuildPromise = eng.rebuildLadder();
    await firstVerifyReady;

    assert.equal(eng.close('drain mid-rebuild').success, true);
    const sweep = eng._test.getCloseCancelSweep();

    continueSecondRung();
    const rebuildResult = await rebuildPromise;
    await sweep;

    assert.equal(rebuildResult.success, false);
    assert.match(rebuildResult.message, /draining/i);
    assert.ok(placedIds.length >= 1, 'at least one rung must have been placed before close');
    assert.deepEqual([...cancelledIds].sort(), [...placedIds].sort());
    assert.equal(exec.getPendingCounts().ladderEntries, 0);
    assert.equal(eng._getPositionState().ladderActive, false);
    assert.deepEqual(eng._getPositionState().pendingLadderOrders, []);
  });

  it('cancels restored resting ladder rungs on startup when restarting a DRAINING fund (while keeping body_tp open)', async () => {
    const pair = '__test2810_restart_draining_body__';
    const now = Date.now();
    const state = {
      position: createInitialRegimePositionState(),
      regime: createInitialRegimeState(),
    };
    state.position.lifecycle = LIFECYCLE.DRAINING;
    state.position.lifecycleChangedAt = now - 5000;
    state.position.ladderActive = true;
    state.position.ladderPlacedAt = now - 60_000;
    state.position.ladderLowerBound = 92;
    state.position.pendingLadderOrders = [
      { orderId: 'restart-rung-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now - 60_000 },
      { orderId: 'restart-rung-1', price: 92, assetQty: 1, sizeUsdc: 92, ladderIndex: 1, placedAt: now - 60_000 },
    ];
    state.position.totalAsset = 0.5;
    state.position.celestialBodies = [{
      id: 'body-restart-1',
      createdAt: now - 60_000,
      lastMergedAt: now - 60_000,
      mergeCount: 0,
      tier: 'planet',
      assetQty: 0.5,
      assetOnOrder: 0.5,
      costBasis: 50,
      avgPrice: 100,
      tpOrderId: 'tp-restart-1',
      tpPrice: 105,
      sourceOrderIds: ['buy-restart-1'],
    }];
    saveFundRegimeState('coinbase', pair, state);

    const cancelledIds = [];
    const adapter = {
      getProductIncrements: async () => null,
      getCurrentPrice: async () => 100,
      loadCredentials: () => ({}),
      getCandles: async () => { throw new Error('offline (test)'); },
      getAccountBalance: async (ccy) => ({ available: ccy === 'BTC' ? 0.5 : 10_000, hold: 0 }),
      getOpenOrders: async () => [
        { orderId: 'restart-rung-0', side: 'BUY', price: 98, size: 1, filledSize: 0, status: 'OPEN' },
        { orderId: 'restart-rung-1', side: 'BUY', price: 92, size: 1, filledSize: 0, status: 'OPEN' },
        { orderId: 'tp-restart-1', side: 'SELL', price: 105, size: 0.5, filledSize: 0, status: 'OPEN' },
      ],
      getOrder: async (orderId) => (
        cancelledIds.includes(orderId)
          ? { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
          : { orderId, status: 'OPEN', filledSize: 0, side: orderId.startsWith('tp-') ? 'SELL' : 'BUY' }
      ),
      cancelOrder: async (orderId) => {
        cancelledIds.push(orderId);
        return { success: true };
      },
      getOrderFills: async () => [],
      getFills: async () => [],
    };

    const { eng, exec } = makeLiveEngine(pair, adapter);
    eng._test.setRunning(false);
    const startRes = await eng.start();
    assert.equal(startRes.success, true);
    assert.equal(startRes.autoClosed, undefined);

    assert.deepEqual(cancelledIds.sort(), ['restart-rung-0', 'restart-rung-1']);
    assert.equal(exec.getPendingCounts().ladderEntries, 0);
    assert.equal(exec.isBodyTpOrder('tp-restart-1'), true);
    assert.equal(eng._getPositionState().ladderActive, false);
    assert.deepEqual(eng._getPositionState().pendingLadderOrders, []);

    const persisted = loadRegimeState('coinbase', pair);
    assert.equal(persisted?.position?.lifecycle, LIFECYCLE.DRAINING);
    assert.equal(persisted?.position?.ladderActive, false);
    assert.deepEqual(persisted?.position?.pendingLadderOrders, []);
  });

  it('on startup of an empty DRAINING fund with a resting ladder rung: cancels then auto-closes on success, defers auto-close on failure', async () => {
    for (const shouldCancelSucceed of [true, false]) {
      const pair = `__test2810_restart_empty_${shouldCancelSucceed ? 'ok' : 'fail'}__`;
      const now = Date.now();
      const state = {
        position: createInitialRegimePositionState(),
        regime: createInitialRegimeState(),
      };
      state.position.lifecycle = LIFECYCLE.DRAINING;
      state.position.lifecycleChangedAt = now - 5000;
      state.position.ladderActive = true;
      state.position.pendingLadderOrders = [
        { orderId: 'empty-rung-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now - 60_000 },
      ];
      saveFundRegimeState('coinbase', pair, state);

      const cancelledIds = [];
      const adapter = {
        getProductIncrements: async () => null,
        getCurrentPrice: async () => 100,
        loadCredentials: () => ({}),
        getCandles: async () => { throw new Error('offline (test)'); },
        getAccountBalance: async () => ({ available: 0, hold: 0 }),
        getOpenOrders: async () => [
          { orderId: 'empty-rung-0', side: 'BUY', price: 98, size: 1, filledSize: 0, status: 'OPEN' },
        ],
        getOrder: async (orderId) => (
          shouldCancelSucceed && cancelledIds.includes(orderId)
            ? { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
            : { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
        ),
        cancelOrder: async (orderId) => {
          if (shouldCancelSucceed) {
            cancelledIds.push(orderId);
            return { success: true };
          }
          return { success: false, error: 'exchange refused' };
        },
        getOrderFills: async () => [],
        getFills: async () => [],
      };

      const { eng } = makeLiveEngine(pair, adapter);
      eng._test.setRunning(false);
      const startRes = await eng.start();
      assert.equal(startRes.success, true);

      if (shouldCancelSucceed) {
        assert.deepEqual(cancelledIds, ['empty-rung-0']);
        assert.equal(startRes.autoClosed, true, 'once the resting bid cancels cleanly, empty draining fund auto-closes');
        assert.equal(eng._getPositionState().lifecycle, LIFECYCLE.CLOSED);
        assert.deepEqual(eng._getPositionState().pendingLadderOrders, []);
      } else {
        assert.equal(startRes.autoClosed, undefined, 'must not auto-close while an uncancelled ladder bid remains open');
        assert.equal(eng._getPositionState().lifecycle, LIFECYCLE.DRAINING);
        assert.deepEqual(eng._getPositionState().pendingLadderOrders.map(o => o.orderId), ['empty-rung-0']);
      }
    }
  });

  it('sets ladderActive=true when a mid-placement close() retains an uncancelled rung, and restores/cancels saved rungs even if ladderActive was false', async () => {
    const pair = '__test2810_r2_inactive_rung__';
    let placeSeq = 0;
    /** @type {PromiseWithResolvers<void>} */
    const { promise: firstVerifyReady, resolve: releaseFirstVerify } = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const { promise: gateSecondRung, resolve: continueSecondRung } = Promise.withResolvers();
    const cancelledIds = [];
    let allowCancel = false;

    const placedIds = [];
    let verifyPaused = false;
    const adapter = {
      getProductIncrements: async () => null,
      getCurrentPrice: async () => 100,
      loadCredentials: () => ({}),
      getCandles: async () => { throw new Error('offline (test)'); },
      getAccountBalance: async () => ({ available: 100_000, hold: 0 }),
      placeLimitBuy: async () => {
        const orderId = `stuck-mid-${placeSeq++}`;
        placedIds.push(orderId);
        return { success: true, orderId };
      },
      getOpenOrders: async () => {
        if (!verifyPaused && !allowCancel && placedIds.length > 0) {
          verifyPaused = true;
          releaseFirstVerify();
          await gateSecondRung;
        }
        return placedIds
          .filter(id => !cancelledIds.includes(id))
          .map(orderId => ({ orderId, side: 'BUY', price: 98, size: 1, filledSize: 0, status: 'OPEN' }));
      },
      getOrder: async (orderId) => {
        if (allowCancel && cancelledIds.includes(orderId)) {
          return { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' };
        }
        return { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' };
      },
      cancelOrder: async (orderId) => {
        if (!allowCancel) return { success: false, error: 'exchange timeout' };
        cancelledIds.push(orderId);
        return { success: true };
      },
      getOrderFills: async () => [],
      getFills: async () => [],
    };

    const { eng } = makeLiveEngine(pair, adapter);
    const health = eng._test.getHealth();
    health.mode = 'ACTIVE';
    health.reason = null;

    // ladderActive starts false; close() arrives mid-placement and cancel fails.
    assert.equal(eng._getPositionState().ladderActive, false);
    const placement = eng._test.evaluateLadderEntry();
    await firstVerifyReady;

    assert.equal(eng.close('drain mid-placement fail').success, true);
    const sweep = eng._test.getCloseCancelSweep();
    continueSecondRung();
    await placement;
    await sweep;

    assert.ok(placedIds.length >= 1);
    assert.deepEqual(eng._getPositionState().pendingLadderOrders.map(o => o.orderId).sort(), [...placedIds].sort());
    assert.equal(eng._getPositionState().ladderActive, true, 'ladderActive must be true whenever an uncancelled rung remains');
    assert.equal(loadRegimeState('coinbase', pair)?.position?.ladderActive, true);

    // Simulate a legacy/corrupted saved state where ladderActive was false while
    // pendingLadderOrders still held the rungs; startup's drain sweep must still
    // restore them into the executor and cancel them instead of skipping them.
    const saved = loadRegimeState('coinbase', pair);
    saved.position.ladderActive = false;
    saveFundRegimeState('coinbase', pair, { position: saved.position, regime: saved.regime || createInitialRegimeState() });

    allowCancel = true;
    const { eng: restarted } = makeLiveEngine(pair, adapter);
    restarted._test.setRunning(false);
    const startRes = await restarted.start();
    assert.equal(startRes.success, true);
    assert.equal(startRes.autoClosed, true);
    assert.deepEqual([...cancelledIds].sort(), [...placedIds].sort());
    assert.equal(restarted._getPositionState().lifecycle, LIFECYCLE.CLOSED);
    assert.deepEqual(restarted._getPositionState().pendingLadderOrders, []);
  });

  it('keeps cancelAllEntries() excluding ladder_entry orders (reactive flash-cancel invariant)', async () => {
    const pair = '__test2810_flash_invariant__';
    const cancelledIds = [];
    const adapter = {
      cancelOrder: async (orderId) => {
        cancelledIds.push(orderId);
        return { success: true };
      },
      getOrder: async (orderId) => ({ orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
      getOrderFills: async () => [],
    };
    const { eng, exec } = makeLiveEngine(pair, adapter);
    const now = Date.now();
    exec.restorePendingOrder('reactive-1', { type: 'entry', price: 99, size: 1, sizeUsdc: 99, placedAt: now });
    seedLadderAndBodyTp(eng, exec, [
      { orderId: 'ladder-stay-1', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 0, placedAt: now },
    ]);

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 1);
    assert.deepEqual(cancelledIds, ['reactive-1'], 'cancelAllEntries must only cancel reactive entries');
    assert.equal(exec.getPendingCounts().ladderEntries, 1, 'ladder_entry must stay untouched by cancelAllEntries');
  });
});

describe('handleEntryCancelled() immediately clears empty-cancelled ladder rungs (issue #2810)', () => {
  it('prunes a zero-fill cancelled ladder_entry from pendingLadderOrders during checkPendingOrderFills', async () => {
    const pair = '__test2810_poll_empty_cancel__';
    const adapter = {
      getOrder: async (orderId) => (
        orderId === 'rung-cancelled-0'
          ? { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
          : { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
      ),
      getOrderFills: async () => [],
    };
    const { eng, exec } = makeLiveEngine(pair, adapter);
    const now = Date.now();
    seedLadderAndBodyTp(eng, exec, [
      { orderId: 'rung-cancelled-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: now },
      { orderId: 'rung-open-1', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 1, placedAt: now },
    ]);

    const pollResult = await exec.checkPendingOrderFills();
    // settleCancelled is fire-and-forget inside checkPendingOrderFills; flush microtasks.
    await new Promise((r) => setImmediate(r));

    assert.equal(pollResult.cancelled, 1);
    assert.equal(exec.getPendingCounts().ladderEntries, 1);
    assert.deepEqual(
      eng._getPositionState().pendingLadderOrders.map(o => o.orderId),
      ['rung-open-1'],
      'cancelled ladder rung must be pruned immediately without waiting for orphan sweep'
    );
  });

  it('keeps DRAINING and retains an uncancelled rung across resetCycle(), then clears ladderActive when polling sees it cancel', async () => {
    const pair = '__test2810_r3_reset_retain__';
    let rungCancelled = false;
    let closedCallbackFired = 0;
    const adapter = {
      cancelOrder: async () => ({ success: false, error: 'exchange refused' }),
      getOrder: async (orderId) => (
        rungCancelled
          ? { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
          : { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
      ),
      getOrderFills: async () => [],
      getAccountBalance: async () => ({ available: 10000 }),
      getProductIncrements: async () => null,
      loadCredentials: () => ({}),
    };

    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: 'BTC-USDC' }, {
      onLifecycleClosed: async () => { closedCallbackFired++; },
    });
    engines.push(eng);
    Object.assign(eng._getConfig(), {
      entryMode: 'ladder',
      ladderAutoSwitch: false,
      maxUsdcDeployed: 2000,
      depositedCapital: 2000,
      baseSizeUsdc: 50,
      maxAssetExposure: 0,
      maxCycleBuys: 100,
      maxOpenOrders: 50,
    });
    const exec = createOrderExecutor('coinbase', eng._getConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC', {
      onFillDetected: (orderId, status) => eng._test.handlePolledFill(orderId, status),
      onEntryCancelled: (orderId, info) => eng._test.handleEntryCancelled(orderId, info),
    }, pair);
    executors.push(exec);
    eng._test.setAdapter(adapter);
    eng._test.setOrderExecutor(exec);
    eng._test.setRunning(true);

    const now = Date.now();
    seedLadderAndBodyTp(eng, exec, [
      { orderId: 'rung-stuck-reset', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 0, placedAt: now },
    ]);
    eng._getPositionState().lifecycle = LIFECYCLE.DRAINING;

    // Cycle resets while rung-stuck-reset still refuses to cancel: must retain
    // the rung, keep ladderActive=true, and stay DRAINING (not CLOSED).
    await eng._test.resetCycle();
    await new Promise((r) => setImmediate(r));

    const pos = eng._getPositionState();
    assert.equal(pos.lifecycle, LIFECYCLE.DRAINING, 'must not transition to CLOSED while an uncancelled rung remains');
    assert.equal(closedCallbackFired, 0, 'onLifecycleClosed must not fire while an uncancelled rung remains');
    assert.deepEqual(pos.pendingLadderOrders.map(o => o.orderId), ['rung-stuck-reset']);
    assert.equal(pos.ladderActive, true);

    // Later, polling observes the rung cancelled with 0 fill: pendingLadderOrders
    // empties AND ladderActive clears to false (persisted) so closeDrainedEmptyPosition succeeds.
    rungCancelled = true;
    await exec.checkPendingOrderFills();
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(pos.pendingLadderOrders, []);
    assert.equal(pos.ladderActive, false, 'clearing the last rung on a draining fund must clear ladderActive');
    assert.equal(pos.ladderPlacedAt, null);
    assert.equal(pos.ladderLowerBound, 0);
    const persisted = loadRegimeState('coinbase', pair);
    assert.equal(persisted?.position?.ladderActive, false);
    assert.deepEqual(persisted?.position?.pendingLadderOrders, []);
  });
});
