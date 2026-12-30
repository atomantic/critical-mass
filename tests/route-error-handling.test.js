// @ts-check
/**
 * Regression tests for issue #530 — route rejections must reach the caller
 * as JSON (never Express's built-in HTML final handler, which leaks a stack
 * trace and the install's filesystem path), and the pre-auth rate-limit
 * path (src/gateway/operator-auth.js) must return JSON with a Retry-After header.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { errorMiddleware } = require('../src/gateway/error-middleware');
const { stripStackFrames } = require('../src/gateway/ai-security');
const { asyncRoute, engineError } = require('../src/routes/route-utils');
const { IPC_ERROR_CODE } = require('../src/ipc/ipc-protocol');
const { createOperatorAuth } = require('../src/gateway/operator-auth');
const { readJSON, writeJSON } = require('../src/shared-utils');

const PASSWORD = 'gateway-password-1';

const tmpFiles = [];
// Registered at file scope so every case's auth fixture is removed even when
// its assertions throw.
afterEach(() => {
  for (const file of tmpFiles.splice(0)) fs.rmSync(file, { force: true });
});
const tmpAuthFile = () => {
  const file = path.join(os.tmpdir(), `route-error-handling-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  tmpFiles.push(file);
  return file;
};
const seedPassword = (file, password = PASSWORD) => {
  const salt = crypto.randomBytes(16).toString('hex');
  writeJSON(file, {
    kdf: 'scrypt',
    salt,
    hash: crypto.scryptSync(password, Buffer.from(salt, 'hex'), 32).toString('hex'),
    updatedAt: new Date().toISOString(),
  });
};

const listen = async (app) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
};

const close = (server) => new Promise((resolve) => server.close(resolve));

const withNodeEnv = async (value, run) => {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
};

// Real app-shaped registration: a throwing dependency wrapped with the
// asyncRoute helper (src/routes/route-utils.js), same as the 14 handlers
// fixed by #530, feeding the same error middleware server.js registers.
const buildThrowingApp = (buildError, { authenticated = true } = {}) => {
  const app = express();
  if (authenticated) app.use((req, res, next) => { Object.assign(req, { operator: { role: 'operator' } }); next(); });
  app.get('/api/boom', asyncRoute(async () => {
    throw buildError();
  }));
  app.use((err, req, res, next) => errorMiddleware(err, req, res, next));
  return app;
};

describe('route error handling (issue #530)', () => {
  it('relays the authenticated operator error message without a stack, regardless of NODE_ENV', async () => {
    for (const nodeEnv of [undefined, 'development', 'production']) {
      await withNodeEnv(nodeEnv, async () => {
    const app = buildThrowingApp(() => new Error('ledger file is locked\n    at /private/install/src/ledger.js:12'));
        const { server, baseUrl } = await listen(app);
        try {
          const res = await fetch(`${baseUrl}/api/boom`);
          assert.equal(res.status, 500, `status for NODE_ENV=${nodeEnv}`);
          assert.match(res.headers.get('content-type') || '', /application\/json/);
          const body = await res.json();
          assert.deepStrictEqual(body, { success: false, error: 'ledger file is locked' });
          // Never a stack frame, node_modules reference, or stack filesystem path.
          assert.doesNotMatch(body.error, / at /);
          assert.doesNotMatch(body.error, /node_modules/);
          assert.doesNotMatch(body.error, /\//);
          assert.doesNotMatch(body.error, /\\/);
        } finally {
          await close(server);
        }
      });
    }
  });

  it('answers a malformed JSON body without echoing the body or logging the parser text', async () => {
    const marker = 'SYNTHPW1';
    const logged = [];
    const app = express();
    app.use(express.json());
    app.post('/api/echo', (req, res) => res.json({ ok: true }));
    app.use((err, req, res, next) => errorMiddleware(err, req, res, next));
    const { server, baseUrl } = await listen(app);
    const originalConsoleError = console.error;
    console.error = (...args) => { logged.push(args.map(String).join(' ')); };
    try {
      const res = await fetch(`${baseUrl}/api/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: `{"password":${marker}}`,
      });
      const text = await res.text();
      assert.equal(res.status, 400);
      assert.deepStrictEqual(JSON.parse(text), { success: false, error: 'Request body is not valid JSON' });
      assert.doesNotMatch(text, new RegExp(marker));
      const logText = logged.join('\n');
      assert.match(logText, /Request body is not valid JSON/);
      assert.doesNotMatch(logText, new RegExp(marker));
    } finally {
      console.error = originalConsoleError;
      await close(server);
    }
  });

  it('keeps unexpected details hidden before authentication succeeds', async () => {
    const app = buildThrowingApp(() => new Error('private adapter detail'), { authenticated: false });
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/boom`);
      assert.equal(res.status, 500);
      assert.deepStrictEqual(await res.json(), { success: false, error: 'Internal server error' });
    } finally {
      await close(server);
    }
  });

  it('uses a generic fallback when an authenticated 5xx has no message', async () => {
    const app = buildThrowingApp(() => new Error(''));
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/boom`);
      assert.equal(res.status, 500);
      assert.deepStrictEqual(await res.json(), { success: false, error: 'Internal server error' });
    } finally {
      await close(server);
    }
  });

  it('scrubs recognizable credentials from relayed messages', async () => {
    const app = buildThrowingApp(() => new Error('provider rejected sk-live_credential123'));
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/boom`);
      assert.deepStrictEqual(await res.json(), { success: false, error: 'provider rejected [REDACTED]' });
    } finally {
      await close(server);
    }
  });

  describe('stripStackFrames', () => {
    const frames = [
      '\n    at handler (/srv/app/routes/x.js:10:5)',
      '\n    at async Promise.all (index 0)',
      '\n    at Array.map (<anonymous>)',
      '\n    at new Store (node:internal/x:1:2)',
      '\n    at /srv/My Projects/app.js:3:4',
      '\n    at <anonymous>',
    ];
    for (const frame of frames) {
      it(`removes the frame ${JSON.stringify(frame.trim())} and everything after it`, () => {
        assert.equal(stripStackFrames(`boom${frame}\n    at next (/x.js:1:1)`), 'boom');
      });
    }

    it('keeps ordinary multi-line messages, including time and host:port lines', () => {
      const message = 'service status:\nat 12:30 the service restarts\nat least two (see docs)\nplease retry';
      assert.equal(stripStackFrames(message), message);
      for (const message of ['retry\nat 12:30\nplease wait', 'connection failed\nat localhost:8080\ncheck configuration']) {
        assert.equal(stripStackFrames(message), message);
      }
    });

    it('keeps CRLF message lines and drops only the frames after them', () => {
      assert.equal(stripStackFrames('boom\r\n    at fn (/x.js:1:2)\r\n    at next (/y.js:3:4)'), 'boom');
      assert.equal(stripStackFrames('line one\r\nline two'), 'line one\r\nline two');
    });

    it('scans a long non-frame line in linear time', () => {
      const line = `at ${'('.repeat(20000)}x`;
      const started = Date.now();
      assert.equal(stripStackFrames(`message\n${line}`), `message\n${line}`);
      assert.ok(Date.now() - started < 1000, 'stripStackFrames took too long on a long line');
    });

    it('returns an empty string for non-strings', () => {
      assert.equal(stripStackFrames(undefined), '');
      assert.equal(stripStackFrames(42), '');
    });

    it('strips frames from a 5xx response body', async () => {
      const app = buildThrowingApp(() => new Error('engine failed\n    at Array.map (<anonymous>)\n    at x (/y.js:1:2)'));
      const { server, baseUrl } = await listen(app);
      try {
        const res = await fetch(`${baseUrl}/api/boom`);
        assert.deepStrictEqual(await res.json(), { success: false, error: 'engine failed' });
      } finally {
        await close(server);
      }
    });
  });

  describe('credentials never reach the response body or the error log', () => {
    const BEARER = 'SYNTHBEARER7f3q';
    const KEY = 'sk-live_SYNTHKEY9x';
    // Collects what console.error receives; the logger JSON-stringifies its metadata
    // (including `stack`) into that one line, so the captured text is the full log output.
    const captureConsoleError = async (run) => {
      const logged = [];
      const original = console.error;
      console.error = (...args) => { logged.push(args.map(String).join(' ')); };
      try {
        await run();
      } finally {
        console.error = original;
      }
      return logged.join('\n');
    };

    it('scrubs the message, the logged message and the logged stack for an authenticated 5xx', async () => {
      const app = buildThrowingApp(() => new Error(`upstream rejected Bearer ${BEARER} and ${KEY}`));
      const { server, baseUrl } = await listen(app);
      try {
        let text = '';
        const logs = await captureConsoleError(async () => {
          const res = await fetch(`${baseUrl}/api/boom?key=${KEY}`);
          assert.equal(res.status, 500);
          text = await res.text();
        });
        assert.deepStrictEqual(JSON.parse(text), { success: false, error: 'upstream rejected Bearer [REDACTED] and [REDACTED]' });
        assert.match(logs, /\[500\] GET \/api\/boom\?key=\[REDACTED\] → upstream rejected Bearer \[REDACTED\] and \[REDACTED\]/);
        // The stack is kept (it still names the throw site) with its first line scrubbed.
        assert.match(logs, /route-error-handling\.test\.js/);
        assert.doesNotMatch(text + logs, new RegExp(BEARER));
        assert.doesNotMatch(text + logs, new RegExp(KEY));
      } finally {
        await close(server);
      }
    });

    it('scrubs the message and logged stack for a 4xx, leaving the rest of the message unchanged', async () => {
      const app = buildThrowingApp(() => Object.assign(new Error(`bad key ${KEY}`), { status: 400 }));
      const { server, baseUrl } = await listen(app);
      try {
        let text = '';
        const logs = await captureConsoleError(async () => {
          const res = await fetch(`${baseUrl}/api/boom`);
          assert.equal(res.status, 400);
          text = await res.text();
        });
        assert.deepStrictEqual(JSON.parse(text), { success: false, error: 'bad key [REDACTED]' });
        assert.match(logs, /route-error-handling\.test\.js/);
        assert.doesNotMatch(text + logs, new RegExp(KEY));
      } finally {
        await close(server);
      }
    });

    it('returns a multi-line 4xx message unchanged when it carries no stack frame', async () => {
      const message = 'pick one of:\nat least two items are required';
      const app = buildThrowingApp(() => Object.assign(new Error(message), { status: 422 }));
      const { server, baseUrl } = await listen(app);
      try {
        const res = await fetch(`${baseUrl}/api/boom`);
        assert.equal(res.status, 422);
        assert.deepStrictEqual(await res.json(), { success: false, error: message });
      } finally {
        await close(server);
      }
    });

    describe('engineError', () => {
      it('scrubs the handler-failure message in both the response and the log', async () => {
        const err = Object.assign(new Error(`engine boom Bearer ${BEARER} ${KEY}`), { code: IPC_ERROR_CODE.HANDLER });
        let result;
        const logs = await captureConsoleError(() => { result = engineError(err); });
        assert.equal(result.error, 'Engine error: engine boom Bearer [REDACTED] [REDACTED]');
        assert.match(logs, /Engine handler failed: engine boom Bearer \[REDACTED\] \[REDACTED\]/);
        assert.doesNotMatch(logs, new RegExp(BEARER));
        assert.doesNotMatch(logs, new RegExp(KEY));
      });

      it('scrubs the transport-failure message returned as "Engine unavailable"', () => {
        const err = Object.assign(new Error(`socket closed for ${KEY}`), { code: IPC_ERROR_CODE.TRANSPORT });
        const result = engineError(err);
        assert.equal(result.error, 'Engine unavailable: socket closed for [REDACTED]');
        assert.doesNotMatch(result.error, new RegExp(KEY));
      });
    });
  });

  it('relays the thrown message for a client error (status < 500) instead of masking it', async () => {
    const app = buildThrowingApp(() => Object.assign(new Error('intentId is required'), { status: 400 }));
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/boom`);
      assert.equal(res.status, 400);
      assert.match(res.headers.get('content-type') || '', /application\/json/);
      assert.deepStrictEqual(await res.json(), { success: false, error: 'intentId is required' });
    } finally {
      await close(server);
    }
  });

  it('falls back to 500 when an adapter sets a non-numeric err.status (e.g. "network"/"unknown")', async () => {
    const app = buildThrowingApp(() => Object.assign(new Error('Coinbase API network error: socket hang up'), { status: 'network' }));
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/boom`);
      assert.equal(res.status, 500);
      assert.deepStrictEqual(await res.json(), { success: false, error: 'Coinbase API network error: socket hang up' });
    } finally {
      await close(server);
    }
  });

  it('copies err.headers onto the response (e.g. Retry-After) before responding', async () => {
    const app = buildThrowingApp(() => Object.assign(new Error('busy'), { status: 429, headers: { 'Retry-After': '1' } }));
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/boom`);
      assert.equal(res.status, 429);
      assert.equal(res.headers.get('retry-after'), '1');
      assert.deepStrictEqual(await res.json(), { success: false, error: 'busy' });
    } finally {
      await close(server);
    }
  });

  it('does not double-respond when headers are already sent (delegates to next(err))', async () => {
    const app = express();
    app.get('/api/partial', asyncRoute(async (req, res) => {
      res.status(200).json({ success: true });
      throw new Error('failure after response already sent');
    }));
    // Express's default final handler will receive this via `next(err)` since
    // headersSent is true — verifying errorMiddleware doesn't itself crash by
    // calling res.status()/res.json() a second time.
    app.use((err, req, res, next) => errorMiddleware(err, req, res, next));
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/partial`);
      assert.equal(res.status, 200);
      assert.deepStrictEqual(await res.json(), { success: true });
    } finally {
      await close(server);
    }
  });

  it('asyncRoute forwards a rejected/thrown handler to next(err) instead of hanging or throwing unhandled', async () => {
    const errors = [];
    const next = (err) => errors.push(err);
    const handler = asyncRoute(async () => {
      throw new Error('boom');
    });
    handler({}, {}, next);
    // Let the microtask queue flush the rejection into next().
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, 'boom');
  });

  describe('pre-auth rate-limit path (requireAuth / operator-auth.js)', () => {
    it('returns 429 JSON with Retry-After once the failed-attempt budget is spent', async () => {
      const authFile = tmpAuthFile();
      seedPassword(authFile);
      const auth = createOperatorAuth({ authFile, readJSON, writeJSON, now: () => 0 });
      const app = express();
      app.use(express.json());
      auth.registerSessionRoutes(app);
      app.use('/api', auth.requireAuth);
      app.get('/api/protected', (req, res) => res.json({ success: true }));
      app.use((err, req, res, next) => errorMiddleware(err, req, res, next));

      const { server, baseUrl } = await listen(app);
      const request = (password) => fetch(`${baseUrl}/api/protected`, { headers: { Authorization: `Bearer ${password}` } });
      try {
        for (let i = 0; i < 5; i++) assert.equal((await request('wrong-password')).status, 401);
        const limited = await request(PASSWORD);
        assert.equal(limited.status, 429);
        assert.match(limited.headers.get('content-type') || '', /application\/json/);
        assert.equal(limited.headers.get('retry-after'), '60');
        assert.deepEqual(await limited.json(), { success: false, error: 'Too many authentication attempts; retry later' });
      } finally {
        await close(server);
      }
    });
  });
});

// Mount one real route module on a throwaway express app behind the JSON error
// middleware, so an unguarded `req.body` surfaces the way it does in production
// (Express 5 leaves `req.body` undefined when no JSON body is sent).
const withApplication = async (registerRoutes, run) => {
  const app = express();
  app.use(express.json());
  registerRoutes(app);
  app.use((err, req, res, next) => errorMiddleware(err, req, res, next));
  const { server, baseUrl } = await listen(app);
  try {
    await run(baseUrl);
  } finally {
    await close(server);
  }
};

const withRoutes = (moduleName, deps, run) =>
  withApplication(app => require(`../src/routes/${moduleName}`)(app, deps), run);

describe('API error response contract', () => {
  const DATA_DIR = process.env.CRITICAL_MASS_DATA_DIR;
  const providers = require('../src/ai/provider-store').createProviderStore({ dataDir: DATA_DIR });
  const deps = { DATA_DIR, readJSON, writeJSON, providers };
  const pair = '?pair=BTC-USDC';
  const invalidRegime = { atrPeriod: 'yes', kFactor: 'fast' };

  for (const [moduleName, method, route, expectedStatus, requestBody] of /** @type {const} */ ([
    ['ai-routes', 'POST', '/api/providers', 400, {}],
    ['arbitrage-routes', 'PUT', '/api/arbitrage/config', 400, { enabled: 'yes', quoteCurrencies: [] }],
    ['btc-feed-routes', 'GET', '/api/btc-feed/seconds?seconds=0', 400],
    ['exchange-routes', 'PUT', `/api/coinbase/config${pair}`, 400, { regime: invalidRegime }],
    ['keys-routes', 'PUT', '/api/coinbase/keys', 400, {}],
    ['sentinel-routes', 'PUT', '/api/sentinel/config', 400, { enabled: 'yes', feeds: 'invalid' }],
    ['settings-routes', 'PUT', '/api/notifications/config', 400, { enabled: 'yes', rateLimitMs: 'fast' }],
    ['settings-routes', 'PUT', '/api/backups/config', 400, { enabled: 'yes', maxBackups: -1 }],
    ['updown-routes', 'PUT', '/api/updown/position', 400, {}],
  ])) {
    it(`${moduleName} returns an error envelope for ${method} ${route}`, async () => {
      await withRoutes(moduleName, deps, async (baseUrl) => {
        const res = await fetch(baseUrl + route, {
          method,
          ...(requestBody === undefined ? {} : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody),
          }),
        });
        assert.equal(res.status, expectedStatus);
        assert.match(res.headers.get('content-type') || '', /application\/json/);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(typeof body.error, 'string');
        assert.ok(body.error.trim());
        if (requestBody && Object.keys(requestBody).length &&
            ['arbitrage-routes', 'exchange-routes', 'sentinel-routes', 'settings-routes'].includes(moduleName)) {
          assert.ok(body.errors?.length > 1);
          assert.equal(body.error, body.errors.join('; '));
        }
      });
    });
  }

  it('operator-auth returns an error envelope on a rejected session', async () => {
    const auth = createOperatorAuth({ authFile: tmpAuthFile(), readJSON, writeJSON });
    await withApplication(auth.registerSessionRoutes, async (baseUrl) => {
      const res = await fetch(baseUrl + '/api/auth/session', { method: 'POST' });
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { success: false, error: 'Operator setup is required' });
    });
  });
});

describe('malformed request bodies and query params return 400 (issue #570)', () => {
  const exchangeDeps = { readJSON: () => ({}) };
  const updownDeps = {
    updownService: { setPosition: () => {}, setContract: () => {}, getState: () => ({}) },
    candleCache: {},
    readJSON: () => ({}),
    writeJSON: () => {},
    DATA_DIR: os.tmpdir(),
  };

  const expect400 = async (res, pattern) => {
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.match(body.error, pattern);
  };

  describe('GET /api/:exchange/candles query validation', () => {
    for (const [label, query, pattern] of [
      ['invalid granularity', 'granularity=NOPE', /granularity/i],
      ['removed six-hour granularity', 'granularity=SIX_HOUR', /granularity/i],
      ['unsupported thirty-minute granularity', 'granularity=THIRTY_MINUTE', /granularity/i],
      ['non-numeric limit', 'limit=abc', /limit/i],
      ['limit=0', 'limit=0', /limit/i],
      ['limit above the 350 cap', 'limit=351', /limit/i],
    ]) {
      it(`${label} returns 400, not 502`, async () => {
        await withRoutes('exchange-routes', exchangeDeps, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/coinbase/candles?pair=BTC-USDC&${query}`);
          await expect400(res, pattern);
        });
      });
    }

    it('fetches one-minute candles for the window requested by the dashboard', async (t) => {
      const adapters = require('../src/adapters');
      const candles = [{ timestamp: 100, open: 100, high: 101, low: 99, close: 100, volume: 1 }];
      const getCandles = t.mock.fn(async (/** @type {string} */ _productId, /** @type {number} */ _start, /** @type {number} */ _end, /** @type {string} */ _granularity) => candles);
      t.mock.method(adapters, 'getAdapter', () => ({ getCandles }));
      await withRoutes('exchange-routes', exchangeDeps, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { success: true, candles });
        assert.equal(getCandles.mock.callCount(), 1);
        const [productId, start, end, granularity] = getCandles.mock.calls[0].arguments;
        assert.equal(productId, 'BTC-USDC');
        assert.equal(end - start, 3600);
        assert.equal(granularity, 'ONE_MINUTE');
      });
    });
  });

  describe('GET /api/updown/scorecard-analysis date validation', () => {
    for (const [label, query] of [
      ['unparseable from', 'from=garbage'],
      ['unparseable to', 'to=not-a-date'],
      ['well-formed but impossible from', 'from=2026-13-45'],
      ['rollover February start', 'from=2026-02-31'],
      ['rollover April end', 'to=2026-04-31'],
    ]) {
      it(`${label} returns 400, not 500`, async () => {
        await withRoutes('updown-routes', updownDeps, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/api/updown/scorecard-analysis?${query}`);
          await expect400(res, /from|to/i);
        });
      });
    }
  });

  describe('an absent or non-JSON body never reaches the error boundary', () => {
    // `req.body` is genuinely `undefined` for both shapes below — no
    // `body: {}` harness default can stand in for them (that is what let this
    // whole class of 500 ship unnoticed).
    const bodylessRequests = /** @type {const} */ ([
      ['no body at all', {}],
      ['a non-JSON Content-Type', { headers: { 'Content-Type': 'text/plain' }, body: 'not json' }],
    ]);

    /** Endpoints whose own required-field check should now produce its documented 400. */
    const documented400 = /** @type {const} */ ([
      ['keys-routes', {}, 'PUT', '/api/coinbase/keys', /required/i],
      ['exchange-routes', exchangeDeps, 'PUT', '/api/coinbase/config?pair=BTC-USDC', /must be an object/i],
      ['regime-routes', {}, 'POST', '/api/coinbase/regime/dismiss-fills?pair=BTC-USDC', /orderIds/i],
      ['updown-routes', updownDeps, 'PUT', '/api/updown/position', /required/i],
      ['updown-routes', updownDeps, 'POST', '/api/updown/trades', /required/i],
    ]);

    for (const [moduleName, deps, method, route, pattern] of documented400) {
      for (const [shape, init] of bodylessRequests) {
        it(`${method} ${route.split('?')[0]} with ${shape} returns its documented 400`, async () => {
          const routeDeps = moduleName === 'keys-routes' ? { writeJSON: () => {} } : deps;
          await withRoutes(moduleName, routeDeps, async (baseUrl) => {
            const res = await fetch(`${baseUrl}${route}`, { method, ...init });
            await expect400(res, pattern);
          });
        });
      }
    }

    /**
     * This one has no documented 400 for an empty body. What must never
     * happen is the TypeError-driven 500.
     */
    const neverFivexx = /** @type {const} */ ([
      ['updown-routes', updownDeps, 'PUT', '/api/updown/contract'],
    ]);

    for (const [moduleName, deps, method, route] of neverFivexx) {
      for (const [shape, init] of bodylessRequests) {
        it(`${method} ${route.split('?')[0]} with ${shape} never returns 5xx`, async () => {
          await withRoutes(moduleName, deps, async (baseUrl) => {
            const res = await fetch(`${baseUrl}${route}`, { method, ...init });
            assert.ok(res.status < 500, `expected a client-side status, got ${res.status}`);
            assert.match(res.headers.get('content-type') || '', /application\/json/);
          });
        });
      }
    }
  });
});
