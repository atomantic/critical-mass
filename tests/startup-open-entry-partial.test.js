// @ts-check
//
// Regression coverage for issue #671: engine startup found a pending entry
// still OPEN on the exchange with filledSize > 0 (a restored saved entry, or
// an adopted orphan) and ingested its fills straight into the fill ledger,
// bumping the flat positionState totals and cycleBuys but creating no
// celestial body. When the order later filled completely, handleOrderFill's
// ingestFill deduped the startup rows and built the body from the new
// tranche alone — the startup tranche was never sold, and cycleBuys counted
// the order twice.
//
// The fix routes the partial through handleOrderFill (the standard
// pipeline), so the body is created at startup and the terminal fill
// advances it.
//
// Disk safety: throwaway pairs live under a disposable temp root, removed
// in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-startup-open-entry-partial-test');

// Neutralize the size optimizer's shared-config write BEFORE regime-engine
// is required (it destructures updateRegimeConfig at load).
const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

// Stub the real WebSocket feed so start() never opens a network connection.
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime-engine');
const { createFillLedger } = require('../src/fill-ledger');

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

const ORDER_ID = 'entry-1';
const { createEngineClientOrderId } = require('../src/engine-client-order-id');
const T1 = { tradeId: 'entry-1-t1', orderId: ORDER_ID, side: 'buy', size: 0.004, price: 50000, netFee: 0 };
const T2 = { tradeId: 'entry-1-t2', orderId: ORDER_ID, side: 'buy', size: 0.006, price: 50000, netFee: 0 };
const withTime = (f) => ({ ...f, tradeTime: new Date(Date.now() - 30000).toISOString() });

/**
 * The resting entry as getOpenOrders reports it: 0.004 of 0.01 filled.
 * `size` is the unfilled remainder, `originalSize` the placed quantity (#684).
 */
const OPEN_PARTIAL = {
  orderId: ORDER_ID, side: 'BUY', status: 'OPEN', price: 50000, size: 0.006, originalSize: 0.01,
  filledSize: 0.004, filledValue: 200, averageFilledPrice: 50000,
  createdTime: new Date(Date.now() - 60000).toISOString(),
};

/**
 * @param {string} pair
 * @param {{ fills: Object[] }} fillSource - mutable: getOrderFills returns fillSource.fills
 * @param {Object} [openOrder] - the order getOpenOrders reports
 */
const makeEngine = (pair, fillSource, openOrder = OPEN_PARTIAL, adapterOver = {}) => {
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
  eng._test.setAdapter({
    getProductIncrements: async () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
    getCurrentPrice: async () => 50000,
    // Engine entries carry the fund tag; startup only acts on tagged orphans (#2574).
    getOpenOrders: async () => [{ clientOrderId: createEngineClientOrderId('coinbase', pair), ...openOrder }],
    getAccountBalance: async () => ({ available: 0, hold: 0 }),
    getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    getOrderFills: async () => fillSource.fills.map(withTime),
    cancelOrder: async () => ({ success: true }),
    loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
    ...adapterOver,
  });
  const restored = [];
  const restoreSpecs = [];
  let tpSeq = 0;
  eng._test.setOrderExecutor({
    setPriceIncrement: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    restorePendingOrder: (orderId, spec) => { restored.push(orderId); restoreSpecs.push(spec); },
    markSettled: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    handleOrderFill: () => {},
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: `tp-${++tpSeq}` }),
    removeBodyTracking: () => {},
    exportState: () => ({}),
    cancelAllEntries: async () => {},
    cancelAllLadderOrders: async () => {},
    cancelTpOrder: async () => ({ cancelled: true }),
    handleOrderCancel: () => {},
  });
  engines.push(eng);
  return { eng, restored, restoreSpecs };
};

const bodiesFor = (pos) => (pos.celestialBodies || []).filter(b => (b.sourceOrderIds || []).includes(ORDER_ID));

/** Deliver the terminal fill (t1 + t2) the way the live poll/WS path does. */
const deliverFilled = async (eng, fillSource) => {
  fillSource.fills = [T1, T2];
  await eng._test.handleOrderFill({
    orderId: ORDER_ID, side: 'buy', status: 'FILLED',
    filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, isPartialFill: false,
  });
};

describe('startup booking of partially-filled open entries (issue #671)', () => {
  it('restored saved entry: startup tranche joins a body, and the terminal fill advances that same body', async () => {
    const fillSource = { fills: [T1] };
    const { eng, restored } = makeEngine('__teststartuppartial_a__', fillSource);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: ORDER_ID, price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 60000 }];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);

    let p = eng._getPositionState();
    assert.ok(restored.includes(ORDER_ID), 'the open entry stays tracked by the executor');
    let bodies = bodiesFor(p);
    assert.equal(bodies.length, 1, 'startup must commit the filled tranche into a body');
    assert.equal(bodies[0].assetQty, 0.004);
    assert.equal(p.cycleBuys, 1);
    const tracked = (p.pendingEntryOrders || []).find(e => e.orderId === ORDER_ID);
    assert.ok(tracked, 'the still-open entry must remain in pendingEntryOrders');
    assert.ok(Math.abs(tracked.assetQty - 0.006) < 1e-9, `entry shrinks to its unfilled remainder (got ${tracked.assetQty})`);

    await deliverFilled(eng, fillSource);

    p = eng._getPositionState();
    bodies = bodiesFor(p);
    assert.equal(bodies.length, 1, 'exactly one body owns the order');
    assert.ok(Math.abs(bodies[0].assetQty - 0.01) < 1e-9, `body holds the full 0.01 (got ${bodies[0].assetQty})`);
    assert.equal(p.cycleBuys, 1, 'one order is one cycle buy');
    assert.equal((p.pendingEntryOrders || []).some(e => e.orderId === ORDER_ID), false, 'terminal fill retires the entry');
  });

  it('re-arms a restored saved entry with its saved adaptive stale window, or the longest window for a legacy row', async () => {
    for (const savedStaleMs of [777_000, undefined]) {
      const fillSource = { fills: [T1] };
      const { eng, restoreSpecs } = makeEngine(`__teststartuppartial_s${savedStaleMs ?? 'legacy'}__`, fillSource);
      const pos = eng._getPositionState();
      pos.pendingEntryOrders = [{
        orderId: ORDER_ID, price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 60000,
        ...(savedStaleMs ? { staleMs: savedStaleMs } : {}),
      }];

      const result = await eng.start();
      assert.equal(result.success, true, `start() must succeed: ${result.error}`);

      const cfg = eng._getConfig();
      const spec = restoreSpecs.find(s => s.type === 'entry');
      assert.ok(spec, 'the entry was restored');
      assert.equal(spec.staleMs, savedStaleMs ?? Math.max(cfg.orderStaleMs, cfg.maxIntervalMs));
    }
  });

  it('legacy ledger rows from the old startup ingest are adopted into the body without double-counting cycleBuys', async () => {
    const pair = '__teststartuppartial_b__';
    // Simulate the pre-fix startup path: t1 already in the ledger, no body.
    const seed = createFillLedger('coinbase', pair, pair, { quiet: true });
    seed.startNewCycle();
    seed.ingestFill(withTime(T1));
    seed.persist();

    const fillSource = { fills: [T1] };
    const { eng } = makeEngine(pair, fillSource);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: ORDER_ID, price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 60000 }];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    let p = eng._getPositionState();
    assert.equal(bodiesFor(p).length, 1, 'the orphaned legacy tranche is committed into a body');
    assert.equal(p.cycleBuys, 1);

    await deliverFilled(eng, fillSource);

    p = eng._getPositionState();
    const bodies = bodiesFor(p);
    assert.equal(bodies.length, 1);
    assert.ok(Math.abs(bodies[0].assetQty - 0.01) < 1e-9, `body holds the full 0.01 (got ${bodies[0].assetQty})`);
    assert.equal(p.cycleBuys, 1);
  });

  it('legacy rows plus a tranche that filled after the old restart are booked together, and the order stays fully held', async () => {
    const pair = '__teststartuppartial_e__';
    const seed = createFillLedger('coinbase', pair, pair, { quiet: true });
    seed.startNewCycle();
    seed.ingestFill(withTime(T1));
    seed.persist();

    // Since the old restart the order advanced by 0.002 (T2A) and is still open.
    const T2A = { tradeId: 'entry-1-t2a', orderId: ORDER_ID, side: 'buy', size: 0.002, price: 50000, netFee: 0 };
    const T3 = { tradeId: 'entry-1-t3', orderId: ORDER_ID, side: 'buy', size: 0.004, price: 50000, netFee: 0 };
    const fillSource = { fills: [T1, T2A] };
    const { eng } = makeEngine(pair, fillSource, { ...OPEN_PARTIAL, size: 0.004, filledSize: 0.006, filledValue: 300 });
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: ORDER_ID, price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 60000 }];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    let p = eng._getPositionState();
    const bodies = bodiesFor(p);
    assert.equal(bodies.length, 1);
    assert.ok(Math.abs(bodies[0].assetQty - 0.006) < 1e-9, `body holds legacy + new tranche (got ${bodies[0].assetQty})`);
    assert.equal(p.cycleBuys, 1);
    const tracked = (p.pendingEntryOrders || []).find(e => e.orderId === ORDER_ID);
    assert.ok(tracked && Math.abs(tracked.assetQty - 0.004) < 1e-9, `entry shrinks to 0.004 remainder (got ${tracked && tracked.assetQty})`);

    fillSource.fills = [T1, T2A, T3];
    await eng._test.handleOrderFill({
      orderId: ORDER_ID, side: 'buy', status: 'FILLED',
      filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, isPartialFill: false,
    });
    p = eng._getPositionState();
    // The terminal tranche may merge into that body or open its own (the
    // body's promotion moved its TP, so merge proximity decides) — either
    // way every unit of the order is held by a body.
    const held = bodiesFor(p).reduce((sum, b) => sum + b.assetQty, 0);
    assert.ok(Math.abs(held - 0.01) < 1e-9, `bodies hold the full 0.01 (got ${held})`);
    assert.equal(p.cycleBuys, 1);
  });

  it('a tranche whose body already sold is not rebooked; only trades the ledger lacks are', async () => {
    const pair = '__teststartuppartial_f__';
    // Live run: T1 was booked into a body, whose TP then sold it and closed
    // the body — while the entry kept resting.
    const seed = createFillLedger('coinbase', pair, pair, { quiet: true });
    seed.startNewCycle();
    seed.ingestFill(withTime(T1));
    seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-old', sellOrderId: 'tp-old' });
    seed.ingestFill(withTime({ tradeId: 'tp-old-t1', orderId: 'tp-old', side: 'sell', size: 0.004, price: 51000, netFee: 0 }));
    seed.persist();

    const T2A = { tradeId: 'entry-1-t2a', orderId: ORDER_ID, side: 'buy', size: 0.002, price: 50000, netFee: 0 };
    const fillSource = { fills: [T1, T2A] };
    const { eng } = makeEngine(pair, fillSource, { ...OPEN_PARTIAL, size: 0.004, filledSize: 0.006, filledValue: 300 });
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: ORDER_ID, price: 50000, assetQty: 0.006, sizeUsdc: 300, placedAt: Date.now() - 60000 }];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    const p = eng._getPositionState();
    const held = bodiesFor(p).reduce((sum, b) => sum + b.assetQty, 0);
    assert.ok(Math.abs(held - 0.002) < 1e-9, `only the unsold new tranche is held (got ${held})`);
  });

  it('a settled tranche with nothing new since is left alone', async () => {
    const pair = '__teststartuppartial_g__';
    const seed = createFillLedger('coinbase', pair, pair, { quiet: true });
    seed.startNewCycle();
    seed.ingestFill(withTime(T1));
    seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-old', sellOrderId: 'tp-old' });
    seed.ingestFill(withTime({ tradeId: 'tp-old-t1', orderId: 'tp-old', side: 'sell', size: 0.004, price: 51000, netFee: 0 }));
    seed.persist();

    const fillSource = { fills: [T1] };
    const { eng } = makeEngine(pair, fillSource);
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: ORDER_ID, price: 50000, assetQty: 0.006, sizeUsdc: 300, placedAt: Date.now() - 60000 }];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    const p = eng._getPositionState();
    assert.equal(bodiesFor(p).length, 0, 'no body is created for asset that was already sold');
    assert.ok((p.pendingEntryOrders || []).some(e => e.orderId === ORDER_ID), 'the resting entry stays tracked');

    // The first live poll after restart: the executor's partial tracker starts
    // at 0, so the unchanged filledSize reads as an advance.
    await eng._test.handleOrderFill({
      orderId: ORDER_ID, side: 'buy', status: 'OPEN',
      filledSize: 0.004, filledValue: 200, averageFilledPrice: 50000, isPartialFill: true,
    });
    const after = eng._getPositionState();
    assert.equal(bodiesFor(after).length, 0, 'the first poll must not rebook the settled tranche either');
    assert.ok((after.pendingEntryOrders || []).some(e => e.orderId === ORDER_ID), 'the resting entry stays tracked after the poll');
  });

  it('a fill pass with only duplicate rows books the unsettled ones and never the settled ones', async () => {
    const pair = '__teststartuppartial_j__';
    const T2A = { tradeId: 'entry-1-t2a', orderId: ORDER_ID, side: 'buy', size: 0.002, price: 50000, netFee: 0 };
    const seed = createFillLedger('coinbase', pair, pair, { quiet: true });
    seed.startNewCycle();
    seed.ingestFill(withTime(T1));
    seed.annotateFillsByOrderId(ORDER_ID, { isBodyOwned: true, bodyId: 'body-old', sellOrderId: 'tp-old' });
    seed.ingestFill(withTime(T2A));
    seed.persist();

    // Drive handleOrderFill directly (no start(), so no boot repairs run).
    const { eng } = makeEngine(pair, { fills: [T1, T2A] });
    eng._test.setRunning(true);
    eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' });
    await eng._test.handleOrderFill({
      orderId: ORDER_ID, side: 'buy', status: 'OPEN',
      filledSize: 0.006, filledValue: 300, averageFilledPrice: 50000, isPartialFill: true,
    });
    const held = bodiesFor(eng._getPositionState()).reduce((sum, b) => sum + b.assetQty, 0);
    assert.ok(Math.abs(held - 0.002) < 1e-9, `only the unsettled tranche is booked (got ${held})`);
  });

  it('an untagged or other-fund partially filled open buy gets no body, no ledger rows, no adoption and no cancel (#2574)', async () => {
    const otherFundTag = createEngineClientOrderId('coinbase', '__some_other_fund__');
    for (const [suffix, clientOrderId] of [['u', 'ui-manual-buy-1'], ['f', otherFundTag]]) {
      const pair = `__teststartuppartial_untagged_${suffix}__`;
      const cancelled = [];
      const { eng, restored } = makeEngine(pair, { fills: [T1] }, { ...OPEN_PARTIAL, clientOrderId }, {
        cancelOrder: async (id) => { cancelled.push(id); return { success: true }; },
      });
      const result = await eng.start();
      assert.equal(result.success, true, `start() must succeed: ${result.error}`);
      const p = eng._getPositionState();
      assert.equal(bodiesFor(p).length, 0, 'no body');
      assert.ok(!(p.pendingEntryOrders || []).some(e => e.orderId === ORDER_ID), 'not adopted as a pending entry');
      assert.ok(!restored.includes(ORDER_ID), 'executor never tracks it');
      assert.deepEqual(cancelled, [], 'never cancelled');
      const ledger = createFillLedger('coinbase', pair, pair, { quiet: true });
      assert.equal(ledger.getAllFills().length, 0, 'no ledger rows');
      assert.equal((p.celestialBodies || []).filter(b => b.tpOrderId).length, 0, 'no TP sell');
    }
  });

  it('adopted orphan entry: persisted to pendingEntryOrders and its tranche booked into a body', async () => {
    const fillSource = { fills: [T1] };
    const { eng, restored, restoreSpecs } = makeEngine('__teststartuppartial_c__', fillSource);

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);

    let p = eng._getPositionState();
    assert.ok(restored.includes(ORDER_ID));
    // The adopted orphan has no saved window: it is re-armed with the longest
    // adaptive window (not the orderStaleMs floor), and the persisted row keeps it.
    const cfg = eng._getConfig();
    const expectedStaleMs = Math.max(cfg.orderStaleMs, cfg.maxIntervalMs);
    assert.ok(expectedStaleMs > 0);
    assert.equal(restoreSpecs.find(s => s.type === 'entry').staleMs, expectedStaleMs);
    assert.equal(p.pendingEntryOrders.find(e => e.orderId === ORDER_ID).staleMs, expectedStaleMs);
    const tracked = (p.pendingEntryOrders || []).find(e => e.orderId === ORDER_ID);
    assert.ok(tracked, 'the adopted orphan must be persisted so it survives the next restart');
    assert.ok(Math.abs(tracked.assetQty - 0.006) < 1e-9, `persisted at its unfilled remainder (got ${tracked.assetQty})`);
    assert.equal(bodiesFor(p).length, 1);
    assert.equal(bodiesFor(p)[0].assetQty, 0.004);

    await deliverFilled(eng, fillSource);

    p = eng._getPositionState();
    assert.ok(Math.abs(bodiesFor(p)[0].assetQty - 0.01) < 1e-9);
    assert.equal(p.cycleBuys, 1);
  });

  it('a failed booking does not abort startup and leaves the order tracked for the live path', async () => {
    const fillSource = { fills: [T1] };
    const { eng, restored } = makeEngine('__teststartuppartial_d__', fillSource);
    // placeBodyTpOrder rejecting is a throw inside handleOrderFill's commit.
    const exec = eng._test.getOrderExecutor();
    eng._test.setOrderExecutor({ ...exec, placeBodyTpOrder: async () => { throw new Error('tp placement down'); } });
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [{ orderId: ORDER_ID, price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 60000 }];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must still succeed: ${result.error}`);
    const p = eng._getPositionState();
    assert.ok(restored.includes(ORDER_ID));
    assert.ok((p.pendingEntryOrders || []).some(e => e.orderId === ORDER_ID), 'entry stays in pendingEntryOrders');
  });
});

describe('startup booking of a partially-filled open ladder rung (issue #2572)', () => {
  for (const lifecycle of ['active', 'draining']) {
    it(`a fund in the ${lifecycle} lifecycle books the rung's offline tranche into a body and keeps the rung at its remainder`, async () => {
      const fillSource = { fills: [T1] };
      const { eng, restored, restoreSpecs } = makeEngine(`__teststartupladderpartial_${lifecycle}__`, fillSource);
      const pos = eng._getPositionState();
      pos.lifecycle = lifecycle;
      pos.ladderActive = true;
      pos.pendingLadderOrders = [{ orderId: ORDER_ID, price: 50000, assetQty: 0.01, sizeUsdc: 500, ladderIndex: 0, placedAt: Date.now() - 60000 }];

      const result = await eng.start();
      assert.equal(result.success, true, `start() must succeed: ${result.error}`);
      assert.equal(result.autoClosed, undefined, 'a fund holding a booked rung tranche is not empty');

      const p = eng._getPositionState();
      assert.equal(p.lifecycle, lifecycle);
      assert.ok(restored.includes(ORDER_ID));
      assert.equal(restoreSpecs.find(s => s.type === 'ladder_entry').ladderIndex, 0);
      const bodies = bodiesFor(p);
      assert.equal(bodies.length, 1, 'startup must commit the filled tranche into a body');
      assert.ok(Math.abs(bodies[0].assetQty - 0.004) < 1e-9, `body holds the tranche (got ${bodies[0].assetQty})`);
      assert.equal(p.cycleBuys, 1);
      const rung = (p.pendingLadderOrders || []).find(o => o.orderId === ORDER_ID);
      assert.ok(rung, 'the still-open rung stays tracked');
      assert.ok(Math.abs(rung.assetQty - 0.006) < 1e-9, `rung shrinks to its unfilled remainder (got ${rung.assetQty})`);
      assert.equal(p.ladderActive, true);
    });
  }
});
