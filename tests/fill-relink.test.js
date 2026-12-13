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
