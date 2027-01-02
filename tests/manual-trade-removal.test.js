// @ts-check
/**
 * Undo for Manual Trades (issue #3089): deleting a tracked record and restoring
 * a dismissed order, against a real ledger and store in a tmpdir.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const fundPaths = require('../src/config/fund-paths');
const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
const { removeManualTrade } = require('../src/ledger/manual-trade-removal');
const { createFillLedger } = require('../src/ledger/fill-ledger');
const { createManualTradeImporter } = require('../src/ledger/manual-trade-import');

const EXCHANGE = 'test-exchange';
const PAIR = 'BTC-USDC';

const FILLS = {
  'buy-1': [{ tradeId: 'b1', orderId: 'buy-1', productId: PAIR, side: 'buy', price: 100000, size: 1, totalCommission: 0.1, tradeTime: '2026-01-01T00:00:00Z' }],
  'sell-1': [{ tradeId: 's1', orderId: 'sell-1', productId: PAIR, side: 'sell', price: 102000, size: 0.5, totalCommission: 0.1, tradeTime: '2026-01-02T00:00:00Z' }],
};
const adapter = { getOrderFills: async (/** @type {'buy-1'|'sell-1'} */ id) => FILLS[id] || [] };

describe('manual trade removal', () => {
  /** @type {string} */ let tmpDir;
  /** @type {any} */ let ledger;
  /** @type {any} */ let store;

  const remove = (tradeId) => removeManualTrade({ store, getFillLedger: () => ledger, tradeId });
  const importer = () => createManualTradeImporter({
    exchange: EXCHANGE, pair: PAIR, adapter, fillLedger: ledger, store, fundConfig: { productId: PAIR },
  });
  const reload = () => {
    ledger = createFillLedger(EXCHANGE, PAIR, PAIR);
    ledger.load();
    store = createManualTradeStore(EXCHANGE, PAIR);
    store.load();
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-trade-removal-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    reload();
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('restores the pre-import P&L when a pair is deleted, keeping the fill rows', async () => {
    // The fills are already on the ledger, unlinked, when the pair is imported.
    for (const fill of [...FILLS['buy-1'], ...FILLS['sell-1']]) ledger.ingestFill(fill, null, { cycleId: null });
    const before = ledger.computeRealizedFromCyclePairs();

    const imported = await importer().importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
    assert.equal(imported.success, true, imported.error);
    assert.notDeepEqual(ledger.computeRealizedFromCyclePairs(), before);
    // An engine legacy seal derived from the pair's link must not keep the buy closed.
    ledger.sealLegacyClosedBuys();

    assert.deepEqual(await remove(imported.trade.id), { success: true, tradeId: imported.trade.id });
    reload();

    assert.deepEqual(ledger.computeRealizedFromCyclePairs(), before);
    assert.equal(ledger.getFillCount(), 2);
    assert.deepEqual(store.getAll(), []);
    assert.equal(store.isFillDismissed('buy-1'), false);
    assert.equal(store.isFillDismissed('sell-1'), false);
  });

  it('reverses a reserves booking, which exists only through the pair’s link', async () => {
    for (const fill of [...FILLS['buy-1'], ...FILLS['sell-1']]) ledger.ingestFill(fill, null, { cycleId: null });
    const before = ledger.computeRealizedFromCyclePairs();
    const imported = await importer().importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1', remainderAsReserves: true });
    assert.equal(ledger.computeRealizedFromCyclePairs().realizedAssetPnL, 0.5);

    assert.equal((await remove(imported.trade.id)).success, true);

    assert.deepEqual(ledger.computeRealizedFromCyclePairs(), before);
  });

  it('keeps the pair linked when its record cannot be removed', async () => {
    const imported = await importer().importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
    assert.equal(imported.success, true, imported.error);
    const before = ledger.computeRealizedFromCyclePairs();
    const failing = { ...store, removeTrade: () => { throw new Error('disk full'); } };

    await assert.rejects(removeManualTrade({ store: failing, getFillLedger: () => ledger, tradeId: imported.trade.id }), /disk full/);
    reload();

    assert.deepEqual(ledger.computeRealizedFromCyclePairs(), before);
    assert.equal(store.getAll().length, 1);
  });

  it('leaves a tracked pair’s own orders dismissed when asked to restore them', async () => {
    const imported = await importer().importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
    assert.equal(imported.success, true, imported.error);
    assert.equal(store.undismissFills(['buy-1', 'sell-1']), 0);
    assert.equal(store.isFillDismissed('buy-1'), true);
  });

  it('refuses a trade whose recovery buy may be pending', async () => {
    const trade = store.addManualSell({ sellOrderId: 'sell-1', sellPrice: 1, sellSize: 1, sellQuoteAmount: 1, sellTimestamp: 1, sellFillTradeIds: [] });
    store.linkExistingBuy(trade.id, 'buy-1');
    const result = await remove(trade.id);
    assert.equal(result.statusCode, 409);
    assert.match(result.error, /pending on the exchange/);
    assert.equal(store.getAll().length, 1);
  });

  it('deletes a recorded sell without reading the ledger, and reports a missing id', async () => {
    const trade = store.addManualSell({ sellOrderId: 'sell-1', sellPrice: 1, sellSize: 1, sellQuoteAmount: 1, sellTimestamp: 1, sellFillTradeIds: [] });
    const result = await removeManualTrade({ store, getFillLedger: () => assert.fail('ledger read'), tradeId: trade.id });
    assert.equal(result.success, true);
    assert.equal((await remove(trade.id)).statusCode, 404);
  });

  it('shows a restored order again in the scan the drift sweep runs', async (t) => {
    const adapters = require('../src/adapters');
    t.mock.method(adapters, 'getAdapter', () => ({
      getReconciliationFills: async () => [{ tradeId: 't9', orderId: 'order-9', side: 'buy', price: 1, size: 1, quoteAmount: 1, fee: 0, timestamp: Date.now() }],
    }));
    delete require.cache[require.resolve('../src/ledger/sync-fills')];
    const scan = require('../src/ledger/sync-fills').getUnaccountedFills;
    const listed = async () => (await scan(EXCHANGE, ledger, store, { startDate: '2026-01-01', pair: PAIR })).unaccountedOrders.map((o) => o.orderId);

    store.dismissFills(['order-9']);
    assert.deepEqual(store.getDismissedOrderIds(), ['order-9']);
    assert.deepEqual(await listed(), []);

    store.undismissFills(['order-9']);
    reload();
    assert.deepEqual(store.getDismissedOrderIds(), []);
    assert.deepEqual(await listed(), ['order-9']);
  });
});
