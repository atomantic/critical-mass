// @ts-check
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

const { fetchFixedOrigin } = require('../src/adapters/http');

describe('fixed-origin fetch redirect policy', () => {
  afterEach(() => mock.restoreAll());

  it('forces manual redirects while preserving the request and successful response', async () => {
    const expectedResponse = { ok: true, status: 200 };
    const calls = [];
    mock.method(global, 'fetch', async (input, init) => {
      calls.push({ input, init });
      return expectedResponse;
    });
    const controller = new AbortController();
    const init = {
      method: 'POST',
      headers: { 'X-Test-Credential': 'secret' },
      body: '{"request":"payload"}',
      signal: controller.signal,
      redirect: /** @type {RequestRedirect} */ ('follow'),
    };

    const response = await fetchFixedOrigin('https://api.example.test/private', init);

    assert.equal(response, expectedResponse);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, 'https://api.example.test/private');
    assert.deepEqual(calls[0].init, { ...init, redirect: 'manual' });
    assert.equal(init.redirect, 'follow', 'caller options are not mutated');
  });
});
