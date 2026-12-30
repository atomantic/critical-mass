/**
 * Coinbase signing-key cache hygiene (issue #3596):
 *  - a draft key parsed with parseSigningKey never replaces the saved key's cache entry
 *  - clearSigningKeyCache and the adapter's clearCredentialCaches drop the cached key
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { generateJWT, parseSigningKey, clearSigningKeyCache } = require('../src/adapters/coinbase/auth');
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
