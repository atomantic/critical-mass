// @ts-check
// Issue #697: shared/cycle-pairing.mjs is the one pairing rule set behind the
// server's realized P&L and the admin Filled Orders view. It must load through
// CommonJS require() (the server) as well as ESM import (the Vite admin build).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MODULE = path.join(__dirname, '../shared/cycle-pairing.mjs');
const { pairCycleFills, buyPairKey } = require(MODULE);

const buy = (orderId, extra = {}) => ({ orderId, side: 'buy', size: 1, price: 100, quoteAmount: 100, netFee: 0, timestamp: 1, ...extra });
const sell = (orderId, extra = {}) => ({ orderId, side: 'sell', size: 1, price: 110, quoteAmount: 110, netFee: 0, timestamp: 5, ...extra });

test('loads identically through require() and import()', async () => {
  const esm = await import(pathToFileURL(MODULE).href);
  assert.equal(esm.pairCycleFills, pairCycleFills);
  assert.equal(esm.buyPairKey, buyPairKey);
});

test('no-orderId buys key by tradeId', () => {
  assert.equal(buyPairKey({ orderId: 'o1', tradeId: 't1' }), 'o1');
  assert.equal(buyPairKey({ orderId: undefined, tradeId: 't1' }), '__noorder__:t1');
});

test('orphaned sellOrderId redirects to the latest filled sell of the body, learning bodyId from a sibling buy', () => {
  const fills = [
    buy('b1', { sellOrderId: 'gone', bodyId: 'body' }),
    buy('b2', { sellOrderId: 'gone' }),
    sell('early', { bodyId: 'body', timestamp: 2, bodyPnl: 1, bodyHoldbackAsset: 0 }),
    sell('late', { bodyId: 'body', size: 1.5, quoteAmount: 165, timestamp: 9 }),
  ];
  const snapshot = structuredClone(fills);
  const p = pairCycleFills(fills);
  assert.deepEqual(p.sells.get('late')?.buyKeys, ['b1', 'b2']);
  assert.equal(p.buys.get('b2')?.pairedSellOrderId, 'late');
  // 165 − 200 (the whole linked cost; the 0.5 left over is zero-cost holdback), plus the annotated 1
  assert.equal(p.sells.get('late')?.pnl, -35);
  assert.equal(p.realizedPnL, -34);
  assert.equal(p.realizedAssetPnL, 0.5);
  assert.deepEqual(fills, snapshot, 'input is never mutated');
});

test('annotations are taken once per order; negative holdback annotations book nothing', () => {
  const p = pairCycleFills([
    sell('s', { bodyPnl: 3, bodyHoldbackAsset: -0.1 }),
    sell('s', { bodyPnl: 3, bodyHoldbackAsset: -0.1 }),
  ]);
  assert.equal(p.realizedPnL, 3);
  assert.equal(p.realizedAssetPnL, 0);
});

test('an unannotated sell with no linked buys is unpaired, not zero-cost profit', () => {
  const p = pairCycleFills([sell('s', { size: 0.4 })]);
  assert.equal(p.sells.get('s')?.pnl, null);
  assert.equal(p.realizedPnL, 0);
  assert.equal(p.unpairedSellQty, 0.4);
});

test('a sell larger than its linked buys realizes only the covered net proceeds', () => {
  for (const [buyFee, sellFee, expectedPnl] of [[0, 0, 10], [1, 4, 7]]) {
    const p = pairCycleFills([
      buy('b', { sellOrderId: 's', netFee: buyFee }),
      sell('s', { size: 2, quoteAmount: 220, netFee: sellFee, bodyHoldbackAsset: 0.1 }),
    ]);
    assert.equal(p.sells.get('s')?.pnl, expectedPnl);
    assert.equal(p.sells.get('s')?.holdback, 0);
    assert.equal(p.unpairedSellQty, 1);
  }
});

test('sell-first recovery realizes only the quantity bought back', () => {
  for (const [recovered, pnl, unpaired] of [[0, null, 1], [0.1, 1000, 0.9], [1, 10000, 0]]) {
    const rows = [sell('s', { quoteAmount: 100000 })];
    if (recovered) rows.push(buy('b', { sellOrderId: 's', size: recovered, quoteAmount: 90000 * recovered }));
    const p = pairCycleFills(rows);
    assert.equal(p.sells.get('s')?.pnl, pnl);
    assert.equal(p.realizedPnL, pnl ?? 0);
    assert.equal(p.unpairedSellQty, unpaired);
    assert.equal(p.realizedAssetPnL, 0);
  }
});

test('P&L annotations and untracked sells keep precedence over partial coverage', () => {
  const cases = [
    { annotation: { bodyPnl: 0 }, pnl: 0, holdback: 0.1 },
    { annotation: { satellitePnl: 3 }, pnl: 3, holdback: 0.1 },
    { annotation: { untrackedSell: true, bodyPnl: 9 }, pnl: null, holdback: 0 },
  ];
  for (const { annotation, pnl, holdback } of cases) {
    const p = pairCycleFills([
      buy('b', { sellOrderId: 's' }),
      sell('s', { size: 2, bodyHoldbackAsset: 0.1, ...annotation }),
    ]);
    assert.equal(p.sells.get('s')?.pnl, pnl);
    assert.equal(p.realizedAssetPnL, holdback);
    assert.equal(p.unpairedSellQty, 0);
  }
});

test('legacy *Btc holdback names are read, with the *Asset names taking precedence', () => {
  for (const name of ['bodyHoldbackBtc', 'satelliteHoldbackBtc']) {
    assert.equal(pairCycleFills([sell('s', { [name]: 0.001 })]).realizedAssetPnL, 0.001, name);
  }
  const p = pairCycleFills([sell('s', { bodyHoldbackAsset: 0.002, bodyHoldbackBtc: 0.001 })]);
  assert.equal(p.realizedAssetPnL, 0.002);
});

test('a shortfall within the recovery size tolerance keeps all net proceeds paired', () => {
  const p = pairCycleFills([buy('b', { sellOrderId: 's' }), sell('s', { size: 1 + 1e-8 })]);
  assert.equal(p.sells.get('s')?.pnl, 10);
  assert.equal(p.unpairedSellQty, 0);
});

test('a consumedBy record limits the linked share, so an open remainder is not booked as holdback', () => {
  // Buy of 2 partly sold by the earlier (unannotated) TP, then re-linked to a
  // resting replacement TP; the bodyId redirect pairs it with the earlier sell.
  const p = pairCycleFills([
    buy('b', { size: 2, quoteAmount: 200, sellOrderId: 'tp-resting', bodyId: 'body', consumedBy: { 'tp-partial': 1 } }),
    sell('tp-partial', { bodyId: 'body', size: 1, quoteAmount: 110 }),
  ]);
  assert.equal(p.buys.get('b')?.pairedSellOrderId, 'tp-partial');
  assert.equal(p.sells.get('tp-partial')?.holdback, 0);
  assert.equal(p.sells.get('tp-partial')?.pnl, 10);
});

test('a reserves drawdown is subtracted from realizedAssetPnL once per order (#770)', () => {
  // A stale TP sold 0.1 more than its body held: no reserves booked, 0.1 of
  // existing reserves sold — its proceeds are already in bodyPnl.
  const p = pairCycleFills([
    sell('earlier', { bodyPnl: 1, bodyHoldbackAsset: 0.3 }),
    sell('s', { bodyPnl: 3, bodyHoldbackAsset: 0, bodyReservesSoldAsset: 0.1 }),
    sell('s', { bodyPnl: 3, bodyHoldbackAsset: 0, bodyReservesSoldAsset: 0.1 }),
  ]);
  assert.equal(p.sells.get('s')?.holdback, 0);
  assert.equal(p.sells.get('s')?.reservesSold, 0.1);
  assert.equal(p.sells.get('earlier')?.reservesSold, 0);
  assert.equal(p.realizedPnL, 4);
  assert.ok(Math.abs(p.realizedAssetPnL - 0.2) < 1e-12, `0.3 booked − 0.1 sold, got ${p.realizedAssetPnL}`);
});

test('#2518: merges consumedBy snapshots with Math.max regardless of row order', () => {
  const { pairCycleFills, mergeConsumedBy } = require(MODULE);
  assert.deepStrictEqual(mergeConsumedBy({ a: 0.5, bad: -1 }, { a: 0.25, b: 0.1, c: NaN }), { a: 0.5, b: 0.1 });
  const rows = [
    buy('b1', { consumedBy: { s1: 0.9 } }),
    buy('b1', { consumedBy: { s1: 0.4 } }),
  ];
  assert.equal(pairCycleFills(rows).buys.get('b1').consumedBy.s1, 0.9);
});

test('#2518: no-orderId sells stay distinct and untrackedSell folds per order', () => {
  const { pairCycleFills, sellPairKey } = require(MODULE);
  const rows = [
    sell(undefined, { tradeId: 't1', timestamp: 5 }),
    sell(undefined, { tradeId: 't2', timestamp: 6 }),
    sell('m1', { untrackedSell: true }),
    sell('m1', { size: 2 }),
  ];
  const { sells } = pairCycleFills(rows);
  assert.equal(sells.size, 3);
  assert.ok(sells.has(sellPairKey({ tradeId: 't1' })));
  assert.equal(sells.get('m1').untrackedSell, true);
  assert.equal(sells.get('m1').size, 3);
});

test('#2603: sumPairedSellsByCycle books each sell in its first fill\'s cycle and sums to the pairing totals', () => {
  const { sumPairedSellsByCycle, displayBuyKeysBySell } = require(MODULE);
  const rows = [
    buy('b1', { cycleId: 'c1', sellOrderId: 's1', bodyId: 'body-a' }),
    buy('b2', { cycleId: 'c1', sellOrderId: 's1', bodyId: 'body-a' }),
    // Two partial rows of one order: the sell belongs to the cycle of the first.
    sell('s1', { cycleId: 'c1', size: 1, bodyPnl: 7, bodyHoldbackAsset: 0.5, bodyId: 'body-a' }),
    sell('s1', { cycleId: 'c2', size: 1, bodyPnl: 7, bodyHoldbackAsset: 0.5, bodyId: 'body-a' }),
    buy('b3', { cycleId: 'c3', sellOrderId: 's3', bodyId: 'body-b' }),
    sell('s3', { cycleId: 'c3', size: 0.5, bodyPnl: 4, bodyHoldbackAsset: 0.25, bodyReservesSoldAsset: 0.1, bodyId: 'body-b' }),
    sell('foreign', { cycleId: 'c3', untrackedSell: true, bodyPnl: 99, bodyHoldbackAsset: 9 }),
  ];
  const pairing = pairCycleFills(rows);
  const totals = sumPairedSellsByCycle(pairing, rows, row => row.cycleId);

  assert.deepStrictEqual([...totals.keys()].sort(), ['c1', 'c3']);
  assert.deepStrictEqual(totals.get('c1'), { cycleId: 'c1', sells: 1, buys: 2, size: 2, pnl: 7, proceeds: 220, holdbackAsset: 0.5 });
  assert.equal(totals.get('c3').sells, 2, 'the foreign sell is counted but priced at zero');
  assert.equal(totals.get('c3').pnl, 4);
  assert.ok(Math.abs(totals.get('c3').holdbackAsset - 0.15) < 1e-12);
  const sum = key => [...totals.values()].reduce((acc, cycle) => acc + cycle[key], 0);
  assert.equal(sum('pnl'), pairing.realizedPnL);
  assert.ok(Math.abs(sum('holdbackAsset') - pairing.realizedAssetPnL) < 1e-12);
  assert.deepStrictEqual(displayBuyKeysBySell(pairing).get('s1'), ['b1', 'b2']);
});

test('#2840: multi-sell consumedBy links every sell by its exact share and counts distinct buys per cycle', () => {
  const { sumPairedSellsByCycle, displayBuyKeysBySell } = require(MODULE);
  const rows = [
    // B1 was partly sold by S1 (body-1, 0.4 consumed: 0.38 sold + 0.02 holdback),
    // then merged into body-2 and closed by S2 (0.6 consumed: 0.57 sold + 0.03 holdback).
    buy('B1', {
      size: 1, quoteAmount: 100, sellOrderId: 'S2', bodyId: 'body-2', isBodyOwned: true,
      cycleId: 'cycle-1', consumedBy: { S1: 0.4, S2: 0.6 },
    }),
    sell('S1', { size: 0.38, quoteAmount: 45.6, bodyId: 'body-1', isBodyOwned: true, cycleId: 'cycle-1', timestamp: 2 }),
    sell('S2', { size: 0.57, quoteAmount: 74.1, bodyId: 'body-2', isBodyOwned: true, cycleId: 'cycle-1', timestamp: 4 }),
  ];
  const p = pairCycleFills(rows);
  const s1 = p.sells.get('S1');
  const s2 = p.sells.get('S2');
  const b1 = p.buys.get('B1');

  assert.deepStrictEqual(s1?.buyKeys, ['B1']);
  assert.deepStrictEqual(s2?.buyKeys, ['B1']);
  assert.ok(Math.abs((s1?.linkedSize ?? 0) - 0.4) < 1e-12);
  assert.ok(Math.abs((s1?.linkedCost ?? 0) - 40) < 1e-12);
  assert.ok(Math.abs((s2?.linkedSize ?? 0) - 0.6) < 1e-12);
  assert.ok(Math.abs((s2?.linkedCost ?? 0) - 60) < 1e-12);
  // Each sell pays back the whole cost of what it consumed; its holdback is zero-cost.
  // S1: 45.6 - 40 = 5.6, holdback 0.02
  // S2: 74.1 - 60 = 14.1, holdback 0.03
  assert.ok(Math.abs((s1?.pnl ?? 0) - 5.6) < 1e-12);
  assert.ok(Math.abs((s1?.holdback ?? 0) - 0.02) < 1e-12);
  assert.ok(Math.abs((s2?.pnl ?? 0) - 14.1) < 1e-12);
  assert.ok(Math.abs((s2?.holdback ?? 0) - 0.03) < 1e-12);
  assert.equal(p.unpairedSellQty, 0);
  assert.ok(Math.abs(p.realizedPnL - 19.7) < 1e-12);
  assert.ok(Math.abs(p.realizedAssetPnL - 0.05) < 1e-12);

  assert.deepStrictEqual(b1?.pairedSellOrderIds, ['S1', 'S2']);
  assert.equal(b1?.pairedSellOrderId, 'S2');
  assert.equal(b1?.openQty, 0);

  const bySell = displayBuyKeysBySell(p);
  assert.deepStrictEqual(bySell.get('S1'), ['B1']);
  assert.deepStrictEqual(bySell.get('S2'), ['B1']);

  const sameCycleTotals = sumPairedSellsByCycle(p, rows, row => row.cycleId);
  assert.equal(sameCycleTotals.get('cycle-1')?.sells, 2);
  assert.equal(sameCycleTotals.get('cycle-1')?.buys, 1, 'split buy is counted once in the cycle, not doubled');

  // When S1 and S2 fall in different cycles, each cycle counts B1 once.
  const crossCycleRows = rows.map(r => (r.orderId === 'S2' ? { ...r, cycleId: 'cycle-2' } : r));
  const crossCycleTotals = sumPairedSellsByCycle(pairCycleFills(crossCycleRows), crossCycleRows, row => row.cycleId);
  assert.equal(crossCycleTotals.get('cycle-1')?.buys, 1);
  assert.equal(crossCycleTotals.get('cycle-2')?.buys, 1);
});

test('#2840: partially consumed buy keeps openQty while remainder sell is resting, and __legacy__ zero stays unlinked', () => {
  const resting = pairCycleFills([
    buy('B1', { size: 1, quoteAmount: 100, sellOrderId: 'S2', bodyId: 'body-2', isBodyOwned: true, consumedBy: { S1: 0.4 } }),
    sell('S1', { size: 0.4, quoteAmount: 48, bodyId: 'body-1', isBodyOwned: true }),
  ]);
  assert.deepStrictEqual(resting.sells.get('S1')?.buyKeys, ['B1']);
  assert.ok(Math.abs((resting.sells.get('S1')?.pnl ?? 0) - 8) < 1e-12);
  assert.equal(resting.unpairedSellQty, 0);
  assert.equal(resting.buys.get('B1')?.pairedSellOrderId, 'S1');
  assert.ok(Math.abs((resting.buys.get('B1')?.openQty ?? 0) - 0.6) < 1e-12);

  // Pre-#607 legacy seal: positive __legacy__ links via sellOrderId with its exact share; zero __legacy__ does not link.
  const legacy = pairCycleFills([
    buy('B-part', { size: 1, quoteAmount: 100, sellOrderId: 'S-old', consumedBy: { __legacy__: 0.4 } }),
    sell('S-old', { size: 0.4, quoteAmount: 48 }),
    buy('B-live', { size: 1, quoteAmount: 100, sellOrderId: 'S-other', consumedBy: { __legacy__: 0 } }),
    sell('S-other', { size: 0.5, quoteAmount: 60 }),
  ]);
  assert.ok(Math.abs((legacy.sells.get('S-old')?.pnl ?? 0) - 8) < 1e-12);
  assert.ok(Math.abs((legacy.buys.get('B-part')?.openQty ?? 0) - 0.6) < 1e-12);
  assert.deepStrictEqual(legacy.sells.get('S-other')?.buyKeys, []);
  assert.equal(legacy.buys.get('B-live')?.pairedSellOrderId, null);
  assert.equal(legacy.buys.get('B-live')?.openQty, 1);

  // Legacy consumedCostFraction redirect: closed when redirected onto an unannotated sell
  // (remainder already booked as holdback), open when redirected onto an annotated partial TP.
  const redirUnannotated = pairCycleFills([
    buy('B-unann', { size: 2, quoteAmount: 200, sellOrderId: 'S-resting', bodyId: 'body-u', consumedCostFraction: 0.5 }),
    sell('S-u', { size: 1, quoteAmount: 110, bodyId: 'body-u' }),
  ]);
  assert.equal(redirUnannotated.buys.get('B-unann')?.openQty, 0);

  const redirAnnotated = pairCycleFills([
    buy('B-ann', { size: 2, quoteAmount: 200, sellOrderId: 'S-resting', bodyId: 'body-a', consumedCostFraction: 0.5 }),
    buy('B-ann-fresh', { size: 1.5, quoteAmount: 150, sellOrderId: 'S-resting', bodyId: 'body-a' }),
    sell('S-a', { size: 1, quoteAmount: 110, bodyId: 'body-a', bodyPnl: 10, bodyHoldbackAsset: 0 }),
  ]);
  assert.equal(redirAnnotated.buys.get('B-ann')?.openQty, 1);
  assert.equal(redirAnnotated.buys.get('B-ann-fresh')?.openQty, 1.5);
});

test('a base-asset fee never enters buy cost or sell proceeds as quote dollars', () => {
  const { buyFillCost, quoteFeeOf, isBaseAssetFee } = require(MODULE);
  const croBuy = { orderId: 'b1', side: 'buy', size: 1000, price: 0.1, quoteAmount: 100, feeAsset: 'CRO', netFee: -0.75, timestamp: 1 };
  assert.equal(isBaseAssetFee(croBuy, 'CRO'), true);
  assert.equal(buyFillCost(croBuy, 'CRO'), 100);
  assert.equal(quoteFeeOf(croBuy, 'CRO'), 0);
  const croSell = { orderId: 's1', side: 'sell', size: 1000, price: 0.102, quoteAmount: 102, feeAsset: 'CRO', netFee: -0.5, timestamp: 5 };
  const pairing = pairCycleFills([{ ...croBuy, sellOrderId: 's1' }, croSell], 'CRO');
  assert.equal(pairing.buys.get('b1')?.cost, 100);
  assert.equal(pairing.sells.get('s1')?.proceeds, 102);
  assert.equal(pairing.sells.get('s1')?.pnl, 2);
});

test('quote-currency and unlabeled fees compute exactly as before', () => {
  const { buyFillCost } = require(MODULE);
  for (const feeAsset of [undefined, 'USDC', 'USD', 'CRO']) {
    const row = { orderId: 'b1', side: 'buy', size: 1, price: 100, quoteAmount: 100, netFee: 0.75, ...(feeAsset ? { feeAsset } : {}) };
    // A fee in some other asset, or a legacy USDC label, is not the base asset.
    const base = feeAsset === 'CRO' ? 'BTC' : 'CRO';
    assert.equal(buyFillCost(row, base), 100.75);
    assert.equal(buyFillCost(row), 100.75);
    const p = pairCycleFills([row, { orderId: 's1', side: 'sell', size: 1, price: 102, quoteAmount: 102, netFee: 0.5, sellOrderId: undefined, timestamp: 5 }], base);
    assert.equal(p.buys.get('b1')?.cost, 100.75);
  }
});

// Issue #3052: a closing sale pays back its body's whole cost, so held-back
// reserves are zero-cost. Sells booked before `holdbackCostCharged` existed
// were charged only the sold share; the pairing charges the rest at read time.
test('#3052: a sell booked without holdbackCostCharged is charged its holdback cost from its linked buys', () => {
  // Bought 1 for $100; the TP sold 0.99 at $102 and held back 0.01.
  const rows = (sellExtra) => [
    buy('b', { sellOrderId: 's', consumedBy: { s: 1 } }),
    sell('s', { size: 0.99, price: 102, quoteAmount: 100.98, bodyHoldbackAsset: 0.01, ...sellExtra }),
  ];
  // Old booking: 100.98 − 100 × 0.99 = 1.98, leaving the 0.01's $1 cost charged nowhere.
  const legacy = pairCycleFills(rows({ bodyPnl: 1.98, bodyCostBasis: 99 }));
  assert.ok(Math.abs(legacy.realizedPnL - 0.98) < 1e-9, `cash gained, got ${legacy.realizedPnL}`);
  assert.ok(Math.abs((legacy.sells.get('s')?.costBasis ?? 0) - 100) < 1e-9);
  assert.equal(legacy.realizedAssetPnL, 0.01);
  // Total at the sale price is the trade's whole gain, counted once.
  assert.ok(Math.abs(legacy.realizedPnL + legacy.realizedAssetPnL * 102 - 2) < 1e-9);

  // New booking already charged the whole cost: nothing is taken twice.
  const charged = pairCycleFills(rows({ bodyPnl: 0.98, bodyCostBasis: 100, holdbackCostCharged: true }));
  assert.ok(Math.abs(charged.realizedPnL - 0.98) < 1e-9);
  assert.equal(charged.sells.get('s')?.costBasis, 100);

  // The flag is per order: one flagged partial row covers the others.
  const twoRows = pairCycleFills([
    buy('b', { sellOrderId: 's', consumedBy: { s: 1 } }),
    sell('s', { size: 0.5, quoteAmount: 51, bodyPnl: 0.98, bodyHoldbackAsset: 0.01, holdbackCostCharged: true }),
    sell('s', { size: 0.49, quoteAmount: 49.98, bodyPnl: 0.98, bodyHoldbackAsset: 0.01 }),
  ]);
  assert.ok(Math.abs(twoRows.realizedPnL - 0.98) < 1e-9);
});

test('a cleanly linked older sale is priced from its linked buys, whatever cost it was booked at', () => {
  // The body's booked cost had drifted from what the buys cost; the buys are the cash.
  const withHoldback = pairCycleFills([
    buy('b', { sellOrderId: 's', consumedBy: { s: 1 } }),
    sell('s', { size: 0.99, price: 102, quoteAmount: 100.98, bodyHoldbackAsset: 0.01, bodyPnl: 5, bodyCostBasis: 95 }),
  ]);
  assert.ok(Math.abs(withHoldback.realizedPnL - 0.98) < 1e-9, `got ${withHoldback.realizedPnL}`);
  const noHoldback = pairCycleFills([
    buy('b', { sellOrderId: 's' }),
    sell('s', { bodyPnl: 7, bodyHoldbackAsset: 0 }),
  ]);
  assert.equal(noHoldback.realizedPnL, 10);
  assert.equal(noHoldback.sells.get('s')?.costBasis ?? 100, 100);
});

test('#3052: a sell whose buy links do not add up to sold + holdback keeps its booked P&L', () => {
  // The body's buys were later re-linked to another sale, so this sell's links
  // cover more than it took: its true cost cannot be read back from the ledger.
  const overLinked = pairCycleFills([
    buy('b1', { sellOrderId: 's' }), buy('b2', { sellOrderId: 's' }),
    sell('s', { size: 0.99, quoteAmount: 100.98, bodyPnl: 1.98, bodyHoldbackAsset: 0.01 }),
  ]);
  assert.equal(overLinked.realizedPnL, 1.98);
  // No links at all (a merge-snapshot sale): also left as booked.
  const unlinked = pairCycleFills([sell('s', { size: 0.99, quoteAmount: 100.98, bodyPnl: 1.98, bodyHoldbackAsset: 0.01 })]);
  assert.equal(unlinked.realizedPnL, 1.98);
});

test('#3624: a sale drawn wholly from reserves with no links is priced at its proceeds', () => {
  // 0.02 sold, all of it from reserves: no buy links, zero cost.
  const p = pairCycleFills([sell('s', { size: 0.02, quoteAmount: 3, bodyPnl: 0.5, bodyCostBasis: 0.5, bodyHoldbackAsset: 0, bodyReservesSoldAsset: 0.02 })]);
  assert.equal(p.sells.get('s')?.pnl, 3);
  assert.equal(p.realizedPnL, 3);
  assert.equal(p.realizedAssetPnL, -0.02);
  assert.equal(p.sells.get('s')?.costBasis, 0);
});

test('#3624: a sale partly from reserves with no links keeps its booked P&L', () => {
  // 0.01 of the 0.02 came from reserves; the other 0.01 came from a body whose
  // buy links were lost, so its cost cannot be read back.
  const p = pairCycleFills([sell('s', { size: 0.02, quoteAmount: 3, bodyPnl: 0.5, bodyCostBasis: 0.5, bodyHoldbackAsset: 0, bodyReservesSoldAsset: 0.01 })]);
  assert.equal(p.realizedPnL, 0.5);
  assert.equal(p.sells.get('s')?.costBasis, 0.5);
});

test('#3624: an unlinked annotated sale with no reserves keeps its booked P&L', () => {
  const p = pairCycleFills([sell('s', { size: 0.02, quoteAmount: 3, bodyPnl: 0.5, bodyCostBasis: 0.5, bodyHoldbackAsset: 0 })]);
  assert.equal(p.realizedPnL, 0.5);
});

test('#3052: a true partial fill books no holdback and is charged only the sold share', () => {
  const p = pairCycleFills([
    buy('b', { sellOrderId: 'next', consumedBy: { s: 0.4 } }),
    sell('s', { size: 0.4, quoteAmount: 44, bodyPnl: 4, bodyHoldbackAsset: 0, partialFill: true }),
  ]);
  assert.equal(p.realizedPnL, 4);
  assert.equal(p.realizedAssetPnL, 0);
  assert.ok(Math.abs((p.buys.get('b')?.openQty ?? 0) - 0.6) < 1e-12, 'the unsold remainder stays open at its own cost');
});

test('#3052: realized P&L is cash in minus cash out once every buy is closed', () => {
  // Three bodies closed by a legacy sell, a flagged sell and an unannotated one.
  const fills = [
    buy('b1', { quoteAmount: 100, netFee: 0.2, sellOrderId: 's1', consumedBy: { s1: 1 } }),
    sell('s1', { size: 0.97, quoteAmount: 104, netFee: 0.2, bodyPnl: 103.8 - 100.2 * 0.97, bodyHoldbackAsset: 0.03 }),
    buy('b2', { quoteAmount: 90, netFee: 0.1, sellOrderId: 's2', consumedBy: { s2: 1 } }),
    sell('s2', { size: 0.98, quoteAmount: 95, netFee: 0.1, bodyPnl: 94.9 - 90.1, bodyHoldbackAsset: 0.02, holdbackCostCharged: true }),
    buy('b3', { quoteAmount: 80, sellOrderId: 's3' }),
    sell('s3', { size: 0.95, quoteAmount: 83 }),
  ];
  const p = pairCycleFills(fills);
  const cashOut = 100.2 + 90.1 + 80;
  const cashIn = 103.8 + 94.9 + 83;
  assert.ok(Math.abs(p.realizedPnL - (cashIn - cashOut)) < 1e-9, `${p.realizedPnL} vs ${cashIn - cashOut}`);
  assert.ok(Math.abs(p.realizedAssetPnL - 0.1) < 1e-12);
  for (const b of p.buys.values()) assert.equal(b.openQty, 0);
});

test('per-cycle sell totals carry net proceeds, so proceeds − pnl is the cost charged', () => {
  const { sumPairedSellsByCycle } = require(MODULE);
  const rows = [
    buy('b', { sellOrderId: 's', cycleId: 'cycle-1' }),
    sell('s', { size: 0.9, quoteAmount: 108, netFee: 1, cycleId: 'cycle-1' }),
    sell('unpaired', { cycleId: 'cycle-1' }),
  ];
  const totals = sumPairedSellsByCycle(pairCycleFills(rows), rows, row => row.cycleId).get('cycle-1');
  assert.equal(totals?.proceeds, 107, 'the unpriced sell adds no proceeds');
  assert.equal(totals?.pnl, 7);
});
