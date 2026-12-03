// @ts-check
/**
 * Tests for issue #215-A — the RSS feed poller must run every feed URL
 * through the SSRF guard before fetching, and must never follow a
 * redirect to a private/reserved address either.
 *
 * The assertion is made at the real output boundary (console.log, where the
 * context logger writes) so we can confirm the SSRF guard specifically fired
 * rather than just observing "some error happened". Since #314 the poller logs
 * through createContextLogger, so patching the logger module's exported `log`
 * would no longer intercept anything.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const http = require('node:http');
const { EventEmitter } = require('node:events');

const { fetchFeed } = require('../src/sentinel/feed-poller');

/** Capture everything the logger writes (INFO/WARN/ERROR) while `run` executes. */
const captureLogs = async (run) => {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = line => lines.push(line);
  console.warn = line => lines.push(line);
  console.error = line => lines.push(line);
  try {
    return { result: await run(), lines };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
};

describe('fetchFeed SSRF guard (issue #215-A)', () => {
  it('refuses to fetch a feed pointing at cloud metadata and returns no items', async () => {
    const { result, lines } = await captureLogs(() =>
      fetchFeed({ name: 'evil-metadata', url: 'http://169.254.169.254/latest/meta-data/' }));

    assert.deepEqual(result, []);
    assert.match(lines.join('\n'), /Blocked/, 'expected the SSRF guard to have fired, not just any fetch failure');
  });

  it('refuses to fetch a feed pointing at an internal engine IPC port', async () => {
    const { result, lines } = await captureLogs(() =>
      fetchFeed({ name: 'evil-ipc', url: 'http://127.0.0.1:5571/' }));

    assert.deepEqual(result, []);
    assert.match(lines.join('\n'), /Blocked/);
  });

  it('polls only the explicitly opted-in private feed through the normal parser', async (t) => {
    const url = 'http://192.168.1.10:1200/rss';
    const calls = t.mock.method(http, 'request', (target, options, callback) => {
      assert.equal(target.href, url);
      assert.ok(options.signal);
      const request = new EventEmitter();
      request.end = () => {
        const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
        callback(response);
        response.emit('data', Buffer.from('<rss><channel><item><title>Policy update</title><guid>id-1</guid></item></channel></rss>'));
        response.emit('end');
      };
      return request;
    });
    const feed = { name: 'LAN feed', url };
    const refused = await captureLogs(() => fetchFeed(feed));
    assert.deepEqual(refused.result, []);
    assert.equal(calls.mock.callCount(), 0);
    const items = await fetchFeed({ ...feed, allowPrivate: true });
    assert.equal(calls.mock.callCount(), 1);
    assert.equal(items[0].title, 'Policy update');
  });

  it('never throws — errors are caught and logged, feed is skipped', async () => {
    // fetchAllFeeds relies on fetchFeed never rejecting so one bad feed
    // doesn't take down the whole poll cycle.
    await assert.doesNotReject(() => captureLogs(() => fetchFeed({ name: 'evil', url: 'http://[::1]/' })));
  });
});

describe('fetchAllFeeds outcomes', () => {
  it('reports blocked feeds as failures, not successful-empty feeds', async () => {
    const { fetchAllFeeds } = require('../src/sentinel/feed-poller');
    const out = await captureLogs(() => fetchAllFeeds([
      { name: 'evil', url: 'http://127.0.0.1:5571/' },
      { name: 'off', url: 'http://127.0.0.1:1/', enabled: false },
    ]));
    const r = out.result ?? out;
    assert.equal(r.enabled, 1);
    assert.equal(r.succeeded, 0);
    assert.equal(r.failed, 1);
    assert.deepEqual(r.failures, [{ feed: 'evil', category: 'blocked' }]);
  });
});
