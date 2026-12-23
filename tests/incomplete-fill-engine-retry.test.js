// @ts-check
//
// Regression coverage for issue #679 follow-up (codex review round 3):
// getOrderFills rejects with `{ incompleteFills: true }` when the matched
// fill total falls short of the order's own filled quantity, after its own
// brief internal retry. For a TERMINAL fill detected via polling,
// order-executor's checkPendingOrderFills already deletes the order from
// pendingOrders BEFORE invoking the fill callback — and exchanges like
// Gemini/Crypto.com have no order-event WebSocket to rediscover it — so the
// next reconcile pass can no longer re-poll that order. Without an
// engine-level retry, a rejection here would strand the fill.
//
// regime-engine.js's liveCallbacks.onFillDetected now schedules a bounded
// engine-level retry (default 5 attempts / 10s apart, overridable via
// _test.setIncompleteFillRetryTiming for tests) of itself when
// handleOrderFill rejects with incompleteFills, instead of only logging
// "will retry on next reconcile" (which is not true for this failure mode).
//
// Disk safety: throwaway pair lives under a disposable temp root, removed
// in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { createIsolatedDataDir } = require('./test-data-dir');
const { installFallbackClock } = require('./helpers/fallback-clock');
const isolatedData = createIsolatedDataDir('cm-incomplete-fill-retry-test');

// The size optimizer persists per-pair into the SHARED data/config.json, so a
// throwaway pair would register itself as a real fund. Neutralize BEFORE
// regime-engine is required — it destructures updateRegimeConfig at load.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { normalizeOrderStatusToFillData } = require('../src/regime/regime-pure-helpers');

const TEST_PAIR = '__testincompletefillretry__';

const engines = [];
const clock = installFallbackClock({
  cleanup: () => {
    for (const eng of engines.splice(0)) {
      eng._test.setRunning(false);
      eng._test.clearTimers();
    }
  },
});
const { drain: drainPromises, advance: advanceClock } = clock;

// A pass that has not settled after its stubbed I/O drains is waiting for
// the engine's one 2,000ms fallback. The helper advances only that deadline,
// never runAll: expiring the 60s/5min dedup timers would weaken the replay
// assertions.
const runFillPass = (operation, beforeRetry = () => {}) =>
  clock.run(operation, { optional: true, beforeAdvance: beforeRetry });
const handleFill = (eng, status) => runFillPass(() => eng._test.handleOrderFill(status));
const handlePolledFill = (eng, orderId, status) =>
  runFillPass(() => eng._test.handlePolledFill(orderId, status));

after(() => {
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

// Permissive orderExecutor stub covering everything a successful buy-fill
// pass (body creation + TP placement) might call, so the "recovery" test
// below can exercise a real happy-path completion without asserting on
// business-logic side effects it isn't about.
const makeExecutor = (over = {}) => ({
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  getPendingCounts: () => ({ total: 0 }),
  getPendingLadderOrders: () => [],
  getOrderPlacedAt: () => null,
  isLadderOrder: () => false,
  restorePendingOrder: () => {},
  ...over,
});

const makeEngine = (adapter, pair = TEST_PAIR, exchange = 'coinbase') => {
  const eng = createRegimeEngine(exchange, pair, { dryRun: false, productId: pair }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter(adapter);
  eng._test.setOrderExecutor(makeExecutor());
  // Fast, deterministic timing for the test — production keeps 10s/5 attempts.
  eng._test.setIncompleteFillRetryTiming(5, 3);
  engines.push(eng);
  return eng;
};

const incompleteFillsError = () =>
  Object.assign(new Error('fills incomplete: 0.5 of 1.5'), { incompleteFills: true });

const filledBuyStatus = (orderId) => ({
  orderId,
  side: 'BUY',
  status: 'FILLED',
  filledSize: 1.5,
  filledValue: 3000,
  averageFilledPrice: 2000,
  totalFees: 0,
});

describe('terminal fallback identity reconciliation (#807, #835)', () => {
  it('books only excess real quantity and manual import does not grow the body twice', async () => {
    const orderId = 'terminal-identity-buy';
    let available = false;
    const realFill = { tradeId: 'terminal-real-trade', orderId, productId: TEST_PAIR, side: 'buy',
      size: 0.03, price: 2000, netFee: 0, tradeTime: new Date().toISOString() };
    const adapter = {
      getOrderFills: async () => {
        if (!available) throw new Error('trade history unavailable');
        return [realFill];
      },
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    };
    const eng = makeEngine(adapter);
    let tpCount = 0;
    let failCancelOnce = true;
    eng._test.setOrderExecutor(makeExecutor({
      cancelBodyTpOrder: async () => {
        if (failCancelOnce) {
          failCancelOnce = false;
          throw new Error('cancel transiently failed');
        }
        return { cancelled: true };
      },
      placeBodyTpOrder: async () => {
        tpCount++;
        return { success: true, orderId: 'terminal-identity-tp' };
      },
    }));
    await handleFill(eng, { orderId, side: 'buy', status: 'FILLED',
      filledSize: 0.02, filledValue: 40, averageFilledPrice: 2000, totalFees: 0 });
    const getBody = () => eng._getPositionState().celestialBodies.find(b => b.sourceOrderIds.includes(orderId));
    assert.ok(getBody());
    assert.equal(getBody().assetQty, 0.02);
    const originalTpCount = tpCount;
    available = true;
    const realStatus = { orderId, side: 'buy', status: 'FILLED',
      filledSize: 0.03, filledValue: 60, averageFilledPrice: 2000, totalFees: 0 };
    await assert.rejects(handleFill(eng, realStatus), /cancel transiently failed/);
    assert.equal(getBody().assetQty, 0.02, 'failed TP cancellation leaves the existing body unchanged');
    await handleFill(eng, realStatus);
    assert.equal(getBody().assetQty, 0.03);
    assert.equal(getBody().costBasis, 60);
    assert.equal(tpCount, originalTpCount + 1, 'the new tranche re-sizes the existing body TP once');
    const tpCountAfterGrowth = tpCount;
    await handleFill(eng, { orderId, side: 'buy', status: 'FILLED',
      filledSize: 0.03, filledValue: 60, averageFilledPrice: 2000, totalFees: 0 });
    assert.equal(getBody().assetQty, 0.03);
    assert.equal(tpCount, tpCountAfterGrowth, 'replaying the same real identity is a no-op');

    const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
    const { createManualTradeImporter } = require('../src/ledger/manual-trade-import');
    const store = createManualTradeStore('coinbase', TEST_PAIR);
    const importer = createManualTradeImporter({ exchange: 'coinbase', pair: TEST_PAIR, fundConfig: { productId: TEST_PAIR },
      adapter, fillLedger: eng.getFillLedger(), store,
      extendBody: eng.extendBody, injectBody: eng.injectBody });
    for (let retry = 0; retry < 2; retry++) {
      const imported = await importer.importBuy({ buyOrderId: orderId });
      assert.equal(imported.success, true);
      assert.equal(getBody().assetQty, 0.03);
      assert.equal(getBody().costBasis, 60);
      assert.equal(tpCount, tpCountAfterGrowth);
      assert.equal(eng.getFillLedger().getRecordedSizeForOrder(orderId), 0.03);
    }
    const rows = eng.getFillLedger().getFillsForOrder(orderId);
    assert.equal(rows.length, 2);
    const synthetic = rows.find(row => row.tradeId.startsWith('synthetic-'));
    const real = rows.find(row => row.tradeId === realFill.tradeId);
    assert.equal(synthetic.size, 0.02);
    assert.deepEqual(synthetic.syntheticCoverage.reconciledTrades.map(row => row.tradeId), [realFill.tradeId]);
    assert.equal(real.size, 0.01);
    assert.equal(real.bodyId, getBody().id);
    assert.deepEqual(real.replacesSyntheticTradeIds, [`synthetic-${orderId}-0.02`]);
  });
});

describe('terminal fallback reconciles cumulative quote (#808)', () => {
  // The ledger stores unrounded quote products; compare USD totals within
  // 1e-8, while body cost uses the engine's normal cent precision.
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8,
    `expected ${expected}, got ${actual}`);
  const unavailable = {
    getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    getOrderFills: async () => { throw new Error('trade history unavailable'); },
  };
  const realPartial = (orderId, side = 'buy') => ({
    tradeId: `${orderId}-partial`, orderId, side, size: 0.01,
    price: 2000, netFee: 0.02, tradeTime: new Date().toISOString(),
  });

  for (const fixture of [
    { name: 'rising', quote: 60, average: 3000, gapPrice: 4000 },
    { name: 'falling', quote: 30, average: 1500, gapPrice: 1000 },
    { name: 'average-only', quote: undefined, average: 3000, gapPrice: 4000 },
    { name: 'shaped-average-only', quote: undefined, average: 3000, gapPrice: 4000, shaped: true },
    { name: 'authoritative-quote', quote: 60, average: 2500, gapPrice: 4000 },
    { name: 'quote-without-average', quote: 60, average: undefined, gapPrice: 4000 },
  ]) {
    it(`prices the ${fixture.name} gap from remaining quote, including replay after ledger reload`, async () => {
      const orderId = `quote-${fixture.name}`;
      const eng = makeEngine(unavailable);
      await handleFill(eng, { orderId, side: 'buy', status: 'PARTIALLY_FILLED',
        filledSize: 0.01, isPartialFill: true, confirmedFills: [realPartial(orderId)] });
      const rawStatus = { orderId, side: 'buy', status: 'FILLED', filledSize: 0.02,
        filledValue: fixture.quote, averageFilledPrice: fixture.average, totalFees: 0.06 };
      const status = fixture.shaped
        ? normalizeOrderStatusToFillData(orderId, 'buy', rawStatus)
        : rawStatus;
      await handleFill(eng, status);
      const ledger = eng.getFillLedger();
      const rows = ledger.getFillsForOrder(orderId);
      const synthetic = rows.find(row => row.syntheticCoverage);
      const expectedQuote = fixture.quote ?? 0.02 * fixture.average;
      near(synthetic.price, fixture.gapPrice);
      near(synthetic.quoteAmount, expectedQuote - 20);
      near(synthetic.syntheticCoverage.cumulativeQuote, expectedQuote);
      near(rows.reduce((sum, row) => sum + row.quoteAmount, 0), expectedQuote);
      near(rows.reduce((sum, row) => sum + row.netFee, 0), 0.06);
      // Changing prices may create separate bodies under the existing merge
      // proximity policy; their combined ownership must match the order.
      const ownedTotals = () => eng._getPositionState().celestialBodies
        .filter(b => b.sourceOrderIds.includes(orderId))
        .reduce((sum, body) => ({ qty: sum.qty + body.assetQty, cost: sum.cost + body.costBasis }),
          { qty: 0, cost: 0 });
      near(ownedTotals().qty, 0.02);
      near(ownedTotals().cost, expectedQuote + 0.06);
      ledger.persist();
      ledger.load();
      await handleFill(eng, status);
      assert.equal(ledger.getFillsForOrder(orderId).length, 2);
      near(ownedTotals().qty, 0.02);
      near(ownedTotals().cost, expectedQuote + 0.06);
    });
  }

  it('preserves missing quote and explicit invalid quote across status shaping', () => {
    const status = { status: 'FILLED', filledSize: 0.02, averageFilledPrice: 3000 };
    for (const absent of [undefined, null]) {
      assert.equal(normalizeOrderStatusToFillData('quote-boundary', 'buy', {
        ...status, filledValue: absent,
      }).filledValue, undefined);
    }
    assert.equal(normalizeOrderStatusToFillData('quote-boundary', 'buy', {
      ...status, filledValue: 0,
    }).filledValue, 0);
    assert.ok(Number.isNaN(normalizeOrderStatusToFillData('quote-boundary', 'buy', {
      ...status, filledValue: 'bad',
    }).filledValue));
  });

  it('uses the full cumulative value when there are no earlier fills', async () => {
    const eng = makeEngine(unavailable);
    const orderId = 'quote-no-prior';
    await handleFill(eng, { orderId, side: 'buy', status: 'FILLED',
      filledSize: 0.02, filledValue: 60, averageFilledPrice: 3000, totalFees: 0 });
    const row = eng.getFillLedger().getFillsForOrder(orderId)[0];
    near(row.price, 3000);
    near(row.quoteAmount, 60);
    const body = eng._getPositionState().celestialBodies.find(b => b.sourceOrderIds.includes(orderId));
    near(body.costBasis, 60);
  });

  for (const [name, value] of [['zero', 0], ['negative', -1], ['non-finite', Infinity],
    ['malformed', 'bad'], ['below-booked', 10], ['equal-booked', 20]]) {
    it(`leaves a ${name} cumulative quote retryable without body mutation`, async () => {
      const orderId = `quote-invalid-${name}`;
      const eng = makeEngine(unavailable);
      await handleFill(eng, { orderId, side: 'buy', status: 'PARTIALLY_FILLED',
        filledSize: 0.01, isPartialFill: true, confirmedFills: [realPartial(orderId)] });
      const before = JSON.stringify(eng._getPositionState().celestialBodies);
      await assert.rejects(handleFill(eng, { orderId, side: 'buy', status: 'FILLED',
        filledSize: 0.02, filledValue: value, averageFilledPrice: 3000 }),
      { incompleteFills: true });
      assert.equal(eng.getFillLedger().getFillsForOrder(orderId).length, 1);
      assert.equal(JSON.stringify(eng._getPositionState().celestialBodies), before);
      // A corrected status can recover the same pending execution.
      await handleFill(eng, { orderId, side: 'buy', status: 'FILLED',
        filledSize: 0.02, filledValue: 60, averageFilledPrice: 3000 });
      near(eng.getFillLedger().getFillsForOrder(orderId).reduce((sum, row) => sum + row.quoteAmount, 0), 60);
    });
  }

  it('books changing-price sell proceeds and fees once across partial and terminal fills', async () => {
    const orderId = 'quote-sell';
    let detailAvailable = true;
    const eng = makeEngine({
      cancelOrder: async () => ({ success: true }),
      getOpenOrders: async () => [],
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.01,
        filledValue: 20, averageFilledPrice: 2000, totalFees: 0.02 }),
      getOrderFills: async () => {
        if (detailAvailable) return [realPartial(orderId, 'sell')];
        throw new Error('trade history unavailable');
      },
    });
    const pos = eng._getPositionState();
    eng._test.setOrderExecutor(makeExecutor({
      placeBodyTpOrder: async () => ({ success: true, orderId }),
    }));
    pos.celestialBodies = [{ id: 'quote-sell-body', tier: 'satellite', assetQty: 0.02,
      costBasis: 20, avgPrice: 1000, assetOnOrder: 0.02, tpOrderId: orderId,
      sourceOrderIds: [], buyOrders: [] }];
    await handleFill(eng, { orderId, side: 'sell', status: 'PARTIALLY_FILLED',
      filledSize: 0.01, isPartialFill: true });
    detailAvailable = false;
    const terminal = { orderId, side: 'sell', status: 'FILLED', filledSize: 0.02,
      filledValue: 60, averageFilledPrice: 3000, totalFees: 0.06 };
    await handleFill(eng, terminal);
    const ledger = eng.getFillLedger();
    const rows = ledger.getFillsForOrder(orderId);
    near(rows.reduce((sum, row) => sum + row.quoteAmount - row.netFee, 0), 59.94);
    near(rows[0].bodyPnl, 39.94);
    const bookedPnl = pos.realizedPnL;
    ledger.persist();
    ledger.load();
    await handleFill(eng, terminal);
    assert.equal(ledger.getFillsForOrder(orderId).length, 2);
    near(pos.realizedPnL, bookedPnl);
  });

  it('reconciles terminal synthetic sell economics through the live engine once', async () => {
    const orderId = 'terminal-sell-correction';
    let detailAvailable = false;
    const actualFill = { tradeId: 'terminal-sell-real', orderId, side: 'sell', size: 0.02,
      price: 2100, fee: 0.06, netFee: 0.06, tradeTime: new Date().toISOString() };
    const livePair = '__testsellcorrection__';
    const eng = makeEngine({
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOrderFills: async () => {
        if (detailAvailable) return [actualFill];
        throw new Error('trade history unavailable');
      },
    }, livePair);
    const pos = eng._getPositionState();
    pos.celestialBodies = [{ id: 'terminal-sell-body', tier: 'satellite', assetQty: 0.02,
      costBasis: 34.96, avgPrice: 1748, assetOnOrder: 0.02, tpOrderId: orderId,
      sourceOrderIds: [], buyOrders: [] }];
    const terminal = { orderId, side: 'sell', status: 'FILLED', filledSize: 0.02,
      filledValue: 40, averageFilledPrice: 2000, totalFees: 0.04 };
    await handleFill(eng, terminal);
    near(pos.realizedPnL, 5);
    const capitalAfterBooking = eng._getConfig().maxUsdcDeployed;

    detailAvailable = true;
    const previousGetConfig = configUtils.getRegimeConfig;
    const previousUpdateConfig = configUtils.updateRegimeConfig;
    configUtils.getRegimeConfig = () => ({ ...eng._getConfig() });
    configUtils.updateRegimeConfig = (_exchange, _pair, updates) => Object.assign(eng._getConfig(), updates);
    try {
      await handleFill(eng, { ...terminal, filledValue: 42, averageFilledPrice: 2100, totalFees: 0.06 });
    } finally {
      configUtils.getRegimeConfig = previousGetConfig;
      configUtils.updateRegimeConfig = previousUpdateConfig;
    }

    const ledger = eng.getFillLedger();
    near(ledger.getSellBooking(orderId).bodyPnl, 6.98);
    near(pos.realizedPnL, 6.98);
    near(eng._getConfig().maxUsdcDeployed, capitalAfterBooking + 1.98);
    assert.equal(ledger.getRecordedSizeForOrder(orderId), 0.02);
    assert.equal(ledger.getFillsForOrder(orderId).length, 1);
    assert.ok(pos.appliedSellCorrections.includes(actualFill.tradeId));
    await handleFill(eng, { ...terminal, filledValue: 42, averageFilledPrice: 2100, totalFees: 0.06 });
    near(pos.realizedPnL, 6.98);
    near(eng._getConfig().maxUsdcDeployed, capitalAfterBooking + 1.98);
  });
});

describe('synthetic fallback accounts for the GAP, not the stale ledger total (codex convergence review)', () => {
  it('books the remainder when a terminal rescan fails after an earlier partial was already ingested', async () => {
    // 1. A real partial fill ingests 0.01 and creates/owns a body — no
    //    getOrderFills failure yet.
    // 2. A later TERMINAL poll reports 0.03 total filled, but getOrderFills
    //    now fails (both the initial call and its 2s-delayed retry) — the
    //    old fallback reduced to the stale ledger-only total (0.01),
    //    shouldSkipBuyRecommit saw "already owned, nothing new ingested",
    //    and retired the order without ever booking the remaining 0.02.
    const orderId = 'gap-order-1';
    let getOrderFillsCalls = 0;
    const adapter = {
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOrderFills: async () => {
        getOrderFillsCalls++;
        if (getOrderFillsCalls === 1) {
          return [{ tradeId: 'gap-t1', orderId, side: 'buy', size: 0.01, price: 2000, tradeTime: new Date().toISOString(), netFee: 0 }];
        }
        throw new Error('trade scan unavailable');
      },
    };
    const eng = makeEngine(adapter);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];

    await handleFill(eng, {
      orderId, side: 'buy', status: 'PARTIALLY_FILLED',
      filledSize: 0.01, filledValue: 20, averageFilledPrice: 2000, isPartialFill: true,
    });

    const afterPartial = eng._getPositionState().celestialBodies.find(b => (b.sourceOrderIds || []).includes(orderId));
    assert.ok(afterPartial, 'the partial fill must create/own a body');
    assert.ok(Math.abs(afterPartial.assetQty - 0.01) < 1e-8, `body should hold the 0.01 partial, got ${afterPartial.assetQty}`);

    // Terminal poll: order status now reports the full 0.03, but every
    // getOrderFills call from here on fails.
    await handleFill(eng, {
      orderId, side: 'buy', status: 'FILLED',
      filledSize: 0.03, filledValue: 60, averageFilledPrice: 2000, isPartialFill: false,
    });

    assert.equal(getOrderFillsCalls, 3, 'one partial fetch, one terminal fetch and one delayed retry');
    const afterTerminal = eng._getPositionState().celestialBodies.find(b => (b.sourceOrderIds || []).includes(orderId));
    assert.ok(afterTerminal, 'the body must still exist after the terminal rescan failure');
    assert.ok(
      Math.abs(afterTerminal.assetQty - 0.03) < 1e-8,
      `the body must reflect the FULL 0.03 (the gap must be booked, not dropped or double-counted) — got ${afterTerminal.assetQty}`,
    );
  });

  it('books the unbooked FEE DELTA on the synthesized gap, not zero, when a prior partial already booked its own fee (codex convergence review, round 5)', async () => {
    // fillData.totalFees is CUMULATIVE for the whole order (Coinbase's
    // getOrder() reports the running total, not a per-poll delta). The
    // prior version zeroed the synthetic gap's fee whenever a prior
    // partial already existed in the ledger ("already carries its own
    // fee"), which silently dropped the NEW tranche's fee to $0 instead
    // of crediting the unbooked delta (cumulative minus what's already
    // booked).
    const orderId = 'gap-fee-1';
    let getOrderFillsCalls = 0;
    const adapter = {
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOrderFills: async () => {
        getOrderFillsCalls++;
        if (getOrderFillsCalls === 1) {
          // First tranche: 0.01 @ 2000, fee 0.02 already booked for real.
          return [{ tradeId: 'gap-fee-t1', orderId, side: 'buy', size: 0.01, price: 2000, tradeTime: new Date().toISOString(), netFee: 0.02 }];
        }
        throw new Error('trade scan unavailable');
      },
    };
    const eng = makeEngine(adapter);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];

    await handleFill(eng, {
      orderId, side: 'buy', status: 'PARTIALLY_FILLED',
      filledSize: 0.01, filledValue: 20, averageFilledPrice: 2000, isPartialFill: true,
    });

    // Terminal poll: order status now reports the full 0.03 filled with a
    // CUMULATIVE totalFees of 0.06 (0.02 already booked + 0.04 for the new
    // 0.02 tranche) — every getOrderFills call from here on fails.
    await handleFill(eng, {
      orderId, side: 'buy', status: 'FILLED',
      filledSize: 0.03, filledValue: 60, averageFilledPrice: 2000, totalFees: 0.06, isPartialFill: false,
    });

    const ledgerFills = eng.getFillLedger().getFillsForOrder(orderId);
    const syntheticFill = ledgerFills.find(f => f.tradeId.startsWith('synthetic-'));
    assert.ok(syntheticFill, 'the synthetic gap fill must have been ingested');
    assert.ok(
      Math.abs(syntheticFill.netFee - 0.04) < 1e-8,
      `the synthetic gap must book the unbooked fee DELTA (0.06 cumulative - 0.02 already booked = 0.04), not zero — got ${syntheticFill.netFee}`,
    );
    const totalNetFee = ledgerFills.reduce((sum, f) => sum + Number(f.netFee || 0), 0);
    assert.ok(Math.abs(totalNetFee - 0.06) < 1e-8, `the ledger's total fee for this order must equal the order's own cumulative 0.06 — got ${totalNetFee}`);
  });

  it('does NOT synthesize a gap fill for a still-live (non-terminal) advancing partial, and stays correct once the real trade arrives (Claude convergence review, round 4)', async () => {
    // A still-open partial has no "final word" the way a terminal fill
    // does — a LATER poll can still bring the real trade with a genuinely
    // different tradeId. Synthesizing a phantom gap fill for it (as an
    // earlier round of this fix did, gating only on the SIZE gap, not on
    // terminal status) creates a row nothing ever retires: once the real
    // trade lands under its own tradeId, the body/ledger over-state by
    // the phantom's size, since ingestFill's tradeId dedup can't know the
    // synthetic row and the real trade represent the same underlying fill.
    const orderId = 'gap-nonterminal-1';
    let getOrderFillsCalls = 0;
    const adapter = {
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOrderFills: async () => {
        getOrderFillsCalls++;
        if (getOrderFillsCalls === 1) {
          // Poll 1: first tranche, real trade.
          return [{ tradeId: 'real-t1', orderId, side: 'buy', size: 0.01, price: 2000, tradeTime: new Date().toISOString(), netFee: 0 }];
        }
        if (getOrderFillsCalls <= 3) {
          // Poll 2 (still PARTIALLY_FILLED — non-terminal): both attempts fail.
          throw new Error('trade scan unavailable');
        }
        // Poll 3: the real second tranche finally shows up, under its own tradeId.
        return [
          { tradeId: 'real-t1', orderId, side: 'buy', size: 0.01, price: 2000, tradeTime: new Date().toISOString(), netFee: 0 },
          { tradeId: 'real-t2', orderId, side: 'buy', size: 0.01, price: 2000, tradeTime: new Date().toISOString(), netFee: 0 },
        ];
      },
    };
    const eng = makeEngine(adapter);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];

    await handleFill(eng, {
      orderId, side: 'buy', status: 'PARTIALLY_FILLED',
      filledSize: 0.01, filledValue: 20, averageFilledPrice: 2000, isPartialFill: true,
    });
    const bodyId = () => eng._getPositionState().celestialBodies.find(b => (b.sourceOrderIds || []).includes(orderId));
    assert.ok(Math.abs(bodyId().assetQty - 0.01) < 1e-8, 'after poll 1 the body holds the real 0.01 tranche');

    // Poll 2: order advanced to 0.02 (STILL PARTIALLY_FILLED — not
    // terminal), but getOrderFills fails both attempts. Must NOT synthesize.
    await handleFill(eng, {
      orderId, side: 'buy', status: 'PARTIALLY_FILLED',
      filledSize: 0.02, filledValue: 40, averageFilledPrice: 2000, isPartialFill: true,
    });
    assert.ok(
      Math.abs(bodyId().assetQty - 0.01) < 1e-8,
      `a non-terminal partial whose rescan failed must stay retryable, not synthesize a phantom gap — got ${bodyId().assetQty}`,
    );

    // Poll 3: still 0.02, getOrderFills now succeeds with the real trades.
    await handleFill(eng, {
      orderId, side: 'buy', status: 'FILLED',
      filledSize: 0.02, filledValue: 40, averageFilledPrice: 2000, isPartialFill: false,
    });
    assert.ok(
      Math.abs(bodyId().assetQty - 0.02) < 1e-8,
      `once the real trade arrives the body must reflect the true 0.02, not be over-stated by a phantom gap — got ${bodyId().assetQty}`,
    );
  });

  it('does not credit the body for a gap fill whose ingest reports an already-seen duplicate, and does not commit a zero-value body either (Claude convergence review, round 4; Claude delta review, round 6)', async () => {
    // Defensive coverage for handleOrderFillImpl's own bookkeeping: if
    // fillLedger.ingestFill reports the synthetic gap row as an
    // already-seen duplicate (result.fill === null — e.g. a race with
    // another pass that landed the identical row first), the gap fill
    // must NOT be credited to fillsToAggregate/ingestedFills, since
    // nothing new actually entered the ledger this pass. An earlier round
    // of this fix fell back to the raw, never-ingested syntheticFill
    // object in that case, letting the body absorb size the ledger never
    // recorded. A LATER round found that even after that fix, the resulting
    // empty fillsToAggregate still fell through into committing a
    // ZERO-value body (assetQty/costBasis 0, cycleBuys incremented,
    // lastEntryPrice 0, buy_filled emitted) — this is a TERMINAL fill (no
    // later poll will ever supersede it), so the fix now throws instead of
    // committing nothing, giving the bounded engine-level retry a chance to
    // recover it.
    const orderId = 'gap-dup-1';
    const adapter = {
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOrderFills: async () => { throw new Error('trade scan unavailable'); },
    };
    const eng = makeEngine(adapter);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];
    const cycleBuysBefore = pos.cycleBuys;

    const ledger = eng.getFillLedger();
    const originalIngestFill = ledger.ingestFill;
    let syntheticIngestAttempts = 0;
    ledger.ingestFill = (fill, placedAt) => {
      if (typeof fill.tradeId === 'string' && fill.tradeId.startsWith('synthetic-')) {
        syntheticIngestAttempts++;
        return { fill: null, ingested: false };
      }
      return originalIngestFill(fill, placedAt);
    };

    try {
      await assert.rejects(
        handleFill(eng, {
          orderId, side: 'buy', status: 'FILLED',
          filledSize: 100, filledValue: 200000, averageFilledPrice: 2000, isPartialFill: false,
        }),
        /No fills available to book/,
        'a terminal fill with nothing to book (duplicate gap ingest) must throw, not silently commit a zero-value body',
      );
    } finally {
      ledger.ingestFill = originalIngestFill;
    }

    assert.ok(syntheticIngestAttempts >= 1, 'must have attempted to ingest the synthetic gap fill');
    const body = eng._getPositionState().celestialBodies.find(b => (b.sourceOrderIds || []).includes(orderId));
    assert.equal(body, undefined, 'must not create a body — zero-value or otherwise — when nothing was actually booked');
    assert.equal(pos.cycleBuys, cycleBuysBefore, 'cycleBuys must not advance for a pass with nothing booked');
  });

  it('does not commit a zero-value body for a genuinely FIRST, still-live partial with no fills discoverable yet, and leaves the order retryable rather than throwing (Claude delta review, round 6)', async () => {
    // A first-ever partial for an orderId with NO prior ledger rows, whose
    // getOrderFills throws on both the initial attempt and
    // handleOrderFillImpl's own 2s retry. Gap synthesis correctly does not
    // apply (status is non-terminal — a later poll can still bring the
    // real trade), so there is nothing at all to book this pass. Before
    // this fix, fillsToAggregate fell through empty and still committed: a
    // body with assetQty/costBasis 0, cycleBuys incremented,
    // lastEntryPrice set to 0, and a buy_filled event emitted for a fill
    // that never actually landed — and findMergeTarget was then free to
    // cancel/re-place a REAL body's TP against that phantom's bogus 0
    // price. Unlike the terminal case, this must NOT throw — the order
    // stays tracked (keepEntryTracked, since isPartialFill is true) and is
    // simply retried on the next poll/reconcile.
    const orderId = 'first-partial-empty-1';
    const adapter = {
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOrderFills: async () => { throw new Error('trade scan unavailable'); },
    };
    const eng = makeEngine(adapter);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];
    const cycleBuysBefore = pos.cycleBuys;

    await handleFill(eng, {
      orderId, side: 'buy', status: 'PARTIALLY_FILLED',
      filledSize: 0.03, filledValue: 60, averageFilledPrice: 2000, isPartialFill: true,
    });

    const body = eng._getPositionState().celestialBodies.find(b => (b.sourceOrderIds || []).includes(orderId));
    assert.equal(body, undefined, 'must not create a body — zero-value or otherwise — from an empty aggregate');
    assert.equal(pos.cycleBuys, cycleBuysBefore, 'cycleBuys must not advance for a pass with nothing booked');
    assert.equal(eng.getFillLedger().getFillsForOrder(orderId).length, 0, 'no fill row — real or synthetic — was recorded for this orderId');
  });
});

describe('Gemini terminal fills with delayed fees', () => {
  for (const netFee of [0.25, 0]) {
    it(`books the sell once trade history reports its ${netFee} fee`, async () => {
      const orderId = `gemini-terminal-${netFee}`;
      let fills = [];
      const eng = makeEngine({ getOrderFills: async () => fills }, orderId, 'gemini');
      const pos = eng._getPositionState();
      const body = { id: 'gemini-body', tier: 'satellite', assetQty: 0.02,
        costBasis: 35, avgPrice: 1750, assetOnOrder: 0.02, tpOrderId: orderId,
        sourceOrderIds: [], buyOrders: [] };
      pos.celestialBodies = [body];
      const terminal = { orderId, side: 'SELL', status: 'FILLED', filledSize: 0.02,
        filledValue: 40, averageFilledPrice: 2000, totalFees: 0 };
      const ledger = eng.getFillLedger();
      const initialCapital = eng._getConfig().maxUsdcDeployed;

      await handlePolledFill(eng, orderId, terminal);
      assert.deepEqual(ledger.getFillsForOrder(orderId), []);
      assert.deepEqual(pos.celestialBodies, [body]);
      assert.equal(pos.realizedPnL, 0);
      assert.equal(eng._getConfig().maxUsdcDeployed, initialCapital);
      assert.equal(eng._test.getIncompleteFillRetryCount(orderId), 1);

      fills = [{ tradeId: `${orderId}-trade`, orderId, side: 'sell', size: 0.02,
        price: 2000, netFee, tradeTime: new Date().toISOString() }];
      await advanceClock(5);
      const rows = ledger.getFillsForOrder(orderId);
      assert.deepEqual(rows.map(row => [row.tradeId, row.netFee]), [[fills[0].tradeId, netFee]]);
      assert.equal(pos.realizedPnL, 5 - netFee);
      assert.equal(eng._getConfig().maxUsdcDeployed, initialCapital + 5 - netFee);
      assert.equal(eng._test.getIncompleteFillRetryCount(orderId), 0);
    });
  }
});

describe('incompleteFills engine-level retry (issue #679 follow-up)', () => {
  for (const emptyResult of ['empty', 'throwing']) {
    it(`waits for the exact fallback deadline after an initially ${emptyResult} fetch`, async () => {
      const orderId = `fallback-clock-${emptyResult}`;
      let calls = 0;
      const eng = makeEngine({ getOrderFills: async () => {
        calls++;
        if (calls === 1) {
          if (emptyResult === 'throwing') throw incompleteFillsError();
          return [];
        }
        return [{ tradeId: `${orderId}-real`, orderId, side: 'buy', size: 1.5,
          price: 2000, tradeTime: new Date().toISOString(), netFee: 0 }];
      } }, orderId);
      let deadlineChecks = 0;
      await runFillPass(() => eng._test.handleOrderFill(filledBuyStatus(orderId)), () => {
        deadlineChecks++;
        assert.equal(calls, 1, 'only the initial fetch runs before the deadline');
        assert.deepEqual(eng.getFillLedger().getFillsForOrder(orderId), []);
        assert.deepEqual(eng._getPositionState().celestialBodies, []);
      });
      assert.equal(deadlineChecks, 2, 'state checked initially and one millisecond before retry');
      assert.equal(calls, 2, 'exactly one second fetch after advancing to 2,000ms');
      assert.equal(eng.getFillLedger().getFillsForOrder(orderId).length, 1);
      assert.equal(eng._getPositionState().celestialBodies[0].assetQty, 1.5);
    });
  }

  it('a persistently-incomplete getOrderFills still succeeds via the order-status fallback, with no engine-level retry needed', async () => {
    // handleOrderFillImpl's own order-status synthetic-fill fallback (a
    // sibling fix to this one) already absorbs a getOrderFills rejection
    // when order status (filledSize + averageFilledPrice, known independent
    // of the failed call) is usable — so the common case never needs to
    // reach this engine-level retry mechanism at all.
    let calls = 0;
    const adapter = { getOrderFills: async () => { calls++; throw incompleteFillsError(); } };
    const eng = makeEngine(adapter);
    const orderId = 'order-fallback-1';
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];

    await handlePolledFill(eng, orderId, filledBuyStatus(orderId));

    assert.equal(calls, 2, 'getOrderFills is attempted (and its own internal empty-rawFills retry runs) before falling back');
    assert.equal(eng._test.getIncompleteFillRetryCount(orderId), 0, 'no engine-level retry needed — the fallback already succeeded');
  });

  it('a non-getOrderFills failure on a terminal fill still gets a bounded engine-level retry, then gives up cleanly', async () => {
    // Codex + coordinator review: the engine-level retry originally only
    // fired for an err.incompleteFills-flagged error, but a terminal fill
    // (already removed from orderExecutor's pendingOrders before this
    // callback runs) has the identical "next reconcile can't rediscover it"
    // problem for ANY failure, not just a getOrderFills one — e.g. a
    // rethrown order-detail/status lookup failure carries no such flag, and
    // neither does a downstream placement failure. The gate is now
    // isTerminal (FILLED/CANCELLED), not the error type.
    let calls = 0;
    const adapter = {
      getOrderFills: async () => [{ tradeId: 't1', orderId: 'order-exhaust-1', side: 'buy', size: 1.5, price: 2000, tradeTime: new Date().toISOString(), netFee: 0 }],
    };
    const eng = makeEngine(adapter);
    // orderExecutor.handleOrderFill (the retirement call at the end of the
    // buy branch) is a reliable throw point that is NOT internally swallowed
    // the way a TP-placement failure is (that path logs and lets the body
    // persist without a TP instead of propagating) — good for isolating the
    // retry mechanism itself from unrelated pipeline resilience.
    eng._test.setOrderExecutor(makeExecutor({
      handleOrderFill: () => { calls++; throw new Error('executor retirement failed'); },
    }));
    const orderId = 'order-exhaust-1';
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];

    await handlePolledFill(eng, orderId, filledBuyStatus(orderId));
    assert.equal(calls, 1, 'the initial attempt finishes before the retry deadline');
    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal(eng._test.getIncompleteFillRetryCount(orderId), attempt);
      await advanceClock(4);
      assert.equal(calls, attempt, 'no retry before its five-millisecond deadline');
      await advanceClock(1);
      assert.equal(calls, attempt + 1, 'one retry at each deadline');
    }
    await advanceClock(100);

    assert.equal(calls, 4, 'must attempt the initial call plus every configured retry, then stop');
    assert.equal(eng._test.getIncompleteFillRetryCount(orderId), 0, 'the retry counter must be cleared once exhausted, not leaked');
  });

  it('a non-getOrderFills failure on a terminal fill recovers and stops retrying once a later attempt succeeds', async () => {
    let calls = 0;
    const adapter = {
      getOrderFills: async () => [{ tradeId: 't1', orderId: 'order-recover-1', side: 'buy', size: 1.5, price: 2000, tradeTime: new Date().toISOString(), netFee: 0 }],
    };
    const eng = makeEngine(adapter);
    eng._test.setOrderExecutor(makeExecutor({
      handleOrderFill: () => {
        calls++;
        if (calls < 3) throw new Error('executor retirement failed');
      },
    }));
    const orderId = 'order-recover-1';
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [];

    await handlePolledFill(eng, orderId, filledBuyStatus(orderId));
    assert.equal(calls, 1);
    for (let attempt = 1; attempt <= 2; attempt++) {
      assert.equal(eng._test.getIncompleteFillRetryCount(orderId), attempt);
      await advanceClock(4);
      assert.equal(calls, attempt, 'no retry before its five-millisecond deadline');
      await advanceClock(1);
      assert.equal(calls, attempt + 1);
    }
    await advanceClock(100);

    assert.equal(calls, 3, 'must stop retrying as soon as a call succeeds');
    assert.equal(eng._test.getIncompleteFillRetryCount(orderId), 0, 'the retry counter must be cleared on success');
  });
});

describe('advancing retry books earlier unsettled tranches (#1021)', () => {
  const fs = require('fs');
  const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-8,
    `${label}: expected ${expected}, got ${actual}`);
  const execution = (orderId, tradeId) => ({ tradeId, orderId, side: 'buy', size: 0.01,
    price: 2000, netFee: 0, tradeTime: new Date().toISOString() });
  const status = (orderId, fills, terminal = false) => ({
    orderId, side: 'buy', status: terminal ? 'FILLED' : 'PARTIALLY_FILLED', isPartialFill: !terminal,
    filledSize: Number((fills.length * 0.01).toFixed(8)), filledValue: fills.length * 20,
    averageFilledPrice: 2000, totalFees: 0, confirmedFills: fills,
  });

  // A: booked. B: ingested, then the pass fails before its body booking.
  // C: a newer execution arrives before any retry (the advancing retry).
  const setup = (pair, orderId) => {
    let tpCount = 0;
    let cancelFailures = 0;
    const eng = makeEngine({ getOrder: async () => ({ status: 'OPEN', filledSize: 0 }) }, pair);
    eng._test.setOrderExecutor(makeExecutor({
      cancelBodyTpOrder: async () => {
        if (cancelFailures > 0) { cancelFailures--; throw new Error('cancel transiently failed'); }
        return { cancelled: true };
      },
      placeBodyTpOrder: async () => ({ success: true, orderId: `${orderId}-tp-${++tpCount}` }),
    }));
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId, assetQty: 0.05, sizeUsdc: 100, placedAt: Date.now() }];
    const body = () => {
      const owners = pos.celestialBodies.filter(b => (b.buyOrders || []).some(bo => bo.orderId === orderId));
      assert.equal(owners.length, 1, 'one body owns the order');
      return owners[0];
    };
    return { eng, pos, body, tpCount: () => tpCount, failNextCancel: () => { cancelFailures = 1; } };
  };

  const assertBooked = ({ eng, pos, body }, orderId) => {
    const ledgerQty = eng.getFillLedger().getFillsForOrder(orderId).reduce((s, f) => s + f.size, 0);
    near(ledgerQty, 0.03, 'ledger quantity');
    near(body().assetQty, 0.03, 'body quantity');
    near(body().costBasis, 60, 'body cost');
    near(body().buyOrders.filter(bo => bo.orderId === orderId).reduce((s, bo) => s + bo.assetQty, 0), 0.03,
      'body tranches');
    assert.equal(pos.cycleBuys, 1, 'one buy order is one cycle buy');
  };

  it('a failed TP cancellation followed by a newer execution books the retained tranche once', async () => {
    const orderId = 'advancing-cancel-buy';
    const fixture = setup('__testadvancingcancel__', orderId);
    const { eng, pos, body } = fixture;
    const [a, b, c] = ['a', 'b', 'c'].map(id => execution(orderId, `${orderId}-${id}`));

    await eng._test.handleOrderFill(status(orderId, [a]));
    near(body().assetQty, 0.01, 'A booked');

    fixture.failNextCancel();
    await assert.rejects(eng._test.handleOrderFill(status(orderId, [a, b])), /cancel transiently failed/);
    near(body().assetQty, 0.01, 'B not booked by the failed pass');

    const tpBeforeRetry = fixture.tpCount();
    await eng._test.handleOrderFill(status(orderId, [a, b, c]));
    assertBooked(fixture, orderId);
    assert.equal(fixture.tpCount(), tpBeforeRetry + 1, 'one right-sized TP for the grown body');
    assert.ok(body().assetOnOrder > 0.02 && body().assetOnOrder <= 0.03, 'TP sized from the full 0.03 body');
    const entry = pos.pendingEntryOrders.find(e => e.orderId === orderId);
    near(entry.assetQty, 0.02, 'entry remainder shrinks by every booked tranche');
    near(entry.sizeUsdc, 40, 'entry cost shrinks by every booked tranche');

    // Replays — same partial, then terminal — grow nothing.
    const tpAfterGrowth = fixture.tpCount();
    await eng._test.handleOrderFill(status(orderId, [a, b, c]));
    await eng._test.handleOrderFill(status(orderId, [a, b, c], true));
    assertBooked(fixture, orderId);
    assert.equal(fixture.tpCount(), tpAfterGrowth, 'replays place no further TP');
    assert.equal(pos.pendingEntryOrders.some(e => e.orderId === orderId), false, 'terminal replay retires the entry');
    for (const row of eng.getFillLedger().getFillsForOrder(orderId)) {
      assert.equal(row.bodyId, body().id, `${row.tradeId} is linked to the body that booked it`);
    }
  });

  it('a ledger publication failure followed by a newer execution books the retained tranche once', async () => {
    const pair = '__testadvancingpublish__';
    const orderId = 'advancing-publish-buy';
    const fixture = setup(pair, orderId);
    const { eng, body } = fixture;
    const [a, b, c] = ['a', 'b', 'c'].map(id => execution(orderId, `${orderId}-${id}`));

    await eng._test.handleOrderFill(status(orderId, [a]));
    const ledgerPath = path.join(isolatedData.fundDir('coinbase', pair), 'fill-ledger.json');
    const originalRename = fs.renameSync;
    const originalRenameAsync = fs.promises.rename;
    let failures = 1;
    fs.renameSync = (from, to) => {
      if (to === ledgerPath && failures > 0) {
        failures--;
        throw Object.assign(new Error('ENOSPC: ledger publication failed'), { code: 'ENOSPC' });
      }
      return originalRename(from, to);
    };
    fs.promises.rename = async (from, to) => {
      if (to === ledgerPath && failures > 0) {
        failures--;
        throw Object.assign(new Error('ENOSPC: ledger publication failed'), { code: 'ENOSPC' });
      }
      return originalRenameAsync(from, to);
    };
    try {
      await assert.rejects(eng._test.handleOrderFill(status(orderId, [a, b])), /ledger publication failed/);
    } finally {
      fs.renameSync = originalRename;
      fs.promises.rename = originalRenameAsync;
    }
    near(body().assetQty, 0.01, 'B not booked by the failed pass');

    await eng._test.handleOrderFill(status(orderId, [a, b, c]));
    assertBooked(fixture, orderId);
    await eng._test.handleOrderFill(status(orderId, [a, b, c], true));
    assertBooked(fixture, orderId);
  });

  it('overlapping passes for one buy order do not book the same tranche twice', async () => {
    const orderId = 'advancing-overlap-buy';
    const fixture = setup('__testadvancingoverlap__', orderId);
    const { eng, pos } = fixture;
    const [a, b, c] = ['a', 'b', 'c'].map(id => execution(orderId, `${orderId}-${id}`));
    await eng._test.handleOrderFill(status(orderId, [a]));

    // Hold B's TP cancellation open while C's pass starts for the same order.
    let releaseCancel;
    const cancelHeld = new Promise(resolve => { releaseCancel = resolve; });
    let held = false;
    eng._test.setOrderExecutor(makeExecutor({
      cancelBodyTpOrder: async () => {
        if (!held) { held = true; await cancelHeld; }
        return { cancelled: true };
      },
      placeBodyTpOrder: async () => ({ success: true, orderId: `${orderId}-tp-${Math.random()}` }),
    }));
    const first = eng._test.handleOrderFill(status(orderId, [a, b]));
    await drainPromises();
    assert.equal(held, true, 'the first pass is frozen inside its TP cancel');
    const second = eng._test.handleOrderFill(status(orderId, [a, b, c]));
    await drainPromises();
    releaseCancel();
    await Promise.all([first, second]);
    assertBooked(fixture, orderId);
    assert.equal(pos.celestialBodies.length, 1);
  });
});

describe('synchronous order-fill evidence boundary (#1005)', () => {
  const row = (orderId, suffix = 'valid') => ({ tradeId: `${orderId}-${suffix}`, orderId,
    side: 'buy', size: 0.01, price: 2000, netFee: 0.02,
    tradeTime: '2026-01-01T00:00:01.000Z' });
  const status = (orderId, confirmedFills) => ({ orderId, side: 'buy', status: 'FILLED',
    filledSize: 0.01, filledValue: 20, totalFees: 0.02, confirmedFills });
  const bodyFor = (eng, orderId) => eng._getPositionState().celestialBodies
    .find(body => body.sourceOrderIds.includes(orderId));

  for (const confirmed of [true, false]) {
    it(`ingests ${confirmed ? 'confirmed' : 'fetched'} row objects synchronously before booking`, async () => {
      const orderId = `evidence-${confirmed ? 'confirmed' : 'fetched'}`;
      const fills = [row(orderId)];
      const calls = [];
      const eng = makeEngine({ getOrderFills: async id => {
        assert.equal(id, orderId);
        calls.push('fetch');
        return fills;
      } }, orderId);
      const ledger = eng.getFillLedger();
      const cycleId = ledger.getCurrentCycleId();
      const originalIngest = ledger.ingestFill;
      const originalAggregate = ledger.aggregateFills;
      let normalizedRow;
      ledger.ingestFill = (fill, placedAt) => {
        assert.equal(fill, fills[0], 'the original raw row reaches ingestion');
        assert.equal(placedAt, 1767225600000);
        calls.push('ingest');
        queueMicrotask(() => calls.push('microtask'));
        const result = originalIngest(fill, placedAt);
        normalizedRow = result.fill;
        return result;
      };
      ledger.aggregateFills = bookable => {
        assert.equal(bookable[0], normalizedRow, 'booking uses the normalized ledger object');
        assert.equal(calls.includes('microtask'), false, 'no scheduling boundary between ingest and booking');
        calls.push('aggregate');
        return originalAggregate(bookable);
      };
      eng._test.setOrderExecutor(makeExecutor({
        getOrderPlacedAt: () => 1767225600000,
        placeBodyTpOrder: async () => {
          calls.push('place-tp');
          return { success: true, orderId: `${orderId}-tp` };
        },
      }));
      const pos = eng._getPositionState();
      pos.pendingEntryOrders = [{ orderId, assetQty: 0.01, sizeUsdc: 20 }];
      await handleFill(eng, status(orderId, confirmed ? fills : undefined));
      assert.deepEqual(calls.slice(0, confirmed ? 2 : 3), confirmed
        ? ['ingest', 'aggregate'] : ['fetch', 'ingest', 'aggregate']);
      assert.ok(calls.indexOf('place-tp') > calls.indexOf('aggregate'));
      assert.equal(bodyFor(eng, orderId).assetQty, 0.01);
      assert.equal(bodyFor(eng, orderId).costBasis, 20.02);
      assert.equal(ledger.getFillsForOrder(orderId)[0].cycleId, cycleId);
      assert.equal(ledger.getFillsForOrder(orderId)[0].netFee, 0.02);
      assert.deepEqual(pos.pendingEntryOrders, []);
    });
  }

  it('skips typed invalid rows while booking valid evidence with its fees and cycle', async () => {
    const orderId = 'evidence-mixed';
    const valid = row(orderId);
    const invalid = { ...row(orderId, 'invalid'), size: -1 };
    const eng = makeEngine({ getOrderFills: async () => assert.fail('confirmed rows bypass fetching') }, orderId);
    const ledger = eng.getFillLedger();
    const cycleId = ledger.getCurrentCycleId();
    await handleFill(eng, status(orderId, [invalid, valid]));
    const rows = ledger.getFillsForOrder(orderId);
    assert.deepEqual(rows.map(fill => fill.tradeId), [valid.tradeId]);
    assert.equal(rows[0].cycleId, cycleId);
    assert.equal(rows[0].netFee, 0.02);
    assert.equal(bodyFor(eng, orderId).assetQty, 0.01);
    assert.equal(bodyFor(eng, orderId).costBasis, 20.02);
  });

  it('propagates nonvalidation ingestion errors unchanged and allows the same execution to retry', async () => {
    const orderId = 'evidence-ingest-error';
    const fills = [row(orderId)];
    const eng = makeEngine({}, orderId);
    const ledger = eng.getFillLedger();
    const original = ledger.ingestFill;
    const failure = new Error('ledger write unavailable');
    ledger.ingestFill = () => { throw failure; };
    await assert.rejects(handleFill(eng, status(orderId, fills)), error => error === failure);
    assert.deepEqual(ledger.getFillsForOrder(orderId), []);
    assert.equal(bodyFor(eng, orderId), undefined);
    ledger.ingestFill = original;
    await handleFill(eng, status(orderId, fills));
    assert.equal(bodyFor(eng, orderId).assetQty, 0.01);
    assert.equal(bodyFor(eng, orderId).costBasis, 20.02);
    assert.equal(ledger.getFillsForOrder(orderId).length, 1);
  });

  it('books persisted all-duplicate evidence after a booking failure without double counting replay', async () => {
    const orderId = 'evidence-booking-retry';
    const fills = [row(orderId)];
    const calls = [];
    const eng = makeEngine({ getOrderFills: async () => { calls.push('fetch'); return fills; } }, orderId);
    const ledger = eng.getFillLedger();
    const original = ledger.aggregateFills;
    const failure = new Error('booking unavailable');
    ledger.aggregateFills = () => { throw failure; };
    await assert.rejects(handleFill(eng, status(orderId)), error => error === failure);
    assert.equal(bodyFor(eng, orderId), undefined);
    assert.equal(ledger.getFillsForOrder(orderId).length, 1);
    ledger.persist();
    ledger.load();
    const persisted = ledger.getFillsForOrder(orderId)[0];
    ledger.aggregateFills = bookable => {
      assert.equal(bookable[0], persisted, 'all-duplicate fallback retains ledger row identity');
      calls.push('aggregate');
      return original(bookable);
    };
    await handleFill(eng, status(orderId));
    await handleFill(eng, status(orderId));
    assert.deepEqual(calls, ['fetch', 'fetch', 'aggregate', 'fetch']);
    assert.equal(ledger.getFillsForOrder(orderId).length, 1);
    assert.equal(bodyFor(eng, orderId).assetQty, 0.01);
    assert.equal(bodyFor(eng, orderId).costBasis, 20.02);
    assert.equal(eng._getPositionState().cycleBuys, 1);
  });
});
