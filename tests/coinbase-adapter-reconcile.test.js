// @ts-check
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');
const fundPaths = require('../src/config/fund-paths');
const { loadPlacementIntents } = require('../src/storage/placement-intent-storage');
const { placeWithUnknownReconcile } = require('../src/storage/place-with-reconcile');

// ---------------------------------------------------------------------------
// #226 — reconcile an ambiguous 'unknown' order-POST outcome by client_order_id
//
// Two adapter-level building blocks the place-with-reconcile path relies on:
//   1. the 'unknown' error carries the deterministic client_order_id we sent;
//   2. findOrderByClientOrderId() locates that order on the exchange (or null).
// Harness mirrors coinbase-adapter-orders.test.js (real EC key, mocked fetch).
// ---------------------------------------------------------------------------

let keysPath;
let originalFetch;

const installFetchMock = (handler) => {
  const calls = [];
  global.fetch = fetchFixture(async (url, opts) => {
    const parsed = new URL(url);
    calls.push(parsed);
    const body = handler(parsed, opts, calls); // may throw
    return { ok: true, status: 200, statusText: 'OK', json: async () => body };
  });
  return { calls };
};

const networkError = (msg = 'socket disconnected', code = 'ECONNRESET') =>
  Object.assign(new Error(msg), { code });

beforeEach(() => {
  const { privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  keysPath = path.join(os.tmpdir(), `coinbase-test-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  if (keysPath && fs.existsSync(keysPath)) fs.unlinkSync(keysPath);
});

describe('coinbase unknown-outcome reconciliation (issue #226)', () => {
  it('attaches the submitted client_order_id to the unknown-outcome error', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    adapter.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001' });
    let sentClientOrderId;
    global.fetch = async (url, opts) => {
      sentClientOrderId = JSON.parse(opts.body).client_order_id;
      throw networkError();
    };

    await assert.rejects(
      () => adapter.placeLimitBuy('BTC-USDC', 1, 100),
      (err) => err instanceof Error && 'status' in err && 'unknownOutcome' in err && 'clientOrderId' in err && err.status === 'unknown'
        && err.unknownOutcome === true
        && typeof err.clientOrderId === 'string'
        && err.clientOrderId === sentClientOrderId
    );
  });

  it('finds an order by client_order_id and normalizes it like getOrder', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    const { calls } = installFetchMock((url) => {
      assert.equal(url.pathname, '/api/v3/brokerage/orders/historical/batch');
      assert.equal(url.searchParams.get('product_ids'), 'BTC-USDC');
      return {
        has_next: false,
        orders: [
          { order_id: 'other', client_order_id: 'nope', status: 'OPEN' },
          {
            order_id: 'real-1',
            client_order_id: 'coid-123',
            product_id: 'BTC-USDC',
            side: 'BUY',
            status: 'FILLED',
            filled_size: '0.01',
            filled_value: '500',
            average_filled_price: '50000',
            completion_percentage: '100',
          },
        ],
      };
    });

    const found = await adapter.findOrderByClientOrderId('coid-123', 'BTC-USDC');
    assert.equal(found.orderId, 'real-1');
    assert.equal(found.status, 'FILLED');
    assert.equal(found.filledSize, 0.01);
    assert.equal(found.filledValue, 500);
    assert.equal(found.averageFilledPrice, 50000);
    assert.equal(found.clientOrderId, 'coid-123');
    assert.equal(calls.length, 1);
  });

  it('returns null when no order carries the client_order_id', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    installFetchMock(() => ({ has_next: false, orders: [{ order_id: 'x', client_order_id: 'someone-else' }] }));

    const found = await adapter.findOrderByClientOrderId('missing', 'BTC-USDC');
    assert.equal(found, null);
  });

  it('follows encoded cursors with the product filter and normalizes a later partial order (#1731)', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    const cursor = 'older/+?=& orders';
    const { calls } = installFetchMock((url, _opts, requests) => {
      assert.equal(url.searchParams.get('product_ids'), 'BTC-USDC');
      assert.equal(url.searchParams.get('limit'), '100');
      if (requests.length === 1) return {
        orders: Array.from({ length: 100 }, (_, i) => ({ client_order_id: `newer-${i}` })),
        has_next: true, cursor,
      };
      assert.equal(url.searchParams.get('cursor'), cursor);
      return { has_next: true, cursor: 'unused', orders: [{
        client_order_id: 'target', order_id: 'older-open', product_id: 'BTC-USDC',
        side: 'BUY', status: 'OPEN', filled_size: '0.001', filled_value: '50',
        average_filled_price: '50000', completion_percentage: '10', total_fees: '0.25',
        created_time: '2026-10-20T00:00:00Z',
      }] };
    });
    assert.deepEqual(await adapter.findOrderByClientOrderId('target', 'BTC-USDC'), {
      orderId: 'older-open', productId: 'BTC-USDC', side: 'BUY', status: 'OPEN',
      filledSize: 0.001, filledValue: 50, averageFilledPrice: 50000,
      completionPercentage: 10, totalFees: 0.25, createdTime: '2026-10-20T00:00:00Z',
      clientOrderId: 'target',
    });
    assert.equal(calls.length, 2, 'a match stops scanning immediately');
  });

  it('returns null only after all no-match pages complete, including an unscoped lookup', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    const { calls } = installFetchMock((url, _opts, requests) => {
      assert.equal(url.searchParams.has('product_ids'), false);
      return requests.length === 1
        ? { orders: [], has_next: true, cursor: 'next' }
        : { orders: [], has_next: false };
    });
    assert.equal(await adapter.findOrderByClientOrderId('missing'), null);
    assert.equal(calls.length, 2);
  });

  const incompletePages = /** @type {const} */ ([
    ['network failure', () => { throw networkError(); }],
    ['repeated cursor', () => ({ orders: [], has_next: true, cursor: 'next' })],
    ['missing cursor', () => ({ orders: [], has_next: true })],
    ['blank cursor', () => ({ orders: [], has_next: true, cursor: '  ' })],
    ['non-string cursor', () => ({ orders: [], has_next: true, cursor: 123 })],
    ['missing orders', () => ({ has_next: false })],
    ['invalid orders', () => ({ orders: {}, has_next: false })],
    ['invalid order row', () => ({ orders: [null], has_next: false })],
    ['missing continuation flag', () => ({ orders: [] })],
    ['invalid continuation flag', () => ({ orders: [], has_next: 'false' })],
    ['null page', () => null],
  ]);
  for (const [name, secondPage] of incompletePages) {
    it(`keeps a later-page ${name} inconclusive`, async () => {
      const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
      const { calls } = installFetchMock((_url, _opts, requests) => requests.length === 1
        ? { orders: [], has_next: true, cursor: 'next' } : secondPage());
      await assert.rejects(() => adapter.findOrderByClientOrderId('missing', 'BTC-USDC'), /lookup inconclusive/);
      assert.equal(calls.length, name === 'network failure' ? 5 : 2);
    });
  }

  it('bounds a history scan to 64 pages without reporting absence', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    const { calls } = installFetchMock((_url, _opts, requests) => ({
      orders: [], has_next: true, cursor: `page-${requests.length}`,
    }));
    await assert.rejects(() => adapter.findOrderByClientOrderId('missing'), /inconclusive: exceeded 64-page/);
    assert.equal(calls.length, 64);
  });

  // An unbounded scan of a busy product's history never completes, so an
  // order that never landed could not be proven absent and the fund stayed blocked.
  it('scopes the scan to orders created around the dispatch time, so absence is provable', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    const placedAt = Date.parse('2026-11-10T00:18:56.581Z');
    const { calls } = installFetchMock(() => ({ orders: [{ client_order_id: 'other' }], has_next: false }));
    assert.equal(await adapter.findOrderByClientOrderId('missing', 'BTC-USDC', { placedAt }), null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].searchParams.get('start_date'), '2026-11-09T23:48:56.581Z');
    assert.equal(calls[0].searchParams.get('end_date'), '2026-11-10T00:48:56.581Z');
    assert.equal(calls[0].searchParams.get('product_ids'), 'BTC-USDC');
  });

  it('short-circuits an empty clientOrderId without any network call', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    let called = false;
    global.fetch = async () => { called = true; throw new Error('should not fetch'); };

    const found = await adapter.findOrderByClientOrderId('', 'BTC-USDC');
    assert.equal(found, null);
    assert.equal(called, false);
  });
});

describe('Coinbase client order lookup evidence (issue #2317)', () => {
  const exchange = 'coinbase';
  const pair = 'BTC-USDC';
  const terminalOrder = { order_id: 'placed-order', product_id: pair, side: 'BUY', status: 'CANCELLED' };

  const setUpPlacement = (t, order) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coinbase-lookup-intent-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(fundPaths, 'getExchangeDataDir', () => path.join(root, exchange));
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    adapter.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001' });
    let clientOrderId;
    const { calls } = installFetchMock((url, options) => {
      if (options.method === 'POST') {
        assert.equal(url.pathname, '/api/v3/brokerage/orders');
        clientOrderId = JSON.parse(options.body).client_order_id;
        throw networkError();
      }
      assert.equal(url.pathname, '/api/v3/brokerage/orders/historical/batch');
      return { has_next: false, orders: [{ ...order, client_order_id: clientOrderId }] };
    });
    const place = () => placeWithUnknownReconcile(adapter, pair, () => adapter.placeLimitBuy(pair, 1, 100), {
      retryDelaysMs: [],
      intent: { exchange, pair, action: 'entry_bid', side: 'buy', price: 100, size: 1 },
    });
    return { place, calls };
  };

  for (const [label, fields, diagnostic] of /** @type {const} */ ([
    ['missing order ID', { order_id: undefined, status: 'OPEN', filled_size: '0' }, 'order_id'],
    ['blank order ID', { order_id: ' ', status: 'OPEN', filled_size: '0' }, 'order_id'],
    ['missing fill size', {}, 'filled_size'],
    ['null fill size', { filled_size: null }, 'filled_size'],
    ['empty fill size', { filled_size: '' }, 'filled_size'],
    ['boolean fill size', { filled_size: false }, 'filled_size'],
    ['non-finite fill number', { filled_size: Infinity }, 'filled_size'],
    ['non-finite fill string', { filled_size: '1e309' }, 'filled_size'],
    ['negative fill number', { filled_size: -0.01 }, 'filled_size'],
    ['negative fill string', { filled_size: '-0.01' }, 'filled_size'],
    ['partially numeric fill size', { filled_size: '0.01oops' }, 'filled_size'],
    ['underflowing positive fill size', { filled_size: '1e-324' }, 'filled_size'],
    ['mismatched product', { product_id: 'ETH-USDC', filled_size: '0' }, 'product_id'],
  ])) {
    it(`keeps a placement pending after a match with ${label}`, async (t) => {
      const { place, calls } = setUpPlacement(t, { ...terminalOrder, ...fields });
      const result = await place();
      assert.equal(result.success, false);
      assert.equal(result.pending, true);
      assert.match(result.errorMessage, new RegExp(`lookup inconclusive:.*${diagnostic}`));
      const [intent] = loadPlacementIntents(exchange, pair);
      assert.equal(intent.status, 'unresolved');
      assert.ok(intent.clientOrderId);
      assert.equal((await place()).pending, true);
      assert.equal(calls.length, 2, 'the retained intent blocks a second dispatch');
    });
  }

  for (const filledSize of [0, '0', '0e-8']) {
    it(`resolves a cancelled placement with explicit fill size ${JSON.stringify(filledSize)}`, async (t) => {
      const { place, calls } = setUpPlacement(t, { ...terminalOrder, filled_size: filledSize });
      const result = await place();
      assert.equal(result.success, false);
      assert.equal(result.pending, undefined);
      assert.deepEqual(loadPlacementIntents(exchange, pair), []);
      assert.equal(calls.length, 2);
    });
  }
});

describe('coinbase fill-drift reconciliation (issue #609)', () => {
  it('reports fills when Coinbase marks a page as continued without a cursor', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    let calls = 0;
    global.fetch = fetchFixture(async (url) => {
      calls++;
      assert.equal(new URL(url).pathname, '/api/v3/brokerage/orders/historical/fills');
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          has_next: true,
          fills: [{
            trade_id: 'trade-609',
            order_id: 'order-609',
            product_id: 'BTC-USDC',
            side: 'BUY',
            price: '50000',
            size: '0.01',
            commission: '0.05',
            trade_time: '2026-09-20T00:00:00.000Z',
          }],
        }),
      };
    });

    const fills = await adapter.getReconciliationFills('BTC-USDC', Date.parse('2026-09-19T00:00:00.000Z'));

    assert.equal(calls, 1, 'cursorless response must terminate the sweep');
    assert.deepEqual(fills, [{
      tradeId: 'trade-609',
      orderId: 'order-609',
      side: 'buy',
      price: 50000,
      size: 0.01,
      quoteAmount: 500,
      fee: 0.05,
      feeCurrency: 'USDC',
      timestamp: Date.parse('2026-09-20T00:00:00.000Z'),
      liquidityIndicator: 'TAKER',
    }]);
  });
});

describe('coinbase reconciliation fill pagination', () => {
  const fill = (id) => ({ trade_id: id, order_id: `order-${id}`, side: 'SELL', price: '75000', size: '0.01', trade_time: '2026-11-10T00:18:50.000Z' });

  // List Fills returns only {fills, cursor}; reading its last page as truncated
  // left placement-evidence permanently inconclusive.
  it('treats an empty cursor without has_next as the complete last page', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    const { calls } = installFetchMock((_url, _opts, requests) => (requests.length === 1
      ? { fills: [fill('a')], cursor: 'next' }
      : { fills: [fill('b')], cursor: '' }));
    const fills = await adapter.getReconciliationFills('BTC-USDC', Date.parse('2026-11-10T00:00:00.000Z'));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].searchParams.get('cursor'), 'next');
    assert.deepEqual(fills.map(f => f.tradeId), ['a', 'b']);
    assert.notEqual(fills.incomplete, true);
  });

  for (const [name, page] of [
    ['an empty body', {}],
    ['an error body', { error: 'INTERNAL', message: 'try again' }],
    ['a non-array fills field', { fills: 'x', cursor: '' }],
    ['a page with no cursor field', { fills: [] }],
  ]) {
    it(`marks a later page with ${name} incomplete instead of complete`, async () => {
      const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
      installFetchMock((_url, _opts, requests) => (requests.length === 1 ? { fills: [fill('a')], cursor: 'next' } : page));
      const fills = await adapter.getReconciliationFills('BTC-USDC', Date.parse('2026-11-10T00:00:00.000Z'));
      assert.deepEqual(fills.map(f => f.tradeId), ['a']);
      assert.equal(fills.incomplete, true);
    });
  }

  it('still marks has_next=true without a cursor as incomplete', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    installFetchMock(() => ({ fills: [fill('a')], has_next: true, cursor: '' }));
    const fills = await adapter.getReconciliationFills('BTC-USDC', Date.parse('2026-11-10T00:00:00.000Z'));
    assert.equal(fills.incomplete, true);
  });
});

// Placement-evidence proves a stuck placement is absent from the open-order
// list, so a truncated list must say so instead of reading as "not resting".
describe('coinbase getOpenOrders pagination', () => {
  const rawOrder = (orderId) => ({
    order_id: orderId, product_id: 'BTC-USDC', side: 'SELL', status: 'OPEN', filled_size: '0',
    created_time: '2026-11-10T00:18:56Z',
    order_configuration: { limit_limit_gtc: { base_size: '0.01', limit_price: '75000' } },
  });

  it('follows cursors to the last page and returns a complete list', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    const { calls } = installFetchMock((url) => {
      assert.equal(url.searchParams.get('order_status'), 'OPEN');
      return url.searchParams.get('cursor') === 'c2'
        ? { has_next: false, orders: [rawOrder('b'), rawOrder('a')] }
        : { has_next: true, cursor: 'c2', orders: [rawOrder('a')] };
    });
    const orders = await adapter.getOpenOrders('BTC-USDC');
    assert.deepEqual(orders.map(o => o.orderId), ['a', 'b'], 'pages joined, repeated order dropped');
    assert.equal(orders.incomplete, undefined);
    assert.equal(calls.length, 2);
  });

  it('treats a single final page as the complete list', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    installFetchMock(() => ({ has_next: false, orders: [rawOrder('a')] }));
    const orders = await adapter.getOpenOrders('BTC-USDC');
    assert.equal(orders.length, 1);
    assert.equal(orders.incomplete, undefined);
  });

  it('marks the list incomplete when the continuation flag is missing or malformed', async () => {
    for (const page of [{ orders: [rawOrder('a')] }, { has_next: 'true', cursor: 'c2', orders: [rawOrder('a')] }]) {
      const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
      installFetchMock(() => page);
      const orders = await adapter.getOpenOrders('BTC-USDC');
      assert.equal(orders.length, 1);
      assert.equal(orders.incomplete, true);
    }
  });

  it('marks the list incomplete when more pages exist but no cursor is usable', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    installFetchMock(() => ({ has_next: true, cursor: '', orders: [rawOrder('a')] }));
    const orders = await adapter.getOpenOrders('BTC-USDC');
    assert.equal(orders.length, 1);
    assert.equal(orders.incomplete, true);
  });

  it('marks the list incomplete when a page carries no orders array', async () => {
    for (const page of [{ has_next: false }, { has_next: false, orders: null }]) {
      const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
      installFetchMock(() => page);
      const orders = await adapter.getOpenOrders('BTC-USDC');
      assert.equal(orders.length, 0);
      assert.equal(orders.incomplete, true);
    }
  });

  it('marks the list incomplete on a repeated cursor', async () => {
    const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
    installFetchMock(() => ({ has_next: true, cursor: 'same', orders: [rawOrder('a')] }));
    const orders = await adapter.getOpenOrders('BTC-USDC');
    assert.equal(orders.incomplete, true);
  });
});
