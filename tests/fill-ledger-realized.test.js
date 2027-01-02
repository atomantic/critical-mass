// @ts-check
//
// Issue #1613: the realized-P&L derivation (cycle-pair source of truth and the
// cycle-pair derivation) lives in the pure src/ledger/fill-ledger-realized.js;
// createFillLedger keeps the same method names and only memoizes.
//
// The pinned values below were produced by the pre-extraction ledger methods
// (computeRealizedFromCyclePairs on main) over the same
// fixture, so the extraction is held to the exact same output. The fixture
// exercises every held-open branch: legacy open, legacy closed by a filled
// linked sell, consumedCostFraction, quantity-aware consumedBy (unioned across
// rows), a bodyId redirect onto an unannotated sell, a no-orderId buy keyed by
// tradeId, a per-orderId bodyPnl taken once across partial rows, an
// untrackedSell flag on only one row of its order, and an uncovered sell.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/config/fund-paths');
const realized = require('../src/ledger/fill-ledger-realized');
const { aggregateRegimeFills } = require('../shared/regime-fill-aggregates.mjs');

const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
/** @type {string} */
let tmpDir;
before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fill-ledger-realized-test-'));
  fundPaths.getExchangeDataDir = (exchange) => {
    const dir = path.join(tmpDir, exchange);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
});
after(() => {
  fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const PAIR = 'BTC-USDC';

const fill = (tradeId, side, orderId, size, price, timestamp, extra = {}) => ({
  tradeId, side, orderId, size, price, quoteAmount: size * price, fee: 0.1, netFee: 0.1, rebate: 0, timestamp, cycleId: 'cycle-1', ...extra,
});

/** @returns {Array<any>} */
const fixture = () => [
  fill('b-open', 'buy', 'o-open', 0.5, 100, 1000),
  fill('b-closed', 'buy', 'o-closed', 1, 100, 1100, { sellOrderId: 's-plain' }),
  fill('s-plain', 'sell', 's-plain', 0.8, 120, 1200),
  fill('b-ccf', 'buy', 'o-ccf', 2, 90, 1300, { sellOrderId: 's-resting', consumedCostFraction: 0.25 }),
  fill('b-cons-1', 'buy', 'o-cons', 0.6, 95, 1400, { sellOrderId: 's-body', consumedBy: { 's-body': 0.5 } }),
  fill('b-cons-2', 'buy', 'o-cons', 0.4, 95, 1410, { sellOrderId: 's-body' }),
  fill('s-body-1', 'sell', 's-body', 0.25, 110, 1500, { bodyPnl: 3.5, bodyHoldbackAsset: 0.1, isBodyOwned: true, bodyId: 'body-a' }),
  fill('s-body-2', 'sell', 's-body', 0.15, 110, 1510, { bodyPnl: 3.5, bodyHoldbackAsset: 0.1, isBodyOwned: true, bodyId: 'body-a' }),
  fill('b-redir', 'buy', 'o-redir', 0.3, 100, 1600, { sellOrderId: 's-dead', isBodyOwned: true, bodyId: 'body-r' }),
  fill('s-r', 'sell', 's-r', 0.3, 115, 1700, { isBodyOwned: true, bodyId: 'body-r' }),
  fill('b-no-order', 'buy', undefined, 0.2, 80, 1800),
  fill('u-1', 'sell', 'u-ord', 0.1, 130, 1900, { untrackedSell: true }),
  fill('u-2', 'sell', 'u-ord', 0.05, 130, 1910),
  fill('s-uncovered', 'sell', 's-unc', 10, 100, 2000),
];
/** The fixture without the uncovered sell, for the covered-only pairing snapshot. */
const coveredFixture = () => fixture().filter(f => f.tradeId !== 's-uncovered');

const EXPECTED_PAIRS = {
  // s-plain pays back its buy's whole cost (95.9 − 100.1). s-body's annotation
  // predates holdbackCostCharged and its links add up, so it is priced from
  // its linked buys: net proceeds − 47.6.
  realizedPnL: -3.7,
  realizedAssetPnL: 0.3,
  heldOpenAssetQty: 2.7,
  ledgerNetAsset: -6.65,
  unpairedSellQty: 10,
  untrackedSellQty: 0.15,
  // Booked buys cost 327.3 against 95.9 of priced proceeds. The uncovered
  // sell has no price, so it counts in neither cash nor asset: 4.3 bought − 1.5 sold.
  ledgerCash: { netCash: -231.4, trackedAsset: 2.8, boughtAsset: 4.3 },
};
const EXPECTED_PAIRS_COVERED = { ...EXPECTED_PAIRS, ledgerNetAsset: 3.35, unpairedSellQty: 0 };
const toMap = (rows) => new Map(rows.map(r => [r.tradeId, r]));

let ledgerSeq = 0;
/**
 * @param {Array<Object>} rows - Rows written as the ledger file before load
 * @returns {any}
 */
const loadLedger = (rows) => {
  delete require.cache[require.resolve('../src/ledger/fill-ledger')];
  const { createFillLedger, getFillLedgerPath } = require('../src/ledger/fill-ledger');
  const exchange = `realized-${++ledgerSeq}`;
  const file = getFillLedgerPath(exchange, PAIR);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rows));
  return createFillLedger(exchange, PAIR, PAIR, { quiet: true });
};

describe('fill-ledger-realized (issue #1613)', () => {
  it('computeRealizedFromCyclePairs matches the pre-extraction snapshot (Map and array input)', () => {
    assert.deepStrictEqual(realized.computeRealizedFromCyclePairs(toMap(fixture())), EXPECTED_PAIRS);
    assert.deepStrictEqual(realized.computeRealizedFromCyclePairs(fixture()), EXPECTED_PAIRS);
    assert.deepStrictEqual(realized.computeRealizedFromCyclePairs(toMap(coveredFixture())), EXPECTED_PAIRS_COVERED);
  });

  it('realizes each sell-first recovery fill and carries the remaining sell quantity', () => {
    const rows = [fill('s', 'sell', 'S', 1, 100000, 1, { netFee: 0 })];
    for (const [buySize, expectedPnl, uncovered] of [[0, 0, 1], [0.1, 1000, 0.9], [0.9, 10000, 0]]) {
      if (buySize) {
        rows.push(fill(`b-${buySize}`, 'buy', `B-${buySize}`, buySize, 90000, 2, { netFee: 0, sellOrderId: 'S' }));
      }
      const result = realized.computeRealizedFromCyclePairs(toMap(rows));
      assert.equal(result.realizedPnL, expectedPnl);
      assert.equal(result.unpairedSellQty, uncovered);
      assert.equal(result.realizedAssetPnL, 0);
      assert.equal(result.heldOpenAssetQty, 0);
    }
  });

  it('never mutates the rows it reads', () => {
    const rows = fixture();
    const snapshot = JSON.parse(JSON.stringify(rows));
    const map = toMap(rows);
    realized.computeRealizedFromCyclePairs(map);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(rows)), snapshot);
    assert.deepStrictEqual(Array.from(map.keys()), snapshot.map(r => r.tradeId), 'fills order unchanged');
  });

  it('ledger methods keep their names and return the same values as the pure module', () => {
    const ledger = loadLedger(fixture());
    assert.deepStrictEqual(ledger.computeRealizedFromCyclePairs(), EXPECTED_PAIRS);
    assert.deepStrictEqual(ledger.getDerivedRealizedPnL(), EXPECTED_PAIRS);
    assert.deepStrictEqual(ledger.computeRealizedFromCyclePairs(), realized.computeRealizedFromCyclePairs(ledger.getAllFills()));
  });

  it('ledger memoizes over ledgerVersion and returns copies', () => {
    const ledger = loadLedger(coveredFixture());
    const first = ledger.computeRealizedFromCyclePairs();
    const count = ledger._test.getRealizedRecomputeCount();
    first.realizedPnL = -1;
    assert.deepStrictEqual(ledger.computeRealizedFromCyclePairs(), EXPECTED_PAIRS_COVERED, 'caller mutation does not reach the cache');
    assert.equal(ledger._test.getRealizedRecomputeCount(), count, 'unchanged ledger served from cache');
    ledger.markDirty();
    assert.deepStrictEqual(ledger.computeRealizedFromCyclePairs(), EXPECTED_PAIRS_COVERED);
    assert.equal(ledger._test.getRealizedRecomputeCount(), count + 1, 'version bump recomputes');
  });

  it('#2995: held-open follows shared/cycle-pairing for invalid consumedBy entries and dust', () => {
    const heldOpen = (rows) => realized.computeRealizedFromCyclePairs(rows).heldOpenAssetQty;
    const sold = fill('s', 'sell', 'S', 1, 110, 2);
    const buyRow = (consumedBy) => fill('b', 'buy', 'B', 1, 100, 1, { sellOrderId: 'S', consumedBy });

    // Only invalid entries is no record at all: the filled sellOrderId closes the buy.
    assert.equal(heldOpen([buyRow({ S: -1, T: NaN }), sold]), 0);
    // A valid entry beside an invalid one still counts.
    assert.equal(heldOpen([buyRow({ S: 0.4, T: -1 }), sold]), 0.6);
    // A remainder under one satoshi is dust; without the clamp these would sum to 2e-8.
    const dust = ['B1', 'B2', 'B3', 'B4'].map(id => fill(id, 'buy', id, 1, 100, 1, { consumedBy: { S: 1 - 5e-9 } }));
    assert.equal(heldOpen([...dust, sold]), 0);
  });

  it('consumedBy helpers: sum ignores invalid entries, merge keeps the max per sell', () => {
    assert.equal(realized.sumConsumedBy({ a: 0.5, b: -1, c: NaN, d: 0.25 }), 0.75);
    assert.deepStrictEqual(
      realized.mergeConsumedBy({ a: 0.5, bad: -1 }, { a: 0.25, b: 0.1, c: NaN }),
      { a: 0.5, b: 0.1 },
    );
    assert.deepStrictEqual(realized.mergeConsumedBy(null, { a: 1 }), { a: 1 });
  });

  it('fill-ledger no longer re-exports the fill-ledger-recalc helpers', () => {
    delete require.cache[require.resolve('../src/ledger/fill-ledger')];
    const ledgerModule = require('../src/ledger/fill-ledger');
    for (const name of ['CYCLE_COMPLETE_SELL_RATIO', 'isCompletedCycle', 'splitOrphansIntoCycles', 'attributeOrphanFills',
      'groupFillsByCycle', 'collectCycleTimestamps', 'buildCycleRenumberingMap']) {
      assert.equal(name in ledgerModule, false, `${name} should not be re-exported by fill-ledger`);
    }
    assert.ok(ledgerModule.LEGACY_CONSUMPTION_KEY, 'LEGACY_CONSUMPTION_KEY stays exported for its production callers');
  });

  it('#2840: multi-sell consumedBy preserves P&L, holdback, and openFills across partial and final sells', () => {
    // Stage 1: S1 closed 0.4 (0.38 sold + 0.02 holdback) and B1 was re-linked to resting S2.
    const partialRows = [
      fill('b1', 'buy', 'B1', 1, 100, 1000, {
        netFee: 0, fee: 0, sellOrderId: 'S2', isBodyOwned: true, bodyId: 'body-2',
        cycleId: 'cycle-1', consumedBy: { S1: 0.4 },
      }),
      fill('s1', 'sell', 'S1', 0.38, 120, 2000, {
        netFee: 0, fee: 0, isBodyOwned: true, bodyId: 'body-1', cycleId: 'cycle-1',
      }),
    ];
    const partialDerived = realized.computeRealizedFromCyclePairs(toMap(partialRows));
    assert.equal(partialDerived.realizedPnL, 5.6);
    assert.equal(partialDerived.realizedAssetPnL, 0.02);
    assert.equal(partialDerived.heldOpenAssetQty, 0.6);
    assert.equal(partialDerived.unpairedSellQty, 0);
    assert.equal(partialDerived.ledgerNetAsset, 0.62);

    const partialAgg = aggregateRegimeFills(partialRows);
    assert.deepStrictEqual(partialAgg.openFills.map(r => r.orderId), ['B1'],
      'while S2 is unfilled, B1 open 0.6 remainder stays visible in openFills');

    // Stage 2: S2 fills (0.57 sold + 0.03 holdback), closing the remaining 0.6 of B1.
    const closedRows = [
      fill('b1', 'buy', 'B1', 1, 100, 1000, {
        netFee: 0, fee: 0, sellOrderId: 'S2', isBodyOwned: true, bodyId: 'body-2',
        cycleId: 'cycle-1', consumedBy: { S1: 0.4, S2: 0.6 },
      }),
      fill('s1', 'sell', 'S1', 0.38, 120, 2000, {
        netFee: 0, fee: 0, isBodyOwned: true, bodyId: 'body-1', cycleId: 'cycle-1',
      }),
      fill('s2', 'sell', 'S2', 0.57, 130, 3000, {
        netFee: 0, fee: 0, isBodyOwned: true, bodyId: 'body-2', cycleId: 'cycle-1',
      }),
    ];
    const closedDerived = realized.computeRealizedFromCyclePairs(toMap(closedRows));
    assert.equal(closedDerived.realizedPnL, 19.7);
    assert.equal(closedDerived.realizedAssetPnL, 0.05);
    assert.equal(closedDerived.heldOpenAssetQty, 0);
    assert.equal(closedDerived.unpairedSellQty, 0);
    assert.equal(closedDerived.ledgerNetAsset, 0.05);

    const closedAgg = aggregateRegimeFills(closedRows);
    assert.deepStrictEqual(closedAgg.openFills, [], 'fully consumed buy is removed from openFills');
    assert.equal(closedAgg.fillCycleGroups[0].buyCount, 1, 'split buy is not double-counted in cycle buyCount');
  });

  it('#2840: unlinked isBodyOwnedFill dust buys from earlier cycles stay in openFills while legacy core buys are filtered', () => {
    const rows = [
      // Earlier-cycle dust body buys with no sellOrderId (owned via isBodyOwned, bodyId, or isSatellite).
      fill('dust-body', 'buy', 'B-dust-1', 0.001, 100, 1000, { cycleId: 'cycle-1', isBodyOwned: true }),
      fill('dust-id', 'buy', 'B-dust-2', 0.001, 100, 1100, { cycleId: 'cycle-1', bodyId: 'body-dust' }),
      fill('dust-sat', 'buy', 'B-dust-3', 0.001, 100, 1200, { cycleId: 'cycle-1', isSatellite: true }),
      // Earlier-cycle unlinked legacy core buy — must remain excluded from openFills.
      fill('old-core', 'buy', 'B-core-old', 0.5, 100, 1300, { cycleId: 'cycle-1' }),
      // Live cycle core sell + later core buy.
      fill('core-sell', 'sell', 'S-core-2', 0.5, 110, 2000, { cycleId: 'cycle-2' }),
      fill('live-core', 'buy', 'B-core-live', 0.2, 105, 3000, { cycleId: 'cycle-2' }),
    ];
    const agg = aggregateRegimeFills(rows);
    const openBuyIds = agg.openFills.filter(r => r.side === 'buy').map(r => r.orderId).sort();
    assert.deepStrictEqual(openBuyIds, ['B-core-live', 'B-dust-1', 'B-dust-2', 'B-dust-3']);
  });
});

describe('cash-basis realized P&L', () => {
  const row = (tradeId, side, orderId, size, quoteAmount, extra = {}) =>
    ({ tradeId, orderId, side, size, price: quoteAmount / size, quoteAmount, netFee: 0, timestamp: 1, ...extra });
  // Two buys of 1 for $100 each in one body; one unit sold for $110. The sale
  // lost its buy links and carries a wrong booked P&L of $30.
  const brokenLinks = () => [
    row('b1', 'buy', 'b1', 1, 100, { bodyId: 'body' }),
    row('b2', 'buy', 'b2', 1, 100, { bodyId: 'body' }),
    row('s1', 'sell', 's1', 1, 110, { bodyId: 'body', bodyPnl: 30, bodyHoldbackAsset: 0 }),
  ];
  const openBody = { qty: 1, cost: 100 };

  it('is sales − buys + the open position\'s cost, whatever the links say', () => {
    const derived = realized.computeRealizedFromCyclePairs(brokenLinks());
    assert.equal(derived.realizedPnL, 30);
    assert.deepStrictEqual(derived.ledgerCash, { netCash: -90, trackedAsset: 1, boughtAsset: 2 });
    const position = {};
    realized.applyDerivedRealized(position, derived);
    assert.equal(realized.cashRealizedPnL(position, openBody), 10);
  });

  it('leaves out a buy row the engine has not booked into a body yet', () => {
    const rows = [...brokenLinks(), row('b3', 'buy', 'b3', 1, 100)];
    assert.deepStrictEqual(realized.computeRealizedFromCyclePairs(rows).ledgerCash,
      { netCash: -90, trackedAsset: 1, boughtAsset: 2 });
  });

  it('counts full proceeds of a priced sale that lost some of its buy links', () => {
    const rows = [
      row('b1', 'buy', 'b1', 1, 100, { bodyId: 'body', consumedBy: { s1: 1 } }),
      row('b2', 'buy', 'b2', 1, 100, { bodyId: 'body' }),
      row('s1', 'sell', 's1', 2, 220, { bodyId: 'body' }),
      row('foreign', 'sell', 'foreign', 1, 120, { untrackedSell: true, bodyPnl: 90 }),
    ];
    const derived = realized.computeRealizedFromCyclePairs(rows);
    assert.equal(derived.realizedPnL, 10);
    assert.equal(derived.unpairedSellQty, 1);
    assert.equal(realized.cashRealizedPnL(derived, { qty: 0, cost: 0 }), 20);
    rows.push(row('unpriced', 'sell', 'unpriced', 1, 150));
    assert.equal(realized.computeRealizedFromCyclePairs(rows).ledgerCash.netCash, 20);
  });

  // Manual trades hold no body. A fund with enough turnover stays inside the
  // asset tolerance, so the cash figure is used and must not price the quantity
  // a manual trade leaves unmatched (#3171).
  describe('manual trades with an unmatched quantity', () => {
    const turnover = () => [
      row('t-b', 'buy', 't-b', 1000, 100000, { bodyId: 'body', isBodyOwned: true, sellOrderId: 't-s', consumedBy: { 't-s': 1000 } }),
      row('t-s', 'sell', 't-s', 1000, 110000, { bodyId: 'body', bodyPnl: 10000, bodyHoldbackAsset: 0 }),
    ];
    const totals = (rows) => {
      const derived = realized.computeRealizedFromCyclePairs(rows);
      return { perSale: derived.realizedPnL, cash: realized.cashRealizedPnL(derived, { qty: 0, cost: 0 }), ledgerCash: derived.ledgerCash };
    };

    it('charges a pair only the share of its buy the sale consumed', () => {
      const { perSale, cash, ledgerCash } = totals([...turnover(),
        row('m-b', 'buy', 'm-b', 0.6, 60, { sellOrderId: 'm-s', consumedBy: { 'm-s': 0.3 } }),
        row('m-s', 'sell', 'm-s', 0.3, 33)]);
      assert.equal(perSale, 10003);
      assert.equal(cash, 10003);
      assert.deepStrictEqual(ledgerCash, { netCash: 10003, trackedAsset: 0, boughtAsset: 1000.3 });
    });

    it('counts a sell-first trade only for the quantity its recovery covered', () => {
      const { perSale, cash, ledgerCash } = totals([...turnover(),
        row('m-s', 'sell', 'm-s', 0.6, 66),
        row('m-b', 'buy', 'm-b', 0.1, 10, { sellOrderId: 'm-s' })]);
      assert.equal(perSale, 10001);
      assert.equal(cash, 10001);
      assert.equal(ledgerCash.trackedAsset, 0);
    });

    it('leaves a recorded sell with no price out of the asset check, whatever its size', () => {
      const { cash, ledgerCash } = totals([...turnover(), row('m-s', 'sell', 'm-s', 50, 5500)]);
      assert.equal(cash, 10000);
      assert.equal(ledgerCash.trackedAsset, 0);
    });

    it('still charges the whole cost of a buy whose remainder was booked as reserves', () => {
      const { perSale, cash } = totals([...turnover(),
        row('m-b', 'buy', 'm-b', 0.6, 60, { sellOrderId: 'm-s' }),
        row('m-s', 'sell', 'm-s', 0.3, 33)]);
      assert.equal(perSale, 9973);
      assert.equal(cash, 9973);
    });

    it('keeps charging an open buy a body holds when only its sale rows name the body', () => {
      // Convert DCA leaves a pending buy unstamped until the next engine start.
      const { ledgerCash } = totals([...turnover(),
        row('c-b', 'buy', 'c-b', 2, 200, { sellOrderId: 'c-s', consumedBy: { 'c-s': 1 } }),
        row('c-s', 'sell', 'c-s', 1, 110, { isBodyOwned: true, bodyPnl: 10, partialFill: true })]);
      assert.deepStrictEqual(ledgerCash, { netCash: 9910, trackedAsset: 1, boughtAsset: 1002 });
    });
  });

  it('keeps the booked figure when the ledger does not hold every buy, or has no cash figure', () => {
    const derived = realized.computeRealizedFromCyclePairs(brokenLinks());
    // The position holds 2 but the ledger accounts for 1: a buy row is missing.
    assert.equal(realized.cashRealizedPnL({ ...derived }, { qty: 2, cost: 200 }), 30);
    assert.equal(realized.cashRealizedPnL({ realizedPnL: 30 }, openBody), 30);
  });

  it('computes pairCycleFills once per revision across realized, sell PnL, page, and aggregate reads', () => {
    const ledger = loadLedger(fixture());
    assert.equal(ledger._test.getCyclePairingComputeCount(), 0);

    const derived = ledger.computeRealizedFromCyclePairs();
    assert.equal(ledger._test.getCyclePairingComputeCount(), 1);
    assert.deepStrictEqual(derived, EXPECTED_PAIRS);

    const bySell = ledger.getSellRealizedPnL(['s-plain', 's-body']);
    assert.ok(Math.abs((bySell.get('s-plain') ?? 0) - (-4.2)) < 1e-9);
    assert.equal(ledger._test.getCyclePairingComputeCount(), 1);

    const page = ledger.getFillPage({ paged: true }, 120);
    assert.equal(page.pageInfo.total, fixture().length);
    assert.equal(ledger._test.getCyclePairingComputeCount(), 1);

    const aggregates = ledger.getFillAggregates();
    assert.equal(aggregates.fillCount, fixture().length);
    assert.equal(ledger._test.getCyclePairingComputeCount(), 1);

    // A revision bump invalidates the memoized pairing and recomputes once.
    ledger.markDirty();
    ledger.getFillAggregates();
    ledger.getFillPage({ paged: true }, 120);
    ledger.computeRealizedFromCyclePairs();
    assert.equal(ledger._test.getCyclePairingComputeCount(), 2);
  });
});
