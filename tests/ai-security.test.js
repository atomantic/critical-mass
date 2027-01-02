const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  AiEndpointError, MAX_RESPONSE_BYTES, REDACTED, createProviderFetch, extractJsonObject,
  redactSecrets, restoreRedactedValues, scrubSecretText, stripThinkBlocks, validateProvider,
} = require('../src/gateway/ai-security');

describe('AI provider response text', () => {
  it('redacts literal keys and common tokens while preserving JSON diagnostics', () => {
    const key = 'fixture.$[key]"suffix';
    const text = JSON.stringify({ error: `Rejected ${key}, bEaReR\topaque-token, sk-example_123` });
    const expected = '{"error":"Rejected [REDACTED], bEaReR\\t[REDACTED], [REDACTED]"}';
    assert.equal(scrubSecretText(text, [key, 'fixture', '', null, 'foo']), expected);
    assert.equal(scrubSecretText(expected, [key]), expected);
    assert.equal(scrubSecretText('Bearer wrapped-token', []), 'Bearer [REDACTED]');
    assert.equal(scrubSecretText('{"error":"rate limited"}', ['rat', '']), '{"error":"rate limited"}');
  });

  it('redacts whitespace-padded keys echoed trimmed and URL-encoded keys', () => {
    assert.equal(
      scrubSecretText('{"error":"Invalid key nvapi-fixture-token"}', [' nvapi-fixture-token ']),
      '{"error":"Invalid key [REDACTED]"}',
    );
    const key = 'fx+/=:tok';
    const encoded = encodeURIComponent(key);
    assert.equal(scrubSecretText(`key=${encoded}`, [key]), `key=${REDACTED}`);
    assert.equal(scrubSecretText(`key=${encoded}`, [` ${key} `]), `key=${REDACTED}`);
    assert.equal(scrubSecretText(`key=${encodeURIComponent(' fx+/=:tok ')}`, [` ${key} `]), `key=${REDACTED}`);
    assert.equal(scrubSecretText('echo \uD800-lone-surrogate', ['\uD800-lone-surrogate']), `echo ${REDACTED}`);
    // The 4-character threshold applies to the trimmed form, so the bare word stays.
    assert.equal(scrubSecretText('abc and "  abc  "', ['  abc  ']), 'abc and "[REDACTED]"');
  });

  it('removes complete blocks and retains intervening text and an unmatched tail', () => {
    const text = 'Before<think>{"one":1}</think>between<think>line\nbreak</think>after<think>unfinished';
    assert.equal(stripThinkBlocks(text), 'Beforebetweenafter<think>unfinished');
  });

  it('uses the first opening brace and last closing brace', () => {
    assert.equal(extractJsonObject('Before {"outer":{"inner":1}} after'), '{"outer":{"inner":1}}');
    assert.equal(extractJsonObject('{} {}'), '{} {}');
    assert.equal(extractJsonObject('} before {'), null);
  });

  it('handles missing or non-string text without coercion', () => {
    for (const value of [undefined, null, 42, ['{}'], { content: '{}' }]) {
      assert.equal(stripThinkBlocks(value), '');
      assert.equal(extractJsonObject(value), null);
    }
  });
});

const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
};

describe('AI provider security policy', () => {
  it('redacts provider secrets recursively', () => {
    assert.deepEqual(redactSecrets({ provider: { apiKey: 'secret', secretEnvVars: ['SERVICE_CREDENTIAL'], envVars: { OPENAI_API_KEY: 'nested', SERVICE_CREDENTIAL: 'declared', SAFE_MODE: '1' }, name: 'safe' }, token: 'other' }), {
      provider: { apiKey: REDACTED, secretEnvVars: ['SERVICE_CREDENTIAL'], envVars: { OPENAI_API_KEY: REDACTED, SERVICE_CREDENTIAL: REDACTED, SAFE_MODE: '1' }, name: 'safe' },
      token: REDACTED,
    });
  });

  it('restores redacted nested values before provider updates', () => {
    const existing = { apiKey: 'real-key', envVars: { SERVICE_CREDENTIAL: 'real-credential', SAFE_MODE: '1' } };
    const incoming = { apiKey: REDACTED, envVars: { SERVICE_CREDENTIAL: REDACTED, SAFE_MODE: '0' } };
    assert.deepEqual(restoreRedactedValues(incoming, existing), {
      apiKey: 'real-key',
      envVars: { SERVICE_CREDENTIAL: 'real-credential', SAFE_MODE: '0' },
    });
  });

  it('accepts HTTP(S) API providers without endpoint credentials', () => {
    assert.equal(validateProvider({ type: 'api', endpoint: 'https://api.example.com/v1' }), null);
    assert.match(validateProvider({ type: 'cli', command: 'codex' }), /CLI providers are not supported/);
    assert.match(validateProvider({ type: 'other' }), /type must be api/);
    assert.match(validateProvider(null), /type must be api/);
    assert.match(validateProvider({ type: 'api', endpoint: 'not a url' }), /valid URL/);
    assert.match(validateProvider({ type: 'api', endpoint: 'https://user:pw@api.example.com/v1' }), /credentials/);
    assert.equal(validateProvider({ type: 'api', endpoint: 'http://localhost:11434/v1' }), null);
    assert.match(validateProvider({ type: 'api', endpoint: 'file:///fixture' }), /http or https/);
  });

  it('rejects a non-HTTP endpoint before fetching', async () => {
    let calls = 0;
    const guarded = createProviderFetch(async () => { calls += 1; return new Response('unexpected'); });
    await assert.rejects(guarded('file:///fixture'), /must use http or https/);
    assert.equal(calls, 0);
  });

  it('rejects credentials and non-HTTP schemes on redirects', async () => {
    const locations = ['https://user:secret@api.example.com/final', 'blob:https://api.example.com/fixture'];
    for (const location of locations) {
      let calls = 0;
      const guarded = createProviderFetch(async () => {
        calls++;
        return Response.redirect(location, 307);
      });
      await assert.rejects(guarded('https://api.example.com/start'), /redirect must (not contain credentials|use http or https)/);
      assert.equal(calls, 1);
    }
  });

  it('follows redirects and drops Authorization across origins', async (t) => {
    const seen = [];
    const target = await listen((req, res) => { seen.push({ method: req.method, auth: req.headers.authorization }); res.end('ok'); });
    t.after(target.close);
    const redirector = await listen((req, res) => {
      seen.push({ method: req.method, auth: req.headers.authorization });
      res.writeHead(303, { Location: `${target.origin}/done` });
      res.end();
    });
    t.after(redirector.close);

    const guarded = createProviderFetch();
    const response = await guarded(`${redirector.origin}/start`, { method: 'POST', body: 'x', headers: { Authorization: 'Bearer secret' } });
    assert.equal(await response.text(), 'ok');
    assert.deepEqual(seen, [{ method: 'POST', auth: 'Bearer secret' }, { method: 'GET', auth: undefined }]);
  });

  for (const status of [307, 308]) {
    it(`refuses a cross-origin ${status} POST body before the target is contacted`, async (t) => {
      const seen = [];
      const target = await listen((req, res) => { seen.push(req.method); res.end('ok'); });
      t.after(target.close);
      const redirector = await listen((req, res) => {
        res.writeHead(status, { Location: `${target.origin}/chat` });
        res.end();
      });
      t.after(redirector.close);

      const guarded = createProviderFetch();
      await assert.rejects(guarded(`${redirector.origin}/chat`, { method: 'POST', body: '{"image":"base64"}' }), AiEndpointError);
      assert.deepEqual(seen, []);
    });

    it(`refuses a ${status} that downgrades https to http with a POST body`, async () => {
      let calls = 0;
      const guarded = createProviderFetch(async () => {
        calls += 1;
        return Response.redirect('http://api.example.com/v1/chat/completions', status);
      });
      await assert.rejects(guarded('https://api.example.com/v1/chat/completions', { method: 'POST', body: '{}' }), /must not forward a request body/);
      assert.equal(calls, 1);
    });

    it(`keeps a same-origin ${status} POST body and method`, async (t) => {
      const seen = [];
      const server = await listen((req, res) => {
        if (req.url === '/start') {
          res.writeHead(status, { Location: '/done' });
          res.end();
          return;
        }
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => { seen.push({ method: req.method, body }); res.end('ok'); });
      });
      t.after(server.close);

      const guarded = createProviderFetch();
      const response = await guarded(`${server.origin}/start`, { method: 'POST', body: '{"a":1}' });
      assert.equal(await response.text(), 'ok');
      assert.deepEqual(seen, [{ method: 'POST', body: '{"a":1}' }]);
    });
  }

  it('still follows a cross-origin 307 GET redirect', async (t) => {
    const seen = [];
    const target = await listen((req, res) => { seen.push(req.method); res.end('ok'); });
    t.after(target.close);
    const redirector = await listen((req, res) => {
      res.writeHead(307, { Location: `${target.origin}/feed` });
      res.end();
    });
    t.after(redirector.close);

    const guarded = createProviderFetch();
    const response = await guarded(`${redirector.origin}/feed`);
    assert.equal(await response.text(), 'ok');
    assert.deepEqual(seen, ['GET']);
  });

  it('stops after five redirects', async () => {
    let requests = 0;
    const guarded = createProviderFetch(async () => {
      requests++;
      return new Response(null, { status: 307, headers: { Location: '/again' } });
    });
    await assert.rejects(guarded('https://api.example.com/start'), /exceeded the redirect limit/);
    assert.equal(requests, 6);
  });

  for (const contentLength of [undefined, '1', String(MAX_RESPONSE_BYTES + 1000000)]) {
    it(`bounds streamed bytes despite Content-Length=${contentLength}`, async () => {
      let emitted = 0;
      let cancelled = 0;
      let cancellationReason;
      const chunk = Buffer.from('é'.repeat(32 * 1024));
      const guarded = createProviderFetch(async () => new Response(new ReadableStream({
        pull(controller) { emitted += chunk.byteLength; controller.enqueue(chunk); },
        cancel(reason) { cancelled += 1; cancellationReason = reason; },
      }, { highWaterMark: 0 }), { headers: contentLength ? { 'Content-Length': contentLength } : {} }));
      const response = await guarded('https://api.example.com/models');
      assert.equal(emitted, 0, 'wrapper does not eagerly accumulate a body');
      await assert.rejects(response.text(), /response exceeded 20971520 bytes \(20 MiB\)/);
      assert.equal(emitted, MAX_RESPONSE_BYTES + chunk.byteLength);
      assert.equal(cancelled, 1);
      assert.match(cancellationReason.message, /response exceeded/);
    });
  }

  it('accepts exactly 20 MiB and preserves response metadata and empty bodies', async () => {
    let emitted = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(120);
    const source = new Response(new ReadableStream({
      pull(controller) {
        if (emitted === MAX_RESPONSE_BYTES) return controller.close();
        emitted += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }), { status: 201, statusText: 'Created', headers: { 'Content-Type': 'text/plain' } });
    Object.defineProperty(source, 'url', { value: 'https://api.example.com/final' });
    const guarded = createProviderFetch(async () => source);
    const response = await guarded('https://api.example.com/models');
    assert.equal(response.status, 201);
    assert.equal(response.statusText, 'Created');
    assert.equal(response.headers.get('content-type'), 'text/plain');
    assert.equal(response.url, source.url);
    assert.equal((await response.arrayBuffer()).byteLength, MAX_RESPONSE_BYTES);
    assert.equal(cancelled, false);
    const empty = createProviderFetch(async () => new Response(null, { status: 204 }));
    assert.equal((await empty('https://api.example.com/models')).body, null);
  });

  it('propagates caller body cancellation to the upstream reader', async () => {
    let reason;
    const guarded = createProviderFetch(async () => new Response(new ReadableStream({
      cancel(value) { reason = value; },
    })));
    const response = await guarded('https://api.example.com/models');
    await response.body.cancel('consumer stopped');
    assert.equal(reason, 'consumer stopped');
  });

  it('aborts a pending read even when the upstream ignores the request signal', async () => {
    let cancelled = false;
    const controller = new AbortController();
    const guarded = createProviderFetch(async () => new Response(new ReadableStream({
      pull() { /* stalled peer */ },
      cancel() { cancelled = true; },
    })));
    const response = await guarded('https://api.example.com/models', { signal: controller.signal });
    const pending = response.text();
    controller.abort(new Error('caller aborted'));
    await assert.rejects(pending, /caller aborted/);
    assert.equal(cancelled, true);
  });

  it('reports overflow without waiting for a stalled upstream cancellation', async () => {
    let cancelled = false;
    const guarded = createProviderFetch(async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1)); },
      cancel() { cancelled = true; return new Promise(() => {}); },
    }, { highWaterMark: 0 })));
    const response = await guarded('https://api.example.com/models');
    await assert.rejects(response.json(), /response exceeded/);
    assert.equal(cancelled, true);
  });

});
