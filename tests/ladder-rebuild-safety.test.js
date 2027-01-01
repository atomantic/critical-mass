// @ts-check
//
// Issue #2812:
// 1. rebuildLadderLocked() must not deadlock when resting ladder rungs hold
//    100% of exchange quote balance, and must always re-read post-cancel quote
//    without clamping down to the pre-cancel available snapshot.
// 2. rebuildLadderLocked() must enforce maxCycleBuys, maxAssetExposure,
//    maxOpenOrders, and allowsMacroEntries() identically to evaluateLadderEntry()
//    through the shared planAdmittedLadder() helper.
// 3. rebuildLadderLocked(), cancelLadderLocked(), resetCycleLocked(), and
//    abandonLadderPlacedAcrossReset() must sync positionState.pendingLadderOrders
//    from orderExecutor.getPendingLadderOrders() when cancelAllLadderOrders()
//    leaves remainingTracked > 0, persisting retained rungs and never placing a
//    replacement ladder on top of live uncancelled rungs.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
require('./virtual-clock').skipRealDelays();
const isolated = createIsolatedDataDir('cm-ladder-rebuild-safety');

const configUtils = require('../src/config/config-utils');
const origUpdateConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { createDryRunExecutor } = require('../src/engine/dry-run-executor');
const { loadRegimeState } = require('../src/regime/regime-state-store');

const engines = [];
const executors = [];
let seq = 0;
const nextPair = (tag) => `__test2812_${tag}_${++seq}__`;

after(() => {
  for (const exec of executors) exec.clearTimers();
  for (const eng of engines) eng._test.clearTimers();
  configUtils.updateRegimeConfig = origUpdateConfig;
  isolated.cleanup();
});

const makeEngine = ({
  tag = 'eng',
  configPatch = {},
  adapter = {},
  executor = null,
  macroMult = null,
  dryRun = false,
} = {}) => {
  const pair = nextPair(tag);
  const eng = createRegimeEngine('coinbase', pair, { dryRun, productId: 'BTC-USDC' }, {});
  engines.push(eng);
  Object.assign(eng._getConfig(), {
    entryMode: 'ladder',
    ladderAutoSwitch: false,
    cashPacingEnabled: false,
    maxUsdcDeployed: 1000,
    depositedCapital: 1000,
    baseSizeUsdc: 50,
    minOrderSizeUsdc: 5,
    maxCycleBuys: 20,
    maxAssetExposure: 0,
    maxOpenOrders: 50,
    cycleResetHours: 0,
    ladderSizeMode: 'fibonacci',
    ladderMaxAthDropPct: 80,
    ...configPatch,
  });
  Object.assign(eng._getMarketState(), {
    lastPrice: 100,
    bid: 99.99,
    ask: 100.01,
    atr1m: 0.5,
    volBaseline: 0.01,
    realizedVol: 0.01,
    ath: 120,
    athLastUpdate: Date.now(),
  });
  Object.assign(eng._test.getHealth(), { mode: 'ACTIVE', reason: null });
  if (macroMult) {
    eng._test.setMacroRegime({
      getState: () => ({}),
      getMultipliers: () => (typeof macroMult === 'function' ? macroMult() : macroMult),
    });
  }
  const fullAdapter = {
    getAccountBalance: async () => ({ available: 1000, hold: 0, total: 1000 }),
    getOrder: async (orderId) => ({ orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
    cancelOrder: async () => ({ success: true }),
    placeLimitBuy: async () => ({ success: true, orderId: `buy-${++seq}` }),
    getOrderFills: async () => [],
    getProductIncrements: async () => null,
    loadCredentials: () => ({}),
    ...adapter,
  };
  eng._test.setAdapter(fullAdapter);
  if (executor) {
    eng._test.setOrderExecutor(executor);
  }
  eng._test.setRunning(true);
  eng.getFillLedger().startNewCycle();
  return { eng, pair, adapter: fullAdapter };
};

const attachRealExecutor = (eng, pair, adapter) => {
  const exec = createOrderExecutor('coinbase', eng._getConfig(), adapter, 'BTC-USDC', {
    getRecordedSizeForOrder: (id) => eng.getFillLedger().getRecordedSizeForOrder(id),
    onFillDetected: (orderId, status) => eng._test.handlePolledFill(orderId, status),
    onEntryCancelled: (orderId, info) => eng._test.handleEntryCancelled(orderId, info),
  }, pair);
  executors.push(exec);
  eng._test.setOrderExecutor(exec);
  return exec;
};

const seedRestingRungs = (eng, exec, rungs) => {
  const pos = eng._getPositionState();
  pos.ladderActive = true;
  pos.ladderPlacedAt = Date.now() - 5000;
  pos.ladderLowerBound = Math.min(...rungs.map((r) => r.price));
  pos.pendingLadderOrders = rungs.map((r) => ({ ...r }));
  for (const r of rungs) {
    exec.restorePendingOrder(r.orderId, {
      type: 'ladder_entry',
      price: r.price,
      size: r.assetQty,
      sizeUsdc: r.sizeUsdc,
      ladderIndex: r.ladderIndex,
      placedAt: r.placedAt || Date.now() - 5000,
    });
  }
};

describe('rebuildLadderLocked — pre-cancel balance deadlock & post-cancel quote (#2812)', () => {
  it('succeeds when resting rungs hold 100% of exchange quote balance (available=0, hold=1000)', async () => {
    let heldQuote = 1000;
    let availableQuote = 0;
    const placedBuys = [];
    const cancelledIds = [];

    const { eng, pair, adapter } = makeEngine({
      tag: 'held100',
      adapter: {
        getAccountBalance: async () => ({ available: availableQuote, hold: heldQuote, total: availableQuote + heldQuote }),
        cancelOrder: async (orderId) => {
          cancelledIds.push(orderId);
          // Exchange releases held quote back into available as orders cancel
          heldQuote = Math.max(0, heldQuote - 500);
          availableQuote += 500;
          return { success: true };
        },
        getOrder: async (orderId) => ({
          orderId,
          status: cancelledIds.includes(orderId) ? 'CANCELLED' : 'OPEN',
          filledSize: 0,
          side: 'BUY',
        }),
        placeLimitBuy: async (_product, size, price) => {
          const orderId = `rebuilt-${placedBuys.length}`;
          placedBuys.push({ orderId, size, price, notional: size * price });
          return { success: true, orderId };
        },
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [
      { orderId: 'old-0', price: 95, assetQty: 5.26, sizeUsdc: 500, ladderIndex: 0 },
      { orderId: 'old-1', price: 85, assetQty: 5.88, sizeUsdc: 500, ladderIndex: 1 },
    ]);

    const res = await eng.rebuildLadder();
    assert.equal(res.success, true, res.message);
    assert.deepEqual(cancelledIds.sort(), ['old-0', 'old-1']);
    assert.ok(placedBuys.length > 0, 'replacement ladder was placed');
    const totalPlaced = placedBuys.reduce((s, o) => s + o.notional, 0);
    assert.ok(totalPlaced > 900 && totalPlaced <= 1000 + 1, `expected ~$1000 deployed from released quote, got $${totalPlaced.toFixed(2)}`);
    assert.equal(eng._getPositionState().ladderActive, true);
    assert.deepEqual(
      eng._getPositionState().pendingLadderOrders.map((o) => o.orderId),
      placedBuys.map((o) => o.orderId),
    );
  });

  it('succeeds when adapter only reports { available: 0 } pre-cancel and { available: 1000 } post-cancel', async () => {
    let calls = 0;
    const placed = [];
    const { eng } = makeEngine({
      tag: 'minimal_bal',
      adapter: {
        getAccountBalance: async () => ({ available: String(++calls === 1 ? 0 : 1000) }),
      },
      executor: {
        getPendingCounts: () => ({ total: 0, entries: 0, ladderEntries: 0, bodies: 0 }),
        getPendingLadderOrders: () => [],
        cancelAllLadderOrders: async () => ({ cancelled: 2, remainingTracked: 0, partialFills: 0, partialFillOrderIds: [], partialFillsCost: 0, unbookedFills: [] }),
        placeLadderOrders: async (levels, options) => {
          placed.push(...levels);
          const orders = levels.map((l, i) => ({ orderId: `new-${i}`, ...l, ladderIndex: l.index, placedAt: Date.now() }));
          for (const rung of orders) options?.onAccepted?.(rung);
          return { orders, failedCount: 0 };
        },
      },
    });
    eng._getPositionState().ladderActive = true;

    const res = await eng.rebuildLadder();
    assert.equal(res.success, true, res.message);
    assert.equal(calls, 2, 're-read balance after cancel');
    const total = placed.reduce((s, l) => s + l.sizeUsdc, 0);
    assert.ok(total > 950 && total <= 1000 + 1e-6, `expected full post-cancel $1000, got $${total.toFixed(2)}`);
  });

  it('refuses before cancelling if maxUsdcDeployed - allocatedCapital < baseSizeUsdc', async () => {
    let cancelCalls = 0;
    const { eng } = makeEngine({
      tag: 'cap_exhausted',
      configPatch: { maxUsdcDeployed: 1000, baseSizeUsdc: 50 },
      executor: {
        getPendingCounts: () => ({ total: 2, entries: 0, ladderEntries: 2, bodies: 0 }),
        getPendingLadderOrders: () => [{ orderId: 'old-0', price: 95, size: 1, sizeUsdc: 95, ladderIndex: 0 }],
        cancelAllLadderOrders: async () => {
          cancelCalls++;
          return { cancelled: 1, remainingTracked: 0 };
        },
        placeLadderOrders: async () => assert.fail('must not place'),
      },
    });
    const pos = eng._getPositionState();
    pos.ladderActive = true;
    pos.totalCostBasis = 980;
    pos.pendingLadderOrders = [{ orderId: 'old-0', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 0 }];

    const res = await eng.rebuildLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /below min order size/);
    assert.equal(cancelCalls, 0, 'existing ladder must not be cancelled when deployed cap is already exhausted');
    assert.equal(pos.ladderActive, true);
  });

  it('keeps the resting ladder when the price crosses its replacement target during the balance read', async () => {
    const { promise: balance, resolve: resolveBalance } = Promise.withResolvers();
    /** @type {ReturnType<typeof Promise.withResolvers<void>>} */
    const { promise: readStarted, resolve: signalRead } = Promise.withResolvers();
    const { eng, pair, adapter } = makeEngine({
      adapter: {
        getAccountBalance: () => {
          signalRead();
          return balance;
        },
        cancelOrder: async () => assert.fail('must preserve resting rungs'),
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [{ orderId: 'old-0', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 0 }]);

    const rebuilding = eng.rebuildLadder(undefined, { floorPrice: 98 });
    await readStarted;
    eng._getMarketState().lastPrice = 97;
    resolveBalance({ available: 900, hold: 100, total: 1000 });

    const result = await rebuilding;
    assert.equal(result.success, false);
    assert.match(result.message, /must be below the current price/);
    assert.equal(exec.getPendingLadderOrders()[0].orderId, 'old-0');
  });

  it('keeps the resting ladder when the replacement target leaves no valid rungs', async () => {
    const { eng, pair, adapter } = makeEngine({
      adapter: { cancelOrder: async () => assert.fail('must preserve resting rungs') },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [{ orderId: 'old-0', price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 0 }]);

    const result = await eng.rebuildLadder(undefined, { floorPrice: 99.99 });
    assert.equal(result.success, false);
    assert.match(result.message, /Target price leaves no valid ladder levels/);
    assert.equal(exec.getPendingLadderOrders()[0].orderId, 'old-0');
  });

  it('refuses before cancelling if exchange explicitly reports total=0, available=0, hold=0', async () => {
    let cancelCalls = 0;
    const { eng } = makeEngine({
      tag: 'total_zero',
      adapter: {
        getAccountBalance: async () => ({ available: 0, hold: 0, total: 0 }),
      },
      executor: {
        getPendingCounts: () => ({ total: 1, entries: 0, ladderEntries: 1, bodies: 0 }),
        getPendingLadderOrders: () => [{ orderId: 'old-0', price: 95, size: 1, sizeUsdc: 95, ladderIndex: 0 }],
        cancelAllLadderOrders: async () => {
          cancelCalls++;
          return { cancelled: 1, remainingTracked: 0 };
        },
      },
    });
    eng._getPositionState().ladderActive = true;

    const res = await eng.rebuildLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /below min order size/);
    assert.equal(cancelCalls, 0);
  });

  it('aborts safely and persists cleared state when post-cancel balance fetch fails after 100%-held cancel', async () => {
    let calls = 0;
    let placeCalls = 0;
    const { eng, pair } = makeEngine({
      tag: 'post_bal_fail',
      adapter: {
        getAccountBalance: async () => {
          if (++calls === 1) return { available: 0, hold: 1000, total: 1000 };
          throw new Error('exchange timeout');
        },
      },
      executor: {
        getPendingCounts: () => ({ total: 0, entries: 0, ladderEntries: 0, bodies: 0 }),
        getPendingLadderOrders: () => [],
        cancelAllLadderOrders: async () => ({ cancelled: 2, remainingTracked: 0, partialFills: 0, partialFillOrderIds: [], partialFillsCost: 0, unbookedFills: [] }),
        placeLadderOrders: async () => {
          placeCalls++;
          return { orders: [], failedCount: 0 };
        },
      },
    });
    const pos = eng._getPositionState();
    pos.ladderActive = true;
    pos.pendingLadderOrders = [{ orderId: 'old-0', price: 95, assetQty: 5, sizeUsdc: 500, ladderIndex: 0 }];

    const res = await eng.rebuildLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /post-cancel account balance/i);
    assert.equal(placeCalls, 0);
    assert.equal(pos.ladderActive, false);
    assert.deepEqual(pos.pendingLadderOrders, []);
    const persisted = loadRegimeState('coinbase', pair);
    assert.equal(persisted?.position?.ladderActive, false);
    assert.deepEqual(persisted?.position?.pendingLadderOrders, []);
  });
});

describe('rebuildLadderLocked — risk-cap enforcement parity with evaluateLadderEntry (#2812)', () => {
  const makeCapEngine = ({ configPatch = {}, macroMult = null, pendingTotal = 0 } = {}) => {
    const placed = [];
    let cancelCalls = 0;
    const ctx = makeEngine({
      tag: 'caps',
      configPatch,
      macroMult,
      executor: {
        getPendingCounts: () => ({ total: pendingTotal, entries: 0, ladderEntries: 0, bodies: pendingTotal }),
        getPendingLadderOrders: () => [],
        cancelAllLadderOrders: async () => {
          cancelCalls++;
          return { cancelled: 1, remainingTracked: 0, partialFills: 0, partialFillOrderIds: [], partialFillsCost: 0, unbookedFills: [] };
        },
        placeLadderOrders: async (levels, options) => {
          placed.push(levels);
          const orders = levels.map((l, i) => ({ orderId: `r-${placed.length}-${i}`, ...l, ladderIndex: l.index, placedAt: Date.now() }));
          for (const rung of orders) options?.onAccepted?.(rung);
          return { orders, failedCount: 0 };
        },
      },
    });
    return { ...ctx, placed, getCancelCalls: () => cancelCalls, setPendingTotal: (total) => { pendingTotal = total; } };
  };

  it('preflights order slots for the one-off target instead of the ATH ladder', async () => {
    const { eng, placed, getCancelCalls } = makeCapEngine({ configPatch: { maxOpenOrders: 2 } });
    eng._getPositionState().ladderActive = true;

    const result = await eng.rebuildLadder(undefined, { floorPrice: 99.66 });
    assert.equal(result.success, true, result.message);
    assert.equal(getCancelCalls(), 1);
    assert.equal(placed[0].length, 1);
    assert.ok(placed[0][0].price >= 99.66);
  });

  it('enforces maxCycleBuys: refuses before cancelling when at limit, and trims identically to evaluateLadderEntry when below limit', async () => {
    // At limit -> refused before cancel
    const blocked = makeCapEngine({ configPatch: { maxCycleBuys: 3 } });
    blocked.eng._getPositionState().cycleBuys = 3;
    blocked.eng._getPositionState().ladderActive = true;
    const blockedRes = await blocked.eng.rebuildLadder();
    assert.equal(blockedRes.success, false);
    assert.match(blockedRes.message, /Cycle buys limit reached/);
    assert.equal(blocked.getCancelCalls(), 0, 'must not cancel resting ladder when cycleBuys is already at limit');
    assert.equal(blocked.placed.length, 0);

    // Partially used (2 of 4 -> 2 rungs allowed): compare evaluateLadderEntry vs rebuildLadder
    const autoCtx = makeCapEngine({ configPatch: { maxCycleBuys: 4 } });
    autoCtx.eng._getPositionState().cycleBuys = 2;
    await autoCtx.eng._test.evaluateLadderEntry();

    const rebuildCtx = makeCapEngine({ configPatch: { maxCycleBuys: 4 } });
    rebuildCtx.eng._getPositionState().cycleBuys = 2;
    const rebuildRes = await rebuildCtx.eng.rebuildLadder();
    assert.equal(rebuildRes.success, true, rebuildRes.message);

    assert.equal(autoCtx.placed.length, 1);
    assert.equal(rebuildCtx.placed.length, 1);
    assert.equal(rebuildCtx.placed[0].length, 2);
    assert.deepEqual(rebuildCtx.placed[0], autoCtx.placed[0], 'rebuild and automatic entry produce identical trimmed rungs');
  });

  it('enforces maxAssetExposure: trims identically to evaluateLadderEntry and refuses when cap blocks all rungs', async () => {
    // Partial room: at price ~$100 and budget $1000, top rungs are ~0.5+ BTC each; cap at 2.0 with 0.5 held -> <= 1.5 BTC new
    const autoCtx = makeCapEngine({ configPatch: { maxAssetExposure: 2.0 } });
    autoCtx.eng._getPositionState().totalAsset = 0.5;
    await autoCtx.eng._test.evaluateLadderEntry();

    const rebuildCtx = makeCapEngine({ configPatch: { maxAssetExposure: 2.0 } });
    rebuildCtx.eng._getPositionState().totalAsset = 0.5;
    const res = await rebuildCtx.eng.rebuildLadder();
    assert.equal(res.success, true, res.message);

    assert.equal(autoCtx.placed.length, 1);
    assert.equal(rebuildCtx.placed.length, 1);
    assert.deepEqual(rebuildCtx.placed[0], autoCtx.placed[0]);
    const addedAsset = rebuildCtx.placed[0].reduce((s, l) => s + l.assetQty, 0);
    assert.ok(0.5 + addedAsset <= 2.0 + 1e-9, `totalAsset + ladder (${0.5 + addedAsset}) must not exceed maxAssetExposure 2.0`);

    // Already at cap -> refused before cancelling
    const fullCtx = makeCapEngine({ configPatch: { maxAssetExposure: 2.0 } });
    fullCtx.eng._getPositionState().totalAsset = 2.0;
    fullCtx.eng._getPositionState().ladderActive = true;
    const fullRes = await fullCtx.eng.rebuildLadder();
    assert.equal(fullRes.success, false);
    assert.match(fullRes.message, /Asset exposure cap reached/);
    assert.equal(fullCtx.getCancelCalls(), 0);
    assert.equal(fullCtx.placed.length, 0);

    // First rung breaches cap even though minOrderSizeUsdc/lastPrice would fit -> refused before cancelling
    const tightCtx = makeCapEngine({ configPatch: { maxAssetExposure: 0.4, baseSizeUsdc: 50, minOrderSizeUsdc: 5 } });
    tightCtx.eng._getPositionState().totalAsset = 0;
    tightCtx.eng._getPositionState().ladderActive = true;
    const tightRes = await tightCtx.eng.rebuildLadder();
    assert.equal(tightRes.success, false);
    assert.match(tightRes.message, /Asset exposure cap reached/);
    assert.equal(tightCtx.getCancelCalls(), 0, 'refuses before cancelling when previewed first rung cannot fit maxAssetExposure');
    assert.equal(tightCtx.placed.length, 0);
  });

  it('enforces maxOpenOrders identically to evaluateLadderEntry and refuses before cancel when previewed ladder exceeds open order slots', async () => {
    // Budget $1000 produces multiple rungs; maxOpenOrders=3 with 2 already open cannot fit >=2 rungs + 1 TP slot
    const autoCtx = makeCapEngine({ configPatch: { maxOpenOrders: 3 }, pendingTotal: 2 });
    await autoCtx.eng._test.evaluateLadderEntry();
    assert.equal(autoCtx.placed.length, 0, 'evaluateLadderEntry rejects when open orders exceed maxOpenOrders');

    const rebuildCtx = makeCapEngine({ configPatch: { maxOpenOrders: 3 }, pendingTotal: 2 });
    const res = await rebuildCtx.eng.rebuildLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /Insufficient order slots/);
    assert.equal(rebuildCtx.placed.length, 0, 'rebuildLadder rejects identically when open orders exceed maxOpenOrders');

    // Non-ladder orders leave >= 2 slots (2 + 2 <= 5) yet fewer than previewed ladder + TP -> refused BEFORE cancelling
    const preCancelSlotCtx = makeCapEngine({ configPatch: { maxOpenOrders: 5 }, pendingTotal: 2 });
    preCancelSlotCtx.eng._getPositionState().ladderActive = true;
    const preSlotRes = await preCancelSlotCtx.eng.rebuildLadder();
    assert.equal(preSlotRes.success, false);
    assert.match(preSlotRes.message, /Insufficient order slots/);
    assert.equal(preCancelSlotCtx.getCancelCalls(), 0, 'does not cancel resting ladder when previewed replacement exceeds maxOpenOrders');
  });

  it('a rebuild ignores the pause that follows a refused automatic ladder', async () => {
    const { eng, placed, setPendingTotal } = makeCapEngine({ configPatch: { maxOpenOrders: 20 }, pendingTotal: 19 });
    await eng._test.evaluateLadderEntry();
    setPendingTotal(0);
    await eng._test.evaluateLadderEntry();
    assert.equal(placed.length, 0, 'the automatic ladder waits, although there is room again');

    const res = await eng.rebuildLadder();
    assert.equal(res.success, true, res.message);
    assert.equal(placed.length, 1);
  });

  it('enforces allowsMacroEntries(): refuses before cancel when sizeMult=0 and halts if macro flips to 0 mid-rebuild', async () => {
    let sizeMult = 0;
    const paused = makeCapEngine({ macroMult: () => ({ sizeMult, tpMult: 1, offsetMult: 1 }) });
    paused.eng._getPositionState().ladderActive = true;
    const pausedRes = await paused.eng.rebuildLadder();
    assert.equal(pausedRes.success, false);
    assert.match(pausedRes.message, /Macro regime has paused/);
    assert.equal(paused.getCancelCalls(), 0, 'must not cancel resting ladder when macro already pauses entries');
    assert.equal(paused.placed.length, 0);

    // Macro flips to 0 during cancelAllLadderOrders
    sizeMult = 1;
    const placedMid = [];
    const { eng } = makeEngine({
      tag: 'macro_flip',
      macroMult: () => ({ sizeMult, tpMult: 1, offsetMult: 1 }),
      executor: {
        getPendingCounts: () => ({ total: 0, entries: 0, ladderEntries: 0, bodies: 0 }),
        getPendingLadderOrders: () => [],
        cancelAllLadderOrders: async () => {
          sizeMult = 0;
          return { cancelled: 2, remainingTracked: 0, partialFills: 0, partialFillOrderIds: [], partialFillsCost: 0, unbookedFills: [] };
        },
        placeLadderOrders: async (levels) => {
          placedMid.push(...levels);
          return { orders: [], failedCount: 0 };
        },
      },
    });
    eng._getPositionState().ladderActive = true;
    const flipRes = await eng.rebuildLadder();
    assert.equal(flipRes.success, false);
    assert.match(flipRes.message, /macro regime paused|Entry admission closed/i);
    assert.equal(placedMid.length, 0);
  });

  it('accounts for unbooked cancel-time fills against maxCycleBuys and maxAssetExposure', async () => {
    // maxCycleBuys=1, cycleBuys=0, 1 rung fills completely during cancel -> 0 rungs remaining
    const placed = [];
    const { eng } = makeEngine({
      tag: 'unbooked_cap',
      configPatch: { maxCycleBuys: 1 },
      executor: {
        getPendingCounts: () => ({ total: 1, entries: 0, ladderEntries: 1, bodies: 0 }),
        getPendingLadderOrders: () => [{ orderId: 'rung-filled', price: 100, size: 1, sizeUsdc: 100, ladderIndex: 0 }],
        cancelAllLadderOrders: async () => ({
          cancelled: 1,
          remainingTracked: 1,
          partialFills: 0,
          partialFillOrderIds: [],
          partialFillsCost: 0,
          unbookedFills: [{ orderId: 'rung-filled', filledSize: 1, unitCost: 100, cost: 100 }],
        }),
        placeLadderOrders: async (levels) => {
          placed.push(...levels);
          return { orders: [], failedCount: 0 };
        },
      },
    });
    eng._getPositionState().ladderActive = true;
    eng._getPositionState().pendingLadderOrders = [{ orderId: 'rung-filled', price: 100, assetQty: 1, sizeUsdc: 100, ladderIndex: 0 }];

    const res = await eng.rebuildLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /Cycle buys limit reached/);
    assert.equal(placed.length, 0);
    // The unbooked filled rung remains tracked for polling to process
    assert.deepEqual(eng._getPositionState().pendingLadderOrders.map((o) => o.orderId), ['rung-filled']);
  });
});

describe('partial cancel failure retention (remainingTracked > 0) (#2812)', () => {
  it('rebuildLadder() retains uncancelled rungs in pendingLadderOrders (and on disk) and refuses to place a replacement ladder', async () => {
    const stuckId = 'rung-stuck-1';
    let placeBuyCalls = 0;
    const { eng, pair, adapter } = makeEngine({
      tag: 'rebuild_partial_fail',
      adapter: {
        getAccountBalance: async () => ({ available: 1000, hold: 100, total: 1100 }),
        cancelOrder: async (orderId) => (
          orderId === stuckId
            ? { success: false, error: 'exchange timeout' }
            : { success: true }
        ),
        getOrder: async (orderId) => (
          orderId === stuckId
            ? { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
            : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
        ),
        placeLimitBuy: async () => {
          placeBuyCalls++;
          return { success: true, orderId: `unexpected-${placeBuyCalls}` };
        },
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [
      { orderId: 'rung-ok-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0 },
      { orderId: stuckId, price: 95, assetQty: 1, sizeUsdc: 95, ladderIndex: 1 },
      { orderId: 'rung-ok-2', price: 92, assetQty: 1, sizeUsdc: 92, ladderIndex: 2 },
    ]);

    const res = await eng.rebuildLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /Failed to cancel 1 existing ladder order/);
    assert.equal(placeBuyCalls, 0, 'must never place a replacement ladder on top of live uncancelled rungs');

    const pos = eng._getPositionState();
    assert.equal(pos.ladderActive, true, 'ladderActive remains true while an uncancelled rung is live');
    assert.deepEqual(pos.pendingLadderOrders.map((o) => o.orderId), [stuckId]);
    assert.equal(pos.ladderLowerBound, 95);

    const persisted = loadRegimeState('coinbase', pair);
    assert.equal(persisted?.position?.ladderActive, true);
    assert.deepEqual(persisted?.position?.pendingLadderOrders?.map((o) => o.orderId), [stuckId]);
  });

  it('cancelLadder() retains uncancelled rungs in pendingLadderOrders (and on disk) and keeps ladder mode', async () => {
    const stuckId = 'rung-stuck-cancel';
    const { eng, pair, adapter } = makeEngine({
      tag: 'cancel_partial_fail',
      adapter: {
        cancelOrder: async (orderId) => (
          orderId === stuckId
            ? { success: false, error: 'network error' }
            : { success: true }
        ),
        getOrder: async (orderId) => (
          orderId === stuckId
            ? { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
            : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
        ),
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [
      { orderId: 'rung-c-0', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0 },
      { orderId: stuckId, price: 94, assetQty: 1, sizeUsdc: 94, ladderIndex: 1 },
    ]);

    const res = await eng.cancelLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /1 order\(s\) failed to cancel/);

    const pos = eng._getPositionState();
    assert.equal(pos.ladderActive, true);
    assert.deepEqual(pos.pendingLadderOrders.map((o) => o.orderId), [stuckId]);
    assert.equal(eng._getConfig().entryMode, 'ladder', 'does not claim switched to reactive while a rung is still live');

    const persisted = loadRegimeState('coinbase', pair);
    assert.equal(persisted?.position?.ladderActive, true);
    assert.deepEqual(persisted?.position?.pendingLadderOrders?.map((o) => o.orderId), [stuckId]);
  });

  it('resetCycle() syncs uncancelled rungs from orderExecutor.getPendingLadderOrders() even if positionState.pendingLadderOrders was stale/empty', async () => {
    const stuckId = 'rung-stuck-reset';
    const { eng, pair, adapter } = makeEngine({
      tag: 'reset_partial_fail',
      adapter: {
        cancelOrder: async (orderId) => (
          orderId === stuckId
            ? { success: false, error: 'rate limit' }
            : { success: true }
        ),
        getOrder: async (orderId) => (
          orderId === stuckId
            ? { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' }
            : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
        ),
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    // Track in executor only (positionState.pendingLadderOrders deliberately empty to test sync-from-executor)
    exec.restorePendingOrder('rung-r-0', { type: 'ladder_entry', price: 98, size: 1, sizeUsdc: 98, ladderIndex: 0, placedAt: Date.now() });
    exec.restorePendingOrder(stuckId, { type: 'ladder_entry', price: 93, size: 1, sizeUsdc: 93, ladderIndex: 1, placedAt: Date.now() });
    eng._getPositionState().ladderActive = true;
    eng._getPositionState().pendingLadderOrders = [];

    await eng._test.resetCycle();

    const pos = eng._getPositionState();
    assert.equal(pos.ladderActive, true);
    assert.deepEqual(pos.pendingLadderOrders.map((o) => o.orderId), [stuckId]);
    assert.equal(pos.pendingLadderOrders[0].price, 93);
    assert.equal(pos.pendingLadderOrders[0].assetQty, 1);
  });

  it('rebuildLadder() retains a cancel-time completely-filled unbooked rung alongside newly placed rungs', async () => {
    const filledId = 'rung-filled-during-cancel';
    const placedIds = [];
    const { eng, pair, adapter } = makeEngine({
      tag: 'unbooked_retained',
      adapter: {
        getAccountBalance: async () => ({ available: 900, hold: 0, total: 900 }),
        cancelOrder: async (orderId) => (
          orderId === filledId
            ? { success: false, error: 'already filled' }
            : { success: true }
        ),
        getOrder: async (orderId) => {
          if (orderId === filledId) {
            return { orderId, status: 'FILLED', filledSize: 1, filledValue: 98, averageFilledPrice: 98, totalFees: 0, side: 'BUY' };
          }
          if (placedIds.includes(orderId)) {
            return { orderId, status: 'OPEN', filledSize: 0, side: 'BUY' };
          }
          return { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' };
        },
        placeLimitBuy: async () => {
          const id = `fresh-${placedIds.length}`;
          placedIds.push(id);
          return { success: true, orderId: id };
        },
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [
      { orderId: filledId, price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0 },
      { orderId: 'rung-cancel-ok', price: 94, assetQty: 1, sizeUsdc: 94, ladderIndex: 1 },
    ]);

    const res = await eng.rebuildLadder();
    assert.equal(res.success, true, res.message);
    assert.ok(placedIds.length > 0, 'new ladder was placed with remaining budget');
    const trackedIds = eng._getPositionState().pendingLadderOrders.map((o) => o.orderId);
    assert.ok(trackedIds.includes(filledId), 'unbooked filled rung stays tracked for polling');
    for (const id of placedIds) {
      assert.ok(trackedIds.includes(id), `new rung ${id} is tracked`);
    }
  });

  it('cancelLadder() clears ladderActive when only an unbooked cancel-time fill remains so switching to reactive never respawns a ladder', async () => {
    const filledId = 'rung-filled-on-cancel-switch';
    let placeLadderCalls = 0;
    const { eng, pair, adapter } = makeEngine({
      tag: 'cancel_unbooked_reactive',
      adapter: {
        cancelOrder: async (orderId) => (
          orderId === filledId
            ? { success: false, error: 'already filled' }
            : { success: true }
        ),
        getOrder: async (orderId) => (
          orderId === filledId
            ? { orderId, status: 'FILLED', filledSize: 1, filledValue: 98, averageFilledPrice: 98, totalFees: 0, side: 'BUY' }
            : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
        ),
        placeLimitBuy: async () => {
          placeLadderCalls++;
          return { success: true, orderId: `unexpected-ladder-${placeLadderCalls}` };
        },
        placeLimitSell: async () => ({ success: true, orderId: 'tp-for-filled-rung' }),
        getOrderFills: async (orderId) => (orderId === filledId
          ? [{ tradeId: 't-filled-1', orderId: filledId, side: 'buy', price: '98', size: '1', totalCommission: '0', rebate: '0', liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString() }]
          : []),
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [
      { orderId: filledId, price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0 },
      { orderId: 'rung-cancel-clean', price: 94, assetQty: 1, sizeUsdc: 94, ladderIndex: 1 },
    ]);

    const res = await eng.cancelLadder();
    assert.equal(res.success, true, res.message);
    assert.equal(eng._getConfig().entryMode, 'ladder', 'the saved Entry Mode is untouched');
    assert.equal(eng._getPositionState().entryModeOverride, 'reactive', 'single orders for the rest of this cycle');

    const pos = eng._getPositionState();
    assert.equal(pos.ladderActive, false, 'ladderActive clears once no open rungs remain');
    assert.deepEqual(pos.pendingLadderOrders.map((o) => o.orderId), [filledId], 'filled rung stays tracked until booked');

    // Simulate polling discovering and booking the filled rung
    await eng._test.handleOrderFill({
      orderId: filledId,
      side: 'buy',
      status: 'FILLED',
      filledSize: 1,
      filledValue: 98,
      averageFilledPrice: 98,
      totalFees: 0,
    });
    assert.deepEqual(pos.pendingLadderOrders, []);
    assert.ok(pos.totalAsset > 0);
    assert.equal(pos.ladderActive, false);

    // Next entry tick must stay reactive (not spawn a new ladder because of stale ladderActive=true)
    eng._getConfig().minIntervalMs = 60_000;
    eng._getConfig().maxIntervalMs = 60_000;
    pos.lastEntryTime = Date.now();
    await eng._test.evaluateEntryTrigger();
    assert.equal(placeLadderCalls, 0, 'no ghost ladder placed after switching to reactive mode');
  });

  it('rebuildLadder() preserves a knownFilledSize partial row alongside newly placed rungs', async () => {
    const partialId = 'rung-known-partial';
    const { eng, pair } = makeEngine({
      tag: 'rebuild_known_partial',
      executor: {
        getPendingCounts: () => ({ total: 0, entries: 0, ladderEntries: 0, bodies: 0 }),
        getPendingLadderOrders: () => [],
        cancelAllLadderOrders: async () => ({
          cancelled: 1,
          remainingTracked: 0,
          partialFills: 1,
          partialFillOrderIds: [partialId],
          partialFillsCost: 50,
          partialFillReservations: [{ orderId: partialId, filledSize: 0.5, unitCost: 100 }],
          unbookedFills: [],
        }),
        placeLadderOrders: async (levels, options) => {
          const orders = levels.map((l, i) => ({ orderId: `new-after-partial-${i}`, ...l, ladderIndex: l.index, placedAt: Date.now() }));
          for (const rung of orders) options?.onAccepted?.(rung);
          return { orders, failedCount: 0 };
        },
      },
    });
    const pos = eng._getPositionState();
    pos.ladderActive = true;
    // Executor dropped tracking during cancel, while booking failed/deferred leaving knownFilledSize > 0
    pos.pendingLadderOrders = [
      { orderId: partialId, price: 100, assetQty: 1, sizeUsdc: 100, ladderIndex: 0, knownFilledSize: 0.5 },
    ];

    const res = await eng.rebuildLadder();
    assert.equal(res.success, true, res.message);
    assert.ok(
      pos.pendingLadderOrders.some((o) => o.orderId === partialId && o.knownFilledSize === 0.5),
      'knownFilledSize partial row must survive replacement ladder placement'
    );
    const persisted = loadRegimeState('coinbase', pair);
    assert.ok(
      persisted?.position?.pendingLadderOrders?.some((o) => o.orderId === partialId && o.knownFilledSize === 0.5),
      'knownFilledSize partial row must remain persisted on disk'
    );
  });

  it('resetCycle() keeps ladderActive=true when an unbooked cancel-time fill remains tracked', async () => {
    const filledId = 'rung-filled-reset';
    const { eng, pair, adapter } = makeEngine({
      tag: 'reset_unbooked_active',
      adapter: {
        cancelOrder: async (orderId) => (
          orderId === filledId
            ? { success: false, error: 'already filled' }
            : { success: true }
        ),
        getOrder: async (orderId) => (
          orderId === filledId
            ? { orderId, status: 'FILLED', filledSize: 1, filledValue: 98, averageFilledPrice: 98, totalFees: 0, side: 'BUY' }
            : { orderId, status: 'CANCELLED', filledSize: 0, side: 'BUY' }
        ),
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [
      { orderId: filledId, price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0 },
      { orderId: 'rung-reset-clean', price: 94, assetQty: 1, sizeUsdc: 94, ladderIndex: 1 },
    ]);

    await eng._test.resetCycle();

    const pos = eng._getPositionState();
    assert.equal(pos.ladderActive, true, 'ladderActive remains true while an unbooked ladder fill is still tracked in ladder mode');
    assert.deepEqual(pos.pendingLadderOrders.map((o) => o.orderId), [filledId]);
  });
});

describe('one-off entry mode from the fund page', () => {
  const fillRung = (orderId, price) => ({
    getOrder: async (id) => (id === orderId
      ? { orderId: id, status: 'FILLED', filledSize: 1, filledValue: price, averageFilledPrice: price, totalFees: 0, side: 'BUY' }
      : { orderId: id, status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
    placeLimitSell: async () => ({ success: true, orderId: `tp-${orderId}` }),
    getOrderFills: async (id) => (id === orderId
      ? [{ tradeId: `t-${orderId}`, orderId, side: 'buy', price: String(price), size: '1', totalCommission: '0', rebate: '0', liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString() }]
      : []),
  });
  const bookFill = (eng, orderId, price) => eng._test.handleOrderFill({
    orderId, side: 'buy', status: 'FILLED', filledSize: 1, filledValue: price, averageFilledPrice: price, totalFees: 0,
  });
  const stubExecutor = () => ({
    getPendingEntries: () => new Map(),
    getPendingCounts: () => ({ total: 0, entries: 0, ladderEntries: 0, bodies: 0 }),
    getPendingLadderOrders: () => [],
    cancelAllLadderOrders: async () => ({ cancelled: 0, remainingTracked: 0, unbookedFills: [] }),
    placeLadderOrders: async (levels, options) => {
      const orders = levels.map((l, i) => ({ orderId: `one-off-${i}`, ...l, ladderIndex: l.index, placedAt: Date.now() }));
      for (const rung of orders) options?.onAccepted?.(rung);
      return { orders, failedCount: 0 };
    },
  });

  const holdFirstBalance = ({ refuseCancel = false } = {}) => {
    const balance = Promise.withResolvers();
    let reads = 0;
    const cancelledIds = new Set();
    const { eng, pair, adapter } = makeEngine({
      tag: 'bid_ladder_race',
      configPatch: { entryMode: 'reactive', minIntervalMs: 0, maxIntervalMs: 0 },
      adapter: {
        getAccountBalance: async () => ++reads === 1 ? balance.promise : { available: 2000 },
        cancelOrder: async (orderId) => {
          if (refuseCancel) return { success: false };
          cancelledIds.add(orderId);
          return { success: true };
        },
        getOrder: async (orderId) => ({ orderId, status: cancelledIds.has(orderId) ? 'CANCELLED' : 'OPEN', filledSize: 0, side: 'BUY' }),
      },
    });
    const exec = attachRealExecutor(eng, pair, adapter);
    return { eng, exec, release: () => balance.resolve({ available: 2000 }), reads: () => reads };
  };

  it('refuses a one-off ladder while a bid is being sized, then cancels the resting bid to switch', async () => {
    const { eng, exec, release, reads } = holdFirstBalance();
    const entry = eng._test.evaluateEntryTrigger();
    try {
      assert.equal(reads(), 1);
      const busy = await eng.rebuildLadder();
      assert.equal(busy.success, false);
      assert.match(busy.message, /entry in progress/i);
    } finally {
      release();
      await entry;
    }
    assert.equal(exec.getPendingCounts().entries, 1);
    // Switching to a ladder cancels the resting single bid instead of refusing.
    const switched = await eng.rebuildLadder();
    assert.equal(switched.success, true, switched.message);
    assert.equal(exec.getPendingCounts().entries, 0);
    assert.ok(exec.getPendingCounts().ladderEntries > 0);
    assert.equal(eng._getPositionState().pendingEntryOrders?.length ?? 0, 0);
    assert.equal(eng._getPositionState().entryModeOverride, 'ladder');
  });

  it('keeps the single bid and places no ladder when the exchange refuses the cancel', async () => {
    const { eng, exec, release } = holdFirstBalance({ refuseCancel: true });
    const entry = eng._test.evaluateEntryTrigger();
    release();
    await entry;
    assert.equal(exec.getPendingCounts().entries, 1);
    const res = await eng.rebuildLadder();
    assert.equal(res.success, false);
    assert.match(res.message, /could not cancel/i);
    assert.equal(exec.getPendingCounts().entries, 1);
    assert.equal(exec.getPendingCounts().ladderEntries, 0);
  });

  it('skips a reactive tick while the manual ladder awaits its balance', async () => {
    const { eng, exec, release, reads } = holdFirstBalance();
    const rebuild = eng.rebuildLadder(undefined, { floorPrice: 99.66 });
    try {
      assert.equal(reads(), 1);
      await eng._test.evaluateEntryTrigger();
      assert.equal(exec.getPendingCounts().entries, 0);
    } finally {
      release();
      const result = await rebuild;
      assert.equal(result.success, true, result.message);
      assert.ok(exec.getPendingCounts().ladderEntries > 0);
    }
  });

  it('places a ladder while saved as single orders and marks it one-off', async () => {
    const { eng } = makeEngine({ tag: 'one_off_rebuild', configPatch: { entryMode: 'reactive' }, executor: stubExecutor() });
    const preview = await eng.previewLadder();
    assert.equal(preview.success, true, preview.message);
    const res = await eng.rebuildLadder();
    assert.equal(res.success, true, res.message);
    const pos = eng._getPositionState();
    assert.equal(pos.ladderActive, true);
    assert.equal(pos.entryModeOverride, 'ladder');
    assert.equal(eng._getConfig().entryMode, 'reactive', 'the saved Entry Mode is untouched');
    assert.equal(eng.getStatus().entryMode, 'ladder');
  });

  it('keeps single orders selected when every new rung fails', async () => {
    const executor = { ...stubExecutor(), placeLadderOrders: async levels => ({ orders: [], failedCount: levels.length }) };
    const { eng } = makeEngine({ tag: 'rejected_rebuild', executor });
    const pos = eng._getPositionState();
    pos.entryModeOverride = 'reactive';
    const result = await eng.rebuildLadder();
    assert.equal(result.success, false);
    assert.match(result.message, /No new ladder orders/);
    assert.equal(pos.entryModeOverride, 'reactive');
    assert.ok(!pos.ladderActive);
  });

  it('a rebuild under the saved ladder mode clears a single-orders override', async () => {
    const { eng } = makeEngine({ tag: 'configured_rebuild', executor: stubExecutor() });
    eng._getPositionState().entryModeOverride = 'reactive';
    const res = await eng.rebuildLadder();
    assert.equal(res.success, true, res.message);
    assert.equal(eng._getPositionState().entryModeOverride, null);
  });

  it('goes back to single orders when the last rung of a one-off ladder fills', async () => {
    const { eng, pair, adapter } = makeEngine({ tag: 'one_off_filled', configPatch: { entryMode: 'reactive' }, adapter: fillRung('rung-last', 98) });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [{ orderId: 'rung-last', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0 }]);
    const pos = eng._getPositionState();
    pos.entryModeOverride = 'ladder';
    await bookFill(eng, 'rung-last', 98);
    assert.ok(pos.totalAsset > 0);
    assert.equal(pos.ladderActive, false);
    assert.equal(pos.entryModeOverride, null);
    assert.equal(eng.getStatus().entryMode, 'reactive');
  });

  it('stays in ladder mode when the last rung of a configured ladder fills', async () => {
    const { eng, pair, adapter } = makeEngine({ tag: 'configured_filled', adapter: fillRung('rung-cfg', 98) });
    const exec = attachRealExecutor(eng, pair, adapter);
    seedRestingRungs(eng, exec, [{ orderId: 'rung-cfg', price: 98, assetQty: 1, sizeUsdc: 98, ladderIndex: 0 }]);
    await bookFill(eng, 'rung-cfg', 98);
    const pos = eng._getPositionState();
    assert.equal(pos.ladderActive, true, 'the engine places the next ATH ladder once budget allows');
    assert.equal(eng.getStatus().entryMode, 'ladder');
  });

  it('cancelling a one-off ladder clears the override without touching config', async () => {
    const { eng } = makeEngine({ tag: 'one_off_cancel', configPatch: { entryMode: 'reactive' }, executor: stubExecutor() });
    const pos = eng._getPositionState();
    Object.assign(pos, { ladderActive: true, entryModeOverride: 'ladder' });
    const res = await eng.cancelLadder();
    assert.equal(res.success, true, res.message);
    assert.equal(pos.entryModeOverride, null);
    assert.equal(eng._getConfig().entryMode, 'reactive');
  });

  it('ends a one-off ladder whose rungs went away outside a fill, instead of laddering again', async () => {
    let placed = 0;
    const executor = { ...stubExecutor(), placeLadderOrders: async () => { placed++; return { orders: [], failedCount: 0 }; } };
    const { eng } = makeEngine({ tag: 'one_off_orphaned', configPatch: { entryMode: 'reactive', minIntervalMs: 60_000, maxIntervalMs: 60_000 }, executor });
    const pos = eng._getPositionState();
    Object.assign(pos, { entryModeOverride: 'ladder', ladderActive: false, pendingLadderOrders: [], lastEntryTime: Date.now() });
    await eng._test.evaluateEntryTrigger();
    assert.equal(pos.entryModeOverride, null);
    assert.equal(placed, 0);
  });

  it('a cycle reset ends the one-off mode', async () => {
    const { eng } = makeEngine({ tag: 'one_off_reset', executor: stubExecutor() });
    eng._getPositionState().entryModeOverride = 'reactive';
    await eng._test.resetCycle();
    assert.equal(eng._getPositionState().entryModeOverride, null);
    assert.equal(eng.getStatus().entryMode, 'ladder');
  });
});

describe('ladder preview applies the cycle-buys cap like placement', () => {
  it('shows the rungs the cycle-buys cap keeps and how many it drops', async () => {
    const { eng } = makeEngine({ tag: 'preview_cycle_trim' });
    eng._getPositionState().cycleBuys = 17;
    const res = await eng.previewLadder();
    assert.equal(res.success, true, res.message);
    const { preview } = res;
    assert.equal(preview.levelCount, 3);
    assert.equal(preview.levels.length, 3);
    assert.ok(preview.trim.builtCount > 3, 'the untrimmed ladder had more rungs');
    assert.deepEqual({ ...preview.trim, builtCount: 0 }, { builtCount: 0, reason: 'cycle_buys', cycleBuys: 17, maxCycleBuys: 20 });
  });

  it('previews against a draft Max Cycle Buys without trimming', async () => {
    const { eng } = makeEngine({ tag: 'preview_cycle_draft' });
    eng._getPositionState().cycleBuys = 17;
    const res = await eng.previewLadder({ maxCycleBuys: 1000 });
    assert.equal(res.success, true, res.message);
    assert.equal(res.preview.trim, null);
    assert.ok(res.preview.levelCount > 3);
  });
});

describe('ladder preview counts the quote a rebuild releases (#3408)', () => {
  // A wallet whose holds follow the fund's resting orders, like an exchange.
  const makeWalletFund = async ({ free, rungs = [], otherHold = 0, dryRun = false }) => {
    const held = new Map(rungs.map((r) => [r.orderId, r.sizeUsdc]));
    let available = free;
    const { eng, pair, adapter } = makeEngine({
      tag: 'preview_release',
      dryRun,
      adapter: {
        getAccountBalance: async () => {
          assert.equal(dryRun, false, 'a paper fund never asks the exchange');
          const hold = [...held.values()].reduce((s, v) => s + v, otherHold);
          return { available, hold, total: available + hold };
        },
        cancelOrder: async (orderId) => {
          available += held.get(orderId) ?? 0;
          held.delete(orderId);
          return { success: true };
        },
        getOrder: async (orderId) => ({ orderId, status: held.has(orderId) ? 'OPEN' : 'CANCELLED', filledSize: 0, side: 'BUY' }),
        placeLimitBuy: async (_product, size, price) => {
          const orderId = `wallet-${held.size}`;
          const cost = size * price;
          // Like an exchange: a buy needs free quote, and then holds it.
          if (cost > available) return { success: false, errorMessage: 'Insufficient balance' };
          available -= cost;
          held.set(orderId, cost);
          return { success: true, orderId };
        },
      },
    });
    const exec = dryRun ? createDryRunExecutor('coinbase', eng._getConfig(), eng._getMarketState(), {}, 'BTC-USDC') : attachRealExecutor(eng, pair, adapter);
    if (dryRun) {
      executors.push(exec);
      eng._test.setOrderExecutor(exec);
    }
    if (dryRun) {
      // The paper executor restores nothing, so resting rungs are placed through it.
      await exec.placeLadderOrders(rungs.map((r) => ({ ...r, index: r.ladderIndex })));
      eng._getPositionState().ladderActive = true;
    } else if (rungs.length) seedRestingRungs(eng, exec, rungs);
    return { eng, exec };
  };
  const rung = (sizeUsdc) => ({ orderId: `resting-${sizeUsdc}`, price: 95, assetQty: sizeUsdc / 95, sizeUsdc, ladderIndex: 0 });

  const assertPreviewMatchesRebuild = async ({ eng, exec }) => {
    const preview = await eng.previewLadder();
    assert.equal(preview.success, true, preview.message);
    const rebuilt = await eng.rebuildLadder();
    assert.equal(rebuilt.success, true, rebuilt.message);
    const orders = exec.getPendingLadderOrders();
    assert.ok(preview.preview.levelCount > 0);
    assert.deepEqual(orders.map((o) => o.sizeUsdc), preview.preview.levels.map((l) => l.sizeUsdc));
    return preview.preview;
  };

  it('succeeds when the resting ladder holds nearly all of the quote balance', async () => {
    const preview = await assertPreviewMatchesRebuild(await makeWalletFund({ free: 6, rungs: [rung(994)] }));
    assert.equal(preview.exchangeBalance, 6);
    assert.equal(preview.releasable, 994);
    const spent = preview.levels.reduce((s, l) => s + l.sizeUsdc, 0);
    assert.ok(spent > 900 && spent <= 1000 / 1.01, `spend stays within the released wallet, got ${spent}`);
  });

  it('matches the placed rungs and budget when part of the balance is free', async () => {
    const preview = await assertPreviewMatchesRebuild(await makeWalletFund({ free: 120, rungs: [rung(380)] }));
    assert.equal(preview.releasable, 380);
    assert.ok(preview.totalBudget > 450 && preview.totalBudget <= 495.05, String(preview.totalBudget));
  });

  it('matches for a dry-run fund', async () => {
    const preview = await assertPreviewMatchesRebuild(await makeWalletFund({ free: 0, rungs: [rung(880)], dryRun: true }));
    assert.equal(preview.releasable, 880);
    assert.equal(preview.exchangeBalance, 120);
  });

  it('never adds another fund\'s hold on the same wallet', async () => {
    const preview = await assertPreviewMatchesRebuild(await makeWalletFund({ free: 100, rungs: [rung(300)], otherHold: 500 }));
    assert.equal(preview.releasable, 300);
    assert.ok(preview.totalBudget <= 400 / 1.01, String(preview.totalBudget));
  });

  it('never counts past the wallet total the exchange reports', async () => {
    const { eng } = await makeWalletFund({ free: 100, rungs: [rung(300)] });
    eng._test.setAdapter({ getAccountBalance: async () => ({ available: 100, total: 250 }), getProductIncrements: async () => null });
    const res = await eng.previewLadder();
    assert.equal(res.success, true, res.message);
    assert.equal(res.preview.releasable, 150);
    assert.ok(res.preview.totalBudget <= 250 / 1.01, String(res.preview.totalBudget));
  });

  it('is unchanged with no resting buys', async () => {
    const preview = await assertPreviewMatchesRebuild(await makeWalletFund({ free: 400 }));
    assert.equal(preview.releasable, 0);
    assert.equal(preview.exchangeBalance, 400);
    assert.ok(preview.totalBudget <= 400 / 1.01, String(preview.totalBudget));
  });
});
