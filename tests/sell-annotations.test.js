// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pairCycleFills, foldSellAnnotations } = require('../shared/cycle-pairing.mjs');
const { computeFillsWithPnL } = require('../shared/transactions-regime-pnl.mjs');

const sell = (extra) => ({
  orderId: 'tp', side: 'sell', size: 1, price: 120, quoteAmount: 120,
  netFee: 0, bodyId: 'body', ...extra,
});

test('three annotated partials book one order total in pairing and Transactions', () => {
  const fills = [1, 2, 3].map(timestamp => sell({ timestamp,
    bodyPnl: 30, bodyHoldbackAsset: 0.75, bodyReservesSoldAsset: 0.375,
  }));
  const paired = pairCycleFills(fills);
  assert.deepEqual([paired.realizedPnL, paired.realizedAssetPnL, paired.unpairedSellQty], [30, 0.375, 0]);
  const rows = computeFillsWithPnL(fills);
  assert.deepEqual(rows.map(({ pnl, holdbackAsset }) => ({ pnl, holdbackAsset })),
    Array(3).fill({ pnl: 10, holdbackAsset: 0.125 }));
  assert.deepEqual(rows.reduce((sum, row) => [sum[0] + row.pnl, sum[1] + row.holdbackAsset], [0, 0]), [30, 0.375]);
});

test('first annotations follow ledger order for pairing and stable chronological order for Transactions', () => {
  const fills = [
    sell({ timestamp: 3, bodyPnl: 0, satellitePnl: 999, bodyHoldbackAsset: -1, bodyReservesSoldAsset: '0.25' }),
    sell({ timestamp: 1, satellitePnl: 12, satelliteHoldbackAsset: 0.5, bodyReservesSoldAsset: -2 }),
    sell({ timestamp: 1, bodyPnl: 24, bodyHoldbackAsset: 1, bodyReservesSoldAsset: 0.5 }),
  ];
  const snapshot = structuredClone(fills);
  const paired = pairCycleFills(fills);
  assert.deepEqual([paired.realizedPnL, paired.realizedAssetPnL, paired.unpairedSellQty], [0, -0.25, 0]);
  assert.deepEqual(computeFillsWithPnL(fills).map(({ timestamp, pnl, holdbackAsset }) => ({ timestamp, pnl, holdbackAsset })), [
    { timestamp: 1, pnl: 4, holdbackAsset: null },
    { timestamp: 1, pnl: 4, holdbackAsset: null },
    { timestamp: 3, pnl: 4, holdbackAsset: null },
  ]);
  assert.deepEqual(fills, snapshot);
});

test('Transactions prices only from the pairing: annotated, then linked buys, never a cost-basis or running-average fallback', () => {
  const fills = [
    { orderId: 'core', side: 'buy', size: 2, quoteAmount: 100, netFee: 0, timestamp: 0 },
    { orderId: 'linked-buy', side: 'buy', sellOrderId: 'linked', size: 1, quoteAmount: 80, netFee: 0, isBodyOwned: true, timestamp: 1 },
    sell({ orderId: 'annotated', timestamp: 2, bodyPnl: 0, bodyCostBasis: 90 }),
    sell({ orderId: 'linked', timestamp: 3, bodyCostBasis: 90 }),
    sell({ orderId: 'basis', timestamp: 4, satelliteCostBasis: 90 }),
    sell({ orderId: 'zero-basis', timestamp: 5, bodyCostBasis: 0 }),
    sell({ orderId: 'average', bodyId: undefined, timestamp: 6 }),
  ];
  const rows = computeFillsWithPnL(fills);
  assert.deepEqual(rows.map(({ pnl, holdbackAsset }) => ({ pnl, holdbackAsset })), [
    { pnl: null, holdbackAsset: null },
    { pnl: null, holdbackAsset: null },
    { pnl: 0, holdbackAsset: null },
    { pnl: 40, holdbackAsset: null },
    { pnl: null, holdbackAsset: null },
    { pnl: null, holdbackAsset: null },
    { pnl: null, holdbackAsset: null },
  ]);
  assert.ok(rows.every(row => !('avgCost' in row)), 'no per-row running average');
  const paired = pairCycleFills(fills);
  assert.equal(rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0), paired.realizedPnL);
  assert.equal(paired.unpairedSellQty, 3);
});

const flagged = (extra) => sell({
  orderId: 'dup', untrackedSell: true, bodyPnl: 25, bodyHoldbackAsset: 0.4, bodyReservesSoldAsset: 0.1, ...extra,
});

test('#2602: an untrackedSell order books no pnl, holdback or reserves drawdown and is not unpaired', () => {
  const fills = [
    { orderId: 'b', side: 'buy', sellOrderId: 'tp', size: 2, quoteAmount: 200, netFee: 0, isBodyOwned: true, bodyId: 'body', timestamp: 0 },
    sell({ orderId: 'tp', size: 1, timestamp: 1, bodyPnl: 10, bodyHoldbackAsset: 0.25 }),
    // Two partial rows; the flag is on only one of them (folded per order).
    flagged({ timestamp: 2, untrackedSell: false }),
    flagged({ timestamp: 3 }),
  ];
  const paired = pairCycleFills(fills);
  assert.deepEqual([paired.realizedPnL, paired.realizedAssetPnL, paired.unpairedSellQty], [10, 0.25, 0]);
  assert.deepEqual(
    (({ pnl, holdback, reservesSold, untrackedSell, size }) => ({ pnl, holdback, reservesSold, untrackedSell, size }))(paired.sells.get('dup')),
    { pnl: null, holdback: 0, reservesSold: 0, untrackedSell: true, size: 2 });
  // Its buys stay linked (and so closed), the flagged order does not unlink them.
  assert.equal(paired.buys.get('b').pairedSellOrderId, 'tp');
});

test('#2602: a flagged sell with no annotations is also excluded, even when linked buys could price it', () => {
  const fills = [
    { orderId: 'b', side: 'buy', sellOrderId: 'dup', size: 1, quoteAmount: 100, netFee: 0, timestamp: 0 },
    sell({ orderId: 'dup', untrackedSell: true, timestamp: 1 }),
  ];
  const paired = pairCycleFills(fills);
  assert.deepEqual([paired.realizedPnL, paired.realizedAssetPnL, paired.unpairedSellQty], [0, 0, 0]);
  assert.equal(paired.sells.get('dup').pnl, null);
});

test('#2602: Transactions rows, pairing totals and the server derivation agree on a ledger with flagged duplicates', () => {
  const { computeRealizedFromCyclePairs } = require('../src/ledger/fill-ledger-realized');
  const fills = [
    { orderId: 'b1', side: 'buy', sellOrderId: 'tp-1', size: 2, quoteAmount: 200, netFee: 0, isBodyOwned: true, bodyId: 'body-1', timestamp: 1 },
    { orderId: 'b2', side: 'buy', sellOrderId: 'tp-2', size: 1, quoteAmount: 100, netFee: 0, isBodyOwned: true, bodyId: 'body-2', timestamp: 2 },
    // tp-1 fills in three partials; holdback 0.5 and a #770 drawdown ride on every row.
    ...[3, 4, 5].map(timestamp => sell({ orderId: 'tp-1', size: 0.5, quoteAmount: 60, timestamp, bodyPnl: 30, bodyHoldbackAsset: 0.5, bodyReservesSoldAsset: 0.1 })),
    // Annotated duplicate TPs that #2570 classified as untracked.
    flagged({ orderId: 'dup-1', timestamp: 6 }),
    flagged({ orderId: 'dup-1', timestamp: 7 }),
    flagged({ orderId: 'dup-2', timestamp: 8, size: 0.25, quoteAmount: 30 }),
    // tp-2 is priced from its linked buy (unannotated).
    sell({ orderId: 'tp-2', size: 0.5, quoteAmount: 70, timestamp: 9 }),
  ];
  const paired = pairCycleFills(fills);
  const rows = computeFillsWithPnL(fills);
  const sum = (key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} vs ${expected}`);

  near(paired.realizedPnL, 30 + (70 - 100)); // tp-2 pays back its buy's whole cost
  near(paired.realizedAssetPnL, 0.5 - 0.1 + 0.5);
  near(sum('pnl'), paired.realizedPnL);
  near(sum('holdbackAsset'), paired.realizedAssetPnL);
  for (const row of rows.filter(r => r.orderId.startsWith('dup'))) {
    assert.equal(row.pnl, null);
    assert.equal(row.holdbackAsset, null);
  }
  const derived = computeRealizedFromCyclePairs(fills);
  near(derived.realizedPnL, paired.realizedPnL);
  near(derived.realizedAssetPnL, paired.realizedAssetPnL);
  near(derived.untrackedSellQty, 2 + 0.25);
  assert.equal(derived.unpairedSellQty, 0);
});

test('shared fold exposes per-order totals and first non-null annotations without mutating rows', () => {
  const fills = [
    sell({ timestamp: 3, bodyPnl: null, satellitePnl: 12, bodyHoldbackAsset: 0, bodyCostBasis: 0, bodyReservesSoldAsset: -1 }),
    sell({ timestamp: 1, bodyPnl: 24, bodyHoldbackAsset: 1, bodyCostBasis: 90, bodyReservesSoldAsset: '0.25' }),
    sell({ timestamp: 2, bodyPnl: 36, bodyHoldbackAsset: 2, bodyReservesSoldAsset: 0.5 }),
    { orderId: 'ignored', side: 'buy' },
  ];
  const snapshot = structuredClone(fills);
  assert.deepEqual(foldSellAnnotations(fills.values()), new Map([['tp', {
    orderId: 'tp', size: 3, quote: 360, fee: 0, proceeds: 360,
    bodyId: 'body', isBodyOwned: true, timestamp: 3, pnl: 12, holdback: 0, reservesSold: 0.25, costBasis: 0,
    holdbackCostCharged: false, untrackedSell: false,
  }]]));
  assert.deepEqual(pairCycleFills(fills.values()), pairCycleFills(fills), 'pairing accepts a single-pass iterable');
  assert.deepEqual(fills, snapshot);
});
