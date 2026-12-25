// @ts-check
// A rejected new-body TP must leave its buy rows and accounting committed.
const { it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-buy-booking-tp-rejection');
const configUtils = require('../src/config/config-utils');
const originalUpdate = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
// Fault the TP sizing dependency so placeBodyTp itself rejects. Executor
// transport errors are deliberately caught and returned as false by that step.
const sizerModule = require('../src/regime/position-sizer');
const originalCreateSizer = sizerModule.createPositionSizer;
let beforeTpSizing = () => {};
sizerModule.createPositionSizer = (...args) => {
  const sizer = originalCreateSizer(...args);
  const originalCalculate = sizer.calculateTakeProfitSize;
  sizer.calculateTakeProfitSize = (...params) => {
    beforeTpSizing();
    return originalCalculate(...params);
  };
  return sizer;
};
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { loadFundRegimeState } = require('../src/regime/regime-state-store');

/** Each buy the fund's bodies hold, as [fill time, cost]. */
const datedBuys = (position) => position.celestialBodies.flatMap((body) => body.buyOrders.map((buy) => [buy.filledAt, buy.sizeUsdc]));

/** @type {ReturnType<typeof createRegimeEngine>[]} */
const engines = [];
after(() => {
  for (const engine of engines) engine._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdate;
  sizerModule.createPositionSizer = originalCreateSizer;
  isolatedData.cleanup();
});

it('commits new-body ownership, rows and cycle accounting before TP rejection, then skips replay (#1021, #131)', async () => {
  const pair = '__test1135__';
  const orderId = 'new-body-reject';
  const failure = new Error('TP sizing unavailable');
  const fill = { tradeId: 'new-body-reject-t1', orderId, side: 'buy',
    price: '2000', size: '0.01', totalCommission: '0.02', rebate: '0',
    tradeTime: '2026-01-01T00:00:00.000Z' };
  let placements = 0;
  let acknowledgements = 0;
  const engine = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
  engines.push(engine);
  engine._test.setRunning(true);
  engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
  engine._test.setAdapter({ getOrderFills: async () => [fill] });
  const position = engine._getPositionState();
  const ledger = engine.getFillLedger();
  position.pendingEntryOrders = [{ orderId, assetQty: 0.01, sizeUsdc: 20.02 }];
  const filledAt = Date.parse(fill.tradeTime);
  position.minimumBuy = { startedAt: filledAt, boughtUsdc: 0, lastBuyAt: null };
  const recorded = { minimumBuy: { startedAt: filledAt, boughtUsdc: 20.02, lastBuyAt: filledAt }, buys: [[filledAt, 20.02]] };
  const purchaseRecord = () => ({ minimumBuy: position.minimumBuy, buys: datedBuys(position) });
  engine._test.setOrderExecutor({
    getOrderPlacedAt: () => null,
    getPendingCounts: () => ({ total: 0 }),
    isLadderOrder: () => false,
    handleOrderFill: () => { acknowledgements++; },
    placeBodyTpOrder: async () => assert.fail('sizing rejects before exchange placement'),
  });
  beforeTpSizing = () => {
    placements++;
    const [body] = position.celestialBodies;
    const [row] = ledger.getFillsForOrder(orderId);
    assert.equal(position.celestialBodies.length, 1);
    assert.equal(body.assetQty, 0.01);
    assert.equal(body.costBasis, 20.02);
    assert.equal(position.totalAsset, 0.01, 'aggregate state is synced before TP');
    assert.equal(row.isBodyOwned, true, 'booked row is annotated before the rejecting await');
    assert.equal(row.bodyId, body.id);
    assert.equal(row.bodyTier, body.tier);
    assert.equal(position.cycleBuys, 1, 'cycle accounting is committed before TP');
    assert.equal(position.lastEntryPrice, 2000);
    assert.equal(position.lastFilledBuy?.orderId, position.celestialBodies?.[0].sourceOrderIds[0], 'the newest filled buy is remembered');
    assert.ok(position.lastEntryTime > 0);
    assert.deepEqual(purchaseRecord(), recorded, 'the purchase is recorded before TP');
    throw failure;
  };
  const status = { orderId, side: 'buy', status: 'FILLED', filledSize: 0.01,
    filledValue: 20, totalFees: 0.02, averageFilledPrice: 2000, confirmedFills: [fill] };
  await assert.rejects(engine._test.handleOrderFill(status), error => error === failure);
  assert.equal(acknowledgements, 0, 'failed pass does not acknowledge the entry');
  const committedBody = position.celestialBodies[0];
  await engine._test.handleOrderFill(status);
  assert.equal(placements, 1, 'retry leaves TP repair to reconciliation');
  assert.equal(position.cycleBuys, 1);
  assert.deepEqual(position.celestialBodies, [committedBody]);
  assert.deepEqual(purchaseRecord(), recorded, 'the retry does not record the purchase again');
  assert.deepEqual(position.pendingEntryOrders, []);
  assert.equal(acknowledgements, 1, 'terminal recommit retires and acknowledges the entry');
  assert.equal(ledger.getFillsForOrder(orderId).length, 1);
});

/** A live fund with a Minimum Buy window that began at `startedAt`. */
const startRecordingFund = (pair, startedAt, getFills) => {
  const engine = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
  engines.push(engine);
  beforeTpSizing = () => {};
  engine._test.setRunning(true);
  engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
  engine._test.setAdapter({ getOrderFills: async () => getFills(), getOrder: async () => ({ status: 'OPEN', filledSize: 0 }) });
  engine._test.setOrderExecutor({
    getOrderPlacedAt: () => null,
    getPendingCounts: () => ({ total: 0 }),
    isLadderOrder: () => false,
    handleOrderFill: () => {},
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
  });
  const position = engine._getPositionState();
  position.minimumBuy = { startedAt, boughtUsdc: 0, lastBuyAt: null };
  return { engine, position };
};

it('records a partial fill and the rest of its order once each, and a replay adds nothing', async () => {
  const pair = 'TSTA-USD';
  const orderId = 'partial-then-full';
  const startedAt = Date.parse('2026-01-01T00:00:00.000Z');
  const minute = 60_000;
  const row = (tradeId, size, fee, at) => ({ tradeId, orderId, side: 'buy', price: '100', size,
    totalCommission: fee, rebate: '0', tradeTime: new Date(at).toISOString() });
  let fills = [row('t1', '0.4', '1', startedAt + minute)];
  const { engine, position } = startRecordingFund(pair, startedAt, () => fills);
  position.pendingEntryOrders = [{ orderId, price: 100, assetQty: 1, sizeUsdc: 100, placedAt: startedAt }];

  await engine._test.handleOrderFill({ orderId, side: 'buy', status: 'PARTIALLY_FILLED', isPartialFill: true,
    filledSize: 0.4, averageFilledPrice: 100 });
  assert.deepEqual(position.minimumBuy, { startedAt, boughtUsdc: 41, lastBuyAt: startedAt + minute });
  assert.deepEqual(datedBuys(position), [[startedAt + minute, 41]]);

  fills = [...fills, row('t2', '0.6', '2', startedAt + 2 * minute)];
  const filled = { orderId, side: 'buy', status: 'FILLED', filledSize: 1, averageFilledPrice: 100 };
  const full = {
    minimumBuy: { startedAt, boughtUsdc: 103, lastBuyAt: startedAt + 2 * minute },
    buys: [[startedAt + minute, 41], [startedAt + 2 * minute, 62]],
  };
  await engine._test.handleOrderFill(filled);
  await engine._test.handleOrderFill(filled);
  assert.equal(position.celestialBodies?.reduce((sum, body) => sum + body.costBasis, 0), 103);
  assert.deepEqual({ minimumBuy: position.minimumBuy, buys: datedBuys(position) }, full);
  const saved = loadFundRegimeState('coinbase', pair).position;
  assert.deepEqual({ minimumBuy: saved.minimumBuy, buys: datedBuys(saved) }, full, 'a restart keeps them');
});

it('does not record a fee charged in the bought asset as dollars', async () => {
  const orderId = 'base-fee';
  const startedAt = Date.parse('2026-01-01T00:00:00.000Z');
  const { engine, position } = startRecordingFund('TSTB-USD', startedAt, () => [{ tradeId: 'b1', orderId, side: 'buy',
    price: '100', size: '1', totalCommission: '0.5', commissionAsset: 'TSTB', rebate: '0', tradeTime: '2026-01-01T00:01:00.000Z' }]);
  await engine._test.handleOrderFill({ orderId, side: 'buy', status: 'FILLED', filledSize: 1, averageFilledPrice: 100 });
  assert.equal(position.minimumBuy?.boughtUsdc, 100);
  assert.equal(datedBuys(position)[0][1], 100);
});
