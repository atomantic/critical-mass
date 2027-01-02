// @ts-check
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');

// ---------------------------------------------------------------------------
// Test harness
//
// The adapter signs a JWT with an EC private key before calling fetch, so the
// test writes a freshly-generated prime256v1 key to a temp keys file and mocks
// global.fetch to return canned /accounts pages (issue #208C).
// ---------------------------------------------------------------------------

let keysPath;
let originalFetch;

/**
 * Mock global.fetch. `handler(url, calls)` returns a response body (ok:200).
 * @param {(url: URL, calls: URL[]) => any} handler
 * @returns {{calls: URL[]}}
 */
const installFetchMock = (handler) => {
  const calls = [];
  global.fetch = fetchFixture(async (url) => {
    const parsed = new URL(url);
    calls.push(parsed);
    const body = handler(parsed, calls);
    return { ok: true, status: 200, statusText: 'OK', json: async () => body };
  });
  return { calls };
};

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

const makeAccount = (currency, value, overrides = {}) => ({
  currency,
  type: 'ACCOUNT_TYPE_CRYPTO',
  available_balance: { value: String(value) },
  hold: { value: '0' },
  ...overrides,
});

describe('coinbase getAccountBalance pagination (issue #208C)', () => {
  it('accumulates matching accounts across pages and terminates on has_next:false even if a cursor is echoed', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const pages = {
      '': { accounts: [makeAccount('BTC', 0)], cursor: 'CUR1', has_next: true },
      // Final page echoes a non-empty cursor but has_next:false — must still stop.
      'CUR1': { accounts: [makeAccount('BTC', 1.5)], cursor: 'CUR2', has_next: false },
    };
    const { calls } = installFetchMock((url) => {
      const cursor = url.searchParams.get('cursor') || '';
      return pages[cursor];
    });

    const bal = await adapter.getAccountBalance('BTC');
    assert.equal(calls.length, 2, 'should request exactly two pages');
    // Prefers the account with a positive balance across the accumulated pages.
    assert.equal(bal.available, 1.5);
    assert.equal(bal.total, 1.5);
  });

  it('does not loop forever when the API repeats the same cursor', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock(() => ({
      accounts: [makeAccount('BTC', 0)],
      cursor: 'STUCK',
      has_next: true,
    }));

    await assert.rejects(
      () => adapter.getAccountBalance('BTC'),
      { status: 'network', message: /missing or repeated cursor/ },
    );
    assert.equal(calls.length, 2, 'should stop once the cursor repeats');
  });

  it('stops a multi-page cursor cycle when a cursor is seen again', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock((url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) return { accounts: [], cursor: 'A', has_next: true };
      if (cursor === 'A') return { accounts: [], cursor: 'B', has_next: true };
      return { accounts: [], cursor: 'A', has_next: true };
    });

    await assert.rejects(
      () => adapter.getAccountBalance('BTC'),
      { status: 'network', message: /missing or repeated cursor/ },
    );
    assert.equal(calls.length, 3);
  });

  it('rejects a missing or non-array accounts field as a network error', async () => {
    for (const body of [{ has_next: false }, { accounts: {}, has_next: false }]) {
      const adapter = createCoinbaseAdapter(keysPath);
      installFetchMock(() => body);
      await assert.rejects(
        () => adapter.getAccountBalance('BTC'),
        { status: 'network', endpoint: 'GET /api/v3/brokerage/accounts', message: /expected accounts array/ },
      );
    }
  });

  it('rejects a missing cursor when Coinbase reports another page', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    installFetchMock(() => ({ accounts: [], has_next: true }));
    await assert.rejects(
      () => adapter.getAccountBalance('BTC'),
      { status: 'network', message: /missing or repeated cursor/ },
    );
  });

  it('rejects when the page budget is exhausted before pagination completes', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock((_url, allCalls) => ({ accounts: [], cursor: `page-${allCalls.length}`, has_next: true }));
    await assert.rejects(
      () => adapter.getAccountBalance('BTC'),
      { status: 'network', endpoint: 'GET /api/v3/brokerage/accounts', message: /exceeded 1000-page limit/ },
    );
    assert.equal(calls.length, 1000);
  });

  it('encodeURIComponent-encodes an opaque cursor containing =, +, /', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const rawCursor = 'a=b+c/d';
    const { calls } = installFetchMock((url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) return { accounts: [], cursor: rawCursor, has_next: true };
      // The decoded cursor must round-trip to the exact raw token.
      assert.equal(cursor, rawCursor);
      return { accounts: [makeAccount('BTC', 2)], has_next: false };
    });

    const bal = await adapter.getAccountBalance('BTC');
    assert.equal(calls.length, 2);
    // Raw query string must contain the percent-encoded cursor, not the raw one.
    assert.ok(calls[1].search.includes(encodeURIComponent(rawCursor)));
    assert.equal(bal.available, 2);
  });
});

describe('coinbase getAccountBalance account selection & numeric safety (#2841)', () => {
  it('prefers the default trading portfolio over a secondary non-default dust account', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    installFetchMock(() => ({
      accounts: [
        makeAccount('USDC', '0.0001', { default: false }),
        makeAccount('USDC', '2500.50', { default: true, hold: { value: '100.25' } }),
      ],
      has_next: false,
    }));

    const bal = await adapter.getAccountBalance('USDC');
    assert.deepEqual(bal, { available: 2500.5, hold: 100.25, total: 2600.75 });
  });

  it('still selects the default trading portfolio when it has zero balance and a secondary portfolio has dust', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    installFetchMock(() => ({
      accounts: [
        makeAccount('BTC', '0.00001', { default: false }),
        makeAccount('BTC', '0', { default: true }),
      ],
      has_next: false,
    }));

    const bal = await adapter.getAccountBalance('BTC');
    assert.deepEqual(bal, { available: 0, hold: 0, total: 0 });
  });

  it('supports ACCOUNT_TYPE_FIAT accounts (USD/EUR/GBP) and prefers them over vaults', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    installFetchMock(() => ({
      accounts: [
        makeAccount('USD', '9999', { type: 'ACCOUNT_TYPE_VAULT', default: false }),
        makeAccount('USD', '450.75', { type: 'ACCOUNT_TYPE_FIAT', default: false, hold: { value: '50.25' } }),
      ],
      has_next: false,
    }));

    const bal = await adapter.getAccountBalance('USD');
    assert.deepEqual(bal, { available: 450.75, hold: 50.25, total: 501 });

    // And prefers default fiat over non-default fiat with balance.
    installFetchMock(() => ({
      accounts: [
        makeAccount('EUR', '10', { type: 'ACCOUNT_TYPE_FIAT', default: false }),
        makeAccount('EUR', '500', { type: 'ACCOUNT_TYPE_FIAT', default: true }),
      ],
      has_next: false,
    }));

    const eur = await adapter.getAccountBalance('EUR');
    assert.deepEqual(eur, { available: 500, hold: 0, total: 500 });
  });

  it('never propagates NaN from non-numeric balance fields', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    installFetchMock(() => ({
      accounts: [
        makeAccount('BTC', 'NaN', { default: true, hold: { value: 'not-a-number' } }),
      ],
      has_next: false,
    }));

    const bal = await adapter.getAccountBalance('BTC');
    assert.deepEqual(bal, { available: 0, hold: 0, total: 0 });
    assert.ok(Number.isFinite(bal.available));
    assert.ok(Number.isFinite(bal.hold));
    assert.ok(Number.isFinite(bal.total));
  });
});

describe('coinbase getFeeRates', () => {
  it('reads the spot fee tier from the transaction summary', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock(() => ({
      total_volume: 804913.37,
      fee_tier: { pricing_tier: 'Advanced 3', taker_fee_rate: '0.0015', maker_fee_rate: '0.001' },
    }));
    assert.deepEqual(await adapter.getFeeRates('BTC-USDC'), { makerRate: 0.001, takerRate: 0.0015, tier: 'Advanced 3' });
    assert.equal(calls[0].pathname, '/api/v3/brokerage/transaction_summary');
    assert.equal(calls[0].searchParams.get('product_type'), 'SPOT');
  });

  it('rejects a summary with no fee tier', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    installFetchMock(() => ({ total_volume: 0 }));
    await assert.rejects(() => adapter.getFeeRates('BTC-USDC'), /Invalid account fee rate/);
  });
});

describe('coinbase getAccountBalance early-exit discovery & UUID cache', () => {
  it('stops paginating on page 1 when a default spot account is found', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock((url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        return {
          accounts: [
            makeAccount('USDC', '1234.56', { uuid: 'uuid-usdc-default', default: true, hold: { value: '10.44' } }),
          ],
          cursor: 'PAGE2',
          has_next: true,
        };
      }
      throw new Error('should not fetch page 2 after default spot account is found');
    });

    const bal = await adapter.getAccountBalance('USDC');
    assert.equal(calls.length, 1);
    assert.deepEqual(bal, { available: 1234.56, hold: 10.44, total: 1245 });
  });

  it('falls back to full-scan selection priority when no default spot account exists', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock((url) => {
      const cursor = url.searchParams.get('cursor') || '';
      if (!cursor) {
        return {
          accounts: [
            makeAccount('USD', '500', { uuid: 'uuid-vault', type: 'ACCOUNT_TYPE_VAULT', default: true }),
            makeAccount('USD', '0', { uuid: 'uuid-fiat-empty', type: 'ACCOUNT_TYPE_FIAT', default: false }),
          ],
          cursor: 'PAGE2',
          has_next: true,
        };
      }
      return {
        accounts: [
          makeAccount('USD', '250', { uuid: 'uuid-fiat-funded', type: 'ACCOUNT_TYPE_FIAT', default: false }),
        ],
        has_next: false,
      };
    });

    // Default non-spot vault outranks non-default spot in the existing priority chain,
    // and only after scanning all pages (since no default spot account existed).
    const bal = await adapter.getAccountBalance('USD');
    assert.equal(calls.length, 2);
    assert.deepEqual(bal, { available: 500, hold: 0, total: 500 });
  });

  it('caches the resolved account UUID and uses direct GET /accounts/{uuid} on subsequent reads', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const uuid = 'acct/usdc+default=1';
    let directValue = '500.25';
    /** @type {Array<{url: URL, auth: string}>} */
    const requests = [];

    global.fetch = fetchFixture(async (url, options) => {
      const parsed = new URL(url);
      const headers = /** @type {Record<string, string>} */ (options?.headers || {});
      requests.push({ url: parsed, auth: headers.Authorization || '' });
      if (parsed.pathname === '/api/v3/brokerage/accounts') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            accounts: [makeAccount('USDC', '400', { uuid, default: true })],
            cursor: 'PAGE2',
            has_next: true,
          }),
        };
      }
      if (parsed.pathname === `/api/v3/brokerage/accounts/${encodeURIComponent(uuid)}`) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            account: makeAccount('USDC', directValue, { uuid, default: true, hold: { value: '25.75' } }),
          }),
        };
      }
      throw new Error(`Unexpected path: ${parsed.pathname}`);
    });

    const first = await adapter.getAccountBalance('USDC');
    assert.deepEqual(first, { available: 400, hold: 0, total: 400 });

    const second = await adapter.getAccountBalance('USDC');
    assert.deepEqual(second, { available: 500.25, hold: 25.75, total: 526 });

    directValue = '610';
    const third = await adapter.getAccountBalance('USDC');
    assert.deepEqual(third, { available: 610, hold: 25.75, total: 635.75 });

    assert.equal(requests.length, 3);
    assert.equal(requests[0].url.pathname, '/api/v3/brokerage/accounts');
    assert.equal(requests[1].url.pathname, `/api/v3/brokerage/accounts/${encodeURIComponent(uuid)}`);
    assert.equal(requests[2].url.pathname, `/api/v3/brokerage/accounts/${encodeURIComponent(uuid)}`);
    assert.ok(requests[1].auth.startsWith('Bearer '));
  });

  it('skips caching when account omits uuid or has blank uuid', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock(() => ({
      accounts: [makeAccount('BTC', '1.25', { uuid: '   ', default: true })],
      has_next: false,
    }));

    assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 1.25, hold: 0, total: 1.25 });
    assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 1.25, hold: 0, total: 1.25 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].pathname, '/api/v3/brokerage/accounts');
    assert.equal(calls[1].pathname, '/api/v3/brokerage/accounts');
  });

  it('evicts cached UUID and falls back to paginated discovery on HTTP 404', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    let activeUuid = 'uuid-old';
    /** @type {string[]} */
    const paths = [];

    global.fetch = fetchFixture(async (url) => {
      const parsed = new URL(url);
      paths.push(parsed.pathname);
      if (parsed.pathname === '/api/v3/brokerage/accounts') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            accounts: [makeAccount('BTC', '2.5', { uuid: activeUuid, default: true })],
            has_next: false,
          }),
        };
      }
      if (parsed.pathname === '/api/v3/brokerage/accounts/uuid-old') {
        return {
          ok: false,
          status: 404,
          statusText: 'Not Found',
          json: async () => ({ message: 'account not found' }),
        };
      }
      if (parsed.pathname === '/api/v3/brokerage/accounts/uuid-new') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            account: makeAccount('BTC', '3.0', { uuid: 'uuid-new', default: true }),
          }),
        };
      }
      throw new Error(`Unexpected path: ${parsed.pathname}`);
    });

    // 1. Discover uuid-old
    assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 2.5, hold: 0, total: 2.5 });

    // 2. uuid-old returns 404 -> evict and re-discover uuid-new
    activeUuid = 'uuid-new';
    assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 2.5, hold: 0, total: 2.5 });

    // 3. Subsequent read uses uuid-new directly
    assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 3, hold: 0, total: 3 });

    assert.deepEqual(paths, [
      '/api/v3/brokerage/accounts',
      '/api/v3/brokerage/accounts/uuid-old',
      '/api/v3/brokerage/accounts',
      '/api/v3/brokerage/accounts/uuid-new',
    ]);
  });

  it('evicts cached UUID and falls back on missing, malformed, mismatched, or incomplete direct account payloads', async () => {
    for (const badPayload of [
      {},
      { account: null },
      { account: makeAccount('ETH', '99', { uuid: 'uuid-stale', default: true }) },
      { account: makeAccount('BTC', '99', { uuid: 'uuid-other', default: true }) },
      { account: makeAccount('BTC', '99', { default: true }) },
      { account: makeAccount('BTC', '99', { uuid: 'uuid-stale', default: false }) },
      { account: makeAccount('BTC', '99', { uuid: 'uuid-stale', default: true, type: 'ACCOUNT_TYPE_VAULT' }) },
      { account: makeAccount('BTC', '99', { uuid: 'uuid-stale', default: true, available_balance: undefined }) },
      { account: makeAccount('BTC', '', { uuid: 'uuid-stale', default: true }) },
      { account: makeAccount('BTC', 'NaN', { uuid: 'uuid-stale', default: true }) },
      { account: makeAccount('BTC', 'Infinity', { uuid: 'uuid-stale', default: true }) },
      { account: makeAccount('BTC', '99', { uuid: 'uuid-stale', default: true, hold: undefined }) },
      { account: makeAccount('BTC', '99', { uuid: 'uuid-stale', default: true, hold: { value: '' } }) },
      { account: makeAccount('BTC', '99', { uuid: 'uuid-stale', default: true, hold: { value: 'not-a-number' } }) },
    ]) {
      const adapter = createCoinbaseAdapter(keysPath);
      /** @type {string[]} */
      const paths = [];
      let discoveryCount = 0;

      global.fetch = fetchFixture(async (url) => {
        const parsed = new URL(url);
        paths.push(parsed.pathname);
        if (parsed.pathname === '/api/v3/brokerage/accounts') {
          discoveryCount += 1;
          const uuid = discoveryCount === 1 ? 'uuid-stale' : 'uuid-fresh';
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              accounts: [makeAccount('BTC', '4.2', { uuid, default: true })],
              has_next: false,
            }),
          };
        }
        if (parsed.pathname === '/api/v3/brokerage/accounts/uuid-stale') {
          return { ok: true, status: 200, statusText: 'OK', json: async () => badPayload };
        }
        if (parsed.pathname === '/api/v3/brokerage/accounts/uuid-fresh') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ account: makeAccount('BTC', '5.5', { uuid: 'uuid-fresh', default: true }) }),
          };
        }
        throw new Error(`Unexpected path: ${parsed.pathname}`);
      });

      assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 4.2, hold: 0, total: 4.2 });
      assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 4.2, hold: 0, total: 4.2 });
      assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 5.5, hold: 0, total: 5.5 });
      assert.deepEqual(paths, [
        '/api/v3/brokerage/accounts',
        '/api/v3/brokerage/accounts/uuid-stale',
        '/api/v3/brokerage/accounts',
        '/api/v3/brokerage/accounts/uuid-fresh',
      ]);
    }
  });

  it('does not cache funded non-default spot fallbacks when balance shifts to another spot account', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    let read = 0;
    /** @type {string[]} */
    const paths = [];

    global.fetch = fetchFixture(async (url) => {
      const parsed = new URL(url);
      paths.push(parsed.pathname);
      if (parsed.pathname !== '/api/v3/brokerage/accounts') {
        throw new Error(`Should not issue direct lookup for fallback account: ${parsed.pathname}`);
      }
      read += 1;
      const accounts = read === 1
        ? [
          makeAccount('USDC', '150', { uuid: 'uuid-spot-a', default: false }),
          makeAccount('USDC', '0', { uuid: 'uuid-spot-b', default: false }),
        ]
        : [
          makeAccount('USDC', '0', { uuid: 'uuid-spot-a', default: false }),
          makeAccount('USDC', '425.5', { uuid: 'uuid-spot-b', default: false, hold: { value: '24.5' } }),
        ];
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ accounts, has_next: false }) };
    });

    assert.deepEqual(await adapter.getAccountBalance('USDC'), { available: 150, hold: 0, total: 150 });
    assert.deepEqual(await adapter.getAccountBalance('USDC'), { available: 425.5, hold: 24.5, total: 450 });
    assert.deepEqual(paths, ['/api/v3/brokerage/accounts', '/api/v3/brokerage/accounts']);
  });

  it('does not cache vault or empty fallback selections when a default spot account later appears', async () => {
    for (const initialAccounts of [
      [makeAccount('USD', '500', { uuid: 'uuid-vault', type: 'ACCOUNT_TYPE_VAULT', default: true })],
      [makeAccount('USD', '0', { uuid: 'uuid-empty-spot', type: 'ACCOUNT_TYPE_FIAT', default: false })],
    ]) {
      const adapter = createCoinbaseAdapter(keysPath);
      let discovery = 0;
      /** @type {string[]} */
      const paths = [];

      global.fetch = fetchFixture(async (url) => {
        const parsed = new URL(url);
        paths.push(parsed.pathname);
        if (parsed.pathname === '/api/v3/brokerage/accounts') {
          discovery += 1;
          const accounts = discovery === 1
            ? initialAccounts
            : [
              ...initialAccounts,
              makeAccount('USD', '750', { uuid: 'uuid-fiat-default', type: 'ACCOUNT_TYPE_FIAT', default: true }),
            ];
          return { ok: true, status: 200, statusText: 'OK', json: async () => ({ accounts, has_next: false }) };
        }
        if (parsed.pathname === '/api/v3/brokerage/accounts/uuid-fiat-default') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              account: makeAccount('USD', '800', { uuid: 'uuid-fiat-default', type: 'ACCOUNT_TYPE_FIAT', default: true }),
            }),
          };
        }
        throw new Error(`Unexpected path: ${parsed.pathname}`);
      });

      const first = await adapter.getAccountBalance('USD');
      assert.equal(first.available, Number(initialAccounts[0].available_balance.value));
      assert.deepEqual(await adapter.getAccountBalance('USD'), { available: 750, hold: 0, total: 750 });
      assert.deepEqual(await adapter.getAccountBalance('USD'), { available: 800, hold: 0, total: 800 });
      assert.deepEqual(paths, [
        '/api/v3/brokerage/accounts',
        '/api/v3/brokerage/accounts',
        '/api/v3/brokerage/accounts/uuid-fiat-default',
      ]);
    }
  });

  it('evicts cached default when it becomes non-default or vault and discovers the new preferred account', async () => {
    for (const staleOverride of [
      { default: false },
      { type: 'ACCOUNT_TYPE_VAULT', default: true },
    ]) {
      const adapter = createCoinbaseAdapter(keysPath);
      let discovery = 0;
      /** @type {string[]} */
      const paths = [];

      global.fetch = fetchFixture(async (url) => {
        const parsed = new URL(url);
        paths.push(parsed.pathname);
        if (parsed.pathname === '/api/v3/brokerage/accounts') {
          discovery += 1;
          const accounts = discovery === 1
            ? [makeAccount('USDC', '100', { uuid: 'uuid-a', default: true })]
            : [
              makeAccount('USDC', '0', { uuid: 'uuid-a', ...staleOverride }),
              makeAccount('USDC', '320', { uuid: 'uuid-b', default: true, hold: { value: '30' } }),
            ];
          return { ok: true, status: 200, statusText: 'OK', json: async () => ({ accounts, has_next: false }) };
        }
        if (parsed.pathname === '/api/v3/brokerage/accounts/uuid-a') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              account: makeAccount('USDC', '0', { uuid: 'uuid-a', ...staleOverride }),
            }),
          };
        }
        if (parsed.pathname === '/api/v3/brokerage/accounts/uuid-b') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              account: makeAccount('USDC', '350', { uuid: 'uuid-b', default: true, hold: { value: '0' } }),
            }),
          };
        }
        throw new Error(`Unexpected path: ${parsed.pathname}`);
      });

      assert.deepEqual(await adapter.getAccountBalance('USDC'), { available: 100, hold: 0, total: 100 });
      assert.deepEqual(await adapter.getAccountBalance('USDC'), { available: 320, hold: 30, total: 350 });
      assert.deepEqual(await adapter.getAccountBalance('USDC'), { available: 350, hold: 0, total: 350 });
      assert.deepEqual(paths, [
        '/api/v3/brokerage/accounts',
        '/api/v3/brokerage/accounts/uuid-a',
        '/api/v3/brokerage/accounts',
        '/api/v3/brokerage/accounts/uuid-b',
      ]);
    }
  });

  it('propagates auth and server errors on direct UUID lookup without masking via full scan', async () => {
    for (const status of [401, 403, 500]) {
      const adapter = createCoinbaseAdapter(keysPath, { sleep: async () => {} });
      /** @type {string[]} */
      const paths = [];

      global.fetch = fetchFixture(async (url) => {
        const parsed = new URL(url);
        paths.push(parsed.pathname);
        if (parsed.pathname === '/api/v3/brokerage/accounts') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              accounts: [makeAccount('USDC', '100', { uuid: 'uuid-keep', default: true })],
              has_next: false,
            }),
          };
        }
        return {
          ok: false,
          status,
          statusText: 'Error',
          json: async () => ({ message: `status ${status}` }),
        };
      });

      await adapter.getAccountBalance('USDC');
      await assert.rejects(() => adapter.getAccountBalance('USDC'), { status });
      // Must NOT fall back to /api/v3/brokerage/accounts after the initial discovery.
      assert.equal(paths.filter(p => p === '/api/v3/brokerage/accounts').length, 1);
    }
  });

  it('clears cached account UUIDs when API keys rotate', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    let currentUuid = 'uuid-key-a';
    /** @type {string[]} */
    const paths = [];

    global.fetch = fetchFixture(async (url) => {
      const parsed = new URL(url);
      paths.push(parsed.pathname);
      if (parsed.pathname === '/api/v3/brokerage/accounts') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            accounts: [makeAccount('USDC', '100', { uuid: currentUuid, default: true })],
            has_next: false,
          }),
        };
      }
      if (parsed.pathname === `/api/v3/brokerage/accounts/${currentUuid}`) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            account: makeAccount('USDC', '200', { uuid: currentUuid, default: true }),
          }),
        };
      }
      throw new Error(`Unexpected path: ${parsed.pathname}`);
    });

    await adapter.getAccountBalance('USDC');
    await adapter.getAccountBalance('USDC');

    // Rotate API key in keysPath (different key name changes both key and file size).
    const existing = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
    fs.writeFileSync(keysPath, JSON.stringify({
      name: 'organizations/test/apiKeys/rotated-key-b',
      privateKey: existing.privateKey,
    }));
    currentUuid = 'uuid-key-b';

    await adapter.getAccountBalance('USDC');
    await adapter.getAccountBalance('USDC');

    assert.deepEqual(paths, [
      '/api/v3/brokerage/accounts',
      '/api/v3/brokerage/accounts/uuid-key-a',
      '/api/v3/brokerage/accounts',
      '/api/v3/brokerage/accounts/uuid-key-b',
    ]);
  });

  it('reduces 10 balance reads on a 3-page (750-wallet) account from 30 REST calls to 10 with >95% less JSON', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const makePage = (pageIndex, hasNext, cursor) => ({
      accounts: Array.from({ length: 250 }, (_, idx) => {
        if (pageIndex === 0 && idx === 12) {
          return makeAccount('USDC', '5000.00', {
            uuid: 'uuid-usdc-bench',
            name: 'USDC Wallet',
            default: true,
            active: true,
            ready: true,
            hold: { value: '250.00', currency: 'USDC' },
          });
        }
        return makeAccount(`ASSET${pageIndex}_${idx}`, '0', {
          uuid: `uuid-${pageIndex}-${idx}`,
          name: `Wallet ${pageIndex}-${idx}`,
          default: false,
          active: true,
          ready: true,
          hold: { value: '0', currency: `ASSET${pageIndex}_${idx}` },
        });
      }),
      has_next: hasNext,
      cursor,
    });

    const pages = {
      '': JSON.stringify(makePage(0, true, 'CUR1')),
      'CUR1': JSON.stringify(makePage(1, true, 'CUR2')),
      'CUR2': JSON.stringify(makePage(2, false, '')),
    };
    const directPayload = JSON.stringify({
      account: makeAccount('USDC', '5000.00', {
        uuid: 'uuid-usdc-bench',
        name: 'USDC Wallet',
        default: true,
        active: true,
        ready: true,
        hold: { value: '250.00', currency: 'USDC' },
      }),
    });

    let restCalls = 0;
    let totalBytes = 0;
    global.fetch = fetchFixture(async (url) => {
      const parsed = new URL(url);
      restCalls += 1;
      const raw = parsed.pathname === '/api/v3/brokerage/accounts'
        ? pages[parsed.searchParams.get('cursor') || '']
        : directPayload;
      totalBytes += Buffer.byteLength(raw, 'utf8');
      return { ok: true, status: 200, statusText: 'OK', json: async () => JSON.parse(raw) };
    });

    for (let i = 0; i < 10; i++) {
      const bal = await adapter.getAccountBalance('USDC');
      assert.deepEqual(bal, { available: 5000, hold: 250, total: 5250 });
    }

    const unoptimizedBytes = 10 * (
      Buffer.byteLength(pages[''], 'utf8')
      + Buffer.byteLength(pages['CUR1'], 'utf8')
      + Buffer.byteLength(pages['CUR2'], 'utf8')
    );

    assert.equal(restCalls, 10, '10 reads should make 1 page-1 discovery call + 9 direct UUID calls');
    assert.ok(
      totalBytes < unoptimizedBytes * 0.05,
      `expected >95% payload reduction, got ${totalBytes} vs ${unoptimizedBytes}`,
    );
  });
});
