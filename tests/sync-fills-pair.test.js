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
/** @type {Array<any>} */
let geminiFills = [];

const fakeGeminiAdapter = {
  getReconciliationFills: async (productId, since) => {
    geminiCalls.push({ productId, since });
    return geminiFills;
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
const { getUnaccountedFills, ledgerCoversExchangeSize } = require('../src/ledger/sync-fills');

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

  it('reports an unrounded avgPrice for sub-dollar orders (issue #2910)', async () => {
    geminiFills = [
      { tradeId: 't1', orderId: 'o1', side: 'sell', size: 5000, price: 0.0951, quoteAmount: 475.5, fee: 0, timestamp: Date.parse('2026-02-01T00:00:00Z') },
      { tradeId: 't2', orderId: 'o1', side: 'sell', size: 5000, price: 0.0951, quoteAmount: 475.5, fee: 0, timestamp: Date.parse('2026-02-01T00:01:00Z') },
    ];
    try {
      const result = await getUnaccountedFills('gemini', fakeFillLedger, fakeManualTradeStore, {
        startDate: '2026-01-01T00:00:00.000Z',
        pair: 'CROUSD',
      });

      assert.equal(result.success, true);
      assert.equal(result.unaccountedOrders.length, 1);
      assert.equal(result.unaccountedOrders[0].avgPrice, 0.0951);
    } finally {
      geminiFills = [];
    }
  });
});

describe('getUnaccountedFills with an incomplete exchange history (issue #3442)', () => {
  it('fails with the reason instead of reporting zero missing fills', async () => {
    const { markIncomplete } = require('../src/adapters/base-adapter');
    geminiFills = markIncomplete([
      { tradeId: 't1', orderId: 'o1', side: 'buy', size: 0.01, price: 2500, quoteAmount: 25, fee: 0, timestamp: Date.parse('2026-02-01T00:00:00Z') },
    ], 'malformed-page');
    try {
      const result = await getUnaccountedFills('gemini', fakeFillLedger, fakeManualTradeStore, {
        startDate: '2026-01-01T00:00:00.000Z',
        pair: 'ETHUSD',
      });

      assert.equal(result.success, false);
      assert.match(result.error, /only part of its trade history \(malformed-page\)/);
      assert.equal(result.unaccountedOrders, undefined);
    } finally {
      geminiFills = [];
    }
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

describe('getUnaccountedFills size coverage and external orders', () => {
  const timestamp = Date.parse('2026-05-03T23:01:09.849Z');
  const fill = (tradeId, orderId, size, extra = {}) => ({
    tradeId, orderId, side: 'buy', timestamp, price: 100, size, quoteAmount: size * 100, fee: 0, ...extra,
  });
  const ledgerOf = (rows) => ({
    getAllFills: () => rows,
    hasProcessedTrade: (tradeId) => rows.some((row) => row.tradeId === tradeId),
    getFillCount: () => rows.length,
  });

  it('drops an order whose ledger size already covers the exchange, including a different trade id', async ({ mock }) => {
    const ledgerRows = [fill('synthetic-order-1', 'order-1', 1)];
    const exchangeFills = [fill('real-trade', 'order-1', 1), fill('extra', 'order-gap', 0.8)];
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => exchangeFills);

    const covered = await getUnaccountedFills('coinbase', ledgerOf(ledgerRows), null, {
      startDate: '2026-01-01T00:00:00Z',
      pair: 'BTC-USDC',
    });

    assert.equal(covered.success, true);
    assert.equal(covered.unaccountedCount, 1);
    assert.deepEqual(covered.unaccountedOrders.map(order => order.orderId), ['order-gap']);
  });

  it('still reports the unmatched fills when the exchange size exceeds the ledger', async ({ mock }) => {
    const ledgerRows = [fill('booked', 'partial', 0.2)];
    const exchangeFills = [fill('booked', 'partial', 0.2), fill('missing', 'partial', 0.8)];
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => exchangeFills);

    const result = await getUnaccountedFills('coinbase', ledgerOf(ledgerRows), null, {
      startDate: '2026-01-01T00:00:00Z',
      pair: 'BTC-USDC',
    });

    assert.equal(result.unaccountedCount, 1);
    assert.equal(result.unaccountedOrders[0].orderId, 'partial');
    assert.deepEqual(result.unaccountedOrders[0].fills.map(row => row.tradeId), ['missing']);
    assert.equal(result.unaccountedOrders[0].totalBtc, 0.8);
  });

  it('drops a doubled ledger and an order recorded as outside the fund', async ({ mock }) => {
    const ledgerRows = [fill('synth', 'doubled', 1), fill('real', 'doubled', 1), fill('slice', 'manual', 0.1)];
    const exchangeFills = [
      fill('exchange-doubled', 'doubled', 1),
      fill('manual-rest', 'manual', 0.9),
    ];
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => exchangeFills);
    const store = { isFillDismissed: () => false, isExternalOrder: (orderId) => orderId === 'manual' };

    const result = await getUnaccountedFills('coinbase', ledgerOf(ledgerRows), store, {
      startDate: '2026-01-01T00:00:00Z',
      pair: 'BTC-USDC',
    });

    assert.equal(result.unaccountedCount, 0);
    assert.deepEqual(result.unaccountedOrders, []);
  });

  it('does not let a pre-startDate ledger fill mask a missing fill inside the scan window', async ({ mock }) => {
    const beforeStart = Date.parse('2026-04-01T00:00:00Z');
    const afterStart = Date.parse('2026-05-03T23:01:09.849Z');
    const ledgerRows = [fill('old-fill', 'split-order', 0.6, { timestamp: beforeStart })];
    const exchangeFills = [fill('new-missing', 'split-order', 0.4, { timestamp: afterStart })];
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => exchangeFills);

    const result = await getUnaccountedFills('coinbase', ledgerOf(ledgerRows), null, {
      startDate: '2026-05-01T00:00:00Z',
      pair: 'BTC-USDC',
    });

    assert.equal(result.unaccountedCount, 1);
    assert.equal(result.unaccountedOrders[0].orderId, 'split-order');
    assert.deepEqual(result.unaccountedOrders[0].fills.map(row => row.tradeId), ['new-missing']);
  });

  it('requires a positive finite ledger size before treating sub-satoshi fills as covered', () => {
    assert.equal(ledgerCoversExchangeSize(0, 4e-9), false);
    assert.equal(ledgerCoversExchangeSize(Infinity, Infinity), false);
    assert.equal(ledgerCoversExchangeSize(Number.NaN, 1), false);
    assert.equal(ledgerCoversExchangeSize(0.999999996, 1), true);
  });

  it('propagates non-enumerable coveredThrough from adapter fills when present', async ({ mock }) => {
    const fills = [fill('t-cov', 'order-cov', 0.5)];
    const coveredThrough = Date.parse('2026-05-04T00:00:00.000Z');
    Object.defineProperty(fills, 'coveredThrough', { value: coveredThrough });
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => fills);

    const withCovered = await getUnaccountedFills('coinbase', ledgerOf([]), null, {
      startDate: '2026-05-01T00:00:00Z',
      pair: 'BTC-USDC',
    });
    assert.equal(withCovered.success, true);
    assert.equal(withCovered.coveredThrough, coveredThrough);

    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => [fill('t-nocov', 'order-nocov', 0.5)]);
    const withoutCovered = await getUnaccountedFills('coinbase', ledgerOf([]), null, {
      startDate: '2026-05-01T00:00:00Z',
      pair: 'BTC-USDC',
    });
    assert.equal(withoutCovered.success, true);
    assert.equal('coveredThrough' in withoutCovered, false);
  });

  it('does not let a post-coveredThrough ledger fill mask a missing fill inside the snapshot window', async ({ mock }) => {
    const t0 = Date.parse('2026-05-03T12:00:00.000Z');
    const coveredThrough = t0 + 60_000;
    const missingInSnapshot = fill('t-missing-in-snapshot', 'ord-cutoff', 0.5, { timestamp: t0 });
    const laterBookedFill = fill('t-later-booked', 'ord-cutoff', 0.5, { timestamp: coveredThrough + 1000 });
    const exchangeFills = [missingInSnapshot];
    Object.defineProperty(exchangeFills, 'coveredThrough', { value: coveredThrough });
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => exchangeFills);

    const result = await getUnaccountedFills('coinbase', ledgerOf([laterBookedFill]), null, {
      startDate: new Date(t0 - 60_000).toISOString(),
      pair: 'BTC-USDC',
    });

    assert.equal(result.success, true);
    assert.equal(result.unaccountedCount, 1);
    assert.equal(result.unaccountedOrders[0].orderId, 'ord-cutoff');
    assert.deepEqual(result.unaccountedOrders[0].fills.map(row => row.tradeId), ['t-missing-in-snapshot']);
  });

  it('bounds size-based coverage by request start when adapter returns a plain array without coveredThrough, while allowing exact tradeId matches and retaining explicit coveredThrough', async ({ mock }) => {
    const t0 = Date.parse('2026-05-03T12:00:00.000Z');
    const oldMissingTs = t0 - 2 * 60 * 60 * 1000;
    mock.method(Date, 'now', () => t0);

    const oldMissing = fill('t-old-missing', 'ord-plain', 0.5, { timestamp: oldMissingTs });
    const exactMatchAfterStart = fill('t-exact-after', 'ord-exact', 0.5, { timestamp: t0 + 1000 });
    const ledgerRows = [];

    /** @type {null | (() => void)} */
    let releaseRead = null;
    /** @type {null | (() => void)} */
    let notifyReadStarted = null;

    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => {
      const { promise, resolve } = Promise.withResolvers();
      releaseRead = () => resolve(undefined);
      if (notifyReadStarted) notifyReadStarted();
      await promise;
      // Plain array (no coveredThrough), snapshot omits the concurrent same-order fill booked while pending.
      return [oldMissing, exactMatchAfterStart];
    });

    const { promise: readStarted, resolve: resolveReadStarted } = Promise.withResolvers();
    notifyReadStarted = () => resolveReadStarted(undefined);
    const pendingScan = getUnaccountedFills('coinbase', ledgerOf(ledgerRows), null, {
      startDate: new Date(oldMissingTs - 60_000).toISOString(),
      pair: 'BTC-USDC',
    });
    await readStarted;

    // While the plain-array read is pending, book a newer 0.5 same-order fill at t0 + 1s
    // (absent from returned snapshot) and an exact tradeId match for ord-exact at t0 + 1s.
    ledgerRows.push(
      fill('t-concurrent-new', 'ord-plain', 0.5, { timestamp: t0 + 1000 }),
      exactMatchAfterStart
    );
    /** @type {() => void} */ (releaseRead)();

    const plainResult = await pendingScan;
    assert.equal(plainResult.success, true);
    assert.equal('coveredThrough' in plainResult, false);
    assert.equal(plainResult.unaccountedCount, 1);
    assert.equal(plainResult.unaccountedOrders[0].orderId, 'ord-plain');
    assert.deepEqual(plainResult.unaccountedOrders[0].fills.map(row => row.tradeId), ['t-old-missing']);

    // When an adapter explicitly supplies coveredThrough >= t0 + 1s, retain that explicit cutoff.
    const explicitFills = [oldMissing];
    Object.defineProperty(explicitFills, 'coveredThrough', { value: t0 + 2000 });
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => explicitFills);
    const explicitResult = await getUnaccountedFills('coinbase', ledgerOf(ledgerRows), null, {
      startDate: new Date(oldMissingTs - 60_000).toISOString(),
      pair: 'BTC-USDC',
    });
    assert.equal(explicitResult.success, true);
    assert.equal(explicitResult.coveredThrough, t0 + 2000);
    assert.equal(explicitResult.unaccountedCount, 0);
  });

  it('excludes a concurrent ledger-only same-order fill at the exact request-start millisecond when coveredThrough is omitted, while honoring direct tradeId and explicit coveredThrough inclusively', async ({ mock }) => {
    const t0 = Date.parse('2026-05-03T12:00:00.000Z');
    const oldMissingTs = t0 - 2 * 60 * 60 * 1000;
    mock.method(Date, 'now', () => t0);

    const oldMissing = fill('t-old-missing', 'ord-same-ms', 0.5, { timestamp: oldMissingTs });
    const exactMatchAtStart = fill('t-exact-same-ms', 'ord-exact-same-ms', 0.5, { timestamp: t0 });
    const ledgerRows = [];

    /** @type {null | (() => void)} */
    let releaseRead = null;
    /** @type {null | (() => void)} */
    let notifyReadStarted = null;

    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => {
      const { promise, resolve } = Promise.withResolvers();
      releaseRead = () => resolve(undefined);
      if (notifyReadStarted) notifyReadStarted();
      await promise;
      // Plain array without coveredThrough: omits concurrent same-ms fill on ord-same-ms.
      return [oldMissing, exactMatchAtStart];
    });

    const { promise: readStarted, resolve: resolveReadStarted } = Promise.withResolvers();
    notifyReadStarted = () => resolveReadStarted(undefined);
    const pendingScan = getUnaccountedFills('coinbase', ledgerOf(ledgerRows), null, {
      startDate: new Date(oldMissingTs - 60_000).toISOString(),
      pair: 'BTC-USDC',
    });
    await readStarted;

    // Concurrent same-order fill booked at the EXACT request-start millisecond `t0`
    // (absent from the snapshot) plus an exact tradeId match at `t0`.
    ledgerRows.push(
      fill('t-concurrent-same-ms', 'ord-same-ms', 0.5, { timestamp: t0 }),
      exactMatchAtStart
    );
    /** @type {() => void} */ (releaseRead)();

    const plainResult = await pendingScan;
    assert.equal(plainResult.success, true);
    assert.equal('coveredThrough' in plainResult, false);
    assert.equal(plainResult.unaccountedCount, 1);
    assert.equal(plainResult.unaccountedOrders[0].orderId, 'ord-same-ms');
    assert.deepEqual(plainResult.unaccountedOrders[0].fills.map(row => row.tradeId), ['t-old-missing']);

    // A ledger fill strictly before request start (t0 - 1 ms) IS counted under plain-array fallback.
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => [oldMissing]);
    const beforeStartResult = await getUnaccountedFills(
      'coinbase',
      ledgerOf([fill('t-synth-before-start', 'ord-same-ms', 0.5, { timestamp: t0 - 1 })]),
      null,
      { startDate: new Date(oldMissingTs - 60_000).toISOString(), pair: 'BTC-USDC' }
    );
    assert.equal(beforeStartResult.success, true);
    assert.equal(beforeStartResult.unaccountedCount, 0);

    // An explicit coveredThrough === t0 remains inclusive of fills timestamped at t0.
    const explicitFills = [oldMissing];
    Object.defineProperty(explicitFills, 'coveredThrough', { value: t0 });
    mock.method(fakeCoinbaseAdapter, 'getReconciliationFills', async () => explicitFills);
    const explicitResult = await getUnaccountedFills('coinbase', ledgerOf(ledgerRows), null, {
      startDate: new Date(oldMissingTs - 60_000).toISOString(),
      pair: 'BTC-USDC',
    });
    assert.equal(explicitResult.success, true);
    assert.equal(explicitResult.coveredThrough, t0);
    assert.equal(explicitResult.unaccountedCount, 0);
  });
});
