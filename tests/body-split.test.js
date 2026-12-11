// @ts-check
// Operator body split: the pure planning and data change (src/regime/body-split.js).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { listSplitUnits, planSplitHalves, suggestSplitCuts, applyBodySplit } = require('../src/regime/body-split');

/** @returns {any} */
const makeBody = (overrides = {}) => ({
  id: 'body-orig',
  tier: 'satellite',
  assetQty: 0.03,
  costBasis: 3.3,
  avgPrice: 110,
  tpOrderId: 'tp-1',
  tpPrice: 115,
  assetOnOrder: 0.027,
  createdAt: 1,
  lastMergedAt: 1,
  sourceOrderIds: ['a', 'b', 'c'],
  buyOrders: [
    { orderId: 'a', price: 120, assetQty: 0.01, sizeUsdc: 1.2, filledAt: 1, consumedQty: 0 },
    { orderId: 'b', price: 100, assetQty: 0.01, sizeUsdc: 1.0, filledAt: 2, consumedQty: 0 },
    { orderId: 'c', price: 110, assetQty: 0.01, sizeUsdc: 1.1, filledAt: 3, consumedQty: 0 },
  ],
  mergeCount: 2,
  ...overrides,
});

describe('body split', () => {
  it('lists open buys cheapest first, grouping tranches of one order and skipping consumed and synthetic ones', () => {
    const body = makeBody({
      buyOrders: [
        { orderId: 'a', price: 120, assetQty: 0.01, sizeUsdc: 1.2, filledAt: 1, consumedQty: 0.005 },
        { orderId: 'b', price: 100, assetQty: 0.01, sizeUsdc: 1.0, filledAt: 2, consumedQty: 0.01 },
        { orderId: 'c', price: 110, assetQty: 0.004, sizeUsdc: 0.44, filledAt: 3, consumedQty: 0 },
        { orderId: 'c', price: 110, assetQty: 0.006, sizeUsdc: 0.66, filledAt: 4 },
        { orderId: 'core-migration', price: 90, assetQty: 0.01, sizeUsdc: 0.9 },
      ],
    });
    const units = listSplitUnits(body, (id) => (id === 'c' ? 0.5 : 0));
    assert.deepEqual(units.map((u) => [u.orderId, u.assetQty]), [['c', 0.004 + 0.003], ['a', 0.005]]);
    assert.equal(Math.round(units[1].costBasis * 100) / 100, 0.6);
  });

  it('plans halves that sum to the original, leaving untracked quantity on the kept half', () => {
    const body = makeBody({ assetQty: 0.04, costBasis: 4.2 }); // 0.01 untracked at $0.90
    const units = listSplitUnits(body);
    const plan = planSplitHalves(body, units, new Set(['b']), 500);
    assert.ok(!('error' in plan));
    assert.deepEqual([plan.moved.assetQty, plan.moved.costBasis, plan.moved.avgPrice], [0.01, 1, 100]);
    assert.deepEqual([plan.kept.assetQty, plan.kept.costBasis], [0.03, 3.2]);
    assert.deepEqual(plan.kept.orderIds, ['c', 'a']);
  });

  it('scales the moved half down when the tranches claim more than the body holds', () => {
    const body = makeBody({ assetQty: 0.015, costBasis: 1.65 }); // half the tranche total
    const plan = planSplitHalves(body, listSplitUnits(body), new Set(['b']), 500);
    assert.ok(!('error' in plan));
    assert.equal(plan.moved.assetQty, 0.005);
    assert.equal(plan.kept.assetQty, 0.01);
  });

  it('refuses a split that leaves a half empty', () => {
    const body = makeBody();
    const units = listSplitUnits(body);
    assert.deepEqual(planSplitHalves(body, units, new Set(), 500), { error: 'Each half needs at least one buy' });
    assert.deepEqual(planSplitHalves(body, units, new Set(['a', 'b', 'c']), 500), { error: 'Each half needs at least one buy' });
  });

  it('suggests half the buys, half the value, and the buys below average cost', () => {
    const units = [5, 1, 1, 1].map((cost, i) => ({ orderId: `o${i}`, price: 90 + i * 10, assetQty: 1, costBasis: cost, filledAt: i }));
    assert.deepEqual(suggestSplitCuts(units, 115), { count: 2, value: 1, price: 3 });
    assert.equal(suggestSplitCuts(units.slice(0, 1), 100), null);
  });

  it('applies the split: moves tranches and source ids, clears TPs, drops manual and recovery targets', () => {
    const body = makeBody({ manualTpPct: 5, recovery: { source: 'ema20d', targetPrice: 130, strandedAt: 1, updatedAt: 1 }, consumedCostFraction: 0.2 });
    const plan = planSplitHalves(body, listSplitUnits(body), new Set(['b']), 500);
    assert.ok(!('error' in plan));
    const created = applyBodySplit(body, plan, 1000);
    assert.match(created.id, /^body-b-/);
    assert.deepEqual(created.buyOrders.map((e) => e.orderId), ['b']);
    assert.deepEqual(created.sourceOrderIds, ['b']);
    assert.deepEqual(body.buyOrders.map((e) => e.orderId), ['a', 'c']);
    assert.deepEqual(body.sourceOrderIds, ['a', 'c']);
    assert.equal(created.consumedCostFraction, 0.2);
    assert.equal(body.id, 'body-orig');
    for (const b of [body, created]) {
      assert.equal(b.tpOrderId, null);
      assert.equal(b.tpPrice, 0);
      assert.equal('manualTpPct' in b, false);
      assert.equal('recovery' in b, false);
    }
    assert.equal(created.createdAt, 1000);
  });
});
