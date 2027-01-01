// @ts-check
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_TITLE_LENGTH } = require('../src/sentinel/feed-poller');
const { loadClassifier, keywords, successfulResponse } = require('./helpers/sentinel-classifier-fixture');

const item = { title: 'Trading halt', description: 'Market halt announced', source: 'test' };
const aiConfig = { enabled: true, maxPerHour: 10 };

describe('Sentinel active alert window', () => {
  const { isActiveSentinelAlert, SENTINEL_ACTIVE_WINDOW_MS } = require('../shared/sentinel-alert-window.mjs');
  const now = Date.parse('2026-12-13T12:00:00Z');
  const at = (ms) => ({ detectedAt: new Date(now - ms).toISOString() });
  it('counts undismissed alerts detected within 48 hours, including the boundary', () => {
    assert.equal(isActiveSentinelAlert(at(1000), now), true);
    assert.equal(isActiveSentinelAlert(at(SENTINEL_ACTIVE_WINDOW_MS), now), true);
    assert.equal(isActiveSentinelAlert(at(SENTINEL_ACTIVE_WINDOW_MS + 1), now), false);
  });
  it('does not count dismissed alerts, future timestamps, or alerts without a detection time', () => {
    assert.equal(isActiveSentinelAlert({ ...at(1000), dismissed: true }, now), false);
    assert.equal(isActiveSentinelAlert(at(-60_000), now), false);
    assert.equal(isActiveSentinelAlert({}, now), false);
  });
});

describe('Sentinel default keyword severity', () => {
  const { classifyByKeywords } = require('../src/sentinel/classifier');
  it('treats the FOMC statement as critical and bare rate moves as warnings', () => {
    assert.equal(classifyByKeywords({ title: 'FOMC statement released', description: '' }).severity, 'critical');
    assert.equal(classifyByKeywords({ title: 'Commentary on a rate hike', description: '' }).severity, 'warning');
    assert.equal(classifyByKeywords({ title: 'Commentary on a rate cut', description: '' }).severity, 'warning');
  });
});

describe('Sentinel AI provider selection and cancellation', () => {
  afterEach(() => mock.reset());
  it('limits the title submitted to the provider while preserving classification', async () => {
    let body;
    const fixture = loadClassifier({
      fetch: (_url, request) => {
        body = JSON.parse(request.body);
        return successfulResponse();
      },
    });
    const title = item.title.padEnd(MAX_TITLE_LENGTH, 'x');
    const result = await fixture.classifier.classifyByAI({ ...item, title: `${title}discarded` }, aiConfig);

    assert.equal(result?.severity, 'critical');
    const [{ content: prompt }] = body.messages;
    assert.deepEqual(body, { model: 'test', messages: [{ role: 'user', content: prompt }], stream: false });
    assert.ok(prompt.includes(`\nTitle: ${title}\nDescription: ${item.description}\n`));
  });

  it('prefers the active enabled API provider, and falls back for disabled or non-API selections', async () => {
    const models = [];
    const fixture = loadClassifier({
      activeProvider: 'selected',
      fetch: (_url, request) => { models.push(JSON.parse(request.body).model); return successfulResponse(); },
    });
    const fallback = { enabled: true, type: 'api', endpoint: 'https://provider.example', apiKey: 'fallback-key', defaultModel: 'fallback' };
    const selected = { ...fallback, defaultModel: 'preferred' };
    fixture.setProviders({ fallback, selected });
    await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.setProviders({ fallback, selected: { ...selected, enabled: false } });
    await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.setProviders({ fallback, selected: { ...selected, type: 'cli' } });
    await fixture.classifier.classifyByAI(item, aiConfig);
    assert.deepEqual(models, ['preferred', 'fallback', 'fallback']);
  });

  it('skips a keyless remote fallback for a keyed one, but keeps a keyless local provider', async () => {
    const models = [];
    const fixture = loadClassifier({
      activeProvider: 'cli',
      fetch: (_url, request) => { models.push(JSON.parse(request.body).model); return successfulResponse(); },
    });
    fixture.setProviders({
      cli: { enabled: true, type: 'cli', defaultModel: 'cli' },
      keyless: { enabled: true, type: 'api', endpoint: 'https://keyless.example', defaultModel: 'keyless' },
      keyed: { enabled: true, type: 'api', endpoint: 'https://keyed.example', apiKey: 'key', defaultModel: 'keyed' },
    });
    await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.setProviders({
      cli: { enabled: true, type: 'cli', defaultModel: 'cli' },
      keyless: { enabled: true, type: 'api', endpoint: 'https://keyless.example', defaultModel: 'keyless' },
      local: { enabled: true, type: 'api', endpoint: 'http://127.0.0.1:11434', defaultModel: 'local' },
    });
    await fixture.classifier.classifyByAI(item, aiConfig);
    assert.deepEqual(models, ['keyed', 'local']);
  });

  it('reports a rejected provider request once per poll and records its status code', async () => {
    const warnings = [];
    const fixture = loadClassifier({
      warn: (message) => warnings.push(message),
      fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    });
    const deadline = new AbortController();
    const status = { recordError: mock.fn(), recordSuccess: mock.fn() };
    assert.equal(await fixture.classifier.classifyByAI(item, aiConfig, deadline.signal, status), null);
    assert.equal(await fixture.classifier.classifyByAI({ ...item, guid: 'second' }, aiConfig, deadline.signal, status), null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /HTTP 401/);
    assert.deepEqual(status.recordError.mock.calls.map((call) => call.arguments), [
      ['provider returned HTTP 401'],
      ['provider returned HTTP 401'],
    ]);
    assert.equal(status.recordSuccess.mock.callCount(), 0);
  });

  it('treats an unusable 200 response as a failure, not a success', async () => {
    const fixture = loadClassifier({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) }),
    });
    const status = { recordError: mock.fn(), recordSuccess: mock.fn() };
    assert.equal(await fixture.classifier.classifyByAI(item, aiConfig, undefined, status), null);
    assert.deepEqual(status.recordError.mock.calls.map((call) => call.arguments), [['provider returned no usable classification']]);
    assert.equal(status.recordSuccess.mock.callCount(), 0);
  });

  it('does not count an empty classification object as a success', async () => {
    const fixture = loadClassifier({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{}' } }] }) }),
    });
    const status = { recordError: mock.fn(), recordSuccess: mock.fn() };
    assert.equal(await fixture.classifier.classifyByAI(item, aiConfig, undefined, status), null);
    assert.equal(status.recordSuccess.mock.callCount(), 0);
    assert.equal(status.recordError.mock.callCount(), 1);
  });

  it('logs one warning per poll for transport failures and records each one', async () => {
    const warnings = [];
    const fixture = loadClassifier({
      warn: (message) => warnings.push(message),
      fetch: async () => { throw new TypeError('socket hang up'); },
    });
    const deadline = new AbortController();
    const status = { recordError: mock.fn(), recordSuccess: mock.fn() };
    await fixture.classifier.classifyByAI(item, aiConfig, deadline.signal, status);
    await fixture.classifier.classifyByAI({ ...item, guid: 'second' }, aiConfig, deadline.signal, status);
    assert.equal(warnings.length, 1);
    assert.equal(status.recordError.mock.callCount(), 2);
  });

  it('does not record a cancelled poll as a provider error', async () => {
    const deadline = new AbortController();
    const fixture = loadClassifier({ beforeRead: () => deadline.abort() });
    const status = { recordError: mock.fn(), recordSuccess: mock.fn() };
    assert.equal(await fixture.classifier.classifyByAI(item, aiConfig, deadline.signal, status), null);
    assert.equal(status.recordError.mock.callCount(), 0);
  });

  it('cancels the in-flight provider request when the poll signal aborts', async () => {
    const deadline = new AbortController();
    const { promise: dispatched, resolve: signalForRequest } = Promise.withResolvers();
    const fixture = loadClassifier({
      fetch: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        signalForRequest(signal);
      }),
    });
    const result = fixture.classifier.classifyByAI(item, aiConfig, deadline.signal);
    const requestSignal = await dispatched;
    deadline.abort();
    assert.equal(requestSignal.aborted, true);
    assert.equal(await result, null);
    await fixture.classifier.classifyByAI(item, aiConfig, deadline.signal);
    assert.equal(fixture.dispatchCount(), 1, 'an already expired poll sends no request');
  });
});

describe('Sentinel AI provider without a Default Model', () => {
  afterEach(() => mock.reset());
  it('sends no request, charges no hourly budget, and names the setting to change', async () => {
    const warnings = [];
    const fixture = loadClassifier({ warn: (message) => warnings.push(message) });
    fixture.setProviders({ test: { enabled: true, type: 'api', endpoint: 'https://provider.example', defaultModel: null } });
    const deadline = new AbortController();
    const status = { recordError: mock.fn(), recordSuccess: mock.fn() };
    for (let i = 0; i < 25; i++) {
      assert.equal(await fixture.classifier.classifyByAI({ ...item, guid: String(i) }, aiConfig, deadline.signal, status), null);
    }
    assert.equal(fixture.dispatchCount(), 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /no Default Model; choose one in AI Providers/);
    assert.deepEqual([...new Set(status.recordError.mock.calls.map((call) => call.arguments[0]))], [
      'the active AI provider has no Default Model; choose one in AI Providers',
    ]);
    assert.equal(status.recordSuccess.mock.callCount(), 0);

    fixture.setProviders({ test: { enabled: true, type: 'api', endpoint: 'https://provider.example', defaultModel: 'test' } });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI({ ...item, guid: `ok-${i}` }, aiConfig);
    assert.equal(fixture.dispatchCount(), 10, 'the full hourly budget is still available once a Default Model is set');
  });
});

describe('Sentinel process-local hourly AI attempt budget', () => {
  afterEach(() => mock.reset());
  for (const [outcome, fetch] of [
    ['success', successfulResponse],
    ['timeout', () => { throw new Error('mock timeout'); }],
    ['non-OK HTTP response', () => ({ ok: false })],
    ['malformed response JSON', () => ({ ok: true, json: async () => { throw new SyntaxError('mock invalid JSON'); } })],
    ['malformed model JSON', () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{invalid}' } }] }) })],
  ]) {
    it('caps 25 sequential calls at 10 attempts for ' + outcome, async () => {
      const fixture = loadClassifier({ fetch });
      for (let i = 0; i < 25; i++) {
        await fixture.classifier.classifyByAI({ ...item, guid: String(i) }, aiConfig);
      }
      assert.equal(fixture.dispatchCount(), 10);
      assert.equal(await fixture.classifier.classifyByAI(item, aiConfig), null);
      assert.equal(fixture.dispatchCount(), 10, 'exhaustion must not retry');
    });
  }

  it('treats a zero cap as no AI calls while keyword severity still applies', async () => {
    const fixture = loadClassifier();
    assert.equal(await fixture.classifier.classifyByAI(item, { ...aiConfig, maxPerHour: 0 }), null);
    assert.equal(fixture.dispatchCount(), 0);
    assert.equal(fixture.classifier.classifyByKeywords(item, keywords)?.severity, 'critical');
  });

  for (const maxPerHour of [undefined, null, NaN, Infinity]) {
    it('defaults a ' + maxPerHour + ' cap to 10', async () => {
      const fixture = loadClassifier();
      const config = /** @type {any} */ ({ enabled: true, maxPerHour });
      for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, config);
      assert.equal(fixture.dispatchCount(), 10);
    });
  }

  it('does not charge absent or disabled providers or disabled classification', async () => {
    const fixture = loadClassifier();
    assert.equal(await fixture.classifier.classifyByAI(item, { ...aiConfig, enabled: false }), null);
    fixture.setProviders({});
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.setProviders({ test: { enabled: false, type: 'api' } });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 0);
    fixture.setProviders({ test: { enabled: true, type: 'api', endpoint: 'https://provider.example', defaultModel: 'test' } });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 10, 'local provider failures must leave the budget intact');
  });

  it('does not charge endpoints rejected before dispatch', async () => {
    const fixture = loadClassifier();
    const provider = { enabled: true, type: 'api', endpoint: 'file:///fixture', defaultModel: 'test' };
    fixture.setProviders({ test: provider });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 0);
    fixture.setProviders({ test: { ...provider, endpoint: 'https://provider.example' } });
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 10);
  });

  it('cannot oversubscribe when concurrent provider reads finish together', async () => {
    const pending = [];
    /** @type {PromiseWithResolvers<void>} */
    const { promise: ready, resolve: allReading } = Promise.withResolvers();
    const fixture = loadClassifier({
      beforeRead: () => {
        const { promise, resolve } = Promise.withResolvers();
        pending.push(resolve);
        if (pending.length === 25) allReading();
        return promise;
      },
      fetch: () => ({ ok: false }),
    });
    const calls = Array.from({ length: 25 }, () => fixture.classifier.classifyByAI(item, aiConfig));
    await ready;
    assert.equal(pending.length, 25);
    for (const resolve of pending) resolve();
    await Promise.all(calls);
    assert.equal(fixture.dispatchCount(), 10);
  });

  it('opens a fresh budget at the exact hourly boundary', async () => {
    const fixture = loadClassifier({ fetch: () => { throw new Error('mock timeout'); } });
    for (let i = 0; i < 10; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    fixture.advance(3_599_999);
    assert.equal(await fixture.classifier.classifyByAI(item, aiConfig), null);
    assert.equal(fixture.dispatchCount(), 10);
    fixture.advance(1);
    for (let i = 0; i < 25; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(fixture.dispatchCount(), 20);
  });

  it('resets at reservation time when the provider read crosses the hourly boundary', async () => {
    const pending = [];
    /** @type {PromiseWithResolvers<void>} */
    const { promise: ready, resolve: allReading } = Promise.withResolvers();
    let delay = false;
    const fixture = loadClassifier({
      beforeRead: () => {
        if (!delay) return Promise.resolve();
        const { promise, resolve } = Promise.withResolvers();
        pending.push(resolve);
        if (pending.length === 25) allReading();
        return promise;
      },
    });
    for (let i = 0; i < 9; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    delay = true;
    const calls = Array.from({ length: 25 }, () => fixture.classifier.classifyByAI(item, aiConfig));
    await ready;
    assert.equal(pending.length, 25);
    fixture.advance(3_600_000);
    for (const resolve of pending) resolve();
    await Promise.all(calls);
    assert.equal(fixture.dispatchCount(), 19, 'new window permits exactly ten delayed dispatches');
  });

  it('preserves the service keyword fallback after the AI budget is exhausted', async () => {
    const fixture = loadClassifier();
    for (let i = 0; i < 10; i++) await fixture.classifier.classifyByAI(item, aiConfig);
    const keywordResult = fixture.classifier.classifyByKeywords(item, keywords);
    const aiResult = await fixture.classifier.classifyByAI(item, aiConfig);
    assert.equal(aiResult, null);
    assert.equal(keywordResult.severity, 'critical');
    assert.equal(fixture.classifier.resolveSeverity(keywordResult.severity, aiResult?.severity), 'critical');
    assert.equal(fixture.dispatchCount(), 10);
  });
});
