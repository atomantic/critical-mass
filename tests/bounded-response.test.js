// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  ResponseTooLargeError,
  readBoundedJson,
  readBoundedText,
} = require('../src/bounded-response');

describe('bounded outbound response reader', () => {
  it('rejects an oversized declared length without pulling the body', async () => {
    let pulls = 0;
    let cancelled = false;
    const response = new Response(new ReadableStream({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'Content-Length': '5' } });

    await assert.rejects(
      readBoundedText(response, { maxBytes: 4, label: 'fixture response' }),
      (error) => error instanceof ResponseTooLargeError && error.code === 'ERR_RESPONSE_TOO_LARGE',
    );
    await Promise.resolve();
    assert.equal(pulls, 0);
    assert.equal(cancelled, true);
  });

  it('counts streamed bytes despite a dishonest smaller declared length', async () => {
    const chunks = [Buffer.from('éé'), Buffer.from('abc')];
    let cancelled = false;
    const response = new Response(new ReadableStream({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'Content-Length': '1' } });

    await assert.rejects(
      readBoundedText(response, { maxBytes: 6, label: 'fixture response' }),
      /fixture response exceeded 6 bytes/,
    );
    await Promise.resolve();
    assert.equal(cancelled, true);
  });

  it('accepts an exactly bounded JSON response', async () => {
    const document = JSON.stringify({ ok: true, value: 'é' });
    const bytes = Buffer.byteLength(document);
    const response = new Response(document, { headers: { 'Content-Length': String(bytes) } });

    assert.deepEqual(
      await readBoundedJson(response, { maxBytes: bytes, label: 'fixture response' }),
      { ok: true, value: 'é' },
    );
  });

  it('aborts a pending body read through the caller signal', async () => {
    let cancelled = false;
    const controller = new AbortController();
    const response = new Response(new ReadableStream({
      pull() { /* stalled peer */ },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));
    const pending = readBoundedText(response, {
      maxBytes: 10,
      label: 'fixture response',
      signal: controller.signal,
    });

    controller.abort(new Error('deadline reached'));
    await assert.rejects(pending, /deadline reached/);
    assert.equal(cancelled, true);
  });
});
