// @ts-check
/**
 * Pure credential-shape checks shared by key-saving routes and adapters.
 * These checks only establish plausible shape; they never contact an exchange.
 */

const fs = require('node:fs');

const validateCoinbaseKeys = (keys) => {
  const apiKey = keys?.name || keys?.apiKey;
  const apiSecret = keys?.privateKey || keys?.apiSecret;
  if (typeof apiKey !== 'string' || typeof apiSecret !== 'string') return false;
  if (apiKey.length < 10) return false;
  return apiSecret.includes('-----BEGIN') || apiSecret.length >= 50;
};

const validateStandardExchangeKeys = (keys) => {
  const apiKey = keys?.apiKey || keys?.key;
  const apiSecret = keys?.apiSecret || keys?.secret;
  return typeof apiKey === 'string' && typeof apiSecret === 'string' &&
    apiKey.length >= 10 && apiSecret.length >= 10;
};

/**
 * Stat signature for a keys file, or null when missing.
 * Combines mtimeMs, size, ctimeMs, and ino so both atomic replacements and
 * same-size in-place edits invalidate cached credentials.
 * @param {string} keysPath
 * @returns {string | null}
 */
const statKeyFile = (keysPath) => {
  let st;
  try {
    st = fs.statSync(keysPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  return `${st.mtimeMs}:${st.size ?? 0}:${st.ctimeMs ?? 0}:${st.ino ?? 0}`;
};

/**
 * Build the `hasValidKeys` / `loadCredentials` pair for an adapter that reads
 * a single keys file. Only ever consults `keysPath` (no legacy fallback; see
 * issue #688 in the Coinbase adapter). Caches the parsed credentials keyed by
 * the file's stat signature so private REST calls do not re-read/parse disk on
 * every request; missing and unreadable/corrupt files are never cached.
 * @param {object} opts
 * @param {string} opts.keysPath - Keys file to read
 * @param {string} opts.label - Exchange display name used in error messages
 * @param {(keys: any) => boolean} opts.validate - Shape check for hasValidKeys
 * @param {(keys: any) => {apiKey: string, apiSecret: string}} opts.pick - Maps the file's fields to credentials (may return falsy fields)
 * @param {string} opts.requiredMessage - Error message when pick yields a missing credential
 * @param {() => void} [opts.onMissing] - Runs each time the file is found absent, so an adapter can drop credential-derived memory. Must be cheap and idempotent
 */
const createKeyFileLoader = ({ keysPath, label, validate, pick, requiredMessage, onMissing }) => {
  /** @type {{ signature: string, valid: boolean, apiKey: string | undefined, apiSecret: string | undefined } | null} */
  let cached = null;

  const loadCachedEntry = () => {
    // Stat BEFORE reading so a concurrent write leaves the cached signature
    // older than the content rather than pinning stale keys under a fresh stat.
    let signature;
    try {
      signature = statKeyFile(keysPath);
    } catch (err) {
      cached = null;
      throw err;
    }
    if (signature === null) {
      cached = null;
      onMissing?.();
      return null;
    }
    if (cached && cached.signature === signature) return cached;

    cached = null;
    const keys = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
    const picked = keys && typeof keys === 'object' ? pick(keys) : null;
    const entry = {
      signature,
      valid: Boolean(validate(keys)),
      apiKey: picked?.apiKey,
      apiSecret: picked?.apiSecret,
    };
    cached = entry;
    return entry;
  };

  const hasValidKeys = () => {
    try {
      const entry = loadCachedEntry();
      return entry ? entry.valid : false;
    } catch {
      return false;
    }
  };

  const loadCredentials = () => {
    let entry;
    try {
      entry = loadCachedEntry();
    } catch {
      throw new Error('Failed to parse API keys file: corrupted or invalid JSON');
    }
    if (!entry) {
      throw new Error(`API keys not configured. Please add your ${label} API keys.`);
    }
    if (!entry.apiKey || !entry.apiSecret) {
      throw new Error(requiredMessage);
    }

    return { apiKey: entry.apiKey, apiSecret: entry.apiSecret };
  };

  return { hasValidKeys, loadCredentials };
};

/**
 * Build a key-file loader for exchanges that store `apiKey`/`key` and `apiSecret`/`secret`.
 * @param {{keysPath: string, label: string}} opts
 */
const createStandardKeyFileLoader = ({ keysPath, label }) => createKeyFileLoader({
  keysPath,
  label,
  validate: validateStandardExchangeKeys,
  pick: (keys) => ({ apiKey: keys.apiKey || keys.key, apiSecret: keys.apiSecret || keys.secret }),
  requiredMessage: 'Invalid API keys. Both API key and secret are required.',
});

module.exports = {
  validateCoinbaseKeys,
  validateStandardExchangeKeys,
  createKeyFileLoader,
  createStandardKeyFileLoader,
};
