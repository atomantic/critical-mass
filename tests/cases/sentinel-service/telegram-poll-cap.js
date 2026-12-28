// @ts-check
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSentinelService } = require('../../../src/sentinel/sentinel-service');
const { tradeEvents } = require('../../../src/trade-events');

const SENTINEL_TYPES = new Set(['sentinel_critical', 'sentinel_warning']);

const captureSentinelEvents = () => {
  const events = [];
  const listener = (event) => { if (SENTINEL_TYPES.has(event.type)) events.push(event); };
  tradeEvents.on('trade', listener);
  return { events, stop: () => tradeEvents.off('trade', listener) };
};

const buildItem = (guid, title) => ({
  guid,
  title,
  description: title,
  source: 'test',
  link: `https://example.com/${guid}`,
  pubDate: new Date().toISOString(),
});

const makeService = (items, DATA_DIR) => {
  const io = { to: () => ({ emit: () => {} }) };
  return createSentinelService(io, {
    readJSON: () => null,
    writeJSON: () => {},
    DATA_DIR,
    getSentinelConfig: () => ({
      enabled: true,
      pollIntervalMs: 60_000,
      feeds: [{ name: 'test', url: 'https://example.com/feed' }],
      keywords: { critical: ['halt'], warning: ['selloff'], info: [] },
      aiClassification: { enabled: false },
    }),
    fetchAllFeeds: async () => items,
  });
};

describe('Sentinel poll caps Telegram traffic (issue #3420)', () => {
  let capture;
  afterEach(() => capture?.stop());

  it('sends at most 10 warnings and one summary event for a 300-match poll', async (t) => {
    const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-cap-test-'));
    t.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));
    const items = Array.from({ length: 300 }, (_, i) => buildItem(`warn-${i}`, `Selloff ${i}`));

    capture = captureSentinelEvents();
    await makeService(items, DATA_DIR).forcePoll();

    assert.ok(capture.events.length <= 11, `expected at most 11 events, got ${capture.events.length}`);
    assert.equal(capture.events.length, 11);
    const summary = capture.events[10];
    assert.equal(summary.type, 'sentinel_warning');
    assert.ok(summary.message.includes('290 news alerts from this poll'), summary.message);
    assert.ok(capture.events.slice(0, 10).every(e => e.message.startsWith('News Warning')));
  });

  it('sends a critical item at the end of a warning-heavy feed as its own message', async (t) => {
    const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-cap-test-'));
    t.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));
    const items = [
      ...Array.from({ length: 50 }, (_, i) => buildItem(`warn-${i}`, `Selloff ${i}`)),
      buildItem('crit-last', 'Trading halt announced'),
    ];

    capture = captureSentinelEvents();
    await makeService(items, DATA_DIR).forcePoll();

    const critical = capture.events.filter(e => e.type === 'sentinel_critical');
    assert.equal(critical.length, 1);
    assert.ok(critical[0].message.includes('NEWS ALERT'));
    assert.ok(critical[0].message.includes('Trading halt announced'));
    assert.ok(capture.events.length <= 11);
  });

  it('sends the same messages as before for a poll with 10 or fewer matches', async (t) => {
    const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-cap-test-'));
    t.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));
    const items = Array.from({ length: 10 }, (_, i) => buildItem(`small-${i}`, `Selloff ${i}`));

    capture = captureSentinelEvents();
    await makeService(items, DATA_DIR).forcePoll();

    assert.equal(capture.events.length, 10);
    assert.ok(capture.events.every(e => e.type === 'sentinel_warning' && e.message.startsWith('News Warning')));
    assert.ok(!capture.events.some(e => e.message.includes('not sent to Telegram individually')));
  });
});
