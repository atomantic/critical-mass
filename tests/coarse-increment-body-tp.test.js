// @ts-check
//
// Issue #2811: coarse baseIncrement markets (e.g. 1 or 0.01) must floor body
// TP quantities inside sizeBodyTpAt(), validate planBodyTp()'s $0.01 P&L floor
// against the floored quantity, propagate adapter baseSize into
// body.assetOnOrder, classify 100% fills as full (booking holdback and
// incrementing cycle/body completion counters), and keep adopted orphan TPs
// stable across reconcileBodyTps().
//
// Disk safety: throwaway pairs under a disposable temp root removed in after().
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-coarse-increment-tp-test');

const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime-engine');
const { createOrderExecutor } = require('../src/order-executor');
const { createTpPlacement } = require('../src/regime-tp-placement');
const { createPositionSizer } = require('../src/position-sizer');
const { createInitialRegimePositionState, loadFundRegimeState } = require('../src/regime-state-store');
const { createEngineClientOrderId } = require('../src/engine-client-order-id');
const { prepareLimitOrder } = require('../src/adapters/normalize');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');

const engines = [];
const executors = [];
after(async () => {
  for (const eng of engines) {
    await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  for (const exec of executors) exec.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolatedData.cleanup();
});

let pairSeq = 0;
const nextPair = () => `__coarse_${process.pid}_${++pairSeq}__`;

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

/** @returns {import('../src/celestial-hierarchy').CelestialBody} */
const makeBody = ({ id = 'body-coarse-1', assetQty, avgPrice, costBasis = assetQty * avgPrice, buyOrderId = 'buy-coarse-1' }) => ({
  id,
  tier: 'satellite',
  createdAt: 0,
  lastMergedAt: 0,
  mergeCount: 0,
  assetQty,
  avgPrice,
  costBasis,
  tpOrderId: null,
  tpPrice: 0,
  assetOnOrder: 0,
  sourceOrderIds: [buyOrderId],
  buyOrders: [{ orderId: buyOrderId, price: avgPrice, assetQty, sizeUsdc: costBasis }],
});

describe('coarse baseIncrement body TP planning and P&L floor (#2811)', () => {
  const makePlanner = ({ productDetails, config: configOver = {}, marketPrice = 10, priceIncrement = 0.01 }) => {
    const config = { ...REGIME_DEFAULTS, holdbackRatio: 0.5, feeRate: 0.001, tpMult: 1, tpMinPercent: 1, tpMaxPercent: 5, ...configOver };
    const positionState = createInitialRegimePositionState();
    const positionSizer = createPositionSizer('coinbase', config);
    const api = createTpPlacement({
      core: {
        exchange: 'coinbase',
        baseCurrency: 'TOKEN',
        isDryRun: false,
        config,
        logger: noopLogger,
        positionState,
        fillLedger: { annotateFillsByOrderIds: () => {} },
        positionSizer,
        getOrderExecutor: () => ({
          placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
          cancelBodyTpOrder: async () => { throw new Error('Unexpected TP cancellation'); },
        }),
        getPriceIncrement: () => priceIncrement,
      },
      regimeDetector: { getMode: () => 'HARVEST' },
      getMacroRegime: () => null,
      tpPlacementInFlight: new Set(),
      dustWaitLoggedQty: new Map(),
      getMarketState: () => ({ recentSwing: 0, lastPrice: marketPrice }),
      getProductDetails: () => productDetails,
      saveLiveStateGuarded: () => true,
    });
    return { api, config, positionState };
  };

  it('floors sellQty to baseIncrement=1 and rejects negative P&L at 1%, bumps TP% when near break-even, and approves at 2%', () => {
    const productDetails = { baseMinSize: '1', baseIncrement: '1', quoteIncrement: '0.01' };
    const body = makeBody({ assetQty: 50.9, avgPrice: 10, costBasis: 509 });

    // At 1% ($10.10): raw sellQty ~50.65 floors to 50 -> 50 * 10.10 * 0.999 - 509 = -$4.505 < $0.01 -> rejected.
    const tight = makePlanner({ productDetails, config: { tpMinPercent: 1 } });
    const sizedAt1010 = tight.api.sizeBodyTpAt(body, 10.10);
    assert.ok('sellQty' in sizedAt1010);
    assert.equal(sizedAt1010.sellQty, 50);
    assert.equal(sizedAt1010.holdbackQty, 0.9);
    const rejected = tight.api.planBodyTp(body);
    assert.equal(rejected.skip, 'negative_pnl');
    assert.ok(rejected.finalEstPnl < 0.01);

    // At 1.9% ($10.19): 50 * 10.19 * 0.999 - 509 = -$0.0095 < $0.01 -> bump loop raises TP% to $10.20 (+$0.49).
    const nearBreakeven = makePlanner({ productDetails, config: { tpMinPercent: 1.9 } });
    const bumped = nearBreakeven.api.planBodyTp(body);
    assert.ok('sellQty' in bumped);
    assert.ok(Math.abs(bumped.tpPrice - 10.20) < 1e-9);
    assert.equal(bumped.sellQty, 50);
    assert.equal(bumped.holdbackQty, 0.9);
    assert.ok(bumped.sellQty * bumped.tpPrice * (1 - 0.001) - body.costBasis >= 0.01);

    // At 2% ($10.20): 50 * 10.20 * 0.999 - 509 = +$0.49 >= $0.01 -> approved without bumping.
    const healthy = makePlanner({ productDetails, config: { tpMinPercent: 2 } });
    const plan = healthy.api.planBodyTp(body);
    assert.ok('sellQty' in plan);
    assert.ok(Math.abs(plan.tpPrice - 10.20) < 1e-9);
    assert.equal(plan.sellQty, 50);
    assert.equal(plan.holdbackQty, 0.9);
  });

  it('floors sellQty to baseIncrement=0.01 and rejects or bumps TP% when floored proceeds are below $0.01', () => {
    const productDetails = { baseMinSize: '0.29', baseIncrement: '0.01', quoteIncrement: '0.01' };
    const body = makeBody({ assetQty: 0.4, avgPrice: 100, costBasis: 40 });

    // At 1% ($101): 0.39 * 101 * 0.999 - 40 = -$0.649 < $0.01 -> rejected.
    const tight = makePlanner({ productDetails, config: { tpMinPercent: 1 }, marketPrice: 100 });
    assert.equal(tight.api.planBodyTp(body).skip, 'negative_pnl');

    // At 2.65% ($102.65): 0.39 * 102.65 * 0.999 - 40 = -$0.0065 < $0.01 -> bumped to clear $0.01.
    const nearBreakeven = makePlanner({ productDetails, config: { tpMinPercent: 2.65 }, marketPrice: 100 });
    const bumped = nearBreakeven.api.planBodyTp(body);
    assert.ok('sellQty' in bumped);
    assert.equal(bumped.sellQty, 0.39);
    assert.equal(bumped.holdbackQty, 0.01);
    assert.ok(bumped.tpPrice > 102.65);
    assert.ok(bumped.sellQty * bumped.tpPrice * (1 - 0.001) - body.costBasis >= 0.01);
  });
});

describe('placeBodyTpOrder() propagates adapter baseSize into executor tracking and body.assetOnOrder (#2811)', () => {
  it('returns and tracks the adapter-floored baseSize and falls back to roundedQty when absent', async () => {
    const pair = nextPair();
    const product = { baseIncrement: '1', quoteIncrement: '0.01', baseMinSize: '1' };
    let onAcceptedPayload = null;
    /** @type {import('./helpers/exchange-adapter-fixture').AdapterFixture} */
    const adapter = {
      name: 'coinbase',
      placeLimitSell: async (_productId, baseAmount, price, opts) => {
        const prepared = prepareLimitOrder(product, baseAmount, price);
        return {
          success: true,
          orderId: 'tp-floored-1',
          clientOrderId: opts.clientOrderId,
          status: /** @type {const} */ ('OPEN'),
          baseSize: prepared.roundedAmount,
          limitPrice: prepared.roundedPrice,
        };
      },
    };
    const exec = createOrderExecutor('coinbase', { orderStaleMs: 60_000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), pair, {}, pair);
    executors.push(exec);

    const res = await exec.placeBodyTpOrder(50.65, 10.20, 'body-1', 10, {
      onAccepted: (accepted) => { onAcceptedPayload = accepted; },
    });
    assert.equal(res.success, true);
    assert.equal(res.orderId, 'tp-floored-1');
    assert.equal(res.baseSize, 50);
    assert.equal(onAcceptedPayload?.baseSize, 50);
    const pending = exec.getPendingOrdersList().find((o) => o.orderId === 'tp-floored-1');
    assert.equal(pending?.size, 50);

    // Fallback when an adapter omits baseSize (e.g. reconciled unknown placement).
    adapter.placeLimitSell = async (_productId, _baseAmount, _price, opts) => ({
      success: true,
      orderId: 'tp-fallback-2',
      clientOrderId: opts.clientOrderId,
      status: /** @type {const} */ ('OPEN'),
    });
    const fallback = await exec.placeBodyTpOrder(1.39, 101, 'body-2', 100);
    assert.equal(fallback.success, true);
    assert.equal(fallback.baseSize, 1.39);
  });

  it('persists adapter baseSize to body.assetOnOrder during onAccepted even when productDetails is not yet loaded', async () => {
    const pair = nextPair();
    const product = { baseIncrement: '1', quoteIncrement: '0.01', baseMinSize: '1' };
    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
    engines.push(eng);
    eng.updateConfig({ tpMinPercent: 2, tpMaxPercent: 5, holdbackRatio: 0.5, feeRate: 0.001 });
    eng._test.setRunning(true);
    // Simulate productDetails still null on the engine while the adapter floors to baseIncrement=1.
    eng._test.setProductDetails(null);
    const adapter = {
      name: 'coinbase',
      getOpenOrders: async () => [],
      placeLimitSell: async (_productId, baseAmount, price, opts) => {
        const prepared = prepareLimitOrder(product, baseAmount, price);
        return {
          success: true,
          orderId: 'tp-adapter-floored',
          clientOrderId: opts.clientOrderId,
          status: /** @type {const} */ ('OPEN'),
          baseSize: prepared.roundedAmount,
          limitPrice: prepared.roundedPrice,
        };
      },
    };
    eng._test.setAdapter(adapter);
    const exec = createOrderExecutor('coinbase', { orderStaleMs: 60_000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), pair, {}, pair);
    executors.push(exec);
    eng._test.setOrderExecutor(exec);

    const pos = eng._getPositionState();
    const body = makeBody({ id: 'b-adapter', assetQty: 50.9, avgPrice: 10, costBasis: 509 });
    pos.celestialBodies = [body];
    pos.totalAsset = 50.9;
    pos.totalCostBasis = 509;

    await eng._test.placeTakeProfitOrder();

    assert.equal(body.tpOrderId, 'tp-adapter-floored');
    assert.equal(body.assetOnOrder, 50, 'in-memory body.assetOnOrder reflects adapter baseSize');
    const persisted = loadFundRegimeState('coinbase', pair)?.position?.celestialBodies?.find((b) => b.id === 'b-adapter');
    assert.equal(persisted?.assetOnOrder, 50, 'persisted body.assetOnOrder reflects adapter baseSize');

    // While productDetails is still unloaded, reconcileTick() must NOT treat the
    // adapter-floored assetOnOrder (50) as stale vs unfloored sizeBodyTpAt (50.40098039).
    const cancels = [];
    adapter.getOrder = async () => ({ status: /** @type {const} */ ('OPEN'), filledSize: 0 });
    adapter.cancelOrder = async (id) => { cancels.push(id); return { success: true }; };
    await eng._test.reconcileTick();
    assert.deepEqual(cancels, [], 'reconcile must not churn a healthy TP while baseIncrement is unloaded');
    assert.equal(body.tpOrderId, 'tp-adapter-floored');
    assert.equal(body.assetOnOrder, 50);
  });

  it('cancels an accepted TP when unloaded increments cause adapter flooring to break the $0.01 P&L floor, and does not thrash', async () => {
    const pair = nextPair();
    const product = { baseIncrement: '1', quoteIncrement: '0.01', baseMinSize: '1' };
    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
    engines.push(eng);
    // At 1% ($10.10): unfloored 50.65 clears $0.01 (+$2.03), but adapter-floored 50 loses -$4.505.
    eng.updateConfig({ tpMinPercent: 1, tpMaxPercent: 5, holdbackRatio: 0.5, feeRate: 0.001 });
    eng._test.setRunning(true);
    eng._test.setProductDetails(null);

    const placed = [];
    const cancelled = [];
    const adapter = {
      name: 'coinbase',
      getOpenOrders: async () => [],
      placeLimitSell: async (_productId, baseAmount, price, opts) => {
        const prepared = prepareLimitOrder(product, baseAmount, price);
        const orderId = `tp-underwater-${placed.length + 1}`;
        placed.push({ orderId, baseAmount, roundedAmount: prepared.roundedAmount });
        return {
          success: true,
          orderId,
          clientOrderId: opts.clientOrderId,
          status: /** @type {const} */ ('OPEN'),
          baseSize: prepared.roundedAmount,
          limitPrice: prepared.roundedPrice,
        };
      },
      cancelOrder: async (orderId) => {
        cancelled.push(orderId);
        return { success: true };
      },
      getOrder: async (orderId) => ({
        status: cancelled.includes(orderId) ? 'CANCELLED' : 'OPEN',
        filledSize: 0,
      }),
    };
    eng._test.setAdapter(adapter);
    const exec = createOrderExecutor('coinbase', { orderStaleMs: 60_000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), pair, {}, pair);
    executors.push(exec);
    eng._test.setOrderExecutor(exec);

    const pos = eng._getPositionState();
    const body = makeBody({ id: 'b-underwater', assetQty: 50.9, avgPrice: 10, costBasis: 509 });
    pos.celestialBodies = [body];
    pos.totalAsset = 50.9;
    pos.totalCostBasis = 509;

    await eng._test.placeTakeProfitOrder();
    assert.equal(placed.length, 1);
    assert.deepEqual(cancelled, ['tp-underwater-1'], 'underwater adapter-floored TP is cancelled immediately');
    assert.equal(body.tpOrderId, null, 'body does not keep the cancelled underwater TP');
    assert.equal(body.assetOnOrder, 0);
    const persisted = loadFundRegimeState('coinbase', pair)?.position?.celestialBodies?.find((b) => b.id === 'b-underwater');
    assert.equal(persisted?.tpOrderId, null, 'disk state reflects the cancelled TP');

    // A second placement pass before productDetails loads must not place/cancel thrash.
    await eng._test.placeTakeProfitOrder();
    assert.equal(placed.length, 1, 'no repeat place/cancel churn while baseIncrement stays unloaded');
  });

  it('persists pendingTpCancelExecution and retains ownership when cancelling an underwater TP reports execution', async () => {
    const pair = nextPair();
    const product = { baseIncrement: '1', quoteIncrement: '0.01', baseMinSize: '1' };
    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
    engines.push(eng);
    eng.updateConfig({ tpMinPercent: 1, tpMaxPercent: 5, holdbackRatio: 0.5, feeRate: 0.001 });
    eng._test.setRunning(true);
    eng._test.setProductDetails(null);

    const adapter = {
      name: 'coinbase',
      getOpenOrders: async () => [],
      placeLimitSell: async (_productId, baseAmount, price, opts) => {
        const prepared = prepareLimitOrder(product, baseAmount, price);
        return {
          success: true,
          orderId: 'tp-partial-cancel',
          clientOrderId: opts.clientOrderId,
          status: /** @type {const} */ ('OPEN'),
          baseSize: prepared.roundedAmount,
          limitPrice: prepared.roundedPrice,
        };
      },
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => ({
        status: 'CANCELLED',
        filledSize: 10,
        filledValue: 101,
        averageFilledPrice: 10.10,
        totalFees: 0.101,
      }),
    };
    eng._test.setAdapter(adapter);
    const exec = createOrderExecutor('coinbase', { orderStaleMs: 60_000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), pair, {}, pair);
    executors.push(exec);
    eng._test.setOrderExecutor(exec);

    const pos = eng._getPositionState();
    const body = makeBody({ id: 'b-partial-cancel', assetQty: 50.9, avgPrice: 10, costBasis: 509 });
    pos.celestialBodies = [body];
    pos.totalAsset = 50.9;
    pos.totalCostBasis = 509;

    await eng._test.placeTakeProfitOrder();
    assert.equal(body.tpOrderId, 'tp-partial-cancel', 'ownership is retained after cancel-with-execution');
    assert.equal(body.assetOnOrder, 50);
    assert.deepEqual(body.pendingTpCancelExecution, {
      orderId: 'tp-partial-cancel',
      filledSize: 10,
      filledValue: 101,
      averageFilledPrice: 10.10,
      totalFees: 0.101,
    });
    const persisted = loadFundRegimeState('coinbase', pair)?.position?.celestialBodies?.find((b) => b.id === 'b-partial-cancel');
    assert.equal(persisted?.pendingTpCancelExecution?.filledSize, 10);
  });

  it('propagates originalSize from ambiguous placement reconciliation and intent recovery into body.assetOnOrder', async () => {
    const pair = nextPair();
    let onAcceptedPayload = null;
    /** @type {import('./helpers/exchange-adapter-fixture').AdapterFixture} */
    const adapter = {
      name: 'coinbase',
      placeLimitSell: async (_productId, _baseAmount, _price, opts) => {
        throw Object.assign(new Error('network timeout'), { unknownOutcome: true, clientOrderId: opts.clientOrderId });
      },
      findOrderByClientOrderId: async (clientOrderId) => ({
        orderId: 'tp-reconciled-50',
        productId: pair,
        side: 'SELL',
        status: /** @type {const} */ ('OPEN'),
        filledSize: 0,
        filledValue: 0,
        averageFilledPrice: 0,
        completionPercentage: 0,
        createdTime: new Date().toISOString(),
        clientOrderId,
        originalSize: 50,
      }),
    };
    const exec = createOrderExecutor('coinbase', { orderStaleMs: 60_000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), pair, {}, pair);
    executors.push(exec);

    const res = await exec.placeBodyTpOrder(50.65, 10.20, 'body-rec-1', 10, {
      onAccepted: (accepted) => { onAcceptedPayload = accepted; },
    });
    assert.equal(res.success, true);
    assert.equal(res.orderId, 'tp-reconciled-50');
    assert.equal(res.baseSize, 50);
    assert.equal(onAcceptedPayload?.baseSize, 50);
    assert.equal(exec.getPendingOrdersList().find((o) => o.orderId === 'tp-reconciled-50')?.size, 50);

    // When a reconciled lookup omits originalSize, placeBodyTpOrder must not fabricate baseSize from roundedQty.
    adapter.findOrderByClientOrderId = async (clientOrderId) => ({
      orderId: 'tp-reconciled-nosize',
      productId: pair,
      side: 'SELL',
      status: /** @type {const} */ ('OPEN'),
      filledSize: 0,
      filledValue: 0,
      averageFilledPrice: 0,
      completionPercentage: 0,
      createdTime: new Date().toISOString(),
      clientOrderId,
    });
    const noSizeRes = await exec.placeBodyTpOrder(50.65, 10.20, 'body-rec-2', 10);
    assert.equal(noSizeRes.success, true);
    assert.equal(noSizeRes.baseSize, undefined);

    // Intent adoption uses found.originalSize / intent.baseSize rather than pre-floor intent.size.
    const adopted = exec.adoptPlacement(
      { orderId: 'tp-intent-adopt', originalSize: 50 },
      { action: 'body_tp', bodyId: 'body-rec-3', price: 10.20, size: 50.65, createdAt: Date.now() },
    );
    assert.equal(adopted.tracked, true);
    assert.equal(exec.getPendingOrdersList().find((o) => o.orderId === 'tp-intent-adopt')?.size, 50);
  });

  it('cancels when adapter-floored limitPrice breaks $0.01 floor, marks unresolved cancels with needsTpReprice, and avoids zeroed marker on filled cancel', async () => {
    const pair = nextPair();
    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
    engines.push(eng);
    // Planned 50 @ $10.20 clears $0.01 (+$0.49), but coarse quoteIncrement=1 floors limitPrice to $10 (-$9.50).
    eng.updateConfig({ tpMinPercent: 2, tpMaxPercent: 5, holdbackRatio: 0.5, feeRate: 0.001 });
    eng._test.setRunning(true);
    eng._test.setProductDetails({ baseMinSize: '1', baseIncrement: '1', quoteIncrement: '0.01' });

    const cancelled = [];
    let getOrderOutcome = () => ({ status: 'CANCELLED', filledSize: 0 });
    const adapter = {
      name: 'coinbase',
      getOpenOrders: async () => [],
      placeLimitSell: async (_productId, baseAmount, _price, opts) => ({
        success: true,
        orderId: `tp-quote-${cancelled.length + 1}`,
        clientOrderId: opts.clientOrderId,
        status: /** @type {const} */ ('OPEN'),
        baseSize: baseAmount,
        limitPrice: 10,
      }),
      cancelOrder: async (orderId) => { cancelled.push(orderId); return { success: true }; },
      getOrder: async () => getOrderOutcome(),
    };
    eng._test.setAdapter(adapter);
    const exec = createOrderExecutor('coinbase', { orderStaleMs: 60_000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), pair, {}, pair);
    executors.push(exec);
    eng._test.setOrderExecutor(exec);

    const pos = eng._getPositionState();
    const body = makeBody({ id: 'b-quote-floor', assetQty: 50.9, avgPrice: 10, costBasis: 509 });
    pos.celestialBodies = [body];
    pos.totalAsset = 50.9;
    pos.totalCostBasis = 509;

    // 1. Clean cancel clears tpOrderId and needsTpReprice.
    await eng._test.placeTakeProfitOrder();
    assert.deepEqual(cancelled, ['tp-quote-1']);
    assert.equal(body.tpOrderId, null);
    assert.equal(body.needsTpReprice, undefined);

    // 2. Unresolved cancel keeps tpOrderId, stores placed limitPrice, and sets needsTpReprice=true.
    eng._test.setOrderExecutor({
      placeBodyTpOrder: async (qty, _price, _bodyId, _avg, opts) => {
        const accepted = { orderId: 'tp-unresolved-1', baseSize: qty, limitPrice: 10 };
        if (opts?.onAccepted) await opts.onAccepted(accepted);
        return { success: true, ...accepted };
      },
      cancelBodyTpOrder: async () => ({ cancelled: false, filled: false, filledSize: 0 }),
      getPendingCounts: () => ({ total: 1 }),
    });
    await eng._test.placeTakeProfitOrder();
    assert.equal(body.tpOrderId, 'tp-unresolved-1');
    assert.equal(body.tpPrice, 10);
    assert.equal(body.needsTpReprice, true, 'unresolved underwater cancel sets needsTpReprice so reconcile retries');
    const persisted = loadFundRegimeState('coinbase', pair)?.position?.celestialBodies?.find((b) => b.id === 'b-quote-floor');
    assert.equal(persisted?.needsTpReprice, true);

    // 3. Filled cancel retains ownership without writing a zeroed pendingTpCancelExecution marker.
    body.tpOrderId = null;
    body.tpPrice = 0;
    body.assetOnOrder = 0;
    delete body.needsTpReprice;
    eng._test.setOrderExecutor({
      placeBodyTpOrder: async (qty, _price, _bodyId, _avg, opts) => {
        const accepted = { orderId: 'tp-filled-cancel-1', baseSize: qty, limitPrice: 10 };
        if (opts?.onAccepted) await opts.onAccepted(accepted);
        return { success: true, ...accepted };
      },
      cancelBodyTpOrder: async () => ({ cancelled: false, filled: true, filledSize: 50 }),
      getPendingCounts: () => ({ total: 1 }),
    });
    await eng._test.placeTakeProfitOrder();
    assert.equal(body.tpOrderId, 'tp-filled-cancel-1');
    assert.equal(body.pendingTpCancelExecution, undefined, 'filled outcome does not write a zeroed cancel-execution marker');
    assert.equal(body.needsTpReprice, undefined);
  });
});

describe('coarse baseIncrement 100% TP fill classification, holdback booking, and orphan reconcile (#2811)', () => {
  const cases = [
    {
      label: 'baseIncrement=1 (50.9 assetQty -> placed 50, holdback 0.9)',
      productDetails: { baseMinSize: '1', baseIncrement: '1', quoteIncrement: '0.01' },
      assetQty: 50.9,
      avgPrice: 10,
      tpMinPercent: 2,
      expectedSellQty: 50,
      expectedHoldback: 0.9,
      expectedTpPrice: 10.20,
    },
    {
      label: 'baseIncrement=0.01 (1.4 assetQty -> placed 1.39, holdback 0.01)',
      productDetails: { baseMinSize: '0.29', baseIncrement: '0.01', quoteIncrement: '0.01' },
      assetQty: 1.4,
      avgPrice: 100,
      tpMinPercent: 1,
      expectedSellQty: 1.39,
      expectedHoldback: 0.01,
      expectedTpPrice: 101,
    },
  ];

  for (const tc of cases) {
    it(`${tc.label}: 100% fill classifies as full fill, books retained holdback, and increments cyclesCompleted/bodiesCompleted`, async () => {
      const pair = nextPair();
      const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
      engines.push(eng);
      eng.updateConfig({ tpMinPercent: tc.tpMinPercent, tpMaxPercent: 5, holdbackRatio: 0.5, feeRate: 0.001 });
      eng._test.setRunning(true);
      eng._test.setProductDetails(tc.productDetails);

      const placedOrderId = `tp-full-${pairSeq}`;
      const adapter = {
        name: 'coinbase',
        getOpenOrders: async () => [],
        placeLimitSell: async (_productId, baseAmount, price, opts) => {
          const prepared = prepareLimitOrder(tc.productDetails, baseAmount, price);
          return {
            success: true,
            orderId: placedOrderId,
            clientOrderId: opts.clientOrderId,
            status: /** @type {const} */ ('OPEN'),
            baseSize: prepared.roundedAmount,
            limitPrice: prepared.roundedPrice,
          };
        },
        getOrderFills: async (orderId) => (orderId === placedOrderId ? [{
          tradeId: `${placedOrderId}-t1`,
          orderId: placedOrderId,
          side: 'sell',
          productId: pair,
          price: tc.expectedTpPrice,
          size: tc.expectedSellQty,
          sizeInQuote: tc.expectedSellQty * tc.expectedTpPrice,
          commission: Number((tc.expectedSellQty * tc.expectedTpPrice * 0.001).toFixed(6)),
          totalCommission: Number((tc.expectedSellQty * tc.expectedTpPrice * 0.001).toFixed(6)),
          netFee: Number((tc.expectedSellQty * tc.expectedTpPrice * 0.001).toFixed(6)),
          rebate: 0,
          liquidityIndicator: undefined,
          tradeTime: new Date().toISOString(),
        }] : []),
      };
      eng._test.setAdapter(adapter);
      const exec = createOrderExecutor('coinbase', { orderStaleMs: 60_000, entryOffsetBps: 10 }, exchangeAdapterFixture(adapter), pair, {}, pair);
      executors.push(exec);
      eng._test.setOrderExecutor(exec);

      const pos = eng._getPositionState();
      const body = makeBody({ id: `b-fill-${pairSeq}`, assetQty: tc.assetQty, avgPrice: tc.avgPrice, buyOrderId: `buy-${pairSeq}` });
      pos.celestialBodies = [body];
      pos.totalAsset = tc.assetQty;
      pos.totalCostBasis = body.costBasis;
      eng.getFillLedger().ingestFill({
        tradeId: `trade-buy-${pairSeq}`,
        orderId: `buy-${pairSeq}`,
        side: 'buy',
        price: String(tc.avgPrice),
        size: String(tc.assetQty),
      }, { skipPersist: true });

      await eng._test.placeTakeProfitOrder();
      assert.equal(body.tpOrderId, placedOrderId);
      assert.ok(Math.abs(body.tpPrice - tc.expectedTpPrice) < 1e-9);
      assert.equal(body.assetOnOrder, tc.expectedSellQty);

      await eng._test.handleOrderFill({
        orderId: placedOrderId,
        side: 'sell',
        isPartialFill: false,
      });

      assert.equal(pos.celestialBodies.length, 0, '100% fill closes the body instead of leaving unsellable dust');
      assert.equal(pos.cyclesCompleted, 1, 'cyclesCompleted increments on full fill');
      assert.equal(pos.celestialState.bodiesCompleted, 1, 'bodiesCompleted increments on full fill');
      assert.ok(
        Math.abs(pos.realizedAssetPnL - tc.expectedHoldback) < 1e-8,
        `expected realizedAssetPnL ${tc.expectedHoldback}, got ${pos.realizedAssetPnL}`
      );
      const sellRows = eng.getFillLedger().getFillsForOrder(placedOrderId);
      assert.equal(sellRows.length, 1);
      assert.notEqual(sellRows[0].partialFill, true, 'must not be tagged as a partial fill');
      assert.ok(Math.abs(sellRows[0].bodyHoldbackAsset - tc.expectedHoldback) < 1e-8);
    });

    it(`${tc.label}: adopted orphan TP is NOT cancelled or replaced on subsequent reconcileTick()`, async () => {
      const pair = nextPair();
      const orphanId = crypto.randomUUID();
      const orphanOrder = {
        orderId: orphanId,
        productId: pair,
        side: 'SELL',
        status: /** @type {const} */ ('OPEN'),
        size: tc.expectedSellQty,
        originalSize: tc.expectedSellQty,
        price: tc.expectedTpPrice,
        filledSize: 0,
        createdTime: '2026-11-21T07:53:41Z',
        clientOrderId: createEngineClientOrderId('coinbase', pair),
      };

      const cancelCalls = [];
      const placeCalls = [];
      const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
      engines.push(eng);
      eng.updateConfig({ tpMinPercent: tc.tpMinPercent, tpMaxPercent: 5, holdbackRatio: 0.5, feeRate: 0.001 });

      const adapter = {
        name: 'coinbase',
        getProductIncrements: async () => tc.productDetails,
        getCurrentPrice: async () => tc.avgPrice,
        getOpenOrders: async () => [orphanOrder],
        getAccountBalance: async () => ({ available: 0, hold: 0 }),
        getOrder: async (orderId) => (orderId === orphanId
          ? { status: /** @type {const} */ ('OPEN'), filledSize: 0 }
          : { status: 'CANCELLED', filledSize: 0 }),
        getOrderFills: async () => [],
        getCandles: async () => [],
        cancelOrder: async (orderId) => {
          cancelCalls.push(orderId);
          return { success: true };
        },
        loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
      };
      eng._test.setAdapter(adapter);
      eng._test.setOrderExecutor({
        capabilities: { liveReconciliation: true },
        safeCancelOrder: async (orderId) => { cancelCalls.push(orderId); return { cancelled: true, filled: false, filledSize: 0 }; },
        getPendingOrdersList: () => [],
        getPendingEntries: () => new Map(),
        isBodyTpOrder: () => false,
        setPriceIncrement: () => {},
        getPendingCounts: () => ({ total: 0 }),
        getOrderPlacedAt: () => null,
        isLadderOrder: () => false,
        restorePendingOrder: () => {},
        markSettled: () => {},
        checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
        handleOrderFill: () => {},
        restoreBodyTpOrder: () => {},
        cancelBodyTpOrder: async (_bodyId, orderId) => { cancelCalls.push(orderId); return { cancelled: true, filled: false, filledSize: 0 }; },
        placeBodyTpOrder: async (size, price, bodyId) => {
          placeCalls.push([bodyId, size, price]);
          return { success: true, orderId: 'tp-replaced', baseSize: size };
        },
        removeBodyTracking: () => {},
        exportState: () => ({}),
        cancelAllEntries: async () => {},
        cancelAllLadderOrders: async () => {},
        handleOrderCancel: () => {},
      });

      const body = makeBody({ id: `b-orphan-${pairSeq}`, assetQty: tc.assetQty, avgPrice: tc.avgPrice, buyOrderId: `buy-o-${pairSeq}` });
      eng._getPositionState().celestialBodies = [body];
      eng.getFillLedger().ingestFill({
        tradeId: `trade-o-${pairSeq}`,
        orderId: `buy-o-${pairSeq}`,
        side: 'buy',
        price: String(tc.avgPrice),
        size: String(tc.assetQty),
      }, { skipPersist: true });

      const startRes = await eng.start();
      assert.equal(startRes.success, true, `start() must succeed: ${startRes.error}`);
      const [liveBody] = eng._getPositionState().celestialBodies;
      assert.equal(liveBody.tpOrderId, orphanId, 'startup adopts the coarse-increment orphan TP');
      assert.equal(liveBody.assetOnOrder, tc.expectedSellQty);
      assert.deepEqual(cancelCalls, []);
      assert.deepEqual(placeCalls, []);

      // Run a full reconcile tick — must keep the adopted orphan TP untouched.
      await eng._test.reconcileTick();

      assert.equal(liveBody.tpOrderId, orphanId, 'reconcileTick must not replace healthy adopted orphan TP');
      assert.equal(liveBody.assetOnOrder, tc.expectedSellQty);
      assert.deepEqual(cancelCalls, [], 'no cancel triggered by baseIncrement rounding');
      assert.deepEqual(placeCalls, [], 'no replacement TP placed');
    });
  }
});
