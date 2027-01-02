// @ts-check
const { fetchFixture } = require('../../helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { useVirtualClock } = require('../../virtual-clock');
const { createGeminiAdapter } = require('../../../src/adapters/gemini/api');

const PAGE_SIZE = 500;
const BASE_MS = 1750000000000;

let keysPath;
let originalFetch;

/**
 * @param {(endpoint: string, payload: Record<string, any>, calls: Array<{endpoint: string, payload: Record<string, any>}>) => any} handler
 */
const installFetchMock = (handler) => {
  /** @type {Array<{endpoint: string, payload: Record<string, any>}>} */
  const calls = [];
  global.fetch = fetchFixture(async (url, opts) => {
    const endpoint = new URL(url).pathname;
    const payloadB64 = opts.headers['X-GEMINI-PAYLOAD'];
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString());
    calls.push({ endpoint, payload });
    const body = handler(endpoint, payload, calls);
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return { ok: true, status: 200, statusText: 'OK', text: async () => raw };
  });
  return { calls };
};

const mytradesCalls = (calls) => calls.filter(c => c.endpoint === '/v1/mytrades');

const makeTrade = (overrides = {}) => ({
  tid: 1000,
  order_id: 555,
  symbol: 'ethusd',
  type: 'Buy',
  price: '2500.00',
  amount: '0.5',
  fee_amount: '1.25',
  timestampms: BASE_MS,
  is_maker: true,
  ...overrides,
});

/**
 * Build a multi-page trade stream with 1s spacing so each full page advances
 * the `since` cursor deterministically.
 * @param {number} pageCount
 * @param {number} [lastPageSize]
 */
const buildMultiPageTrades = (pageCount, lastPageSize = 50) => {
  const trades = [];
  const startSec = Math.floor(BASE_MS / 1000);
  for (let p = 0; p < pageCount; p++) {
    const count = p === pageCount - 1 ? lastPageSize : PAGE_SIZE;
    for (let i = 0; i < count; i++) {
      const idx = p * PAGE_SIZE + i;
      trades.push(makeTrade({
        tid: String(100000 + idx),
        order_id: '9999',
        symbol: 'ethusd',
        amount: '0.01',
        fee_amount: '0.05',
        timestampms: (startSec + idx) * 1000,
      }));
    }
  }
  return trades;
};

beforeEach(() => {
  keysPath = path.join(os.tmpdir(), `gemini-pagination-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key', apiSecret: 'test-api-secret' }));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(keysPath, { force: true });
});

describe('Gemini getOrderFills early-stop pagination and retry cursor resume', () => {
  it('stops after Page 1 when a multi-page /v1/mytrades stream satisfies executedAmount on Page 1', async (t) => {
    const clock = useVirtualClock(t, { now: BASE_MS + 3600_000 });
    const adapter = createGeminiAdapter(keysPath);
    const allTrades = buildMultiPageTrades(5, 100);
    // Satisfy the target order on Page 1 (two partial fills summing to 0.5).
    allTrades[0] = makeTrade({ tid: '700001', order_id: '777', amount: '0.2', fee_amount: '0.50', timestampms: BASE_MS });
    allTrades[10] = makeTrade({ tid: '700002', order_id: '777', amount: '0.3', fee_amount: '0.75', timestampms: BASE_MS + 10_000 });

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: '777', symbol: 'ETHUSD', timestampms: BASE_MS, executed_amount: '0.5' };
      }
      if (endpoint === '/v1/mytrades') {
        const sinceMs = payload.timestamp * 1000;
        return allTrades.filter(tr => tr.timestampms >= sinceMs).slice(0, PAGE_SIZE);
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await clock.run(adapter.getOrderFills('777'));

    assert.equal(mytradesCalls(calls).length, 1, 'should stop after Page 1 without fetching pages 2..5');
    assert.equal(fills.length, 2);
    assert.deepEqual(fills.map(f => f.tradeId), ['700001', '700002']);
    assert.equal(fills.reduce((sum, f) => sum + f.size, 0), 0.5);
  });

  it('does not stop early when a matched trade on Page 1 has an absent or invalid fee_amount', async (t) => {
    const clock = useVirtualClock(t, { now: BASE_MS + 3600_000 });
    for (const badFee of [undefined, null, '', 'NaN', 'abc']) {
      const adapter = createGeminiAdapter(keysPath);
      const allTrades = buildMultiPageTrades(3, 50);
      // Page 1 has a matching trade covering executedAmount, but with an invalid fee_amount.
      allTrades[0] = makeTrade({ tid: '800001', order_id: '777', amount: '0.5', fee_amount: badFee, timestampms: BASE_MS });
      // Page 2 has the valid fee-bearing fill.
      allTrades[PAGE_SIZE] = makeTrade({
        tid: '800002',
        order_id: '777',
        amount: '0.5',
        fee_amount: '1.25',
        timestampms: BASE_MS + PAGE_SIZE * 1000,
      });

      const { calls } = installFetchMock((endpoint, payload) => {
        if (endpoint === '/v1/order/status') {
          return { order_id: '777', symbol: 'ETHUSD', timestampms: BASE_MS, executed_amount: '0.5' };
        }
        if (endpoint === '/v1/mytrades') {
          const sinceMs = payload.timestamp * 1000;
          return allTrades.filter(tr => tr.timestampms >= sinceMs).slice(0, PAGE_SIZE);
        }
        throw new Error(`unexpected endpoint ${endpoint}`);
      });

      const fills = await clock.run(adapter.getOrderFills('777'));

      // Must advance past Page 1 (to Page 2) and stop on Page 2 without fetching Page 3.
      assert.equal(mytradesCalls(calls).length, 2, `must not stop on Page 1 for fee_amount=${String(badFee)}`);
      assert.equal(fills.length, 1);
      assert.equal(fills[0].tradeId, '800002');
      assert.equal(fills[0].netFee, 1.25);
    }
  });

  it('resumes inner retries from the prior high-water timestamp and deduplicates boundary trades by tid', async (t) => {
    const clock = useVirtualClock(t, { now: BASE_MS + 7200_000 });
    let attempt = 1;
    const adapter = createGeminiAdapter(keysPath, {
      sleep: async () => { attempt++; },
    });

    const baseTrades = buildMultiPageTrades(10, 100);
    // Include a partial fill at the tail of Page 10 (boundary trade) so retries
    // re-encounter it and must deduplicate by tid rather than double-counting.
    const tailTrade = baseTrades[baseTrades.length - 1];
    const boundaryMs = tailTrade.timestampms;
    baseTrades[baseTrades.length - 1] = makeTrade({
      tid: '900001',
      order_id: '777',
      amount: '0.2',
      fee_amount: '0.50',
      timestampms: boundaryMs,
    });
    // Remaining 0.3 fill appears only on Attempt 2 after the boundary timestamp.
    const delayedFill = makeTrade({
      tid: '900002',
      order_id: '777',
      amount: '0.3',
      fee_amount: '0.75',
      timestampms: boundaryMs + 2000,
    });

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: '777', symbol: 'ETHUSD', timestampms: BASE_MS, executed_amount: '0.5' };
      }
      if (endpoint === '/v1/mytrades') {
        const sinceMs = payload.timestamp * 1000;
        const pool = attempt >= 2 ? [...baseTrades, delayedFill] : baseTrades;
        return pool.filter(tr => tr.timestampms >= sinceMs).slice(0, PAGE_SIZE);
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await clock.run(adapter.getOrderFills('777'));
    const mt = mytradesCalls(calls);

    // Attempt 1 scans 10 pages; Attempt 2 resumes at boundaryMs (1 call) -> 11 total instead of 20.
    assert.equal(mt.length, 11);
    assert.equal(mt[0].payload.timestamp, Math.floor((BASE_MS - 60_000) / 1000));
    assert.equal(mt[10].payload.timestamp, Math.floor(boundaryMs / 1000), 'Attempt 2 must resume from prior high-water timestamp');

    // Boundary trade 900001 must appear once (deduped by tid), plus delayedFill 900002.
    assert.equal(fills.length, 2);
    assert.deepEqual(fills.map(f => f.tradeId), ['900001', '900002']);
    assert.equal(fills.reduce((sum, f) => sum + f.size, 0), 0.5);
  });

  it('recovers a lagging fill older than an already-seen trade on the final full-window retry', async (t) => {
    const clock = useVirtualClock(t, { now: BASE_MS + 3600_000 });
    let attempt = 1;
    const adapter = createGeminiAdapter(keysPath, {
      sleep: async () => { attempt++; },
    });

    // Another order's trade on the same symbol, newer than the unindexed fill.
    const newerTrade = makeTrade({ tid: '920002', order_id: '9999', timestampms: BASE_MS + 2000 });
    const laggingFill = makeTrade({ tid: '920001', order_id: '777', timestampms: BASE_MS });

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: '777', symbol: 'ETHUSD', timestampms: BASE_MS, executed_amount: '0.5' };
      }
      if (endpoint === '/v1/mytrades') {
        const sinceMs = payload.timestamp * 1000;
        const pool = attempt >= 2 ? [laggingFill, newerTrade] : [newerTrade];
        return pool.filter(tr => tr.timestampms >= sinceMs);
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await clock.run(adapter.getOrderFills('777'));

    const creationBound = Math.floor((BASE_MS - 60_000) / 1000);
    assert.deepEqual(
      mytradesCalls(calls).map(c => c.payload.timestamp),
      [creationBound, Math.floor(newerTrade.timestampms / 1000), creationBound],
    );
    assert.deepEqual(fills.map(f => f.tradeId), ['920001']);
  });

  it('holds the retry resume cursor at an unpriced target trade so a later retry refreshes its fee_amount', async (t) => {
    const clock = useVirtualClock(t, { now: BASE_MS + 3600_000 });
    let attempt = 1;
    const adapter = createGeminiAdapter(keysPath, {
      sleep: async () => { attempt++; },
    });

    const unpricedTs = BASE_MS + 50_000;
    const baseTrades = buildMultiPageTrades(3, 50);
    // Trade at index 50 (Page 1, timestamp unpricedTs) matches order 777 but lacks fee_amount on Attempt 1,
    // while later trades on Pages 1–3 have newer timestamps.
    baseTrades[50] = makeTrade({
      tid: '905001',
      order_id: '777',
      amount: '0.5',
      fee_amount: undefined,
      timestampms: unpricedTs,
    });

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: '777', symbol: 'ETHUSD', timestampms: BASE_MS, executed_amount: '0.5' };
      }
      if (endpoint === '/v1/mytrades') {
        const sinceMs = payload.timestamp * 1000;
        const pool = attempt >= 2
          ? baseTrades.map((tr) => (tr.tid === '905001' ? { ...tr, fee_amount: '1.25' } : tr))
          : baseTrades;
        return pool.filter(tr => tr.timestampms >= sinceMs).slice(0, PAGE_SIZE);
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await clock.run(adapter.getOrderFills('777'));
    const mt = mytradesCalls(calls);

    // Attempt 1 scans 3 pages; Attempt 2 resumes at unpricedTs (not the Page 3 tail) and stops on 1 page.
    assert.equal(mt.length, 4);
    assert.equal(mt[3].payload.timestamp, Math.floor(unpricedTs / 1000));
    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, '905001');
    assert.equal(fills[0].netFee, 1.25);
  });

  it('still throws { incompleteFills: true } when fills remain short after all retries', async (t) => {
    const clock = useVirtualClock(t, { now: BASE_MS + 3600_000 });
    const adapter = createGeminiAdapter(keysPath);
    const allTrades = buildMultiPageTrades(3, 50);
    // Only 0.2 of 0.5 ever appears.
    allTrades[0] = makeTrade({ tid: '910001', order_id: '777', amount: '0.2', fee_amount: '0.50', timestampms: BASE_MS });

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: '777', symbol: 'ETHUSD', timestampms: BASE_MS, executed_amount: '0.5' };
      }
      if (endpoint === '/v1/mytrades') {
        const sinceMs = payload.timestamp * 1000;
        return allTrades.filter(tr => tr.timestampms >= sinceMs).slice(0, PAGE_SIZE);
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(
      clock.run(adapter.getOrderFills('777')),
      { incompleteFills: true, message: /fills incomplete for 777: 0\.2 of 0\.5/ },
    );

    // Attempt 1 scans 3 pages, Attempt 2 resumes at the tail (1 call), and the
    // final Attempt 3 rescans the 3-page window -> 7 calls total.
    assert.equal(mytradesCalls(calls).length, 7);
  });

  it('keeps getReconciliationFills scanning all pages to completion and marking truncated scans incomplete', async (t) => {
    const clock = useVirtualClock(t, { now: BASE_MS + 3600_000 });
    const adapter = createGeminiAdapter(keysPath);
    const allTrades = buildMultiPageTrades(3, 25);

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint !== '/v1/mytrades') throw new Error(`unexpected endpoint ${endpoint}`);
      const sinceMs = payload.timestamp * 1000;
      return allTrades.filter(tr => tr.timestampms >= sinceMs).slice(0, PAGE_SIZE);
    });

    const full = await clock.run(adapter.getReconciliationFills('ETH-USD', BASE_MS));
    assert.equal(mytradesCalls(calls).length, 3, 'reconciliation must scan all 3 pages');
    assert.equal(full.length, 2 * PAGE_SIZE + 25);
    assert.equal(full.incomplete, undefined);

    // Same-second saturation truncates the scan and must still be marked incomplete.
    const origWarn = console.warn;
    console.warn = () => {};
    let truncated;
    try {
      installFetchMock((endpoint) => {
        if (endpoint !== '/v1/mytrades') throw new Error(`unexpected endpoint ${endpoint}`);
        return Array.from({ length: PAGE_SIZE }, (_, i) =>
          makeTrade({ tid: String(500000 + i), symbol: 'ethusd', timestampms: BASE_MS }));
      });
      truncated = await clock.run(adapter.getReconciliationFills('ETH-USD', BASE_MS));
    } finally {
      console.warn = origWarn;
    }
    assert.equal(truncated.length, PAGE_SIZE);
    assert.equal(truncated.incomplete, true);
  });
});
