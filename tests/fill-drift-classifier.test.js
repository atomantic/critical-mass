// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createFillDriftClassifier } = require('../src/ledger/fill-drift-classifier');
const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';

const makeLogger = () => {
  /** @type {Array<{message: string, meta: any}>} */
  const warnings = [];
  return {
    warnings,
    warn(message, meta) {
      warnings.push({ message, meta });
    },
  };
};

describe('createFillDriftClassifier', () => {
  it('runs uncached lookups in bounded parallel batches up to concurrency', async () => {
    const logger = makeLogger();
    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);
    const otherFundTag = createEngineClientOrderId(EXCHANGE, 'ETH-USDC');

    let inFlight = 0;
    let maxInFlight = 0;
    /** @type {string[]} */
    const fetched = [];

    const classifier = createFillDriftClassifier({
      exchange: EXCHANGE,
      pair: PAIR,
      logger,
      concurrency: 4,
      isKnownToFund: (orderId) => orderId === 'known-1',
      getOrder: async (orderId) => {
        fetched.push(orderId);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        const idx = Number(orderId.split('-')[1]);
        return { clientOrderId: idx % 2 === 0 ? ownTag : otherFundTag };
      },
    });

    const orders = [
      { orderId: 'known-1' },
      ...Array.from({ length: 10 }, (_, i) => ({ orderId: `ord-${i}` })),
    ];

    const result = await classifier.classify(orders);
    assert.equal(maxInFlight, 4, 'should run up to concurrency lookups in flight at once');
    assert.equal(fetched.length, 10, 'should only fetch uncached orders');
    assert.deepEqual(
      result.own.map((o) => o.orderId),
      ['known-1', 'ord-0', 'ord-2', 'ord-4', 'ord-6', 'ord-8']
    );
    assert.deepEqual(
      result.foreign.map((o) => o.orderId),
      ['ord-1', 'ord-3', 'ord-5', 'ord-7', 'ord-9']
    );
    assert.deepEqual(result.unknown, []);
    assert.equal(logger.warnings.length, 0);

    // Subsequent sweep uses cached verdicts and issues zero exchange lookups.
    fetched.length = 0;
    const cached = await classifier.classify(orders);
    assert.equal(fetched.length, 0);
    assert.deepEqual(cached.own.map((o) => o.orderId), result.own.map((o) => o.orderId));
    assert.deepEqual(cached.foreign.map((o) => o.orderId), result.foreign.map((o) => o.orderId));
    assert.deepEqual(cached.unknown, []);
  });

  it('defaults concurrency to 8 for uncached lookups', async () => {
    const logger = makeLogger();
    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);

    let inFlight = 0;
    let maxInFlight = 0;

    const classifier = createFillDriftClassifier({
      exchange: EXCHANGE,
      pair: PAIR,
      logger,
      isKnownToFund: () => false,
      getOrder: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        return { clientOrderId: ownTag };
      },
    });

    const orders = Array.from({ length: 20 }, (_, i) => ({ orderId: `ord-${i}` }));
    const result = await classifier.classify(orders);
    assert.equal(maxInFlight, 8);
    assert.equal(result.own.length, 20);
    assert.equal(result.foreign.length, 0);
    assert.equal(result.unknown.length, 0);
  });

  it('isolates rejections and non-object payloads, logs warnings, and deprioritizes failed orders on retry', async () => {
    const logger = makeLogger();
    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);
    /** @type {string[]} */
    const lookupOrder = [];
    let sweep = 1;

    const classifier = createFillDriftClassifier({
      exchange: EXCHANGE,
      pair: PAIR,
      logger,
      maxLookupsPerSweep: 4,
      concurrency: 2,
      isKnownToFund: () => false,
      getOrder: async (orderId) => {
        lookupOrder.push(`${sweep}:${orderId}`);
        if (sweep === 1) {
          if (orderId === 'ord-reject') throw new Error('boom');
          if (orderId === 'ord-null') return /** @type {any} */ (null);
          if (orderId === 'ord-primitive') return /** @type {any} */ ('unexpected');
          return { clientOrderId: ownTag };
        }
        return { clientOrderId: ownTag };
      },
    });

    const orders = [
      { orderId: 'ord-reject' },
      { orderId: 'ord-null' },
      { orderId: 'ord-primitive' },
      { orderId: 'ord-ok' },
      { orderId: 'ord-untried-1' },
      { orderId: 'ord-untried-2' },
    ];

    const first = await classifier.classify(orders);
    assert.deepEqual(first.own.map((o) => o.orderId), ['ord-ok']);
    assert.deepEqual(first.foreign, []);
    assert.deepEqual(
      first.unknown.map((o) => o.orderId),
      ['ord-reject', 'ord-null', 'ord-primitive', 'ord-untried-1', 'ord-untried-2']
    );
    assert.equal(logger.warnings.length, 1);
    assert.match(logger.warnings[0].message, /ord-reject.*boom/);
    assert.deepEqual(logger.warnings[0].meta, { orderId: 'ord-reject', error: 'boom' });

    // On sweep 2, untried orders (0 failures) must run ahead of the 3 previously failed orders (1 failure).
    sweep = 2;
    lookupOrder.length = 0;
    const second = await classifier.classify(orders);
    assert.deepEqual(lookupOrder, [
      '2:ord-untried-1',
      '2:ord-untried-2',
      '2:ord-reject',
      '2:ord-null',
    ]);
    assert.deepEqual(
      second.own.map((o) => o.orderId),
      ['ord-reject', 'ord-null', 'ord-ok', 'ord-untried-1', 'ord-untried-2']
    );
    assert.deepEqual(second.unknown.map((o) => o.orderId), ['ord-primitive']);
  });

  it('respects maxLookupsPerSweep across batches', async () => {
    const logger = makeLogger();
    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);
    /** @type {string[]} */
    const fetched = [];

    const classifier = createFillDriftClassifier({
      exchange: EXCHANGE,
      pair: PAIR,
      logger,
      maxLookupsPerSweep: 5,
      concurrency: 3,
      isKnownToFund: () => false,
      getOrder: async (orderId) => {
        fetched.push(orderId);
        return { clientOrderId: ownTag };
      },
    });

    const orders = Array.from({ length: 9 }, (_, i) => ({ orderId: `ord-${i}` }));
    const result = await classifier.classify(orders);
    assert.deepEqual(fetched, ['ord-0', 'ord-1', 'ord-2', 'ord-3', 'ord-4']);
    assert.equal(result.own.length, 5);
    assert.equal(result.unknown.length, 4);
  });

  it('stops launching further batches when signal aborts mid-batch without throwing', async () => {
    const logger = makeLogger();
    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);
    const controller = new AbortController();
    /** @type {string[]} */
    const fetched = [];

    const classifier = createFillDriftClassifier({
      exchange: EXCHANGE,
      pair: PAIR,
      logger,
      concurrency: 3,
      isKnownToFund: () => false,
      getOrder: async (orderId) => {
        fetched.push(orderId);
        if (orderId === 'ord-1') controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { clientOrderId: ownTag };
      },
    });

    const orders = Array.from({ length: 8 }, (_, i) => ({ orderId: `ord-${i}` }));
    const result = await classifier.classify(orders, controller.signal);

    // Aborting during ord-1 stops further dispatches immediately before ord-2+ start.
    assert.deepEqual(fetched, ['ord-0', 'ord-1']);
    assert.deepEqual(result.own.map((o) => o.orderId), ['ord-0', 'ord-1']);
    assert.deepEqual(result.unknown.map((o) => o.orderId), ['ord-2', 'ord-3', 'ord-4', 'ord-5', 'ord-6', 'ord-7']);

    // Already-aborted signal launches zero lookups.
    fetched.length = 0;
    const preAborted = await classifier.classify([{ orderId: 'ord-99' }], controller.signal);
    assert.deepEqual(fetched, []);
    assert.deepEqual(preAborted.unknown.map((o) => o.orderId), ['ord-99']);
  });

  it('clamps invalid concurrency values to at least 1', async () => {
    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);
    for (const invalidConcurrency of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 0.4, 1.9]) {
      const logger = makeLogger();
      let inFlight = 0;
      let maxInFlight = 0;

      const classifier = createFillDriftClassifier({
        exchange: EXCHANGE,
        pair: PAIR,
        logger,
        concurrency: invalidConcurrency,
        isKnownToFund: () => false,
        getOrder: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 2));
          inFlight--;
          return { clientOrderId: ownTag };
        },
      });

      const orders = [{ orderId: 'a' }, { orderId: 'b' }, { orderId: 'c' }];
      const result = await classifier.classify(orders);
      assert.equal(maxInFlight, 1, `concurrency=${String(invalidConcurrency)} should clamp to 1`);
      assert.equal(result.own.length, 3);
    }
  });

  it('deduplicates repeated orderIds in pending so each order is fetched at most once per sweep', async () => {
    const logger = makeLogger();
    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);
    /** @type {string[]} */
    const fetched = [];

    const classifier = createFillDriftClassifier({
      exchange: EXCHANGE,
      pair: PAIR,
      logger,
      maxLookupsPerSweep: 2,
      concurrency: 4,
      isKnownToFund: () => false,
      getOrder: async (orderId) => {
        fetched.push(orderId);
        return { clientOrderId: orderId === 'dup' ? ownTag : null };
      },
    });

    const orders = [
      { orderId: 'dup', seq: 1 },
      { orderId: 'dup', seq: 2 },
      { orderId: 'other', seq: 3 },
    ];

    const result = await classifier.classify(orders);
    assert.deepEqual(fetched, ['dup', 'other']);
    assert.deepEqual(result.own, [
      { orderId: 'dup', seq: 1 },
      { orderId: 'dup', seq: 2 },
    ]);
    assert.deepEqual(result.foreign, [{ orderId: 'other', seq: 3 }]);
    assert.deepEqual(result.unknown, []);
  });

  it('falls back to point getOrder when Coinbase batch getOrders omits client_order_id while keeping definitive foreign batch hits', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const { fetchFixture } = require('./helpers/fetch-fixture');
    const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');

    const { privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const keysPath = path.join(os.tmpdir(), `coinbase-drift-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
    const originalFetch = global.fetch;

    const ownTag = createEngineClientOrderId(EXCHANGE, PAIR);
    const foreignTag = 'manual-external-bot-tag';
    let batchCalls = 0;
    /** @type {string[]} */
    const pointIds = [];

    try {
      global.fetch = fetchFixture(async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/v3/brokerage/orders/historical/batch') {
          batchCalls++;
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              has_next: false,
              orders: [
                {
                  order_id: 'ord-own-omitted',
                  product_id: PAIR,
                  side: 'BUY',
                  status: 'FILLED',
                  filled_size: '0.001',
                  filled_value: '50',
                  average_filled_price: '50000',
                  completion_percentage: '100',
                  total_fees: '0.05',
                  created_time: '2026-01-01T00:00:00.000Z',
                  // client_order_id omitted on batch row -> Coinbase adapter maps to null
                },
                {
                  order_id: 'ord-foreign-explicit',
                  product_id: PAIR,
                  side: 'BUY',
                  status: 'FILLED',
                  filled_size: '0.002',
                  filled_value: '100',
                  average_filled_price: '50000',
                  completion_percentage: '100',
                  total_fees: '0.1',
                  created_time: '2026-01-01T00:00:00.000Z',
                  client_order_id: foreignTag,
                },
                {
                  order_id: 'ord-foreign-omitted',
                  product_id: PAIR,
                  side: 'BUY',
                  status: 'FILLED',
                  filled_size: '0.003',
                  filled_value: '150',
                  average_filled_price: '50000',
                  completion_percentage: '100',
                  total_fees: '0.15',
                  created_time: '2026-01-01T00:00:00.000Z',
                },
              ],
            }),
          };
        }
        const match = parsed.pathname.match(/^\/api\/v3\/brokerage\/orders\/historical\/([^/]+)$/);
        assert.ok(match, `unexpected URL: ${url}`);
        const id = match[1];
        pointIds.push(id);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            order: {
              order_id: id,
              product_id: PAIR,
              side: 'BUY',
              status: 'FILLED',
              filled_size: '0.001',
              filled_value: '50',
              average_filled_price: '50000',
              completion_percentage: '100',
              total_fees: '0.05',
              created_time: '2026-01-01T00:00:00.000Z',
              ...(id === 'ord-own-omitted' ? { client_order_id: ownTag } : {}),
            },
          }),
        };
      });

      const adapter = createCoinbaseAdapter(keysPath);
      const logger = makeLogger();
      const classifier = createFillDriftClassifier({
        exchange: EXCHANGE,
        pair: PAIR,
        logger,
        isKnownToFund: () => false,
        getOrders: (ids) => adapter.getOrders(ids),
        getOrder: (id) => adapter.getOrder(id),
      });

      const orders = [
        { orderId: 'ord-own-omitted' },
        { orderId: 'ord-foreign-explicit' },
        { orderId: 'ord-foreign-omitted' },
      ];
      const first = await classifier.classify(orders);
      assert.equal(batchCalls, 1);
      assert.deepEqual(pointIds, ['ord-own-omitted', 'ord-foreign-omitted']);
      assert.deepEqual(first.own.map((o) => o.orderId), ['ord-own-omitted']);
      assert.deepEqual(first.foreign.map((o) => o.orderId), ['ord-foreign-explicit', 'ord-foreign-omitted']);
      assert.deepEqual(first.unknown, []);

      // Subsequent sweep reuses cached verdicts without re-querying exchange; own order is not cached foreign.
      batchCalls = 0;
      pointIds.length = 0;
      const second = await classifier.classify(orders);
      assert.equal(batchCalls, 0);
      assert.deepEqual(pointIds, []);
      assert.deepEqual(second.own.map((o) => o.orderId), ['ord-own-omitted']);
      assert.deepEqual(second.foreign.map((o) => o.orderId), ['ord-foreign-explicit', 'ord-foreign-omitted']);
      assert.deepEqual(second.unknown, []);
    } finally {
      global.fetch = originalFetch;
      if (fs.existsSync(keysPath)) fs.unlinkSync(keysPath);
    }
  });
});
