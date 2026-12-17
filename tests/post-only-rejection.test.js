// @ts-check
// Finding: three call sites string-matched post-only rejections with
// different, case-sensitive patterns. They now share isPostOnlyRejection.
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { useVirtualClock } = require('./virtual-clock');
const { createIsolatedDataDir } = require('./test-data-dir');

const isolatedData = createIsolatedDataDir('cm-post-only-rejection-test');
after(() => isolatedData.cleanup());

const { isPostOnlyRejection } = require('../src/shared-utils');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { loadPlacementIntents } = require('../src/storage/placement-intent-storage');
const { isEngineClientOrderId } = require('../src/engine/engine-client-order-id');

// Every regime placement carries this fund's tagged client order id; strip it
// to compare the remaining placement options.
const withoutClientId = (opts) => {
  if (!opts) return opts;
  const { clientOrderId, ...rest } = opts;
  assert.ok(isEngineClientOrderId(clientOrderId, 'gemini', 'BTC-USDC') || isEngineClientOrderId(clientOrderId, 'coinbase', 'BTC-USDC'), `tagged client order id expected, got ${clientOrderId}`);
  return rest;
};

const REJECTIONS = [
  'Invalid limit price for post-only order',
  'Crypto.com API error: POST_ONLY_REJ (code: 43005)',
  'POST_ONLY_REJ',
  'INVALID_LIMIT_PRICE_POST_ONLY',
  'Order would cross the book',
  'post only order rejected',
  'Post Only mode: would immediately match',
  'price is too aggressive',
  'MakerOrCancelWouldTake',
  'Order was cancelled (maker-or-cancel rejected)',
];

describe('isPostOnlyRejection', () => {
  it('recognises every adapter-style rejection text, case-insensitively', () => {
    for (const text of REJECTIONS) {
      assert.equal(isPostOnlyRejection(text), true, text);
      assert.equal(isPostOnlyRejection(text.toUpperCase()), true, text.toUpperCase());
      assert.equal(isPostOnlyRejection(new Error(text)), true, `Error(${text})`);
    }
  });

  it('rejects unrelated and empty input', () => {
    for (const v of ['insufficient funds', 'rate limited', '', null, undefined, new Error('boom')]) {
      assert.equal(isPostOnlyRejection(v), false, String(v));
    }
  });
});

describe('post-only rejection call paths', () => {
  describe('placeEntryBid post-only retry', () => {
    const entryConfig = (over = {}) => ({
      entryOffsetBps: 10, entryMaxRetries: 3, orderStaleMs: 30000, maxOpenOrders: 20, ...over,
    });

    it('retries after a post-only rejection with refreshed prices and succeeds on the second attempt', async (t) => {
      const clock = useVirtualClock(t);
      const buyPrices = [];
      let bidAskCalls = 0;
      const adapter = {
        placeLimitBuy: async (_p, _q, price, opts) => {
          buyPrices.push({ price, opts });
          return buyPrices.length === 1
            ? { success: false, errorMessage: 'POST_ONLY_REJ' }
            : { success: true, orderId: 'entry-retry-2' };
        },
        getBidAsk: async () => { bidAskCalls++; return { bid: 99000, ask: 99010 }; },
        getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      };
      const exec = createOrderExecutor('coinbase', entryConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
      try {
        const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
        assert.equal(result.success, true);
        assert.equal(result.orderId, 'entry-retry-2');
        assert.equal(buyPrices.length, 2);
        assert.equal(bidAskCalls, 1, 'fresh prices fetched once for the retry');
        assert.ok(buyPrices[1].price < buyPrices[0].price, `retry price ${buyPrices[1].price} should derive from the refreshed bid, not ${buyPrices[0].price}`);
        assert.ok(buyPrices[1].price <= 99000, 'retry price is at or below the refreshed bid');
        assert.deepEqual(withoutClientId(buyPrices[1].opts), { postOnly: true });
      } finally {
        exec.clearTimers();
      }
    });

    /** @returns {Error} Crypto.com's adapter throws its post-only rejection. */
    const cryptocomRejection = () => Object.assign(
      new Error('Crypto.com API error: POST_ONLY_REJ (code: 43005)'),
      { code: 43005, responseData: { code: 43005, message: 'POST_ONLY_REJ' } },
    );

    it('retries at a fresh price when the adapter throws the post-only rejection', async (t) => {
      const clock = useVirtualClock(t);
      const prices = [];
      const adapter = {
        placeLimitBuy: async (_p, _q, price) => {
          prices.push(price);
          if (prices.length === 1) throw cryptocomRejection();
          assert.equal(loadPlacementIntents('cryptocom', 'BTC-USD').length, 1, 'the rejected attempt left no intent behind');
          return { success: true, orderId: 'entry-retry-2' };
        },
        getBidAsk: async () => ({ bid: 99000, ask: 99010 }),
        getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      };
      const exec = createOrderExecutor('cryptocom', entryConfig(), exchangeAdapterFixture(adapter), 'BTC-USD');
      try {
        const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
        assert.equal(result.orderId, 'entry-retry-2');
        assert.equal(prices.length, 2);
        assert.ok(prices[1] <= 99000, 'retry price derives from the refreshed bid');
        assert.deepEqual(loadPlacementIntents('cryptocom', 'BTC-USD'), []);
      } finally {
        exec.clearTimers();
      }
    });

    it('reports a thrown post-only rejection as a failure once retries run out', async (t) => {
      const clock = useVirtualClock(t);
      let buyCalls = 0;
      const adapter = {
        placeLimitBuy: async () => { buyCalls++; throw cryptocomRejection(); },
        getBidAsk: async () => ({ bid: 100000, ask: 100010 }),
      };
      const exec = createOrderExecutor('cryptocom', entryConfig({ entryMaxRetries: 2 }), exchangeAdapterFixture(adapter), 'BTC-USD');
      const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
      assert.equal(buyCalls, 3);
      assert.deepEqual(result, { success: false, errorMessage: 'Crypto.com API error: POST_ONLY_REJ (code: 43005)' });
      assert.deepEqual(loadPlacementIntents('cryptocom', 'BTC-USD'), []);
    });

    it('rethrows any other thrown placement error without retrying', async () => {
      let buyCalls = 0;
      const failure = Object.assign(new Error('Crypto.com API 400: Bad Request (INVALID_PRICE)'), { status: 400 });
      const adapter = {
        placeLimitBuy: async () => { buyCalls++; throw failure; },
        getBidAsk: async () => assert.fail('must not fetch fresh prices'),
      };
      const exec = createOrderExecutor('cryptocom', entryConfig(), exchangeAdapterFixture(adapter), 'BTC-USD');
      await assert.rejects(exec.placeEntryBid(1000, 100000, 100010), (err) => err === failure);
      assert.equal(buyCalls, 1);
      assert.deepEqual(loadPlacementIntents('cryptocom', 'BTC-USD'), []);
    });

    it('holds an ambiguous outcome pending even when its text mentions post-only', async (t) => {
      const clock = useVirtualClock(t);
      let buyCalls = 0;
      const adapter = {
        placeLimitBuy: async () => {
          buyCalls++;
          throw Object.assign(new Error('unknown outcome: POST_ONLY_REJ'), { status: 'unknown', unknownOutcome: true });
        },
        findOrderByClientOrderId: async () => { throw new Error('lookup unavailable'); },
        getBidAsk: async () => assert.fail('must not fetch fresh prices'),
      };
      // A separate pair: the held intent blocks every later placement on its fund.
      const exec = createOrderExecutor('cryptocom', entryConfig(), exchangeAdapterFixture(adapter), 'ETH-USD');
      const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
      assert.equal(result.pending, true);
      assert.equal(buyCalls, 1);
      assert.equal(loadPlacementIntents('cryptocom', 'ETH-USD').length, 1, 'the intent stays until the order is reconciled');
    });

    it('stops retrying after entryMaxRetries and reports the rejection', async (t) => {
      const clock = useVirtualClock(t);
      let buyCalls = 0;
      let bidAskCalls = 0;
      const adapter = {
        placeLimitBuy: async () => { buyCalls++; return { success: false, errorMessage: 'POST_ONLY_REJ' }; },
        getBidAsk: async () => { bidAskCalls++; return { bid: 100000, ask: 100010 }; },
      };
      const exec = createOrderExecutor('coinbase', entryConfig({ entryMaxRetries: 2 }), exchangeAdapterFixture(adapter), 'BTC-USDC');
      const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
      assert.equal(result.success, false);
      assert.equal(result.errorMessage, 'POST_ONLY_REJ');
      assert.equal(buyCalls, 3, 'initial attempt plus entryMaxRetries retries');
      assert.equal(bidAskCalls, 2);
    });

    it('makes only the initial placement on a post-only rejection when entryMaxRetries is zero', async (t) => {
      const clock = useVirtualClock(t);
      let buyCalls = 0;
      let bidAskCalls = 0;
      const adapter = {
        placeLimitBuy: async () => { buyCalls++; return { success: false, errorMessage: 'POST_ONLY_REJ' }; },
        getBidAsk: async () => { bidAskCalls++; return { bid: 100000, ask: 100010 }; },
      };
      const exec = createOrderExecutor('coinbase', entryConfig({ entryMaxRetries: 0 }), exchangeAdapterFixture(adapter), 'BTC-USDC');
      const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
      assert.equal(buyCalls, 1);
      assert.equal(bidAskCalls, 0);
      assert.equal(result.success, false);
      assert.equal(result.errorMessage, 'POST_ONLY_REJ');
    });

    it('makes only the initial placement on immediate exchange cancellation when entryMaxRetries is zero', async (t) => {
      const clock = useVirtualClock(t);
      let buyCalls = 0;
      let bidAskCalls = 0;
      const adapter = {
        placeLimitBuy: async () => { buyCalls++; return { success: true, orderId: `cancelled-entry-${buyCalls}` }; },
        getBidAsk: async () => { bidAskCalls++; return { bid: 100000, ask: 100010 }; },
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }),
      };
      const exec = createOrderExecutor('coinbase', entryConfig({ entryMaxRetries: 0 }), exchangeAdapterFixture(adapter), 'BTC-USDC');
      try {
        const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
        assert.equal(buyCalls, 1);
        assert.equal(bidAskCalls, 0);
        assert.equal(result.success, false);
        assert.equal(result.errorMessage, 'Order immediately cancelled by exchange (post-only)');
      } finally {
        exec.clearTimers();
      }
    });

    it('retains an acknowledged fill when the first status reports a zero-fill cancellation', async (t) => {
      const clock = useVirtualClock(t);
      let buyCalls = 0;
      const adapter = {
        placeLimitBuy: async () => {
          buyCalls++;
          return { success: true, orderId: 'partial-entry', filledSize: 0.002 };
        },
        getBidAsk: async () => assert.fail('an executed order must not be retried'),
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }),
      };
      const exec = createOrderExecutor('gemini', entryConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
      try {
        const result = await clock.run(exec.placeEntryBid(1000, 100000, 100010));
        assert.equal(result.success, true);
        assert.equal(buyCalls, 1);
        assert.equal(exec.getPendingOrdersList()[0].filledSize, 0.002);
      } finally {
        exec.clearTimers();
      }
    });

    it('does not retry a non-post-only failure', async () => {
      let buyCalls = 0;
      let bidAskCalls = 0;
      const adapter = {
        placeLimitBuy: async () => { buyCalls++; return { success: false, errorMessage: 'insufficient funds' }; },
        getBidAsk: async () => { bidAskCalls++; return { bid: 100000, ask: 100010 }; },
      };
      const exec = createOrderExecutor('coinbase', entryConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
      const result = await exec.placeEntryBid(1000, 100000, 100010);
      assert.equal(result.success, false);
      assert.equal(result.errorMessage, 'insufficient funds');
      assert.equal(buyCalls, 1);
      assert.equal(bidAskCalls, 0);
    });
  });
});
