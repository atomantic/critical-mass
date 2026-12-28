const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  BEARER_CACHE_TTL_MS,
  BOOTSTRAP_HEADER,
  createOperatorAuth,
  isLoopbackRequest,
  MIN_BOOTSTRAP_SECRET_LENGTH,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_BYTES,
  requestOriginMatches,
  SESSION_TTL_SECONDS,
} = require('../src/gateway/operator-auth');
const { signJwt } = require('../src/jwt');
const { readJSON, writeJSON } = require('../src/shared-utils');
const { createCorsMiddleware, isLoopbackHost } = require('../src/gateway/gateway-listen');

const PASSWORD = 'gateway-password-1';
const NEW_PASSWORD = 'gateway-password-2';
const BOOTSTRAP_SECRET = 'bootstrap-secret-with-at-least-32-bytes';
const tmpFiles = [];
const seedHashes = new Map();

const tmpAuthFile = () => {
  const file = path.join(os.tmpdir(), `operator-auth-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  tmpFiles.push(file);
  return file;
};

const seedPassword = (file, password = PASSWORD) => {
  // Reuse fixture material while each auth instance keeps its own storage.
  if (!seedHashes.has(password)) {
    const salt = crypto.randomBytes(16).toString('hex');
    seedHashes.set(password, { salt, hash: crypto.scryptSync(password, Buffer.from(salt, 'hex'), 32).toString('hex') });
  }
  writeJSON(file, {
    kdf: 'scrypt',
    ...seedHashes.get(password),
    updatedAt: new Date().toISOString(),
  });
};

after(() => {
  for (const file of tmpFiles) {
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
});

// Each scenario gets its own listener, app and auth instance, so suites that
// mock nothing can run their tests concurrently. Suites (or tests) that mock a
// global stay serial.
const withServer = async (authOpts, run, { corsMiddleware = null } = {}) => {
  const app = express();
  if (corsMiddleware) app.use(corsMiddleware);
  const auth = createOperatorAuth(authOpts);
  const reached = { providers: 0, runs: 0 };
  app.use(express.json());
  auth.registerSessionRoutes(app);
  app.use('/api', auth.requireAuth);
  app.get('/api/providers', (req, res) => {
    reached.providers += 1;
    res.json({ providers: [] });
  });
  app.post('/api/runs', (req, res) => {
    reached.runs += 1;
    res.status(202).json({ runId: 'test' });
  });

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run({ auth, baseUrl: `http://127.0.0.1:${server.address().port}`, reached });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
};

// Outside the concurrent suites: it mocks console.error and counts the calls.
describe('operator authentication startup logging', () => {
  it('keeps malformed credential contents out of startup logs and fails closed', async (t) => {
    const authFile = tmpAuthFile();
    const syntheticSessionKey = 'SYNTHETIC_SESSION_KEY';
    fs.writeFileSync(authFile, `{"sessionKey":${syntheticSessionKey}}`);
    const startupLog = t.mock.method(console, 'error', () => {});

    await withServer({ authFile, readJSON, writeJSON, bootstrapSecret: BOOTSTRAP_SECRET }, async ({ auth, baseUrl }) => {
      assert.equal(auth.isBootstrapping(), false);
      assert.equal(auth.hasRemoteBootstrap(), false);
      const session = await fetch(`${baseUrl}/api/auth/session`).then(response => response.json());
      assert.equal(session.authFileUnreadable, true);
    });

    assert.equal(startupLog.mock.callCount(), 1);
    const [message] = startupLog.mock.calls[0].arguments;
    assert.doesNotMatch(message, /sessionKey|SYNTHETIC/);
    assert.ok(message.includes(`${path.basename(authFile)}: invalid JSON (ERR_INVALID_JSON)`));
    assert.match(message, /Move that file aside .* and restart to re-enroll/);
  });
});

describe('operator authentication bootstrap', { concurrency: true }, () => {
  it('starts in a fail-closed bootstrap state when no password file exists', () => {
    assert.doesNotThrow(() => createOperatorAuth({}));
    const auth = createOperatorAuth({});
    assert.equal(auth.isBootstrapping(), true);
    assert.equal(auth.hasPassword(), false);
  });

  it('blocks APIs and reports bootstrap state when no password is configured', async () => {
    await withServer({ authFile: tmpAuthFile(), readJSON, writeJSON }, async ({ baseUrl, reached }) => {
      const session = await fetch(`${baseUrl}/api/auth/session`).then((r) => r.json());
      assert.deepEqual(session, {
        authenticated: false,
        required: true,
        bootstrapRequired: true,
        bootstrapSecretRequired: false,
      });

      const providerResponse = await fetch(`${baseUrl}/api/providers`);
      const runResponse = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(providerResponse.status, 401);
      assert.equal(runResponse.status, 401);
      assert.deepEqual(reached, { providers: 0, runs: 0 });
    });
  });

  it('guards realtime upgrades while bootstrap is incomplete', async () => {
    const auth = createOperatorAuth({});
    assert.equal(await auth.authorizeUpgrade({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), false);
  });

  it('recognizes only direct loopback addresses as locally trusted', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackHost('100.64.0.10'), false);
    assert.equal(isLoopbackHost('::ffff:192.168.1.10'), false);

    const request = (remoteAddress, host = 'localhost:5570', extra = {}) => ({
      socket: { remoteAddress },
      get: (name) => (name === 'host' ? host : extra[name] || ''),
    });
    assert.equal(isLoopbackRequest(request('127.0.0.1')), true);
    assert.equal(isLoopbackRequest(request('127.0.0.1', '127.0.0.1:5571')), true);
    assert.equal(isLoopbackRequest(request('::1', '[::1]:5571')), true);
    assert.equal(isLoopbackRequest(request('100.64.0.10')), false);
    assert.equal(isLoopbackRequest(request('127.0.0.1', 'critical-mass.example')), false);
    assert.equal(isLoopbackRequest(request('127.0.0.1', '')), false);
    // DNS rebinding: a loopback socket carrying a foreign Host is not a local browser.
    assert.equal(isLoopbackRequest(request('127.0.0.1', 'evil.example:5571')), false);

    const proxied = (headers) => ({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:5570', ...headers },
    });
    assert.equal(isLoopbackRequest(proxied({})), true);
    for (const header of ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip']) {
      assert.equal(isLoopbackRequest(proxied({ [header]: '127.0.0.1' })), false, header);
    }
    assert.equal(isLoopbackRequest(proxied({ 'x-forwarded-for': '' })), false);

    const requestWithOrigin = (remoteAddress, host, origin) => ({
      socket: { remoteAddress },
      get: (name) => name === 'host' ? host : name === 'origin' ? origin : '',
    });
    assert.equal(isLoopbackRequest(requestWithOrigin('127.0.0.1', 'localhost:5570', 'http://localhost:5570')), true);
    assert.equal(isLoopbackRequest(requestWithOrigin('127.0.0.1', 'localhost:5570', 'https://foreign.ts.net')), false);
  });

  it('rejects short remote bootstrap secrets at startup', () => {
    assert.throws(
      () => createOperatorAuth({ bootstrapSecret: 'too-short' }),
      new RegExp(`at least ${MIN_BOOTSTRAP_SECRET_LENGTH} bytes`)
    );
  });

  it('rejects remote enrollment without the configured one-time bootstrap secret', async () => {
    await withServer({
      authFile: tmpAuthFile(),
      readJSON,
      writeJSON,
      bootstrapSecret: BOOTSTRAP_SECRET,
    }, async ({ baseUrl }) => {
      const session = await fetch(`${baseUrl}/api/auth/session`).then((r) => r.json());
      assert.equal(session.bootstrapSecretRequired, true);

      for (const headers of [
        { 'Content-Type': 'application/json' },
        { 'Content-Type': 'application/json', [BOOTSTRAP_HEADER]: 'not-the-secret' },
      ]) {
        const response = await fetch(`${baseUrl}/api/auth/password`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(response.status, 403);
      }
    });
  });

  it('enrolls from a direct loopback request without any secret when none is configured', async () => {
    const authFile = tmpAuthFile();
    await withServer({ authFile, readJSON, writeJSON }, async ({ auth, baseUrl }) => {
      assert.equal(auth.hasRemoteBootstrap(), false);
      const enrolled = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(enrolled.status, 200);
      assert.equal(auth.hasPassword(), true);
    });
  });

  it('refuses loopback requests that carry proxy headers or a foreign Host unless a secret is sent', async () => {
    await withServer({ authFile: tmpAuthFile(), readJSON, writeJSON }, async ({ baseUrl }) => {
      const put = (headers) => fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal((await put({ 'X-Forwarded-For': '203.0.113.9' })).status, 403);
      assert.equal((await put({ 'X-Real-IP': '203.0.113.9' })).status, 403);
      const session = await fetch(`${baseUrl}/api/auth/session`, { headers: { 'X-Forwarded-For': '203.0.113.9' } }).then((r) => r.json());
      assert.equal(session.bootstrapSecretRequired, true);
    });
  });

  it('requires the configured secret even for direct loopback requests', async () => {
    await withServer({ authFile: tmpAuthFile(), readJSON, writeJSON, bootstrapSecret: BOOTSTRAP_SECRET }, async ({ auth, baseUrl }) => {
      assert.equal(auth.hasRemoteBootstrap(), true);
      const put = (headers = {}) => fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal((await put()).status, 403);
      assert.equal((await put({ [BOOTSTRAP_HEADER]: BOOTSTRAP_SECRET })).status, 200);
    });
  });

  it('accepts a valid remote bootstrap secret once without returning it', async () => {
    const authFile = tmpAuthFile();
    const bootstrapSecretFile = tmpAuthFile();
    fs.writeFileSync(bootstrapSecretFile, BOOTSTRAP_SECRET, { mode: 0o600 });
    await withServer({
      authFile,
      readJSON,
      writeJSON,
      bootstrapSecret: BOOTSTRAP_SECRET,
      bootstrapSecretFile,
    }, async ({ auth, baseUrl }) => {
      const enrolled = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [BOOTSTRAP_HEADER]: BOOTSTRAP_SECRET,
        },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(enrolled.status, 200);
      assert.doesNotMatch(await enrolled.text(), new RegExp(BOOTSTRAP_SECRET));
      assert.equal(fs.existsSync(bootstrapSecretFile), false);

      assert.equal(auth.hasRemoteBootstrap(), false);
      const enrolledRecord = readJSON(authFile, null);
      const removed = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${PASSWORD}` },
      });
      assert.equal(removed.status, 404);

      const reused = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [BOOTSTRAP_HEADER]: BOOTSTRAP_SECRET,
        },
        body: JSON.stringify({ password: NEW_PASSWORD }),
      });
      assert.equal(reused.status, 401);
      assert.equal(Object.hasOwn(enrolledRecord, 'bootstrapConsumedHash'), false);
      assert.deepEqual(readJSON(authFile, null), enrolledRecord);
    });
  });

  it('rejects cross-origin bootstrap enrollment without bootstrap secret, even when CORS preflight is allowed', async () => {
    const authFile = tmpAuthFile();
    const foreignOrigin = 'https://void.gateway.example.ts.net';
    const corsMiddleware = createCorsMiddleware(['http://localhost:5570', 'http://localhost:5571', foreignOrigin]);

    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl, reached }) => {
      // 1. CORS preflight succeeds only because this exact origin is configured.
      const preflight = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'OPTIONS',
        headers: {
          Origin: foreignOrigin,
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'Content-Type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), foreignOrigin);

      // 2. Session check from foreign origin reports bootstrapSecretRequired
      const session = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Origin: foreignOrigin },
      }).then((r) => r.json());
      assert.equal(session.bootstrapRequired, true);
      assert.equal(session.bootstrapSecretRequired, true);

      // 3. Attempt to enroll password from foreign origin without bootstrap secret fails with 403
      const enroll = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Origin: foreignOrigin,
        },
        body: JSON.stringify({ password: NEW_PASSWORD }),
      });
      assert.equal(enroll.status, 403);
      assert.equal(fs.existsSync(authFile), false, 'password file was not created');

      // 4. Rejected password cannot authorize protected endpoints
      const protectedRes = await fetch(`${baseUrl}/api/providers`, {
        headers: { Authorization: `Bearer ${NEW_PASSWORD}` },
      });
      assert.equal(protectedRes.status, 401);
      assert.equal(reached.providers, 0);

      // 5. Same-origin local enrollment still works
      const sameOriginEnroll = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
        },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(sameOriginEnroll.status, 200);
      assert.equal(fs.existsSync(authFile), true);

      // 6. Authorized with enrolled password
      const authorizedRes = await fetch(`${baseUrl}/api/providers`, {
        headers: { Authorization: `Bearer ${PASSWORD}` },
      });
      assert.equal(authorizedRes.status, 200);
      assert.equal(reached.providers, 1);
    }, { corsMiddleware });
  });

  it('allows fresh-install loopback enrollment through a Vite dev proxy preserving localhost Host and Origin', async () => {
    const authFile = tmpAuthFile();
    const devHost = 'localhost:5571';
    const devOrigin = `http://${devHost}`;
    const tailscaleHost = 'operator.tailnet.ts.net:5571';
    const tailscaleOrigin = `http://${tailscaleHost}`;
    const rawRequest = (baseUrl, { method = 'GET', pathname, headers = {}, body = null }) => new Promise((resolve, reject) => {
      const target = new URL(baseUrl);
      const req = http.request({
        hostname: target.hostname,
        port: target.port,
        path: pathname,
        method,
        headers,
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          json: () => JSON.parse(raw),
        }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

    await withServer({ authFile, readJSON, writeJSON, allowedOrigins: [devOrigin] }, async ({ auth, baseUrl, reached }) => {
      // A remote Tailscale Host through the dev server must still require a bootstrap secret.
      const remoteSession = await rawRequest(baseUrl, {
        pathname: '/api/auth/session',
        headers: { Host: tailscaleHost },
      });
      assert.equal(remoteSession.json().bootstrapSecretRequired, true);
      const remoteEnroll = await rawRequest(baseUrl, {
        method: 'PUT',
        pathname: '/api/auth/password',
        headers: { Host: tailscaleHost, Origin: tailscaleOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(remoteEnroll.status, 403);

      // Local Vite dev proxy preserves Host: localhost:5571 without injecting x-forwarded-* headers.
      const devSession = await rawRequest(baseUrl, {
        pathname: '/api/auth/session',
        headers: { Host: devHost },
      });
      assert.equal(devSession.json().bootstrapRequired, true);
      assert.equal(devSession.json().bootstrapSecretRequired, false);

      const enrolled = await rawRequest(baseUrl, {
        method: 'PUT',
        pathname: '/api/auth/password',
        headers: { Host: devHost, Origin: devOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(enrolled.status, 200);
      const cookie = enrolled.headers['set-cookie'][0].split(';')[0];

      const apiRes = await rawRequest(baseUrl, {
        pathname: '/api/providers',
        headers: { Host: devHost, Origin: devOrigin, Cookie: cookie },
      });
      assert.equal(apiRes.status, 200);
      assert.equal(reached.providers, 1);
      assert.equal(await auth.authorizeUpgrade({
        headers: { host: devHost, origin: devOrigin, cookie },
        socket: { remoteAddress: '127.0.0.1' },
      }), true);
    });
  });
});

describe('operator password set from the admin panel', { concurrency: true }, () => {
  it('turns on auth after PUT /api/auth/password and accepts the new password', async () => {
    const authFile = tmpAuthFile();
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl, reached }) => {
      const tooShort = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'short' }),
      });
      assert.equal(tooShort.status, 400);

      const set = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(set.status, 200);
      assert.ok(fs.existsSync(authFile), 'password hash is written to data file');
      const cookie = set.headers.get('set-cookie').split(';')[0];

      const blocked = await fetch(`${baseUrl}/api/providers`);
      assert.equal(blocked.status, 401);
      assert.equal(reached.providers, 0);

      const allowed = await fetch(`${baseUrl}/api/providers`, { headers: { Cookie: cookie } });
      assert.equal(allowed.status, 200);

      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(login.status, 200);
    });
  });

  it('treats a leftover reset marker as no password and enrolls like a fresh install', async () => {
    const authFile = tmpAuthFile();
    writeJSON(authFile, { state: 'bootstrap', updatedAt: new Date().toISOString() });
    await withServer({ authFile, readJSON, writeJSON }, async ({ auth, baseUrl }) => {
      assert.equal(auth.isBootstrapping(), true);
      const enroll = () => fetch(baseUrl + '/api/auth/password', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal((await enroll()).status, 200);
      assert.ok(readJSON(authFile, null).hash);
    });
  });
});

describe('operator authentication boundary', { concurrency: true }, () => {
  it('prevents unauthenticated requests from reaching provider and run handlers', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl, reached }) => {
      const providerResponse = await fetch(`${baseUrl}/api/providers`);
      const runResponse = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'test', prompt: 'hello' }),
      });
      assert.equal(providerResponse.status, 401);
      assert.equal(runResponse.status, 401);
      assert.deepEqual(reached, { providers: 0, runs: 0 });
    });
  });

  it('lets an authenticated browser session reach protected handlers', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl, reached }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];

      const providerResponse = await fetch(`${baseUrl}/api/providers`, { headers: { Cookie: cookie } });
      const runResponse = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'test', prompt: 'hello' }),
      });
      assert.equal(providerResponse.status, 200);
      assert.equal(runResponse.status, 202);
      assert.deepEqual(reached, { providers: 1, runs: 1 });
    });
  });

  it('rejects cross-origin session reads while preserving same-origin and bearer access', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl, reached }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const gateway = new URL(baseUrl);
      const hostileOrigins = [
        'https://sibling.example.ts.net',
        `${gateway.protocol}//${gateway.hostname}:${Number(gateway.port) + 1}`,
        `https://${gateway.host}`,
      ];

      for (const origin of hostileOrigins) {
        const protectedResponse = await fetch(`${baseUrl}/api/providers`, {
          headers: { Cookie: cookie, Origin: origin },
        });
        assert.equal(protectedResponse.status, 403);
        assert.deepEqual(await protectedResponse.json(), { success: false, error: 'Request origin is not authorized' });
      }
      for (const [forwardedProto, origin] of [['ws', baseUrl], ['wss', `https://${gateway.host}`]]) {
        const protectedResponse = await fetch(`${baseUrl}/api/providers`, {
          headers: { Cookie: cookie, Origin: origin, 'X-Forwarded-Proto': forwardedProto },
        });
        assert.equal(protectedResponse.status, 403);
        assert.deepEqual(await protectedResponse.json(), { success: false, error: 'Request origin is not authorized' });
      }
      const sessionProbe = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: cookie, Origin: hostileOrigins[0] },
      });
      assert.equal(sessionProbe.status, 403);
      assert.equal(reached.providers, 0);

      const sameOrigin = await fetch(`${baseUrl}/api/providers`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      assert.equal(sameOrigin.status, 200);
      const bearer = await fetch(`${baseUrl}/api/providers`, {
        headers: { Authorization: `Bearer ${PASSWORD}`, Origin: hostileOrigins[0] },
      });
      assert.equal(bearer.status, 200);
      assert.equal(reached.providers, 2);
    });
  });

  it('persists and renews browser authentication across page and gateway reloads', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    let cookie;

    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(login.status, 200);
      const setCookie = login.headers.get('set-cookie');
      assert.match(setCookie, new RegExp(`Max-Age=${SESSION_TTL_SECONDS}(?:;|$)`));
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      cookie = setCookie.split(';')[0];
    });

    // Recreate the auth service from its persisted password record, matching a
    // gateway restart. A subsequent page-load session check stays authorized
    // and renews the durable browser cookie.
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const session = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: cookie },
      });
      assert.equal(session.status, 200);
      assert.deepEqual(await session.json(), {
        authenticated: true,
        required: true,
        bootstrapRequired: false,
        bootstrapSecretRequired: false,
      });
      assert.match(
        session.headers.get('set-cookie'),
        new RegExp(`Max-Age=${SESSION_TTL_SECONDS}(?:;|$)`)
      );

      const protectedResponse = await fetch(`${baseUrl}/api/providers`, {
        headers: { Cookie: cookie },
      });
      assert.equal(protectedResponse.status, 200);
    });
  });

  it('revokes persisted browser authentication after a password change or sign-out', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);

    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const oldCookie = login.headers.get('set-cookie').split(';')[0];

      const changed = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { Cookie: oldCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: NEW_PASSWORD, currentPassword: PASSWORD }),
      });
      assert.equal(changed.status, 200);
      const newCookie = changed.headers.get('set-cookie').split(';')[0];

      const revoked = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: oldCookie },
      });
      assert.deepEqual(await revoked.json(), {
        authenticated: false,
        required: true,
        bootstrapRequired: false,
        bootstrapSecretRequired: false,
      });

      const signedOut = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'DELETE',
        headers: { Cookie: newCookie, Origin: baseUrl },
      });
      assert.equal(signedOut.status, 204);
      assert.match(signedOut.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970 00:00:00 GMT/i);
    });
  });

  it('sign-out revokes a copied session cookie and sessions use a key independent of the password hash (#1583)', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    let revoked = 0;
    await withServer({ authFile, readJSON, writeJSON, onSessionsRevoked: () => { revoked += 1; } }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const saved = readJSON(authFile, null);
      assert.match(saved.sessionKey, /^[0-9a-f]{64}$/);
      assert.equal(saved.sessionEpoch, 1);
      // A token forged from the stored hash alone must not verify.
      const legacy = crypto.createHash('sha256').update(`critical-mass-session:${saved.hash}`).digest('hex');
      const forged = signJwt({ sub: 'operator', role: 'operator', ep: 1 }, legacy, {
        algorithm: 'HS256', audience: 'critical-mass', issuer: 'critical-mass', expiresIn: 60,
      });
      const probe = (c) => fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: c } }).then((r) => r.json());
      assert.equal((await probe(`critical_mass_operator=${forged}`)).authenticated, false);
      assert.equal((await probe(cookie)).authenticated, true);

      const out = await fetch(`${baseUrl}/api/auth/session`, { method: 'DELETE', headers: { Cookie: cookie, Origin: baseUrl } });
      assert.equal(out.status, 204);
      assert.equal(readJSON(authFile, null).sessionEpoch, 2);
      assert.equal(revoked, 1);
      assert.equal((await probe(cookie)).authenticated, false);
    });
  });

  it('migrates a legacy auth record to a session key once and persists it (#1583)', () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    assert.equal(readJSON(authFile, null).sessionKey, undefined);
    createOperatorAuth({ authFile, readJSON, writeJSON });
    const first = readJSON(authFile, null);
    assert.match(first.sessionKey, /^[0-9a-f]{64}$/);
    createOperatorAuth({ authFile, readJSON, writeJSON });
    assert.equal(readJSON(authFile, null).sessionKey, first.sessionKey);
  });

  it('accepts bearer auth (the panel password) and rejects cross-origin session mutations', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl, reached }) => {
      const bearerResponse = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${PASSWORD}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(bearerResponse.status, 202);

      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const rejected = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: 'https://attacker.invalid', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(rejected.status, 403);
      assert.equal(reached.runs, 1);
    });
  });

  it('marks session cookies Secure when HTTPS is forwarded', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie');
      assert.match(cookie, /HttpOnly/i);
      assert.match(cookie, /SameSite=Strict/i);
      assert.match(cookie, /Secure/i);
    });
  });

  it('guards realtime upgrades with the panel password and the gateway origin', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    const auth = createOperatorAuth({ authFile, readJSON, writeJSON });
        // Local: calls auth.authorizeUpgrade with headers, not a route handler.
    const invoke = (headers = {}) => auth.authorizeUpgrade({ headers: { host: '127.0.0.1:5570', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
    assert.equal(await invoke(), false);
    assert.equal(await invoke({ authorization: `Bearer ${PASSWORD}` }), true);
    assert.equal(await invoke({ authorization: `Bearer ${PASSWORD}`, origin: 'http://127.0.0.1:5570' }), true);
    // A page on another origin cannot open the bus even with valid credentials.
    assert.equal(await invoke({ authorization: `Bearer ${PASSWORD}`, origin: 'https://attacker.invalid' }), false);
  });

  it('honors configured CORS_ORIGINS across session HTTP APIs and /realtime upgrades while keeping bootstrap loopback-only', async () => {
    const authFile = tmpAuthFile();
    const allowedOrigin = 'https://ui.example.ts.net';
    const hostileOrigin = 'https://attacker.invalid';
    const allowedOrigins = [allowedOrigin];
    const corsMiddleware = createCorsMiddleware(allowedOrigins);

    // Unauthenticated cross-origin bootstrap remains blocked even when listed in allowedOrigins.
    await withServer({ authFile, readJSON, writeJSON, allowedOrigins }, async ({ baseUrl }) => {
      const enroll = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: allowedOrigin },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(enroll.status, 403);
      assert.equal(fs.existsSync(authFile), false);
    }, { corsMiddleware });

    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON, allowedOrigins }, async ({ auth, baseUrl, reached }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: allowedOrigin },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];

      // Configured CORS origin succeeds across session-authenticated HTTP endpoints.
      const providerRes = await fetch(`${baseUrl}/api/providers`, {
        headers: { Cookie: cookie, Origin: allowedOrigin },
      });
      assert.equal(providerRes.status, 200);
      assert.equal(providerRes.headers.get('access-control-allow-origin'), allowedOrigin);
      assert.equal(providerRes.headers.get('access-control-allow-credentials'), 'true');

      const runRes = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: allowedOrigin, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(runRes.status, 202);

      const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: cookie, Origin: allowedOrigin },
      });
      assert.equal(sessionRes.status, 200);
      assert.equal((await sessionRes.json()).authenticated, true);

      // Unlisted origin is still rejected on HTTP endpoints.
      const deniedHttp = await fetch(`${baseUrl}/api/providers`, {
        headers: { Cookie: cookie, Origin: hostileOrigin },
      });
      assert.equal(deniedHttp.status, 403);
      assert.equal(reached.providers, 1);
      assert.equal(reached.runs, 1);

      // Configured CORS origin matches consistently on /realtime WebSocket upgrades.
      const host = new URL(baseUrl).host;
      assert.equal(await auth.authorizeUpgrade({
        headers: { host, origin: allowedOrigin, cookie },
        socket: { remoteAddress: '127.0.0.1' },
      }), true);
      assert.equal(await auth.authorizeUpgrade({
        headers: { host, origin: allowedOrigin, authorization: `Bearer ${PASSWORD}` },
        socket: { remoteAddress: '127.0.0.1' },
      }), true);
      assert.equal(await auth.authorizeUpgrade({
        headers: { host, origin: hostileOrigin, cookie },
        socket: { remoteAddress: '127.0.0.1' },
      }), false);
      assert.equal(await auth.authorizeUpgrade({
        headers: { host, origin: 'null', cookie },
        socket: { remoteAddress: '127.0.0.1' },
      }), false);

      // requestOriginMatches enforces exact origin serialization even with allowedOrigins.
      assert.equal(requestOriginMatches({ headers: { host, origin: allowedOrigin } }, { allowedOrigins }), true);
      assert.equal(requestOriginMatches({ headers: { host, origin: `${allowedOrigin}/path` } }, { allowedOrigins }), false);

      // Sign-out also honors configured CORS origin.
      const signOut = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'DELETE',
        headers: { Cookie: cookie, Origin: allowedOrigin },
      });
      assert.equal(signOut.status, 204);
    }, { corsMiddleware });
  });
});

describe('operator password change CSRF and reauthentication', { concurrency: true }, () => {
  it('rejects a cross-origin session-cookie password change with 403', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];

      const response = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { Cookie: cookie, Origin: 'https://attacker.invalid', 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: NEW_PASSWORD, currentPassword: PASSWORD }),
      });
      assert.equal(response.status, 403);
    });
  });

  it('rejects a same-origin session-cookie password change with missing currentPassword', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];

      const response = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: NEW_PASSWORD }),
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { success: false, error: 'Current password is required' });
    });
  });

  it('rejects a session-cookie password change with an incorrect currentPassword', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];

      const response = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: NEW_PASSWORD, currentPassword: 'totally-wrong' }),
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { success: false, error: 'Current password is incorrect' });
    });
  });

  it('allows a bearer-authenticated password change without currentPassword', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/api/auth/password`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${PASSWORD}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: NEW_PASSWORD }),
      });
      assert.equal(response.status, 200);
    });
  });

  it('rejects a cross-origin session-cookie sign-out', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];

      const signedOut = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'DELETE',
        headers: { Cookie: cookie, Origin: 'https://attacker.invalid' },
      });
      assert.equal(signedOut.status, 403);
    });
  });
});

describe('operator password length', () => {
  it('exports the panel minimum', () => {
    assert.equal(MIN_PASSWORD_LENGTH, 8);
    assert.equal(MIN_BOOTSTRAP_SECRET_LENGTH, 32);
  });

  it('keeps browser sessions for 30 days', () => {
    assert.equal(SESSION_TTL_SECONDS, 30 * 24 * 60 * 60);
  });
});

describe('operator authentication resource bounds', () => {
  const send = (baseUrl, route, method, body, headers = {}) => fetch(baseUrl + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  it('rejects oversized UTF-8 passwords on every mutation before invoking scrypt', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    const hash = t.mock.method(crypto, 'scrypt', () => assert.fail('oversized password was hashed'));
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      const oversized = 'é'.repeat(MAX_PASSWORD_BYTES / 2 + 1);
      for (const [route, method, body] of [
        ['/api/auth/session', 'POST', { password: oversized }],
        ['/api/auth/session', 'POST', { token: oversized }],
        ['/api/auth/password', 'PUT', { password: oversized, currentPassword: PASSWORD }],
        ['/api/auth/password', 'PUT', { password: NEW_PASSWORD, currentPassword: oversized }],
      ]) {
        assert.equal((await send(baseUrl, route, method, body)).status, 400);
      }
      assert.equal(hash.mock.callCount(), 0);
    });
  });

  it('shares one five-attempt budget across login and bootstrap, ignores forwarded IPs, and expires it', async () => {
    let time = 1000;
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON, now: () => time }, async ({ baseUrl }) => {
      for (let i = 0; i < 5; i++) {
        const response = await send(baseUrl, '/api/auth/session', 'POST', { password: 'wrong-password' },
          { 'X-Forwarded-For': '192.0.2.' + i });
        assert.equal(response.status, 401);
      }
      const limited = await send(baseUrl, '/api/auth/password', 'PUT', { password: PASSWORD, currentPassword: PASSWORD });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '60');
      time += 60_000;
      assert.equal((await send(baseUrl, '/api/auth/password', 'PUT', { password: PASSWORD, currentPassword: PASSWORD })).status, 200);
      const login = await send(baseUrl, '/api/auth/session', 'POST', { password: PASSWORD });
      assert.equal(login.status, 200);
      assert.match(login.headers.get('set-cookie'), /HttpOnly/i);
      assert.match(login.headers.get('set-cookie'), /SameSite=Strict/i);
    });
  });

  it('does not charge successful logins against the failed-attempt budget (#1581)', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON, now: () => 0 }, async ({ baseUrl }) => {
      for (let i = 0; i < 4; i++) {
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: 'wrong-password' })).status, 401);
      }
      for (let i = 0; i < 10; i++) {
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: PASSWORD })).status, 200);
      }
      assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: 'wrong-password' })).status, 401);
      assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: 'wrong-password' })).status, 429);
    });
  });

  it('does not charge empty sign-in submissions against the attempt budget', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON, now: () => 0 }, async ({ baseUrl }) => {
      // Cross-site text/plain posts arrive without a parsed body and must be refused
      // before they use up an attempt, even from a foreign Origin.
      for (let i = 0; i < 6; i++) {
        const response = await fetch(baseUrl + '/api/auth/session', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain', Origin: 'https://foreign.example.test' },
          body: '{"password":""}',
        });
        assert.equal(response.status, 400);
      }
      for (let i = 0; i < 5; i++) {
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', {})).status, 400);
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: '' })).status, 400);
      }
      const bearer = await fetch(baseUrl + '/api/providers', { headers: { Authorization: `Bearer ${PASSWORD}` } });
      assert.equal(bearer.status, 200);
      assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: PASSWORD })).status, 200);
    });
  });

  it('reports setup-required before an empty-password 400 and spends no attempts', async () => {
    // No password is seeded, so the gateway is still bootstrapping.
    await withServer({ authFile: tmpAuthFile(), readJSON, writeJSON, now: () => 0 }, async ({ baseUrl }) => {
      for (let i = 0; i < 6; i++) {
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', {})).status, 401);
      }
    });
  });

  it('reports an unreadable auth file as 503 before an empty-password 400', async (t) => {
    const authFile = tmpAuthFile();
    fs.writeFileSync(authFile, '{not json');
    t.mock.method(console, 'error', () => {});
    await withServer({ authFile, readJSON, writeJSON }, async ({ baseUrl }) => {
      for (let i = 0; i < 3; i++) {
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', {})).status, 503);
      }
    });
  });

  it('still limits five wrong non-empty passwords after empty submissions', async () => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON, now: () => 0 }, async ({ baseUrl }) => {
      for (let i = 0; i < 5; i++) {
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', {})).status, 400);
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: 'wrong-password' })).status, 401);
      }
      assert.equal((await send(baseUrl, '/api/auth/session', 'POST', {})).status, 400);
      assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: 'wrong-password' })).status, 429);
    });
  });

  it('limits wrong-password guesses before hashing and allows login after the window', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    let time = 0;
    await withServer({ authFile, readJSON, writeJSON, now: () => time }, async ({ baseUrl }) => {
      for (let i = 0; i < 5; i++) {
        assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: 'wrong-password' })).status, 401);
      }
      // Even the correct password is refused (never evaluated) while throttled.
      const limited = await send(baseUrl, '/api/auth/session', 'POST', { password: PASSWORD });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '60');
      const bearer = await fetch(baseUrl + '/api/providers', {
        headers: { Authorization: `Bearer ${PASSWORD}`, 'X-Forwarded-For': '192.0.2.99' },
      });
      assert.equal(bearer.status, 429);
      assert.equal(bearer.headers.get('retry-after'), '60');
      time = 60_000;
      assert.equal((await send(baseUrl, '/api/auth/session', 'POST', { password: PASSWORD })).status, 200);
    });
  });

  it('shares failed bearer guesses across API, session, and socket authentication', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    let time = 0;
    await withServer({ authFile, readJSON, writeJSON, now: () => time }, async ({ auth, baseUrl }) => {
      const headers = { Authorization: 'Bearer wrong-password' };
      const socketAttempt = () => auth.authorizeUpgrade({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-forwarded-for': '192.0.2.10', authorization: 'Bearer wrong-password' },
      }).catch((error) => error);
      for (let i = 0; i < 2; i++) {
        assert.equal((await fetch(baseUrl + '/api/providers', { headers })).status, 401);
        assert.equal((await fetch(baseUrl + '/api/auth/session', { headers })).status, 200);
      }
      assert.equal(await socketAttempt(), false);
      assert.equal((await fetch(baseUrl + '/api/providers', { headers })).status, 429);
      assert.equal((await fetch(baseUrl + '/api/auth/session', { headers })).status, 429);
      assert.equal((await socketAttempt()).status, 429);
      const limited = await send(baseUrl, '/api/auth/session', 'POST', { password: PASSWORD });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '60');
      time = 60_000;
      for (let i = 0; i < 7; i++) {
        assert.equal((await fetch(baseUrl + '/api/providers', {
          headers: { Authorization: `Bearer ${PASSWORD}` },
        })).status, 200);
      }
    });
  });

  it('keeps the gateway responsive while a Bearer check is hashing', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    const original = crypto.scrypt;
    let release;
    let started;
    const hashing = new Promise((resolve) => { started = resolve; });
    t.mock.method(crypto, 'scrypt', (...args) => {
      if (release) return original(...args);
      release = () => original(...args);
      started();
    });
    t.mock.method(crypto, 'scryptSync', () => assert.fail('request used synchronous hashing'));
    await withServer({ authFile, readJSON, writeJSON }, async ({ auth, baseUrl }) => {
      const first = fetch(baseUrl + '/api/providers', { headers: { Authorization: `Bearer ${PASSWORD}` } });
      await hashing;
      const second = auth.authenticate({ authorization: `Bearer ${PASSWORD}` });
      const responses = Promise.allSettled([first, second]);
      try {
        assert.equal((await fetch(baseUrl + '/api/auth/session')).status, 200);
      } finally {
        release();
      }
      await responses;
      assert.equal((await first).status, 200);
      assert.deepEqual(await second, { source: 'bearer' });
    });
  });

  it('serves 20 concurrent valid Bearer requests on a cold cache with one scrypt call and zero 429s', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    let time = 1000;
    const originalScrypt = crypto.scrypt;
    const scryptSpy = t.mock.method(crypto, 'scrypt', (...args) => originalScrypt(...args));

    await withServer({ authFile, readJSON, writeJSON, now: () => time }, async ({ baseUrl, reached }) => {
      const headers = { Authorization: `Bearer ${PASSWORD}` };

      // 20 concurrent cold-cache requests coalesce onto a single scrypt verification.
      const coldBatch = await Promise.all(
        Array.from({ length: 20 }, () => fetch(`${baseUrl}/api/providers`, { headers }))
      );
      assert.deepEqual(coldBatch.map((r) => r.status), Array(20).fill(200));
      assert.equal(reached.providers, 20);
      assert.equal(scryptSpy.mock.callCount(), 1);

      // 20 more concurrent warm-cache requests do not invoke scrypt again.
      const warmBatch = await Promise.all(
        Array.from({ length: 20 }, () => fetch(`${baseUrl}/api/providers`, { headers }))
      );
      assert.deepEqual(warmBatch.map((r) => r.status), Array(20).fill(200));
      assert.equal(reached.providers, 40);
      assert.equal(scryptSpy.mock.callCount(), 1);

      // After the short-lived cache TTL expires, the next valid request re-verifies once.
      time += BEARER_CACHE_TTL_MS;
      const refreshed = await fetch(`${baseUrl}/api/providers`, { headers });
      assert.equal(refreshed.status, 200);
      assert.equal(scryptSpy.mock.callCount(), 2);
    });
  });

  it('invalidates the verified Bearer cache on password change and sign-out', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    let time = 1000;
    const originalScrypt = crypto.scrypt;
    const scryptSpy = t.mock.method(crypto, 'scrypt', (...args) => originalScrypt(...args));

    await withServer({ authFile, readJSON, writeJSON, now: () => time }, async ({ baseUrl }) => {
      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${PASSWORD}` } })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${PASSWORD}` } })).status, 200);
      assert.equal(scryptSpy.mock.callCount(), 1);

      // Changing the password invalidates the cached old Bearer immediately.
      const changed = await send(baseUrl, '/api/auth/password', 'PUT', { password: NEW_PASSWORD }, {
        Authorization: `Bearer ${PASSWORD}`,
      });
      assert.equal(changed.status, 200);
      const countAfterChange = scryptSpy.mock.callCount();

      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${PASSWORD}` } })).status, 401);
      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${NEW_PASSWORD}` } })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${NEW_PASSWORD}` } })).status, 200);
      assert.equal(scryptSpy.mock.callCount(), countAfterChange + 2);

      // Sign-out bumps sessionEpoch and invalidates the cached Bearer digest.
      const cookie = changed.headers.get('set-cookie').split(';')[0];
      const signedOut = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'DELETE',
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      assert.equal(signedOut.status, 204);
      const countAfterSignOut = scryptSpy.mock.callCount();

      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${NEW_PASSWORD}` } })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${NEW_PASSWORD}` } })).status, 200);
      assert.equal(scryptSpy.mock.callCount(), countAfterSignOut + 1);
    });
  });

  it('keeps concurrent invalid Bearer guesses and locked-out cached Bearer credentials rate-limited', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    let time = 1000;
    const originalScrypt = crypto.scrypt;
    const scryptSpy = t.mock.method(crypto, 'scrypt', (...args) => originalScrypt(...args));

    await withServer({ authFile, readJSON, writeJSON, now: () => time }, async ({ baseUrl }) => {
      // Prime the valid Bearer cache first.
      assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${PASSWORD}` } })).status, 200);
      assert.equal(scryptSpy.mock.callCount(), 1);

      // 10 concurrent identical invalid guesses coalesce scrypt but still exhaust the 5-attempt budget.
      const identicalWrong = await Promise.all(
        Array.from({ length: 10 }, () => fetch(`${baseUrl}/api/providers`, { headers: { Authorization: 'Bearer wrong-password' } }))
      );
      const identicalStatuses = identicalWrong.map((r) => r.status).sort((a, b) => a - b);
      assert.deepEqual(identicalStatuses, [...Array(5).fill(401), ...Array(5).fill(429)]);
      assert.equal(scryptSpy.mock.callCount(), 2);

      // Even a previously cached valid Bearer token is blocked while the window is locked out.
      const lockedOut = await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer ${PASSWORD}` } });
      assert.equal(lockedOut.status, 429);
      assert.equal(lockedOut.headers.get('retry-after'), '60');

      // Advance window: 10 concurrent distinct invalid guesses hit 5x 401 and 5x 429 with 5 scrypt calls.
      time += 60_000;
      const beforeDistinct = scryptSpy.mock.callCount();
      const distinctWrong = await Promise.all(
        Array.from({ length: 10 }, (_, i) => fetch(`${baseUrl}/api/providers`, { headers: { Authorization: `Bearer wrong-${i}` } }))
      );
      const distinctStatuses = distinctWrong.map((r) => r.status).sort((a, b) => a - b);
      assert.deepEqual(distinctStatuses, [...Array(5).fill(401), ...Array(5).fill(429)]);
      assert.equal(scryptSpy.mock.callCount(), beforeDistinct + 5);
    });
  });

  it('shares one process-wide budget regardless of peer and recovers after the window', async () => {
    let time = 0;
    const routes = {};
    const auth = createOperatorAuth({ now: () => time });
    auth.registerSessionRoutes({
      get() {}, put() {}, delete() {},
      post(route, ...handlers) { routes[route] = handlers; },
    });
    // Handlers run in order: requirePassword, validatePasswords, limitAttempts.
    const limiter = routes['/api/auth/session'][2];
    let allowed = 0;
    let status;
    const res = { set() {}, status(value) { status = value; return this; }, json() {} };
    for (let i = 0; i < 5; i++) limiter({ socket: { remoteAddress: 'peer-' + i } }, res, () => allowed++);
    limiter({ socket: { remoteAddress: 'new-peer' } }, res, () => allowed++);
    assert.equal(status, 429);
    assert.equal(allowed, 5);
    time = 60_000;
    limiter({ socket: { remoteAddress: 'new-peer' } }, res, () => allowed++);
    assert.equal(allowed, 6);
  });
});

// Real realtime-bus upgrades through Node's global WebSocket client. The
// operator check refuses the HTTP upgrade itself, so a refused client only
// sees a failed connection.
const connectOperatorSocket = (baseUrl, { cookie, token } = {}) => new Promise((resolve, reject) => {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  const socket = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/realtime`, { headers });
  socket.packets = [];
  socket.addEventListener('error', () => reject(new Error('UNAUTHORIZED')));
  socket.addEventListener('message', ({ data }) => {
    const packet = String(data);
    socket.packets.push(packet);
    const frame = JSON.parse(packet);
    if (frame.t === 'ping') socket.send(JSON.stringify({ t: 'pong' }));
    if (frame.t === 'open') resolve(socket);
  });
});

const sendEvent = (socket, event, payload) => socket.send(JSON.stringify({ t: 'event', e: event, p: payload }));

const socketEvent = (socket, name) => new Promise((resolve) => {
  const onMessage = ({ data }) => {
    const frame = JSON.parse(String(data));
    if (frame.t !== 'event' || frame.e !== name) return;
    socket.removeEventListener('message', onMessage);
    resolve(frame.p);
  };
  socket.addEventListener('message', onMessage);
});

const withSocketGateway = async (run, { failPersistence = false } = {}) => {
  const { createRealtimeBus } = require('../src/gateway/realtime-bus');
  const { EventEmitter } = require('node:events');
  const { createLogStreamRegistry, registerLogStreamHandlers, disconnectLogStream } = require('../src/gateway/log-stream-manager');
  const authFile = tmpAuthFile();
  seedPassword(authFile);
  const app = express();
  const servers = [http.createServer(app), http.createServer(app)];
  let auth = null;
  const io = createRealtimeBus({ httpServer: servers[0], authorize: (req) => auth.authorizeUpgrade(req) });
  io.attach(servers[1]);
  const registry = createLogStreamRegistry();
  const children = [];
  let changes = 0;
  let now = Date.now();
  auth = createOperatorAuth({
    now: () => now,
    authFile, readJSON,
    writeJSON: (...args) => {
      if (failPersistence) throw new Error('test persistence failure');
      writeJSON(...args);
    },
    onPasswordChanged: () => {
      changes += 1;
      const saved = readJSON(authFile);
      assert.equal(saved.hash, crypto.scryptSync(NEW_PASSWORD, Buffer.from(saved.salt, 'hex'), 32).toString('hex'));
      io.disconnectSockets();
    },
  });
  app.use(express.json());
  auth.registerSessionRoutes(app);
  app.get('/api/protected', auth.requireAuth, (req, res) => res.json({ ok: true }));
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  io.on('connection', (socket) => {
    socket.on('disconnect', () => disconnectLogStream({ socket, registry, log: () => {} }));
    registerLogStreamHandlers({
      socket, registry, log: () => {}, allowedProcesses: new Set(['critical-mass']),
      spawnFn: (command, args) => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = () => { child.killed = true; };
        child.args = args;
        children.push(child);
        return child;
      },
    });
  });
  const clients = [];
  try {
    for (const server of servers) await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const urls = servers.map((server) => `http://127.0.0.1:${server.address().port}`);
    const connect = async (index, credentials) => {
      const client = await connectOperatorSocket(urls[index], credentials);
      clients.push(client);
      return client;
    };
    await run({ urls, connect, io, registry, children, authFile, changes: () => changes, expireAttempts: () => { now += 60_001; } });
  } finally {
    for (const client of clients) client.close();
    await Promise.all([io.close(), ...servers.map((server) => new Promise((resolve) => server.close(resolve)))]);
  }
};

describe('operator realtime upgrade origin boundary', () => {
  it('checks session origins on realtime upgrades', async (t) => {
    const authFile = tmpAuthFile();
    seedPassword(authFile);
    await withServer({ authFile, readJSON, writeJSON }, async ({ auth, baseUrl }) => {
      const login = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const host = new URL(baseUrl).host;
      const devHost = 'localhost:5571';
      const tailscaleHost = 'gateway.example.ts.net:5570';
      const cases = [
        { name: 'rejects a same-site sibling port', headers: { host, origin: 'http://127.0.0.1:3000' }, allowed: false },
        { name: 'accepts the production page origin', headers: { host, origin: baseUrl }, allowed: true },
        { name: 'accepts the Vite forwarded page host', headers: { host, origin: `http://${devHost}`, 'x-forwarded-host': devHost }, allowed: true },
        { name: 'accepts a forwarded Tailscale page origin', headers: { host, origin: `https://${tailscaleHost}`, 'x-forwarded-host': `${tailscaleHost}, internal:5570`, 'x-forwarded-proto': 'https' }, allowed: true },
        { name: 'rejects a mismatch against the forwarded host', headers: { host, origin: baseUrl, 'x-forwarded-host': devHost }, allowed: false },
        { name: 'rejects a mismatch against the forwarded scheme', headers: { host, origin: `http://${tailscaleHost}`, 'x-forwarded-host': tailscaleHost, 'x-forwarded-proto': 'https' }, allowed: false },
        { name: 'accepts an HTTP page upgrade forwarded as ws', headers: { host, origin: baseUrl, 'x-forwarded-proto': 'ws' }, allowed: true },
        { name: 'rejects an HTTPS page upgrade forwarded as ws', headers: { host, origin: `https://${host}`, 'x-forwarded-proto': 'ws' }, allowed: false },
        { name: 'accepts an HTTPS page upgrade forwarded as wss', headers: { host, origin: `https://${tailscaleHost}`, 'x-forwarded-host': tailscaleHost, 'x-forwarded-proto': ' WSS , ws' }, allowed: true },
        { name: 'rejects an HTTP page upgrade forwarded as wss', headers: { host, origin: `http://${tailscaleHost}`, 'x-forwarded-host': tailscaleHost, 'x-forwarded-proto': 'wss' }, allowed: false },
        { name: 'rejects a malformed origin', headers: { host, origin: 'null' }, allowed: false },
        { name: 'rejects a foreign origin even with bearer credentials', headers: { host, origin: 'https://attacker.invalid', authorization: `Bearer ${PASSWORD}` }, allowed: false, bearerOnly: true },
        { name: 'accepts a session without an Origin header', headers: { host }, allowed: true },
      ];
      for (const { name, headers, allowed, bearerOnly } of cases) {
        await t.test(name, async () => {
          const req = { headers: bearerOnly ? headers : { cookie, ...headers }, socket: { remoteAddress: '127.0.0.1' } };
          assert.equal(await auth.authorizeUpgrade(req), allowed);
        });
      }
    });
  });
});

describe('established operator socket revocation', () => {
  it('revokes every listener, cleans log streams and permits only replacement credentials', { timeout: 10000 }, async () => {
    await withSocketGateway(async ({ urls, connect, io, registry, children, authFile, changes, expireAttempts }) => {
      const login = await fetch(`${urls[0]}/api/auth/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const clients = [await connect(0, { cookie }), await connect(1, { token: PASSWORD })];
      for (const client of clients) {
        const subscribed = socketEvent(client, 'logs:subscribed');
        sendEvent(client, 'logs:subscribe', { processName: 'critical-mass' });
        await subscribed;
      }
      const originalRecord = readJSON(authFile);
      for (const [body, status, origin] of [
        [{ password: NEW_PASSWORD, currentPassword: 'incorrect' }, 401],
        [{ password: 'short', currentPassword: PASSWORD }, 400],
        [{ password: NEW_PASSWORD, currentPassword: PASSWORD }, 403, 'https://other.invalid'],
      ]) {
        const response = await fetch(`${urls[0]}/api/auth/password`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(origin ? { Origin: origin } : {}) },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, status);
        assert.equal(changes(), 0);
        assert.deepEqual(readJSON(authFile), originalRecord);
        assert.equal(io.sockets.size, 2);
        assert.ok(children.every((child) => !child.killed));
        const delivered = socketEvent(clients[0], 'trade:event');
        io.emit('trade:event', { valid: true });
        assert.deepEqual(await delivered, { valid: true });
      }
      const closed = clients.map((client) => new Promise((resolve) => client.addEventListener('close', resolve, { once: true })));
      const response = await fetch(`${urls[0]}/api/auth/password`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ password: NEW_PASSWORD, currentPassword: PASSWORD }),
      });
      assert.equal(response.status, 200);
      assert.equal(changes(), 1);
      assert.notDeepEqual(readJSON(authFile), originalRecord);
      // Cleanup is synchronous and complete before the HTTP success response.
      assert.equal(io.sockets.size, 0);
      assert.deepEqual([...registry.entries()], []);
      assert.ok(children.every((child) => child.killed));
      await Promise.all(closed);
      const packetCounts = clients.map((client) => client.packets.length);
      io.emit('trade:event', { revoked: true });
      for (const child of children) child.stdout.emit('data', Buffer.from('private log\n'));
      for (const client of clients) {
        // A closed transport cannot dispatch another PM2 subscribe or flush
        // (a closed global WebSocket drops sends silently).
        assert.equal(client.readyState, WebSocket.CLOSED);
        sendEvent(client, 'logs:flush', { processName: 'critical-mass' });
        sendEvent(client, 'logs:subscribe', { processName: 'critical-mass' });
      }
      assert.equal(children.length, 2);
      assert.deepEqual(clients.map((client) => client.packets.length), packetCounts);
      assert.equal((await fetch(`${urls[0]}/api/protected`, { headers: { Cookie: cookie } })).status, 401);
      expireAttempts(); // Separate credential rejection from the shared guess budget.
      await assert.rejects(connect(0, { cookie }), /UNAUTHORIZED/);
      await assert.rejects(connect(1, { token: PASSWORD }), /UNAUTHORIZED/);
      const newCookie = response.headers.get('set-cookie').split(';')[0];
      await connect(0, { cookie: newCookie });
      await connect(1, { token: NEW_PASSWORD });
      assert.equal(io.sockets.size, 2);
    });
  });

  it('preserves credentials and connections if persistence fails', { timeout: 10000 }, async () => {
    await withSocketGateway(async ({ urls, connect, io, authFile, changes }) => {
      const client = await connect(0, { token: PASSWORD });
      const originalRecord = readJSON(authFile);
      const response = await fetch(`${urls[0]}/api/auth/password`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${PASSWORD}` },
        body: JSON.stringify({ password: NEW_PASSWORD }),
      });
      assert.equal(response.status, 500);
      assert.equal(changes(), 0);
      assert.deepEqual(readJSON(authFile), originalRecord);
      assert.equal((await fetch(`${urls[0]}/api/protected`, { headers: { Authorization: `Bearer ${PASSWORD}` } })).status, 200);
      const delivered = socketEvent(client, 'trade:event');
      io.emit('trade:event', { valid: true });
      assert.deepEqual(await delivered, { valid: true });
    }, { failPersistence: true });
  });
});
