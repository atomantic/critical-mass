// @ts-check
/**
 * sync-fills pair-threading regression tests (issue #198)
 *
 * getUnaccountedFills used to hardcode the BTC symbol regardless of
 * which fund's ledger was passed in, so a non-BTC fund's "unaccounted fills"
 * view fetched BTC trades and diffed them against (e.g.) an ETH ledger. These
 * tests drive getUnaccountedFills with a mock adapter and assert the fund's
 * own pair reaches the adapter reconciliation contract.
 *
 * Uses the same fake-module-via-require.cache pattern as
 * tests/gemini-l2-book.test.js / tests/ipc-client-deserialize.test.js so no
 * real credentials or network calls are needed.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

/** @type {Array<{productId: string|undefined, since: number}>} */
let geminiCalls = [];

const fakeGeminiAdapter = {
  getReconciliationFills: async (productId, since) => {
    geminiCalls.push({ productId, since });
    return [];
  },
};

const fakeCoinbaseAdapter = {
  getReconciliationFills: async () => [],
};

// Inject a fake './adapters' module before loading sync-fills so it picks up
// getAdapter() returning our mock instead of a real, credential-requiring one.
const adaptersPath = require.resolve('../src/adapters');
require.cache[adaptersPath] = /** @type {any} */ ({
  id: adaptersPath,
  filename: adaptersPath,
  path: adaptersPath,
  loaded: true,
  exports: {
    getAdapter: (exchange) => (exchange === 'gemini' ? fakeGeminiAdapter : fakeCoinbaseAdapter),
  },
  children: [],
});
delete require.cache[require.resolve('../src/ledger/sync-fills')];
const { getUnaccountedFills } = require('../src/ledger/sync-fills');

const fakeFillLedger = {
  getAllFills: () => [],
  hasProcessedTrade: () => false,
  getFillCount: () => 0,
};

const fakeManualTradeStore = {
  isFillDismissed: () => false,
};

describe('getUnaccountedFills pair threading (issue #198)', () => {
  it('queries the fund\'s own symbol for a non-BTC gemini fund, not btcusd', async () => {
    geminiCalls = [];
    const result = await getUnaccountedFills('gemini', fakeFillLedger, fakeManualTradeStore, {
      startDate: '2026-01-01T00:00:00.000Z',
      pair: 'ETHUSD',
    });

    assert.equal(result.success, true);
    assert.equal(geminiCalls.length, 1);
    assert.equal(geminiCalls[0].productId, 'ETHUSD');
  });

  it('lets the adapter choose its legacy default when no pair is supplied', async () => {
    geminiCalls = [];
    const result = await getUnaccountedFills('gemini', fakeFillLedger, fakeManualTradeStore, {
      startDate: '2026-01-01T00:00:00.000Z',
    });

    assert.equal(result.success, true);
    assert.equal(geminiCalls[0].productId, undefined);
  });
});

describe('getUnaccountedFills with converted DCA orders', () => {
  it('skips all three stand-in types and still reports new fills for ordinary orders', async ({ mock }) => {
    const timestamp = Date.parse('2026-09-01T12:00:00Z');
    const convertedRows = [
      { tradeId: 'dca-convert-buy-buy-1', orderId: 'buy-1', side: 'buy' },
      { tradeId: 'dca-convert-sell-sell-1', orderId: 'sell-1', side: 'sell' },
      // The trade ID includes the original buy ID, while orderId names the sell.
      { tradeId: 'dca-convert-partial-sell-buy-2', orderId: 'partial-sell-1', side: 'sell' },
    ];
    const ledgerRows = [
      ...convertedRows,
      { tradeId: 'ordinary-first', orderId: 'ordinary', side: 'buy' },
    ];
    const convertedFills = convertedRows.flatMap(({ orderId, side }) =>
      [1, 2].map((index) => ({ orderId, side, tradeId: `exchange-${orderId}-${index}` })));
    const exchangeFills = [
      ...convertedFills,
      ledgerRows.at(-1),
      { tradeId: 'ordinary-second', orderId: 'ordinary', side: 'buy' },
    ].map((fill) => ({ ...fill, timestamp, price: 100, size: 1, quoteAmount: 100, fee: 0 }));
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => exchangeFills);
    const fillLedger = {
      getAllFills: mock.fn(() => ledgerRows),
      hasProcessedTrade: (tradeId) => ledgerRows.some((row) => row.tradeId === tradeId),
      getFillCount: () => ledgerRows.length,
    };

    const result = await getUnaccountedFills('coinbase', fillLedger, null, {
      startDate: '2026-01-01T00:00:00Z',
      pair: 'BTC-USDC',
    });

    assert.equal(result.success, true);
    assert.equal(fillLedger.getAllFills.mock.callCount(), 1);
    assert.equal(result.exchangeTotal, 8);
    assert.equal(result.ledgerTotal, 4);
    assert.equal(result.unaccountedCount, 1);
    assert.deepEqual(result.unaccountedOrders.map(({ orderId, fills }) =>
      [orderId, fills.map(({ tradeId }) => tradeId)]), [['ordinary', ['ordinary-second']]]);
  });
});
