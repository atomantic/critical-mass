const crypto = require('node:crypto');
// Called through the module object so tests can stub signing failures.
const jwt = require('../../jwt');

/**
 * Prepare private key for JWT signing
 * Normalizes PEM format to ensure proper structure for ES256
 * @param {string} rawKey - Private key (PEM format or base64)
 * @returns {string} Key ready for JWT signing
 */
const preparePrivateKey = (rawKey) => {
  // If not PEM format, return as-is (will fail with descriptive error)
  if (!rawKey.includes('-----BEGIN')) {
    return rawKey;
  }

  // Normalize PEM format - extract header, content, and footer
  const pemMatch = rawKey.match(/(-----BEGIN [A-Z ]+-----)(.+)(-----END [A-Z ]+-----)/s);
  if (!pemMatch) {
    return rawKey;
  }

  const [, header, content, footer] = pemMatch;

  // Clean the content: remove all whitespace/newlines, then format properly
  const cleanContent = content.replace(/[\s\n\r]/g, '');

  // Split into 64-character lines (standard PEM line length)
  const lines = [];
  for (let i = 0; i < cleanContent.length; i += 64) {
    lines.push(cleanContent.substring(i, i + 64));
  }

  // Reconstruct proper PEM format
  return `${header}\n${lines.join('\n')}\n${footer}\n`;
};

/**
 * Single-slot cache for the parsed P-256 KeyObject of the active Coinbase
 * private key. Refreshes automatically when `apiSecret` changes (key rotation).
 * @type {{ rawSecret: string | null, keyObject: import('node:crypto').KeyObject | null }}
 */
let cachedEs256Key = { rawSecret: null, keyObject: null };

/**
 * Resolve a Coinbase ES256 signing key into a validated `KeyObject`, reusing
 * the parsed key when `apiSecret` is unchanged.
 * @param {string | import('node:crypto').KeyObject} apiSecret
 * @returns {import('node:crypto').KeyObject}
 */
const resolveSigningKey = (apiSecret) => {
  if (apiSecret instanceof crypto.KeyObject) return apiSecret;
  if (typeof apiSecret === 'string' && apiSecret === cachedEs256Key.rawSecret && cachedEs256Key.keyObject) {
    return cachedEs256Key.keyObject;
  }
  const pemKey = preparePrivateKey(apiSecret);
  const keyObject = jwt.toEs256Key(pemKey);
  if (typeof apiSecret === 'string') {
    cachedEs256Key = { rawSecret: apiSecret, keyObject };
  }
  return keyObject;
};

/**
 * Parse a PEM private key into a `KeyObject` without touching the single-slot
 * cache. Used for keys that are not saved yet (connection tests on a draft).
 * @param {string} rawSecret - PEM private key
 * @returns {import('node:crypto').KeyObject}
 */
const parseSigningKey = (rawSecret) => jwt.toEs256Key(preparePrivateKey(rawSecret));

/**
 * Drop the cached signing key so a deleted credential is not kept in memory.
 */
const clearSigningKeyCache = () => {
  cachedEs256Key = { rawSecret: null, keyObject: null };
};

/**
 * Generate JWT token for Coinbase Advanced Trade authentication.
 * REST requests pass a method and path, which add the `uri` claim; the
 * WebSocket user channel omits both and gets a token without `uri`.
 * @param {string} apiKey - Coinbase API key
 * @param {string | import('node:crypto').KeyObject} apiSecret - Coinbase API secret (PEM, base64, or parsed KeyObject)
 * @param {string} [requestMethod] - HTTP method (GET, POST, etc.)
 * @param {string} [requestPath] - API endpoint path
 * @returns {string} JWT token
 */
const generateJWT = (apiKey, apiSecret, requestMethod, requestPath) => {
  const algorithm = 'ES256';
  const claims = {};
  if (requestMethod && requestPath) {
    // Strip query parameters from path for JWT URI
    claims.uri = `${requestMethod} api.coinbase.com${requestPath.split('?')[0]}`;
  }

  const signingKey = resolveSigningKey(apiSecret);

  const token = jwt.signJwt(
    {
      iss: 'cdp',
      nbf: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 120, // 2 minutes
      sub: apiKey,
      ...claims,
    },
    signingKey,
    {
      algorithm,
      header: {
        kid: apiKey,
        nonce: crypto.randomBytes(16).toString('hex'),
      },
    }
  );

  return token;
};

/**
 * Get authentication headers for Coinbase API requests
 * @param {string} apiKey - Coinbase API key
 * @param {string} apiSecret - Coinbase API secret
 * @param {string} requestMethod - HTTP method (GET, POST, etc.)
 * @param {string} requestPath - API endpoint path
 * @returns {Object} Headers object with Authorization
 */
const getAuthHeaders = (apiKey, apiSecret, requestMethod, requestPath) => ({
  'Authorization': `Bearer ${generateJWT(apiKey, apiSecret, requestMethod, requestPath)}`,
  'Content-Type': 'application/json',
});

module.exports = {
  preparePrivateKey,
  parseSigningKey,
  clearSigningKeyCache,
  generateJWT,
  getAuthHeaders,
};
