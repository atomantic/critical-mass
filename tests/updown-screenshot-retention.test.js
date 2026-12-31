// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { screenshotPng } = require('./helpers/screenshot-image-fixtures');
const { createProviderStore } = require('../src/ai/provider-store');
const { registerFeatureRoutes } = require('../src/updown');
const { createFakeApp, createRes } = require('./helpers/route-harness');

const createReq = (query = { providerId: 'vision' }) => ({
  query,
  headers: { 'content-type': 'image/png', 'content-length': String(screenshotPng.length) },
  async *[Symbol.asyncIterator]() { yield screenshotPng; },
});

const validProvider = {
  type: 'api',
  enabled: true,
  endpoint: 'https://vision.example.test/v1',
  defaultModel: 'vision-model',
  timeout: 10,
};

const responseWithContent = content => Response.json({ choices: [{ message: { content } }] });

/** @param {string} dataDir
 * @param {{provider?: typeof validProvider|null, fetchImpl?: (...args: Parameters<typeof fetch>) => Response|Promise<Response>, appQuotes?: {record: Function, check: Function}}} [options]
 */
const registerRoute = (dataDir, {
  provider = validProvider,
  fetchImpl = async () => responseWithContent('{"screenType":"select","direction":"Up"}'),
  ...overrides
} = {}) => {
  const app = createFakeApp();
  registerFeatureRoutes(app, {
    updownService: {},
    candleCache: { getAllCandles: () => [] },
    DATA_DIR: dataDir,
    providers: { ...createProviderStore({ dataDir, fetchImpl: async (url, options) => fetchImpl(url, options) }), get: (id) => id === 'vision' ? provider : null },
    ...overrides,
  });
  return app.handlers['POST /api/updown/screenshot'];
};

const assertNoRetainedScreenshots = dataDir => {
  const screenshotsDir = path.join(dataDir, 'screenshots');
  assert.equal(fs.existsSync(screenshotsDir), false, 'analysis must not retain a screenshots directory');
};

describe('POST /api/updown/screenshot transient storage (issue #286)', () => {
  it('does not accumulate screenshots across repeated successful analyses', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-mass-updown-'));
    try {
      const handler = registerRoute(dataDir);
      for (let i = 0; i < 3; i++) {
        const res = createRes();
        await handler(createReq(), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assertNoRetainedScreenshots(dataDir);
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not persist a screenshot when provider configuration is invalid', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-mass-updown-'));
    try {
      const handler = registerRoute(dataDir, { provider: null, fetchImpl: () => assert.fail('no provider request expected') });
      const res = createRes();
      await handler(createReq(), res);
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /not found/);
      assertNoRetainedScreenshots(dataDir);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not persist a screenshot when the provider request fails or times out', async () => {
    const failures = [
      async () => { throw new Error('provider unavailable'); },
      async (_url, options) => new Promise((resolve, reject) => {
        // Mirror an open socket: AbortSignal.timeout() uses an unref'd timer.
        const keepAlive = setInterval(() => {}, 1000);
        options.signal.addEventListener('abort', () => {
          clearInterval(keepAlive);
          reject(new Error('request timed out'));
        }, { once: true });
      }),
    ];

    for (const fetchImpl of failures) {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-mass-updown-'));
      try {
        const handler = registerRoute(dataDir, { fetchImpl });
        const res = createRes();
        await handler(createReq(), res);
        assert.equal(res.statusCode, 502);
        assertNoRetainedScreenshots(dataDir);
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });

  it('does not persist a screenshot when the provider response cannot be parsed', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-mass-updown-'));
    try {
      const handler = registerRoute(dataDir, {
        fetchImpl: async () => responseWithContent('not json'),
      });
      const res = createRes();
      await handler(createReq(), res);
      assert.equal(res.statusCode, 422);
      assertNoRetainedScreenshots(dataDir);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('returns a scrubbed 502 when the upstream provider echoes credentials', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-mass-updown-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const apiKey = 'fixture-vision-key';
    const handler = registerRoute(dataDir, {
      provider: { ...validProvider, apiKey },
      fetchImpl: async () => Response.json({ error: `Rejected ${apiKey} and Bearer opaque-token` }, { status: 401 }),
    });
    const res = createRes();
    await handler(createReq(), res);
    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.body, {
      success: false,
      error: 'AI provider returned 401: {"error":"Rejected [REDACTED] and Bearer [REDACTED]"}',
    });
    assertNoRetainedScreenshots(dataDir);
  });

  it('scrubs a whitespace-padded key that the upstream echoes trimmed, from the response and logs', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-mass-updown-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const errorLog = t.mock.method(console, 'error', () => {});
    const echo = 'Rejected fixture-padded-vision-key';
    const analyze = async (fetchImpl) => {
      const handler = registerRoute(dataDir, { provider: { ...validProvider, apiKey: '  fixture-padded-vision-key  ' }, fetchImpl });
      const res = createRes();
      await handler(createReq(), res);
      return res.body.error;
    };
    assert.equal(await analyze(async () => new Response(echo, { status: 401 })), 'AI provider returned 401: Rejected [REDACTED]');
    assert.equal(await analyze(async () => { throw new Error(echo); }), 'AI request failed: Rejected [REDACTED]');
    const logged = errorLog.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /Rejected \[REDACTED\]/);
    assert.ok(!logged.includes('fixture-padded-vision-key'), logged);
  });
});

describe('app quotes', () => {
  it('reading a screenshot never records a quote', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-shot-quote-'));
    const refuse = () => assert.fail('a quote is recorded only when the operator confirms it');
    const handler = registerRoute(dir, {
      appQuotes: { record: refuse, check: refuse },
      fetchImpl: async () => responseWithContent('{"screenType":"select","direction":"Up","range":2000,"currentPrice":61118.69,"upPrice":61172,"downPrice":61074,"target":62200,"stop":60200,"maxLoss":"-$486.00"}'),
    });
    const res = createRes();
    await handler(createReq(), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.extracted.upPrice, 61172);
    assert.deepEqual(fs.readdirSync(dir), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
