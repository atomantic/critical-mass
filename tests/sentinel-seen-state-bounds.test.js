// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { MAX_TITLE_LENGTH, MAX_LINK_LENGTH } = require('../src/sentinel/feed-poller');

const {
  createSentinelService,
  MAX_SEEN_GUIDS,
} = require('../src/sentinel/sentinel-service');

const makeItem = (guid, { source = 'test', matching = false } = {}) => ({
  guid,
  title: matching ? 'Trading halt announced' : 'Routine market update',
  description: matching ? 'halt market' : 'ordinary news',
  ...(source === undefined ? {} : { source }),
  link: 'https://example.com/item',
  pubDate: new Date().toISOString(),
});

const makeService = ({ items, saved = null, classifyByAI = undefined, aiEnabled = false }) => {
  const writes = [];
  const broadcasts = [];
  const service = createSentinelService({ to: () => ({ emit: (event, data) => broadcasts.push({ event, data }) }) }, {
    readJSON: () => saved,
    writeJSON: (file, state) => writes.push(state),
    DATA_DIR: os.tmpdir(),
    getSentinelConfig: () => ({
      enabled: true,
      pollIntervalMs: 60_000,
      feeds: [{ name: 'test', url: 'https://example.com/feed' }],
      keywords: { critical: ['halt'], warning: [], info: [] },
      aiClassification: { enabled: aiEnabled },
    }),
    fetchAllFeeds: async () => items,
    ...(classifyByAI ? { classifyByAI } : {}),
  });
  return { service, writes, broadcasts };
};

describe('Sentinel alert field bounds', () => {
  const title = 'Trading halt '.padEnd(MAX_TITLE_LENGTH, 'x');
  const oversizedLink = 'https://example.com/'.padEnd(MAX_LINK_LENGTH + 1, 'x');

  it('persists and broadcasts bounded alerts from directly supplied items', async () => {
    const item = { ...makeItem('large'), title: `${title}discarded`, link: oversizedLink };
    const { service, writes, broadcasts } = makeService({ items: [item] });

    await service.forcePoll();

    const state = JSON.parse(JSON.stringify(writes.at(-1)));
    const [alert] = state.alerts;
    assert.equal(alert.title, title);
    assert.equal(alert.sourceUrl, '');
    assert.deepEqual(alert.matchedKeywords, ['halt']);
    assert.deepEqual(service.getAlerts(), [alert]);
    assert.deepEqual(broadcasts.find(({ event }) => event === 'sentinel:alert')?.data, alert);
  });

  it('rewrites oversized legacy alerts on load and preserves normal dashboard links', () => {
    const oversized = { id: 'old', title: `${title}discarded`, sourceUrl: oversizedLink, dismissed: true };
    const normal = { id: 'normal', title: 'Market update', sourceUrl: 'https://example.com/update' };
    const { service, writes } = makeService({ items: [], saved: { alerts: [oversized, normal], pollCount: 42 } });

    const repaired = { ...oversized, title, sourceUrl: '' };
    assert.deepEqual(service.getAlerts(), [repaired, normal]);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].alerts, [repaired, normal]);
    assert.equal(writes[0].pollCount, 42);
    const reloaded = makeService({ items: [], saved: writes[0] });
    assert.deepEqual(reloaded.service.getAlerts(), [repaired, normal]);
    assert.equal(reloaded.writes.length, 0);
  });
});

describe('Sentinel seen-state resource bounds', () => {
  it('limits concurrent AI classification to three items', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 8 }, (_, i) => makeItem(`ai-${i}`, { matching: true }));
    const fixture = makeService({
      items,
      aiEnabled: true,
      classifyByAI: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        return null;
      },
    });
    await fixture.service.forcePoll();
    assert.equal(peak, 3);
  });

  it('persists a quiet-period GUID addition so a restart does not re-alert it', async () => {
    const item = makeItem('quiet-week-item');
    const first = makeService({ items: [item] });
    await first.service.forcePoll();
    assert.equal(first.service.getAlerts().length, 0);
    const persisted = first.writes.at(-1);
    assert.ok(persisted.seenGuids['quiet-week-item']);

    const resumed = makeService({ items: [{ ...item, title: 'Trading halt announced' }], saved: persisted });
    await resumed.service.forcePoll();
    assert.equal(resumed.service.getAlerts().length, 0);
  });

  it('truncates an oversized GUID key and still deduplicates it', async () => {
    const oversizedGuid = 'g'.repeat(100_000);
    const item = makeItem(oversizedGuid, { matching: true });
    const { service, writes } = makeService({ items: [item] });

    await service.forcePoll();
    await service.forcePoll();

    const state = writes.at(-1);
    const keys = Object.keys(state.seenGuids);
    assert.equal(state.seenGuidsVersion, 2);
    assert.equal(keys.length, 1);
    assert.ok(keys[0].length <= 129);
    assert.equal(service.getAlerts().length, 1);
  });

  it('does not re-alert items after upgrading from digest-keyed v1 state', async () => {
    const item = { ...makeItem('still-in-feed', { matching: true }), pubDate: new Date(Date.now() - 60_000).toISOString() };
    const { service, writes } = makeService({
      items: [item],
      saved: {
        seenGuidsVersion: 1,
        seenGuids: { ['a'.repeat(64)]: { ts: Date.now(), source: 'b'.repeat(64) } },
        lastSuccessfulFetchAt: new Date().toISOString(),
      },
    });

    await service.forcePoll();

    assert.equal(service.getAlerts().length, 0);
    assert.equal(writes.at(-1).seenGuidsVersion, 2);
  });

  it('keeps the v1 cutoff across failed and partial polls and restarts until every feed succeeds', async () => {
    const item = { ...makeItem('still-in-feed', { matching: true }), pubDate: new Date(Date.now() - 60_000).toISOString() };
    const saved = { seenGuidsVersion: 1, seenGuids: {}, lastSuccessfulFetchAt: new Date().toISOString() };
    const poll = async (state, items, enabled, failed) => {
      const fixture = makeService({ items: { items, enabled, succeeded: enabled - failed, failed, failures: [] }, saved: state });
      await fixture.service.forcePoll();
      assert.equal(fixture.service.getAlerts().length, 0);
      // A poll with no feeds writes nothing, leaving the state on disk as it was.
      return fixture.writes.at(-1) ?? state;
    };

    let state = await poll(saved, [], 0, 0);
    assert.equal(state, saved);
    for (const [enabled, failed] of [[2, 2], [2, 1]]) {
      state = await poll(state, [], enabled, failed);
      assert.equal(state.legacyCutoff, Date.parse(saved.lastSuccessfulFetchAt));
    }
    state = await poll(state, [item], 2, 0);
    assert.equal(state.legacyCutoff, undefined);
  });

  it('evicts the oldest entries FIFO beyond the count cap', async () => {
    const countItems = Array.from({ length: MAX_SEEN_GUIDS + 25 }, (_, i) =>
      makeItem(`count-${i}`, { source: null, matching: i === MAX_SEEN_GUIDS + 24 }));
    const fixture = makeService({ items: countItems });
    await fixture.service.forcePoll();
    const state = fixture.writes.at(-1);
    assert.equal(fixture.service.getStatus().seenItems, MAX_SEEN_GUIDS);
    assert.equal(Object.keys(state.seenGuids).length, MAX_SEEN_GUIDS);
    assert.equal(Object.hasOwn(state.seenGuids, 'count-0'), false);
    assert.equal(Object.hasOwn(state.seenGuids, `count-${MAX_SEEN_GUIDS + 24}`), true);
  });
});
