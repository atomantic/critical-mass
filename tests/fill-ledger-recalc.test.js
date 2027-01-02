// @ts-check
//
// Issue #1335: cycle recalculation is planned by a pure function
// (src/ledger/fill-ledger-recalc.js) and applied by the ledger. recalculateCycles
// applies the plan; previewRecalculateCycles returns it without applying.
//
// The pinned snapshot below was produced by the pre-extraction
// recalculateCycles on the same fixture, so the extraction is held to the
// exact same output: result, stamped fills, live cycle and next cycle number.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/config/fund-paths');
const { planCycleRecalculation } = require('../src/ledger/fill-ledger-recalc');

const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
/** @type {string} */
let tmpDir;
before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fill-ledger-recalc-test-'));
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

/** @returns {import('../src/types').Fill} */
const fill = (tradeId, side, orderId, size, price, timestamp, cycleId, extra = {}) => ({
  tradeId, side, orderId, size, price, quoteAmount: size * price, fee: 0.1, netFee: 0.1, rebate: 0, timestamp, cycleId,
  feeAsset: 'USD', liquidityIndicator: 'MAKER', ingestedAt: timestamp, ...extra,
});

/**
 * - b0/s0: an unlinked round trip before the live cycle → recovered cycle.
 * - s1b: a re-imported partial row of cycle-1's sell → attributed by order.
 * - b2b: a re-imported partial row of the live body buy → attributed by
 *   order, inherits the body's order-level annotations (#752).
 * - s2: the body's TP sell, linked from b2 → attributed by link, inherits
 *   the body's ownership.
 * - b3: an unlinked buy after the live cycle's start → timeframe fold.
 * Live cycle: cycle-2, started at 4900.
 * @returns {Array<Object>}
 */
const fixture = () => [
  fill('b0', 'buy', 'o-b0', 0.001, 90000, 300, null),
  fill('s0', 'sell', 'o-s0', 0.001, 94000, 400, null),
  fill('b1', 'buy', 'o-b1', 0.002, 100000, 1000, 'cycle-1', { sellOrderId: 'o-s1' }),
  fill('s1', 'sell', 'o-s1', 0.0015, 105000, 2000, 'cycle-1'),
  fill('s1b', 'sell', 'o-s1', 0.0005, 105000, 2100, null),
  fill('b2', 'buy', 'o-b2', 0.001, 98000, 5000, 'cycle-2', { isBodyOwned: true, bodyId: 'body-a', bodyTier: 'small', sellOrderId: 'o-s2' }),
  fill('b2b', 'buy', 'o-b2', 0.001, 98000, 5100, null),
  fill('s2', 'sell', 'o-s2', 0.0009, 103000, 6000, null),
  fill('b3', 'buy', 'o-b3', 0.001, 97000, 7000, null),
];

const BODY_A = { isBodyOwned: true, bodyId: 'body-a', bodyTier: 'small' };

const EXPECTED_DETAILS = [
  { cycleId: 'cycle-2', buys: 1, sells: 1, pnl: 9.7, holdbackAsset: 0 },
  // The recovered round trip's buy is auto-linked on apply; the plan prices that link.
  { cycleId: 'cycle-1', buys: 1, sells: 1, pnl: 3.8, holdbackAsset: 0 },
];
const EXPECTED_ID_MAP = { 'cycle-300-recovered-1': 'cycle-1', 'cycle-1': 'cycle-2', 'cycle-2': 'cycle-3' };

let ledgerSeq = 0;
/**
 * @param {Array<Object>} fills - Rows written as the ledger file before load
 * @returns {any}
 */
const loadLedger = (fills) => openLedger(seedLedgerFile(fills).exchange);

/**
 * @param {Array<Object>} fills
 * @returns {{exchange: string, file: string}}
 */
const seedLedgerFile = (fills) => {
  const { getFillLedgerPath } = require('../src/ledger/fill-ledger');
  const exchange = `recalc-${++ledgerSeq}`;
  const file = getFillLedgerPath(exchange, PAIR);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(fills));
  return { exchange, file };
};

/** @param {string} exchange @returns {any} */
const openLedger = (exchange) => {
  delete require.cache[require.resolve('../src/ledger/fill-ledger')];
  const { createFillLedger } = require('../src/ledger/fill-ledger');
  return createFillLedger(exchange, PAIR, PAIR, { quiet: true });
};

describe('fill-ledger-recalc (issue #1335)', () => {
  it('recalculateCycles output matches the pre-extraction snapshot', () => {
    const ledger = loadLedger(fixture());
    ledger.setCurrentCycleId('cycle-2', 4900);
    const result = ledger.recalculateCycles();

    assert.deepStrictEqual(result, {
      cyclesCompleted: 2,
      cycleDetails: EXPECTED_DETAILS,
      orphansFixed: 6,
      orphansAttributed: 4,
      liveCycleOrphansAttributed: 3,
      activeCycleId: 'cycle-3',
      idMap: EXPECTED_ID_MAP,
    });
    assert.equal(ledger.getCurrentCycleId(), 'cycle-3');
    assert.equal(ledger.getCurrentCycleStartedAt(), 4900);
    assert.deepStrictEqual(ledger.getCurrentCycleFills().map(f => f.tradeId), ['b2', 'b2b', 's2', 'b3']);

    const byId = Object.fromEntries(ledger.getAllFills().map(f => [f.tradeId, f]));
    const base = Object.fromEntries(fixture().map(f => [f.tradeId, f]));
    const expectStamped = (tradeId, extra) => assert.deepStrictEqual(byId[tradeId], { ...base[tradeId], ...extra }, tradeId);
    // Recovered round trip, renumbered to cycle-1; legacy auto-link stamps the buy.
    expectStamped('b0', { cycleId: 'cycle-1', sellOrderId: 'o-s0' });
    expectStamped('s0', { cycleId: 'cycle-1' });
    expectStamped('b1', { cycleId: 'cycle-2' });
    expectStamped('s1', { cycleId: 'cycle-2' });
    expectStamped('s1b', { cycleId: 'cycle-2', cycleAttribution: 'order' });
    expectStamped('b2', { cycleId: 'cycle-3' });
    expectStamped('b2b', { cycleId: 'cycle-3', ...BODY_A, sellOrderId: 'o-s2', cycleAttribution: 'order' });
    expectStamped('s2', { cycleId: 'cycle-3', ...BODY_A, cycleAttribution: 'link' });
    expectStamped('b3', { cycleId: 'cycle-3', cycleAttribution: 'timeframe' });

    assert.equal(ledger.startNewCycle(1), 'cycle-4', 'nextCycleNumber continues after the renumbered cycles');
  });

  it('previewRecalculateCycles returns the plan without applying it', () => {
    const ledger = loadLedger(fixture());
    ledger.setCurrentCycleId('cycle-1'); // Simulate a reload guessing the wrong cycle
    const before = JSON.stringify(ledger.getAllFills());
    const version = ledger._test.getLedgerVersion();
    const boundary = { activeCycleId: 'cycle-2', activeCycleStartedAt: 4900 };

    const preview = ledger.previewRecalculateCycles(boundary);
    const legacyPreview = ledger.previewRecalculateCycles({ ...boundary, includeBodyOwnedBuys: false });

    const { plannedRealized, ...previewRest } = preview;
    assert.deepStrictEqual(previewRest, {
      cyclesCompleted: 2,
      cycleDetails: EXPECTED_DETAILS,
      orphansFixed: 6,
      orphansAttributed: 4,
      liveCycleOrphansAttributed: 3,
      projectedCycleBuys: 2,
      activeCycleId: 'cycle-3',
      idMap: EXPECTED_ID_MAP,
    });
    assert.equal(JSON.stringify(ledger.getAllFills()), before, 'no fill is stamped or patched');
    assert.equal(ledger._test.getLedgerVersion(), version, 'ledger version unchanged');
    assert.equal(ledger.getCurrentCycleId(), 'cycle-1');
    assert.equal(ledger.getCurrentCycleStartedAt(), null);
    assert.equal(ledger._test.getWriteCount(), 0, 'nothing persisted');

    ledger.setCurrentCycleId(boundary.activeCycleId, boundary.activeCycleStartedAt);
    ledger.recalculateCycles();
    assert.deepStrictEqual(plannedRealized, ledger.getDerivedRealizedPnL(), 'the preview totals are the post-apply derivation');
    assert.equal(preview.projectedCycleBuys, ledger.getCurrentCycleAllBuysCount());
    assert.equal(legacyPreview.projectedCycleBuys, 1, 'excludes the body buy and its recovered partial row');
    assert.equal(legacyPreview.projectedCycleBuys, ledger.rebuildPositionFromFills().cycleBuys);
    assert.equal(ledger.previewRecalculateCycles().projectedCycleBuys, null);
  });

  it('planCycleRecalculation never mutates its input fills', () => {
    const fills = fixture();
    const before = JSON.stringify(fills);
    const plan = planCycleRecalculation({ fills, liveCycleId: 'cycle-2', liveCycleStartedAt: 4900 });
    assert.equal(JSON.stringify(fills), before);

    const byId = Object.fromEntries(fills.map(f => [f.tradeId, f]));
    // The plan refers to the caller's own rows, so the ledger can stamp them.
    assert.deepStrictEqual(plan.attributed.map(a => [a.fill, a.cycleId, a.reason]), [
      [byId.s1b, 'cycle-1', 'order'],
      [byId.b2b, 'cycle-2', 'order'],
      [byId.s2, 'cycle-2', 'link'],
      [byId.b3, 'cycle-2', 'timeframe'],
    ]);
    assert.deepStrictEqual(plan.patches.get(byId.b2b), { ...BODY_A, sellOrderId: 'o-s2' });
    assert.deepStrictEqual(plan.patches.get(byId.s2), BODY_A);
    assert.deepStrictEqual(plan.orphanCycles, [{ cycleId: 'cycle-300-recovered-1', fills: [byId.b0, byId.s0] }]);
    assert.equal(plan.orphanFillCount, 2);
    assert.equal(plan.adoptedCycleId, null, 'a live cycle is never displaced (#675)');
    assert.equal(plan.renumbering?.nextCycleNumber, 4);
    assert.equal(plan.activeCycleId, 'cycle-3');
    assert.deepStrictEqual(plan.idMap, EXPECTED_ID_MAP);
  });

  it('adopts the latest incomplete recovered cycle only when there is no live cycle', () => {
    const fills = [
      fill('x1', 'buy', 'o-x1', 0.001, 90000, 100, null),
      fill('x2', 'sell', 'o-x2', 0.001, 95000, 200, null),
      fill('x3', 'buy', 'o-x3', 0.001, 91000, 300, null),
    ];
    const noLive = planCycleRecalculation({ fills, liveCycleId: null, liveCycleStartedAt: null });
    assert.equal(noLive.adoptedCycleId, 'cycle-300-recovered-2');
    assert.equal(noLive.activeCycleId, 'cycle-2');
    assert.deepStrictEqual(noLive.cycleDetails.map(d => d.cycleId), ['cycle-1']);

    const withLive = planCycleRecalculation({ fills, liveCycleId: 'cycle-5', liveCycleStartedAt: null });
    assert.equal(withLive.adoptedCycleId, null);
    assert.equal(withLive.activeCycleId, 'cycle-3', 'the live cycle is numbered last');

    const ledger = loadLedger(fills);
    ledger.setCurrentCycleId(null);
    const result = ledger.recalculateCycles();
    assert.equal(result.activeCycleId, 'cycle-2');
    assert.equal(ledger.getCurrentCycleStartedAt(), null);
    assert.deepStrictEqual(ledger.getCurrentCycleFills().map(f => f.tradeId), ['x3']);
  });

  it('returns no realizedPnL/realizedAssetPnL from either recalculate result (#2603)', () => {
    const preview = loadLedger(fixture()).previewRecalculateCycles({ activeCycleId: 'cycle-2', activeCycleStartedAt: 4900 });
    const applied = loadLedger(fixture()).recalculateCycles();
    const plan = planCycleRecalculation({ fills: fixture(), liveCycleId: 'cycle-2', liveCycleStartedAt: 4900 });
    for (const result of [preview, applied, plan]) {
      assert.equal('realizedPnL' in result, false);
      assert.equal('realizedAssetPnL' in result, false);
    }
  });

  it('exports only its five public symbols', () => {
    const recalcModule = require('../src/ledger/fill-ledger-recalc');
    assert.deepStrictEqual(Object.keys(recalcModule).sort(), [
      'LEGACY_CONSUMPTION_KEY',
      'ORDER_LEVEL_FIELDS',
      'isCompletedCycle',
      'planCycleRecalculation',
      'planLegacyCycleLinks',
    ].sort());
  });
});

// Issue #2603: the Completed Cycles rows are priced by cycle pairing, like the
// header and Filled Orders, so body-owned cycles no longer read "0 buys, $0.00".
describe('Recalculate Completed Cycles rows (issue #2603)', () => {
  const { aggregateRegimeFills } = require('../shared/regime-fill-aggregates.mjs');
  const { registerEngineRecalculateHandler } = require('../src/engine/engine-recalculate-handler');
  const { fundKey, readBooleanFlag } = require('../src/shared-utils');

  const body = (bodyId, extra = {}) => ({ isBodyOwned: true, bodyId, bodyTier: 'small', ...extra });
  /**
   * Two body cycles, one core cycle, and a live cycle whose body has already
   * sold a little (an open cycle with its own realized pnl). Synthetic data.
   * - cycle-1: body-a, two buys then one TP with a designed holdback.
   * - cycle-2: body-b, one buy then one TP with a designed holdback.
   * - cycle-3: core buy then its TP, unannotated, priced from linked cost.
   * - cycle-4 (live): body-c sold 0.001 of 0.01 bought.
   * @returns {Array<Object>}
   */
  const bodyFixture = () => [
    fill('ba1', 'buy', 'o-ba1', 0.002, 100000, 1000, 'cycle-1', body('body-a', { sellOrderId: 'o-tp-a' })),
    fill('ba2', 'buy', 'o-ba2', 0.002, 99000, 1100, 'cycle-1', body('body-a', { sellOrderId: 'o-tp-a' })),
    fill('sa', 'sell', 'o-tp-a', 0.0035, 104000, 2000, 'cycle-1', body('body-a', { bodyPnl: 12.5, bodyHoldbackAsset: 0.0005, holdbackCostCharged: true })),
    fill('bb1', 'buy', 'o-bb1', 0.001, 98000, 3000, 'cycle-2', body('body-b', { sellOrderId: 'o-tp-b' })),
    fill('sb', 'sell', 'o-tp-b', 0.0009, 103000, 4000, 'cycle-2', body('body-b', { bodyPnl: 6, bodyHoldbackAsset: 0.0001, holdbackCostCharged: true })),
    fill('c1', 'buy', 'o-c1', 0.002, 90000, 5000, 'cycle-3', { sellOrderId: 'o-tp-c' }),
    fill('sc', 'sell', 'o-tp-c', 0.002, 95000, 6000, 'cycle-3'),
    fill('bd1', 'buy', 'o-bd1', 0.005, 97000, 7000, 'cycle-4', body('body-c', { sellOrderId: 'o-tp-d' })),
    fill('bd2', 'buy', 'o-bd2', 0.005, 96000, 7100, 'cycle-4', body('body-c')),
    fill('sd', 'sell', 'o-tp-d', 0.001, 101000, 8000, 'cycle-4', body('body-c', { bodyPnl: 3, bodyHoldbackAsset: 0 })),
  ];
  const LIVE = { activeCycleId: 'cycle-4', activeCycleStartedAt: 6900 };

  it('prices body-owned cycles from cycle pairing and ties every row to Filled Orders', () => {
    const ledger = loadLedger(bodyFixture());
    const preview = ledger.previewRecalculateCycles(LIVE);

    assert.deepStrictEqual(preview.cycleDetails, [
      { cycleId: 'cycle-1', buys: 2, sells: 1, pnl: 12.5, holdbackAsset: 0.0005 },
      { cycleId: 'cycle-2', buys: 1, sells: 1, pnl: 6, holdbackAsset: 0.0001 },
      { cycleId: 'cycle-3', buys: 1, sells: 1, pnl: 9.8, holdbackAsset: 0 },
    ]);

    // Each row equals the Filled Orders group for its cycle.
    const groups = new Map(aggregateRegimeFills(ledger.getAllFills()).fillCycleGroups.map(g => [g.cycleId, g]));
    for (const row of preview.cycleDetails) {
      const group = groups.get(row.cycleId);
      assert.ok(group, row.cycleId);
      assert.equal(row.buys, group.buyCount);
      assert.equal(row.sells, group.sellCount);
      assert.ok(Math.abs(row.pnl - group.totalPnl) < 0.005, `${row.cycleId} pnl`);
      assert.ok(Math.abs(row.holdbackAsset - group.totalHoldback) < 1e-8, `${row.cycleId} holdback`);
    }
  });

  it('completed rows plus the open cycle sum to the header', () => {
    const ledger = loadLedger(bodyFixture());
    const preview = ledger.previewRecalculateCycles(LIVE);
    const derived = ledger.getDerivedRealizedPnL();
    const open = aggregateRegimeFills(ledger.getAllFills()).fillCycleGroups.find(g => g.cycleId === 'cycle-4');

    assert.equal(preview.cycleDetails.some(d => d.cycleId === 'cycle-4'), false, 'the live cycle is not completed');
    assert.equal(open.totalPnl, 3);
    const rowsPnl = preview.cycleDetails.reduce((sum, d) => sum + d.pnl, 0) + open.totalPnl;
    const rowsHoldback = preview.cycleDetails.reduce((sum, d) => sum + d.holdbackAsset, 0) + open.totalHoldback;
    assert.ok(Math.abs(rowsPnl - derived.realizedPnL) < 0.005, `${rowsPnl} vs ${derived.realizedPnL}`);
    assert.ok(Math.abs(rowsHoldback - derived.realizedAssetPnL) < 1e-8);
  });

  it('prices an untracked foreign sell as zero in its row, like the header', () => {
    const fills = bodyFixture();
    fills.find(f => f.tradeId === 'sb').untrackedSell = true;
    const ledger = loadLedger(fills);
    const row = ledger.previewRecalculateCycles(LIVE).cycleDetails.find(d => d.cycleId === 'cycle-2');
    assert.deepStrictEqual(row, { cycleId: 'cycle-2', buys: 1, sells: 1, pnl: 0, holdbackAsset: 0 });
    assert.equal(ledger.getDerivedRealizedPnL().realizedPnL, 12.5 + 9.8 + 3);
  });

  const createHandler = ({ ledgerFor, engines = new Map(), state }) => {
    const calls = [];
    const handlers = new Map();
    registerEngineRecalculateHandler({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      regimeEngines: engines,
      resolvePair: (_exchange, pair) => pair,
      fundKey,
      readBooleanFlag,
      loadRegimeStateSafe: () => ({ state, error: null }),
      logger: () => ({ error: () => {} }),
      saveFundRegimeState: () => { calls.push('saveFundRegimeState'); },
      invalidateStandaloneLedger: () => {},
      getStandaloneLedger: ledgerFor,
      runStoppedFundWrite: async (_exchange, _pair, _action, write) => write(),
    });
    return { call: handlers.get('regime:recalculate'), calls };
  };
  const newState = () => ({
    position: { cyclesCompleted: 0, realizedPnL: 0, realizedAssetPnL: 0, cycleBuys: 0, ...LIVE, celestialState: { bodiesCompleted: 0 } },
    regime: { mode: 'HARVEST' },
  });

  it('prices the legacy auto-link a core buy will get, so preview and apply rows agree', () => {
    // lb2 carries no sellOrderId: apply's auto-link stamps it with the cycle's sell.
    const fills = [
      fill('lb1', 'buy', 'o-lb1', 1, 100, 1000, 'cycle-1', { sellOrderId: 'o-ls' }),
      fill('lb2', 'buy', 'o-lb2', 1, 200, 1100, 'cycle-1'),
      fill('ls', 'sell', 'o-ls', 1.5, 240, 2000, 'cycle-1'),
      fill('lb3', 'buy', 'o-lb3', 1, 150, 3000, 'cycle-2'),
    ];
    const ledger = loadLedger(fills);
    ledger.setCurrentCycleId('cycle-2', 2900);
    const preview = ledger.previewRecalculateCycles({ activeCycleId: 'cycle-2', activeCycleStartedAt: 2900 });
    const applied = ledger.recalculateCycles();

    assert.equal(preview.cycleDetails[0].buys, 2, 'the preview pairs the buy apply will link');
    assert.deepStrictEqual(applied.cycleDetails, preview.cycleDetails);
    const group = aggregateRegimeFills(ledger.getAllFills()).fillCycleGroups.find(g => g.cycleId === 'cycle-1');
    assert.equal(applied.cycleDetails[0].buys, group.buyCount);
    assert.ok(Math.abs(applied.cycleDetails[0].pnl - group.totalPnl) < 0.005);
    assert.ok(Math.abs(applied.cycleDetails[0].pnl - ledger.getDerivedRealizedPnL().realizedPnL) < 0.005);
  });

  it('a stopped preview shows the body rows and leaves saved state and ledger byte-identical', async () => {
    const { exchange, file } = seedLedgerFile(bodyFixture());
    const state = newState();
    const stateBefore = JSON.stringify(state);
    const fileBefore = fs.readFileSync(file);
    const { call, calls } = createHandler({ ledgerFor: () => openLedger(exchange), state });

    const result = await call({ apply: false }, 'coinbase', PAIR);

    assert.equal(result.success, true);
    assert.equal(result.applied, false);
    assert.deepStrictEqual(result.cycleDetails.map(d => [d.cycleId, d.buys, d.pnl]), [
      ['cycle-1', 2, 12.5], ['cycle-2', 1, 6], ['cycle-3', 1, 9.8],
    ]);
    assert.equal(result.changes.realizedPnL.after, 12.5 + 6 + 9.8 + 3);
    assert.deepStrictEqual(calls, [], 'no state save');
    assert.equal(JSON.stringify(state), stateBefore, 'saved state untouched');
    assert.ok(fs.readFileSync(file).equals(fileBefore), 'ledger file byte-identical');
  });

  it('a running-engine preview leaves the ledger byte-identical and apply shows the same rows', async () => {
    const { exchange, file } = seedLedgerFile(bodyFixture());
    const ledger = openLedger(exchange);
    const fileBefore = fs.readFileSync(file);
    const memoryBefore = JSON.stringify(ledger.getAllFills());
    const state = newState();
    const engine = {
      getStatus: () => ({ position: state.position }),
      getFillLedger: () => ledger,
      recalculateAndRefresh: () => { throw new Error('a preview must never apply'); },
    };
    const { call, calls } = createHandler({
      ledgerFor: () => { throw new Error('a running engine owns its ledger'); },
      engines: new Map([[fundKey('coinbase', PAIR), engine]]),
      state,
    });

    const preview = await call({ apply: false }, 'coinbase', PAIR);

    assert.deepStrictEqual(preview.cycleDetails.map(d => d.pnl), [12.5, 6, 9.8]);
    assert.deepStrictEqual(calls, []);
    assert.equal(JSON.stringify(ledger.getAllFills()), memoryBefore);
    assert.ok(fs.readFileSync(file).equals(fileBefore), 'ledger file byte-identical');

    // Apply on a stopped copy of the same ledger reports the very rows the preview showed.
    const stopped = createHandler({ ledgerFor: () => openLedger(exchange), state: newState() });
    const applied = await stopped.call({ apply: true }, 'coinbase', PAIR);
    assert.deepStrictEqual(applied.cycleDetails, preview.cycleDetails);
  });

  describe('preview header prices the legacy auto-link (issue #2650)', () => {
    // lb2 and lb4 carry no sellOrderId: apply's auto-link stamps them with their cycle's sell.
    const unlinkedFixture = () => [
      fill('lb1', 'buy', 'o-lb1', 1, 100, 1000, 'cycle-1', { sellOrderId: 'o-ls' }),
      fill('lb2', 'buy', 'o-lb2', 1, 200, 1100, 'cycle-1'),
      fill('ls', 'sell', 'o-ls', 1.5, 240, 2000, 'cycle-1'),
      fill('lb4', 'buy', 'o-lb4', 2, 50, 2500, 'cycle-2'),
      fill('ls2', 'sell', 'o-ls2', 2, 80, 2600, 'cycle-2'),
      fill('lb3', 'buy', 'o-lb3', 1, 150, 3000, 'cycle-3'),
    ];
    const LIVE_3 = { activeCycleId: 'cycle-3', activeCycleStartedAt: 2900 };

    it('the preview header equals the post-apply derived totals and the sum of the rows', () => {
      const ledger = loadLedger(unlinkedFixture());
      const before = ledger.getDerivedRealizedPnL();
      const fileSnapshot = JSON.stringify(ledger.getAllFills());
      const preview = ledger.previewRecalculateCycles(LIVE_3);

      assert.equal(JSON.stringify(ledger.getAllFills()), fileSnapshot, 'preview writes nothing');
      assert.notEqual(preview.plannedRealized.realizedPnL, before.realizedPnL, 'the link changes the header');
      const rowsPnl = preview.cycleDetails.reduce((sum, d) => sum + d.pnl, 0);
      assert.ok(Math.abs(rowsPnl - preview.plannedRealized.realizedPnL) < 0.005);

      ledger.setCurrentCycleId('cycle-3', 2900);
      ledger.recalculateCycles();
      const after = ledger.getDerivedRealizedPnL();
      assert.equal(preview.plannedRealized.realizedPnL, after.realizedPnL);
      assert.equal(preview.plannedRealized.realizedAssetPnL, after.realizedAssetPnL);
      assert.equal(typeof after.heldOpenAssetQty, 'number');
      assert.equal(preview.plannedRealized.heldOpenAssetQty, after.heldOpenAssetQty);
    });

    it('a stopped preview reports changes.realizedPnL.after equal to what apply then derives', async () => {
      const { exchange } = seedLedgerFile(unlinkedFixture());
      const preview = await createHandler({ ledgerFor: () => openLedger(exchange), state: newState() })
        .call({ apply: false }, 'coinbase', PAIR);
      const applied = await createHandler({ ledgerFor: () => openLedger(exchange), state: newState() })
        .call({ apply: true }, 'coinbase', PAIR);

      assert.equal(preview.changes.realizedPnL.after, applied.changes.realizedPnL.after);
      assert.equal(preview.changes.realizedAssetPnL.after, applied.changes.realizedAssetPnL.after);
      const rowsPnl = preview.cycleDetails.reduce((sum, d) => sum + d.pnl, 0);
      assert.ok(Math.abs(rowsPnl - preview.changes.realizedPnL.after) < 0.005);
    });
  });
});

describe('live cycle completion count (issue #3099)', () => {
  // Four 1.0 buys and three 0.99 sells: 74% of the cycle has sold, over the 0.5 completion ratio.
  const shapedCycle = (cycleId, start) => [
    fill(`${cycleId}-b1`, 'buy', `${cycleId}-ob1`, 1, 100, start + 1, cycleId),
    fill(`${cycleId}-b2`, 'buy', `${cycleId}-ob2`, 1, 100, start + 2, cycleId),
    fill(`${cycleId}-b3`, 'buy', `${cycleId}-ob3`, 1, 100, start + 3, cycleId),
    fill(`${cycleId}-b4`, 'buy', `${cycleId}-ob4`, 1, 100, start + 4, cycleId),
    fill(`${cycleId}-s1`, 'sell', `${cycleId}-os1`, 0.99, 102, start + 5, cycleId),
    fill(`${cycleId}-s2`, 'sell', `${cycleId}-os2`, 0.99, 102, start + 6, cycleId),
    fill(`${cycleId}-s3`, 'sell', `${cycleId}-os3`, 0.99, 102, start + 7, cycleId),
  ];

  it('does not count the live cycle as completed once half of it has sold', () => {
    const plan = planCycleRecalculation({ fills: shapedCycle('cycle-7', 1000), liveCycleId: 'cycle-7', liveCycleStartedAt: 1000 });
    assert.equal(plan.activeCycleId, 'cycle-7');
    assert.deepStrictEqual(plan.cycleDetails, []);
  });

  it('still counts a non-live cycle of the same shape as completed', () => {
    const plan = planCycleRecalculation({ fills: shapedCycle('cycle-7', 1000), liveCycleId: 'cycle-9', liveCycleStartedAt: 5000 });
    assert.ok(plan.cycleDetails.some(d => d.cycleId === 'cycle-7'));
  });
});

describe('deriveAttributedAnnotations pre-indexing and edge cases', () => {
  it('copies from the first non-attributed sibling per orderId and shallow-copies consumedBy', () => {
    const b1a = fill('b1a', 'buy', 'o-b1', 0.001, 90000, 1000, 'cycle-1', {
      isBodyOwned: true, bodyId: 'body-first', bodyTier: 'small', sellOrderId: 'o-s1', consumedBy: { 'o-s1': 0.001 },
    });
    const b1b = fill('b1b', 'buy', 'o-b1', 0.001, 90000, 1050, 'cycle-1', {
      isBodyOwned: true, bodyId: 'body-second', bodyTier: 'large', sellOrderId: 'o-s2', consumedBy: { 'o-s2': 0.002 },
    });
    const b1c = fill('b1c', 'buy', 'o-b1', 0.0005, 90000, 1100, null);
    const s1a = fill('s1a', 'sell', 'o-s1', 0.001, 95000, 2000, 'cycle-1', {
      isBodyOwned: true, bodyId: 'body-first', bodyTier: 'small', bodyPnl: 10,
    });
    const s1b = fill('s1b', 'sell', 'o-s1', 0.001, 95000, 2050, 'cycle-1', {
      isBodyOwned: true, bodyId: 'body-second', bodyTier: 'large', bodyPnl: 99,
    });
    const s1c = fill('s1c', 'sell', 'o-s1', 0.0005, 95000, 2100, null);

    const plan = planCycleRecalculation({
      fills: [b1a, b1b, b1c, s1a, s1b, s1c],
      liveCycleId: 'cycle-1',
      liveCycleStartedAt: 900,
    });

    const buyPatch = plan.patches.get(b1c);
    assert.deepStrictEqual(buyPatch, {
      isBodyOwned: true,
      bodyId: 'body-first',
      bodyTier: 'small',
      sellOrderId: 'o-s1',
      consumedBy: { 'o-s1': 0.001 },
    });
    assert.notEqual(buyPatch.consumedBy, b1a.consumedBy, 'consumedBy must be shallow-copied');
    assert.deepStrictEqual(plan.patches.get(s1c), {
      isBodyOwned: true,
      bodyId: 'body-first',
      bodyTier: 'small',
      bodyPnl: 10,
    });
  });

  it('Pass 2 sees Pass 1 buy patches when deriving ownership for sibling-less sells', () => {
    const b1 = fill('b1', 'buy', 'o-b1', 0.001, 90000, 1000, 'cycle-1', {
      isBodyOwned: true, bodyId: 'body-a', bodyTier: 'medium', isSatellite: true, sellOrderId: 'o-s1',
    });
    // Pre-linked to o-s1 but missing body ownership: only becomes body-owned in Pass 1.
    const b1Partial = fill('b1p', 'buy', 'o-b1', 0.001, 90000, 1100, null, { sellOrderId: 'o-s1' });
    const s1 = fill('s1', 'sell', 'o-s1', 0.0018, 95000, 2000, null);

    const plan = planCycleRecalculation({
      fills: [b1, b1Partial, s1],
      liveCycleId: 'cycle-1',
      liveCycleStartedAt: 900,
    });

    assert.deepStrictEqual(plan.patches.get(b1Partial), {
      isBodyOwned: true,
      bodyId: 'body-a',
      bodyTier: 'medium',
      isSatellite: true,
    });
    assert.deepStrictEqual(plan.patches.get(s1), {
      isBodyOwned: true,
      bodyId: 'body-a',
      bodyTier: 'medium',
      isSatellite: true,
    });
  });

  it('deduplicates buys linked via both sellOrderId and consumedBy and rejects mixed-body sells', () => {
    const b1 = fill('b1', 'buy', 'o-b1', 0.002, 90000, 1000, 'cycle-1', {
      isBodyOwned: true,
      bodyId: 'body-x',
      bodyTier: 'small',
      sellOrderId: 'o-s1',
      consumedBy: { 'o-s1': 0.001, 'o-s2': 0.0005, 'o-s3': 0.0005 },
    });
    const b2 = fill('b2', 'buy', 'o-b2', 0.001, 91000, 1100, 'cycle-1', {
      isBodyOwned: true,
      bodyId: 'body-y',
      bodyTier: 'small',
      sellOrderId: 'o-s3',
    });
    const s1 = fill('s1', 'sell', 'o-s1', 0.001, 95000, 2000, null);
    const s2 = fill('s2', 'sell', 'o-s2', 0.0005, 95000, 2100, null);
    const s3 = fill('s3', 'sell', 'o-s3', 0.0015, 95000, 2200, null);

    const plan = planCycleRecalculation({
      fills: [b1, b2, s1, s2, s3],
      liveCycleId: 'cycle-1',
      liveCycleStartedAt: 900,
    });

    assert.deepStrictEqual(plan.patches.get(s1), { isBodyOwned: true, bodyId: 'body-x', bodyTier: 'small' });
    assert.deepStrictEqual(plan.patches.get(s2), { isBodyOwned: true, bodyId: 'body-x', bodyTier: 'small' });
    assert.equal(plan.patches.has(s3), false, 'sell linked from multiple bodies must not be patched');
  });

  it('produces exact patches on a large 2,000-fill cycle with persisted attributed buys and sells', () => {
    /** @type {Array<import('../src/types').Fill>} */
    const fills = [];
    /** @type {Array<{fill: import('../src/types').Fill, sibling: import('../src/types').Fill, bodyId: string, sellOrderId: string}>} */
    const expectedBuys = [];
    /** @type {Array<{fill: import('../src/types').Fill, bodyId: string}>} */
    const expectedSells = [];

    let ts = 1000;
    for (let i = 0; i < 1000; i++) {
      const bodyId = `body-${i % 5}`;
      const sellOrderId = `o-s-${i}`;
      const baseBuy = fill(`b-${i}`, 'buy', `o-b-${i}`, 0.001, 90000, ts++, 'cycle-1', {
        isBodyOwned: true,
        bodyId,
        bodyTier: 'small',
        sellOrderId,
        consumedBy: { [sellOrderId]: 0.001 },
      });
      fills.push(baseBuy);
      if (i % 2 === 0) {
        const attrBuy = fill(`b-attr-${i}`, 'buy', `o-b-${i}`, 0.0005, 90000, ts++, 'cycle-1', {
          cycleAttribution: 'order',
        });
        fills.push(attrBuy);
        expectedBuys.push({ fill: attrBuy, sibling: baseBuy, bodyId, sellOrderId });
      } else {
        const attrSell = fill(`s-attr-${i}`, 'sell', sellOrderId, 0.0009, 95000, ts++, 'cycle-1', {
          cycleAttribution: 'link',
        });
        fills.push(attrSell);
        expectedSells.push({ fill: attrSell, bodyId });
      }
    }

    const before = JSON.stringify(fills);
    const plan = planCycleRecalculation({ fills, liveCycleId: 'cycle-1', liveCycleStartedAt: 500 });

    assert.equal(JSON.stringify(fills), before, 'input fills must not be mutated');
    assert.equal(plan.patches.size, 1000);
    for (const { fill: attrBuy, sibling, bodyId, sellOrderId } of expectedBuys) {
      const patch = plan.patches.get(attrBuy);
      assert.deepStrictEqual(patch, {
        isBodyOwned: true,
        bodyId,
        bodyTier: 'small',
        sellOrderId,
        consumedBy: { [sellOrderId]: 0.001 },
      });
      assert.notEqual(patch.consumedBy, sibling.consumedBy);
    }
    for (const { fill: attrSell, bodyId } of expectedSells) {
      assert.deepStrictEqual(plan.patches.get(attrSell), {
        isBodyOwned: true,
        bodyId,
        bodyTier: 'small',
      });
    }
  });
});

