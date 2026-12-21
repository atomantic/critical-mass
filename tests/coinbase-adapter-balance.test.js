// @ts-check
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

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
