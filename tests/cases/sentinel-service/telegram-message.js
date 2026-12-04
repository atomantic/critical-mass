// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const { createSentinelService } = require('../../../src/sentinel/sentinel-service');
const { tradeEvents } = require('../../../src/trade-events');

/**
 * Capture trade events emitted during a forcePoll, then assert the Sentinel
 * alert message is Markdown-marker-free (issue #2493): the notifier escapes
 * the event message, so any *…* markers the producer left in it would reach
 * Telegram as literal \*NEWS ALERT\*.
 */
const captureTradeEvents = () => {
  const events = [];
  const onTrade = (event) => events.push(event);
  tradeEvents.on('trade', onTrade);
  return {
    events,
    done: () => tradeEvents.removeListener('trade', onTrade),
  };
};

const makeService = (item, keywords) => {
  const io = { to: () => ({ emit: () => {} }) };
  const service = createSentinelService(io, {
    readJSON: () => null,
    writeJSON: () => {},
    DATA_DIR: os.tmpdir(),
    getSentinelConfig: () => ({
      enabled: true,
      pollIntervalMs: 60_000,
      feeds: [{ name: 'test', url: 'https://example.com/feed' }],
      keywords,
      aiClassification: { enabled: false },
    }),
    fetchAllFeeds: async () => [item],
  });
  return service;
};

const item = (guid, title, description) => ({
  guid,
  title,
  description,
  source: 'test',
  link: 'https://example.com/1',
  pubDate: new Date().toISOString(),
});

describe('Sentinel Telegram messages are Markdown-marker-free (issue #2493)', () => {
  it('sends NEWS ALERT with no asterisks for a critical alert', async () => {
    const { events, done } = captureTradeEvents();
    try {
      const service = makeService(
        item('guid-critical', 'Trading halt announced', 'halt market'),
        { critical: ['halt'], warning: [], info: [] },
      );
      await service.forcePoll();
    } finally {
      done();
    }

    const critical = events.find(e => e.type === 'sentinel_critical');
    assert.ok(critical, 'a sentinel_critical trade event must be emitted');
    assert.equal(critical.exchange, 'sentinel');
    assert.ok(critical.message.includes('NEWS ALERT'));
    assert.ok(!critical.message.includes('*'), `message must not carry asterisks: ${critical.message}`);
    assert.ok(!critical.message.includes('\\*'), `message must not carry escaped asterisks: ${critical.message}`);
  });

  it('sends News Warning with no asterisks for a warning alert', async () => {
    const { events, done } = captureTradeEvents();
    try {
      const service = makeService(
        item('guid-warning', 'Selloff builds', 'selloff underway'),
        { critical: [], warning: ['selloff'], info: [] },
      );
      await service.forcePoll();
    } finally {
      done();
    }

    const warning = events.find(e => e.type === 'sentinel_warning');
    assert.ok(warning, 'a sentinel_warning trade event must be emitted');
    assert.equal(warning.exchange, 'sentinel');
    assert.ok(warning.message.includes('News Warning'));
    assert.ok(!warning.message.includes('*'), `message must not carry asterisks: ${warning.message}`);
    assert.ok(!warning.message.includes('\\*'), `message must not carry escaped asterisks: ${warning.message}`);
  });
});
