// @ts-check
//
// Upgrade-scenario coverage for issue #756: a fund upgrading from a pre-#671
// engine can hold an entry order whose tranches are split between a live
// body and the fill ledger alone.
//
// The live run booked tranche t1 into body B. A pre-#671 restart then found
// the entry still open and ingested its offline tranche t2 straight into the
// ledger, without booking it into any body (and without shrinking the
// persisted entry). On the next boot, annotation repair stamps B onto every
// row of the order (t2 included), and handleOrderFill sees only duplicate
// rows of an order a body owns, so it skips — t2 is in no body and no TP
// covers it.
//
// Each case writes that pre-#671 state to disk (fill-ledger.json +
// regime-state.json) and boots the real engine on it.
//
// Disk safety: throwaway pairs live under a disposable temp root, removed
// in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-startup-owned-entry-unbooked-test');

// Neutralize the size optimizer's shared-config write BEFORE regime-engine
// is required (it destructures updateRegimeConfig at load).
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

// Stub the real WebSocket feed so start() never opens a network connection.
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createEntryTrancheRecovery } = require('../src/regime/regime-entry-tranche-recovery');
const { measureUnbookedOrderQty } = require('../src/regime/regime-pure-helpers');
const { createFillLedger } = require('../src/ledger/fill-ledger');
const { saveFundRegimeState, loadRegimeState, createInitialRegimePositionState } = require('../src/regime/regime-state-store');
const { tradeEvents } = require('../src/trade-events');
const fs = require('node:fs');
const path = require('node:path');

const engines = [];
after(async () => {
  for (const eng of engines) {
    await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolatedData.cleanup();
});

const EXCHANGE = 'coinbase';
const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');
const ORDER_ID = 'entry-756';
const BODY_TP = 'tp-body-b';
const PRICE = 50000;
const near = (a, b) => Math.abs(a - b) < 1e-9;

const buyRow = (tradeId, size, ageMs) => ({
  tradeId, orderId: ORDER_ID, side: 'buy', size, price: PRICE, netFee: 0,
  tradeTime: new Date(Date.now() - ageMs).toISOString(),
});
const T1 = buyRow('entry-756-t1', 0.004, 50000);
const T2 = buyRow('entry-756-t2', 0.006, 40000);
const T3 = buyRow('entry-756-t3', 0.01, 20000);

/**
 * Body B as a pre-#607 engine persisted it: one tranche of the entry order,
 * no consumedQty, a resting TP.
 * @param {number} qty
 * @param {Object} [extra]
 */
const legacyBody = (qty, extra = {}) => ({
  id: 'body-b-756',
  tier: 'satellite',
  assetQty: qty,
  costBasis: qty * PRICE,
  avgPrice: PRICE,
  tpOrderId: BODY_TP,
  tpPrice: 51000,
  assetOnOrder: qty,
  createdAt: Date.now() - 45000,
  lastMergedAt: Date.now() - 45000,
  sourceOrderIds: [ORDER_ID],
  buyOrders: [{ orderId: ORDER_ID, price: PRICE, assetQty: qty, sizeUsdc: qty * PRICE, filledAt: Date.now() - 45000 }],
  mergeCount: 0,
  ...extra,
});

/**
 * Write a pre-#671 fund to disk: the ledger rows, then regime-state.json with
 * the given bodies and the persisted pending entry.
 * @param {string} pair
 * @param {{ ledger: (seed: ReturnType<typeof createFillLedger>) => void, bodies: Object[], entry: Object, rung?: Object, records?: Object }} spec
 *   `records`: the saved purchase records (minimumBuy).
 */
const writePreFixFund = (pair, { ledger, bodies, entry, rung = null, records = {} }) => {
  const seed = createFillLedger(EXCHANGE, pair, pair, { quiet: true });
  seed.startNewCycle();
  ledger(seed);
  seed.persist();
  const totalAsset = bodies.reduce((sum, b) => sum + b.assetQty, 0);
  const totalCostBasis = bodies.reduce((sum, b) => sum + b.costBasis, 0);
  saveFundRegimeState(EXCHANGE, pair, {
    position: {
      ...require('../src/regime/regime-state-store').createInitialRegimePositionState(),
      totalAsset,
      totalCostBasis,
      avgCostBasis: totalAsset > 0 ? totalCostBasis / totalAsset : 0,
      assetOnOrder: bodies.reduce((sum, b) => sum + b.assetOnOrder, 0),
      cycleBuys: 1,
      cyclesCompleted: 0,
      realizedPnL: 0,
      realizedAssetPnL: 0,
      lastEntryPrice: PRICE,
      lastEntryTime: Date.now() - 45000,
      activeCycleId: seed.getCurrentCycleId(),
      celestialBodies: bodies,
      pendingEntryOrders: entry ? [entry] : [],
      ...(rung && { ladderActive: true, pendingLadderOrders: [rung] }),
      ...records,
    },
    regime: null,
  });
};

/**
 * Boot the real engine on the on-disk fund, with a stub exchange.
 * @param {string} pair
 * @param {{ openOrders: Object[], orders: Object<string, Object>, fills: Object[] }} exchange
 *   `orders` answers getOrder by id (anything else reads as a resting TP).
 */
const bootEngine = async (pair, exchange, { trackerIngested = false } = {}) => {
  const eng = createRegimeEngine(EXCHANGE, pair, { dryRun: false, productId: pair }, {});
  const adapter = {
    getProductIncrements: async () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
    getCurrentPrice: async () => PRICE,
    // Engine entries carry the fund tag; startup only acts on tagged orphans (#2574).
    getOpenOrders: async () => exchange.openOrders.map(o => ({ clientOrderId: createEngineClientOrderId(EXCHANGE, pair), ...o })),
    getAccountBalance: async () => ({ available: 0, hold: 0 }),
    getOrder: async (id) => exchange.orders[id] || { orderId: id, status: 'OPEN', filledSize: 0 },
    getOrderFills: async (id) => exchange.fills.filter(f => f.orderId === id),
    cancelOrder: async () => ({ success: true }),
    loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
  };
  eng._test.setAdapter(adapter);
  const placedTps = [];
  let tpSeq = 0;
  eng._test.setOrderExecutor({
    setPriceIncrement: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    restorePendingOrder: () => {},
    restoreBodyTpOrder: () => {},
    markSettled: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    handleOrderFill: () => {},
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    getPendingEntries: () => [],
    placeBodyTpOrder: async (qty, price, bodyId) => {
      const orderId = `tp-new-${++tpSeq}`;
      placedTps.push({ bodyId, qty, orderId });
      return { success: true, orderId };
    },
    removeBodyTracking: () => {},
    exportState: () => ({}),
    cancelAllEntries: async () => {},
    cancelAllLadderOrders: async () => {},
    handleOrderCancel: () => {},
  });
  if (trackerIngested) {
    // While the engine was down, the stopped-fund order tracker ingested the
    // open entry's fills into the ledger without booking them.
    const ledger = eng.getFillLedger();
    for (const order of exchange.openOrders) {
      for (const fill of exchange.fills.filter(f => f.orderId === order.orderId)) ledger.ingestFill(fill, null, { skipPersist: true });
    }
    ledger.persist();
  }
  engines.push(eng);
  const result = await eng.start();
  assert.equal(result.success, true, `start() must succeed: ${result.error}`);
  return { eng, placedTps };
};

/**
 * Leave a pre-#2736 closed-trades.json on disk. Recovery no longer reads it
 * (issue #2777), so a record in it proves nothing.
 * @param {string} pair
 * @param {Object[]} trades
 */
const writeRetiredClosedTrades = (pair, trades) => {
  const file = path.join(isolatedData.fundDir(EXCHANGE, pair), 'closed-trades.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(trades));
  return file;
};

/** Stop a booted engine so the next boot reads what it persisted. */
const shutdown = async (eng) => {
  await eng.stop();
  eng._test.clearTimers();
};

const heldBy = (pos) => (pos.celestialBodies || [])
  .filter(b => (b.buyOrders || []).some(bo => bo.orderId === ORDER_ID))
  .reduce((sum, b) => sum + b.assetQty, 0);
/** Quantity of the order the bodies' tranches record. */
const bookedQty = (pos) => (pos.celestialBodies || [])
  .flatMap(b => b.buyOrders || [])
  .filter(bo => bo.orderId === ORDER_ID)
  .reduce((sum, bo) => sum + bo.assetQty, 0);
const entryOf = (pos) => (pos.pendingEntryOrders || []).find(e => e.orderId === ORDER_ID);

/** The entry still resting: placed 0.02, t1 + t2 = 0.01 filled. */
const OPEN_ENTRY = {
  orderId: ORDER_ID, side: 'BUY', status: 'OPEN', price: PRICE, size: 0.01, originalSize: 0.02,
  filledSize: 0.01, filledValue: 500, averageFilledPrice: PRICE,
  createdTime: new Date(Date.now() - 60000).toISOString(),
};

/**
 * The common pre-#671 fund: B booked t1 (the live path shrank the entry to
 * 0.016); the old restart ingested t2 into the ledger alone.
 * @param {string} pair
 * @param {Object} [opts]
 */
const writeSplitFund = (pair, { bodyExtra = {}, records = {}, ledgerExtra = (_seed) => {}, t1Annotation = { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP } } = {}) => {
  writePreFixFund(pair, {
    ledger: (seed) => {
      seed.ingestFill(T1, Date.now() - 60000);
      seed.annotateFillsByOrderId(ORDER_ID, t1Annotation);
      seed.ingestFill(T2); // pre-#671 startup ingest: no placedAt, no body
      ledgerExtra(seed);
    },
    bodies: [legacyBody(0.004, bodyExtra)],
    entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
    records,
  });
};

describe('measureUnbookedOrderQty (issue #756)', () => {
  it('reads ledger quantity beyond live tranches and recorded consumption', () => {
    const bodies = [legacyBody(0.004)];
    assert.ok(near(measureUnbookedOrderQty(bodies, ORDER_ID, { size: 0.01 }).shortfall, 0.006));
    // A #607 record of a gone body's sale explains that much of the gap.
    const withRecord = measureUnbookedOrderQty(bodies, ORDER_ID, { size: 0.01, consumedQty: 0.002 });
    assert.ok(near(withRecord.shortfall, 0.004));
    // Consumption the live tranche itself recorded explains nothing extra.
    const own = [legacyBody(0.004, { buyOrders: [{ orderId: ORDER_ID, assetQty: 0.004, consumedQty: 0.002 }] })];
    assert.ok(near(measureUnbookedOrderQty(own, ORDER_ID, { size: 0.01, consumedQty: 0.002 }).shortfall, 0.006));
  });

  it('flags an order a body references without a tranche quantity as unmeasurable', () => {
    const bodies = [legacyBody(0.004, { buyOrders: [] })];
    const m = measureUnbookedOrderQty(bodies, ORDER_ID, { size: 0.01 });
    assert.equal(m.owned, true);
    assert.equal(m.measurable, false);
  });
});

describe('startup recovery of an unbooked tranche of a body-owned entry (issue #756)', () => {
  it('books the ledger-only tranche into its own body, shrinks the entry, and is idempotent across restarts', async () => {
    const pair = '__teststartupowned756_a__';
    writeSplitFund(pair);
    const exchange = { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] };

    const { eng, placedTps } = await bootEngine(pair, exchange);
    let pos = eng._getPositionState();
    assert.ok(near(heldBy(pos), 0.01), `bodies hold t1 + t2 (got ${heldBy(pos)})`);
    const recovered = pos.celestialBodies.find(b => b.id !== 'body-b-756');
    assert.ok(recovered, 'the unbooked tranche becomes a body');
    assert.ok(near(recovered.assetQty, 0.006));
    assert.ok(near(recovered.costBasis, 300));
    assert.equal(recovered.buyOrders[0].consumedQty, 0, 'the recovered tranche is tracked per #607');
    assert.ok(placedTps.some(t => t.bodyId === recovered.id), 'the recovered body gets its own TP');
    assert.equal(pos.cycleBuys, 1, 'one order is still one cycle buy');
    assert.ok(near(entryOf(pos).assetQty, 0.01), `entry shrinks to the exchange remainder (got ${entryOf(pos).assetQty})`);
    assert.ok(near(entryOf(pos).sizeUsdc, 500));
    const pnl = eng.getFillLedger().computeRealizedFromCyclePairs();
    assert.ok(near(pnl.heldOpenAssetQty, 0.01), `ledger holds the whole order open (got ${pnl.heldOpenAssetQty})`);
    assert.equal(pos.realizedPnL, 0);

    // What was persisted is what the next boot reads.
    const disk = loadRegimeState(EXCHANGE, pair).position;
    assert.ok(near(heldBy(disk), 0.01));
    assert.ok(near(entryOf(disk).assetQty, 0.01));

    await shutdown(eng);
    const second = await bootEngine(pair, exchange);
    pos = second.eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 2, 'a restart books nothing again');
    assert.ok(near(heldBy(pos), 0.01));
    assert.ok(near(entryOf(pos).assetQty, 0.01));

    // The rest of the order fills: every unit ends up held by a body.
    exchange.fills = [T1, T2, T3];
    await second.eng._test.handleOrderFill({
      orderId: ORDER_ID, side: 'buy', status: 'FILLED',
      filledSize: 0.02, filledValue: 1000, averageFilledPrice: PRICE, isPartialFill: false,
    });
    pos = second.eng._getPositionState();
    assert.ok(near(heldBy(pos), 0.02), `bodies hold the full 0.02 (got ${heldBy(pos)})`);
    assert.equal(entryOf(pos), undefined, 'the terminal fill retires the entry');
    assert.equal(pos.cycleBuys, 1);
  });

  it('adds the recovered tranche to the purchase records once', async () => {
    const pair = '__teststartupowned756_records__';
    const [t1At, t2At, t3At] = [T1, T2, T3].map(row => Date.parse(row.tradeTime));
    const startedAt = t1At - 1000;
    // The live run recorded t1 ($200) when it booked it; t2 ($300) is in the ledger alone.
    writeSplitFund(pair, { records: {
      minimumBuy: { startedAt, boughtUsdc: 200, lastBuyAt: t1At },
    } });
    const exchange = { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] };
    const assertRecords = (position, usdc, lastBuyAt, message) => {
      assert.deepEqual(position.minimumBuy, { startedAt, boughtUsdc: usdc, lastBuyAt }, message);
    };

    const { eng } = await bootEngine(pair, exchange);
    assertRecords(eng._getPositionState(), 500, t2At, 'the repair adds t2');
    assertRecords(loadRegimeState(EXCHANGE, pair).position, 500, t2At, 'saved with the body');
    await shutdown(eng);

    const second = await bootEngine(pair, exchange);
    assertRecords(second.eng._getPositionState(), 500, t2At, 'a restart adds nothing');
    exchange.fills = [T1, T2, T3];
    await second.eng._test.handleOrderFill({
      orderId: ORDER_ID, side: 'buy', status: 'FILLED',
      filledSize: 0.02, filledValue: 1000, averageFilledPrice: PRICE, isPartialFill: false,
    });
    assertRecords(second.eng._getPositionState(), 1000, t3At, 'the finished order counts its whole cost once');
  });

  it('records a recovered tranche without a fill time as bought now', async () => {
    const pair = '__teststartupowned756_undated__';
    const undated = [T1, T2].map(row => ({ ...row, tradeTime: new Date(0).toISOString() }));
    const startedAt = Date.now();
    writePreFixFund(pair, {
      ledger: (seed) => {
        for (const row of undated) seed.ingestFill(row);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
      },
      bodies: [legacyBody(0.004)],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
      records: { minimumBuy: { startedAt, boughtUsdc: 0, lastBuyAt: null } },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: undated });
    const { minimumBuy, celestialBodies } = eng._getPositionState();
    assert.equal(minimumBuy.boughtUsdc, 300);
    assert.ok(minimumBuy.lastBuyAt >= startedAt);
    const recovered = celestialBodies.flatMap((body) => body.buyOrders ?? []).filter((buy) => Math.abs(buy.sizeUsdc - 300) < 0.01);
    assert.equal(recovered.length, 1);
    assert.ok(recovered[0].filledAt >= startedAt, 'the Daily Buy Limit counts it from now too');
  });

  it('recovers the tranche when the entry filled completely while the engine was down', async () => {
    const pair = '__teststartupowned756_b__';
    writeSplitFund(pair);
    const exchange = {
      openOrders: [],
      orders: { [ORDER_ID]: { orderId: ORDER_ID, status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: PRICE } },
      fills: [T1, T2, T3],
    };
    const { eng } = await bootEngine(pair, exchange);
    const pos = eng._getPositionState();
    assert.ok(near(heldBy(pos), 0.02), `bodies hold all three tranches (got ${heldBy(pos)})`);
    assert.equal(entryOf(pos), undefined, 'the terminal entry is retired');
    assert.equal(pos.cycleBuys, 1);
  });

  it('seals the order\'s earlier partial sale without swallowing the recovered tranche', async () => {
    const pair = '__teststartupowned756_c__';
    // B's first TP sold 0.001 of t1 (a pre-#607 partial fill: the sold
    // fraction is stamped on the order, and its link still names that TP),
    // so the #607 seal runs for this order on this boot.
    writeSplitFund(pair, {
      bodyExtra: { assetQty: 0.003, costBasis: 150, assetOnOrder: 0.003 },
      t1Annotation: { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: 'tp-body-b-old', consumedCostFraction: 0.25 },
      ledgerExtra: (seed) => {
        seed.ingestFill({ tradeId: 'tp-old-p1', orderId: 'tp-body-b-old', side: 'sell', size: 0.001, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 45000).toISOString() });
        seed.annotateFillsByOrderId('tp-body-b-old', { isBodyOwned: true, bodyId: 'body-b-756', bodyPnl: 1, bodyHoldbackAsset: 0, partialFill: true });
      },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const consumption = eng.getFillLedger().getBuyOrderConsumption(ORDER_ID);
    assert.ok(consumption.consumedBy, 'the order was sealed');
    assert.ok(near(consumption.consumedQty, 0.001), `only the sold 0.001 is consumed (got ${consumption.consumedQty})`);
    assert.ok(near(heldBy(eng._getPositionState()), 0.009), 'bodies hold the unsold 0.003 of t1 plus t2');
  });

  it('does not rebook a tranche a closed body already sold', async () => {
    const pair = '__teststartupowned756_d__';
    // t1 went to a body that sold it and closed (pre-#607: no record of
    // that); t3 filled later and is held by live body B. Nothing is
    // unbooked, though the bodies alone show 0.004 of ledger not held.
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        seed.ingestFill({ tradeId: 'tp-gone-1', orderId: 'tp-gone', side: 'sell', size: 0.004, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 30000).toISOString() });
        seed.annotateFillsByOrderId('tp-gone', { isBodyOwned: true, bodyId: 'body-gone', bodyPnl: 4, bodyHoldbackAsset: 0 });
        seed.ingestFill(buyRow('entry-756-t3', 0.006, 20000), Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
      },
      bodies: [legacyBody(0.006)],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, {
      openOrders: [OPEN_ENTRY],
      orders: {},
      fills: [T1, buyRow('entry-756-t3', 0.006, 20000)],
    });
    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 1, 'no body is created for asset that was sold');
    assert.ok(near(heldBy(pos), 0.006));
    assert.ok(near(entryOf(pos).assetQty, 0.01), 'the entry is untouched');
  });

  it('leaves the gap alone when the entry\'s own tracking cannot confirm it', async () => {
    const pair = '__teststartupowned756_e__';
    // The entry was never shrunk for t1 (a body commit that threw before the
    // shrink), so it cannot prove what the live path booked.
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
        seed.ingestFill(T2);
      },
      bodies: [legacyBody(0.004)],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.02, sizeUsdc: 1000, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 1, 'nothing is booked on unproven evidence');
    assert.ok(near(heldBy(pos), 0.004));
  });

  it('leaves the gap alone when a terminal entry\'s placed size is unknown', async () => {
    const pair = '__teststartupowned756_f__';
    writeSplitFund(pair);
    const { eng } = await bootEngine(pair, {
      openOrders: [],
      orders: { [ORDER_ID]: { orderId: ORDER_ID, status: 'CANCELLED', filledSize: 0.01, filledValue: 500, averageFilledPrice: PRICE } },
      fills: [T1, T2],
    });
    assert.ok(near(heldBy(eng._getPositionState()), 0.004), 'a cancelled order with no placed size is not guessed at');
  });
});

describe('a base-asset fee never counts as quote dollars in a recovered tranche cost (#2979)', () => {
  // The body holds t1 at a lower cost than the market price, so the residual
  // unit cost (~50667) sits above every row's quote cost (50000). Only a row
  // cost that wrongly adds the base-asset fee as dollars (up to 51000) would
  // accept that residual as the tranche's cost.
  const bookRecoveredCost = async (pair, feeAsset) => {
    const row = (t) => ({ ...t, netFee: 4, commissionAsset: feeAsset });
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(row(T1), Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
        seed.ingestFill(row(T2));
      },
      bodies: [legacyBody(0.004, { costBasis: 0.004 * 49000, avgPrice: 49000,
        buyOrders: [{ orderId: ORDER_ID, price: 49000, assetQty: 0.004, sizeUsdc: 0.004 * 49000, filledAt: Date.now() - 45000 }] })],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    return eng._getPositionState().celestialBodies.find(b => b.id !== 'body-b-756');
  };

  it('ignores a base-asset fee when bounding the residual unit cost', async () => {
    const recovered = await bookRecoveredCost('XTEST-USDC', 'XTEST');
    assert.ok(recovered, 'the unbooked tranche becomes a body');
    assert.ok(near(recovered.costBasis, 300), `falls back to the order average (got ${recovered.costBasis})`);
  });

  it('still counts a quote-currency fee in the row unit cost', async () => {
    const recovered = await bookRecoveredCost('YTEST-USDC', 'USDC');
    assert.ok(recovered, 'the unbooked tranche becomes a body');
    // Ledger cost is 500 + 8 fees; the residual (508 - 196) / 0.006 = 52000 is
    // outside every row's bounds, so the order average (50800) stands in.
    assert.ok(near(recovered.costBasis, 0.006 * 50800), `got ${recovered.costBasis}`);
  });
});

describe('the #607 seal and an unowned entry\'s ledger-only rows (issue #756)', () => {
  it('counts rows the old startup ingest left unbooked as open, not as sold', async () => {
    const pair = '__teststartupowned756_g__';
    // t1's body sold it and closed; the old restart then ingested t2 alone.
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-gone', sellOrderId: 'tp-gone' });
        seed.ingestFill({ tradeId: 'tp-gone-1', orderId: 'tp-gone', side: 'sell', size: 0.004, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 45000).toISOString() });
        seed.annotateFillsByOrderId('tp-gone', { isBodyOwned: true, bodyId: 'body-gone', bodyPnl: 4, bodyHoldbackAsset: 0 });
        seed.ingestFill(T2);
      },
      bodies: [legacyBody(0.001, { id: 'body-other', sourceOrderIds: ['other-buy'], buyOrders: [{ orderId: 'other-buy', price: PRICE, assetQty: 0.001, sizeUsdc: 50, filledAt: Date.now() }] })],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const consumption = eng.getFillLedger().getBuyOrderConsumption(ORDER_ID);
    assert.ok(consumption.consumedBy, 'the order was sealed');
    assert.ok(near(consumption.consumedQty, 0.004), `only the sold t1 is consumed (got ${consumption.consumedQty})`);
    const booked = (eng._getPositionState().celestialBodies || [])
      .flatMap(b => b.buyOrders || [])
      .filter(bo => bo.orderId === ORDER_ID)
      .reduce((sum, bo) => sum + bo.assetQty, 0);
    assert.ok(near(booked, 0.006), `t2 is booked into a body (got ${booked})`);
  });
});

describe('a startup booking that throws after committing (issue #756)', () => {
  it('shrinks the entry by exactly the tranche it committed', async () => {
    const pair = '__teststartupowned756_h__';
    // No body owns the order; the old restart left t1 in the ledger alone.
    writePreFixFund(pair, {
      ledger: (seed) => { seed.ingestFill(T1); },
      bodies: [],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.02, sizeUsdc: 1000, placedAt: Date.now() - 60000 },
    });
    const T2A = buyRow('entry-756-t2a', 0.002, 30000);
    // Fail the first booking right after its body is committed.
    const originalEmit = tradeEvents.emitTradeEvent;
    let failed = false;
    tradeEvents.emitTradeEvent = function (type, ...rest) {
      if (type === 'buy_filled' && !failed) { failed = true; throw new Error('event bus down'); }
      return originalEmit.call(this, type, ...rest);
    };
    let eng;
    try {
      ({ eng } = await bootEngine(pair, {
        openOrders: [{ ...OPEN_ENTRY, size: 0.014, filledSize: 0.006, filledValue: 300 }],
        orders: {},
        fills: [T1, T2A],
      }));
    } finally {
      tradeEvents.emitTradeEvent = originalEmit;
    }
    assert.equal(failed, true, 'the booking failed after its commit');
    const pos = eng._getPositionState();
    const booked = (pos.celestialBodies || [])
      .flatMap(b => b.buyOrders || [])
      .filter(bo => bo.orderId === ORDER_ID)
      .reduce((sum, bo) => sum + bo.assetQty, 0);
    // The legacy tranche's body was committed before the pass threw; the
    // newer 0.002 was never booked and stays in the tracked remainder.
    assert.ok(near(booked, 0.004), `the legacy tranche is in a body (got ${booked})`);
    assert.ok(near(entryOf(pos).assetQty, 0.016), `entry shrinks by the committed 0.004 only (got ${entryOf(pos).assetQty})`);
    assert.ok(near(entryOf(pos).sizeUsdc, 800));
  });
});

describe('offline tranches, with or without rows the removed stopped-fund tracker ingested (issues #756, #3060)', () => {
  for (const trackerIngested of [false, true]) {
    const suffix = trackerIngested ? ' (rows already ingested by the stopped-fund tracker)' : '';
    it(`a tranche that filled while a current engine was down is booked on restart${suffix}`, async () => {
      const pair = `__teststartupowned756_i${trackerIngested ? 't' : ''}__`;
      // Current-engine state: the live path booked t1 and shrank the entry.
      // While stopped, t2 filled. With the tracker's rows in the ledger, the
      // booking pass sees only duplicates; without them, it fetches t2 itself.
      writePreFixFund(pair, {
        ledger: (seed) => {
          seed.ingestFill(T1, Date.now() - 60000);
          seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
        },
        bodies: [legacyBody(0.004, { buyOrders: [{ orderId: ORDER_ID, price: PRICE, assetQty: 0.004, sizeUsdc: 200, filledAt: Date.now() - 45000, consumedQty: 0 }] })],
        entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
      });
      const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] }, { trackerIngested });
      const pos = eng._getPositionState();
      assert.ok(near(heldBy(pos), 0.01), `bodies hold t1 + t2 (got ${heldBy(pos)})`);
      assert.ok(near(entryOf(pos).assetQty, 0.01));
    });

    it(`a first tranche adopted by the orphan-buy recovery shrinks the entry, so the next offline tranche is provable${suffix}`, async () => {
      const pair = `__teststartupowned756_j${trackerIngested ? 't' : ''}__`;
      // A body for another order gives the orphan recovery a merge target.
      const other = legacyBody(0.004, {
        id: 'body-other-756', tpOrderId: 'tp-other', sourceOrderIds: ['other-buy'],
        buyOrders: [{ orderId: 'other-buy', price: PRICE, assetQty: 0.004, sizeUsdc: 200, filledAt: Date.now() - 45000 }],
      });
      writePreFixFund(pair, {
        ledger: (seed) => {
          seed.ingestFill({ ...T1, orderId: 'other-buy', tradeId: 'other-buy-t1' }, Date.now() - 60000);
          seed.annotateFillsByOrderId('other-buy', { isBodyOwned: true, bodyId: 'body-other-756', sellOrderId: 'tp-other' });
        },
        bodies: [other],
        entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.02, sizeUsdc: 1000, placedAt: Date.now() - 60000 },
      });
      // Boot 1: t1 filled while stopped.
      const exchange = { openOrders: [{ ...OPEN_ENTRY, size: 0.016, filledSize: 0.004, filledValue: 200 }], orders: {}, fills: [T1] };
      const first = await bootEngine(pair, exchange, { trackerIngested });
      let pos = first.eng._getPositionState();
      assert.ok(near(bookedQty(pos), 0.004), `t1 is booked (got ${bookedQty(pos)})`);
      assert.ok(near(entryOf(pos).assetQty, 0.016), `entry shrinks by t1 (got ${entryOf(pos).assetQty})`);
      await shutdown(first.eng);

      // Boot 2: t2 filled while stopped.
      exchange.openOrders = [OPEN_ENTRY];
      exchange.fills = [T1, T2];
      const second = await bootEngine(pair, exchange, { trackerIngested });
      pos = second.eng._getPositionState();
      assert.ok(near(bookedQty(pos), 0.01), `t1 + t2 are booked (got ${bookedQty(pos)})`);
      assert.ok(near(entryOf(pos).assetQty, 0.01));
    });
  }

  it('never books for an unowned entry whose every row a gone body stamped', async () => {
    const pair = '__teststartupowned756_k__';
    // B held t1 and was stamped onto t2 as well, then sold and closed.
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        seed.ingestFill(T2);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-gone', sellOrderId: 'tp-gone' });
        seed.ingestFill({ tradeId: 'tp-gone-1', orderId: 'tp-gone', side: 'sell', size: 0.004, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 30000).toISOString() });
        seed.annotateFillsByOrderId('tp-gone', { isBodyOwned: true, bodyId: 'body-gone', bodyPnl: 4, bodyHoldbackAsset: 0 });
      },
      bodies: [legacyBody(0.001, { id: 'body-other', tpOrderId: 'tp-other', sourceOrderIds: ['other-buy'], buyOrders: [{ orderId: 'other-buy', price: PRICE, assetQty: 0.001, sizeUsdc: 50, filledAt: Date.now() }] })],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const pos = eng._getPositionState();
    const booked = pos.celestialBodies.flatMap(b => b.buyOrders || []).filter(bo => bo.orderId === ORDER_ID).length;
    assert.equal(booked, 0, 'reported for manual review, never booked');
  });
});

describe('a closed body that may have held part of the order (issue #756)', () => {
  /** A closed body's sale after the entry started filling. */
  const goneSale = (seed) => {
    seed.ingestFill({ tradeId: 'tp-gone-1', orderId: 'tp-gone', side: 'sell', size: 0.004, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 42000).toISOString() });
    seed.annotateFillsByOrderId('tp-gone', { isBodyOwned: true, bodyId: 'body-gone', bodyPnl: 4, bodyHoldbackAsset: 0 });
  };

  it('books nothing when a gone body\'s sale is not proven to exclude the order', async () => {
    const pair = '__teststartupowned756_l__';
    // t1 went to a body that sold and closed while the entry was never shrunk
    // for it; t2 is held by B, and the entry shrank for t2 only. Both
    // measures read t1 as missing — it was sold.
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        goneSale(seed);
        seed.ingestFill(T2, Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
      },
      bodies: [legacyBody(0.006)],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.014, sizeUsdc: 700, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const pos = eng._getPositionState();
    assert.equal(pos.celestialBodies.length, 1, 'the sold tranche is not rebooked');
    assert.ok(near(bookedQty(pos), 0.006));
  });

  it('reports, not books, when only a closed-trade record proved the gone body\'s sale excluded the order (#2777)', async () => {
    const pair = '__teststartupowned756_m__';
    writeSplitFund(pair, { ledgerExtra: goneSale });
    // Before #2777 this record listing other buys only let t2 be booked.
    const file = writeRetiredClosedTrades(pair, [{ sellOrderId: 'tp-gone', timestamp: Date.now() - 42000, qtySold: 0.004, bodyId: 'body-gone', buyOrderIds: ['other-buy'], source: 'live' }]);
    const before = fs.readFileSync(file);
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const pos = eng._getPositionState();
    assert.ok(near(bookedQty(pos), 0.004), `t2 is left for manual review (got ${bookedQty(pos)})`);
    assert.deepEqual(pos.celestialBodies.map(b => b.id), ['body-b-756'], 'no recovered body is created');
    assert.ok(near(entryOf(pos).assetQty, 0.016), 'the entry is untouched');
    assert.deepEqual(fs.readFileSync(file), before, 'the retired file is left as it was');
  });
});

describe('a ladder rung a live body owns (issue #756)', () => {
  it('books the rung\'s ledger-only tranche and shrinks the rung', async () => {
    const pair = '__teststartupowned756_n__';
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
        seed.ingestFill(T2);
      },
      bodies: [legacyBody(0.004)],
      entry: null,
      rung: { orderId: ORDER_ID, ladderIndex: 0, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const pos = eng._getPositionState();
    assert.ok(near(bookedQty(pos), 0.01), `t1 + t2 are booked (got ${bookedQty(pos)})`);
    const rung = (pos.pendingLadderOrders || []).find(o => o.orderId === ORDER_ID);
    assert.ok(rung && near(rung.assetQty, 0.01), `the rung shrinks to its remainder (got ${rung && rung.assetQty})`);
  });
});

describe('codex review coverage (issue #756)', () => {
  it('a sale annotation repair has not stamped yet blocks booking', async () => {
    const pair = '__teststartupowned756_o__';
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        // The sell carries no body annotation yet.
        seed.ingestFill({ tradeId: 'tp-gone-1', orderId: 'tp-gone', side: 'sell', size: 0.004, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 42000).toISOString() });
        seed.ingestFill(T2, Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
      },
      bodies: [legacyBody(0.006)],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.014, sizeUsdc: 700, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    assert.ok(near(bookedQty(eng._getPositionState()), 0.006), 'the sold tranche is not rebooked');
  });

  it('a live body\'s own TP sale, not yet stamped, does not block booking', async () => {
    const pair = '__teststartupowned756_r__';
    writeSplitFund(pair, {
      ledgerExtra: (seed) => seed.ingestFill({ tradeId: `${BODY_TP}-1`, orderId: BODY_TP, side: 'sell', size: 0.001, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 30000).toISOString() }),
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    const recovered = eng._getPositionState().celestialBodies.find(b => b.id !== 'body-b-756');
    assert.ok(recovered && near(recovered.assetQty, 0.006), `the unbooked t2 is recovered (got ${recovered && recovered.assetQty})`);
  });

  it('a known foreign sale (untrackedSell) does not block booking', async () => {
    const pair = '__teststartupowned756_s__';
    writeSplitFund(pair, {
      ledgerExtra: (seed) => {
        seed.ingestFill({ tradeId: 'manual-sell-1', orderId: 'manual-sell', side: 'sell', size: 0.001, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - 30000).toISOString() });
        seed.annotateFillsByOrderId('manual-sell', { untrackedSell: true });
      },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });
    assert.ok(near(bookedQty(eng._getPositionState()), 0.01), 'the unbooked t2 is recovered');
  });

  it('the recovered tranche carries its own cost, not the order average', async () => {
    const pair = '__teststartupowned756_p__';
    const T2CHEAP = { ...T2, price: 49000 };
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-b-756', sellOrderId: BODY_TP });
        seed.ingestFill(T2CHEAP);
      },
      bodies: [legacyBody(0.004)],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: 0.016, sizeUsdc: 800, placedAt: Date.now() - 60000 },
    });
    const { eng } = await bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2CHEAP] });
    const recovered = eng._getPositionState().celestialBodies.find(b => b.id !== 'body-b-756');
    assert.ok(recovered && near(recovered.costBasis, 294), `basis is t2's own 0.006 × 49000 (got ${recovered && recovered.costBasis})`);
    assert.equal(recovered.buyOrders[0].filledAt, new Date(T2CHEAP.tradeTime).getTime(), 'the tranche is dated by its fill, not by startup');
  });
});

describe('an adopted orphan entry the orphan-buy recovery already booked (issue #756)', () => {
  it('is tracked at the quantity no body holds', async () => {
    const pair = '__teststartupowned756_q__';
    // The order is not in the saved pending list; its t1 row is in the
    // ledger with no body, and another body gives the orphan recovery a
    // merge target.
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill({ ...T1, orderId: 'other-buy', tradeId: 'other-buy-t1' }, Date.now() - 60000);
        seed.annotateFillsByOrderId('other-buy', { isBodyOwned: true, bodyId: 'body-other-756', sellOrderId: 'tp-other' });
        seed.ingestFill(T1);
      },
      bodies: [legacyBody(0.004, {
        id: 'body-other-756', tpOrderId: 'tp-other', sourceOrderIds: ['other-buy'], createdAt: Date.now() - 120000,
        buyOrders: [{ orderId: 'other-buy', price: PRICE, assetQty: 0.004, sizeUsdc: 200, filledAt: Date.now() - 45000 }],
      })],
      entry: null,
    });
    const { eng } = await bootEngine(pair, {
      openOrders: [{ ...OPEN_ENTRY, size: 0.006, originalSize: 0.01, filledSize: 0.004, filledValue: 200 }],
      orders: {},
      fills: [T1],
    });
    const pos = eng._getPositionState();
    assert.ok(near(bookedQty(pos), 0.004), `t1 is booked once (got ${bookedQty(pos)})`);
    assert.ok(near(entryOf(pos).assetQty, 0.006), `the adopted order tracks only its unfilled 0.006 (got ${entryOf(pos).assetQty})`);
  });
});

describe('an unowned entry whose every row a closed body stamped (issue #772)', () => {
  const GONE = 'body-gone';
  const GONE_TP = 'tp-gone';
  const OTHER_BODY = () => legacyBody(0.001, {
    id: 'body-other', tpOrderId: 'tp-other', sourceOrderIds: ['other-buy'],
    buyOrders: [{ orderId: 'other-buy', price: PRICE, assetQty: 0.001, sizeUsdc: 50, filledAt: Date.now() }],
  });
  /** The gone body's sale of `size`, annotated as its full TP. */
  const goneSale = (seed, { orderId = GONE_TP, size = 0.0035, holdback = 0.0005, ageMs = 30000, partial = false } = {}) => {
    seed.ingestFill({ tradeId: `${orderId}-1`, orderId, side: 'sell', size, price: 51000, netFee: 0, tradeTime: new Date(Date.now() - ageMs).toISOString() });
    seed.annotateFillsByOrderId(orderId, { isBodyOwned: true, bodyId: GONE, bodyPnl: 3.5, bodyHoldbackAsset: partial ? 0 : holdback, ...(partial && { partialFill: true }) });
  };
  /**
   * Gone body G held t1 (0.004), sold 0.0035 and kept 0.0005 as reserves;
   * the pre-#671 restart ingested t2 (0.006) alone, and G's stamp covers
   * every row of the order. The live path shrank the entry for t1 only.
   */
  const writeGoneFund = (pair, { ledgerExtra = (_seed) => {}, entryQty = 0.016, sales = (seed) => goneSale(seed) } = {}) => {
    writePreFixFund(pair, {
      ledger: (seed) => {
        seed.ingestFill(T1, Date.now() - 60000);
        seed.ingestFill(T2);
        seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: GONE, sellOrderId: GONE_TP });
        sales(seed);
        ledgerExtra(seed);
      },
      bodies: [OTHER_BODY()],
      entry: { orderId: ORDER_ID, price: PRICE, assetQty: entryQty, sizeUsdc: entryQty * PRICE, placedAt: Date.now() - 60000 },
    });
  };
  const goneTrade = (overrides = {}) => ({
    sellOrderId: GONE_TP, timestamp: Date.now() - 30000, qtySold: 0.0035, holdbackAsset: 0.0005, isPartial: false,
    bodyId: GONE, buyOrderIds: [ORDER_ID], source: 'live', ...overrides,
  });
  const boot = (pair) => bootEngine(pair, { openOrders: [OPEN_ENTRY], orders: {}, fills: [T1, T2] });

  // Before #2777 a live closed-trade record proving what G held let t2 be
  // booked. The record is no longer read: the order is only reported.
  const cases = {
    'a closed-trade record alone': {},
    'a closed-trade record that #607 consumption agrees with': { ledgerExtra: (seed) => seed.recordBuyConsumption(ORDER_ID, GONE_TP, 0.004) },
  };
  for (const [label, opts] of Object.entries(cases)) {
    it(`reports, never books, when ${label} proves what the closed body held (#2777)`, async () => {
      const pair = `__teststartupunowned772_${label.length}__`;
      writeGoneFund(pair, opts);
      writeRetiredClosedTrades(pair, [goneTrade()]);
      const { eng } = await boot(pair);
      const pos = eng._getPositionState();
      assert.equal(bookedQty(pos), 0, 'reported for manual review, never booked');
      assert.deepEqual(pos.celestialBodies.map(b => b.id), ['body-other'], 'no recovered body is created');
      assert.ok(near(entryOf(pos).assetQty, 0.016), 'the entry is untouched');
    });
  }
});

describe('recoverUnbookedOwnedEntryTranches batching and sell-scan caching', () => {
  const buildUnitHarness = ({ candidates, extraFills = [], openOrders = [], adapterOverrides = {} }) => {
    const positionState = createInitialRegimePositionState();
    const fillsByOrder = new Map();
    const allFills = [...extraFills];
    for (const c of candidates) {
      positionState.celestialBodies.push({
        id: c.bodyId,
        tier: 'satellite',
        assetQty: 0.004,
        costBasis: 200,
        avgPrice: PRICE,
        tpOrderId: c.tpOrderId,
        tpPrice: 51000,
        assetOnOrder: 0.004,
        createdAt: c.baseTs,
        lastMergedAt: c.baseTs,
        sourceOrderIds: [c.orderId],
        buyOrders: [{ orderId: c.orderId, price: PRICE, assetQty: 0.004, sizeUsdc: 200, filledAt: c.baseTs }],
        mergeCount: 0,
      });
      positionState.pendingEntryOrders.push({
        orderId: c.orderId,
        price: PRICE,
        assetQty: 0.016,
        sizeUsdc: 800,
        placedAt: c.baseTs,
      });
      fillsByOrder.set(c.orderId, c.fills);
      allFills.push(...c.fills);
    }

    let getAllFillsCalls = 0;
    /** @type {Map<string, number>} */
    const getFillsForOrderCalls = new Map();
    const fillLedger = {
      getBuyOrderConsumption: (orderId) => (fillsByOrder.has(orderId) ? { size: 0.01, cost: 500, consumedQty: 0, consumedBy: null } : null),
      getFillsForOrder: (orderId) => {
        getFillsForOrderCalls.set(orderId, (getFillsForOrderCalls.get(orderId) || 0) + 1);
        return fillsByOrder.get(orderId) || [];
      },
      getAllFills: () => {
        getAllFillsCalls++;
        return allFills;
      },
    };

    /** @type {Array<{label: string, subject: string, rejected: boolean, reason?: string}>} */
    const lookupCalls = [];
    /** @type {string[]} */
    const warnMessages = [];
    const adapter = {
      getOpenOrders: async () => openOrders,
      getOrder: async (id) => ({ orderId: id, status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: PRICE }),
      ...adapterOverrides,
    };

    const recovery = createEntryTrancheRecovery({
      ctx: /** @type {any} */ ({
        exchange: EXCHANGE,
        productId: 'BTC-USDC',
        baseCurrency: 'BTC',
        config: { maxUsdcDeployed: 100000 },
        logger: {
          info() {},
          debug() {},
          error() {},
          warn(msg) { warnMessages.push(msg); },
        },
        positionState,
        fillLedger,
        getAdapter: () => adapter,
        lookupOrNull: async (label, subject, lookup) => {
          try {
            const val = await lookup;
            lookupCalls.push({ label, subject, rejected: false });
            return val;
          } catch (err) {
            lookupCalls.push({ label, subject, rejected: true, reason: err?.message });
            return null;
          }
        },
        saveLiveState: () => {},
      }),
    });

    return {
      recovery,
      positionState,
      lookupCalls,
      warnMessages,
      getAllFillsCalls: () => getAllFillsCalls,
      getFillsForOrderCalls,
    };
  };

  it('routes per-order rejections through lookupOrNull while recovering sibling candidates', async () => {
    const baseTs = Date.now() - 100_000;
    const h = buildUnitHarness({
      candidates: [
        {
          orderId: 'ord-ok-1',
          bodyId: 'body-ok-1',
          tpOrderId: 'tp-ok-1',
          baseTs,
          fills: [
            { tradeId: 'ok1-1', orderId: 'ord-ok-1', side: 'buy', size: 0.004, price: PRICE, quoteAmount: 200, fee: 0, timestamp: baseTs + 1000 },
            { tradeId: 'ok1-2', orderId: 'ord-ok-1', side: 'buy', size: 0.006, price: PRICE, quoteAmount: 300, fee: 0, timestamp: baseTs + 2000 },
          ],
        },
        {
          orderId: 'ord-fail-2',
          bodyId: 'body-fail-2',
          tpOrderId: 'tp-fail-2',
          baseTs,
          fills: [
            { tradeId: 'f2-1', orderId: 'ord-fail-2', side: 'buy', size: 0.004, price: PRICE, quoteAmount: 200, fee: 0, timestamp: baseTs + 1000 },
            { tradeId: 'f2-2', orderId: 'ord-fail-2', side: 'buy', size: 0.006, price: PRICE, quoteAmount: 300, fee: 0, timestamp: baseTs + 2000 },
          ],
        },
      ],
      adapterOverrides: {
        getOrders: async () => [{ orderId: 'ord-ok-1', status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: PRICE }],
        getOrder: async (id) => {
          if (id === 'ord-fail-2') throw new Error('exchange timeout');
          return { orderId: id, status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: PRICE };
        },
      },
    });

    const recovered = await h.recovery.recoverUnbookedOwnedEntryTranches();
    assert.equal(recovered, 1, 'sibling candidate still recovers');
    const failedLookup = h.lookupCalls.find((c) => c.subject === 'ord-fail-2');
    assert.deepEqual(failedLookup, { label: 'getOrder', subject: 'ord-fail-2', rejected: true, reason: 'exchange timeout' });
    assert.ok(h.warnMessages.some((m) => m.includes('ord-fail') && m.includes('placed size is unknown')));
  });

  it('evaluates goneBodySaleMayHold blocking and non-blocking timestamps including zero-size buy rows', async () => {
    const t0 = 1_700_000_000_000;
    const h = buildUnitHarness({
      candidates: [
        // firstFillAt = t0 + 5000 > non-live sell at t0 + 4000 -> NOT blocked
        {
          orderId: 'ord-after-sell',
          bodyId: 'body-after',
          tpOrderId: 'tp-after',
          baseTs: t0,
          fills: [
            { tradeId: 'a1', orderId: 'ord-after-sell', side: 'buy', size: 0.004, price: PRICE, quoteAmount: 200, fee: 0, timestamp: t0 + 5000 },
            { tradeId: 'a2', orderId: 'ord-after-sell', side: 'buy', size: 0.006, price: PRICE, quoteAmount: 300, fee: 0, timestamp: t0 + 6000 },
          ],
        },
        // firstFillAt = t0 + 4000 === non-live sell at t0 + 4000 -> BLOCKED
        {
          orderId: 'ord-equal-sell',
          bodyId: 'body-equal',
          tpOrderId: 'tp-equal',
          baseTs: t0,
          fills: [
            { tradeId: 'e1', orderId: 'ord-equal-sell', side: 'buy', size: 0.004, price: PRICE, quoteAmount: 200, fee: 0, timestamp: t0 + 4000 },
            { tradeId: 'e2', orderId: 'ord-equal-sell', side: 'buy', size: 0.006, price: PRICE, quoteAmount: 300, fee: 0, timestamp: t0 + 6000 },
          ],
        },
        // Positive buy fills start at t0 + 5000, but a zero-size buy row at t0 + 3000 makes firstFillAt = t0 + 3000 <= t0 + 4000 -> BLOCKED
        {
          orderId: 'ord-zero-size-early',
          bodyId: 'body-zero',
          tpOrderId: 'tp-zero',
          baseTs: t0,
          fills: [
            { tradeId: 'z0', orderId: 'ord-zero-size-early', side: 'buy', size: 0, price: PRICE, quoteAmount: 0, fee: 0, timestamp: t0 + 3000 },
            { tradeId: 'z1', orderId: 'ord-zero-size-early', side: 'buy', size: 0.004, price: PRICE, quoteAmount: 200, fee: 0, timestamp: t0 + 5000 },
            { tradeId: 'z2', orderId: 'ord-zero-size-early', side: 'buy', size: 0.006, price: PRICE, quoteAmount: 300, fee: 0, timestamp: t0 + 6000 },
          ],
        },
      ],
      extraFills: [
        // Gone body sale at t0 + 4000
        { tradeId: 'gone-sell', orderId: 'tp-gone', side: 'sell', size: 0.004, price: 51000, quoteAmount: 204, fee: 0, timestamp: t0 + 4000, bodyId: 'body-gone' },
        // Later untrackedSell and live-body sell should be ignored
        { tradeId: 'manual-sell', orderId: 'manual-1', side: 'sell', size: 0.004, price: 51000, quoteAmount: 204, fee: 0, timestamp: t0 + 9000, untrackedSell: true },
        { tradeId: 'live-sell', orderId: 'tp-after', side: 'sell', size: 0.001, price: 51000, quoteAmount: 51, fee: 0, timestamp: t0 + 9500 },
      ],
    });

    const recovered = await h.recovery.recoverUnbookedOwnedEntryTranches();
    assert.equal(recovered, 1, 'only the candidate whose fills started after the non-live sell is recovered');
    const recoveredOrderIds = h.positionState.celestialBodies
      .filter((b) => !['body-after', 'body-equal', 'body-zero'].includes(b.id))
      .flatMap((b) => (b.buyOrders || []).map((bo) => bo.orderId));
    assert.deepEqual(recoveredOrderIds, ['ord-after-sell']);
  });

  it('scans fillLedger.getAllFills once across multiple candidates and reads getFillsForOrder once per candidate', async () => {
    const t0 = 1_700_000_000_000;
    const candidates = Array.from({ length: 5 }, (_, i) => ({
      orderId: `ord-scan-${i}`,
      bodyId: `body-scan-${i}`,
      tpOrderId: `tp-scan-${i}`,
      baseTs: t0,
      fills: [
        { tradeId: `s${i}-1`, orderId: `ord-scan-${i}`, side: 'buy', size: 0.004, price: PRICE, quoteAmount: 200, fee: 0, timestamp: t0 + 5000 + i * 100 },
        { tradeId: `s${i}-2`, orderId: `ord-scan-${i}`, side: 'buy', size: 0.006, price: PRICE, quoteAmount: 300, fee: 0, timestamp: t0 + 6000 + i * 100 },
      ],
    }));
    const h = buildUnitHarness({
      candidates,
      extraFills: [
        { tradeId: 'old-sell', orderId: 'tp-old-gone', side: 'sell', size: 0.002, price: 51000, quoteAmount: 102, fee: 0, timestamp: t0 + 1000, bodyId: 'body-old-gone' },
      ],
    });

    const recovered = await h.recovery.recoverUnbookedOwnedEntryTranches();
    assert.equal(recovered, 5);
    assert.equal(h.getAllFillsCalls(), 1, 'fillLedger.getAllFills must be scanned once across all candidates');
    for (const c of candidates) {
      assert.equal(h.getFillsForOrderCalls.get(c.orderId), 1, `getFillsForOrder called once for ${c.orderId}`);
    }
  });
});
