// @ts-check
/**
 * Tests for API key routes in src/routes/keys-routes.js (issue #405):
 *
 *  - GET  /api/:exchange/keys             — returns boolean field flags (NEVER raw secrets)
 *  - PUT  /api/:exchange/keys             — validates schemas, writes keys to disk
 *  - POST /api/:exchange/test-connection  — tests connection using adapter
 *  - DELETE /api/:exchange/keys           — removes keys file
 *
 * Critical: Credentials are NEVER leaked in GET responses, schema validation prevents
 * malformed keys from persisting, and adapter errors are caught gracefully.
 */
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const fundPaths = require('../src/config/fund-paths');
const paths = require('../src/config/paths');
const { createFakeApp, invoke } = require('./helpers/route-harness');
const PEM_PRIVATE_KEY = '-----BEGIN EC PRIVATE KEY-----\nsynthetic-test-key\n-----END EC PRIVATE KEY-----';
// Note: keys-routes is loaded dynamically in each test after mocking

// Real fs, captured before any mock.method() calls
const realFs = {
  existsSync: fs.existsSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  writeFileSync: fs.writeFileSync.bind(fs),
  unlinkSync: fs.unlinkSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  mkdtempSync: fs.mkdtempSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
};

// Create a minimal fake Express app
// Create a fake response object
// Invoke a handler by its route key
describe('API key routes', () => {
  let tempKeysDir;
  let registerKeysRoutes;
  const originalGetExchangeKeysPath = fundPaths.getExchangeKeysPath;
  const keysRoutesPath = require.resolve('../src/routes/keys-routes');

  const getRegisterKeysRoutes = () => {
    // Clear the require cache for keys-routes so it reloads
    delete require.cache[keysRoutesPath];
    // Do NOT clear migration cache — we need to keep our mock
    return require(keysRoutesPath);
  };

  // test-connection reads the fund config through getFundConfig, which the route
  // module destructures at load: mock it first, then reload the route module and
  // re-register it on the app (the later registration replaces the handler). The
  // productId must differ from the default test config so the assertions prove the
  // mock was used.
  const withFundConfig = (app, productId) => withExchangeFunds(app, [productId]);

  // Stubs the configured funds on the exchange (getFundsForExchange) and the fund
  // config the route reads (getFundConfig). With no funds, getFundConfig reports the
  // global BTC-USDC default, which the route must ignore (issue #3664).
  const withExchangeFunds = (app, productIds) => {
    const configUtils = require('../src/config/config-utils');
    mock.method(configUtils, 'getFundsForExchange', () => productIds);
    mock.method(configUtils, 'getFundConfig', () => ({ productId: productIds[0] ?? 'BTC-USDC' }));
    getRegisterKeysRoutes()(app, { writeJSON: () => {} });
  };

  // Stubs the exchange adapter and records the currency each balance query asks for.
  const stubBalanceQuery = () => {
    /** @type {string[]} */
    const requested = [];
    mock.method(require('../src/adapters'), 'getAdapter', () => ({
      hasValidKeys: () => true,
      getAccountBalance: async (currency) => {
        requested.push(currency);
        return { currency, amount: 1 };
      },
    }));
    return requested;
  };

  beforeEach(() => {
    // Create a real temp directory for this test
    tempKeysDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'keys-routes-test-'));

    // Replace fundPaths.getExchangeKeysPath to use temp directory BEFORE reloading keys-routes
    fundPaths.getExchangeKeysPath = (exchange) => {
      return path.join(tempKeysDir, `${exchange}-keys.json`);
    };

    // Reload keys-routes with the mocked getExchangeKeysPath (now it will destructure the mocked version)
    registerKeysRoutes = getRegisterKeysRoutes();
  });

  afterEach(() => {
    mock.restoreAll();
    // Restore original function
    fundPaths.getExchangeKeysPath = originalGetExchangeKeysPath;
    // Clean up the temp directory
    if (tempKeysDir && realFs.rmSync) {
      realFs.rmSync(tempKeysDir, { recursive: true, force: true });
    }
  });

  describe('GET /api/:exchange/keys', () => {
    it('returns configured: false when keys file does not exist', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.configured, false);
      assert.equal(res.body.keys, null);
    });

    it('returns boolean field flags (NOT raw secret values) when keys exist', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      // Write Coinbase keys
      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      writeJSON(keysFilePath, {
        name: 'my-key-name',
        privateKey: 'super-secret-private-key-abc123xyz',
        createdAt: '2024-01-01T00:00:00Z',
      });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.configured, true);
      assert.deepEqual(res.body.fields, { name: true, privateKey: true });
      assert.equal(res.body.createdAt, '2024-01-01T00:00:00Z');

      // Crucially: assert that NO raw secrets appear anywhere in the response
      const responseStr = JSON.stringify(res.body);
      assert.ok(!responseStr.includes('super-secret-private-key-abc123xyz'), 'response must not contain raw private key');
      assert.ok(!responseStr.includes('my-key-name'), 'response must not contain raw key name');
    });

    it('client-contract guard (issue #419): never resurrects a top-level "keys" object', async () => {
      // admin/src/components/KeysConfig.jsx reads `configured`/`fields`/`createdAt` — NOT
      // `data.keys` — from this response. A regression back to a `keys` object silently
      // disables the whole API Keys tab (Save/Test/Delete all stay stuck in their
      // unconfigured state) without failing any type check, so pin the shape here.
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      const keysFilePath = path.join(tempKeysDir, 'gemini-keys.json');
      writeJSON(keysFilePath, { apiKey: 'k', apiSecret: 's', createdAt: '2024-01-01T00:00:00Z' });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'gemini' },
      });

      assert.ok(!('keys' in res.body), 'response must not carry a "keys" key when configured');
      assert.equal(typeof res.body.configured, 'boolean');
      assert.equal(typeof res.body.fields, 'object');
    });

    it('returns boolean flags for Crypto.com/Gemini keys (apiKey and apiSecret)', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      // Write Crypto.com keys
      const keysFilePath = path.join(tempKeysDir, 'crypto.com-keys.json');
      writeJSON(keysFilePath, {
        apiKey: 'super-secret-api-key',
        apiSecret: 'super-secret-api-secret',
        createdAt: '2024-01-01T00:00:00Z',
      });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'crypto.com' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.configured, true);
      assert.deepEqual(res.body.fields, { apiKey: true, apiSecret: true });

      // Crucially: NO raw secrets in response
      const responseStr = JSON.stringify(res.body);
      assert.ok(!responseStr.includes('super-secret-api-key'), 'response must not contain raw apiKey');
      assert.ok(!responseStr.includes('super-secret-api-secret'), 'response must not contain raw apiSecret');
    });

    it('returns HTTP 500 with KEYS_CORRUPT when keys file contains invalid JSON without leaking contents or paths', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      // Write invalid JSON containing a secret-like token
      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      fs.writeFileSync(keysFilePath, '{"privateKey": "super-secret-corrupt-token" {{{');

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 500);
      assert.equal(res.body.configured, false);
      assert.equal(res.body.code, 'KEYS_CORRUPT');
      assert.equal(typeof res.body.error, 'string');
      const responseStr = JSON.stringify(res.body);
      assert.ok(!responseStr.includes('super-secret-corrupt-token'), 'error payload must not echo file contents');
      assert.ok(!responseStr.includes(tempKeysDir), 'error payload must not expose internal filesystem paths');
    });

    it('returns HTTP 500 with KEYS_CORRUPT when keys file parses to a non-object value', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });
      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');

      for (const content of ['null', '[]', '"just-a-string"', '42']) {
        fs.writeFileSync(keysFilePath, content);
        const res = await invoke(app, 'GET /api/:exchange/keys', {
          params: { exchange: 'coinbase' },
        });
        assert.equal(res.statusCode, 500, `expected 500 for ${content}`);
        assert.equal(res.body.configured, false);
        assert.equal(res.body.code, 'KEYS_CORRUPT');
      }
    });

    it('returns HTTP 500 with KEYS_UNREADABLE when stat fails with a non-ENOENT error', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });
      const permErr = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      mock.method(fs.promises, 'stat', async () => { throw permErr; });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'gemini' },
      });

      assert.equal(res.statusCode, 500);
      assert.equal(res.body.configured, false);
      assert.equal(res.body.code, 'KEYS_UNREADABLE');
      assert.equal(typeof res.body.error, 'string');
      assert.ok(!JSON.stringify(res.body).includes(tempKeysDir), 'error payload must not expose internal filesystem paths');
    });

    it('returns HTTP 500 with KEYS_UNREADABLE when readFile fails with a non-ENOENT error', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });
      const keysFilePath = path.join(tempKeysDir, 'gemini-keys.json');
      fs.writeFileSync(keysFilePath, '{"apiKey":"k","apiSecret":"s"}');
      const ioErr = Object.assign(new Error('EIO: input/output error'), { code: 'EIO' });
      mock.method(fs.promises, 'readFile', async () => { throw ioErr; });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'gemini' },
      });

      assert.equal(res.statusCode, 500);
      assert.equal(res.body.configured, false);
      assert.equal(res.body.code, 'KEYS_UNREADABLE');
      assert.equal(typeof res.body.error, 'string');
      assert.ok(!JSON.stringify(res.body).includes(tempKeysDir), 'error payload must not expose internal filesystem paths');
    });

    it('excludes createdAt from fields but includes it at top level', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      const keysFilePath = path.join(tempKeysDir, 'gemini-keys.json');
      writeJSON(keysFilePath, {
        apiKey: 'test-key',
        apiSecret: 'test-secret',
        createdAt: '2024-06-15T12:30:45Z',
      });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'gemini' },
      });

      assert.equal(res.body.configured, true);
      assert.ok(!res.body.fields.createdAt, 'createdAt must NOT be in fields object');
      assert.equal(res.body.createdAt, '2024-06-15T12:30:45Z', 'createdAt must be at top level');
    });

    it('handles missing createdAt gracefully (treats as null)', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      writeJSON(keysFilePath, {
        name: 'my-key',
        privateKey: 'secret',
        // createdAt intentionally omitted
      });

      const res = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.body.configured, true);
      assert.equal(res.body.createdAt, null);
    });
  });

  describe('PUT /api/:exchange/keys', () => {
    it('rejects Coinbase keys when name is missing (400)', async () => {
      const app = createFakeApp();
      const writeJSON = () => { throw new Error('should not write'); };
      registerKeysRoutes(app, { writeJSON });

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { privateKey: 'secret' }, // name is missing
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /name and privateKey are required/i);
    });

    it('rejects Coinbase keys when privateKey is missing (400)', async () => {
      const app = createFakeApp();
      const writeJSON = () => { throw new Error('should not write'); };
      registerKeysRoutes(app, { writeJSON });

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { name: 'my-key' }, // privateKey is missing
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /name and privateKey are required/i);
    });

    it('clarifies Coinbase Advanced API requirement when regular apiKey/apiSecret are submitted (400)', async () => {
      const app = createFakeApp();
      const writeJSON = () => { throw new Error('should not write'); };
      registerKeysRoutes(app, { writeJSON });

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { apiKey: 'regular-key', apiSecret: 'regular-secret' },
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /Coinbase Advanced API \/ CDP keys are required/i);
    });

    it('rejects malformed credentials without replacing an existing key file', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });
      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      const existing = Buffer.from('{"name":"working-account","privateKey":"preserved"}\n');
      fs.writeFileSync(keysFilePath, existing);

      const invalidBodies = [
        { name: 123, privateKey: 'x'.repeat(50) },
        { name: 'short-key', privateKey: PEM_PRIVATE_KEY },
        { name: 'working-account', privateKey: 'too-short' },
        { name: 'working-account', privateKey: 'A'.repeat(88) },
        { name: 'working-account', privateKey: 'x'.repeat(50 * 400) },
      ];
      for (const body of invalidBodies) {
        const res = await invoke(app, 'PUT /api/:exchange/keys', {
          params: { exchange: 'coinbase' }, body,
        });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(fs.readFileSync(keysFilePath), existing);
      }
    });

    it('trims valid credentials before validating and writing them', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });
      mock.method(require('../src/adapters'), 'getAdapter', () => ({ hasValidKeys: () => true }));

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'gemini' },
        body: { apiKey: '  gemini-key-123  ', apiSecret: '  gemini-secret-456  ' },
      });

      assert.equal(res.statusCode, 200);
      const saved = JSON.parse(fs.readFileSync(path.join(tempKeysDir, 'gemini-keys.json'), 'utf8'));
      assert.equal(saved.apiKey, 'gemini-key-123');
      assert.equal(saved.apiSecret, 'gemini-secret-456');
    });

    it('reports the adapter configured state after a successful save', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });
      mock.method(require('../src/adapters'), 'getAdapter', () => ({ hasValidKeys: () => false }));

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'gemini' },
        body: { apiKey: 'gemini-key-123', apiSecret: 'gemini-secret-456' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.configured, false);
    });

    it('rejects Crypto.com keys when apiKey is missing (400)', async () => {
      const app = createFakeApp();
      const writeJSON = () => { throw new Error('should not write'); };
      registerKeysRoutes(app, { writeJSON });

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'crypto.com' },
        body: { apiSecret: 'secret' }, // apiKey is missing
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /apiKey and apiSecret are required/i);
    });

    it('rejects Gemini keys when apiSecret is missing (400)', async () => {
      const app = createFakeApp();
      const writeJSON = () => { throw new Error('should not write'); };
      registerKeysRoutes(app, { writeJSON });

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'gemini' },
        body: { apiKey: 'key' }, // apiSecret is missing
      });

      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /apiKey and apiSecret are required/i);
    });

    it('successfully saves valid Coinbase keys and returns 200', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });
      mock.method(require('../src/adapters'), 'getAdapter', () => ({ hasValidKeys: () => true }));

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { name: 'my-key-name', privateKey: PEM_PRIVATE_KEY },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.exchange, 'coinbase');
      assert.equal(res.body.configured, true);

      // Verify file was written
      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      const written = JSON.parse(fs.readFileSync(keysFilePath, 'utf8'));
      assert.equal(written.name, 'my-key-name');
      assert.equal(written.privateKey, PEM_PRIVATE_KEY);
      assert.ok(written.createdAt, 'createdAt must be set');
    });

    it('successfully saves valid Crypto.com keys and returns 200', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });
      mock.method(require('../src/adapters'), 'getAdapter', () => ({ hasValidKeys: () => true }));

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'crypto.com' },
        body: { apiKey: 'my-api-key-long', apiSecret: 'my-api-secret-long' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.exchange, 'crypto.com');

      // Verify file was written
      const keysFilePath = path.join(tempKeysDir, 'crypto.com-keys.json');
      const written = JSON.parse(fs.readFileSync(keysFilePath, 'utf8'));
      assert.equal(written.apiKey, 'my-api-key-long');
      assert.equal(written.apiSecret, 'my-api-secret-long');
    });

    it('rejects overwriting an existing corrupt key file with 409 unless confirmOverwrite is true', async () => {
      const app = createFakeApp();
      let writeCalls = 0;
      const writeJSON = (filePath, data) => {
        writeCalls += 1;
        fs.writeFileSync(filePath, JSON.stringify(data));
      };
      registerKeysRoutes(app, { writeJSON });
      mock.method(require('../src/adapters'), 'getAdapter', () => ({ hasValidKeys: () => true }));

      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      const corruptContent = '{"privateKey": "fabricated-corrupt-secret" {{{';
      fs.writeFileSync(keysFilePath, corruptContent);

      // Without explicit overwrite consent -> 409 Conflict, file untouched
      const rejected = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { name: 'organizations/org/apiKeys/new-key', privateKey: PEM_PRIVATE_KEY },
      });

      assert.equal(rejected.statusCode, 409);
      assert.equal(rejected.body.success, false);
      assert.equal(rejected.body.code, 'KEYS_CORRUPT');
      assert.equal(rejected.body.requiresOverwriteConfirmation, true);
      assert.equal(writeCalls, 0);
      assert.equal(fs.readFileSync(keysFilePath, 'utf8'), corruptContent);
      const serialized = JSON.stringify(rejected.body);
      assert.ok(!serialized.includes('fabricated-corrupt-secret'), '409 response must not leak file contents');
      assert.ok(!serialized.includes(tempKeysDir), '409 response must not leak internal paths');

      // With explicit confirmOverwrite: true -> 200 OK, file overwritten without persisting confirmOverwrite
      const confirmed = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { name: 'organizations/org/apiKeys/new-key', privateKey: PEM_PRIVATE_KEY, confirmOverwrite: true },
      });

      assert.equal(confirmed.statusCode, 200);
      assert.equal(confirmed.body.success, true);
      assert.equal(writeCalls, 1);
      const saved = JSON.parse(fs.readFileSync(keysFilePath, 'utf8'));
      assert.equal(saved.name, 'organizations/org/apiKeys/new-key');
      assert.equal(saved.privateKey, PEM_PRIVATE_KEY);
      assert.ok(!('confirmOverwrite' in saved), 'confirmOverwrite flag must not be persisted to disk');
    });

    it('rejects overwriting an existing unreadable key file with 409 unless confirmOverwrite is true', async () => {
      const app = createFakeApp();
      let writeCalls = 0;
      const writeJSON = () => { writeCalls += 1; };
      registerKeysRoutes(app, { writeJSON });
      const permErr = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      mock.method(fs.promises, 'stat', async () => { throw permErr; });

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'gemini' },
        body: { apiKey: 'gemini-key-123', apiSecret: 'gemini-secret-456' },
      });

      assert.equal(res.statusCode, 409);
      assert.equal(res.body.success, false);
      assert.equal(res.body.code, 'KEYS_UNREADABLE');
      assert.equal(res.body.requiresOverwriteConfirmation, true);
      assert.equal(writeCalls, 0);
      assert.ok(!JSON.stringify(res.body).includes(tempKeysDir), '409 response must not leak internal paths');
    });

    it('bypasses the GET metadata cache on unconfirmed PUT when the file becomes unreadable with unchanged size/mtime', async () => {
      const app = createFakeApp();
      let writeCalls = 0;
      const writeJSON = (filePath, data) => {
        writeCalls += 1;
        fs.writeFileSync(filePath, JSON.stringify(data));
      };
      registerKeysRoutes(app, { writeJSON });
      mock.method(require('../src/adapters'), 'getAdapter', () => ({ hasValidKeys: () => true }));

      const keysFilePath = path.join(tempKeysDir, 'gemini-keys.json');
      const initialContent = JSON.stringify({
        apiKey: 'existing-key-12345',
        apiSecret: 'existing-secret-67890',
        createdAt: '2026-01-01T00:00:00Z',
      });
      fs.writeFileSync(keysFilePath, initialContent);

      // Warm GET cache keyed by size:mtimeMs.
      const warmed = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'gemini' },
      });
      assert.equal(warmed.statusCode, 200);
      assert.equal(warmed.body.configured, true);

      // Simulate permissions/ACL change where stat size/mtimeMs stay identical,
      // but readFile of the exact fixture now fails with EACCES.
      const origReadFile = fs.promises.readFile.bind(fs.promises);
      mock.method(fs.promises, 'readFile', async (targetPath, ...args) => {
        if (targetPath === keysFilePath) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return origReadFile(targetPath, ...args);
      });

      const rejected = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'gemini' },
        body: { apiKey: 'replacement-key-123', apiSecret: 'replacement-secret-456' },
      });

      assert.equal(rejected.statusCode, 409);
      assert.equal(rejected.body.success, false);
      assert.equal(rejected.body.code, 'KEYS_UNREADABLE');
      assert.equal(rejected.body.requiresOverwriteConfirmation, true);
      assert.equal(writeCalls, 0);
      assert.equal(realFs.readFileSync(keysFilePath, 'utf8'), initialContent);
      assert.ok(!JSON.stringify(rejected.body).includes(tempKeysDir), '409 response must not leak internal paths');

      // Explicit overwrite consent still allows atomic replacement.
      const confirmed = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'gemini' },
        body: { apiKey: 'replacement-key-123', apiSecret: 'replacement-secret-456', confirmOverwrite: true },
      });

      assert.equal(confirmed.statusCode, 200);
      assert.equal(confirmed.body.success, true);
      assert.equal(writeCalls, 1);
      const saved = JSON.parse(realFs.readFileSync(keysFilePath, 'utf8'));
      assert.equal(saved.apiKey, 'replacement-key-123');
      assert.equal(saved.apiSecret, 'replacement-secret-456');
      assert.ok(!('confirmOverwrite' in saved), 'confirmOverwrite flag must not be persisted to disk');
    });

    it('includes createdAt timestamp when saving keys', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      const before = new Date();
      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'gemini' },
        body: { apiKey: 'long-test-key', apiSecret: 'long-test-secret' },
      });
      const after = new Date();

      assert.equal(res.statusCode, 200);

      const keysFilePath = path.join(tempKeysDir, 'gemini-keys.json');
      const written = JSON.parse(fs.readFileSync(keysFilePath, 'utf8'));
      const createdAt = new Date(written.createdAt);
      assert.ok(createdAt >= before && createdAt <= after, 'createdAt must be current time');
    });

    it('rejects non-PEM Coinbase secrets with ECDSA guidance without writing keys', async () => {
      const app = createFakeApp();
      let writes = 0;
      registerKeysRoutes(app, { writeJSON: () => { writes += 1; } });
      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      const expectedError = "This private key isn't an ECDSA key in PEM format. In the Coinbase Developer Platform, create a new API key with the signature algorithm set to ECDSA (under Advanced settings), then paste the private key that starts with -----BEGIN EC PRIVATE KEY-----.";

      const res = await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { name: '12345678-1234-1234-1234-123456789012', privateKey: 'A'.repeat(88) },
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.equal(res.body.error, expectedError);
      assert.equal(writes, 0);
      assert.equal(fs.existsSync(keysFilePath), false);
    });
  });

  describe('POST /api/:exchange/test-connection', () => {
    it('returns error when keys are not configured', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      // Mock adapters to return no valid keys
      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => false,
      }));

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /API keys not configured/i);
    });

    it('checks draft credentials on an isolated adapter and preserves the saved credentials', async () => {
      const app = createFakeApp();
      withFundConfig(app, 'BTC-USD');
      const adapters = require('../src/adapters');
      const cached = mock.method(adapters, 'getAdapter', () => { throw new Error('Unexpected cached lookup'); });
      const path = fundPaths.getExchangeKeysPath('gemini');
      const saved = JSON.stringify({ apiKey: 'fixture-saved-key', apiSecret: 'fixture-saved-secret' });
      realFs.writeFileSync(path, saved);
      const draftKey = 'fixture-draft-key';
      const fetch = mock.method(globalThis, 'fetch', async (_url, options) => {
        assert.equal(options.headers['X-GEMINI-APIKEY'], draftKey);
        return Response.json([{ currency: 'USD', available: '14.5', amount: '15' }]);
      });

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'gemini' },
        body: { keys: { apiKey: draftKey, apiSecret: 'fixture-draft-secret' } },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.balance.available, 14.5);
      assert.equal(fetch.mock.calls.length, 1);
      assert.equal(cached.mock.calls.length, 0);
      assert.equal(realFs.readFileSync(path, 'utf8'), saved);
    });

    it('signs a draft Coinbase key without caching it or evicting the saved key (issue #3596)', async () => {
      const app = createFakeApp();
      withFundConfig(app, 'BTC-USD');
      const { generateJWT } = require('../src/adapters/coinbase/auth');
      const newPair = () => crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        privateKeyEncoding: { type: 'sec1', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });
      const saved = newPair();
      const draft = newPair();
      generateJWT('organizations/o/apiKeys/saved', saved.privateKey, 'GET', '/api/v3/brokerage/accounts');

      // A fake adapter that signs one request with the credentials the route hands it.
      /** @type {string} */
      let draftToken = '';
      /** @type {any} */
      const fake = {
        getAccountBalance: async () => {
          const creds = fake.loadCredentials();
          draftToken = generateJWT(creds.apiKey, creds.apiSecret, 'GET', '/api/v3/brokerage/accounts');
          return { available: 1 };
        },
      };
      mock.method(require('../src/adapters'), 'createAdapter', () => fake);
      const parse = mock.method(crypto, 'createPrivateKey');

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'coinbase' },
        body: { keys: { name: 'organizations/o/apiKeys/draft', privateKey: draft.privateKey } },
      });
      assert.equal(res.statusCode, 200);
      const [h, p, s] = draftToken.split('.');
      assert.equal(
        crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: draft.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')),
        true,
        'draft request is signed with the draft key',
      );

      // The saved key is still cached: signing with it does not parse it again.
      const parsedForDraft = parse.mock.callCount();
      generateJWT('organizations/o/apiKeys/saved', saved.privateKey, 'GET', '/api/v3/brokerage/accounts');
      assert.equal(parse.mock.callCount(), parsedForDraft, 'saved key stays cached');

      // The draft PEM was not cached: signing with it parses it again.
      generateJWT('organizations/o/apiKeys/draft', draft.privateKey, 'GET', '/api/v3/brokerage/accounts');
      assert.equal(parse.mock.callCount(), parsedForDraft + 1, 'draft PEM is not cached');
    });

    it('returns balance when adapter succeeds', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => true,
        getAccountBalance: async (currency) => ({
          currency: currency,
          amount: 12345.67,
        }),
      }));

      withFundConfig(app, 'DOGE-USDC');

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.balance.amount, 12345.67);
      assert.equal(res.body.quoteCurrency, 'USDC');
      assert.equal(res.body.productId, 'DOGE-USDC');
    });

    it('catches adapter rejection and returns formatted error', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => true,
        getAccountBalance: async () => {
          throw new Error('Connection timeout: took too long to reach exchange API');
        },
      }));

      withFundConfig(app, 'ETH-USDC');

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'gemini' },
      });

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /Connection timeout/);
    });

    it('returns generic error message when adapter throws without message', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => true,
        getAccountBalance: async () => {
          throw new Error(); // Error with no message
        },
      }));

      withFundConfig(app, 'DOGE-USDC');

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /Connection failed/);
    });

    it('includes exchange and quoteCurrency in success response', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => true,
        getAccountBalance: async () => ({ amount: 100 }),
      }));

      withFundConfig(app, 'SOL-USDC');

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'crypto.com' },
      });

      assert.equal(res.body.exchange, 'crypto.com');
      assert.equal(res.body.quoteCurrency, 'USDC');
    });

    // Issue #3664: with no fund on the exchange, the test must use that exchange's
    // native quote currency and must not borrow the global BTC-USDC default.
    for (const [exchange, currency] of [['coinbase', 'USDC'], ['gemini', 'USD'], ['cryptocom', 'USD']]) {
      it(`uses ${currency} and names no pair with no fund on ${exchange} (issue #3664)`, async () => {
        const app = createFakeApp();
        withExchangeFunds(app, []);
        const requested = stubBalanceQuery();

        const res = await invoke(app, 'POST /api/:exchange/test-connection', { params: { exchange } });

        assert.equal(res.statusCode, 200);
        assert.deepEqual(requested, [currency]);
        assert.equal(res.body.quoteCurrency, currency);
        assert.equal(res.body.productId, '');
      });
    }

    it('reports USD for a gemini fund quoted in USDC and keeps its productId (issue #3664)', async () => {
      const app = createFakeApp();
      withExchangeFunds(app, ['BTCUSDC']);
      const requested = stubBalanceQuery();

      const res = await invoke(app, 'POST /api/:exchange/test-connection', {
        params: { exchange: 'gemini' },
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(requested, ['USD']);
      assert.equal(res.body.quoteCurrency, 'USD');
      assert.equal(res.body.productId, 'BTCUSDC');
    });

    it('keeps the configured fund productId and quote for existing funds (issue #3664)', async () => {
      const cases = [
        { exchange: 'coinbase', productId: 'DOGE-USDC', currency: 'USDC' },
        { exchange: 'gemini', productId: 'BTCUSD', currency: 'USD' },
        { exchange: 'cryptocom', productId: 'CRO_USD', currency: 'USD' },
      ];
      for (const { exchange, productId, currency } of cases) {
        const app = createFakeApp();
        withExchangeFunds(app, [productId]);
        const requested = stubBalanceQuery();

        const res = await invoke(app, 'POST /api/:exchange/test-connection', {
          params: { exchange },
        });

        assert.equal(res.statusCode, 200, exchange);
        assert.deepEqual(requested, [currency], exchange);
        assert.equal(res.body.quoteCurrency, currency, exchange);
        assert.equal(res.body.productId, productId, exchange);
        mock.restoreAll();
      }
    });
  });

  describe('DELETE /api/:exchange/keys', () => {
    it('removes the keys file and returns success', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => false,
      }));

      // First, create keys
      await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: { name: 'valid-key-name', privateKey: PEM_PRIVATE_KEY },
      });

      const keysFilePath = path.join(tempKeysDir, 'coinbase-keys.json');
      assert.ok(fs.existsSync(keysFilePath), 'keys file must exist before deletion');

      // Delete them
      const res = await invoke(app, 'DELETE /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.exchange, 'coinbase');
      assert.equal(res.body.configured, false);

      // Verify file was deleted
      assert.ok(!fs.existsSync(keysFilePath), 'keys file must be deleted');
    });

    it('succeeds gracefully even if keys file does not exist', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => false,
      }));

      const res = await invoke(app, 'DELETE /api/:exchange/keys', {
        params: { exchange: 'gemini' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.configured, false);
    });

    it('returns configured: false after deletion', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      // Create keys
      await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'crypto.com' },
        body: { apiKey: 'long-test-key', apiSecret: 'long-test-secret' },
      });

      // Delete
      await invoke(app, 'DELETE /api/:exchange/keys', {
        params: { exchange: 'crypto.com' },
      });

      // Verify status reflects deletion
      const statusRes = await invoke(app, 'GET /api/:exchange/keys', {
        params: { exchange: 'crypto.com' },
      });

      assert.equal(statusRes.body.configured, false);
    });

    it('reports configured: true when a stale credential source still leaves the adapter usable (issue #688)', async () => {
      // Regression: the DELETE handler used to hardcode `configured: false`
      // after unlinking the keys file, even when another credential source
      // (e.g. the legacy root keys.json, prior to its removal from the
      // adapter) kept the exchange usable. The response must reflect the
      // adapter's real post-delete state, not assume deletion always empties it.
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => true,
      }));

      const res = await invoke(app, 'DELETE /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.configured, true, 'must reflect the adapter, not hardcode false');
    });

    it('reports configured: false when the adapter confirms no valid keys remain (issue #688)', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      const adapters = require('../src/adapters');
      mock.method(adapters, 'getAdapter', () => ({
        hasValidKeys: () => false,
      }));

      const res = await invoke(app, 'DELETE /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
      });

      assert.equal(res.body.configured, false);
    });

    it('falls back to configured: false without throwing when the exchange has no registered adapter', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });

      // No mock installed — 'not-a-real-exchange' hits the real getAdapter,
      // which throws "Unknown exchange". The handler must not propagate that.
      const res = await invoke(app, 'DELETE /api/:exchange/keys', {
        params: { exchange: 'not-a-real-exchange' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.configured, false);
    });
  });

  describe('DELETE clears credential memory (issue #3596)', () => {
    it('asks the cached adapter to drop its credential-derived caches', async () => {
      const app = createFakeApp();
      registerKeysRoutes(app, { writeJSON: () => {} });
      const clearCredentialCaches = mock.fn();
      mock.method(require('../src/adapters'), 'getAdapter', () => ({
        hasValidKeys: () => false,
        clearCredentialCaches,
      }));

      const res = await invoke(app, 'DELETE /api/:exchange/keys', { params: { exchange: 'coinbase' } });

      assert.equal(res.statusCode, 200);
      assert.equal(clearCredentialCaches.mock.callCount(), 1);
    });
  });

  describe('integration: credential safety', () => {
    it('never leaks credentials across GET requests (full integration)', async () => {
      const app = createFakeApp();
      const writeJSON = (filePath, data) => fs.writeFileSync(filePath, JSON.stringify(data));
      registerKeysRoutes(app, { writeJSON });

      // Save keys with sensitive values
      await invoke(app, 'PUT /api/:exchange/keys', {
        params: { exchange: 'coinbase' },
        body: {
          name: 'prod-account-secret-name',
          privateKey: '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBn3K...',
        },
      });

      // GET the keys 5 times to ensure consistency
      for (let i = 0; i < 5; i++) {
        const res = await invoke(app, 'GET /api/:exchange/keys', {
          params: { exchange: 'coinbase' },
        });

        assert.equal(res.body.configured, true);
        assert.deepEqual(res.body.fields, { name: true, privateKey: true });

        // Exhaustive check: NO raw credentials anywhere
        const fullResponse = JSON.stringify(res.body);
        assert.ok(!fullResponse.includes('prod-account-secret-name'));
        assert.ok(!fullResponse.includes('-----BEGIN EC PRIVATE KEY-----'));
        assert.ok(!fullResponse.includes('MHcCAQEEIBn3K'));
      }
    });

    it('validates all exchanges reject incomplete payloads', async () => {
      const app = createFakeApp();
      const writeJSON = () => { throw new Error('should not write'); };
      registerKeysRoutes(app, { writeJSON });

      const exchanges = [
        { exchange: 'coinbase', body: { name: 'key' }, missing: 'privateKey' },
        { exchange: 'crypto.com', body: { apiKey: 'key' }, missing: 'apiSecret' },
        { exchange: 'gemini', body: { apiSecret: 'secret' }, missing: 'apiKey' },
      ];

      for (const { exchange, body } of exchanges) {
        const res = await invoke(app, 'PUT /api/:exchange/keys', {
          params: { exchange },
          body,
        });
        assert.equal(res.statusCode, 400, `${exchange} must reject incomplete payload`);
      }
    });
  });
});
