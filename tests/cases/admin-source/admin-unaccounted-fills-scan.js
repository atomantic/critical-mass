// @ts-check
/**
 * Manual Trades polling of the engine-owned unaccounted-fills scan
 * (issue #966): one start, status-only polling, progress, the complete
 * result or a genuine failure, and cancellation.
 */
const TEST_DIR = require('node:path').resolve(__dirname, '../..');
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mod;
before(async () => {
  mod = await import(pathToFileURL(path.join(TEST_DIR, '..', 'admin', 'src', 'utils', 'unaccountedFillsScan.mjs')).href);
});

/** Fake gateway: a queue of responses per URL kind. */
const fakeGateway = (startBody, statusBodies) => {
  const calls = [];
  const requests = [];
  const fetchImpl = async (url, options) => {
    calls.push(url);
    requests.push({ url, options });
    if (url.includes('/unaccounted-fills/jobs/')) {
      const next = statusBodies.shift();
      if (next instanceof Error) throw next;
      if (next && typeof next.json === 'function') return next;
      if (next && next.httpStatus) return { status: next.httpStatus, json: async () => next.body };
      return { status: 200, json: async () => next };
    }
    return { json: async () => startBody };
  };
  return { calls, requests, fetchImpl };
};

const sleep = async () => {};

/** A proxy or restarting-gateway answer: an HTML page, so reading it as JSON throws. */
const htmlReply = (status) => ({
  status,
  json: async () => { throw new SyntaxError('Unexpected token \'<\', "<html>" is not valid JSON'); },
});
const PARSER_ERROR_RE = /SyntaxError|Unexpected token|is not valid JSON/;

describe('runUnaccountedFillsScan (issue #966)', () => {
  it('returns an immediately complete result without polling', async () => {
    const gw = fakeGateway({ success: true, pending: false, unaccountedOrders: [{ orderId: 'a' }] }, []);
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '?pair=CRO_USD', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'complete');
    assert.deepEqual(out.data.unaccountedOrders, [{ orderId: 'a' }]);
    assert.deepEqual(gw.calls, ['/api/cryptocom/regime/unaccounted-fills?pair=CRO_USD']);
    assert.deepEqual(gw.requests[0].options, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startDate: '2026-01-01' }),
    });
  });

  it('polls status only, reports progress, and returns the complete result', async () => {
    const gw = fakeGateway(
      { success: true, pending: true, jobId: 'job-1', progress: null },
      [
        { success: true, pending: true, jobId: 'job-1', progress: { fraction: 0.4, pages: 100 } },
        new Error('Failed to fetch'), // transient gateway hiccup
        { success: true, pending: true, jobId: 'job-1', progress: { fraction: 0.9, pages: 230 } },
        { success: true, pending: false, jobId: 'job-1', status: 'complete', unaccountedOrders: [{ orderId: 'old' }] },
      ],
    );
    const progress = [];
    const out = await mod.runUnaccountedFillsScan({
      exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep, onProgress: p => progress.push(p),
    });
    assert.equal(out.status, 'complete');
    assert.deepEqual(out.data.unaccountedOrders, [{ orderId: 'old' }]);
    assert.equal(gw.calls.filter(u => !u.includes('/jobs/')).length, 1, 'exactly one start request');
    assert.ok(gw.calls.slice(1).every(u => u === '/api/cryptocom/regime/unaccounted-fills/jobs/job-1'));
    assert.deepEqual(progress.map(p => p?.pages ?? null), [null, 100, 100, 230]);
    assert.equal(mod.describeScanProgress({ fraction: 0.9, pages: 230 }), 'Scanning exchange history... 90%, 230 pages');
  });

  it('surfaces a genuine scan failure', async () => {
    const gw = fakeGateway(
      { success: true, pending: true, jobId: 'job-2' },
      [{ success: false, status: 'failed', jobId: 'job-2', error: 'Failed to fetch trades: Crypto.com API 401: Unauthorized' }],
    );
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'failed');
    assert.match(out.error, /401/);
  });

  it('keeps polling through a transient 503 engine-unavailable status read', async () => {
    const unavailable = { httpStatus: 503, body: { success: false, error: 'Engine unavailable: IPC request timeout: regime:unaccounted-fills-status' } };
    const gw = fakeGateway(
      { success: true, pending: true, jobId: 'job-5' },
      [unavailable, unavailable, { success: true, pending: false, jobId: 'job-5', status: 'complete', unaccountedOrders: [] }],
    );
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'complete');
    assert.equal(gw.calls.filter(u => !u.includes('/jobs/')).length, 1, 'no new scan is started');
  });

  it('gives up after repeated status transport failures', async () => {
    const gw = fakeGateway({ success: true, pending: true, jobId: 'job-3' }, [new Error('a'), new Error('b'), new Error('c')]);
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'failed');
  });

  it('stops polling once the caller cancels', async () => {
    let cancelled = false;
    const gw = fakeGateway({ success: true, pending: true, jobId: 'job-4' }, [{ success: true, pending: true, jobId: 'job-4' }]);
    const out = await mod.runUnaccountedFillsScan({
      exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl,
      sleep: async () => { cancelled = true; }, isCancelled: () => cancelled,
    });
    assert.equal(out.status, 'cancelled');
    assert.equal(gw.calls.length, 1, 'no status read after cancellation');
  });

  for (const status of [502, 504]) {
    it(`reports a ${status} HTML start reply as a readable failure, not a parser error`, async () => {
      const out = await mod.runUnaccountedFillsScan({
        exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', sleep,
        fetchImpl: async () => htmlReply(status),
      });
      assert.equal(out.status, 'failed');
      assert.match(out.error, /temporarily unavailable/);
      assert.match(out.error, /^Scan failed: /);
      assert.doesNotMatch(out.error, PARSER_ERROR_RE);
    });

    it(`keeps polling through a ${status} HTML status reply and completes`, async () => {
      const gw = fakeGateway(
        { success: true, pending: true, jobId: 'job-7' },
        [htmlReply(status), { success: true, pending: false, jobId: 'job-7', status: 'complete', unaccountedOrders: [] }],
      );
      const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
      assert.equal(out.status, 'complete');
      assert.equal(gw.calls.filter(u => !u.includes('/jobs/')).length, 1, 'no new scan is started');
    });

    it(`gives up after repeated ${status} HTML status replies with a readable message`, async () => {
      const gw = fakeGateway(
        { success: true, pending: true, jobId: 'job-8' },
        [htmlReply(status), htmlReply(status), htmlReply(status)],
      );
      const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
      assert.equal(out.status, 'failed');
      assert.match(out.error, /^Scan status unavailable: /);
      assert.match(out.error, /temporarily unavailable/);
      assert.doesNotMatch(out.error, PARSER_ERROR_RE);
      assert.equal(gw.calls.length, 4, 'one start and three status reads');
    });
  }

  it('gives up after repeated non-JSON 404 status replies with a readable message', async () => {
    const gw = fakeGateway(
      { success: true, pending: true, jobId: 'job-9' },
      [htmlReply(404), htmlReply(404), htmlReply(404)],
    );
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'failed');
    assert.match(out.error, /^Scan status unavailable: /);
    assert.match(out.error, /could not be found/);
    assert.doesNotMatch(out.error, PARSER_ERROR_RE);
    assert.equal(gw.calls.length, 4, 'one start and three status reads');
  });

  it('completes when a malformed 200 status reply is followed by a valid one', async () => {
    const gw = fakeGateway(
      { success: true, pending: true, jobId: 'job-13' },
      [
        { status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } },
        { success: true, pending: false, jobId: 'job-13', status: 'complete', unaccountedOrders: [] },
      ],
    );
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'complete');
  });

  it('counts a connection cut while reading a 200 status body as transient', async () => {
    const gw = fakeGateway(
      { success: true, pending: true, jobId: 'job-12' },
      [
        { status: 200, json: async () => { throw new TypeError('network connection lost'); } },
        { success: true, pending: false, jobId: 'job-12', status: 'complete', unaccountedOrders: [] },
      ],
    );
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'complete');
  });

  it('reports cancellation when the caller cancels while a non-JSON status body is read', async () => {
    let cancelled = false;
    const out = await mod.runUnaccountedFillsScan({
      exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', sleep, isCancelled: () => cancelled,
      fetchImpl: async (url) => {
        if (!url.includes('/jobs/')) return { status: 200, json: async () => ({ success: true, pending: true, jobId: 'job-11' }) };
        return { status: 404, json: async () => { cancelled = true; throw new SyntaxError('Unexpected token <'); } };
      },
    });
    assert.equal(out.status, 'cancelled');
  });

  it('treats a 5xx job status that carries a jobId as a terminal job failure', async () => {
    const gw = fakeGateway(
      { success: true, pending: true, jobId: 'job-10' },
      [{ httpStatus: 500, body: { success: false, status: 'failed', jobId: 'job-10', error: 'Failed to fetch trades: boom' } }],
    );
    const out = await mod.runUnaccountedFillsScan({ exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', fetchImpl: gw.fetchImpl, sleep });
    assert.equal(out.status, 'failed');
    assert.match(out.error, /boom/);
    assert.equal(gw.calls.length, 2, 'no retry of a terminal job failure');
  });

  it('falls back to the generic message for a stand-in response with only json()', async () => {
    const out = await mod.runUnaccountedFillsScan({
      exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', sleep,
      fetchImpl: async () => ({ json: async () => ({ success: false }) }),
    });
    assert.deepEqual(out, { status: 'failed', error: 'Failed to fetch' });
  });

  it('reports a JSON 500 start reply without an error string by its HTTP status', async () => {
    const out = await mod.runUnaccountedFillsScan({
      exchange: 'cryptocom', pairQuery: '', startDate: '2026-01-01', sleep,
      fetchImpl: async () => ({ status: 500, json: async () => ({ success: false }) }),
    });
    assert.equal(out.status, 'failed');
    assert.match(out.error, /^Scan failed: /);
    assert.match(out.error, /internal error/);
  });
});
