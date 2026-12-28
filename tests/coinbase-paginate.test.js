const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPairSync } = require('node:crypto');
const { isIncomplete, markIncomplete } = require('../src/adapters/base-adapter');
const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');
const { paginateCursor } = require('../src/adapters/coinbase/paginate');

const CREATE_DATE = Date.parse('2026-11-30T00:00:00Z');

test('every Coinbase paginated reader fails closed on a malformed page or cursor cycle', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coinbase-paginate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keysPath = path.join(dir, 'keys.json');
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
  const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
  const rawFill = {
    trade_id: 'trade-a', order_id: 'order-a', product_id: 'BTC-USDC', side: 'BUY',
    price: '50000', size: '0.01', trade_time: new Date(CREATE_DATE).toISOString(),
  };

  const readers = [
    {
      name: 'accounts',
      key: 'accounts',
      read: () => adapter.getAccountBalance('BTC'),
      row: { currency: 'BTC', type: 'ACCOUNT_TYPE_CRYPTO', available_balance: { value: '1' } },
      rejects: (error) => error.status === 'network' && error.endpoint === 'GET /api/v3/brokerage/accounts',
    },
    {
      name: 'client order lookup',
      key: 'orders',
      read: () => adapter.findOrderByClientOrderId('missing', 'BTC-USDC'),
      row: { order_id: 'order-a', client_order_id: 'other' },
      rejects: /lookup inconclusive/,
    },
    {
      name: 'open orders',
      key: 'orders',
      read: () => adapter.getOpenOrders('BTC-USDC'),
      row: { order_id: 'order-a', status: 'OPEN' },
      retainedId: 'orderId',
      retainedValue: 'order-a',
    },
    {
      name: 'order fills',
      key: 'fills',
      read: () => adapter.getOrderFills('order-a'),
      row: rawFill,
      rejects: (error) => error.incompleteFills === true,
    },
    {
      name: 'reconciliation fills',
      key: 'fills',
      read: () => adapter.getReconciliationFills('BTC-USDC', CREATE_DATE),
      row: rawFill,
      retainedId: 'tradeId',
      retainedValue: 'trade-a',
      rejectsCycle: /cursor repeated/,
    },
  ];

  for (const { name, key, read, row, retainedId, retainedValue, rejects, rejectsCycle } of readers) {
    for (const failure of ['malformed-page', 'malformed-row', 'cursor-cycle']) {
      await t.test(`${name}: ${failure}`, async (t) => {
        const cursors = [];
        t.mock.method(global, 'fetch', async (url) => {
          const cursor = new URL(url).searchParams.get('cursor');
          cursors.push(cursor);
          let page = { [key]: [row], has_next: true, cursor: 'a' };
          if (cursor === 'a') {
            if (failure === 'malformed-page') page = { [key]: {}, has_next: false };
            if (failure === 'malformed-row') page = { [key]: [null], has_next: false };
            if (failure === 'cursor-cycle') page = { [key]: [], has_next: true, cursor: 'b' };
          } else if (cursor === 'b') {
            page = { [key]: [], has_next: true, cursor: 'a' };
          }
          return { ok: true, status: 200, json: async () => page };
        });

        const isCycle = failure === 'cursor-cycle';
        const expectedError = rejects || (isCycle && rejectsCycle);
        if (expectedError) {
          await assert.rejects(read, expectedError);
        } else {
          const partial = await read();
          assert.equal(isIncomplete(partial), true);
          assert.deepEqual(partial.map(item => item[retainedId]), [retainedValue]);
        }
        assert.deepEqual(cursors, isCycle ? [null, 'a', 'b'] : [null, 'a']);
      });
    }
  }
});

test('paginator distinguishes an unmarked stop from an incomplete array', async () => {
  const fetchPage = async () => ({ orders: [{ order_id: 'order-a' }], has_next: true });
  const options = { itemsKey: 'orders', maxPages: 1, onMissingHasNext: 'throw', onBudget: 'throw' };
  const stopped = await paginateCursor(fetchPage, { ...options, onMissingCursor: 'stop' });
  const incomplete = await paginateCursor(fetchPage, { ...options, onMissingCursor: 'incomplete' });
  assert.equal(stopped.stoppedAt, 'missing-cursor');
  assert.equal(isIncomplete(stopped.items), false);
  assert.equal(isIncomplete(incomplete.items), true);
  assert.deepEqual(stopped.items, incomplete.items);
});

test('incomplete array marker preserves identity, enumeration, and serialization', () => {
  const rows = [{ orderId: 'order-a' }];
  assert.equal(isIncomplete(rows), false);
  assert.equal(isIncomplete(undefined), false);
  assert.equal(markIncomplete(rows, 'page-budget'), rows);
  assert.equal(isIncomplete(rows), true);
  assert.equal(rows.incompleteReason, 'page-budget');
  assert.deepEqual(Object.keys(rows), ['0']);
  assert.equal(JSON.stringify(rows), '[{"orderId":"order-a"}]');
});

test('paginateCursor supports combined findItem and filterItem with early exit and full-scan fallback', async () => {
  const baseOptions = {
    itemsKey: 'accounts',
    maxPages: 10,
    onMissingCursor: 'throw',
    onMissingHasNext: 'throw',
    onBudget: 'throw',
  };

  // Early exit: stops on page 1 when findItem matches, while still accumulating filterItem matches.
  const earlyCalls = [];
  const earlyResult = await paginateCursor(async (cursor) => {
    earlyCalls.push(cursor);
    if (!cursor) {
      return {
        accounts: [
          { currency: 'ETH', default: true },
          { currency: 'BTC', default: false, id: 'btc-1' },
          { currency: 'BTC', default: true, id: 'btc-default' },
        ],
        has_next: true,
        cursor: 'page-2',
      };
    }
    throw new Error('should not fetch page 2 after findItem match');
  }, {
    ...baseOptions,
    filterItem: a => a.currency === 'BTC',
    findItem: a => a.currency === 'BTC' && a.default === true,
  });

  assert.deepEqual(earlyCalls, ['']);
  assert.equal(earlyResult.match?.id, 'btc-default');
  assert.deepEqual(earlyResult.items.map(a => a.id), ['btc-1', 'btc-default']);

  // Fallback: when findItem never matches, accumulates filterItem matches across all pages.
  const fallbackCalls = [];
  const fallbackResult = await paginateCursor(async (cursor) => {
    fallbackCalls.push(cursor);
    if (!cursor) {
      return {
        accounts: [
          { currency: 'ETH', default: true },
          { currency: 'BTC', default: false, id: 'btc-1' },
        ],
        has_next: true,
        cursor: 'page-2',
      };
    }
    return {
      accounts: [
        { currency: 'BTC', default: false, id: 'btc-2' },
      ],
      has_next: false,
      cursor: '',
    };
  }, {
    ...baseOptions,
    filterItem: a => a.currency === 'BTC',
    findItem: a => a.currency === 'BTC' && a.default === true,
  });

  assert.deepEqual(fallbackCalls, ['', 'page-2']);
  assert.equal(fallbackResult.match, undefined);
  assert.deepEqual(fallbackResult.items.map(a => a.id), ['btc-1', 'btc-2']);

  // Existing callers passing findItem without filterItem still keep items empty.
  const findOnlyResult = await paginateCursor(async () => ({
    accounts: [{ id: 'a' }, { id: 'b' }],
    has_next: false,
    cursor: '',
  }), {
    ...baseOptions,
    findItem: a => a.id === 'b',
  });

  assert.deepEqual(findOnlyResult.match, { id: 'b' });
  assert.deepEqual(findOnlyResult.items, []);
});
