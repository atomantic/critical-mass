// @ts-check
// Issue #1978: the operator-triggered actions live in
// regime-operator-actions.js. Pins the factory's contract in isolation — the
// exposed surface, the lock / fence each action runs under, and the call-time
// accessors for the bindings the engine reassigns. Engine-level behavior stays
// covered by the merge, ladder, cycle-reset, import and recalc suites that
// drive a real engine.
const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createOperatorActions } = require('../src/regime/regime-operator-actions');
const { createEngineLocks } = require('../src/engine/engine-locks');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');
const celestialHierarchy = require('../src/regime/celestial-hierarchy');

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const body = (orderId, qty, price) => celestialHierarchy.createNewBody(
  { assetQty: qty, costBasis: qty * price, avgPrice: price }, orderId
);

const make = (overrides = {}) => {
  const calls = [];
  const locks = createEngineLocks({ logWarn() {} });
  // Real locks, recorded at the entry points the actions are expected to use.
  const engineLocks = {
    ...locks,
    withMergeLock: (fn, opts) => { calls.push('withMergeLock'); return locks.withMergeLock(fn, opts); },
    withLadderLock: (fn, opts) => { calls.push(['withLadderLock', opts]); return locks.withLadderLock(fn, opts); },
    withBackupFence: (fn) => { calls.push('withBackupFence'); return locks.withBackupFence(fn); },
  };
  const positionState = createInitialRegimePositionState();
  /** @type {{
   *   isRunning: boolean, adapter: Partial<import('../src/regime/regime-operator-actions').OperatorAdapter>,
   *   orderExecutor: Partial<import('../src/regime/regime-operator-actions').OperatorExecutor>,
   *   marketState: import('../src/types').MarketState, priceIncrement: number, cycleResetGeneration: number
   * }} */
  const live = {
    isRunning: true,
    adapter: { getOrder: async () => ({ filledSize: 0 }), getAccountBalance: async () => ({ available: '1000' }) },
    orderExecutor: {},
    marketState: {
      lastPrice: 100, ath: 100, athLastUpdate: Date.now(), bid: 99, ask: 101, spread: 2, atr1m: 0, atr5m: 0, realizedVol: 0,
      volBaseline: 0, vwap: 0, vwapDistance: 0, recentSwing: 0, tradeImbalance: 0,
      volume24h: 0, momentum: { magnitude: 0, direction: 'neutral' }, trades: [], lastUpdate: 0,
    },
    priceIncrement: 0.01,
    cycleResetGeneration: 0,
  };
  const deps = {
    exchange: 'coinbase', pair: 'BTC-USD', productId: 'BTC-USD', baseCurrency: 'BTC',
    fundLabel: 'coinbase/BTC-USD', config: { ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS, entryMode: /** @type {const} */ ('ladder'), maxUsdcDeployed: 500, baseSizeUsdc: 50 },
    logger: noopLogger, callbacks: {},
    positionState,
    fillLedger: {}, riskManager: { checkAssetCap: () => ({ allowed: true }) }, ladderCalculator: {}, engineLocks,
    pendingMergeTpOrders: new Map(), orphanGate: undefined, tpPlacementInFlight: new Set(),
    getAdapter: () => ({
      getOrder: (id) => live.adapter.getOrder?.(id) ?? assert.fail('unexpected order read'),
      getAccountBalance: (currency) => live.adapter.getAccountBalance?.(currency) ?? assert.fail('unexpected balance read'),
    }),
    getOrderExecutor: () => ({
      getPendingCounts: () => live.orderExecutor.getPendingCounts?.() ?? { entries: 0, ladderEntries: 0, bodies: 0, total: 0 },
      getPendingEntries: () => live.orderExecutor.getPendingEntries?.() ?? new Map(),
      getPendingLadderOrders: () => live.orderExecutor.getPendingLadderOrders?.() ?? [],
      cancelAllEntries: () => live.orderExecutor.cancelAllEntries?.() ?? assert.fail('unexpected entry cancel'),
      cancelBodyTpOrder: (bodyId, orderId) => live.orderExecutor.cancelBodyTpOrder?.(bodyId, orderId) ?? assert.fail('unexpected TP cancel'),
      cancelAllLadderOrders: () => live.orderExecutor.cancelAllLadderOrders?.() ?? assert.fail('unexpected ladder cancel'),
      placeLadderOrders: (levels, admission) => live.orderExecutor.placeLadderOrders?.(levels, admission) ?? assert.fail('unexpected ladder placement'),
    }),
    getPriceIncrement: () => live.priceIncrement,
    lookupOrNull: (label, subject, lookup) => lookup.catch(() => null),
    captureEntryAdmission: () => () => true,
    getState: () => ({}), getStatus: () => ({}),
    bookTpCancelExecution: async () => assert.fail('unexpected TP execution'),
    bookMergeTpCancelExecution: async () => /** @type {const} */ ('booked'), completeMergeSnapshot: () => {},
    cancelBodyTpForReplace: async () => /** @type {const} */ ('cancelled'),
    placeBodyTp: async () => true, placeBodyTpWithRetry: async () => true,
    planBodyTp: (/** @type {any} */ b) => /** @type {any} */ ({
      tpPrice: Math.round(b.avgPrice * 102) / 100, sellQty: b.assetQty * 0.9, holdbackQty: b.assetQty * 0.1,
      finalTpPct: 2, tierCfg: {}, fullQtyFallback: null,
    }),
    resetCycle: async () => ({}),
    getAllocatedCapital: () => 0,
    buildLadderFromMarket: () => ({ levels: [], lowerBound: 0, lowerBoundPct: 0, totalBudget: 0, athDistance: 0 }),
    abandonLadderPlacedAcrossReset: async () => false,
    saveLiveState: () => { calls.push('saveLiveState'); },
    refreshRealizedFromCyclePairs: () => {},
    syncActiveCycleIdAfterRecalc: () => false, resyncLiveCycleCountersAfterRecalc: () => false,
    clearDustWaitLog: undefined,
    macroRegime: undefined,
    isDryRun: false,
    ...overrides,
  };
  const {
    exchange, pair, productId, baseCurrency, fundLabel, config, logger, positionState: corePositionState, fillLedger,
    engineLocks: coreEngineLocks, pendingMergeTpOrders, tpPlacementInFlight, orphanGate, getAdapter, getOrderExecutor, getPriceIncrement,
    lookupOrNull, cancelBodyTpForReplace, placeBodyTp, saveLiveState, clearDustWaitLog, macroRegime, isDryRun,
    ...specific
  } = deps;
  const ctx = {
    exchange, pair, productId, baseCurrency, fundLabel, config, logger, positionState: corePositionState, fillLedger,
    engineLocks: coreEngineLocks, pendingMergeTpOrders, tpPlacementInFlight, orphanGate, getAdapter, getOrderExecutor, getPriceIncrement,
    lookupOrNull, cancelBodyTpForReplace, placeBodyTp, saveLiveState, clearDustWaitLog, macroRegime, isDryRun,
    get isRunning() { return live.isRunning; },
    get marketState() { return live.marketState; },
    get cycleResetGeneration() { return live.cycleResetGeneration; },
  };
  return { api: createOperatorActions({ ctx, ...specific }), calls, positionState, live, locks };
};

describe('createOperatorActions (issue #1978)', () => {
  it('exposes the engine-facing actions', () => {
    const { api } = make();
    assert.deepEqual(Object.keys(api).sort(), [
      'batchRollupBodies', 'cancelLadder', 'clearBodyManualTp', 'extendBodiesFromRecoveredBuyRows', 'extendBody', 'injectBody',
      'isExtendInFlight', 'manualMergeBody', 'previewBodySplit', 'previewLadder', 'rebuildLadder',
      'recalculateAndRefresh', 'resetCycleBuys', 'rollupAllBodies', 'setBodyTpPercent', 'setBodyTpPrice', 'splitBody',
    ]);
  });

  it('reads the running flag at call time and refuses every action on a stopped engine', async () => {
    const { api, live } = make();
    live.isRunning = false;
    const stopped = { success: false, message: 'Engine not running' };
    assert.deepEqual(await api.manualMergeBody('b'), stopped);
    assert.deepEqual(await api.rollupAllBodies(), stopped);
    assert.deepEqual(await api.resetCycleBuys(), stopped);
    assert.deepEqual(await api.setBodyTpPercent('b', 2), stopped);
    assert.deepEqual(await api.setBodyTpPrice('b', 200), stopped);
    assert.deepEqual(await api.previewLadder(), stopped);
    assert.deepEqual(await api.rebuildLadder(), stopped);
    assert.deepEqual(await api.cancelLadder(), stopped);
    assert.deepEqual(await api.injectBody(body('buy-1', 0.01, 100)), { success: false, error: 'Engine not running' });
    assert.deepEqual(await api.extendBody('b', { assetQty: 1, costBasis: 100, avgPrice: 100 }, 'buy-1'),
      { success: false, error: 'Engine not running' });
  });

  it('refuses live body injection and extension in dry-run mode', async () => {
    const placeBodyTp = mock.fn(async () => true);
    const { api, calls, positionState } = make({ isDryRun: true, placeBodyTp });
    const paperBody = body('paper-buy', 0.01, 100);
    positionState.celestialBodies = [paperBody];
    const before = structuredClone(positionState);

    assert.deepEqual(await api.injectBody(body('live-buy', 0.01, 100)),
      { success: false, error: 'Cannot inject a live body in dry-run mode' });
    assert.deepEqual(await api.extendBody(paperBody.id, { assetQty: 0.02, costBasis: 2, avgPrice: 100 }, 'paper-buy'),
      { success: false, error: 'Cannot extend a live body in dry-run mode' });
    assert.deepEqual(positionState, before);
    assert.equal(calls.includes('saveLiveState'), false);
    assert.equal(placeBodyTp.mock.callCount(), 0);
  });

  it('parks body injection during backup and saves the body before placing its TP', async () => {
    const steps = [];
    const saveLiveState = mock.fn(() => { steps.push('save'); });
    const placeBodyTp = mock.fn(async () => { steps.push('place'); return true; });
    const { api, locks, positionState } = make({ saveLiveState, placeBodyTp });
    const imported = body('live-buy', 0.01, 100);
    locks.holdBackupFence();
    const injection = api.injectBody(imported);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(positionState.celestialBodies, []);
      assert.deepEqual(steps, []);
    } finally {
      locks.releaseBackupFence();
    }

    assert.deepEqual(await injection, { success: true, bodyId: imported.id, tpPlaced: true });
    assert.deepEqual(positionState.celestialBodies, [imported]);
    assert.deepEqual(steps, ['save', 'place', 'save']);
  });

  it('runs each action under the lock or fence it used inside the engine', async () => {
    const { api, calls, live } = make();
    live.isRunning = false;
    await api.manualMergeBody('b');
    await api.rebuildLadder();
    await api.cancelLadder();
    await api.extendBody('b', { assetQty: 1, costBasis: 100, avgPrice: 100 }, 'buy-1');
    await api.rollupAllBodies(); // refused before it takes the merge lock
    assert.deepEqual(calls, [
      'withMergeLock',
      ['withLadderLock', { onTimeout: 'refuse', label: 'Ladder rebuild', exchange: 'coinbase' }],
      ['withLadderLock', { onTimeout: 'refuse', label: 'Ladder cancel', exchange: 'coinbase' }],
      'withBackupFence',
    ]);
  });

  it('Collapse All holds the merge lock once and checks body orders through the swapped adapter', async () => {
    const { api, calls, positionState, live } = make();
    const low = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-low', tpPrice: 101 };
    const high = { ...body('buy-2', 0.01, 110), tpOrderId: 'tp-high', tpPrice: 112 };
    positionState.celestialBodies = [low, high];
    const looked = [];
    live.adapter = { getOrder: async (id) => { looked.push(id); return { status: 'OPEN', filledSize: 0.004 }; } };
    const res = await api.rollupAllBodies();
    assert.equal(res.success, false);
    assert.equal(res.mergedCount, 0);
    assert.match(res.message, /^Collapse aborted after 0 merges: Source body .* has a partially filled TP order \(0\.004 filled\) — cannot merge$/);
    assert.deepEqual(looked.sort(), ['tp-high', 'tp-low']);
    assert.deepEqual(calls, ['withMergeLock']);
    assert.equal(positionState.celestialBodies.length, 2);
  });

  describe('tied take-profits', () => {
    const tied = (orderId, price, tpPrice) => ({ ...body(orderId, 0.01, price), tpOrderId: tpPrice ? `tp-${orderId}` : null, tpPrice });
    const harness = (lookup = async (/** @type {string} */ _id) => ({ filledSize: 0 })) => {
      const placed = [];
      const h = make({
        fillLedger: { annotateFillsByOrderId() {}, persist() {} },
        placeBodyTpWithRetry: async (/** @type {any} */ b) => { placed.push({ id: b.id, cap: b._maxTpPct }); b.tpOrderId = 'tp-new'; return true; },
      });
      h.live.adapter = { getOrder: lookup };
      h.live.orderExecutor = { cancelBodyTpOrder: async () => ({ cancelled: true, filled: false }) };
      return { ...h, placed };
    };

    for (const tpPrice of [0, 120]) {
      it(`Collapse All merges bodies tied at tpPrice ${tpPrice} and places one TP`, async () => {
        const { api, positionState, placed } = harness();
        positionState.celestialBodies = [tied('buy-1', 100, tpPrice), tied('buy-2', 100, tpPrice), tied('buy-3', 100, tpPrice), tied('buy-4', 100, tpPrice)];
        const res = await api.rollupAllBodies();
        assert.equal(res.success, true, res.message);
        assert.equal(res.mergedCount, 3);
        assert.equal(positionState.celestialBodies.length, 1);
        assert.equal(placed.length, 1);
        assert.equal(placed[0].id, positionState.celestialBodies[0].id);
      });
    }

    it('places one capped TP over what was merged when a later body aborts the collapse', async () => {
      const { api, positionState, placed } = harness(async (id) => ({ filledSize: id === 'tp-buy-2' ? 0.001 : 0 }));
      positionState.celestialBodies = [tied('buy-1', 100, 110), tied('buy-2', 100, 111), tied('buy-3', 100, 120)];
      const target = positionState.celestialBodies[2];
      const res = await api.rollupAllBodies();
      assert.equal(res.success, false);
      assert.equal(res.mergedCount, 1);
      assert.equal(positionState.celestialBodies.length, 2);
      assert.equal(placed.length, 1);
      assert.equal(placed[0].id, target.id);
      assert.ok(Math.abs(placed[0].cap - 20) < 1e-9, `cap ${placed[0].cap}`);
    });

    it('reports a collapse whose combined sell could not be placed', async () => {
      const { api, positionState, live } = make({
        fillLedger: { annotateFillsByOrderId() {}, persist() {} },
        placeBodyTpWithRetry: async () => false,
      });
      live.orderExecutor = { cancelBodyTpOrder: async () => ({ cancelled: true, filled: false }) };
      positionState.celestialBodies = [tied('buy-1', 100, 120), tied('buy-2', 100, 120)];
      const res = await api.rollupAllBodies();
      assert.equal(res.success, false);
      assert.equal(res.mergedCount, 1);
      assert.match(res.message, /combined sell could not be placed/);
    });

    it('reports a single roll-up that merged but could not place its sell as merged', async () => {
      const { api, positionState, live } = make({
        fillLedger: { annotateFillsByOrderId() {}, persist() {} },
        placeBodyTpWithRetry: async () => false,
      });
      live.adapter = { getOrder: async () => ({ filledSize: 0 }) };
      live.orderExecutor = { cancelBodyTpOrder: async () => ({ cancelled: true, filled: false }) };
      const source = tied('buy-1', 100, 110);
      const target = tied('buy-2', 100, 120);
      positionState.celestialBodies = [source, target];
      const res = await api.manualMergeBody(source.id);
      assert.deepEqual(res, {
        success: true,
        message: `Merged ${source.id.slice(-8)} → ${target.id.slice(-8)} (${target.tier})`,
        mergedBody: { id: target.id, tier: target.tier, assetQty: 0.02, costBasis: 2, avgPrice: 100, buyCount: 2 },
      });
      assert.equal(positionState.celestialBodies.length, 1);
    });

    it('caps a tied roll-up at the shared sell price when the source cost more', async () => {
      const { api, positionState, placed } = harness();
      const source = tied('buy-1', 110, 120);
      positionState.celestialBodies = [source, tied('buy-2', 100, 120)];
      await api.manualMergeBody(source.id);
      assert.ok(105 * (1 + placed[0].cap / 100) <= 120, `cap ${placed[0].cap}`);
    });

    it('still places the combined sell when persisting a merge throws', async () => {
      let saves = 0;
      const placed = [];
      const { api, positionState, live } = make({
        fillLedger: { annotateFillsByOrderId() {}, persist() {} },
        saveLiveState: () => { if (++saves === 1) throw new Error('disk full'); },
        placeBodyTpWithRetry: async (/** @type {any} */ b) => { placed.push(b.id); b.tpOrderId = 'tp-new'; return true; },
      });
      live.orderExecutor = { cancelBodyTpOrder: async () => ({ cancelled: true, filled: false }) };
      positionState.celestialBodies = [tied('buy-1', 100, 120), tied('buy-2', 100, 120)];
      await assert.rejects(api.rollupAllBodies(), /disk full/);
      assert.equal(placed.length, 1);
    });

    it('a manual roll-up merges into a tied body when none is higher', async () => {
      const { api, positionState } = harness();
      const source = tied('buy-1', 100, 120);
      positionState.celestialBodies = [source, tied('buy-2', 100, 120)];
      const res = await api.manualMergeBody(source.id);
      assert.equal(res.success, true, res.message);
      assert.equal(positionState.celestialBodies.length, 1);
    });
  });

  describe('stranded bodies through a roll-up (recovery targets)', () => {
    const strandedBody = (orderId, qty, price, recovery) => ({ ...body(orderId, qty, price), recovery });
    const rollUp = async (source, target) => {
      const { api, positionState, live } = make({ fillLedger: { annotateFillsByOrderId() {}, persist() {} } });
      live.orderExecutor = { cancelBodyTpOrder: async () => ({ cancelled: true, filled: false }) };
      positionState.celestialBodies = [source, target];
      const res = await api.manualMergeBody(source.id, { targetId: target.id });
      assert.equal(res.success, true, res.message);
      return positionState.celestialBodies.find((b) => b.id === target.id);
    };

    it('a roll-up involving a stranded body keeps the result stranded at no more than the higher target', async () => {
      const source = strandedBody('buy-1', 0.01, 100, { source: /** @type {const} */ ('ema200h'), targetPrice: 56500, strandedAt: 10, updatedAt: 10 });
      const target = strandedBody('buy-2', 0.01, 110, { source: 'ema50d', targetPrice: 66400, strandedAt: 5, updatedAt: 5 });
      const merged = await rollUp(source, target);
      const { updatedAt, ...rest } = merged.recovery;
      assert.equal(typeof updatedAt, 'number');
      assert.deepEqual(rest, { source: 'ema50d', targetPrice: 66400, strandedAt: 5, reshapePending: true });
    });

    it('a roll-up into a manual target stays manual with no recovery', async () => {
      const source = strandedBody('buy-1', 0.01, 100, { source: /** @type {const} */ ('ema200h'), targetPrice: 56500, strandedAt: 10, updatedAt: 10 });
      const target = { ...body('buy-2', 0.01, 110), manualTpPct: 12 };
      const merged = await rollUp(source, target);
      assert.equal(merged.manualTpPct, 12);
      assert.equal('recovery' in merged, false);
    });

    it('a roll-up of working bodies adds no recovery state', async () => {
      const merged = await rollUp(body('buy-1', 0.01, 100), body('buy-2', 0.01, 110));
      assert.equal('recovery' in merged, false);
    });
  });

  it('extendBody marks a stranded body reshapePending and keeps its cap', async () => {
    const { api, positionState } = make();
    const grown = { ...body('buy-1', 0.01, 100), recovery: { source: /** @type {const} */ ('ema200h'), targetPrice: 56500, strandedAt: 10, updatedAt: 10 } };
    positionState.celestialBodies = [grown];
    const res = await api.extendBody(grown.id, { assetQty: 0.03, costBasis: 3, avgPrice: 100 }, 'buy-9');
    assert.equal(res.success, true);
    assert.equal(grown.recovery.reshapePending, true);
    assert.equal(grown.recovery.targetPrice, 56500);
  });

  it('previewLadder sizes against the current adapter, market state and price increment', async () => {
    const seen = [];
    const { api, live } = make({
      getAllocatedCapital: () => 100,
      buildLadderFromMarket: (...args) => {
        seen.push(args);
        return { levels: [{ price: 99, sizeUsdc: 50, assetQty: 0.5, distancePct: 1 }], lowerBound: 99, lowerBoundPct: 1, totalBudget: 50 };
      },
    });
    live.adapter = { getAccountBalance: async () => ({ available: '250' }) };
    live.marketState = { ...live.marketState, lastPrice: 123, ath: 400 };
    live.priceIncrement = 0.5;
    const res = await api.previewLadder();
    assert.equal(res.success, true);
    assert.deepEqual(seen, [[live.marketState, 247.52, 0.5, undefined, undefined]]); // 250 less fee headroom
    assert.equal(res.preview.currentPrice, 123);
    assert.equal(res.preview.ath, 400);
    assert.equal(res.preview.exchangeBalance, 250);
    assert.equal(res.preview.levelCount, 1);
  });

  it('previewLadder blames Max Deployed or the exchange balance, whichever is short (#3409)', async () => {
    const riskManager = { getState: () => ({ isDrawdownPaused: false }), checkCycleBuysLimit: () => ({ allowed: true }) };
    const capped = make({ getAllocatedCapital: () => 480, riskManager });
    capped.live.adapter = { getAccountBalance: async () => ({ available: '5000' }) };
    assert.deepEqual(await capped.api.previewLadder(), {
      success: false,
      message: 'Only $20.00 is left under Max Deployed ($500), below Base Size ($50). Raise Max Deployed or wait for a take-profit.',
    });
    assert.equal((await capped.api.rebuildLadder()).message,
      'Remaining budget ($20.00) below min order size ($50). Allocated $480.00 of $500 Max Deployed.');

    const broke = make({ riskManager });
    broke.live.adapter = { getAccountBalance: async () => ({ available: '20' }) };
    assert.equal((await broke.api.previewLadder()).message,
      'Exchange USD balance ($20.00) below min order ($50) after fee headroom. Budget shows $500.00 remaining but exchange only has $20.00 USD.');
    assert.equal((await broke.api.rebuildLadder()).message,
      'Exchange USD balance ($20.00) below min order size ($50) after fee headroom. Budget says $500.00 available but only $20.00 USD on exchange. Deposit more USD or lower Base Size.');
  });

  it('labels preview and rebuild refusals in the pair quote without rounding small BTC balances to zero (#3414)', async () => {
    const quoteFund = {
      pair: 'ETH-BTC', productId: 'ETH-BTC', baseCurrency: 'ETH', fundLabel: 'coinbase/ETH-BTC',
      config: { ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS, entryMode: 'ladder', maxUsdcDeployed: 0.01, baseSizeUsdc: 0.002 },
      riskManager: { getState: () => ({ isDrawdownPaused: false }), checkCycleBuysLimit: () => ({ allowed: true }) },
    };
    const capped = make({ ...quoteFund, getAllocatedCapital: () => 0.0087654321 });
    assert.deepEqual(await capped.api.previewLadder(), {
      success: false,
      message: 'Only 0.00123457 BTC is left under Max Deployed (0.01 BTC), below Base Size (0.002 BTC). Raise Max Deployed or wait for a take-profit.',
    });
    assert.deepEqual(await capped.api.rebuildLadder(), {
      success: false,
      message: 'Remaining budget (0.00123457 BTC) below min order size (0.002 BTC). Allocated 0.00876543 BTC of 0.01 BTC Max Deployed.',
    });

    const broke = make(quoteFund);
    broke.live.adapter = { getAccountBalance: async () => ({ available: '0.00001234' }) };
    assert.equal((await broke.api.previewLadder()).message,
      'Exchange BTC balance (0.00001234 BTC) below min order (0.002 BTC) after fee headroom. Budget shows 0.01 BTC remaining but exchange only has 0.00001234 BTC.');
    assert.equal((await broke.api.rebuildLadder()).message,
      'Exchange BTC balance (0.00001234 BTC) below min order size (0.002 BTC) after fee headroom. Budget says 0.01 BTC available but only 0.00001234 BTC on exchange. Deposit more BTC or lower Base Size.');

    broke.positionState.ladderActive = true;
    broke.live.adapter = { getAccountBalance: async () => ({ available: '0', total: '0.00001234' }) };
    assert.equal((await broke.api.rebuildLadder()).message,
      'Exchange BTC balance (0.00001234 BTC total, 0 BTC available) below min order size (0.002 BTC) after fee headroom. Deposit more BTC or lower Base Size.');

    const paced = make({ ...quoteFund, cashPacing: {
      ...require('../src/regime/aggressiveness-controller').NO_CASH_PACING,
      pacedLadderBudget: () => 0.00000001, getLevel: () => 'conservative',
    } });
    for (const action of [paced.api.previewLadder, paced.api.rebuildLadder]) {
      assert.equal((await action()).message,
        'Cash Pacing allows 0.00000001 BTC of the 0.01 BTC left at Conservative, below the 0.002 BTC base size. Raise the level or turn off Cash Pacing to build a ladder.');
    }

    broke.live.marketState.lastPrice = 0.00012345;
    for (const action of [broke.api.previewLadder, broke.api.rebuildLadder]) {
      assert.equal((await action(undefined, { floorPrice: 0.00012345 })).message,
        'Target price 0.00012345 BTC must be below the current price 0.00012345 BTC');
    }
  });

  it('passes a one-off target floor to preview and refuses one at or above the price', async () => {
    const buildLadderFromMarket = mock.fn(() => ({ levels: [] }));
    const { api, live } = make({ buildLadderFromMarket });
    live.adapter = { getAccountBalance: async () => ({ available: '250' }) };
    live.marketState = { ...live.marketState, lastPrice: 100 };
    const res = await api.previewLadder(undefined, { floorPrice: 80 });
    assert.equal(res.success, true);
    assert.equal(buildLadderFromMarket.mock.calls[0].arguments.at(4), 80);
    assert.equal(res.preview.floorPrice, 80);
    assert.equal(res.preview.floorSource, 'target');
    for (const action of [api.previewLadder, api.rebuildLadder]) {
      const refused = await action(undefined, { floorPrice: 100 });
      assert.equal(refused.success, false);
      assert.match(refused.message, /Target price \$100\.00 must be below the current price \$100\.00/);
    }
    assert.equal(buildLadderFromMarket.mock.calls.length, 1);
  });

  it('refuses to preview or rebuild an ATH-based ladder while the ATH is unknown, unless a target price is given (#3161)', async () => {
    const buildLadderFromMarket = mock.fn(() => ({ levels: [] }));
    const { api, live } = make({ buildLadderFromMarket });
    live.adapter = { getAccountBalance: async () => ({ available: '250' }) };
    live.marketState = { ...live.marketState, ath: 60, athLastUpdate: 0 }; // a failed page left a partial high
    for (const action of [api.previewLadder, api.rebuildLadder]) {
      const refused = await action();
      assert.equal(refused.success, false);
      assert.match(refused.message, /all-time high is not known yet/);
    }
    assert.equal(buildLadderFromMarket.mock.calls.length, 0);
    assert.equal((await api.previewLadder(undefined, { floorPrice: 80 })).success, true);
  });

  it('passes draft ladder settings to preview and refuses rebuild when live settings differ', async () => {
    const buildLadderFromMarket = mock.fn(() => ({ levels: [] }));
    const { api, live } = make({ buildLadderFromMarket });
    live.adapter = { getAccountBalance: async () => ({ available: '250' }) };
    const settings = { ladderSpacingMode: 'linear' };
    assert.equal((await api.previewLadder(settings)).success, true);
    assert.deepEqual(buildLadderFromMarket.mock.calls[0].arguments.at(3), settings);
    const rebuild = await api.rebuildLadder(settings);
    assert.equal(rebuild.success, false);
    assert.match(rebuild.message, /Live ladder settings changed/);
    assert.equal(buildLadderFromMarket.mock.calls.length, 1);
  });

  it('extendBody holds one in-flight slot per body until the TP is re-placed', async () => {
    const { promise: tpGate, resolve: releaseTp } = Promise.withResolvers();
    const { api, positionState } = make({ placeBodyTpWithRetry: () => tpGate });
    const grown = body('buy-1', 0.01, 100);
    positionState.celestialBodies = [grown];
    const totals = { assetQty: 0.03, costBasis: 3, avgPrice: 100 };
    assert.equal(api.isExtendInFlight(), false);
    const first = api.extendBody(grown.id, totals, 'buy-1');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(api.isExtendInFlight(), true);
    assert.deepEqual(await api.extendBody(grown.id, totals, 'buy-1'),
      { success: false, error: 'Extend already in progress for this body — retry once it settles' });
    releaseTp(true);
    assert.deepEqual(await first, { success: true, bodyId: grown.id, tier: grown.tier, tpPlaced: true });
    assert.equal(api.isExtendInFlight(), false);
    assert.equal(grown.assetQty, 0.03);
    // The same totals again are already recorded on the body: nothing is re-added.
    assert.equal((await api.extendBody(grown.id, totals, 'buy-1')).alreadyApplied, true);
    assert.equal(grown.assetQty, 0.03);
  });

});

describe('Body take-profit edits', () => {
  it('rejects invalid IDs and values before looking up a body', async () => {
    const { api, positionState } = make();
    Object.defineProperty(positionState, 'celestialBodies', {
      get: () => assert.fail('invalid input reached body lookup'),
    });

    for (const [edit, field] of /** @type {const} */ ([
      [api.setBodyTpPercent, 'tpPct'],
      [api.setBodyTpPrice, 'limitPrice'],
    ])) {
      for (const bodyId of [undefined, null, 123, {}, '   ']) {
        assert.deepEqual(await edit(bodyId, 120), { success: false, message: 'bodyId is required' });
      }
      for (const value of [NaN, Infinity, -Infinity, null, '12.5', 0, -1]) {
        assert.deepEqual(await edit('body-1', value), { success: false, message: `${field} must be a positive number` });
      }
    }
  });

  it('refuses a price edit on a stopped engine before looking up a body', async () => {
    const { api, live, positionState } = make();
    live.isRunning = false;
    Object.defineProperty(positionState, 'celestialBodies', {
      get: () => assert.fail('a stopped engine should skip body lookup'),
    });

    assert.deepEqual(await api.setBodyTpPrice('body-1', 120), { success: false, message: 'Engine not running' });
  });

  it('preserves absolute-price edits that imply an increase above the HTTP percentage cap', async () => {
    const { api, positionState } = make();
    const target = body('buy-1', 1, 100);
    positionState.celestialBodies = [target];

    const result = await api.setBodyTpPrice(target.id, 200);

    assert.equal(result.success, true);
    assert.equal(target.manualTpPct, 100);
  });

  it('restores a previous manual TP percentage and reports cleared state when replacement placement fails', async () => {
    const status = { cleared: true };
    const updates = [];
    const { api, calls, positionState } = make({
      cancelBodyTpForReplace: async (target) => {
        target.tpOrderId = null;
        target.tpPrice = 0;
        target.assetOnOrder = 0;
        return 'cancelled';
      },
      placeBodyTp: async () => false,
      getState: () => status,
      callbacks: { onStatusUpdate: (state) => updates.push(state) },
    });
    const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 102, assetOnOrder: 0.009, manualTpPct: 3 };
    positionState.celestialBodies = [target];

    const result = await api.setBodyTpPercent(target.id, 4);

    assert.equal(result.success, false);
    assert.equal(target.manualTpPct, 3);
    assert.equal(target.tpOrderId, null);
    assert.deepEqual(calls, ['saveLiveState']);
    assert.deepEqual(updates, [status]);
    assert.equal(result.status, status);
  });

  it('deletes a newly introduced manual TP percentage when replacement placement fails', async () => {
    const status = { cleared: true };
    const updates = [];
    const { api, calls, positionState } = make({
      cancelBodyTpForReplace: async (target) => {
        target.tpOrderId = null;
        target.tpPrice = 0;
        target.assetOnOrder = 0;
        return 'cancelled';
      },
      placeBodyTp: async () => false,
      getState: () => status,
      callbacks: { onStatusUpdate: (state) => updates.push(state) },
    });
    const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 102, assetOnOrder: 0.009 };
    positionState.celestialBodies = [target];

    const result = await api.setBodyTpPercent(target.id, 4);

    assert.equal(result.success, false);
    assert.equal(Object.hasOwn(target, 'manualTpPct'), false);
    assert.equal(target.tpOrderId, null);
    assert.deepEqual(calls, ['saveLiveState']);
    assert.deepEqual(updates, [status]);
    assert.equal(result.status, status);
  });

  const cancelClean = (seen = []) => async (target, context) => {
    seen.push(context);
    target.tpOrderId = null;
    target.tpPrice = 0;
    target.assetOnOrder = 0;
    return 'cancelled';
  };

  it('clearBodyManualTp removes the manual target, cancels with Back to auto, and re-places', async () => {
    const contexts = [];
    let placed = 0;
    const { api, positionState } = make({
      cancelBodyTpForReplace: cancelClean(contexts),
      placeBodyTp: async (target) => { placed++; target.tpPrice = 103; return true; },
    });
    const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 112, assetOnOrder: 0.009, manualTpPct: 12 };
    positionState.celestialBodies = [target];

    const result = await api.clearBodyManualTp(target.id);

    assert.equal(result.success, true);
    assert.equal('manualTpPct' in target, false);
    assert.deepEqual(contexts, ['Back to auto']);
    assert.equal(placed, 1);
  });

  it('clearBodyManualTp refuses a body without a manual target', async () => {
    const { api, positionState } = make({
      cancelBodyTpForReplace: async () => assert.fail('must not cancel'),
      placeBodyTp: async () => assert.fail('must not place'),
    });
    const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 102 };
    positionState.celestialBodies = [target];

    const result = await api.clearBodyManualTp(target.id);

    assert.equal(result.success, false);
    assert.match(result.message, /no manual target/);
  });

  it('clearBodyManualTp keeps the manual target when the re-place fails', async () => {
    const { api, positionState } = make({ cancelBodyTpForReplace: cancelClean(), placeBodyTp: async () => false });
    const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 112, assetOnOrder: 0.009, manualTpPct: 12 };
    positionState.celestialBodies = [target];

    const result = await api.clearBodyManualTp(target.id);

    assert.equal(result.success, false);
    assert.equal(target.manualTpPct, 12);
  });

  it('clearBodyManualTp leaves the TP alone when the cancel is refused', async () => {
    const { api, positionState } = make({
      cancelBodyTpForReplace: async () => 'unresolved',
      placeBodyTp: async () => assert.fail('must not place'),
    });
    const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 112, manualTpPct: 12 };
    positionState.celestialBodies = [target];

    const result = await api.clearBodyManualTp(target.id);

    assert.equal(result.success, false);
    assert.match(result.message, /cancel failed/);
    assert.equal(target.manualTpPct, 12);
  });

  for (const skip of /** @type {const} */ (['negative_pnl', 'dust'])) {
    it(`leaves the resting TP untouched when the new target would skip (${skip})`, async () => {
      const { api, positionState } = make({
        planBodyTp: () => ({ skip, tpPrice: 101 }),
        cancelBodyTpForReplace: async () => assert.fail('must not cancel'),
        placeBodyTp: async () => assert.fail('must not place'),
      });
      const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 112, assetOnOrder: 0.009, manualTpPct: 12 };
      positionState.celestialBodies = [target];
      const before = structuredClone(target);

      for (const res of [await api.setBodyTpPercent(target.id, 4), await api.clearBodyManualTp(target.id)]) {
        assert.equal(res.success, false);
        assert.match(res.message, skip === 'dust' ? /minimum order size/ : /no profitable TP/);
      }
      assert.deepEqual(target, before);
    });
  }

  it('setBodyTpPercent clears recovery', async () => {
    const { api, positionState } = make({ cancelBodyTpForReplace: cancelClean(), placeBodyTp: async () => true });
    const target = {
      ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 120, assetOnOrder: 0.009,
      recovery: { source: /** @type {const} */ ('ema20d'), targetPrice: 120, strandedAt: 1, updatedAt: 1 },
    };
    positionState.celestialBodies = [target];

    const result = await api.setBodyTpPercent(target.id, 4);

    assert.equal(result.success, true);
    assert.equal('recovery' in target, false);
  });

  it('setBodyTpPercent restores recovery when the placement fails', async () => {
    const { api, positionState } = make({ cancelBodyTpForReplace: cancelClean(), placeBodyTp: async () => false });
    const recovery = { source: /** @type {const} */ ('ema20d'), targetPrice: 120, strandedAt: 1, updatedAt: 1 };
    const target = { ...body('buy-1', 0.01, 100), tpOrderId: 'tp-1', tpPrice: 120, assetOnOrder: 0.009, recovery: { ...recovery } };
    positionState.celestialBodies = [target];

    const result = await api.setBodyTpPercent(target.id, 4);

    assert.equal(result.success, false);
    assert.deepEqual(target.recovery, recovery);
    assert.equal('manualTpPct' in target, false);
  });
});

describe('Body split', () => {
  // Four buys of 0.01 at 120, 90, 110, 100 (filled in that order) under one TP.
  const fourBuyBody = () => {
    const b = body('buy-a', 0.01, 120);
    /** @type {Array<[string, number]>} */
    const buys = [['buy-b', 90], ['buy-c', 110], ['buy-d', 100]];
    for (const [id, price] of buys) {
      celestialHierarchy.mergeIntoBody(b, { assetQty: 0.01, costBasis: 0.01 * price, avgPrice: price }, 500, id);
    }
    return Object.assign(b, { tpOrderId: 'tp-1', tpPrice: 107.1, assetOnOrder: 0.036 });
  };
  const splitHarness = (overrides = {}) => {
    const annotated = [];
    const placed = [];
    const h = make({
      fillLedger: {
        annotateFillsByOrderId: (/** @type {string} */ id, /** @type {any} */ a) => { annotated.push([id, a.bodyId]); },
        persist() {},
        getBuyOrderConsumption: () => null,
      },
      placeBodyTpWithRetry: async (/** @type {any} */ b) => { placed.push({ id: b.id, manualTpPct: b.manualTpPct }); b.tpOrderId = `tp-${b.id}`; return true; },
      ...overrides,
    });
    h.live.orderExecutor = { cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0 }) };
    return { ...h, annotated, placed };
  };

  it('previews every split point with the buys cheapest first and the suggested points', async () => {
    const { api, positionState } = splitHarness();
    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    const res = await api.previewBodySplit(target.id);
    assert.equal(res.success, true);
    assert.deepEqual(res.units.map((/** @type {any} */ u) => u.orderId), ['buy-b', 'buy-d', 'buy-c', 'buy-a']);
    assert.deepEqual(res.suggestions, { count: 2, value: 2, price: 2 });
    assert.equal(res.cuts.length, 3);
    const half = res.cuts[1];
    assert.equal(half.error, null);
    assert.equal(half.moved.buyCount, 2);
    assert.equal(half.moved.costBasis, 1.9);
    assert.equal(half.kept.costBasis, 2.3);
    assert.equal(half.moved.tp.tpPrice, 96.9);
  });

  it('keeps the preview of a body with hundreds of buys far below the IPC frame limit', async () => {
    const { api, positionState } = splitHarness();
    const target = body('00000000-0000-4000-8000-000000000000', 0.01, 100);
    for (let i = 1; i < 800; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      celestialHierarchy.mergeIntoBody(target, { assetQty: 0.01, costBasis: 0.01 * (100 + i / 100), avgPrice: 100 + i / 100 }, 500, id);
    }
    positionState.celestialBodies = [target];
    const res = await api.previewBodySplit(target.id);
    assert.equal(res.success, true, res.message);
    assert.equal(res.cuts.length, 799);
    assert.equal(res.cuts[399].moved.buyCount, 400);
    assert.equal('orderIds' in res.cuts[399].moved, false);
    assert.ok(JSON.stringify(res).length < 1024 * 1024, `preview is ${JSON.stringify(res).length} bytes`);
  });

  it('prices both halves with their own buys and refuses an unprofitable half before cancelling the TP', async () => {
    const seen = [];
    const { api, positionState, live } = splitHarness({
      planBodyTp: (/** @type {any} */ b) => {
        seen.push({ sourceOrderIds: b.sourceOrderIds, tranches: b.buyOrders.map((/** @type {any} */ e) => e.orderId) });
        return b.sourceOrderIds.includes('buy-b')
          ? { skip: 'negative_pnl', tpPrice: 91 }
          : { tpPrice: 120, finalTpPct: 2, sellQty: 0.01, holdbackQty: 0.001 };
      },
    });
    live.orderExecutor = { cancelBodyTpOrder: async () => assert.fail('must not cancel') };
    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    const before = structuredClone(target);

    const res = await api.splitBody(target.id, { movedOrderIds: ['buy-b', 'buy-d'] });

    assert.equal(res.success, false);
    assert.match(res.message, /cheaper half has no profitable TP/);
    assert.deepEqual(seen, [
      { sourceOrderIds: ['buy-b', 'buy-d'], tranches: ['buy-b', 'buy-d'] },
      { sourceOrderIds: ['buy-a', 'buy-c'], tranches: ['buy-a', 'buy-c'] },
    ]);
    assert.deepEqual(target, before);
  });

  it('moves the chosen cheaper buys to a new body and pins both TPs at their automatic targets', async () => {
    const { api, positionState, annotated, placed, calls } = splitHarness();
    const target = fourBuyBody();
    target.manualTpPct = 7;
    positionState.celestialBodies = [target];
    const res = await api.splitBody(target.id, { movedOrderIds: ['buy-b', 'buy-d'] });
    assert.equal(res.success, true, res.message);
    assert.equal(calls[0], 'withMergeLock');
    assert.equal(positionState.celestialBodies.length, 2);
    const created = positionState.celestialBodies.find((/** @type {any} */ b) => b.id !== target.id);
    assert.deepEqual(created.buyOrders.map((/** @type {any} */ e) => e.orderId), ['buy-b', 'buy-d']);
    assert.deepEqual(target.buyOrders.map((/** @type {any} */ e) => e.orderId), ['buy-a', 'buy-c']);
    assert.equal(created.assetQty + target.assetQty, 0.04);
    assert.equal(Math.round((created.costBasis + target.costBasis) * 100) / 100, 4.2);
    assert.equal(created.avgPrice, 95);
    assert.equal(Math.round(target.avgPrice * 100) / 100, 115);
    assert.deepEqual(annotated.sort(), [['buy-b', created.id], ['buy-d', created.id]]);
    assert.deepEqual(placed, [{ id: created.id, manualTpPct: 2 }, { id: target.id, manualTpPct: 2 }]);
    assert.equal(positionState.totalAsset, 0.04);
  });

  it('keeps the split but reports a half whose sell failed both attempts as pending', async () => {
    const { api, positionState, placed } = splitHarness({
      // The kept half places; the new (cheaper) half fails both attempts and has no TP order.
      placeBodyTpWithRetry: async (/** @type {any} */ b) => {
        placed.push({ id: b.id, manualTpPct: b.manualTpPct });
        if (b.buyOrders.some((/** @type {any} */ e) => e.orderId === 'buy-b')) return false;
        b.tpOrderId = `tp-${b.id}`;
        return true;
      },
    });
    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    const res = await api.splitBody(target.id, { movedOrderIds: ['buy-b', 'buy-d'] });
    assert.equal(res.success, true, res.message);
    assert.equal(res.tpPending, true);
    assert.equal(positionState.celestialBodies.length, 2);
    const created = positionState.celestialBodies.find((/** @type {any} */ b) => b.id !== target.id);
    assert.equal(created.tpOrderId, null);
    const [movedSummary, keptSummary] = res.bodies;
    assert.equal(movedSummary.tpPlaced, false);
    assert.equal(movedSummary.tpPrice, 0);
    assert.equal(keptSummary.tpPlaced, true);
    assert.match(res.message, /sell pending reconciliation/);
    assert.match(res.message, /kept \(sell at /);
  });

  it('says the original TP is pending when an aborted split cannot re-place it', async () => {
    const { api, positionState, live } = splitHarness({ placeBodyTpWithRetry: async () => false });
    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    // A fill during the cancel leaves the body with the moved buy gone.
    live.orderExecutor = {
      cancelBodyTpOrder: async () => {
        target.buyOrders = target.buyOrders.filter((/** @type {any} */ e) => e.orderId !== 'buy-b');
        return { cancelled: true, filled: false, filledSize: 0 };
      },
    };
    const res = await api.splitBody(target.id, { movedOrderIds: ['buy-b'] });
    assert.equal(res.success, false);
    assert.match(res.message, /Split aborted/);
    assert.match(res.message, /could not be re-placed and is pending reconciliation/);
    assert.doesNotMatch(res.message, /was re-placed/);
    assert.equal(positionState.celestialBodies.length, 1);
  });

  it('refuses a TP backed by a single buy, an unknown buy, and a body at the body limit', async () => {
    const { api, positionState } = splitHarness();
    const single = body('buy-1', 0.01, 100);
    positionState.celestialBodies = [single];
    assert.match((await api.previewBodySplit(single.id)).message, /single buy/);

    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    assert.match((await api.splitBody(target.id, { movedOrderIds: ['nope'] })).message, /no longer part of this TP/);
    assert.match((await api.splitBody(target.id, { movedOrderIds: ['buy-a', 'buy-b', 'buy-c', 'buy-d'] })).message, /at least one buy/);

    positionState.celestialBodies = [target, ...Array.from({ length: 9 }, (_, i) => body(`x-${i}`, 0.01, 100))];
    assert.match((await api.splitBody(target.id, { movedOrderIds: ['buy-b'] })).message, /10-body limit/);
  });

  it('refuses a partially filled TP before cancelling it', async () => {
    const { api, positionState, live } = splitHarness();
    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    live.adapter = { getOrder: async () => ({ filledSize: 0.002 }) };
    live.orderExecutor = {};
    const res = await api.splitBody(target.id, { movedOrderIds: ['buy-b'] });
    assert.match(res.message, /partially filled TP/);
    assert.equal(positionState.celestialBodies.length, 1);
  });

  it('leaves the original TP on the normal fill path if cancellation throws', async () => {
    const pendingMergeTpOrders = new Map();
    const { api, positionState, live } = splitHarness({ pendingMergeTpOrders });
    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    live.orderExecutor = { cancelBodyTpOrder: async () => { throw new Error('cancel unavailable'); } };

    await assert.rejects(api.splitBody(target.id, { movedOrderIds: ['buy-b'] }), /cancel unavailable/);
    assert.equal(pendingMergeTpOrders.has('tp-1'), false);
    assert.equal(target.tpOrderId, 'tp-1');
    assert.equal(target.buyOrders.length, 4);
  });

  for (const [name, cancelResult] of /** @type {const} */ ([
    ['has already filled', { cancelled: false, filled: true, filledSize: 0.036 }],
    ['could not be cancelled', { cancelled: false, filled: false, filledSize: 0 }],
  ])) {
    it(`places no new sell when the old TP ${name}`, async () => {
      const pendingMergeTpOrders = new Map();
      const { api, positionState, live, placed } = splitHarness({ pendingMergeTpOrders });
      const target = fourBuyBody();
      positionState.celestialBodies = [target];
      const before = structuredClone(target);
      live.orderExecutor = { cancelBodyTpOrder: async () => cancelResult };

      const res = await api.splitBody(target.id, { movedOrderIds: ['buy-b'] });

      assert.equal(res.success, false);
      assert.match(res.message, /split aborted/);
      assert.deepEqual(placed, []);
      assert.deepEqual(positionState.celestialBodies, [before]);
      assert.equal(pendingMergeTpOrders.size, 0);
    });
  }

  it('books a sale reported by the cancel and leaves the body whole', async () => {
    const booked = [];
    const pendingMergeTpOrders = new Map();
    const { api, positionState, live } = splitHarness({
      pendingMergeTpOrders,
      bookTpCancelExecution: async (/** @type {any[]} */ ...args) => {
        assert.equal(pendingMergeTpOrders.has(args[1]), false);
        assert.deepEqual(args[4], { nested: true });
        booked.push([args[0].id, args[1]]);
        return 'booked';
      },
    });
    const target = fourBuyBody();
    positionState.celestialBodies = [target];
    live.orderExecutor = { cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0.01, filledValue: 1.07 }) };
    const res = await api.splitBody(target.id, { movedOrderIds: ['buy-b'] });
    assert.equal(res.success, false);
    assert.match(res.message, /filled during cancel/);
    assert.deepEqual(booked, [[target.id, 'tp-1']]);
    assert.equal(positionState.celestialBodies.length, 1);
    assert.equal(target.buyOrders.length, 4);
  });
});

describe('TP edits, splits and extends wait for an unbooked TP sale (#3808)', () => {
  for (const [label, marker] of /** @type {const} */ ([
    ['a known TP fill', 'knownTpFilled'],
    ['a pending TP execution', 'pendingTpCancelExecution'],
  ])) {
    it(`refuses every replacing action on a body with ${label}`, async () => {
      const { api, positionState, live } = make({
        cancelBodyTpForReplace: async () => assert.fail('must not cancel'),
        placeBodyTp: async () => assert.fail('must not place'),
      });
      const target = body('buy-a', 0.01, 120);
      celestialHierarchy.mergeIntoBody(target, { assetQty: 0.01, costBasis: 0.9, avgPrice: 90 }, 500, 'buy-b');
      Object.assign(target, {
        tpOrderId: 'tp-1', tpPrice: 107.1, assetOnOrder: 0.018, manualTpPct: 3,
        [marker]: { orderId: 'tp-1', filledSize: 0.004 },
      });
      positionState.celestialBodies = [target];
      live.orderExecutor = { cancelBodyTpOrder: async () => assert.fail('must not cancel') };
      const before = structuredClone(target);

      for (const res of [
        await api.setBodyTpPercent(target.id, 4),
        await api.setBodyTpPrice(target.id, 130),
        await api.clearBodyManualTp(target.id),
        await api.splitBody(target.id, { movedOrderIds: ['buy-b'] }),
      ]) {
        assert.equal(res.success, false);
        assert.match(res.message, /pending reconciliation/);
      }
      const extended = await api.extendBody(target.id, { assetQty: 0.03, costBasis: 3, avgPrice: 100 }, 'buy-9');
      assert.equal(extended.success, false);
      assert.match(extended.error, /pending reconciliation/);
      assert.deepEqual(target, before);
    });
  }
});
