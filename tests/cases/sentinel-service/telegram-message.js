// @ts-check
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSentinelService } = require('../../../src/sentinel/sentinel-service');
const { tradeEvents } = require('../../../src/trade-events');

/**
 * Capture trade events emitted during a forcePoll, then assert the Sentinel
 * alert message is Markdown-marker-free (issue #2493): the notifier escapes
 * the event message, so any *…* markers left in it by the producer would
 * reach Telegram as literal *NEWS ALERT*.
 */
const captureTradeEvents = () => {
  const events = [];
  const listener = (event) => events.push(event);
  tradeEvents.on('trade', listener);
  return { events, stop: () => tradeEvents.off('trade', listener) };
};

const makeService = (item, keywords, DATA_DIR) => {
  const io = { to: () => ({ emit: () => {} }) };
  return createSentinelService(io, {
    readJSON: () => null,
    writeJSON: () => {},
    DATA_DIR,
    getSentinelConfig: () => ({
      enabled: true,
      pollIntervalMs: 60_000,
      feeds: [{ name: 'test', url: 'https://example.com/feed' }],
      keywords,
      aiClassification: { enabled: false },
    }),
    fetchAllFeeds: async () => [item],
  });
};

const buildItem = (guid, title, description) => ({
  guid,
  title,
  description,
  source: 'test',
  link: 'https://example.com/1',
  pubDate: new Date().toISOString(),
});

const CASES = [
  { type: 'sentinel_critical', headline: 'NEWS ALERT', severity: 'critical', item: buildItem('guid-critical', 'Trading halt announced', 'halt market'), keywords: { critical: ['halt'], warning: [], info: [] } },
  { type: 'sentinel_warning', headline: 'News Warning', severity: 'warning', item: buildItem('guid-warning', 'Selloff builds', 'selloff underway'), keywords: { critical: [], warning: ['selloff'], info: [] } },
];

describe('Sentinel Telegram messages are Markdown-marker-free (issue #2493)', () => {
  let capture;
  afterEach(() => capture?.stop());

  for (const { type, headline, severity, item, keywords } of CASES) {
    it(`sends ${headline} with no asterisks for a ${severity} alert`, async (t) => {
      // Isolated state dir so the poll neither reads nor moves aside the shared
      // tmpdir state file; removed even if the poll or an assertion fails.
      const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-telegram-test-'));
      t.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

      capture = captureTradeEvents();
      const service = makeService(item, keywords, DATA_DIR);
      await service.forcePoll();

      const event = capture.events.find(e => e.type === type);
      assert.ok(event, `a ${type} trade event must be emitted`);
      assert.equal(event.exchange, 'sentinel');
      assert.ok(event.message.includes(headline), `message must contain ${headline}: ${event.message}`);
      assert.ok(!event.message.includes('*'), `message must not carry asterisks: ${event.message}`);
    });
  }
});
