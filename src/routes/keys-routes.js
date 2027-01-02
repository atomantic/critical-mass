// @ts-check
/**
 * API Keys Management Routes
 */

const fs = require('node:fs');
const { getExchangeKeysPath } = require('../config/fund-paths');
const { createContextLogger } = require('../logger');
const { getQuoteCurrency, getFundConfig, getFundsForExchange } = require('../config/config-utils');
const { validateCoinbaseKeys, validateStandardExchangeKeys } = require('../adapters/key-validation');
const { parseSigningKey } = require('../adapters/coinbase/auth');
const { asyncRoute } = require('./route-utils');

const MAX_CREDENTIAL_LENGTH = 16 * 1024;

// Which quote currency a test-connection balance query uses (issue #3664). With a
// configured fund, that fund's pair decides. With none, the global fund default
// (BTC-USDC) would be wrong for other exchanges, so use the exchange's native quote.
// Gemini's adapter reads USD for a USDC request, so report USD for it.
function resolveTestQuote(exchange) {
  const hasFund = getFundsForExchange(exchange).length > 0;
  const productId = hasFund ? getFundConfig(exchange).productId || '' : '';
  const quoteCurrency = getQuoteCurrency(productId, { defaultQuote: exchange === 'coinbase' ? 'USDC' : 'USD' });
  return { productId, quoteCurrency: exchange === 'gemini' && quoteCurrency === 'USDC' ? 'USD' : quoteCurrency };
}

function parseKeys(exchange, body) {
  let keysData;
  if (exchange === 'coinbase') {
    if (typeof body.name !== 'string' || typeof body.privateKey !== 'string') {
      const errorDetail = (body.apiKey || body.apiSecret)
        ? ' (Coinbase Advanced API / CDP keys are required, not regular Coinbase API keys)'
        : '';
      return { error: `name and privateKey are required for Coinbase${errorDetail}` };
    }
    const name = body.name.trim();
    const privateKey = body.privateKey.trim();
    if (name.length > MAX_CREDENTIAL_LENGTH || privateKey.length > MAX_CREDENTIAL_LENGTH) {
      return { error: 'Credential fields exceed the maximum allowed length' };
    }
    if (!privateKey.includes('-----BEGIN')) {
      return { error: "This private key isn't an ECDSA key in PEM format. In the Coinbase Developer Platform, create a new API key with the signature algorithm set to ECDSA (under Advanced settings), then paste the private key that starts with -----BEGIN EC PRIVATE KEY-----." };
    }
    keysData = { name, privateKey };
    if (!validateCoinbaseKeys(keysData)) {
      return { error: 'Invalid Coinbase credential shape: name must be at least 10 characters and privateKey must be PEM' };
    }
  } else {
    if (typeof body.apiKey !== 'string' || typeof body.apiSecret !== 'string') {
      return { error: 'apiKey and apiSecret are required' };
    }
    const apiKey = body.apiKey.trim();
    const apiSecret = body.apiSecret.trim();
    if (apiKey.length > MAX_CREDENTIAL_LENGTH || apiSecret.length > MAX_CREDENTIAL_LENGTH) {
      return { error: 'Credential fields exceed the maximum allowed length' };
    }
    keysData = { apiKey, apiSecret };
    if (!validateStandardExchangeKeys(keysData)) {
      return { error: 'Invalid credential shape: apiKey and apiSecret must each be at least 10 characters' };
    }
  }

  return { keys: keysData };
}

const getAdapterConfiguredState = (exchange) => {
  try {
    const { getAdapter } = require('../adapters');
    return Boolean(getAdapter(exchange).hasValidKeys());
  } catch {
    return false;
  }
};

/**
 * Context logger for the API-key routes. Every handler here is exchange-scoped
 * but pair-agnostic, so `route` identifies the endpoint instead.
 * @param {string} [exchange] - Exchange the request targets
 * @param {string} [route] - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const keysLogger = (exchange, route) => createContextLogger({
  module: 'keys-routes',
  exchange,
  route,
});

/**
 * @param {import('./route-utils').RouteRegistrar} app
 * @param {{writeJSON: Function}} deps
 */
module.exports = (app, deps) => {
  const { writeJSON } = deps;
  /** @type {Map<string, {signature: string, payload: {configured: true, fields: Record<string, boolean>, createdAt: string | null}}>} */
  const keysCache = new Map();

  /**
   * Inspect an exchange keys file on disk without exposing raw secrets or paths.
   * @param {string} exchange
   * @param {string} keysPath
   * @param {string} action
   * @param {{ useCache?: boolean }} [options]
   * @returns {Promise<
   *   | { status: 'missing' }
   *   | { status: 'ok', payload: { configured: true, fields: Record<string, boolean>, createdAt: string | null } }
   *   | { status: 'unreadable', code: 'KEYS_UNREADABLE' }
   *   | { status: 'corrupt', code: 'KEYS_CORRUPT' }
   * >}
   */
  const inspectKeyFile = async (exchange, keysPath, action, { useCache = true } = {}) => {
    let stat;
    try {
      stat = await fs.promises.stat(keysPath);
    } catch (err) {
      keysCache.delete(keysPath);
      const errCode = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (errCode === 'ENOENT') {
        return { status: 'missing' };
      }
      keysLogger(exchange, '/api/:exchange/keys').warn(`⚠️ [${exchange}] Could not stat API keys file`, {
        action,
        code: errCode || 'UNKNOWN',
      });
      return { status: 'unreadable', code: 'KEYS_UNREADABLE' };
    }
    const signature = `${stat.size}:${stat.mtimeMs}`;
    if (useCache) {
      const cached = keysCache.get(keysPath);
      if (cached?.signature === signature) {
        return { status: 'ok', payload: cached.payload };
      }
    }

    let rawContent;
    try {
      rawContent = await fs.promises.readFile(keysPath, 'utf8');
    } catch (err) {
      keysCache.delete(keysPath);
      const errCode = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (errCode === 'ENOENT') {
        return { status: 'missing' };
      }
      keysLogger(exchange, '/api/:exchange/keys').warn(`⚠️ [${exchange}] Could not read API keys file`, {
        action,
        code: errCode || 'UNKNOWN',
      });
      return { status: 'unreadable', code: 'KEYS_UNREADABLE' };
    }

    let keysData;
    try {
      keysData = JSON.parse(rawContent);
    } catch {
      keysCache.delete(keysPath);
      keysLogger(exchange, '/api/:exchange/keys').warn(`⚠️ [${exchange}] API keys file contains invalid JSON`, {
        action,
      });
      return { status: 'corrupt', code: 'KEYS_CORRUPT' };
    }
    if (!keysData || typeof keysData !== 'object' || Array.isArray(keysData)) {
      keysCache.delete(keysPath);
      keysLogger(exchange, '/api/:exchange/keys').warn(`⚠️ [${exchange}] API keys file does not contain a valid key object`, {
        action,
      });
      return { status: 'corrupt', code: 'KEYS_CORRUPT' };
    }

    // Return boolean flags per field — never return values (even masked) to prevent round-trip overwrites
    /** @type {Record<string, boolean>} */
    const fields = {};
    for (const k of Object.keys(keysData)) {
      if (k === 'createdAt') continue;
      fields[k] = true;
    }
    const payload = { configured: /** @type {const} */ (true), fields, createdAt: keysData.createdAt || null };
    if (useCache) {
      keysCache.set(keysPath, { signature, payload });
    }
    return { status: 'ok', payload };
  };

  // Get keys configuration status for an exchange (returns per-field boolean flags)
  app.get('/api/:exchange/keys', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const keysPath = getExchangeKeysPath(exchange);
    const inspected = await inspectKeyFile(exchange, keysPath, 'read-keys');
    if (inspected.status === 'missing') {
      return res.json({ configured: false, keys: null });
    }
    if (inspected.status === 'unreadable') {
      return res.status(500).json({
        configured: false,
        code: inspected.code,
        error: 'Saved exchange key file could not be read. Check file permissions on the host and retry.',
      });
    }
    if (inspected.status === 'corrupt') {
      return res.status(500).json({
        configured: false,
        code: inspected.code,
        error: 'Saved exchange key file is corrupt and could not be parsed. Inspect or repair the file on the host, or save new keys to replace it.',
      });
    }
    res.json(inspected.payload);
  }));

  // Save keys for an exchange (shared handler for POST and PUT)
  const saveExchangeKeys = asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const body = req.body || {};

    const parsed = parseKeys(exchange, body);
    if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
    const keysData = { ...parsed.keys, createdAt: new Date().toISOString() };
    const keysPath = getExchangeKeysPath(exchange);

    if (body.confirmOverwrite !== true) {
      const existing = await inspectKeyFile(exchange, keysPath, 'save-keys', { useCache: false });
      if (existing.status === 'unreadable') {
        return res.status(409).json({
          success: false,
          code: existing.code,
          requiresOverwriteConfirmation: true,
          error: 'Saved exchange key file could not be read. Confirm overwriting the unreadable file before saving new keys.',
        });
      }
      if (existing.status === 'corrupt') {
        return res.status(409).json({
          success: false,
          code: existing.code,
          requiresOverwriteConfirmation: true,
          error: 'Saved exchange key file is corrupt and could not be parsed. Confirm overwriting the corrupt file before saving new keys.',
        });
      }
    }

    keysCache.delete(keysPath);
    writeJSON(keysPath, keysData);
    keysLogger(exchange, '/api/:exchange/keys').info(`ℹ️ 🔑 [${exchange}] API keys configured`, {
      action: 'save-keys',
      method: req.method,
    });
    const configured = getAdapterConfiguredState(exchange);
    res.json({ success: true, exchange, configured });
  });
  app.put('/api/:exchange/keys', saveExchangeKeys);

  // Test connection for an exchange
  app.post('/api/:exchange/test-connection', async (req, res) => {
    const { exchange } = req.params;
    const { createAdapter, getAdapter } = require('../adapters');
    const draft = req.body?.keys;
    let adapter;
    if (draft !== undefined) {
      const parsed = parseKeys(exchange, draft ?? {});
      if (parsed.error) return res.status(400).json({ success: false, exchange, error: parsed.error });
      const keys = parsed.keys;
      adapter = createAdapter(exchange);
      // The balance query signs with this request's credentials. Cached
      // adapters and the on-disk keys remain available to running funds.
      adapter.loadCredentials = () => ({
        apiKey: keys.name ?? keys.apiKey,
        // A Coinbase draft PEM is parsed here, uncached, so it never replaces
        // the saved key's signing-key cache entry.
        apiSecret: keys.privateKey !== undefined ? parseSigningKey(keys.privateKey) : keys.apiSecret,
      });
    } else {
      adapter = getAdapter(exchange);
    }
    const { productId, quoteCurrency } = resolveTestQuote(exchange);

    if (draft === undefined && !adapter.hasValidKeys()) {
      return res.status(400).json({ success: false, exchange, error: 'API keys not configured or invalid. Please save valid API keys first.' });
    }

    const balance = await adapter.getAccountBalance(quoteCurrency).catch(err => {
      return { _error: draft === undefined
        ? err.message || 'Connection failed'
        : 'The exchange could not verify these keys. Check the credentials and account permissions.' };
    });

    if (balance._error) {
      return res.status(400).json({ success: false, exchange, error: balance._error });
    }

    res.json({ success: true, exchange, balance, quoteCurrency, productId });
  });

  // Delete keys for an exchange
  app.delete('/api/:exchange/keys', (req, res) => {
    const { exchange } = req.params;
    const keysPath = getExchangeKeysPath(exchange);
    keysCache.delete(keysPath);

    if (fs.existsSync(keysPath)) {
      fs.unlinkSync(keysPath);
      keysLogger(exchange, '/api/:exchange/keys').info(`ℹ️ [${exchange}] API keys deleted`, { action: 'delete-keys' });
    }

    // Report the REAL post-delete state rather than hardcoding false (issue #688):
    // a stale/legacy credential source could still leave the adapter usable even
    // after this file is gone, and the UI should reflect that instead of hiding it.
    // Any exchange without a registered adapter (unknown/unsupported) falls back
    // to false, matching the pre-existing behavior for that case.
    let configured = false;
    try {
      const { getAdapter } = require('../adapters');
      const adapter = getAdapter(exchange);
      // Drop credential-derived memory held by the cached adapter (Coinbase
      // signing key and account lookups) so the deleted key is not kept.
      adapter.clearCredentialCaches?.();
      configured = adapter.hasValidKeys();
    } catch (err) {
      keysLogger(exchange, '/api/:exchange/keys').warn(`⚠️ [${exchange}] Could not resolve adapter to verify post-delete state`, { error: err.message });
    }

    res.json({ success: true, exchange, configured });
  });
};
