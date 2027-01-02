// @ts-check
const hierarchy = require('../src/regime/celestial-hierarchy');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');
//
// Characterization tests for repairHistoricalFillAnnotations (issue #1230).
// Exercises the boot-time repair at the exported boundary with a real fill ledger.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-repair-hist-annot-test');

const { repairHistoricalFillAnnotations } = require('../src/regime/regime-fill-annotations');
const { createFillLedger } = require('../src/ledger/fill-ledger');
const { createOrphanGate } = require('../src/storage/orphan-gate');
const celestialHierarchy = require('../src/regime/celestial-hierarchy');

// Each test gets its own pair: persist() writes the ledger to disk and a new
// createFillLedger on the same pair would reload it.
const PAIRS = [];
after(() => {
  isolatedData.cleanup();
});

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (h) => new Date(T0 + h * 3600_000).toISOString();

const makeLedger = () => {
  const pair = `__test1230_${PAIRS.length}__`;
  PAIRS.push(pair);
  const ledger = createFillLedger('coinbase', pair, pair);
  ledger.setCurrentCycleId('cycle-1', T0);
  // Counts real disk writes, including internal persist() calls the ledger makes
  // through its closure (a spy on ledger.persist would miss those).
  const baseline = ledger._test.getWriteCount();
  return { ledger, reloadLedger: () => createFillLedger('coinbase', pair, pair), persistCount: () => ledger._test.getWriteCount() - baseline };
};

const run = (ledger, positionState, logs = [], extraDeps = {}) => repairHistoricalFillAnnotations({
  fillLedger: ledger,
  positionState,
  config: REGIME_DEFAULTS,
  logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  baseCurrency: 'BTC',
  priceIncrement: 0.01,
  exchange: 'coinbase',
  celestialHierarchy: { ...hierarchy, findMergeTarget: () => null },
  calculateDynamicTpPercent: () => 1,
  roundPrice: (p) => p,
  roundAsset: (q) => Math.round(q * 1e8) / 1e8,
  fmtPrice: String,
  ...extraDeps,
});

const byTrade = (ledger, tradeId) => ledger.getAllFills().find(f => f.tradeId === tradeId);

describe('repairHistoricalFillAnnotations', () => {
  it('stamps body ownership on buy rows listed in sourceOrderIds / buyOrders', () => {
    const { ledger, persistCount } = makeLedger();
    ledger.ingestFill({ tradeId: 'a-src', orderId: 'a-src-buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'a-bo', orderId: 'a-bo-buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'a-mig', orderId: 'core-migration', side: 'buy', price: '50000', size: '0.01', tradeTime: at(3) }, null, { skipPersist: true });
    const positionState = {
      activeTpOrderId: null,
      celestialBodies: [{
        id: 'body-1', tier: 'moon', tpOrderId: 'tp-1',
        sourceOrderIds: ['a-src-buy'],
        buyOrders: [{ orderId: 'a-src-buy' }, { orderId: 'a-bo-buy' }, { orderId: 'core-migration' }],
      }],
    };
    run(ledger, positionState);

    for (const id of ['a-src', 'a-bo']) {
      const f = byTrade(ledger, id);
      assert.equal(f.isBodyOwned, true, id);
      assert.equal(f.bodyId, 'body-1', id);
      assert.equal(f.bodyTier, 'moon', id);
      assert.equal(f.sellOrderId, 'tp-1', id);
    }
    assert.ok(!byTrade(ledger, 'a-mig').bodyId, 'core-migration buyOrders entry is skipped');
    assert.equal(persistCount(), 1);
  });

  it('pairs an unannotated body sell with the size-matching earlier buy', () => {
    const { ledger, persistCount } = makeLedger();
    ledger.ingestFill({ tradeId: 'b-buy', orderId: 'b-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'b-sell', orderId: 'b-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'b-buy2', orderId: 'b-buy2-o', side: 'buy', price: '50000', size: '0.0105', tradeTime: at(3) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'b-sell2', orderId: 'b-sell2-o', side: 'sell', price: '40000', size: '0.0105', tradeTime: at(4) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    const sell = byTrade(ledger, 'b-sell');
    const buy = byTrade(ledger, 'b-buy');
    assert.equal(sell.isBodyOwned, true);
    assert.ok(sell.bodyPnl > 0);
    assert.equal(sell.bodyHoldbackAsset, 0);
    assert.equal(sell.bodyBtcQty, 0.01);
    assert.equal(sell.bodyAvgPrice, 50000);
    assert.equal(buy.sellOrderId, 'b-sell-o');

    // Losing match is no pairing (#1398): the sell stays unannotated, so the
    // fill path can still flag it untrackedSell, and the buy stays unclosed.
    const losing = byTrade(ledger, 'b-sell2');
    assert.equal(losing.isBodyOwned, undefined);
    assert.equal(losing.bodyPnl, undefined);
    assert.equal(byTrade(ledger, 'b-buy2').sellOrderId, undefined);
    // The buy's sellOrderId link persists; nothing is left dirty for the final flush.
    assert.equal(persistCount(), 1);
  });

  it('leaves orphan-gated sell rows and their matching buy unannotated', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'gate-buy', orderId: 'gate-buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    for (const [index, time] of [2, 3].entries()) {
      ledger.ingestFill({ tradeId: `gate-sell-${index}`, orderId: 'gate-sell', side: 'sell', price: '60000', size: '0.005', tradeTime: at(time) }, null, { skipPersist: true });
    }
    run(ledger, {
      celestialBodies: [],
      activeTpOrderId: null,
      orphanGate: { orders: { 'gate-sell': { matchedBodyIds: [], maxExecuted: 0.01 } } },
    });

    for (const id of ['gate-sell-0', 'gate-sell-1', 'gate-buy']) {
      const fill = byTrade(ledger, id);
      assert.equal(fill.isBodyOwned, undefined, id);
      assert.equal(fill.bodyPnl, undefined, id);
      assert.equal(fill.bodyHoldbackAsset, undefined, id);
      assert.equal(fill.sellOrderId, undefined, id);
    }
  });

  it('does not merge an orphan buy into a body held by the orphan gate', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'orphan-buy', orderId: 'orphan-buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    const body = celestialHierarchy.createNewBody({ assetQty: 0.01, costBasis: 500, avgPrice: 50000 }, 'body-buy');
    Object.assign(body, { createdAt: T0, tpPrice: 50500, tpOrderId: 'body-tp' });
    const positionState = {
      celestialBodies: [body],
      activeTpOrderId: null,
      orphanGate: { orders: { 'stray-sell': { matchedBodyIds: [body.id], maxExecuted: 0.005 } } },
    };
    const orphanGate = createOrphanGate({
      positionState, logger: { info() {}, warn() {} }, exchange: 'coinbase', productId: 'BTC-USDC', baseCurrency: 'BTC',
    });

    run(ledger, positionState, [], { celestialHierarchy, orphanGate });

    assert.equal(body.assetQty, 0.01);
    assert.equal(body.costBasis, 500);
    assert.deepEqual(body.sourceOrderIds, ['body-buy']);
    assert.equal(byTrade(ledger, 'orphan-buy').bodyId, undefined);
  });

  it('persists orphan-buy ownership when the receiving body has no TP', () => {
    const { ledger, reloadLedger, persistCount } = makeLedger();
    ledger.ingestFill({ tradeId: 'orphan-buy', orderId: 'orphan-buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    const body = celestialHierarchy.createNewBody({ assetQty: 0.01, costBasis: 500, avgPrice: 50000 }, 'body-buy');
    Object.assign(body, { createdAt: T0, tpPrice: 50500, tpOrderId: null });

    run(ledger, { celestialBodies: [body], activeTpOrderId: null }, [], { celestialHierarchy });

    assert.equal(body.assetQty, 0.02);
    assert.equal(persistCount(), 1);
    const reloaded = byTrade(reloadLedger(), 'orphan-buy');
    assert.equal(reloaded.isBodyOwned, true);
    assert.equal(reloaded.bodyId, body.id);
    assert.equal(reloaded.bodyTier, body.tier);
    assert.equal(reloaded.sellOrderId, undefined);
  });

  describe('purchase records of a recovered orphan buy', () => {
    const HOUR = 3600_000;
    /** Ledger rows of one $500 buy each, with a $0.50 fee, filled `hour` hours after T0. */
    const ingestBuy = (ledger, tradeId, orderId, hour) => ledger.ingestFill({
      tradeId, orderId, side: 'buy', price: '50000', size: '0.01', totalCommission: '0.5', rebate: '0', tradeTime: at(hour),
    }, null, { skipPersist: true });
    const makeBody = () => Object.assign(
      celestialHierarchy.createNewBody({ assetQty: 0.01, costBasis: 500, avgPrice: 50000 }, 'body-buy'),
      { createdAt: T0, tpPrice: 50500, tpOrderId: null },
    );
    const recordsOf = ({ minimumBuy, celestialBodies }) => structuredClone({
      minimumBuy, filledAt: celestialBodies.flatMap((body) => (body.buyOrders ?? []).slice(1).map((buy) => buy.filledAt)),
    });

    it('adds only the part of a partly booked order that no body booked, once', () => {
      const { ledger } = makeLedger();
      // The first part was booked and recorded; its body has sold and is gone.
      ingestBuy(ledger, 'part-1', 'partly', 1);
      ledger.annotateFillsByOrderId('partly', { isBodyOwned: true, bodyId: 'body-gone' });
      ingestBuy(ledger, 'part-2', 'partly', 2);
      const positionState = {
        celestialBodies: [makeBody()],
        minimumBuy: { startedAt: T0, boughtUsdc: 500.5, lastBuyAt: T0 + HOUR },
      };
      const repaired = {
        minimumBuy: { startedAt: T0, boughtUsdc: 1001, lastBuyAt: T0 + 2 * HOUR },
        filledAt: [T0 + 2 * HOUR],
      };

      run(ledger, positionState, [], { celestialHierarchy });
      assert.equal(positionState.celestialBodies[0].costBasis, 1000.5);
      assert.deepEqual(recordsOf(positionState), repaired);
      run(ledger, positionState, [], { celestialHierarchy });
      assert.equal(positionState.celestialBodies[0].costBasis, 1000.5);
      assert.deepEqual(recordsOf(positionState), repaired, 'a second repair adds nothing');
    });

    it('keeps a buy filled before the window started out of the window, dated by its fill', () => {
      const { ledger } = makeLedger();
      ingestBuy(ledger, 'early', 'early', 1);
      const minimumBuy = { startedAt: T0 + 3 * HOUR, boughtUsdc: 0, lastBuyAt: null };
      const positionState = { celestialBodies: [makeBody()], minimumBuy: { ...minimumBuy } };
      run(ledger, positionState, [], { celestialHierarchy });
      assert.deepEqual(recordsOf(positionState), { minimumBuy, filledAt: [T0 + HOUR] });
    });

    it('does not count an orphan buy that no body could take', () => {
      const { ledger } = makeLedger();
      ingestBuy(ledger, 'homeless', 'homeless', 1);
      const minimumBuy = { startedAt: T0, boughtUsdc: 0, lastBuyAt: null };
      const positionState = { celestialBodies: [], minimumBuy: { ...minimumBuy } };
      run(ledger, positionState, [], { celestialHierarchy });
      assert.equal(byTrade(ledger, 'homeless').bodyId, undefined);
      assert.deepEqual(recordsOf(positionState), { minimumBuy, filledAt: [] });
    });
  });

  it('does not re-book a foreign (untrackedSell) sell as a body sell or close the matching buy', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'u-buy', orderId: 'u-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'u-sell', orderId: 'u-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('u-sell-o', { untrackedSell: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    const sell = byTrade(ledger, 'u-sell');
    assert.equal(sell.isBodyOwned, undefined);
    assert.equal(sell.bodyPnl, undefined);
    assert.equal(sell.bodyHoldbackAsset, undefined);
    assert.equal(byTrade(ledger, 'u-buy').sellOrderId, undefined);
    assert.equal(byTrade(ledger, 'u-buy').isBodyOwned, undefined);
  });

  it('keeps a foreign sell excluded when a late row of the order carries no untrackedSell flag', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'l-buy', orderId: 'l-buy-o', side: 'buy', price: '50000', size: '0.005', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'l-sell-a', orderId: 'l-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('l-sell-o', { untrackedSell: true });
    // Ingested after the flag was written: belongs to the same foreign order.
    ledger.ingestFill({ tradeId: 'l-sell-b', orderId: 'l-sell-o', side: 'sell', price: '60000', size: '0.005', tradeTime: at(2.1) }, null, { skipPersist: true });
    assert.equal(byTrade(ledger, 'l-sell-b').untrackedSell, undefined, 'precondition: late row is unflagged');
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    for (const id of ['l-sell-a', 'l-sell-b']) {
      assert.equal(byTrade(ledger, id).isBodyOwned, undefined, id);
      assert.equal(byTrade(ledger, id).bodyPnl, undefined, id);
    }
    assert.equal(byTrade(ledger, 'l-buy').sellOrderId, undefined);
  });

  it('does not overwrite the per-order bodyPnl of an annotated body sell when a late row is unannotated', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'p-buy', orderId: 'p-buy-o', side: 'buy', price: '50000', size: '0.005', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'p-sell-a', orderId: 'p-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('p-sell-o', { isBodyOwned: true, bodyPnl: 123, bodyHoldbackAsset: 0.001, bodyCostBasis: 400 });
    ledger.ingestFill({ tradeId: 'p-sell-b', orderId: 'p-sell-o', side: 'sell', price: '60000', size: '0.005', tradeTime: at(2.1) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 'p-sell-a').bodyPnl, 123);
    assert.equal(byTrade(ledger, 'p-sell-a').bodyHoldbackAsset, 0.001);
    assert.equal(byTrade(ledger, 'p-sell-b').bodyPnl, undefined, 'late row is not re-annotated on its own');
    assert.equal(byTrade(ledger, 'p-buy').sellOrderId, undefined);
  });

  for (const annotation of [{ isBodyOwned: true, bodyPnl: -1 }, { isSatellite: true, satellitePnl: -1 }]) {
    it(`preserves a historical loss recorded as ${annotation.isBodyOwned ? 'body' : 'satellite'} P&L`, () => {
      const { ledger } = makeLedger();
      ledger.ingestFill({ tradeId: 'buy', orderId: 'buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
      ledger.ingestFill({ tradeId: 'sell', orderId: 'sell', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
      ledger.annotateFillsByOrderId('sell', annotation);
      const before = { ...byTrade(ledger, 'sell') };

      run(ledger, { celestialBodies: [], activeTpOrderId: null });

      assert.deepEqual(byTrade(ledger, 'sell'), before);
      assert.equal(byTrade(ledger, 'buy').sellOrderId, undefined);
    });
  }

  for (const linked of [false, true]) {
    it(`reconstructs missing negative P&L from ${linked ? 'a linked buy' : 'a size match for a body-owned sell'}`, () => {
      const { ledger } = makeLedger();
      ledger.ingestFill({ tradeId: 'buy', orderId: 'buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
      ledger.ingestFill({ tradeId: 'sell', orderId: 'sell', side: 'sell', price: '40000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
      if (linked) ledger.annotateFillsByOrderId('buy', { sellOrderId: 'sell' });
      else ledger.annotateFillsByOrderId('sell', { isBodyOwned: true });

      run(ledger, { celestialBodies: [], activeTpOrderId: null });

      assert.equal(byTrade(ledger, 'sell').bodyPnl, -100);
      assert.equal(byTrade(ledger, 'buy').sellOrderId, 'sell');
    });
  }

  it('skips a sell with bodyBookedSize and no P&L', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'booked-buy', orderId: 'booked-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'booked-sell', orderId: 'booked-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('booked-sell-o', {
      isBodyOwned: true,
      bodyBookedSize: 0.01,
      bodyCostBasis: 601,
      bodyBtcQty: 0.012,
      bodyHoldbackAsset: 0,
    });
    const before = { ...byTrade(ledger, 'booked-sell') };

    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.deepEqual(byTrade(ledger, 'booked-sell'), before);
  });

  it('skips a sell with bodyBooked and no P&L', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'booked-flag-buy', orderId: 'booked-flag-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'booked-flag-sell', orderId: 'booked-flag-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('booked-flag-sell-o', {
      isBodyOwned: true,
      bodyBooked: true,
      bodyCostBasis: 601,
      bodyBtcQty: 0.012,
      bodyHoldbackAsset: 0,
    });
    const before = { ...byTrade(ledger, 'booked-flag-sell') };

    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.deepEqual(byTrade(ledger, 'booked-flag-sell'), before);
  });

  it('charges the whole cost of multiple stamped buys with substantial holdback ahead of a closer unlinked buy', () => {
    const { ledger } = makeLedger();
    for (const id of ['first', 'second', 'unlinked']) {
      ledger.ingestFill({ tradeId: id, orderId: id, side: 'buy', price: '100', size: '1', tradeTime: at(1) }, null, { skipPersist: true });
      if (id !== 'unlinked') ledger.annotateFillsByOrderId(id, { sellOrderId: 'tp' });
    }
    ledger.ingestFill({ tradeId: 'sale', orderId: 'tp', side: 'sell', price: '120', size: '1.8', tradeTime: at(2) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });
    const sale = byTrade(ledger, 'sale');
    assert.equal(sale.bodyCostBasis, 200);
    assert.equal(sale.bodyPnl, 16);
    assert.equal(sale.holdbackCostCharged, true);
    assert.equal(sale.bodyHoldbackAsset, 0.2);
    assert.equal(byTrade(ledger, 'unlinked').sellOrderId, undefined);
  });

  it('recognizes an unstamped TP at its modeled size with more than 1% holdback', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'buy', orderId: 'buy', side: 'buy', price: '80', size: '1', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'sell', orderId: 'sell', side: 'sell', price: '100', size: '0.9', tradeTime: at(2) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });
    assert.equal(byTrade(ledger, 'sell').bodyCostBasis, 80);
    assert.equal(byTrade(ledger, 'sell').bodyHoldbackAsset, 0.1);
  });

  it('retains the tight size tolerance for buys that do not match modeled holdback',  () => {
    const { ledger } = makeLedger();
    // sell 0.01 BTC: 0.0102 is +2% and 0.0098 is -2% (both outside); 0.00995 / 0.01005 are inside.
    const cases = [
      { id: 'n-hi', buySize: '0.0102', paired: false },
      { id: 'n-lo', buySize: '0.0098', paired: false },
      { id: 'n-in-hi', buySize: '0.01005', paired: true },
      // In band but smaller than the sell (negative holdback): rejected, left unannotated (#1398).
      { id: 'n-in-lo', buySize: '0.00995', paired: false },
    ];
    cases.forEach(({ id, buySize }, i) => {
      ledger.ingestFill({ tradeId: `${id}-buy`, orderId: `${id}-buy-o`, side: 'buy', price: '50000', size: buySize, tradeTime: at(10 * i + 1) }, null, { skipPersist: true });
      ledger.ingestFill({ tradeId: `${id}-sell`, orderId: `${id}-sell-o`, side: 'sell', price: '60000', size: '0.01', tradeTime: at(10 * i + 2) }, null, { skipPersist: true });
    });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    for (const { id, paired } of cases) {
      const sell = byTrade(ledger, `${id}-sell`);
      const buy = byTrade(ledger, `${id}-buy`);
      if (paired) {
        assert.equal(sell.isBodyOwned, true, `${id}: sell is booked`);
        assert.equal(buy.sellOrderId, `${id}-sell-o`, `${id}: buy is closed by its sell`);
      } else {
        assert.equal(sell.isBodyOwned, undefined, `${id}: unpaired sell stays unannotated`);
        assert.equal(sell.bodyPnl, undefined, id);
        assert.equal(buy.sellOrderId, undefined, `${id}: out-of-band buy is not closed`);
      }
    }
  });

  it('never pairs a sell with a buy that happened after it', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'e-sell', orderId: 'e-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'e-buy', orderId: 'e-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 'e-sell').isBodyOwned, undefined);
    assert.equal(byTrade(ledger, 'e-sell').bodyPnl, undefined);
    assert.equal(byTrade(ledger, 'e-buy').sellOrderId, undefined);
    assert.equal(byTrade(ledger, 'e-buy').isBodyOwned, undefined);
  });

  it('does not re-book a timestamp-folded (timeframe) sell as a body sell', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 't-buy', orderId: 't-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 't-sell', orderId: 't-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    byTrade(ledger, 't-sell').cycleAttribution = 'timeframe';
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 't-sell').bodyPnl, undefined);
    assert.equal(byTrade(ledger, 't-buy').sellOrderId, undefined);
  });

  it('matches a multi-row sell order once, as a single aggregated sell', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'm-buy1', orderId: 'm-buy1-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'm-buy2', orderId: 'm-buy2-o', side: 'buy', price: '50000', size: '0.005', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'm-sell-a', orderId: 'm-sell-o', side: 'sell', price: '60000', size: '0.005', tradeTime: at(3) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'm-sell-b', orderId: 'm-sell-o', side: 'sell', price: '60000', size: '0.005', tradeTime: at(3.1) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    // The two 0.005 rows aggregate to 0.01 and pair with the 0.01 buy only;
    // per-row matching would have consumed m-buy2 as well.
    assert.equal(byTrade(ledger, 'm-buy1').sellOrderId, 'm-sell-o');
    assert.equal(byTrade(ledger, 'm-buy2').sellOrderId, undefined);
    assert.equal(byTrade(ledger, 'm-sell-a').bodyPnl, byTrade(ledger, 'm-sell-b').bodyPnl);
    assert.ok(byTrade(ledger, 'm-sell-a').bodyPnl > 0);
    assert.equal(byTrade(ledger, 'm-sell-a').bodyBtcQty, 0.01);
  });

  it('matches interleaved multi-row sell orders chronologically by their aggregate timestamp', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'i-buy1', orderId: 'i-buy1-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'i-buy2', orderId: 'i-buy2-o', side: 'buy', price: '51000', size: '0.01', tradeTime: at(3.5) }, null, { skipPersist: true });
    // Order X starts first but completes last (aggregate timestamp t5); order Y completes at t4.
    ledger.ingestFill({ tradeId: 'i-x1', orderId: 'i-x-o', side: 'sell', price: '60000', size: '0.005', tradeTime: at(3) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'i-y1', orderId: 'i-y-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(4) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'i-x2', orderId: 'i-x-o', side: 'sell', price: '60000', size: '0.005', tradeTime: at(5) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 'i-buy2').sellOrderId, 'i-y-o', 'the earlier-completing sell claims the nearest earlier buy');
    assert.equal(byTrade(ledger, 'i-buy1').sellOrderId, 'i-x-o');
  });

  // Issue #1398: rows of a still-resting body TP recovered at boot are owed
  // their real booking; a guessed pairing would book them against a rung.
  it('leaves a live body TP\'s recovered partial unannotated even when a rung matches its size', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'lt-rung1', orderId: 'lt-rung1-o', side: 'buy', price: '50000', size: '0.005', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'lt-rung2', orderId: 'lt-rung2-o', side: 'buy', price: '49000', size: '0.005', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'lt-p1', orderId: 'lt-tp', side: 'sell', price: '60000', size: '0.005', tradeTime: at(3) }, null, { skipPersist: true });
    const positionState = {
      activeTpOrderId: null,
      celestialBodies: [{
        id: 'body-live', tier: 'moon', tpOrderId: 'lt-tp',
        sourceOrderIds: ['lt-rung1-o', 'lt-rung2-o'],
        buyOrders: [{ orderId: 'lt-rung1-o' }, { orderId: 'lt-rung2-o' }],
      }],
    };
    run(ledger, positionState);

    const partial = byTrade(ledger, 'lt-p1');
    assert.equal(partial.isBodyOwned, undefined);
    assert.equal(partial.bodyPnl, undefined);
    assert.equal(partial.bodyHoldbackAsset, undefined);
    assert.equal(ledger.getSellBooking('lt-tp'), null);
    // Step 1 still links the rungs to the live TP; nothing else touches them.
    for (const id of ['lt-rung1', 'lt-rung2']) {
      assert.equal(byTrade(ledger, id).sellOrderId, 'lt-tp', id);
      assert.equal(byTrade(ledger, id).consumedBy, undefined, id);
    }
  });

  it('skips sells of a merge-snapshot TP passed in by the caller', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'ms-buy', orderId: 'ms-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'ms-sell', orderId: 'ms-tp', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null }, [], { mergeSnapshotTpOrderIds: ['ms-tp'] });

    assert.equal(byTrade(ledger, 'ms-sell').bodyPnl, undefined);
    assert.equal(byTrade(ledger, 'ms-sell').isBodyOwned, undefined);
    assert.equal(byTrade(ledger, 'ms-buy').sellOrderId, undefined);
  });

  it('never re-pairs a buy that carries a consumption record', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'cb-buy', orderId: 'cb-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('cb-buy-o', { isBodyOwned: true, bodyId: 'body-dead', sellOrderId: 'cb-old-sell' });
    ledger.recordBuyConsumption('cb-buy-o', 'cb-old-sell', 0.01);
    ledger.ingestFill({ tradeId: 'cb-sell', orderId: 'cb-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 'cb-sell').bodyPnl, undefined);
    assert.equal(byTrade(ledger, 'cb-sell').isBodyOwned, undefined);
    assert.equal(byTrade(ledger, 'cb-buy').sellOrderId, 'cb-old-sell');
    assert.deepEqual(byTrade(ledger, 'cb-buy').consumedBy, { 'cb-old-sell': 0.01 });
  });

  it('never pairs a buy a live body owns by bodyId', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'lb-buy', orderId: 'lb-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('lb-buy-o', { isBodyOwned: true, bodyId: 'body-live' });
    ledger.ingestFill({ tradeId: 'lb-sell', orderId: 'lb-sell-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    run(ledger, { activeTpOrderId: null, celestialBodies: [{ id: 'body-live', tier: 'moon', tpOrderId: null, sourceOrderIds: [], buyOrders: [] }] });

    assert.equal(byTrade(ledger, 'lb-sell').bodyPnl, undefined);
    assert.equal(byTrade(ledger, 'lb-buy').sellOrderId, undefined);
  });

  it('keeps a buy whose pairing was rejected available for a later valid sell', () => {
    const { ledger } = makeLedger();
    ledger.ingestFill({ tradeId: 'rj-buy', orderId: 'rj-buy-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    // Losing size-match first, then the real TP.
    ledger.ingestFill({ tradeId: 'rj-loss', orderId: 'rj-loss-o', side: 'sell', price: '40000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'rj-tp', orderId: 'rj-tp-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(3) }, null, { skipPersist: true });
    const logs = [];
    run(ledger, { celestialBodies: [], activeTpOrderId: null }, logs);

    assert.equal(byTrade(ledger, 'rj-loss').isBodyOwned, undefined);
    assert.ok(byTrade(ledger, 'rj-tp').bodyPnl > 0);
    assert.equal(byTrade(ledger, 'rj-buy').sellOrderId, 'rj-tp-o');
    assert.equal(logs.filter(m => m.includes('unannotated')).length, 1, 'rejections are summarized in one line');
  });

  it('moves -recovered- cycle fills inside the current cycle range only', () => {
    const { ledger, persistCount } = makeLedger();
    ledger.ingestFill({ tradeId: 'c-live', orderId: 'c-live-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(5) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'c-in', orderId: 'c-in-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(6) }, null, { cycleId: 'old-recovered-1', skipPersist: true });
    ledger.ingestFill({ tradeId: 'c-out', orderId: 'c-out-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { cycleId: 'old-recovered-2', skipPersist: true });
    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 'c-in').cycleId, 'cycle-1');
    assert.equal(byTrade(ledger, 'c-out').cycleId, 'old-recovered-2');
    assert.equal(persistCount(), 1);
  });

  it('does nothing without a current cycle', () => {
    const { ledger } = makeLedger();
    ledger.setCurrentCycleId(null);
    const before = ledger._test.getWriteCount();
    run(ledger, { celestialBodies: [], activeTpOrderId: null });
    assert.equal(ledger._test.getWriteCount() - before, 0);
  });

  it('defaults annotateFillsByOrderId(s) to immediate persist on sellOrderId and defers only with skipPersist', () => {
    const { ledger, reloadLedger, persistCount } = makeLedger();
    ledger.ingestFill({ tradeId: 'sp-1', orderId: 'sp-o1', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'sp-2', orderId: 'sp-o2', side: 'buy', price: '50000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.persist();
    const afterBaseline = persistCount();

    // Deferred with skipPersist: no disk write yet, but in-memory row is updated and dirty.
    ledger.annotateFillsByOrderId('sp-o1', { isBodyOwned: true, sellOrderId: 'tp-deferred' }, { skipPersist: true });
    assert.equal(persistCount(), afterBaseline, 'skipPersist defers synchronous persist on sellOrderId');
    assert.equal(byTrade(ledger, 'sp-1').sellOrderId, 'tp-deferred');
    assert.equal(byTrade(reloadLedger(), 'sp-1').sellOrderId, undefined, 'deferred annotation not yet on disk');

    // Manual persist flushes the dirty state.
    ledger.persist();
    assert.equal(persistCount(), afterBaseline + 1);
    assert.equal(byTrade(reloadLedger(), 'sp-1').sellOrderId, 'tp-deferred');

    // Default (no skipPersist) persists immediately when sellOrderId is set.
    ledger.annotateFillsByOrderIds(['sp-o2'], { isBodyOwned: true, sellOrderId: 'tp-immediate' });
    assert.equal(persistCount(), afterBaseline + 2, 'default annotateFillsByOrderIds persists immediately on sellOrderId');
    assert.equal(byTrade(reloadLedger(), 'sp-2').sellOrderId, 'tp-immediate');
  });

  it('performs one synchronous persist for a large multi-order repair pass and zero on steady-state restart', () => {
    const { ledger, reloadLedger, persistCount } = makeLedger();
    const bodyOrderIds = [];
    for (let i = 0; i < 20; i++) {
      const oid = `batch-body-buy-${i}`;
      bodyOrderIds.push(oid);
      ledger.ingestFill({ tradeId: `bb-${i}`, orderId: oid, side: 'buy', price: '50000', size: '0.01', tradeTime: at(1 + i * 0.01) }, null, { skipPersist: true });
    }
    for (let i = 0; i < 15; i++) {
      ledger.ingestFill({ tradeId: `pb-${i}`, orderId: `pair-buy-${i}`, side: 'buy', price: '50000', size: '0.02', tradeTime: at(2 + i * 0.1) }, null, { skipPersist: true });
      ledger.ingestFill({ tradeId: `ps-${i}`, orderId: `pair-sell-${i}`, side: 'sell', price: '55000', size: '0.02', tradeTime: at(2.05 + i * 0.1) }, null, { skipPersist: true });
    }
    // Include a rejected losing sell that stays unannotated on steady-state restarts.
    ledger.ingestFill({ tradeId: 'rej-b', orderId: 'rej-b-o', side: 'buy', price: '60000', size: '0.03', tradeTime: at(5) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'rej-s', orderId: 'rej-s-o', side: 'sell', price: '45000', size: '0.03', tradeTime: at(6) }, null, { skipPersist: true });
    ledger.persist();
    const beforeRepair = persistCount();

    const positionState = {
      activeTpOrderId: null,
      celestialBodies: [{
        id: 'body-batch', tier: 'moon', tpOrderId: 'tp-batch',
        sourceOrderIds: bodyOrderIds,
        buyOrders: bodyOrderIds.map(orderId => ({ orderId })),
      }],
    };
    run(ledger, positionState);

    assert.equal(persistCount() - beforeRepair, 1, 'all 35+ annotated orders flush in one persist');
    const reloaded = reloadLedger();
    assert.equal(byTrade(reloaded, 'bb-19').sellOrderId, 'tp-batch');
    assert.equal(byTrade(reloaded, 'pb-14').sellOrderId, 'pair-sell-14');
    assert.equal(byTrade(reloaded, 'ps-14').bodyPnl, 100);
    assert.equal(byTrade(reloaded, 'rej-s').isBodyOwned, undefined);

    // Steady-state restart: zero disk writes.
    const beforeSteady = persistCount();
    run(ledger, positionState);
    assert.equal(persistCount() - beforeSteady, 0, 'steady-state restart performs zero persists');
  });

  it('flushes mutated annotations in finally if an unexpected error occurs mid-repair', () => {
    const { ledger, reloadLedger, persistCount } = makeLedger();
    ledger.ingestFill({ tradeId: 'err-orphan', orderId: 'err-orphan-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    const body = celestialHierarchy.createNewBody({ assetQty: 0.01, costBasis: 500, avgPrice: 50000 }, 'body-buy');
    Object.assign(body, { createdAt: T0, tpPrice: 50500, tpOrderId: 'body-tp' });
    ledger.persist();
    const beforeRepair = persistCount();

    const throwingHierarchy = {
      ...celestialHierarchy,
      checkPromotions: () => { throw new Error('boom after mutation'); },
    };
    assert.throws(
      () => run(ledger, { celestialBodies: [body], activeTpOrderId: null }, [], { celestialHierarchy: throwingHierarchy }),
      /boom after mutation/,
    );
    assert.equal(persistCount() - beforeRepair, 1, 'finally block persists mutations made before error');
    assert.equal(byTrade(reloadLedger(), 'err-orphan').sellOrderId, 'body-tp');
  });

  it('preserves first-encountered tie-breaking when candidate buys share the same timestamp', () => {
    const { ledger } = makeLedger();
    // Two candidate buys at identical timestamp t=1, with distinct prices so we
    // can prove which one was paired from both sellOrderId and bodyPnl.
    ledger.ingestFill({ tradeId: 'tie-buy-1', orderId: 'tie-buy-1-o', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'tie-buy-2', orderId: 'tie-buy-2-o', side: 'buy', price: '51000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    // First sell claims the first-encountered buy; second sell claims the second.
    ledger.ingestFill({ tradeId: 'tie-sell-1', orderId: 'tie-sell-1-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(2) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'tie-sell-2', orderId: 'tie-sell-2-o', side: 'sell', price: '60000', size: '0.01', tradeTime: at(3) }, null, { skipPersist: true });

    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 'tie-buy-1').sellOrderId, 'tie-sell-1-o', 'first-encountered buy wins equal-timestamp tie');
    assert.equal(byTrade(ledger, 'tie-sell-1').bodyCostBasis, 500);
    assert.equal(byTrade(ledger, 'tie-sell-1').bodyPnl, 100);
    assert.equal(byTrade(ledger, 'tie-buy-2').sellOrderId, 'tie-sell-2-o');
    assert.equal(byTrade(ledger, 'tie-sell-2').bodyCostBasis, 510);
    assert.equal(byTrade(ledger, 'tie-sell-2').bodyPnl, 90);
  });

  it('skips smaller out-of-band buys while still matching an earlier modeled-holdback buy with exact P&L', () => {
    const { ledger } = makeLedger();
    // Earlier 1 BTC buy @ 80 models a 0.9 BTC TP sell @ 100 (holdback = 0.1 BTC).
    ledger.ingestFill({ tradeId: 'hb-buy-match', orderId: 'hb-buy-match-o', side: 'buy', price: '80', size: '1', tradeTime: at(1) }, null, { skipPersist: true });
    // Closer smaller buy (0.5 BTC < 0.9 BTC, outside 1% band) must be skipped.
    ledger.ingestFill({ tradeId: 'hb-buy-small', orderId: 'hb-buy-small-o', side: 'buy', price: '80', size: '0.5', tradeTime: at(1.5) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'hb-sell', orderId: 'hb-sell-o', side: 'sell', price: '100', size: '0.9', tradeTime: at(2) }, null, { skipPersist: true });

    run(ledger, { celestialBodies: [], activeTpOrderId: null });

    assert.equal(byTrade(ledger, 'hb-buy-match').sellOrderId, 'hb-sell-o');
    assert.equal(byTrade(ledger, 'hb-buy-small').sellOrderId, undefined);
    const sell = byTrade(ledger, 'hb-sell');
    assert.equal(sell.bodyCostBasis, 80);
    assert.equal(sell.bodyHoldbackAsset, 0.1);
    assert.equal(sell.bodyPnl, 10);
    assert.equal(sell.holdbackCostCharged, true);
  });

  it('preserves 1e-8 tolerance matching for small fractional fills under zero holdback', () => {
    const { ledger } = makeLedger();
    // Older exact-size buy at a different price.
    ledger.ingestFill({ tradeId: 'frac-buy-old', orderId: 'frac-buy-old-o', side: 'buy', price: '40000', size: '0.000000104', tradeTime: at(1) }, null, { skipPersist: true });
    // Newer fractional buy slightly smaller than the sell: ratio ~0.9615 is outside
    // (0.99, 1.01), but under holdbackRatio=0 calculateTakeProfitSize yields 1e-7,
    // which is within the 1e-8 tolerance of 1.04e-7 (and roundAsset(-4e-9) === 0).
    ledger.ingestFill({ tradeId: 'frac-buy-new', orderId: 'frac-buy-new-o', side: 'buy', price: '50000', size: '0.0000001', tradeTime: at(1.5) }, null, { skipPersist: true });
    ledger.ingestFill({ tradeId: 'frac-sell', orderId: 'frac-sell-o', side: 'sell', price: '60000', size: '0.000000104', tradeTime: at(2) }, null, { skipPersist: true });

    run(ledger, { celestialBodies: [], activeTpOrderId: null }, [], {
      config: { ...REGIME_DEFAULTS, holdbackRatio: 0 },
    });

    assert.equal(byTrade(ledger, 'frac-buy-new').sellOrderId, 'frac-sell-o', 'newer fractional buy within 1e-8 tolerance must win over older buy');
    assert.equal(byTrade(ledger, 'frac-buy-old').sellOrderId, undefined);
    const sell = byTrade(ledger, 'frac-sell');
    assert.equal(sell.isBodyOwned, true);
    assert.ok(Math.abs(sell.bodyCostBasis - 0.005) < 1e-12);
    assert.ok(Math.abs(sell.bodyPnl - 0.00124) < 1e-12);
    assert.ok(sell.bodyHoldbackAsset === 0);
  });
});
