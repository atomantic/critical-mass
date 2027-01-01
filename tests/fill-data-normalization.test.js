// @ts-check
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
//
// Regression tests for issue #2808:
// - Single canonical `normalizeOrderStatusToFillData` preserves `totalFees`
//   (undefined when absent, numeric when present) and derives `isPartialFill`
//   from `!isFilledStatus(orderStatus)` by default.
// - Crypto.com fails closed in `ingestOrderFillEvidence` whenever
//   `fillData.totalFees` is absent/unknown, invalid, or non-zero (only explicit
//   zero permits synthetic fallback).
// - Coinbase terminal fallback via `reconcileBodyTps`, `catchUpTerminalEntry`,
//   startup recovery (`checkOfflineOrderFills`), WebSocket (`handleOrderUpdate`),
//   and polling (`onFillDetected`) books the order's actual `totalFees` delta.
// - Offline `FILLED` (and completionPercentage=100) body TPs recovered on
//   startup run with `isPartialFill: false` and never invoke
//   `freezePartialSellFill` / `cancelOrder`.
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const { useVirtualClock } = require('./virtual-clock');
const isolatedData = createIsolatedDataDir('cm-fill-data-normalization-test');

const configUtils = require('../src/config/config-utils');
const { tradeEvents } = require('../src/trade-events');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');
const { normalizeOrderStatusToFillData } = require('../src/regime/regime-pure-helpers');
const { drainPendingWrites } = require('../src/storage/pending-writes');

const engines = [];
after(() => {
  for (const eng of engines.splice(0)) {
    eng._test.setRunning(false);
    eng._test.clearTimers();
  }
  isolatedData.cleanup();
});

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

const near = (actual, expected, label = '') =>
  assert.ok(Math.abs(actual - expected) < 1e-8, `${label ? `${label}: ` : ''}expected ${expected}, got ${actual}`);

const makeExecutor = (over = {}) => ({
  capabilities: { liveReconciliation: true },
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-placed' }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  cancelAllLadderOrders: async () => ({ cancelled: 0 }),
  getPendingLadderOrders: () => [],
  getPendingOrdersList: () => [],
  getPendingEntries: () => new Map(),
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  handleOrderCancel: () => {},
  getPendingCounts: () => ({ total: 0 }),
  getOrderPlacedAt: () => null,
  isLadderOrder: () => false,
  restorePendingOrder: () => {},
  ...over,
});

const makeBody = (id, avgPrice, qty, tpOrderId, assetOnOrder = qty) => ({
  id,
  tier: 'ASTEROID',
  assetQty: qty,
  costBasis: qty * avgPrice,
  avgPrice,
  tpPrice: avgPrice * 1.02,
  tpOrderId,
  assetOnOrder,
  buyOrders: [{ orderId: `buy-${id}` }],
  sourceOrderIds: [`buy-${id}`],
});

let pairSeq = 0;
const makeEngine = ({ exchange = 'coinbase', adapter = {}, executor = {}, bodies = [] } = {}) => {
  const pair = `__test2808_${exchange}_${++pairSeq}__`;
  const eng = createRegimeEngine(exchange, pair, { dryRun: false, productId: pair }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter({
    getOpenOrders: async () => [],
    getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    getOrderFills: async () => [],
    cancelOrder: async () => ({ success: true }),
    ...adapter,
  });
  eng._test.setOrderExecutor(makeExecutor(executor));
  const pos = eng._getPositionState();
  pos.celestialBodies = bodies;
  pos.totalAsset = bodies.reduce((sum, b) => sum + b.assetQty, 0);
  pos.totalCostBasis = bodies.reduce((sum, b) => sum + b.costBasis, 0);
  engines.push(eng);
  return Object.assign(eng, { pair });
};

describe('normalizeOrderStatusToFillData (#2808)', () => {
  it('preserves totalFees when present (number or string) and leaves undefined when absent', () => {
    const base = { status: 'FILLED', filledSize: '0.01', filledValue: '500', averageFilledPrice: '50000' };

    for (const absent of [undefined, null]) {
      const result = normalizeOrderStatusToFillData('ord-1', 'buy', { ...base, totalFees: absent });
      assert.equal(result.totalFees, undefined);
      assert.equal(result.isPartialFill, false);
      assert.equal(result.status, 'FILLED');
      assert.equal(result.filledSize, 0.01);
      assert.equal(result.filledValue, 500);
      assert.equal(result.averageFilledPrice, 50000);
    }

    assert.equal(normalizeOrderStatusToFillData('ord-1', 'buy', { ...base, totalFees: 0 }).totalFees, 0);
    assert.equal(normalizeOrderStatusToFillData('ord-1', 'buy', { ...base, totalFees: '0' }).totalFees, 0);
    assert.equal(normalizeOrderStatusToFillData('ord-1', 'buy', { ...base, totalFees: 0.42 }).totalFees, 0.42);
    assert.equal(normalizeOrderStatusToFillData('ord-1', 'buy', { ...base, totalFees: '0.42' }).totalFees, 0.42);
    assert.ok(Number.isNaN(normalizeOrderStatusToFillData('ord-1', 'buy', { ...base, totalFees: 'bad' }).totalFees));
    assert.ok(Number.isNaN(normalizeOrderStatusToFillData('ord-1', 'buy', { ...base, totalFees: '' }).totalFees));
  });

  it('derives isPartialFill from !isFilledStatus(orderStatus) and honors explicit overrides', () => {
    assert.equal(normalizeOrderStatusToFillData('o1', 'sell', { status: 'FILLED', filledSize: 1 }).isPartialFill, false);

    // Coinbase completionPercentage=100 before status flips (#155)
    const openComplete = normalizeOrderStatusToFillData('o2', 'sell', {
      status: 'OPEN', completionPercentage: 100, filledSize: 1, totalFees: 0.25,
    });
    assert.equal(openComplete.status, 'FILLED');
    assert.equal(openComplete.isPartialFill, false);
    assert.equal(openComplete.totalFees, 0.25);

    const cancelledComplete = normalizeOrderStatusToFillData('o3', 'sell', {
      status: 'CANCELLED', completionPercentage: 100, filledSize: 1, totalFees: 0.25,
    });
    assert.equal(cancelledComplete.status, 'FILLED');
    assert.equal(cancelledComplete.isPartialFill, false);

    for (const status of ['OPEN', 'PARTIALLY_FILLED', 'CANCELLED', 'EXPIRED']) {
      const partial = normalizeOrderStatusToFillData('o4', 'sell', { status, filledSize: 0.4 });
      assert.equal(partial.status, status);
      assert.equal(partial.isPartialFill, true);
    }

    // Explicit overrides take precedence over derived defaults
    const overridden = normalizeOrderStatusToFillData('o5', 'buy', {
      status: 'FILLED', filledSize: 0.5, totalFees: 0.1,
    }, { isPartialFill: true, placedAt: 12345, filledSize: 0.6 });
    assert.equal(overridden.isPartialFill, true);
    assert.equal(overridden.placedAt, 12345);
    assert.equal(overridden.filledSize, 0.6);
    assert.equal(overridden.totalFees, 0.1);
  });
});

describe('Crypto.com unknown-fee fail-closed guard (#2808)', () => {
  for (const [label, totalFees] of [
    ['undefined (omitted)', undefined],
    ['null', null],
    ['empty string', ''],
    ['NaN', NaN],
    ['positive fee', 0.25],
    ['negative rebate', -0.1],
  ]) {
    it(`refuses synthetic terminal fallback when totalFees is ${label}`, async (t) => {
      const clock = useVirtualClock(t);
      const eng = makeEngine({
        exchange: 'cryptocom',
        adapter: { getOrderFills: async () => [] },
      });
      const status = {
        orderId: `cdc-fail-${label}`,
        side: 'buy',
        status: 'FILLED',
        filledSize: 0.01,
        filledValue: 500,
        averageFilledPrice: 50000,
        ...(totalFees !== undefined && { totalFees }),
      };

      await assert.rejects(
        clock.run(eng._test.handleOrderFill(status)),
        { message: /Trade fees unconfirmed/, incompleteFills: true },
      );
      assert.equal(eng.getFillLedger().getFillsForOrder(status.orderId).length, 0);
      assert.equal(eng._getPositionState().celestialBodies.length, 0);
    });
  }

  for (const [label, totalFees] of [['numeric zero', 0], ['string zero', '0']]) {
    it(`allows synthetic terminal fallback when totalFees is explicit ${label}`, async (t) => {
      const clock = useVirtualClock(t);
      const eng = makeEngine({
        exchange: 'cryptocom',
        adapter: { getOrderFills: async () => [] },
      });
      const orderId = `cdc-zero-${label}`;

      await clock.run(eng._test.handleOrderFill({
        orderId, side: 'buy', status: 'FILLED',
        filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, totalFees,
      }));
      const rows = eng.getFillLedger().getFillsForOrder(orderId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].netFee, 0);
    });
  }

  it('reconcileBodyTps on Crypto.com fails closed when orderStatus omits totalFees or reports non-zero fees', async (t) => {
    const clock = useVirtualClock(t);
    for (const [label, totalFees] of [['omitted', undefined], ['non-zero', 0.5]]) {
      const orderId = `cdc-tp-${label}`;
      const body = makeBody(`b-${label}`, 50000, 0.01, orderId);
      const eng = makeEngine({
        exchange: 'cryptocom',
        bodies: [body],
        adapter: {
          getOrder: async () => ({
            status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000,
            ...(totalFees !== undefined && { totalFees }),
          }),
          getOrderFills: async () => [],
        },
      });

      await clock.run(Promise.all(eng._test.reconcileBodyTps()));

      assert.equal(eng.getFillLedger().getFillsForOrder(orderId).length, 0, `${label}: must not synthesize $0-fee sell`);
      assert.equal(eng._getPositionState().celestialBodies.length, 1, `${label}: body remains tracked for retry`);
      assert.equal(eng._getPositionState().realizedPnL, 0);
    }
  });

  it('catchUpTerminalEntry on Crypto.com fails closed when orderStatus omits totalFees and re-arms tracking', async (t) => {
    const clock = useVirtualClock(t);
    const restored = [];
    const orderId = 'cdc-orphan-unknown-fee';
    const eng = makeEngine({
      exchange: 'cryptocom',
      adapter: {
        getOrder: async () => ({
          status: 'FILLED', filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000,
        }),
        getOrderFills: async () => [],
      },
      executor: {
        restorePendingOrder: (id, spec) => restored.push({ id, spec }),
      },
    });
    eng._getPositionState().pendingEntryOrders = [
      { orderId, price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 5000 },
    ];

    await clock.run(eng._test.reconcileTick());

    assert.equal(eng.getFillLedger().getFillsForOrder(orderId).length, 0, 'must not synthesize $0-fee buy');
    assert.equal(eng._getPositionState().celestialBodies.length, 0);
    assert.ok(restored.some(r => r.id === orderId), 'tracking must be re-armed for retry');
  });
});

describe('Coinbase terminal fallback fee preservation (#2808)', () => {
  it('reconcileBodyTps FILLED books actual totalFees on terminal fallback and credits net P&L to capital', async (t) => {
    const clock = useVirtualClock(t);
    const orderId = 'cb-reconcile-tp-fee';
    const body = makeBody('cb-b1', 50000, 0.01, orderId);
    const eng = makeEngine({
      exchange: 'coinbase',
      bodies: [body],
      adapter: {
        getOrder: async () => ({
          status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000, totalFees: 0.51,
        }),
        getOrderFills: async () => [],
      },
    });
    const capitalBefore = eng._getConfig().maxUsdcDeployed;
    const alerts = [];
    const onTrade = (event) => { if (event.type === 'body_tp_filled') alerts.push(event); };
    tradeEvents.on('trade', onTrade);
    t.after(() => tradeEvents.off('trade', onTrade));

    await clock.run(Promise.all(eng._test.reconcileBodyTps()));

    assert.equal(alerts.length, 1);
    near(alerts[0].data.pnl, 9.49, 'alerted net profit');
    const rows = eng.getFillLedger().getFillsForOrder(orderId);
    assert.equal(rows.length, 1);
    near(rows[0].netFee, 0.51, 'synthetic sell fee');
    // Proceeds = 510 - 0.51 = 509.49; costBasis = 500; P&L = 9.49
    near(eng._getPositionState().realizedPnL, 9.49, 'realizedPnL');
    near(eng._getConfig().maxUsdcDeployed - capitalBefore, 9.49, 'maxUsdcDeployed capital growth');
    // Read back from the config file: a restart must keep the growth.
    near(configUtils.getRegimeConfig('coinbase', eng.pair).maxUsdcDeployed, eng._getConfig().maxUsdcDeployed, 'saved maxUsdcDeployed');
    assert.equal(eng._getPositionState().celestialBodies.length, 0);
  });

  it('reconcileBodyTps FILLED books only the unbooked totalFees delta after an earlier partial fill', async (t) => {
    const clock = useVirtualClock(t);
    const orderId = 'cb-reconcile-tp-delta';
    const body = makeBody('cb-b2', 50000, 0.01, orderId);
    const eng = makeEngine({
      exchange: 'coinbase',
      bodies: [body],
      adapter: {
        getOrder: async () => ({
          status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000, totalFees: 0.51,
        }),
        getOrderFills: async () => [],
      },
    });
    // Pre-ingest an earlier partial trade row covering 0.004 @ 51000 with 0.20 fee
    eng.getFillLedger().ingestFill({
      tradeId: 'cb-tp-partial-1', orderId, side: 'sell', size: 0.004, price: 51000,
      netFee: 0.20, tradeTime: new Date().toISOString(),
    }, null);

    await clock.run(Promise.all(eng._test.reconcileBodyTps()));

    const rows = eng.getFillLedger().getFillsForOrder(orderId);
    const synthetic = rows.find(r => r.tradeId.startsWith('synthetic-'));
    assert.ok(synthetic, 'synthetic gap row must be ingested for the remaining 0.006');
    near(synthetic.netFee, 0.31, 'fee delta (0.51 cumulative - 0.20 booked)');
    near(rows.reduce((sum, r) => sum + Number(r.netFee || 0), 0), 0.51, 'total order fees');
  });

  it('catchUpTerminalEntry books actual totalFees into Coinbase buy costBasis on terminal fallback', async (t) => {
    const clock = useVirtualClock(t);
    const orderId = 'cb-catchup-buy-fee';
    const eng = makeEngine({
      exchange: 'coinbase',
      adapter: {
        getOrder: async () => ({
          status: 'FILLED', filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, totalFees: 0.45,
        }),
        getOrderFills: async () => { throw new Error('fills unavailable'); },
      },
    });
    eng._getPositionState().pendingEntryOrders = [
      { orderId, price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 5000 },
    ];

    await clock.run(eng._test.reconcileTick());

    const rows = eng.getFillLedger().getFillsForOrder(orderId);
    assert.equal(rows.length, 1);
    near(rows[0].netFee, 0.45, 'synthetic buy fee');
    const body = eng._getPositionState().celestialBodies.find(b => b.sourceOrderIds.includes(orderId));
    assert.ok(body, 'body created for caught-up buy');
    near(body.costBasis, 500.45, 'costBasis includes buy fees');
  });

  it('startup recovery (checkOfflineOrderFills) books actual totalFees for offline FILLED body TP and entry', async (t) => {
    const clock = useVirtualClock(t);
    const tpId = 'cb-offline-tp-fee';
    const buyId = 'cb-offline-buy-fee';
    const body = makeBody('cb-offline-b', 50000, 0.01, tpId);
    let cancelCalls = 0;
    let getOpenOrdersCalls = 0;

    const eng = makeEngine({
      exchange: 'coinbase',
      bodies: [body],
      adapter: {
        getOpenOrders: async () => { getOpenOrdersCalls++; return []; },
        cancelOrder: async () => { cancelCalls++; return { success: true }; },
        getOrder: async (id) => (id === tpId
          ? { status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000, totalFees: 0.51 }
          : { status: 'FILLED', filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, totalFees: 0.40 }),
        getOrderFills: async () => [],
      },
      executor: {
        getPendingEntries: () => new Map([[buyId, { type: 'entry', placedAt: Date.now() - 5000 }]]),
      },
    });
    const capitalBefore = eng._getConfig().maxUsdcDeployed;

    await clock.run(eng._test.checkOfflineOrderFills());

    assert.equal(cancelCalls, 0, 'offline FILLED body TP must not invoke freezePartialSellFill / cancelOrder');
    assert.equal(getOpenOrdersCalls, 1, 'offline FILLED body TP must not re-query getOpenOrders');

    const tpRows = eng.getFillLedger().getFillsForOrder(tpId);
    assert.equal(tpRows.length, 1);
    near(tpRows[0].netFee, 0.51, 'offline TP fee');
    near(eng._getPositionState().realizedPnL, 9.49, 'offline TP realizedPnL');
    near(eng._getConfig().maxUsdcDeployed - capitalBefore, 9.49, 'offline TP capital growth');

    const buyRows = eng.getFillLedger().getFillsForOrder(buyId);
    assert.equal(buyRows.length, 1);
    near(buyRows[0].netFee, 0.40, 'offline buy fee');
    const newBody = eng._getPositionState().celestialBodies.find(b => b.sourceOrderIds.includes(buyId));
    assert.ok(newBody, 'new body created for offline buy');
    near(newBody.costBasis, 500.40, 'offline buy costBasis includes fees');
  });

  it('WebSocket handleOrderUpdate and polled onFillDetected preserve totalFees on terminal fallback', async (t) => {
    const clock = useVirtualClock(t);
    const eng = makeEngine({
      exchange: 'coinbase',
      adapter: { getOrderFills: async () => [] },
    });

    eng._getPositionState().pendingEntryOrders = [{ orderId: 'ws-buy-fee', price: 50000, assetQty: 0.01, sizeUsdc: 500 }];
    eng._test.handleWsOrderUpdate({
      orderId: 'ws-buy-fee', side: 'buy', status: 'FILLED',
      filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, totalFees: 0.35,
    });
    await clock.run(drainPendingWrites(5_000));
    near(eng.getFillLedger().getFillsForOrder('ws-buy-fee')[0].netFee, 0.35, 'WS FILLED fee');

    await clock.run(eng._test.handlePolledFill('poll-buy-fee', {
      orderId: 'poll-buy-fee', side: 'buy', status: 'FILLED',
      filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000, totalFees: 0.42,
    }));
    near(eng.getFillLedger().getFillsForOrder('poll-buy-fee')[0].netFee, 0.42, 'polled FILLED fee');
  });
});

describe('Offline full-TP startup recovery avoids freezePartialSellFill (#2808)', () => {
  for (const [label, orderStatus] of [
    ['status=FILLED', { status: 'FILLED', filledSize: 0.009, filledValue: 459, averageFilledPrice: 51000, totalFees: 0.45 }],
    ['OPEN with completionPercentage=100 (#155)', { status: 'OPEN', completionPercentage: 100, filledSize: 0.009, filledValue: 459, averageFilledPrice: 51000, totalFees: 0.45 }],
  ]) {
    it(`recovers offline body TP (${label}) with isPartialFill=false, books holdback reserves, and never calls cancelOrder`, async (t) => {
      const clock = useVirtualClock(t);
      const tpId = `offline-full-tp-${label}`;
      // Body holds 0.01 BTC, TP was placed for 0.009 (designed 0.001 holdback)
      const body = makeBody(`b-${label}`, 50000, 0.01, tpId, 0.009);
      let cancelCalls = 0;
      let getOpenOrdersCalls = 0;

      const eng = makeEngine({
        exchange: 'coinbase',
        bodies: [body],
        adapter: {
          getOpenOrders: async () => { getOpenOrdersCalls++; return []; },
          cancelOrder: async () => { cancelCalls++; return { success: true }; },
          getOrder: async () => orderStatus,
          // Empty fills proves it did NOT enter freezePartialSellFill (which throws on empty finalFills)
          getOrderFills: async () => [],
        },
      });

      await clock.run(eng._test.checkOfflineOrderFills());

      assert.equal(cancelCalls, 0, 'must never invoke cancelOrder for a full offline TP');
      assert.equal(getOpenOrdersCalls, 1, 'must only query getOpenOrders once for initial snapshot');
      const pos = eng._getPositionState();
      assert.equal(pos.celestialBodies.length, 0, 'completed body closed, not re-listed as partial');
      near(pos.realizedAssetPnL, 0.001, 'designed holdback booked as asset reserves');
      // The closing sale pays back the whole 500 cost; proceeds = 459 - 0.45 = 458.55; pnl = -41.45
      near(pos.realizedPnL, -41.45, 'realized USD P&L charges the whole body cost and totalFees');
    });
  }
});

describe('Adapter and executor omit-fee preservation (#2808)', () => {
  it('Crypto.com adapter leaves omitted order fees undefined so offline full-TP recovery fails closed', async (t) => {
    const clock = useVirtualClock(t);
    const keysPath = path.join(isolatedData.root, 'cdc-keys.json');
    fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'fixture', apiSecret: 'fixture' }));
    const originalFetch = global.fetch;
    let orderInfo = {
      order_id: 'cdc-real-tp',
      instrument_name: 'BTC_USDT',
      side: 'SELL',
      status: 'FILLED',
      quantity: '0.01',
      cumulative_quantity: '0.01',
      cumulative_value: '510',
      avg_price: '51000',
      create_time: Date.now() - 2000,
      update_time: Date.now() - 1000,
    };
    global.fetch = fetchFixture(async (_url, options) => {
      const req = parseFixtureJson(options.body);
      let result;
      if (req.method === 'private/get-open-orders') result = { data: [] };
      else if (req.method === 'private/get-order-detail') result = { order_info: orderInfo };
      else if (req.method === 'private/get-trades') result = { data: [] };
      else throw new Error(`Unexpected method ${req.method}`);
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, result }) };
    });
    try {
      const adapter = createCryptocomAdapter(keysPath);
      const omitted = await clock.run(adapter.getOrder('cdc-real-tp'));
      assert.equal(omitted.totalFees, undefined, 'omitted fee fields must not coerce to 0');

      const body = makeBody('cdc-real-b', 50000, 0.01, 'cdc-real-tp');
      const eng = makeEngine({ exchange: 'cryptocom', bodies: [body], adapter });
      await clock.run(eng._test.checkOfflineOrderFills());

      assert.equal(eng.getFillLedger().getFillsForOrder('cdc-real-tp').length, 0, 'must not book synthetic $0-fee sell');
      assert.equal(eng._getPositionState().celestialBodies.length, 1, 'body retained until trades confirm fees');
      assert.equal(eng._getPositionState().realizedPnL, 0);

      // Explicit zero fee and positive fee still parse numerically
      orderInfo = { ...orderInfo, cumulative_fee: '0' };
      assert.equal((await clock.run(adapter.getOrder('cdc-real-tp'))).totalFees, 0);
      orderInfo = { ...orderInfo, cumulative_fee: '0.25' };
      assert.equal((await clock.run(adapter.getOrder('cdc-real-tp'))).totalFees, 0.25);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('safeCancelOrder and cancelBodyTpOrder preserve omitted totalFees as undefined instead of fabricating 0', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({
        status: 'CANCELLED', side: 'SELL', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000,
      }),
    };
    const exec = createOrderExecutor('cryptocom', { entryOffsetBps: 10, orderStaleMs: 30_000 }, exchangeAdapterFixture(adapter), 'BTC-USDT', {});
    exec.restoreBodyTpOrder('body-omit-fee', 'tp-omit-fee', 0.01, 51000);

    const result = await clock.run(exec.cancelBodyTpOrder('body-omit-fee'));
    assert.equal(result.cancelled, true);
    assert.equal(result.filledSize, 0.004);
    assert.equal(result.totalFees, undefined, 'omitted totalFees must stay undefined across cancel booking');
  });
});
