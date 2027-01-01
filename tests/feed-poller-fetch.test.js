// @ts-check
/**
 * fetchFeedOutcome transport behaviour: local feeds work, while scheme, redirect,
 * size and time bounds still apply (shared bounded-fetch helper).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { fetchFeedOutcome, fetchAllFeeds } = require('../src/sentinel/feed-poller');

const RSS = '<rss><channel><item><title>Policy update</title><guid>id-1</guid></item></channel></rss>';

/** @param {(req: http.IncomingMessage, res: http.ServerResponse) => void} handler */
const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve({
    origin: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); },
  }));
});

describe('fetchFeedOutcome bounded transport', () => {
  it('polls a loopback feed through the normal parser', async (t) => {
    const server = await listen((req, res) => { res.end(RSS); });
    t.after(server.close);
    const { items } = await fetchFeedOutcome({ name: 'local', url: `${server.origin}/rss` });
    assert.equal(items[0].title, 'Policy update');
  });

  it('follows a same-host redirect', async (t) => {
    const server = await listen((req, res) => {
      if (req.url === '/old') return res.writeHead(302, { Location: '/new' }).end();
      res.end(RSS);
    });
    t.after(server.close);
    const outcome = await fetchFeedOutcome({ name: 'moved', url: `${server.origin}/old` });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.items.length, 1);
  });

  it('classifies an unusable scheme as blocked without a network call', async () => {
    const out = await fetchAllFeeds([
      { name: 'ftp', url: 'ftp://example.com/feed' },
      { name: 'off', url: 'ftp://example.com/off', enabled: false },
    ]);
    assert.equal(out.enabled, 1);
    assert.equal(out.succeeded, 0);
    assert.deepEqual(out.failures, [{ feed: 'ftp', category: 'blocked' }]);
  });

  it('stops a redirect loop at the hop cap', async (t) => {
    let hits = 0;
    const server = await listen((req, res) => { hits++; res.writeHead(302, { Location: '/loop' }).end(); });
    t.after(server.close);
    const outcome = await fetchFeedOutcome({ name: 'loop', url: `${server.origin}/loop` });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure, 'network');
    assert.equal(hits, 6);
  });

  it('reports an oversized body as a failure', async (t) => {
    const server = await listen((req, res) => { res.end(`<rss>${'x'.repeat(3 * 1024 * 1024)}</rss>`); });
    t.after(server.close);
    const outcome = await fetchFeedOutcome({ name: 'big', url: `${server.origin}/rss` });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure, 'network');
  });

  it('times out a stalled feed', async (t) => {
    const server = await listen(() => { /* never respond */ });
    t.after(server.close);
    const outcome = await fetchFeedOutcome({ name: 'stalled', url: `${server.origin}/rss` }, 50);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure, 'timeout');
  });

  it('closes a non-OK streaming body without waiting for the feed timeout', async (t) => {
    /** @type {PromiseWithResolvers<void>} */
    const { promise: closed, resolve: onClosed } = Promise.withResolvers();
    const server = await listen((req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/rss+xml' });
      res.write('<rss>partial');
      res.on('close', onClosed);
    });
    t.after(server.close);
    const feedTimeoutMs = 60_000;
    const started = Date.now();
    const outcomePromise = fetchFeedOutcome({ name: 'down', url: `${server.origin}/rss` }, feedTimeoutMs);
    let guard;
    const guardExpired = new Promise((resolve) => { guard = setTimeout(resolve, 5000, 'guard'); });
    const first = await Promise.race([closed.then(() => 'closed'), guardExpired]);
    clearTimeout(guard);
    assert.equal(first, 'closed', 'the server should see the connection close well before the feed timeout');
    assert.ok(Date.now() - started < feedTimeoutMs);
    const outcome = await outcomePromise;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure, 'http');
  });

  it('times out a stalled body read', async (t) => {
    const server = await listen((req, res) => { res.write('<rss>'); });
    t.after(server.close);
    const outcome = await fetchFeedOutcome({ name: 'slow-body', url: `${server.origin}/rss` }, 100);
    assert.equal(outcome.failure, 'timeout');
  });
});
