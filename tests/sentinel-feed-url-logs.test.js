// @ts-check
/**
 * Feed URLs often carry a credential (?key=, ?token=) or a user:password pair.
 * Neither may reach the gateway log: failed polls and rejected saves log the
 * feed name instead of the URL.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { format } = require('node:util');

const registerSentinelRoutes = require('../src/routes/sentinel-routes');
const { fetchFeedOutcome } = require('../src/sentinel/feed-poller');
const { createFakeApp, createRes } = require('./helpers/route-harness');

/** Capture everything the logger writes while `run` executes. */
const captureLogs = async (run) => {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args) => lines.push(format(...args));
  console.warn = (...args) => lines.push(format(...args));
  console.error = (...args) => lines.push(format(...args));
  try {
    return { result: await run(), lines };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
};

describe('sentinel feed URL secrets stay out of the logs', () => {
  it('logs the feed name and error for a failed fetch, never the keyed URL', async () => {
    const marker = 'SYNTHETIC_FEED_KEY_3386';
    const feed = { name: 'Keyed Feed', url: `http://127.0.0.1:1/feed.xml?key=${marker}` };
    const { result, lines } = await captureLogs(() => fetchFeedOutcome(feed));

    assert.deepStrictEqual(result.items, []);
    const failureLine = lines.find(line => line.includes(`failed to fetch ${feed.name}`));
    assert.ok(failureLine, 'expected a failed-fetch log line naming the feed');
    assert.ok(lines.every(line => !line.includes(marker)), 'no log line may contain the feed key');
  });

  it('rejects a save whose URL has a user name and password without logging the password', async () => {
    const password = 'SYNTHETIC_PASSWORD_3386';
    const app = createFakeApp();
    registerSentinelRoutes(app, {
      sentinelService: {
        getAlerts: () => [], dismissAlert: () => false, dismissAllAlerts: () => 0, clearAlerts: () => 0,
        getStatus: () => ({}), forcePoll: async () => {}, applyConfig: () => {},
      },
      getSentinelConfig: () => ({ feeds: [] }),
      updateSentinelConfig: () => {},
    });
    const res = createRes();
    const body = {
      feeds: [{ name: 'Creds Feed', url: `https://alice:${password}@feeds.example/rss`, enabled: true }],
    };
    const { lines } = await captureLogs(() => app.handlers['PUT /api/sentinel/config']({ body }, res));

    assert.equal(res.statusCode, 400);
    assert.ok(lines.some(line => line.includes('Creds Feed')), 'expected a rejection log line naming the feed');
    assert.ok(lines.every(line => !line.includes(password)), 'no log line may contain the password');
  });
});
