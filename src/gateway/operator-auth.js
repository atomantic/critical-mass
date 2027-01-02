const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { signJwt, verifyHs256Jwt } = require('../jwt');
const { jsonReadError } = require('../storage/json-diagnostics');
const { isGatewayOrigin, isLoopbackHost } = require('./gateway-listen');
const { log } = require('../logger');
const { httpError } = require('../routes/route-utils');

const COOKIE_NAME = 'critical_mass_operator';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 256;
const ATTEMPT_WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const BEARER_CACHE_TTL_MS = 60_000;
const MIN_BOOTSTRAP_SECRET_LENGTH = 32;
const BOOTSTRAP_HEADER = 'x-operator-bootstrap';
// Any of these means a proxy is in front, so the socket peer is not the client.
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip'];

const parseCookies = (header = '') => Object.fromEntries(
  header.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const separator = part.indexOf('=');
    return separator === -1
      ? [part, '']
      : [part.slice(0, separator), part.slice(separator + 1)];
  })
);

const readBearerToken = (header = '') => {
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1] || null;
};

const timingSafeEqual = (left, right) => {
  const leftBuffer = Buffer.from(String(left || ''));
  const rightBuffer = Buffer.from(String(right || ''));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

const requestOriginMatches = (req, { websocket = false, allowedOrigins = [] } = {}) => {
  const getHeader = (name) => (typeof req?.get === 'function' ? req.get(name) : req?.headers?.[name]) || '';
  const origin = getHeader('origin');
  if (!origin) return true;
  if (!URL.canParse(origin)) return false;
  const parsed = new URL(origin);
  if (parsed.origin !== origin) return false;
  if (allowedOrigins.length > 0 && isGatewayOrigin(origin, allowedOrigins)) return true;
  const hostHeader = getHeader('x-forwarded-host') || getHeader('host');
  const expectedHost = hostHeader.split(',')[0].trim();
  let forwardedProto = getHeader('x-forwarded-proto').split(',')[0].trim().toLowerCase();
  if (websocket) {
    // Proxies may forward the WebSocket scheme, while browsers send the page's HTTP(S) origin.
    if (forwardedProto === 'ws') forwardedProto = 'http';
    if (forwardedProto === 'wss') forwardedProto = 'https';
  }
  const expectedProtocol = forwardedProto || req?.protocol || (req?.socket?.encrypted ? 'https' : 'http');
  return parsed.protocol === `${expectedProtocol}:`
    && parsed.host.toLowerCase() === expectedHost.toLowerCase();
};

/**
 * A direct local browser: loopback socket peer, loopback Host, a same-origin
 * Origin (if any), and no forwarding headers. A proxy that adds no headers at
 * all is indistinguishable from this; put such a proxy in front only after
 * enrolling a password, or configure OPERATOR_BOOTSTRAP_SECRET.
 */
const isLoopbackRequest = (req) => {
  if (!requestOriginMatches(req) || !isLoopbackHost(req?.socket?.remoteAddress)) return false;
  const getHeader = (name) => (typeof req?.get === 'function' ? req.get(name) : req?.headers?.[name]) || '';
  const hasHeader = (name) => (req?.headers ? name in req.headers : Boolean(getHeader(name)));
  const host = getHeader('host').trim();
  const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
  return Boolean(host) && isLoopbackHost(hostname) && !FORWARDING_HEADERS.some(hasHeader);
};

const submittedSecret = (body = {}) => {
  const value = body.password ?? body.token;
  return typeof value === 'string' ? value : '';
};

const checkPasswordSize = (password) => {
  if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
    throw httpError(400, `Password must be at most ${MAX_PASSWORD_BYTES} bytes`);
  }
};
const hashPassword = (password, saltHex) => {
  checkPasswordSize(password);
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, Buffer.from(saltHex, 'hex'), 32, (error, key) => {
      if (error) return reject(error);
      resolve(key.toString('hex'));
    });
  });
};

const makeRecord = async (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    kdf: 'scrypt',
    salt,
    hash: await hashPassword(password, salt),
    sessionKey: crypto.randomBytes(32).toString('hex'),
    sessionEpoch: 1,
    updatedAt: new Date().toISOString(),
  };
};

/**
 * @param {string} file
 * @returns {string|null} Why the file is unreadable, or null when it is
 *   missing or holds a password record. A leftover `{ state: 'bootstrap' }`
 *   marker from earlier releases counts as "no password yet". Anything else
 *   present is invalid.
 */
const unreadableAuthFileReason = (file) => {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT' ? null : jsonReadError(err, path.basename(file)).message;
  }
  if (!content.trim()) return 'file is empty';
  try {
    const saved = JSON.parse(content);
    const recognized = (saved?.salt && saved?.hash) || saved?.state === 'bootstrap';
    return recognized ? null : 'no password record or bootstrap marker';
  } catch (err) {
    return jsonReadError(err, path.basename(file)).message;
  }
};

const authFileUnreadableError = () => ({
  success: false,
  error: 'Operator auth file is unreadable; move data/operator-auth.json aside and restart the gateway to re-enroll',
});

/**
 * Operator auth starts in a fail-closed bootstrap state. The first password is
 * enrolled either from a direct loopback connection (no secret configured, so
 * the gateway is loopback-only) or, when OPERATOR_BOOTSTRAP_SECRET is set
 * (Docker, Umbrel, remote binds), by presenting that secret out of band. It is
 * only accepted while no password is enrolled.
 *
 * @param {Object} [opts]
 * @param {string} [opts.authFile]
 * @param {Function} [opts.readJSON]
 * @param {Function} [opts.writeJSON]
 * @param {string} [opts.bootstrapSecret]
 * @param {string} [opts.bootstrapSecretFile] Deleted once a password is enrolled
 * @param {string[]} [opts.allowedOrigins] Explicit credentialed CORS origins allowed in addition to same-origin
 * @param {Function} [opts.onPasswordChanged] Called after successful credential persistence
 * @param {Function} [opts.onSessionsRevoked] Called after sign-out bumps the session epoch
 * @param {() => number} [opts.now] Clock for the failed-attempt window and Bearer cache TTL
 */
const createOperatorAuth = ({
  authFile = null,
  readJSON = null,
  writeJSON = null,
  bootstrapSecret = '',
  bootstrapSecretFile = '',
  allowedOrigins = [],
  onPasswordChanged = null,
  onSessionsRevoked = null,
  now = Date.now,
} = {}) => {
  const normalizedAllowedOrigins = Array.isArray(allowedOrigins)
    ? allowedOrigins.map((origin) => String(origin || '').trim()).filter(Boolean)
    : [];
  const originMatches = (req, { websocket = false } = {}) => requestOriginMatches(req, {
    websocket,
    allowedOrigins: normalizedAllowedOrigins,
  });

  // Single operator: one process-wide budget of failed credential checks per
  // window. A budget slot is reserved before hashing distinct candidates (so
  // parallel wrong guesses cannot all pass the check) and refunded on match.
  let window = { count: 0, expires: 0 };
  const refreshWindow = () => {
    const time = now();
    if (time >= window.expires) window = { count: 0, expires: time + ATTEMPT_WINDOW_MS };
    return time;
  };
  const rateLimitError = (time) => {
    const retryAfter = String(Math.max(1, Math.ceil((window.expires - time) / 1000)));
    return httpError(429, 'Too many authentication attempts; retry later', { 'Retry-After': retryAfter });
  };
  const checkAttemptLimit = () => {
    const time = refreshWindow();
    if (window.count >= MAX_ATTEMPTS) throw rateLimitError(time);
  };
  const reserveAttempt = () => {
    const time = refreshWindow();
    if (window.count >= MAX_ATTEMPTS) throw rateLimitError(time);
    window.count += 1;
    return window;
  };
  const refundAttempt = (req) => {
    const entry = req?.operatorAttemptEntry;
    if (!entry) return;
    req.operatorAttemptEntry = null;
    if (entry.count > 0) entry.count -= 1;
  };
  const limitAttempts = (req, res, next) => {
    try {
      req.operatorAttemptEntry = reserveAttempt();
      req.operatorAttemptReserved = true;
      next();
    } catch (error) {
      res.set('Retry-After', error.headers['Retry-After']);
      res.status(error.status).json({ success: false, error: error.message });
    }
  };
  const validatePasswords = (req, res, next) => {
    for (const value of [submittedSecret(req.body), req.body?.currentPassword, readBearerToken(req.headers.authorization)]) {
      if (typeof value === 'string') checkPasswordSize(value);
    }
    next();
  };

  let record = null;
  // A present-but-unreadable auth file must NOT look like "no password set":
  // that would reopen bootstrap enrollment. Fail closed until the operator
  // moves the file aside.
  let authFileUnreadable = false;
  if (authFile && readJSON) {
    const reason = unreadableAuthFileReason(authFile);
    if (reason) {
      authFileUnreadable = true;
      log('ERROR', `🔐 ${authFile} is present but unreadable (${reason}). Operator sign-in and enrollment are refused. Move that file aside (do not delete it if it holds a password you need) and restart to re-enroll.`);
    } else {
      const saved = readJSON(authFile, null);
      if (saved?.salt && saved?.hash) record = saved;
    }
  }

  if (bootstrapSecret && Buffer.byteLength(bootstrapSecret) < MIN_BOOTSTRAP_SECRET_LENGTH) {
    throw new Error(`OPERATOR_BOOTSTRAP_SECRET must be at least ${MIN_BOOTSTRAP_SECRET_LENGTH} bytes`);
  }

  const hasPassword = () => Boolean(record?.salt && record?.hash);
  const isBootstrapping = () => !hasPassword() && !authFileUnreadable;
  const hasRemoteBootstrap = () => Boolean(isBootstrapping() && bootstrapSecret);
  // With a secret configured it is always required; without one the gateway is
  // loopback-only and a direct local browser may enroll.
  const allowsLocalBootstrap = (req) => !hasRemoteBootstrap() && isLoopbackRequest(req);
  const canBootstrap = (req) => (hasRemoteBootstrap()
    ? timingSafeEqual(req.get(BOOTSTRAP_HEADER), bootstrapSecret)
    : allowsLocalBootstrap(req));

  // Sessions are signed with a random per-install key that is independent of the
  // password hash, and carry the epoch they were minted in. Bumping the epoch
  // (sign-out, password change) revokes every outstanding session.
  const sessionEpoch = () => (Number.isInteger(record?.sessionEpoch) ? record.sessionEpoch : 1);
  const sessionSecret = () => record?.sessionKey || '';

  // Lazy migration: records written before sessionKey existed get one on first
  // load. This signs out existing browser sessions exactly once.
  if (record?.salt && record?.hash && !record.sessionKey) {
    const migrated = { ...record, sessionKey: crypto.randomBytes(32).toString('hex'), sessionEpoch: 1 };
    try {
      if (authFile && writeJSON) writeJSON(authFile, migrated);
    } catch (error) {
      log('WARN', `🔐 Could not persist the new session key to ${authFile}: ${error.message}. Sessions will reset on restart.`);
    }
    record = migrated;
  }

  const createSession = () => signJwt(
    { sub: 'operator', role: 'operator', ep: sessionEpoch() },
    sessionSecret(),
    { algorithm: 'HS256', audience: 'critical-mass', issuer: 'critical-mass', expiresIn: SESSION_TTL_SECONDS }
  );

  const verifySession = (token) => {
    const claims = verifyHs256Jwt(token, sessionSecret(), { audience: 'critical-mass', issuer: 'critical-mass' });
    return Boolean(claims) && claims.ep === sessionEpoch();
  };

  // Short-lived in-memory digest of the verified Bearer secret, keyed to the
  // active password record and sessionEpoch with a per-process HMAC key.
  // Concurrent valid Bearer calls reuse either the cached digest or the single
  // in-flight scrypt check instead of burning scrypt CPU or rate-limit slots.
  const bearerCacheKey = crypto.randomBytes(32);
  let verifiedBearer = null;
  const inflightBearer = new Map();

  const computeBearerDigest = (password, targetRecord, epoch) => crypto
    .createHmac('sha256', bearerCacheKey)
    .update(`${targetRecord.salt}\0${targetRecord.hash}\0${targetRecord.updatedAt || ''}\0${epoch}\0`)
    .update(password)
    .digest();

  const matchesVerifiedBearer = (digest, targetRecord, epoch, time) => Boolean(
    verifiedBearer
    && verifiedBearer.record === targetRecord
    && verifiedBearer.epoch === epoch
    && time < verifiedBearer.expiresAt
    && crypto.timingSafeEqual(digest, verifiedBearer.digest)
  );

  const passwordMatches = async (password, targetRecord = record) => {
    if (!password || !targetRecord?.salt || !targetRecord?.hash) return false;
    const hash = await hashPassword(password, targetRecord.salt);
    return record === targetRecord && timingSafeEqual(hash, targetRecord.hash);
  };

  const persist = (next) => {
    if (authFile && writeJSON) writeJSON(authFile, next);
    record = next;
    verifiedBearer = null;
    inflightBearer.clear();
  };

  const authenticate = async (headers = {}, attemptReserved = false) => {
    if (!hasPassword()) return null;

    const bearer = readBearerToken(headers.authorization);
    if (bearer) {
      checkPasswordSize(bearer);
      const expected = record;
      const epoch = sessionEpoch();
      const digest = computeBearerDigest(bearer, expected, epoch);
      const digestKey = digest.toString('hex');

      const existing = inflightBearer.get(digestKey);
      if (existing && existing.record === expected && existing.epoch === epoch) {
        const matched = await existing.promise;
        if (matched && record === expected && sessionEpoch() === epoch) {
          return { source: 'bearer' };
        }
        if (!attemptReserved) reserveAttempt();
      } else {
        if (!attemptReserved) checkAttemptLimit();
        if (matchesVerifiedBearer(digest, expected, epoch, now())) {
          return { source: 'bearer' };
        }
        // Reserve before the KDF so every credential entry point shares the same
        // budget. Successful automation does not accumulate failed guesses.
        const attempt = attemptReserved ? null : reserveAttempt();
        const verification = passwordMatches(bearer, expected).finally(() => {
          if (inflightBearer.get(digestKey)?.promise === verification) {
            inflightBearer.delete(digestKey);
          }
        });
        inflightBearer.set(digestKey, { record: expected, epoch, promise: verification });
        if (await verification) {
          if (attempt && attempt.count > 0) attempt.count -= 1;
          if (record === expected && sessionEpoch() === epoch) {
            verifiedBearer = { record: expected, epoch, digest, expiresAt: now() + BEARER_CACHE_TTL_MS };
            return { source: 'bearer' };
          }
        }
      }
    }

    const session = parseCookies(headers.cookie)[COOKIE_NAME];
    if (!session) return null;
    return verifySession(session) ? { source: 'session' } : null;
  };

  const requireAuth = async (req, res, next) => {
    const auth = await authenticate(req.headers, req.operatorAttemptReserved);
    if (!auth) return res.status(401).json({ success: false, error: 'Operator authentication required' });
    if (auth.source === 'session' && !originMatches(req)) {
      return res.status(403).json({ success: false, error: 'Request origin is not authorized' });
    }
    req.operator = { role: 'operator', authSource: auth.source };
    next();
  };

  // Realtime bus upgrade check (src/gateway/realtime-bus.js): the same session cookie
  // or bearer password as requireAuth. A browser always sends Origin on a
  // WebSocket handshake, and it must name this gateway or an explicitly
  // configured CORS origin — the same rule as a session-authenticated API
  // request, so another page cannot ride the operator's cookie.
  const authorizeUpgrade = async (req) => {
    if (!originMatches(req, { websocket: true })) return false;
    return Boolean(await authenticate(req.headers));
  };

  const setSessionCookie = (req, res) => {
    const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const secure = req.secure || forwardedProto === 'https';
    res.cookie(COOKIE_NAME, createSession(), {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      maxAge: SESSION_TTL_SECONDS * 1000,
      path: '/',
    });
  };

  const registerSessionRoutes = (app) => {
    app.get('/api/auth/session', async (req, res) => {
      const auth = await authenticate(req.headers, req.operatorAttemptReserved);
      if (auth?.source === 'session' && !originMatches(req)) {
        return res.status(403).json({ success: false, error: 'Request origin is not authorized' });
      }
      if (auth?.source === 'session') setSessionCookie(req, res);
      res.json({
        authenticated: Boolean(auth),
        required: true,
        bootstrapRequired: isBootstrapping(),
        bootstrapSecretRequired: isBootstrapping() && !allowsLocalBootstrap(req),
        ...(authFileUnreadable && { authFileUnreadable: true }),
      });
    });

    // Readiness and empty-submission answers come before the shared attempt budget:
    // neither one guesses a password. A cross-site page can send a text/plain POST
    // without a preflight, and that body arrives unparsed as an empty password.
    const checkSessionReady = (req, res, next) => {
      if (authFileUnreadable) return res.status(503).json(authFileUnreadableError());
      if (isBootstrapping()) {
        return res.status(401).json({ success: false, error: 'Operator setup is required' });
      }
      if (!submittedSecret(req.body)) {
        return res.status(400).json({ success: false, error: 'Password is required' });
      }
      next();
    };

    app.post('/api/auth/session', checkSessionReady, validatePasswords, limitAttempts, async (req, res) => {
      if (!await passwordMatches(submittedSecret(req.body))) {
        return res.status(401).json({ success: false, error: 'Invalid operator password' });
      }
      refundAttempt(req);
      setSessionCookie(req, res);
      res.json({ authenticated: true, required: true });
    });

    app.put('/api/auth/password', validatePasswords, limitAttempts, async (req, res) => {
      if (authFileUnreadable) return res.status(503).json(authFileUnreadableError());
      const previousRecord = record;
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      if (Buffer.byteLength(password) < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ success: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
      }
      if (isBootstrapping() && !canBootstrap(req)) {
        return res.status(403).json({ success: false, error: 'Initial operator setup requires loopback access or a valid bootstrap secret' });
      }
      const auth = await authenticate(req.headers, req.operatorAttemptReserved);
      if (auth?.source === 'session' && !originMatches(req)) {
        return res.status(403).json({ success: false, error: 'Request origin is not authorized' });
      }
      // A bearer token already proves knowledge of the current password (it IS the
      // password); a session cookie does not, so it must not exempt the caller from
      // the currentPassword check below.
      if (hasPassword() && auth?.source !== 'bearer') {
        if (!currentPassword) {
          return res.status(401).json({ success: false, error: 'Current password is required' });
        }
        if (!await passwordMatches(currentPassword)) {
          return res.status(401).json({ success: false, error: 'Current password is incorrect' });
        }
      }
      refundAttempt(req);
      const nextRecord = await makeRecord(password);
      if (record !== previousRecord) throw httpError(409, 'Operator password changed; retry with current credentials');
      persist({
        ...nextRecord,
        sessionEpoch: sessionEpoch() + 1,
      });
      onPasswordChanged?.();
      if (bootstrapSecretFile) {
        try { fs.unlinkSync(bootstrapSecretFile); } catch { /* already gone, or a password is enrolled */ }
      }
      setSessionCookie(req, res);
      log('INFO', '🔐 Operator password set — gateway sign-in is now required');
      res.json({ authenticated: true, required: true, bootstrapRequired: false });
    });

    app.delete('/api/auth/session', async (req, res) => {
      const auth = await authenticate(req.headers, req.operatorAttemptReserved);
      if (auth?.source === 'session' && !originMatches(req)) {
        return res.status(403).json({ success: false, error: 'Request origin is not authorized' });
      }
      // Only a valid session may revoke: bump the epoch so a copied cookie dies too.
      if (auth?.source === 'session' && hasPassword()) {
        persist({ ...record, sessionEpoch: sessionEpoch() + 1 });
        onSessionsRevoked?.();
      }
      res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'strict', path: '/' });
      res.status(204).send();
    });
  };

  return {
    authenticate,
    registerSessionRoutes,
    requireAuth,
    authorizeUpgrade,
    hasPassword,
    hasRemoteBootstrap,
    isBootstrapping,
  };
};

module.exports = {
  COOKIE_NAME,
  BOOTSTRAP_HEADER,
  BEARER_CACHE_TTL_MS,
  MIN_BOOTSTRAP_SECRET_LENGTH,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_BYTES,
  SESSION_TTL_SECONDS,
  createOperatorAuth,
  isLoopbackRequest,
  requestOriginMatches,
};
