const { test } = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./helpers/regime-aggregate-fixture');
const cumulativePnlPoints = require('./helpers/regime-cumulative-pnl');
const { aggregateRegimeFills } = require('../shared/regime-fill-aggregates.mjs');
const { computeFillsWithPnL } = require('../shared/transactions-regime-pnl.mjs');
const { summarizeFills } = require('../shared/transactions-regime-page.mjs');
const { createTransactionsReadView } = require('../src/ledger/transactions-regime-query');

test('cached aggregate parity with legacy dashboard, chart and cost-basis results', async () => {
  const { deriveRegimeFillGroups } = await import('../admin/src/utils/regimeFillGroups.mjs');
  let rows = fixture();
  let revision = 'one';
  let reads = 0;
  const view = createTransactionsReadView(() => { reads++; return rows; }, () => revision);
  const actual = view.aggregates();
  const history = deriveRegimeFillGroups(rows);
  const points = cumulativePnlPoints(history);
  assert.equal(actual.totalPnl, history.totalPnl);
  assert.ok(Math.abs(actual.totalHoldback - history.totalHoldback) < 1e-10);
  assert.deepEqual(actual.fillCycleGroups.map(c => [c.cycleId, c.totalPnl, c.totalHoldback, c.buyCount]),
    history.cycleGroups.map(c => [c.cycleId, c.totalPnl, c.totalHoldback, c.buyCount]));
  assert.deepEqual(actual.pnlPoints, points.map(p => ({ timestamp: p.date.getTime(), pnl: p.pnl, cumulative: p.cumulative })));
  assert.deepEqual(actual.cycles.map(c => [c.cycleId, c.entryCount, c.exitCount, c.totalBought, c.totalSold, c.totalCost, c.totalProceeds]), [
    ['cycle-2', 2, 1, 1.2, 0.8, 363.5, 318],
    ['cycle-1', 2, 2, 2, 1.8, 303, 268],
  ]);
  assert.equal(actual.buyCount, 4);
  assert.equal(actual.sellCount, 3);
  assert.equal(actual.fillCount, 7);
  assert.equal(view.aggregates(), actual);
  view.query({ paged: true });
  assert.equal(reads, 1, 'aggregate and page share the same revision snapshot');
  rows = [...rows, { tradeId: 'new', orderId: 'new', side: 'buy', cycleId: 'cycle-3', timestamp: 8000, size: 1, price: 10, quoteAmount: 10 }];
  revision = 'two';
  assert.equal(view.aggregates().fillCount, 8);
  assert.equal(reads, 2);
});

test('out-of-order partial annotations keep the raw ledger pairing order', async () => {
  const { deriveRegimeFillGroups } = await import('../admin/src/utils/regimeFillGroups.mjs');
  const rows = fixture().reverse();
  const result = createTransactionsReadView(() => rows, () => 'reverse').aggregates();
  const legacy = deriveRegimeFillGroups(rows);
  const points = cumulativePnlPoints(legacy);
  assert.equal(result.totalPnl, legacy.totalPnl);
  assert.equal(result.totalHoldback, legacy.totalHoldback);
  assert.deepEqual(result.pnlPoints, points.map(point => ({
    timestamp: point.date.getTime(), pnl: point.pnl, cumulative: point.cumulative,
  })));
});

test('30,000 fills with 15,000 cycles and fragmented open buys remain below 1 MB', () => {
  const rows = Array.from({ length: 30000 }, (_, i) => ({
    tradeId: `trade-${i}`, orderId: `order-${i}`, side: i % 2 ? 'sell' : 'buy',
    cycleId: `cycle-${Math.floor(i / 2)}`, timestamp: 1000 + i,
    size: 0.01, price: 100, quoteAmount: 1, netFee: 0.01,
    ...(i % 2 ? { bodyPnl: 0.1, bodyHoldbackAsset: 0.001 } : { sellOrderId: `order-${i + 1}` }),
  }));
  const view = createTransactionsReadView(() => rows, () => 'large');
  const result = view.aggregates();
  const bytes = Buffer.byteLength(JSON.stringify(result));
  assert.ok(bytes < 1_000_000, `aggregate response is ${bytes} bytes`);
  assert.equal(result.fillCount, 30000);
  assert.equal(result.cycleCount, 15000);
  assert.equal(result.cycles.length, 250);
  assert.equal(result.fillCycleGroups.length, 250);
  assert.ok(result.detailsTruncated);
  assert.ok(result.pnlPointsTruncated);
  assert.equal(result.pnlPoints.length, 500);
  assert.ok(result.cyclesTruncated);
  assert.ok(Math.abs(result.totalPnl - 1500) < 1e-8);
});

test('fragmented sell and open TP stay exact in totals while details are marked incomplete', async () => {
  const { deriveRegimeFillGroups } = await import('../admin/src/utils/regimeFillGroups.mjs');
  const rows = [];
  for (let i = 0; i < 510; i++) rows.push({
    tradeId: `b-${i}`, orderId: 'buy-fragmented', side: 'buy', cycleId: 'cycle-1',
    timestamp: i + 1, size: 0.01, price: 100, quoteAmount: 1,
    sellOrderId: 'sell-fragmented',
  });
  for (let i = 0; i < 5; i++) rows.push({
    tradeId: `s-${i}`, orderId: 'sell-fragmented', side: 'sell', cycleId: 'cycle-1',
    timestamp: 600 + i, size: 1, price: 120, quoteAmount: 120,
    satellitePnl: 90, satelliteHoldbackAsset: 0.1, holdbackCostCharged: true,
  });
  for (let i = 0; i < 120; i++) rows.push({
    tradeId: `open-${i}`, orderId: 'open-buy', side: 'buy', cycleId: 'cycle-2',
    timestamp: 700 + i, size: 0.01, price: 100, quoteAmount: 1,
    sellOrderId: 'open-tp',
  });
  const view = createTransactionsReadView(() => rows, () => 'fragmented');
  const result = view.aggregates();
  const previous = deriveRegimeFillGroups(rows);
  assert.equal(result.totalPnl, previous.totalPnl);
  assert.equal(result.totalHoldback, previous.totalHoldback);
  assert.equal(result.totalPnl, 90, 'satellite annotation is counted once across partial sells');
  assert.equal(result.sellCount, 5);
  assert.equal(result.cycles[0].entryCount, 120);
  assert.equal(result.fillCycleGroups[0].totalPnl, 90);
  assert.equal(result.detailsTruncated, true);
  assert.equal(result.detailFills.some(row => row.orderId === 'sell-fragmented'), false,
    'an incomplete sell group must never be presented as complete');
  assert.equal(result.openFillsTruncated, true);
  assert.equal(result.openFills.length, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1_000_000);
});

test('projected sell annotations preserve consumed-buy proration without exposing consumption records', async () => {
  const { deriveRegimeFillGroups } = await import('../admin/src/utils/regimeFillGroups.mjs');
  const rows = [
    { tradeId: 'b', orderId: 'b', side: 'buy', cycleId: 'cycle-1', timestamp: 1,
      size: 2, price: 100, quoteAmount: 200, sellOrderId: 's1', consumedBy: { s1: 1, s2: 1 } },
    { tradeId: 's1', orderId: 's1', side: 'sell', cycleId: 'cycle-1', timestamp: 2,
      size: 1, price: 120, quoteAmount: 120 },
    { tradeId: 's2', orderId: 's2', side: 'sell', cycleId: 'cycle-2', timestamp: 3,
      size: 1, price: 130, quoteAmount: 130, bodyPnl: 30 },
  ];
  const full = deriveRegimeFillGroups(rows);
  const result = createTransactionsReadView(() => rows, () => 'consumed').aggregates();
  const displayed = deriveRegimeFillGroups(result.detailFills);
  assert.equal(full.sellGroups.find(g => g.sell.orderId === 's1').sell.pnl, 20);
  assert.equal(displayed.sellGroups.find(g => g.sell.orderId === 's1').sell.pnl, 20);
  assert.equal(displayed.totalPnl, full.totalPnl);
  assert.equal(displayed.totalHoldback, full.totalHoldback);
  assert.ok(result.detailFills.every(row => !('consumedBy' in row)));
});

test('cycle display count preserves the legacy same-body buy fallback', async () => {
  const { deriveRegimeFillGroups } = await import('../admin/src/utils/regimeFillGroups.mjs');
  const rows = [
    { tradeId: 'b', orderId: 'b', side: 'buy', cycleId: 'cycle-1', timestamp: 1,
      size: 1, price: 100, quoteAmount: 100, bodyId: 'body' },
    { tradeId: 's', orderId: 's', side: 'sell', cycleId: 'cycle-1', timestamp: 2,
      size: 1, price: 120, quoteAmount: 120, bodyId: 'body' },
  ];
  const legacy = deriveRegimeFillGroups(rows);
  const aggregate = createTransactionsReadView(() => rows, () => 'body').aggregates();
  assert.equal(aggregate.fillCycleGroups[0].buyCount, legacy.cycleGroups[0].buyCount);
  assert.equal(aggregate.fillCycleGroups[0].minTs, legacy.cycleGroups[0].minTs);
  assert.equal(aggregate.totalPnl, legacy.totalPnl);
});

for (const first of ['aggregates', 'query']) test(`${first}-first reads preserve accounting and invalidate both caches across revisions`, () => {
  // Reverse ledger order intentionally: aggregate pairing must keep raw order,
  // while transaction P&L enriches the complete chronological ledger.
  let rows = fixture().reverse();
  let revision = 'initial';
  let reads = 0;
  const view = createTransactionsReadView(() => { reads++; return rows; }, () => revision);
  let previousAggregate;
  for (const [index, transition] of ['initial', 'new-fill', 'reload', 'replacement'].entries()) {
    if (transition === 'new-fill') rows.push({ tradeId: 'new', orderId: 'new', side: 'buy', cycleId: 'cycle-3', timestamp: 8000, size: 1, price: 10, quoteAmount: 10 });
    if (transition === 'reload') rows = fixture().map(row => ({ ...row, cycleId: 'cycle-9' }));
    if (transition === 'replacement') rows = [];
    revision = transition;
    const expectedAggregate = { ...aggregateRegimeFills(rows), revision };
    const expectedSummary = summarizeFills(computeFillsWithPnL(rows));
    if (first === 'aggregates') view.aggregates();
    else view.query({ paged: true });
    const aggregate = view.aggregates();
    assert.deepEqual(aggregate, expectedAggregate, transition);
    assert.notEqual(aggregate, previousAggregate);
    assert.equal(view.aggregates(), aggregate, 'aggregate object is reused within the revision');
    assert.deepEqual(view.query({ paged: true }).summary, expectedSummary, transition);
    assert.deepEqual(view.query({ paged: true, sortField: 'pnl', side: 'sell' }).summary,
      summarizeFills(computeFillsWithPnL(rows).filter(row => row.side === 'sell')), transition);
    assert.deepEqual(view.aggregates({ revision }), { unchanged: true, revision });
    assert.equal(reads, index + 1, 'both representations share one raw read per revision');
    previousAggregate = aggregate;
  }
});

test('one TP order filled in three partials counts as one sell order and three fills', () => {
  const rows = [
    { side: 'buy', orderId: 'b1', tradeId: 't0', size: 1, price: 100, timestamp: 1, cycleId: 'c1' },
    { side: 'sell', orderId: 's1', tradeId: 't1', size: 0.3, price: 110, timestamp: 2, cycleId: 'c1', sellOrderId: 's1' },
    { side: 'sell', orderId: 's1', tradeId: 't2', size: 0.3, price: 110, timestamp: 3, cycleId: 'c1', sellOrderId: 's1' },
    { side: 'sell', orderId: 's1', tradeId: 't3', size: 0.3, price: 110, timestamp: 4, cycleId: 'c1', sellOrderId: 's1' },
  ];
  const summary = summarizeFills(rows.map(r => ({ ...r, pnl: null, holdbackAsset: null })));
  assert.equal(summary.totalSells, 1);
  assert.equal(summary.totalSellFills, 3);
  assert.equal(summary.totalBuys, 1);
  const agg = aggregateRegimeFills(rows);
  assert.equal(agg.sellOrderCount, 1);
  assert.equal(agg.sellCount, 3);
  assert.equal(agg.buyOrderCount, 1);
});

test('#2840: multi-sell consumedBy buyCount and openFills maintain aggregate/UI parity', async () => {
  const { deriveRegimeFillGroups } = await import('../admin/src/utils/regimeFillGroups.mjs');
  const rows = [
    { tradeId: 'b1', orderId: 'B1', side: 'buy', cycleId: 'cycle-1', timestamp: 1000,
      size: 1, price: 100, quoteAmount: 100, netFee: 0, sellOrderId: 'S2', isBodyOwned: true, bodyId: 'body-2',
      consumedBy: { S1: 0.4, S2: 0.6 } },
    { tradeId: 's1', orderId: 'S1', side: 'sell', cycleId: 'cycle-1', timestamp: 2000,
      size: 0.4, price: 120, quoteAmount: 48, netFee: 0, isBodyOwned: true, bodyId: 'body-1' },
    { tradeId: 's2', orderId: 'S2', side: 'sell', cycleId: 'cycle-1', timestamp: 3000,
      size: 0.6, price: 130, quoteAmount: 78, netFee: 0, isBodyOwned: true, bodyId: 'body-2' },
    { tradeId: 'b-dust', orderId: 'B-dust', side: 'buy', cycleId: 'cycle-1', timestamp: 1500,
      size: 0.002, price: 100, quoteAmount: 0.2, netFee: 0, isBodyOwned: true, bodyId: 'dust-body' },
    { tradeId: 'b-part', orderId: 'B-part', side: 'buy', cycleId: 'cycle-1', timestamp: 1600,
      size: 1, price: 100, quoteAmount: 100, netFee: 0, sellOrderId: 'S-resting', isBodyOwned: true, bodyId: 'body-3',
      consumedBy: { S3: 0.3 } },
    { tradeId: 's3', orderId: 'S3', side: 'sell', cycleId: 'cycle-2', timestamp: 4000,
      size: 0.3, price: 110, quoteAmount: 33, netFee: 0, isBodyOwned: true, bodyId: 'body-3' },
  ];
  const agg = aggregateRegimeFills(rows);
  const full = deriveRegimeFillGroups(rows);

  assert.equal(agg.totalPnl, full.totalPnl);
  assert.equal(agg.totalHoldback, full.totalHoldback);
  assert.deepEqual(
    agg.fillCycleGroups.map(c => [c.cycleId, c.buyCount, c.sellCount, c.totalPnl]),
    full.cycleGroups.map(c => [c.cycleId, c.buyCount, c.sells.length, c.totalPnl]),
  );
  assert.equal(agg.fillCycleGroups.find(c => c.cycleId === 'cycle-1')?.buyCount, 1);
  assert.deepEqual(agg.openFills.map(r => r.orderId).sort(), ['B-dust', 'B-part']);
});

test('a base-asset fee row stays out of cycle cost, proceeds and total fees but still drops reserves', () => {
  const rows = [
    { tradeId: 't1', orderId: 'b1', side: 'buy', size: 1000, price: 0.1, quoteAmount: 100, fee: -0.75, netFee: -0.75, feeAsset: 'CRO', timestamp: 1, cycleId: 'cycle-1', sellOrderId: 's1' },
    { tradeId: 't2', orderId: 's1', side: 'sell', size: 990, price: 0.103, quoteAmount: 102, fee: 0.5, netFee: 0.5, feeAsset: 'USDC', timestamp: 5, cycleId: 'cycle-1', bodyId: 'x', bodyPnl: 2, bodyHoldbackAsset: 10 },
  ];
  const agg = aggregateRegimeFills(rows, 'CRO');
  assert.equal(agg.cycles[0].totalCost, 100);
  assert.equal(agg.cycles[0].totalProceeds, 101.5);
  assert.ok(Math.abs(agg.cycles[0].totalHoldback - 9.25) < 1e-9);
  const summary = summarizeFills(computeFillsWithPnL(rows, 'CRO'), 'CRO');
  assert.equal(summary.totalFees, 0.5);
  assert.ok(Math.abs(summary.totalHoldbackBtc - 9.25) < 1e-9);
  // Without the base currency the legacy reading is unchanged.
  assert.equal(summarizeFills(computeFillsWithPnL(rows)).totalFees, -0.25);
});

test('#3052: detail rows carry the holdback-corrected pnl and cost once, so the client does not charge it again', async () => {
  const { deriveRegimeFillGroups } = await import('../admin/src/utils/regimeFillGroups.mjs');
  const { aggregateRegimeFills } = require('../shared/regime-fill-aggregates.mjs');
  // Bought 1 for $100; an old booking sold 0.99 for $100.98 and charged only $99.
  const rows = [
    { tradeId: 'b', orderId: 'b', side: 'buy', cycleId: 'cycle-1', timestamp: 1, size: 1, price: 100, quoteAmount: 100, sellOrderId: 's', consumedBy: { s: 1 } },
    { tradeId: 's', orderId: 's', side: 'sell', cycleId: 'cycle-1', timestamp: 2, size: 0.99, price: 102, quoteAmount: 100.98,
      isBodyOwned: true, bodyPnl: 1.98, bodyCostBasis: 99, bodyHoldbackAsset: 0.01 },
  ];
  const aggregate = aggregateRegimeFills(rows);
  assert.ok(Math.abs(aggregate.totalPnl - 0.98) < 1e-9, `server total, got ${aggregate.totalPnl}`);
  const detail = aggregate.detailFills.find(row => row.orderId === 's');
  assert.ok(Math.abs(detail.bodyPnl - 0.98) < 1e-9);
  assert.ok(Math.abs(detail.bodyCostBasis - 100) < 1e-9);
  assert.equal(detail.holdbackCostCharged, true);
  const client = deriveRegimeFillGroups(aggregate.detailFills);
  assert.ok(Math.abs(client.totalPnl - 0.98) < 1e-9, `client total, got ${client.totalPnl}`);
  assert.equal(rows[1].bodyPnl, 1.98, 'the stored annotation is never rewritten');
});

test('mixed current/missing cycleId sells and multi-partial sells preserve buyKeys placement and precomputed pairing parity', () => {
  const { pairCycleFills } = require('../shared/cycle-pairing.mjs');
  const rows = [
    { tradeId: 'b1', orderId: 'B1', side: 'buy', cycleId: undefined, timestamp: 100, size: 1, price: 100, quoteAmount: 100, sellOrderId: 'S1', isBodyOwned: true },
    { tradeId: 's1-a', orderId: 'S1', side: 'sell', cycleId: undefined, timestamp: 200, size: 0.3, price: 120, quoteAmount: 36, bodyPnl: 20, holdbackCostCharged: true, isBodyOwned: true },
    { tradeId: 's1-b', orderId: 'S1', side: 'sell', cycleId: undefined, timestamp: 210, size: 0.2, price: 120, quoteAmount: 24, bodyPnl: 20, holdbackCostCharged: true, isBodyOwned: true },
    { tradeId: 's1-c', orderId: 'S1', side: 'sell', cycleId: 'current', timestamp: 220, size: 0.3, price: 120, quoteAmount: 36, bodyPnl: 20, holdbackCostCharged: true, isBodyOwned: true },
    { tradeId: 's1-d', orderId: 'S1', side: 'sell', cycleId: 'current', timestamp: 230, size: 0.2, price: 120, quoteAmount: 24, bodyPnl: 20, holdbackCostCharged: true, isBodyOwned: true },
    { tradeId: 'b2', orderId: 'B2', side: 'buy', cycleId: 'current', timestamp: 300, size: 1, price: 100, quoteAmount: 100, sellOrderId: 'S2', isBodyOwned: true },
    { tradeId: 's2-a', orderId: 'S2', side: 'sell', cycleId: 'current', timestamp: 400, size: 1, price: 115, quoteAmount: 115, bodyPnl: 15, holdbackCostCharged: true, isBodyOwned: true },
  ];
  const direct = aggregateRegimeFills(rows);
  const precomputed = aggregateRegimeFills(rows, '', pairCycleFills(rows));
  assert.deepEqual(precomputed, direct);

  // cycles maps both undefined and 'current' to 'current', while fillCycleGroups keeps 'unknown' separate from 'current'.
  assert.equal(direct.cycles.length, 1);
  assert.equal(direct.cycles[0].cycleId, 'current');
  assert.equal(direct.cycles[0].totalPnl, 35);
  assert.deepEqual(
    direct.fillCycleGroups.map(g => [g.cycleId, g.totalPnl, g.minTs, g.maxTs]),
    [
      ['current', 15, 300, 400],
      ['unknown', 20, 100, 230],
    ],
  );

  // buyKeys must appear only on the first partial of S1 for each distinct cycleId (undefined -> s1-a, 'current' -> s1-c).
  const s1Details = direct.detailFills.filter(r => r.orderId === 'S1');
  assert.deepEqual(
    s1Details.map(r => [r.tradeId, Array.isArray(r.buyKeys)]),
    [
      ['s1-a', true],
      ['s1-b', false],
      ['s1-c', true],
      ['s1-d', false],
    ],
  );
});
