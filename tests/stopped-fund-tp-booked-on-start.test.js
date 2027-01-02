// @ts-check
//
// Issue #3060: nothing books a stopped fund's fills while it is stopped. A body
// take-profit that fills then is booked once, when the fund next starts, by
// startup recovery (checkOfflineOrderFills -> handleOrderFill). Covers the
// Coinbase path, the only exchange whose user feed reached the removed
// stopped-fund tracker, and a ledger that tracker already wrote the raw fill
// into before the upgrade.
//
// Disk safety: throwaway pair '__test3060__' -> data/coinbase/__test3060__/,
// deleted in after().
const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The size optimizer persists per-pair into the SHARED data/config.json;
// neutralize the write before regime-engine is required (it destructures
// updateRegimeConfig at load time), mirroring the other engine-level suites.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createFillLedger } = require('../src/ledger/fill-ledger');

const TEST_PAIR = '__test3060__';
const JUNK_DIR = path.join(require('../src/config/paths').DATA_DIR, 'coinbase', TEST_PAIR);

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  fs.rmSync(JUNK_DIR, { recursive: true, force: true });
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
});
beforeEach(() => fs.rmSync(JUNK_DIR, { recursive: true, force: true }));

const BUY_ID = 'buy-stopped';
const TP_ID = 'tp-stopped';
// The body bought 0.01 for $500 and placed its TP for 0.0099, keeping 0.0001
// as holdback. The TP filled at $51,000 while the fund was stopped.
const BUY_FILL = {
  tradeId: `${BUY_ID}-t1`, orderId: BUY_ID, productId: TEST_PAIR, side: 'buy',
  price: '50000', size: '0.01', totalCommission: '0', rebate: '0', tradeTime: new Date(Date.now() - 60_000).toISOString(),
};
const TP_FILL = {
  tradeId: `${TP_ID}-t1`, orderId: TP_ID, productId: TEST_PAIR, side: 'sell',
  price: '51000', size: '0.0099', totalCommission: '0.5', rebate: '0', tradeTime: new Date().toISOString(),
};
const PROCEEDS = 0.0099 * 51000 - 0.5; // 504.4 net
const COST = 500;

const makeEngine = () => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, {});
  engines.push(eng);
  eng._test.setRunning(true);
  eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
  const lookups = [];
  eng._test.setAdapter({
    getOpenOrders: async () => [],
    getOrder: async (orderId) => {
      lookups.push(orderId);
      return orderId === TP_ID
        ? { status: 'FILLED', filledSize: 0.0099, filledValue: 504.9, averageFilledPrice: 51000, totalFees: 0.5 }
        : { status: 'OPEN', filledSize: 0 };
    },
    getOrderFills: async (orderId) => (orderId === TP_ID ? [TP_FILL] : []),
    cancelOrder: async () => ({ success: false }),
    getPositions: async () => [],
    getAccountBalance: async () => ({ total: 0 }),
  });
  eng._test.setOrderExecutor({
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-next' }),
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    cancelAllLadderOrders: async () => ({ cancelled: 0 }),
    getPendingLadderOrders: () => [],
    markSettled: () => {},
    removeBodyTracking: () => {},
    handleOrderFill: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getPendingEntries: () => new Map(),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
  });
  const pos = eng._getPositionState();
  pos.celestialBodies = [{
    id: 'body-stopped', tier: 'ASTEROID', assetQty: 0.01, costBasis: COST, avgPrice: 50000,
    tpPrice: 51000, tpOrderId: TP_ID, assetOnOrder: 0.0099,
    buyOrders: [{ orderId: BUY_ID, price: 50000, assetQty: 0.01, sizeUsdc: COST, filledAt: Date.now() - 60_000, consumedQty: 0 }],
    sourceOrderIds: [BUY_ID],
  }];
  pos.totalAsset = 0.01;
  pos.totalCostBasis = COST;
  return { eng, lookups };
};

/** Seed the fund's ledger as the engine left it on stop: the body's buy only. */
const seedLedger = ({ withRawTpFill = false } = {}) => {
  const ledger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR, { quiet: true });
  ledger.ingestFill(BUY_FILL);
  // What the removed stopped-fund tracker wrote: the raw fill, no booking.
  if (withRawTpFill) ledger.ingestFill(TP_FILL);
  ledger.persist({ force: true });
};

const tpRows = (eng) => eng.getFillLedger().getAllFills().filter((f) => f.orderId === TP_ID);

describe('a body TP filled while the fund was stopped is booked on the next start (#3060)', () => {
  for (const [label, withRawTpFill] of /** @type {const} */ ([['ledger without the fill', false], ['ledger the old tracker already wrote it into', true]])) {
    it(`books it exactly once with the body's whole cost charged (${label})`, async () => {
      seedLedger({ withRawTpFill });
      const { eng, lookups } = makeEngine();

      await eng._test.checkOfflineOrderFills();

      assert.ok(lookups.includes(TP_ID), 'startup recovery asked the exchange about the saved TP');
      const rows = tpRows(eng);
      assert.equal(rows.length, 1, 'one ledger row for the TP fill');
      assert.ok(Math.abs(rows[0].bodyPnl - (PROCEEDS - COST)) < 1e-6, `bodyPnl ${rows[0].bodyPnl}`);
      assert.ok(Math.abs(rows[0].bodyHoldbackAsset - 0.0001) < 1e-12, `holdback ${rows[0].bodyHoldbackAsset}`);

      const pos = eng._getPositionState();
      assert.equal(pos.celestialBodies.length, 0, 'the body closed');
      const buy = eng.getFillLedger().getAllFills().find((f) => f.orderId === BUY_ID);
      assert.equal(buy.sellOrderId, TP_ID, 'the buy is linked to its TP');
      assert.ok(Math.abs(pos.realizedPnL - (PROCEEDS - COST)) < 1e-6, `realizedPnL ${pos.realizedPnL}`);
      assert.ok(Math.abs(pos.realizedAssetPnL - 0.0001) < 1e-12, `realizedAssetPnL ${pos.realizedAssetPnL}`);

      // A second start finds nothing left to book.
      lookups.length = 0;
      await eng._test.checkOfflineOrderFills();
      assert.equal(lookups.includes(TP_ID), false);
      assert.equal(tpRows(eng).length, 1);
      assert.ok(Math.abs(eng._getPositionState().realizedPnL - (PROCEEDS - COST)) < 1e-6);
    });
  }
});
