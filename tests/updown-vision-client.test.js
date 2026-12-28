// @ts-check
/**
 * Unit tests for src/updown/vision-client.js — the screenshot vision-provider
 * request builder/sender, exercised without Express (issue #1326).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createProviderStore } = require('../src/ai/provider-store');

const {
  createVisionClient,
  parseExtractedResponse,
  applyExpiry,
  parseFiniteNumber,
  VISION_PROMPT,
} = require('../src/updown/vision-client');

const makeLogger = () => {
  const calls = { info: [], warn: [], error: [] };
  return {
    calls,
    info: (m, d) => calls.info.push([m, d]),
    warn: (m, d) => calls.warn.push([m, d]),
    error: (m, d) => calls.error.push([m, d]),
  };
};

const okResponse = (content) => Response.json({ choices: [{ message: { content } }] });

/** @param {{fetchImpl?: (url: string, options: RequestInit) => Response|Promise<Response>}} [options] */
const makeClient = ({ fetchImpl } = {}) => {
  const fetchCalls = [];
  const providers = createProviderStore({
    dataDir: '/synthetic-unused',
    fetchImpl: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return fetchImpl ? fetchImpl(url, opts) : okResponse('{"screenType":"select"}');
    },
  });
  return { client: createVisionClient({ providers }), fetchCalls };
};

const baseArgs = (logger) => ({
  provider: { type: 'api', endpoint: 'https://ai.example.com/v1', apiKey: 'sk-test' },
  providerId: 'p1',
  model: 'vision-1',
  imageBuffer: Buffer.from('imgbytes'),
  mediaType: 'image/png',
  logger,
});

describe('parseFiniteNumber', () => {
  it('accepts finite numbers and numeric strings, rejects junk', () => {
    assert.equal(parseFiniteNumber(5), 5);
    assert.equal(parseFiniteNumber(' 12.5 '), 12.5);
    assert.ok(Number.isNaN(parseFiniteNumber('12abc')));
    assert.ok(Number.isNaN(parseFiniteNumber('')));
    assert.ok(Number.isNaN(parseFiniteNumber(true)));
    assert.ok(Number.isNaN(parseFiniteNumber([1])));
    assert.ok(Number.isNaN(parseFiniteNumber(Infinity)));
  });
});

describe('parseExtractedResponse', () => {
  it('strips think tags, fences and preamble, then sanitizes', () => {
    const reply = '<think>hmm {"x":1}</think>Here you go:\n```json\n' +
      '{"screenType":"order","direction":"Up","contracts":"3","evil":"x"}\n' +
      '```<think>{"x":2}</think>End of reply';
    assert.deepEqual(parseExtractedResponse(reply), { screenType: 'order', direction: 'Up', contracts: 3 });
  });

  it('throws when no JSON object is present', () => {
    assert.throws(() => parseExtractedResponse('no json here'), /No JSON object found/);
  });

  it('throws on malformed JSON', () => {
    assert.throws(() => parseExtractedResponse('{not json}'));
  });

  for (const token of ['<think>', '{']) {
    it(`quickly rejects 1 MiB of unmatched ${token}`, () => {
      const content = token.repeat(Math.ceil(1024 ** 2 / token.length)).slice(0, 1024 ** 2);
      const start = process.threadCpuUsage();
      assert.throws(() => parseExtractedResponse(content), /No JSON object found/);
      const { user, system } = process.threadCpuUsage(start);
      assert.ok(user + system < 100_000, `Parsing used ${(user + system) / 1_000} ms of CPU time`);
    });
  }
});

describe('applyExpiry', () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);

  it('converts a relative expiresIn offset', () => {
    const out = applyExpiry({ expiresIn: '1d 2h 30m' }, now);
    assert.equal(out.expiryMs, now + 86400000 + 2 * 3600000 + 30 * 60000);
    assert.equal(out.expiryISO, new Date(out.expiryMs).toISOString());
  });

  it('reads the relative forms a model may return, and no others', () => {
    /** @type {Array<[string, number]>} */
    const cases = [
      ['6h 20m', 6 * 3600000 + 20 * 60000],
      ['in 6h 20m', 6 * 3600000 + 20 * 60000],
      ['Expires in 1d 2h', 86400000 + 2 * 3600000],
      ['6 hours 20 minutes', 6 * 3600000 + 20 * 60000],
      ['6H 20M', 6 * 3600000 + 20 * 60000],
      ['2 days 3 hrs', 2 * 86400000 + 3 * 3600000],
    ];
    for (const [expiresIn, offset] of cases) {
      const out = applyExpiry({ expiresIn }, now);
      assert.equal(out.expiryMs, now + offset, expiresIn);
      assert.equal(out.expiryISO, new Date(now + offset).toISOString(), expiresIn);
    }
    assert.equal(applyExpiry({ expiresIn: '28 Dec 2026' }, now).expiryMs, undefined);
    assert.equal(applyExpiry({ expiresIn: '1.5h' }, now).expiryMs, undefined);
    assert.equal(applyExpiry({ expiresIn: '-2h' }, now).expiryMs, undefined);
    assert.equal(applyExpiry({ expiresIn: '1h or 2h' }, now).expiryMs, undefined);
    assert.equal(applyExpiry({ expiresIn: '1h or 30m' }, now).expiryMs, undefined);
    assert.equal(applyExpiry({ expiresIn: 'in 1.5h 20m' }, now).expiryMs, undefined);
    assert.equal(applyExpiry({ expiresIn: 'soon' }, now).expiryMs, undefined);
  });

  it('parses timezone-less expiresOn in America/New_York across EST, EDT, and DST transitions', () => {
    // Winter (EST = UTC-5): Feb 28, 2026 01:00:00 America/New_York -> 06:00:00Z
    const est = applyExpiry({ expiresOn: 'Feb 28, 2026 at 1:00:00 AM' }, now);
    assert.equal(est.expiryMs, Date.UTC(2026, 1, 28, 6, 0, 0));
    assert.equal(est.expiryISO, '2026-02-28T06:00:00.000Z');

    // Summer (EDT = UTC-4): Jul 4, 2026 04:00:00 America/New_York -> 08:00:00Z
    const edt = applyExpiry({ expiresOn: 'Jul 4, 2026 at 4:00:00 AM' }, now);
    assert.equal(edt.expiryMs, Date.UTC(2026, 6, 4, 8, 0, 0));

    // Spring-forward DST day (Mar 8, 2026 03:00:00 EDT -> 07:00:00Z)
    const dst = applyExpiry({ expiresOn: 'Mar 8, 2026 at 3:00:00 AM' }, now);
    assert.equal(dst.expiryMs, Date.UTC(2026, 2, 8, 7, 0, 0));

    // Nonexistent time in the spring-forward gap (Mar 8, 2026 02:30:00 AM) is rejected
    // rather than silently shifted to 1:30 AM EST.
    const gap = applyExpiry({ expiresOn: 'Mar 8, 2026 at 2:30:00 AM' }, now);
    assert.equal(gap.expiryMs, undefined);

    // Explicit timezone suffix is preserved verbatim.
    const explicit = applyExpiry({ expiresOn: '2026-02-28T09:00:00Z' }, now);
    assert.equal(explicit.expiryMs, Date.UTC(2026, 1, 28, 9, 0, 0));
  });

  it('does not override a relative expiry with expiresOn, and ignores unparseable input', () => {
    const rel = applyExpiry({ expiresIn: '5m', expiresOn: 'Feb 28, 2026 at 1:00:00 AM' }, now);
    assert.equal(rel.expiryMs, now + 5 * 60000);
    const none = applyExpiry({ expiresIn: 'soon', expiresOn: 'garbage' }, now);
    assert.equal(none.expiryMs, undefined);
  });
});

describe('createVisionClient.analyzeScreenshot', () => {
  it('builds an OpenAI-compatible request and returns sanitized extracted fields', async () => {
    const { client, fetchCalls } = makeClient({
      fetchImpl: () => okResponse('{"screenType":"position","direction":"Down","entryPrice":"65000","expiresIn":"2h"}'),
    });
    const logger = makeLogger();
    const result = await client.analyzeScreenshot(baseArgs(logger));

    assert.equal(result.ok, true);
    assert.equal(result.extracted.screenType, 'position');
    assert.equal(result.extracted.entryPrice, 65000);
    assert.equal(typeof result.extracted.expiryMs, 'number');

    assert.equal(fetchCalls.length, 1);
    const { url, opts } = fetchCalls[0];
    assert.equal(url.href, 'https://ai.example.com/v1/chat/completions');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers.Authorization, 'Bearer sk-test');
    const body = JSON.parse(opts.body);
    assert.deepEqual(body, {
      model: 'vision-1',
      stream: false,
      messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('imgbytes').toString('base64')}` } },
        { type: 'text', text: VISION_PROMPT },
      ] }],
    });
  });

  it('omits Authorization when the provider has no apiKey', async () => {
    const { client, fetchCalls } = makeClient();
    const args = baseArgs(makeLogger());
    delete args.provider.apiKey;
    await client.analyzeScreenshot(args);
    assert.equal('Authorization' in fetchCalls[0].opts.headers, false);
  });

  it('analyzes a screenshot using a saved local endpoint', async () => {
    const { client, fetchCalls } = makeClient();
    const args = baseArgs(makeLogger());
    args.provider.endpoint = 'http://localhost:11434/v1';
    assert.equal((await client.analyzeScreenshot(args)).ok, true);
    assert.equal(fetchCalls[0].url.href, 'http://localhost:11434/v1/chat/completions');
  });

  it('explains an invalid endpoint before fetching', async () => {
    const { client, fetchCalls } = makeClient();
    const logger = makeLogger();
    const args = baseArgs(logger);
    args.provider.endpoint = 'file:///fixture';
    const result = await client.analyzeScreenshot(args);
    assert.deepEqual(result, { ok: false, status: 400, error: 'Provider endpoint must use http or https' });
    assert.equal(fetchCalls.length, 0);
    assert.equal(logger.calls.warn.length, 1);
    assert.match(logger.calls.warn[0][0], /must use http or https/);
  });

  it('maps a non-ok provider response to 502 with a truncated body', async () => {
    const { client } = makeClient({
      fetchImpl: () => new Response('x'.repeat(500), { status: 429 }),
    });
    const result = await client.analyzeScreenshot(baseArgs(makeLogger()));
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.equal(result.error, `AI provider returned 429: ${'x'.repeat(200)}`);
  });

  it('scrubs an upstream error body before applying the 502 preview limit', async () => {
    const logger = makeLogger();
    const args = baseArgs(logger);
    args.provider.apiKey = 'provider-key-' + 'x'.repeat(80);
    const prefix = 'x'.repeat(126);
    const { client } = makeClient({
      fetchImpl: () => Response.json({ error: `Bearer opaque-token ${prefix} ${args.provider.apiKey}` }, { status: 503 }),
    });
    assert.deepEqual(await client.analyzeScreenshot(args), {
      ok: false,
      status: 502,
      error: `AI provider returned 503: {"error":"Bearer [REDACTED] ${prefix} [REDACTED]"}`,
    });
    assert.ok(!JSON.stringify(logger.calls).includes(args.provider.apiKey));
    assert.ok(!JSON.stringify(logger.calls).includes('opaque-token'));
  });

  it('scrubs caught request errors in both the response and log', async () => {
    const logger = makeLogger();
    const args = baseArgs(logger);
    const { client } = makeClient({
      fetchImpl: () => { throw new Error(`upstream rejected ${args.provider.apiKey} and Bearer opaque-token`); },
    });
    const error = 'upstream rejected [REDACTED] and Bearer [REDACTED]';
    assert.deepEqual(await client.analyzeScreenshot(args), { ok: false, status: 502, error: `AI request failed: ${error}` });
    assert.ok(logger.calls.error[0][0].endsWith(error));
    assert.equal(logger.calls.error[0][1].error, error);
  });

  it('explains why a provider redirect was rejected', async () => {
    const { client } = makeClient({
      fetchImpl: () => Response.redirect('file:///fixture', 307),
    });
    const logger = makeLogger();
    const result = await client.analyzeScreenshot(baseArgs(logger));
    assert.deepEqual(result, { ok: false, status: 502, error: 'AI provider redirect must use http or https' });
    assert.equal(logger.calls.error[0][1].endpointRejected, true);
  });

  it('reports other fetch failures with the error message', async () => {
    const { client } = makeClient({ fetchImpl: () => { throw new Error('socket hang up'); } });
    const result = await client.analyzeScreenshot(baseArgs(makeLogger()));
    assert.deepEqual(result, { ok: false, status: 502, error: 'AI request failed: socket hang up' });
  });

  it('returns 422 with a truncated raw reply when the model output is unparseable', async () => {
    const args = baseArgs(makeLogger());
    const { client } = makeClient({
      fetchImpl: () => okResponse(`Rejected ${args.provider.apiKey} and Bearer opaque-token ${'nothing useful '.repeat(100)}`),
    });
    const result = await client.analyzeScreenshot(args);
    assert.equal(result.ok, false);
    assert.equal(result.status, 422);
    assert.equal(result.error, 'AI returned unparseable response');
    assert.equal(result.raw.length, 500);
    assert.ok(result.raw.startsWith('Rejected [REDACTED] and Bearer [REDACTED] nothing useful'));
  });

  it('treats a missing message content as an unparseable empty reply', async () => {
    const { client } = makeClient({ fetchImpl: () => Response.json({}) });
    const result = await client.analyzeScreenshot(baseArgs(makeLogger()));
    assert.equal(result.ok, false);
    assert.equal(result.status, 422);
    assert.equal(result.raw, '');
  });

  it('returns 422 with an empty raw reply for non-string message content', async () => {
    const { client } = makeClient({ fetchImpl: () => okResponse({ text: '{"screenType":"select"}' }) });
    const result = await client.analyzeScreenshot(baseArgs(makeLogger()));
    assert.deepEqual(result, { ok: false, status: 422, error: 'AI returned unparseable response', raw: '' });
  });

  it('tolerates a non-ok response whose body cannot be read', async () => {
    const { client } = makeClient({
      fetchImpl: () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error('stream closed')); } }), { status: 500 }),
    });
    const result = await client.analyzeScreenshot(baseArgs(makeLogger()));
    assert.deepEqual(result, { ok: false, status: 502, error: 'AI provider returned 500: ' });
  });

  it('aborts the request at provider.timeout', async () => {
    const { client } = makeClient({
      fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
        // Mirror an open socket: AbortSignal.timeout() uses an unref'd timer.
        const keepAlive = setInterval(() => {}, 1000);
        opts.signal.addEventListener('abort', () => {
          clearInterval(keepAlive);
          reject(new Error('This operation was aborted'));
        }, { once: true });
      }),
    });
    const args = baseArgs(makeLogger());
    args.provider.timeout = 20;
    const result = await client.analyzeScreenshot(args);
    assert.deepEqual(result, { ok: false, status: 502, error: 'AI request failed: This operation was aborted' });
  });
});
