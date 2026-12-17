// @ts-check
/**
 * Ambiguous order-placement contract (issue #427).
 *
 * A placement whose transport fails, or whose response cannot be decoded, has
 * an UNKNOWN outcome: the exchange may already hold the order. Treating that as
 * an ordinary failure is what produces an untracked live order and, on the next
 * engine tick, a second placement against the same capital.
 *
 * Every adapter must therefore:
 *   1. throw status:'unknown' / unknownOutcome:true carrying the client order
 *      id it actually sent (market AND limit placements),
 *   2. expose findOrderByClientOrderId so place-with-reconcile can resolve it,
 *   3. return null from that lookup ONLY on a positive "no such order" signal —
 *      an inconclusive lookup must throw, never read as absent,
 *   4. leave non-placement endpoints and definitive rejections unchanged.
 *
 * All exchange traffic is stubbed; no live API is contacted.
 */
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { useVirtualClock } = require('./virtual-clock');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');
const { placeWithUnknownReconcile } = require('../src/storage/place-with-reconcile');
const fundPaths = require('../src/config/fund-paths');
const placementIntents = require('../src/storage/placement-intent-storage');

let keysPath;
let originalFetch;

beforeEach(() => {
  keysPath = path.join(os.tmpdir(), `ambiguous-placement-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(keysPath, { force: true });
});

const stubProduct = (adapter) => {
  adapter.getProductIncrements = async () => ({
    baseIncrement: '0.001',
    quoteIncrement: '0.01',
    baseMinSize: '0.01',
  });
  adapter.getCurrentPrice = async () => 100;
};

const textResponse = (body, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  statusText: ok ? 'OK' : 'Error',
  text: async () => body,
  json: async () => JSON.parse(body),
});

/**
 * Per-exchange bindings for the shared contract below. Each case knows how to
 * recognize its placement request and how to shape a lookup response, so the
 * expectations themselves stay identical across exchanges.
 */
const cases = [
  {
    name: 'gemini',
    pair: 'BTCUSD',
    create: createGeminiAdapter,
    isPlacement: (url) => String(url).includes('/v1/order/new'),
    isLookup: (url) => String(url).includes('/v1/order/status'),
    // Gemini signs the payload into a base64 header rather than the body.
    sentClientOrderId: (options) =>
      JSON.parse(Buffer.from(options.headers['X-GEMINI-PAYLOAD'], 'base64').toString()).client_order_id,
    lookupClientOrderId: (options) =>
      JSON.parse(Buffer.from(options.headers['X-GEMINI-PAYLOAD'], 'base64').toString()).client_order_id,
    acceptedBuy: () => textResponse(JSON.stringify({ order_id: '55501' })),
    liveOrder: (clientOrderId) => textResponse(JSON.stringify({
      order_id: '55501', client_order_id: clientOrderId, symbol: 'btcusd', side: 'buy',
      is_live: true, is_cancelled: false, executed_amount: '0', original_amount: '0.019',
      avg_execution_price: '0', timestampms: 1700000000000,
    })),
    notFound: () => textResponse(JSON.stringify({ result: 'error', reason: 'OrderNotFound' }), { ok: false, status: 404 }),
    inconclusive: () => textResponse(JSON.stringify({ result: 'error', reason: 'RateLimit' }), { ok: false, status: 429 }),
    undecodable: () => textResponse('<html>504 gateway timeout</html>'),
    nonPlacement: (adapter) => adapter.cancelOrder('55501'),
    expectedOrderId: '55501',
  },
  {
    name: 'cryptocom',
    pair: 'BTC-USD',
    create: createCryptocomAdapter,
    isPlacement: (url, options) => JSON.parse(options.body).method === 'private/create-order',
    isLookup: (url, options) => JSON.parse(options.body).method === 'private/get-order-detail',
    sentClientOrderId: (options) => JSON.parse(options.body).params.client_oid,
    lookupClientOrderId: (options) => JSON.parse(options.body).params.client_oid,
    acceptedBuy: () => textResponse(JSON.stringify({ code: 0, result: { order_id: '55501' } })),
    liveOrder: (clientOrderId) => textResponse(JSON.stringify({
      code: 0,
      result: { order_info: {
        order_id: '55501', client_oid: clientOrderId, instrument_name: 'BTC_USD', side: 'BUY',
        status: 'ACTIVE', quantity: '0.019', cumulative_quantity: '0', avg_price: '0',
        create_time: 1700000000000,
      } },
    })),
    notFound: () => textResponse(JSON.stringify({ code: 40401, message: 'NOT_FOUND' })),
    inconclusive: () => textResponse(JSON.stringify({ code: 42901, message: 'TOO_MANY_REQUESTS' })),
    undecodable: () => textResponse('<html>504 gateway timeout</html>'),
    nonPlacement: (adapter) => adapter.cancelOrder('55501'),
    expectedOrderId: '55501',
  },
];

for (const c of cases) {
  describe(`${c.name} ambiguous placement contract (issue #427)`, () => {
    /** Capture what the adapter sent, and drive the response per request. */
    const install = (respond) => {
      const placements = [];
      const lookups = [];
      global.fetch = async (url, options = {}) => {
        if (c.isPlacement(url, options)) {
          placements.push(c.sentClientOrderId(options));
          return respond('placement', placements.length);
        }
        if (c.isLookup(url, options)) {
          lookups.push(c.lookupClientOrderId(options));
          return respond('lookup', lookups.length, lookups[lookups.length - 1]);
        }
        throw new Error(`unexpected request ${url}`);
      };
      return { placements, lookups };
    };

    it('sends the supplied limit-buy client order id and generates one when omitted', async () => {
      const adapter = c.create(keysPath);
      stubProduct(adapter);
      const { placements } = install(c.acceptedBuy);

      const suppliedId = 'Caller-Limit-Buy-2225';
      const supplied = await adapter.placeLimitBuy(c.pair, 0.019, 100, { clientOrderId: suppliedId });
      const generated = await adapter.placeLimitBuy(c.pair, 0.019, 100);

      assert.equal(supplied.success, true);
      assert.equal(generated.success, true);
      assert.equal(supplied.clientOrderId, suppliedId);
      assert.match(generated.clientOrderId, /^[\da-f]{32}$/);
      assert.deepEqual(placements, [suppliedId, generated.clientOrderId]);
    });

    it('surfaces a lost limit-buy response as an unknown outcome carrying the client order id', async () => {
      const adapter = c.create(keysPath);
      stubProduct(adapter);
      const { placements } = install(() => { throw new Error('ETIMEDOUT'); });

      await assert.rejects(
        () => adapter.placeLimitBuy(c.pair, 0.019, 100),
        (err) => err instanceof Error && 'status' in err && 'unknownOutcome' in err && 'clientOrderId' in err && err.status === 'unknown' && err.unknownOutcome === true && err.clientOrderId === placements[0]
      );
      assert.equal(placements.length, 1);
    });

    it('treats an undecodable 200 on a placement as unknown, not as a clean failure', async () => {
      const adapter = c.create(keysPath);
      stubProduct(adapter);
      const { placements } = install(() => c.undecodable());

      await assert.rejects(
        () => adapter.placeLimitSell(c.pair, 0.019, 100),
        (err) => {
          assert.ok(err instanceof Error);
          assert.ok('status' in err);
          assert.ok('unknownOutcome' in err);
          assert.ok('clientOrderId' in err);
          assert.equal(err.status, 'unknown');
          assert.equal(err.unknownOutcome, true);
          assert.equal(err.clientOrderId, placements[0]);
          assert.match(err.message, /undecodable response/);
          return true;
        }
      );
    });

    it('leaves a non-placement request as an ordinary network error', async () => {
      const adapter = c.create(keysPath);
      global.fetch = async () => { throw new Error('socket hang up'); };

      await assert.rejects(
        () => c.nonPlacement(adapter),
        (err) => err instanceof Error && 'status' in err && err.status === 'network' && ('unknownOutcome' in err ? err.unknownOutcome : undefined) === undefined
      );
    });

    it('findOrderByClientOrderId adopts the accepted order the exchange really holds', async () => {
      const adapter = c.create(keysPath);
      install((kind, _n, clientOrderId) => {
        assert.equal(kind, 'lookup');
        return c.liveOrder(clientOrderId);
      });

      const found = await adapter.findOrderByClientOrderId('coid-427', c.pair);
      assert.equal(found.orderId, c.expectedOrderId);
      assert.equal(found.status, 'OPEN');
    });

    it('findOrderByClientOrderId returns null only on a positive not-found signal', async () => {
      const adapter = c.create(keysPath);
      install(() => c.notFound());

      assert.equal(await adapter.findOrderByClientOrderId('coid-427', c.pair), null);
      // No id to look up is likewise "nothing to reconcile", with no API call.
      global.fetch = async () => { throw new Error('must not fetch'); };
      assert.equal(await adapter.findOrderByClientOrderId('', c.pair), null);
    });

    it('findOrderByClientOrderId throws on an inconclusive lookup instead of reporting absent', async (t) => {
      const clock = useVirtualClock(t); // the adapter retries the lookup on its backoff delays
      const adapter = c.create(keysPath);
      install(() => c.inconclusive());

      await assert.rejects(() => clock.run(adapter.findOrderByClientOrderId('coid-427', c.pair)));
    });

    for (const value of [null, false, 0, '']) {
      it(`keeps a placement pending when a successful lookup has invalid payload ${JSON.stringify(value)}`, async () => {
        const adapter = c.create(keysPath);
        stubProduct(adapter);
        const { placements } = install((kind) => {
          if (kind === 'placement') throw new Error('socket hang up');
          return textResponse(JSON.stringify(c.name === 'cryptocom' ? { code: 0, result: value } : value));
        });
        const result = await placeWithUnknownReconcile(adapter, c.pair,
          () => adapter.placeLimitBuy(c.pair, 0.019, 100), []);
        assert.equal(result.pending, true);
        assert.equal(result.success, false);
        assert.equal(placements.length, 1);
      });
    }

    it('reconciles an ambiguous placement into the live order without placing a second one', async () => {
      const adapter = c.create(keysPath);
      stubProduct(adapter);
      const { placements, lookups } = install((kind, attempt, clientOrderId) => {
        if (kind === 'placement') throw new Error('socket hang up');
        assert.equal(clientOrderId, placements[0], 'lookup must use the id we actually sent');
        return c.liveOrder(clientOrderId);
      });

      const result = await placeWithUnknownReconcile(
        adapter,
        c.pair,
        () => adapter.placeLimitBuy(c.pair, 0.019, 100),
        []
      );

      assert.equal(result.success, true);
      assert.ok('reconciled' in result);
      assert.equal(result.reconciled, true);
      assert.equal(result.orderId, c.expectedOrderId);
      assert.equal(placements.length, 1, 'the order must never be submitted twice');
      assert.equal(lookups.length, 1);
    });

    it('adopts a cancelled order that executed partially instead of dropping the bought asset', async () => {
      const adapter = c.create(keysPath);
      stubProduct(adapter);
      const { placements } = install((kind) => {
        if (kind === 'placement') throw new Error('socket hang up');
        return textResponse(JSON.stringify(c.name === 'gemini' ? {
          order_id: '55501', is_live: false, is_cancelled: true,
          executed_amount: '0.01', original_amount: '0.019',
          avg_execution_price: '100', timestampms: 1700000000000,
        } : { code: 0, result: { order_info: {
          order_id: '55501', status: 'CANCELED', quantity: '0.019',
          cumulative_quantity: '0.01', avg_price: '100', create_time: 1700000000000,
        } } }));
      });
      const result = await placeWithUnknownReconcile(adapter, c.pair,
        () => adapter.placeLimitBuy(c.pair, 0.019, 100), []);
      assert.equal(result.success, true);
      assert.ok('reconciled' in result);
      assert.equal(result.reconciled, true);
      assert.equal(result.orderId, '55501');
      assert.equal(placements.length, 1);
    });

    it('reports a clean failure only when the exchange positively never got the order', async () => {
      const adapter = c.create(keysPath);
      stubProduct(adapter);
      const { placements } = install((kind) => {
        if (kind === 'placement') throw new Error('socket hang up');
        return c.notFound();
      });

      const result = await placeWithUnknownReconcile(
        adapter,
        c.pair,
        () => adapter.placeLimitBuy(c.pair, 0.019, 100),
        []
      );

      assert.equal(result.success, false);
      assert.equal(placements.length, 1);
    });

    it('keeps an unresolved placement unresolved when the reconcile lookup itself fails', async (t) => {
      const clock = useVirtualClock(t); // the reconcile lookup retries on its backoff delays
      const adapter = c.create(keysPath);
      stubProduct(adapter);
      const { placements } = install((kind) => {
        if (kind === 'placement') throw new Error('socket hang up');
        return c.inconclusive();
      });

      // An inconclusive lookup must NOT collapse into a plain success:false —
      // that is the shape callers read as "safe to re-place". It comes back
      // marked `pending`, and (when the placement is fund-scoped) leaves a
      // durable intent that refuses the next placement outright (#472).
      const result = await clock.run(placeWithUnknownReconcile(
        adapter,
        c.pair,
        () => adapter.placeLimitBuy(c.pair, 0.019, 100),
        []
      ));
      assert.equal(result.success, false);
      assert.equal(result.pending, true, 'an inconclusive reconcile stays pending, never a clean failure');
      assert.equal(placements.length, 1);
    });
  });
}

describe('cryptocom definitive rejection stays an ordinary failure (issue #427)', () => {
  it('does not convert a non-zero response code into an unknown outcome', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    stubProduct(adapter);
    global.fetch = fetchFixture(async () => textResponse(JSON.stringify({ code: 213, message: 'INVALID_PRICE' })));

    await assert.rejects(
      () => adapter.placeLimitBuy('BTC-USD', 0.019, 100),
      (err) => err instanceof Error &&
        (!('unknownOutcome' in err) || err.unknownOutcome === undefined) && /INVALID_PRICE/.test(err.message)
    );
  });
});

describe('Crypto.com internal fault on a placement is an unknown outcome (issue #3180)', () => {
  const exchange = 'cryptocom';
  const pair = 'BTC-USD';
  const cryptocom = cases.find(c => c.name === exchange);
  const opts = { retryDelaysMs: [], intent: { exchange, pair, action: 'entry_bid', side: 'buy', price: 100, size: 0.019 } };
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cryptocom-internal-fault-'));
    mock.method(fundPaths, 'getExchangeDataDir', () => path.join(root, exchange));
  });
  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Answer the placement with `body`/`http`, and any lookup through `lookup`. */
  const install = (body, http, lookup) => {
    const sent = [];
    const lookups = [];
    global.fetch = fetchFixture(async (_url, options = {}) => {
      const { method, params } = parseFixtureJson(options.body);
      if (method === 'private/create-order') {
        sent.push(params.client_oid);
        return textResponse(JSON.stringify(body), http);
      }
      assert.equal(method, 'private/get-order-detail');
      lookups.push(params.client_oid);
      return lookup(params.client_oid);
    });
    const adapter = createCryptocomAdapter(keysPath);
    stubProduct(adapter);
    const place = () => placeWithUnknownReconcile(adapter, pair, () => adapter.placeLimitBuy(pair, 0.019, 100), opts);
    return { sent, lookups, place };
  };

  for (const [label, body, http] of [
    ['HTTP 400', { message: 'Internal error' }, { ok: false, status: 400 }],
    ['HTTP 200 envelope', { code: 50001, message: 'ERR_INTERNAL' }, {}],
  ]) {
    it(`${label}: adopts the order the exchange holds`, async () => {
      const { sent, lookups, place } = install(body, http, cryptocom.liveOrder);
      const result = await place();
      assert.equal(result.success, true);
      assert.equal(result.orderId, '55501');
      assert.equal(sent.length, 1, 'never submitted twice');
      assert.deepEqual(lookups, sent, 'looked up by the id we sent');
      assert.deepEqual(placementIntents.loadPlacementIntents(exchange, pair), []);
    });

    it(`${label}: fails cleanly when the exchange never got the order`, async () => {
      const { sent, lookups, place } = install(body, http, cryptocom.notFound);
      const result = await place();
      assert.equal(result.success, false);
      assert.equal(result.pending, undefined);
      assert.equal(sent.length, 1);
      assert.deepEqual(lookups, sent);
      assert.deepEqual(placementIntents.loadPlacementIntents(exchange, pair), []);
    });

    it(`${label}: stays pending and blocks the fund when the lookup fails`, async (t) => {
      const clock = useVirtualClock(t); // the lookup retries on its backoff delays
      const { sent, place } = install(body, http, cryptocom.inconclusive);
      const result = await clock.run(place());
      assert.equal(result.success, false);
      assert.equal(result.pending, true);
      assert.equal(placementIntents.loadPlacementIntents(exchange, pair).length, 1);
      assert.equal((await clock.run(place())).pending, true);
      assert.equal(sent.length, 1, 'the next placement is refused before dispatch');
    });
  }

  for (const body of [
    { code: 43005, message: 'POST_ONLY_REJ' },
    { code: 306, message: 'INSUFFICIENT_AVAILABLE_BALANCE' },
    { code: 40004, message: 'Missing or invalid argument' },
  ]) {
    for (const http of [{ ok: false, status: 400 }, {}]) {
      it(`${body.message} over HTTP ${http.status ?? 200} stays a definite rejection`, async () => {
        const { sent, place } = install(body, http, () => assert.fail('a definite rejection needs no lookup'));
        await assert.rejects(place(), (err) => err instanceof Error
          && !('unknownOutcome' in err) && err.message.includes(body.message));
        assert.equal(sent.length, 1);
        assert.deepEqual(placementIntents.loadPlacementIntents(exchange, pair), []);
      });
    }
  }
});

describe('Crypto.com ambiguous terminal execution quantity keeps durable intent (issue #1732)', () => {
  const exchange = 'cryptocom';
  const pair = 'BTC-USD';
  const makeLookup = (clientOrderId, fields) => textResponse(JSON.stringify({ code: 0, result: { order_info: {
    order_id: '55501', client_oid: clientOrderId, instrument_name: 'BTC_USD', side: 'BUY',
    status: 'CANCELED', quantity: '0.019', avg_price: '100', create_time: 1700000000000,
    ...fields,
  } } }));

  const withDurableFixture = async (run) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cryptocom-quantity-intent-'));
    mock.method(fundPaths, 'getExchangeDataDir', () => path.join(root, exchange));
    try {
      await run();
    } finally {
      mock.restoreAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  for (const [label, fields] of [
    ['missing', {}], ['null', { cumulative_quantity: null }], ['empty', { cumulative_quantity: '' }],
    ['boolean', { cumulative_quantity: false }], ['non-finite', { cumulative_quantity: 'Infinity' }],
    ['negative', { cumulative_quantity: '-0.01' }], ['partially numeric', { cumulative_quantity: '0.01oops' }],
    ['underflowing positive', { cumulative_quantity: '1e-324' }],
  ]) {
    it(`${label} terminal execution quantity stays pending and blocks a second placement after reload`, async () => {
      await withDurableFixture(async () => {
        const adapter = createCryptocomAdapter(keysPath);
        stubProduct(adapter);
        let placements = 0;
        global.fetch = fetchFixture(async (url, options = {}) => {
          const method = parseFixtureJson(options.body).method;
          if (method === 'private/create-order') {
            placements++;
            throw new Error('socket hang up');
          }
          if (method === 'private/get-order-detail') {
            const clientOrderId = parseFixtureJson(options.body).params.client_oid;
            return makeLookup(clientOrderId, fields);
          }
          throw new Error(`unexpected request ${url}`);
        });
        const opts = { retryDelaysMs: [], intent: { exchange, pair, action: 'entry_bid', side: 'buy', price: 100, size: 0.019 } };
        const first = await placeWithUnknownReconcile(adapter, pair,
          () => adapter.placeLimitBuy(pair, 0.019, 100), opts);
        assert.equal(first.pending, true);
        assert.equal(first.success, false);
        assert.equal(placementIntents.loadPlacementIntents(exchange, pair).length, 1);

        // A different process sees the on-disk unresolved intent and refuses
        // before dispatch, even though the exchange reply had an order id.
        const pendingRows = placementIntents.loadPlacementIntents(exchange, pair);
        placementIntents.savePlacementIntents(pendingRows.map(row => ({ ...row, instanceId: 'restarted-process' })), exchange, pair);
        const second = await placeWithUnknownReconcile(adapter, pair,
          () => adapter.placeLimitBuy(pair, 0.019, 100), opts);
        assert.equal(second.pending, true);
        assert.equal(placements, 1);
        assert.equal(placementIntents.loadPlacementIntents(exchange, pair).length, 1);
      });
    });
  }

  it('supports compatibility quantity only when canonical is absent and preserves explicit zero', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    global.fetch = fetchFixture(async (_url, options = {}) => {
      const clientOrderId = parseFixtureJson(options.body).params.client_oid;
      return makeLookup(clientOrderId, { filled_quantity: '0' });
    });
    assert.equal((await adapter.findOrderByClientOrderId('coid-zero', pair)).filledSize, 0);

    global.fetch = fetchFixture(async (_url, options = {}) => {
      const clientOrderId = parseFixtureJson(options.body).params.client_oid;
      return makeLookup(clientOrderId, { filled_quantity: '0.01' });
    });
    const found = await adapter.findOrderByClientOrderId('coid-partial', pair);
    assert.equal(found.filledSize, 0.01);
    assert.equal(found.status, 'CANCELLED');

    global.fetch = fetchFixture(async (_url, options = {}) => {
      const clientOrderId = parseFixtureJson(options.body).params.client_oid;
      return makeLookup(clientOrderId, { cumulative_quantity: '', filled_quantity: '0.01' });
    });
    await assert.rejects(() => adapter.findOrderByClientOrderId('coid-canonical-invalid', pair), /invalid cumulative_quantity/);
  });

  for (const [label, fields, expectedSuccess] of [
    ['explicit numeric zero', { cumulative_quantity: 0 }, false],
    ['explicit string zero', { cumulative_quantity: '0' }, false],
    ['explicit scientific zero', { cumulative_quantity: '0e-8' }, false],
    ['positive partial fill', { cumulative_quantity: '0.01' }, true],
  ]) {
    it(`${label} resolves through the durable placement boundary`, async () => {
      await withDurableFixture(async () => {
        const adapter = createCryptocomAdapter(keysPath);
        stubProduct(adapter);
        let placements = 0;
        global.fetch = fetchFixture(async (url, options = {}) => {
          const method = parseFixtureJson(options.body).method;
          if (method === 'private/create-order') {
            placements++;
            throw new Error('socket hang up');
          }
          if (method === 'private/get-order-detail') {
            return makeLookup(parseFixtureJson(options.body).params.client_oid, fields);
          }
          throw new Error(`unexpected request ${url}`);
        });
        let adopted = 0;
        const result = await placeWithUnknownReconcile(adapter, pair,
          () => adapter.placeLimitBuy(pair, 0.019, 100), {
            retryDelaysMs: [],
            intent: { exchange, pair, action: 'entry_bid', side: 'buy', price: 100, size: 0.019 },
            onAccepted: () => { adopted++; },
          });
        assert.equal(result.success, expectedSuccess);
        assert.equal(result.pending, undefined);
        assert.equal(adopted, expectedSuccess ? 1 : 0);
        assert.equal(placements, 1);
        assert.equal(placementIntents.loadPlacementIntents(exchange, pair).length, 0);
      });
    });
  }
});
