/**
 * Coinbase signing-key cache hygiene (issue #3596):
 *  - a draft key parsed with parseSigningKey never replaces the saved key's cache entry
 *  - clearSigningKeyCache and the adapter's clearCredentialCaches drop the cached key
 */
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { generateJWT, parseSigningKey, clearSigningKeyCache } = require('../src/adapters/coinbase/auth');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fetchFixture } = require('./helpers/fetch-fixture');
const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');

const newPem = () => crypto.generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'sec1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const sign = (pem) => generateJWT('organizations/o/apiKeys/k', pem, 'GET', '/api/v3/brokerage/accounts');

describe('Coinbase signing-key cache (#3596)', () => {
  afterEach(() => {
    mock.restoreAll();
    clearSigningKeyCache();
  });

  it('parseSigningKey leaves the saved key cached, so a later signature does not re-parse it', () => {
    const saved = newPem();
    const draft = newPem();
    sign(saved);

    const draftKey = parseSigningKey(draft);
    const parse = mock.method(crypto, 'createPrivateKey');
    sign(draftKey); // a parsed KeyObject signs without touching the cache
    assert.equal(parse.mock.callCount(), 0, 'signing with the parsed draft does not re-parse');

    sign(saved);
    assert.equal(parse.mock.callCount(), 0, 'the saved key is still cached');
  });

  it('a draft PEM passed as a parsed KeyObject is not stored in the cache', () => {
    const saved = newPem();
    const draft = newPem();
    sign(saved);

    sign(parseSigningKey(draft));

    const parse = mock.method(crypto, 'createPrivateKey');
    sign(draft); // draft was never cached, so the PEM parses again
    assert.equal(parse.mock.callCount(), 1);
  });

  it('clearSigningKeyCache makes the next signature parse the saved PEM again', () => {
    const saved = newPem();
    sign(saved);
    clearSigningKeyCache();

    const parse = mock.method(crypto, 'createPrivateKey');
    sign(saved);
    assert.equal(parse.mock.callCount(), 1);
  });

  it('the adapter clearCredentialCaches drops the shared signing key', () => {
    const saved = newPem();
    sign(saved);
    const adapter = createCoinbaseAdapter('/nonexistent/coinbase-keys-3596.json');

    adapter.clearCredentialCaches();

    const parse = mock.method(crypto, 'createPrivateKey');
    sign(saved);
    assert.equal(parse.mock.callCount(), 1);
  });
});

describe('Coinbase account lookup and keys-file removal (#3596)', () => {
  let keysPath;
  let originalFetch;
  let requests;

  const account = (value) => ({
    currency: 'BTC',
    uuid: 'uuid-btc',
    type: 'ACCOUNT_TYPE_CRYPTO',
    default: true,
    available_balance: { value: String(value) },
    hold: { value: '0' },
  });

  // Paginated list returns the account; the direct /accounts/<uuid> lookup returns it too.
  const stubAccounts = () => {
    requests = [];
    global.fetch = fetchFixture(async (url) => {
      const parsed = new URL(url);
      requests.push(parsed.pathname);
      const body = parsed.pathname === '/api/v3/brokerage/accounts/uuid-btc'
        ? { account: account(2) }
        : { accounts: [account(1)], has_next: false };
      return { ok: true, status: 200, statusText: 'OK', json: async () => body };
    });
  };

  const writeKeys = () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/o/apiKeys/btc', privateKey }));
  };

  const LIST = '/api/v3/brokerage/accounts';
  const DIRECT = '/api/v3/brokerage/accounts/uuid-btc';

  beforeEach(() => {
    originalFetch = global.fetch;
    keysPath = path.join(os.tmpdir(), `coinbase-signing-3596-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    writeKeys();
    stubAccounts();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mock.restoreAll();
    fs.rmSync(keysPath, { force: true });
    clearSigningKeyCache();
  });

  it('clearCredentialCaches sends the next balance read back through the paginated account list', async () => {
    const adapter = createCoinbaseAdapter(keysPath);

    await adapter.getAccountBalance('BTC');
    assert.deepEqual(requests, [LIST], 'first read discovers the account from the list');

    requests = [];
    await adapter.getAccountBalance('BTC');
    assert.deepEqual(requests, [DIRECT], 'second read uses the cached uuid');

    adapter.clearCredentialCaches();
    requests = [];
    await adapter.getAccountBalance('BTC');
    assert.deepEqual(requests, [LIST], 'after clearing, the account is discovered again');
  });

  it('a missing keys file drops the signing key and the account lookup on hasValidKeys', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    await adapter.getAccountBalance('BTC');
    await adapter.getAccountBalance('BTC');
    requests = [];

    fs.rmSync(keysPath);
    assert.equal(adapter.hasValidKeys(), false);

    // Restore the same key: the account lookup starts over from the list, and the
    // signing key is parsed again (one PEM parse for the one signed list request).
    writeKeys();
    const parse = mock.method(crypto, 'createPrivateKey');
    await adapter.getAccountBalance('BTC');
    assert.deepEqual(requests, [LIST], 'uuid cache was cleared by the missing file');
    assert.equal(parse.mock.callCount(), 1, 'signing key cache was cleared by the missing file');
  });
});
