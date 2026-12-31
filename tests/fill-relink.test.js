// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planRelink } = require('../src/ledger/fill-relink');

const row = (side, orderId, size, quoteAmount, timestamp, extra = {}) =>
  ({ tradeId: `${orderId}-t`, orderId, side, size, price: quoteAmount / size, quoteAmount, netFee: 0, timestamp, ...extra });

// Two sales of one unit each. A merge re-stamped the first sale's buy onto the
// second, so s1 has no buys and s2 has two; s1 kept a booked P&L of $50.
const mislinked = () => [
  row('buy', 'b1', 1, 100, 1, { bodyId: 'body', sellOrderId: 's2', consumedBy: { s2: 1 } }),
  row('sell', 's1', 1, 110, 2, { bodyId: 'body', bodyPnl: 50, bodyHoldbackAsset: 0 }),
  row('buy', 'b2', 1, 120, 3, { bodyId: 'body', sellOrderId: 's2', consumedBy: { s2: 1 } }),
  row('sell', 's2', 1, 130, 4, { bodyId: 'body', bodyPnl: 10, bodyHoldbackAsset: 0 }),
  // Still held: its resting take-profit stamp must survive.
  row('buy', 'b3', 1, 90, 5, { bodyId: 'open', sellOrderId: 'tp-resting' }),
];

test('re-links each sale to buys made before it and leaves the open position alone', () => {
  const plan = planRelink(mislinked(), 'ETH');
  assert.equal(plan.closes, true);
  assert.deepEqual([...plan.changedBuys.keys()], ['b1']);
  assert.deepEqual(plan.changedBuys.get('b1')?.consumedBy, { s1: 1 });
  // Sales − buys of the closed quantity: (110 + 130) − (100 + 120).
  assert.equal(plan.before.realizedPnL, 60);
  assert.equal(plan.after.realizedPnL, 20);
  assert.deepEqual(plan.sales.map(s => s.after), [10, 10]);
  assert.equal(plan.after.heldOpenAssetQty, 1);
  const b3 = plan.rows.find(r => r.orderId === 'b3');
  assert.equal(b3.sellOrderId, 'tp-resting');
  assert.equal(b3.consumedBy, undefined);
  assert.equal(plan.rows.find(r => r.orderId === 'b1').sellOrderId, 's1');
  // Sell rows are never rewritten.
  assert.deepEqual(plan.rows.filter(r => r.side === 'sell'), mislinked().filter(r => r.side === 'sell'));
});

test('does not close when the ledger has no buy left for a sale', () => {
  const rows = [
    row('buy', 'b1', 1, 100, 1, { bodyId: 'body', sellOrderId: 's1', consumedBy: { s1: 1 } }),
    row('sell', 's1', 2, 220, 2, { bodyPnl: 5, bodyHoldbackAsset: 0 }),
  ];
  const plan = planRelink(rows, 'ETH');
  assert.equal(plan.closes, false);
  assert.deepEqual(plan.shortSales, [{ orderId: 's1', qty: 1 }]);
});

test('changes nothing on a ledger whose links already add up', () => {
  const rows = [
    row('buy', 'b1', 1, 100, 1, { bodyId: 'body', sellOrderId: 's1', consumedBy: { s1: 1 } }),
    row('sell', 's1', 0.99, 108, 2, { bodyId: 'body', bodyPnl: 8, bodyHoldbackAsset: 0.01, holdbackCostCharged: true }),
  ];
  const plan = planRelink(rows, 'ETH');
  assert.equal(plan.closes, true);
  assert.equal(plan.changedBuys.size, 0);
  assert.deepEqual(plan.rows, rows);
});

test('gives quantity the ledger holds open beyond the bodies to a sale that is short', () => {
  // The sale reduced its body but recorded no consumption: the ledger still
  // holds both buys open while the body holds one unit.
  const rows = [
    row('buy', 'b1', 1, 100, 1, { bodyId: 'body' }),
    row('buy', 'b2', 1, 120, 2, { bodyId: 'body' }),
    row('sell', 's1', 1, 130, 3, { bodyId: 'body', bodyPnl: 99, bodyHoldbackAsset: 0 }),
  ];
  assert.equal(planRelink(rows, 'ETH').closes, false);
  const plan = planRelink(rows, 'ETH', { heldQty: 1 });
  assert.equal(plan.closes, true);
  assert.equal(plan.lateQty, 0);
  assert.equal(plan.before.heldOpenAssetQty, 2);
  assert.equal(plan.after.heldOpenAssetQty, 1);
  // The latest earlier buy: 130 − 120.
  assert.equal(plan.after.realizedPnL, 10);
});

test('a sale that outran its buys takes the earliest later buy and reports the quantity', () => {
  const rows = [
    row('sell', 's1', 1, 110, 1, { bodyPnl: 5, bodyHoldbackAsset: 0 }),
    row('buy', 'b1', 1, 100, 2, { bodyId: 'body' }),
  ];
  const plan = planRelink(rows, 'ETH', { heldQty: 0 });
  assert.equal(plan.closes, true);
  assert.equal(plan.lateQty, 1);
  assert.equal(plan.after.realizedPnL, 10);
});

test('collapse folds the history into one closed cycle and draws a shortfall from reserves', () => {
  const rows = [
    row('buy', 'b1', 1, 100, 1, { bodyId: 'x', cycleId: 'cycle-1', sellOrderId: 's1', consumedBy: { s1: 1 } }),
    row('sell', 's1', 0.9, 99, 2, { bodyId: 'x', cycleId: 'cycle-1', bodyPnl: 9, bodyHoldbackAsset: 0.1 }),
    row('buy', 'b2', 1, 120, 3, { bodyId: 'y', cycleId: 'cycle-2', sellOrderId: 's2', consumedBy: { s2: 1 } }),
    // Sold 1.05: 0.05 more than the ledger has buys for, booked under the new rule.
    row('sell', 's2', 1.05, 147, 4, { bodyId: 'y', cycleId: 'cycle-2', bodyPnl: 30, bodyHoldbackAsset: 0, holdbackCostCharged: true }),
    row('buy', 'b3', 1, 90, 5, { bodyId: 'old', cycleId: 'cycle-3' }),
    row('buy', 'b4', 1, 80, 6, { bodyId: 'new', cycleId: 'cycle-5' }),
  ];
  const collapse = { closedCycleId: 'cycle-1', carriedCycleId: 'cycle-4', openCycleId: 'cycle-5' };
  assert.equal(planRelink(rows, 'ETH', { heldQty: 2 }).closes, false);
  const plan = planRelink(rows, 'ETH', { heldQty: 2, collapse });
  assert.equal(plan.closes, true);
  assert.equal(plan.reservesDrawn, 0.05);
  assert.deepEqual(plan.rows.map(r => r.cycleId), ['cycle-1', 'cycle-1', 'cycle-1', 'cycle-1', 'cycle-4', 'cycle-5']);
  const s2 = plan.rows.find(r => r.orderId === 's2');
  assert.equal(s2.bodyReservesSoldAsset, 0.05);
  assert.equal('holdbackCostCharged' in s2, false);
  // Sales − buys of the closed quantity: (99 + 147) − (100 + 120).
  assert.equal(plan.after.realizedPnL, 26);
  // 0.1 held back, 0.05 drawn back out.
  assert.ok(Math.abs(plan.after.realizedAssetPnL - 0.05) < 1e-9);
  assert.equal(plan.after.heldOpenAssetQty, 2);
  // Applying it again changes nothing.
  const again = planRelink(plan.rows, 'ETH', { heldQty: 2, collapse });
  assert.equal(again.changedBuys.size + again.relabeledRows, 0);
});

test('a sale keeps its link to a buy made after it', () => {
  // A sell-first flip: sold at 120, bought back at 100, and linked by hand.
  const rows = [
    row('buy', 'early-buy', 1, 90, 1, { bodyId: 'body' }),
    row('sell', 'flip-sell', 1, 120, 2),
    row('buy', 'flip-buy', 1, 100, 3, { consumedBy: { 'flip-sell': 1 }, sellOrderId: 'flip-sell' }),
  ];
  const plan = planRelink(rows, 'ETH', { heldQty: 1 });
  assert.equal(plan.closes, true);
  assert.equal(plan.changedBuys.size, 0);
  assert.equal(plan.lateQty, 1);
  assert.equal(plan.after.realizedPnL, 20);
});

test('collapse prices unannotated sales from linked buys and zero-cost reserves', () => {
  const rows = [
    row('buy', 'b1', 1, 100, 1, { cycleId: 'cycle-1', consumedBy: { s1: 1 } }),
    row('sell', 's1', 0.9, 99, 2, { cycleId: 'cycle-1', bodyHoldbackAsset: 0.1 }),
    row('buy', 'b2', 1, 120, 3, { cycleId: 'cycle-2', consumedBy: { s2: 1 } }),
    row('sell', 's2', 1.05, 147, 4, { cycleId: 'cycle-2' }),
    row('sell', 's3', 0.02, 3, 5, { cycleId: 'cycle-3' }),
  ];
  const collapse = { closedCycleId: 'cycle-1', carriedCycleId: 'cycle-4', openCycleId: 'cycle-5' };
  const plan = planRelink(rows, 'ETH', { heldQty: 0, collapse });
  assert.equal(plan.closes, true);
  assert.equal(plan.reservesDrawn, 0.07);
  assert.equal(plan.after.realizedAssetPnL, 0.03);
  assert.equal(plan.after.unpairedSellQty, 0);
  assert.equal(plan.after.realizedPnL, 29);
  assert.equal(plan.after.ledgerCash.netCash, 29);
});

test('#3624: collapse prices an annotated sale drawn wholly from reserves at its proceeds', () => {
  const rows = [
    row('buy', 'b1', 1, 100, 1, { cycleId: 'cycle-1', sellOrderId: 's1', consumedBy: { s1: 1 } }),
    row('sell', 's1', 1, 110, 2, { cycleId: 'cycle-1', bodyPnl: 10, bodyHoldbackAsset: 0, holdbackCostCharged: true }),
    // Annotated (legacy, no holdbackCostCharged), no buy links left: its booked bodyPnl charges a cost it does not have.
    row('sell', 's3', 0.02, 3, 3, { cycleId: 'cycle-2', bodyPnl: 0.5, bodyCostBasis: 0.5, bodyHoldbackAsset: 0 }),
  ];
  const collapse = { closedCycleId: 'cycle-1', carriedCycleId: 'cycle-4', openCycleId: 'cycle-5' };
  const plan = planRelink(rows, 'ETH', { heldQty: 0, collapse });
  assert.equal(plan.closes, true);
  assert.equal(plan.reservesDrawn, 0.02);
  assert.equal(plan.rows.find(r => r.orderId === 's3').bodyReservesSoldAsset, 0.02);
  assert.equal(plan.sales.find(s => s.orderId === 's3').after, 3);
  assert.equal(plan.after.realizedPnL, 13);
  assert.equal(plan.after.realizedPnL, plan.after.ledgerCash.netCash);
});

test('#3624: without collapse, an annotated sale partly from reserves with lost links keeps its bodyPnl', () => {
  const rows = [
    row('sell', 's4', 0.02, 3, 2, { bodyPnl: 0.5, bodyCostBasis: 0.5, bodyHoldbackAsset: 0, bodyReservesSoldAsset: 0.01 }),
  ];
  const plan = planRelink(rows, 'ETH', { heldQty: 0 });
  assert.equal(plan.closes, false);
  assert.equal(plan.sales.find(s => s.orderId === 's4').after, 0.5);
});

test('#3624: without collapse, an unlinked annotated sale with no reserves keeps its bodyPnl', () => {
  const rows = [
    row('sell', 's5', 0.02, 3, 2, { bodyPnl: 0.5, bodyCostBasis: 0.5, bodyHoldbackAsset: 0 }),
  ];
  const plan = planRelink(rows, 'ETH', { heldQty: 0 });
  assert.equal(plan.closes, false);
  assert.equal(plan.sales.find(s => s.orderId === 's5').after, 0.5);
});
