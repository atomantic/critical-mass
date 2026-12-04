const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { signJwt, verifyHs256Jwt } = require('./jwt');
const { jsonReadError } = require('./json-diagnostics');
const { isLoopbackHost } = require('./gateway-listen');
const { log } = require('./logger');
const { httpError } = require('./routes/route-utils');

const COOKIE_NAME = 'critical_mass_operator';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 256;
const ATTEMPT_WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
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

const requestOriginMatches = (req, { websocket = false } = {}) => {
  const getHeader = (name) => (typeof req?.get === 'function' ? req.get(name) : req?.headers?.[name]) || '';
  const origin = getHeader('origin');
  if (!origin) return true;
  const hostHeader = getHeader('x-forwarded-host') || getHeader('host');
  const expectedHost = hostHeader.split(',')[0].trim();
  let forwardedProto = getHeader('x-forwarded-proto').split(',')[0].trim().toLowerCase();
  if (websocket) {
    // Proxies may forward the WebSocket scheme, while browsers send the page's HTTP(S) origin.
    if (forwardedProto === 'ws') forwardedProto = 'http';
    if (forwardedProto === 'wss') forwardedProto = 'https';
  }
  const expectedProtocol = forwardedProto || req?.protocol || (req?.socket?.encrypted ? 'https' : 'http');
  if (!URL.canParse(origin)) return false;
  const parsed = new URL(origin);
  return parsed.origin === origin
    && parsed.protocol === `${expectedProtocol}:`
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
 * @param {Function} [opts.onPasswordChanged] Called after successful credential persistence
 * @param {Function} [opts.onSessionsRevoked] Called after sign-out bumps the session epoch
 * @param {() => number} [opts.now] Clock for the failed-attempt window
 */
const createOperatorAuth = ({
  authFile = null,
  readJSON = null,
  writeJSON = null,
  bootstrapSecret = '',
  bootstrapSecretFile = '',
  onPasswordChanged = null,
  onSessionsRevoked = null,
  now = Date.now,
} = {}) => {
  // Single operator: one process-wide budget of failed credential checks per
  // window. A budget slot is reserved before hashing (so parallel guesses
  // cannot all pass the check) and refunded when the credential is correct.
  let window = { count: 0, expires: 0 };
  const reserveAttempt = () => {
    const time = now();
    if (time >= window.expires) window = { count: 0, expires: time + ATTEMPT_WINDOW_MS };
    if (window.count >= MAX_ATTEMPTS) {
      const retryAfter = String(Math.max(1, Math.ceil((window.expires - time) / 1000)));
      throw httpError(429, 'Too many authentication attempts; retry later', { 'Retry-After': retryAfter });
    }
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

  const passwordMatches = async (password) => {
    if (!password || !record?.salt || !record?.hash) return false;
    const expected = record;
    const hash = await hashPassword(password, expected.salt);
    return record === expected && timingSafeEqual(hash, expected.hash);
  };

  const persist = (next) => {
    if (authFile && writeJSON) writeJSON(authFile, next);
    record = next;
  };

  const authenticate = async (headers = {}, attemptReserved = false) => {
    if (!hasPassword()) return null;

    const bearer = readBearerToken(headers.authorization);
    if (bearer) {
      // Reserve before the KDF so every credential entry point shares the same
      // budget. Successful automation does not accumulate failed guesses.
      const attempt = attemptReserved ? null : reserveAttempt();
      if (await passwordMatches(bearer)) {
        if (attempt) attempt.count -= 1;
        return { source: 'bearer' };
      }
    }

    const session = parseCookies(headers.cookie)[COOKIE_NAME];
    if (!session) return null;
    return verifySession(session) ? { source: 'session' } : null;
  };

  const requireAuth = async (req, res, next) => {
    const auth = await authenticate(req.headers, req.operatorAttemptReserved);
    if (!auth) return res.status(401).json({ success: false, error: 'Operator authentication required' });
    if (auth.source === 'session' && !requestOriginMatches(req)) {
      return res.status(403).json({ success: false, error: 'Request origin is not authorized' });
    }
    req.operator = { role: 'operator', authSource: auth.source };
    next();
  };

  // Realtime bus upgrade check (src/realtime-bus.js): the same session cookie
  // or bearer password as requireAuth. A browser always sends Origin on a
  // WebSocket handshake, and it must name this gateway — the same rule as a
  // session-authenticated API request, so another page cannot ride the
  // operator's cookie.
  const authorizeUpgrade = async (req) => {
    if (!requestOriginMatches(req, { websocket: true })) return false;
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
      if (auth?.source === 'session' && !requestOriginMatches(req)) {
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

    app.post('/api/auth/session', validatePasswords, limitAttempts, async (req, res) => {
      if (authFileUnreadable) return res.status(503).json(authFileUnreadableError());
      if (isBootstrapping()) {
        return res.status(401).json({ success: false, error: 'Operator setup is required' });
      }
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
      if (auth?.source === 'session' && !requestOriginMatches(req)) {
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
      if (auth?.source === 'session' && !requestOriginMatches(req)) {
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
  MIN_BOOTSTRAP_SECRET_LENGTH,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_BYTES,
  SESSION_TTL_SECONDS,
  createOperatorAuth,
  isLoopbackRequest,
  parseCookies,
  readBearerToken,
};
