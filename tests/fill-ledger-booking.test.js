// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBookingStore } = require('../src/ledger/fill-ledger-booking');

test('a late sell row stays unbooked until its tranche commits, and credit is persisted before return', () => {
  const first = { tradeId: 'sell-1', orderId: 'tp-1', side: 'sell', size: 0.002, timestamp: 1 };
  const late = { tradeId: 'sell-2', orderId: 'tp-1', side: 'sell', size: 0.001, timestamp: 2 };
  const fills = new Map([[first.tradeId, first], [late.tradeId, late]]);
  const persisted = [];
  let dirty = false;
  let version = 0;
  const orderIdIndex = new Map([['tp-1', new Set(['sell-1', 'sell-2'])]]);
  const store = createBookingStore({
    fills,
    orderIdIndex,
    getFillsForOrder: orderId => [...fills.values()].filter(f => f.orderId === orderId)
      .sort((a, b) => a.timestamp - b.timestamp),
    setDirty: () => { dirty = true; },
    bumpLedgerVersion: () => { version += 1; },
    persist: () => {
      assert.equal(dirty, true, 'credit is dirty before persistence');
      persisted.push([...fills.values()].map(f => ({
        tradeId: f.tradeId, credited: f.capitalCredited, size: f.capitalCreditedSize,
      })));
      dirty = false;
    },
  });

  assert.equal(store.commitSellBooking('tp-1', { bodyPnl: 3, partialFill: true },
    { soldSize: 0.002, bookedTradeIds: ['sell-1'] }), 0.002);
  assert.deepEqual(store.getUnbookedSellFills('tp-1').map(f => f.tradeId), ['sell-2']);
  assert.equal(store.commitSellBooking('tp-1', { bodyPnl: 2, partialFill: false },
    { additive: true, soldSize: 0.001, bookedTradeIds: ['sell-2'] }), 0.003);
  assert.equal(store.getSellBooking('tp-1').bodyPnl, 5);
  assert.deepEqual(store.getUnbookedSellFills('tp-1'), []);
  assert.equal(first.partialFill, undefined);
  assert.equal(late.partialFill, undefined);

  assert.equal(store.claimCapitalCredit('tp-1', 0.003), true);
  assert.deepEqual(persisted, [[
    { tradeId: 'sell-1', credited: true, size: 0.003 },
    { tradeId: 'sell-2', credited: true, size: 0.003 },
  ]], 'both partial rows are durable before the caller credits capital');
  assert.equal(store.claimCapitalCredit('tp-1', 0.003), false, 'the same booking cannot credit twice');
  assert.equal(persisted.length, 1, 'a replay does not rewrite the ledger');
  assert.ok(version >= 3, 'booking and credit invalidate derived reads');
});

test('booking methods look rows up through orderIdIndex without scanning the ledger', () => {
  const rows = [
    { tradeId: 'b1-a', orderId: 'b1', side: 'buy', size: 1, quoteAmount: 10, netFee: 0.1 },
    { tradeId: 'b1-b', orderId: 'b1', side: 'buy', size: 1, quoteAmount: 12, netFee: 0.1 },
    { tradeId: 'other', orderId: 'b2', side: 'buy', size: 5, quoteAmount: 50, netFee: 0 },
    { tradeId: 's1-a', orderId: 's1', side: 'sell', size: 2, timestamp: 1 },
  ];
  const fills = new Map(rows.map(r => [r.tradeId, r]));
  const orderIdIndex = new Map();
  for (const r of rows) {
    if (!orderIdIndex.has(r.orderId)) orderIdIndex.set(r.orderId, new Set());
    orderIdIndex.get(r.orderId).add(r.tradeId);
  }
  fills.values = () => { throw new Error('full ledger scan'); };
  const store = createBookingStore({
    fills, orderIdIndex,
    getFillsForOrder: id => [...(orderIdIndex.get(id) || [])].map(t => fills.get(t)),
    setDirty: () => {}, bumpLedgerVersion: () => {}, persist: () => {},
  });

  assert.equal(store.recordBuyConsumption('b1', 's1', 1.5), true);
  assert.deepEqual(rows[0].consumedBy, { s1: 1.5 });
  assert.deepEqual(rows[1].consumedBy, { s1: 1.5 });
  assert.equal(rows[2].consumedBy, undefined, 'other orders are untouched');
  const consumption = store.getBuyOrderConsumption('b1');
  assert.equal(consumption.size, 2);
  assert.equal(consumption.cost, 22.2);
  assert.equal(store.getBuyOrderConsumption('missing'), null);
  store.commitSellBooking('s1', { bodyPnl: 4 }, { soldSize: 2 });
  assert.equal(store.getSellBooking('s1').bodyPnl, 4);
  assert.equal(store.claimCapitalCredit('s1', 2), true);
});
