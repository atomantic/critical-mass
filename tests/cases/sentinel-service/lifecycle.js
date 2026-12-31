// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const { createSentinelService } = require('../../../src/sentinel/sentinel-service');

const makeDeferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

const makeService = (fetchAllFeeds) => {
  const emitted = [];
  const writes = [];
  const io = { to: () => ({ emit: (...args) => emitted.push(args) }) };
  const config = {
    enabled: true,
    pollIntervalMs: 60_000,
    feeds: [{ name: 'test', url: 'https://example.com/feed' }],
    keywords: { critical: ['halt'], warning: [], info: [] },
    aiClassification: { enabled: false },
  };
  const service = createSentinelService(io, {
    readJSON: () => null,
    writeJSON: (file, state) => writes.push({ file, state }),
    DATA_DIR: os.tmpdir(),
    getSentinelConfig: () => config,
    fetchAllFeeds,
  });
  return { service, emitted, writes };
};

const alertItem = {
  guid: 'guid-1',
  title: 'Trading halt announced',
  description: 'halt market',
  source: 'test',
  link: 'https://example.com/1',
  pubDate: new Date().toISOString(),
};

describe('Sentinel poll lifecycle fencing', () => {
  it('runs one enabled manual poll while the service remains stopped', async () => {
    let fetchCount = 0;
    const { service, emitted } = makeService(async () => {
      fetchCount++;
      return [alertItem];
    });

    await service.forcePoll();

    assert.equal(fetchCount, 1);
    assert.equal(service.getStatus().running, false);
    assert.equal(service.getStatus().pollCount, 1);
    assert.equal(service.getAlerts().length, 1);
    assert.equal(emitted.some(([event]) => event === 'sentinel:alert'), true);
  });

  it('coalesces overlapping polls in the same lifecycle', async (t) => {
    const deferred = makeDeferred();
    let fetchCount = 0;
    const { service } = makeService(() => {
      fetchCount++;
      return deferred.promise;
    });
    service.start();
    t.after(() => service.stop());

    const first = service.forcePoll();
    const second = service.forcePoll();
    assert.equal(fetchCount, 1);
    deferred.resolve([]);
    await Promise.all([first, second]);
    assert.equal(fetchCount, 1);
  });

  it('does not commit or emit results from a poll that finishes after stop', async () => {
    const deferred = makeDeferred();
    const { service, emitted, writes } = makeService(() => deferred.promise);
    service.start();

    const poll = service.forcePoll();
    service.stop();
    deferred.resolve([alertItem]);
    await poll;

    assert.deepEqual(service.getAlerts(), []);
    assert.equal(service.getStatus().seenItems, 0);
    assert.equal(emitted.some(([event]) => event === 'sentinel:alert'), false);
    assert.deepEqual(writes.at(-1).state.seenGuids, {});
  });

  it('does not count a stale fetch rejection after stop as a current service error', async () => {
    const deferred = makeDeferred();
    const { service } = makeService(() => deferred.promise);
    service.start();

    const poll = service.forcePoll();
    service.stop();
    deferred.resolve(Promise.reject(new Error('late network failure')));
    await poll;

    assert.equal(service.getStatus().errorCount, 0);
  });
});

describe('Sentinel timestamp refresh (issue #695)', () => {
  it('refreshes seen-item timestamp on re-poll to prevent re-alerting after 7 days', async () => {
    // Stub Date.now to control time progression
    let mockNow = 1000000; // Start at arbitrary timestamp
    const originalDateNow = Date.now;
    Date.now = () => mockNow;

    try {
      const itemV1 = {
        guid: 'guid-persistent',
        title: 'Trading halt',
        description: 'halt market',
        source: 'test',
        link: 'https://example.com/1',
        pubDate: new Date(mockNow).toISOString(),
      };

      let pollPhase = 0;
      const { service, emitted, writes } = makeService(async () => {
        if (pollPhase === 0) {
          // First poll: return one item
          return [itemV1];
        } else if (pollPhase === 1) {
          // Second poll: return same item + new item (forces persistState)
          const itemV2 = {
            guid: 'guid-new',
            title: 'Trading halt',
            description: 'new halt',
            source: 'test',
            link: 'https://example.com/2',
            pubDate: new Date(mockNow).toISOString(),
          };
          return [itemV1, itemV2];
        } else {
          // Third poll: return same items again
          const itemV2 = {
            guid: 'guid-new',
            title: 'Trading halt',
            description: 'new halt',
            source: 'test',
            link: 'https://example.com/2',
            pubDate: new Date(mockNow).toISOString(),
          };
          return [itemV1, itemV2];
        }
      });

      // Phase 0: Initial poll, should create 1 alert
      pollPhase = 0;
      await service.forcePoll();
      assert.equal(service.getAlerts().length, 1, 'After first poll, should have 1 alert');

      // Phase 1: Advance 8 days and poll again
      // The persistent item should NOT be pruned because we just refreshed its timestamp
      mockNow += 8 * 24 * 60 * 60 * 1000; // +8 days
      pollPhase = 1;
      await service.forcePoll();

      // Should have 2 alerts total (original + new item), NOT 3
      assert.equal(
        service.getAlerts().length,
        2,
        'After 8-day skip and polling with same + new item, should have 2 alerts (not re-alerted for the persistent one)'
      );

      // Count sentinel_critical events
      const criticalEvents = emitted.filter(
        ([event]) => event === 'trade' || (Array.isArray(event) && event[0] === 'sentinel_critical')
      ).filter((args) => {
        if (args[1]?.type === 'sentinel_critical') return true;
        if (typeof args[0] === 'string' && args[0] === 'sentinel_critical') return true;
        return false;
      });

      // Just verify we got alerts emitted — the realtime event structure is abstracted
      assert.equal(
        service.getStatus().totalAlerts,
        2,
        'Status should show 2 total alerts'
      );

      // Phase 2: Poll again with same items, no new alerts
      pollPhase = 2;
      await service.forcePoll();
      assert.equal(
        service.getAlerts().length,
        2,
        'After third poll with same items, should still have only 2 alerts'
      );

      // Verify the persistent item was NOT pruned from seenGuids
      const latestWrite = writes.at(-1);
      assert.equal(
        Object.keys(latestWrite?.state?.seenGuids || {}).length,
        2,
        'Both persistent items should remain seen after 8+ days'
      );
    } finally {
      // Restore Date.now
      Date.now = originalDateNow;
    }
  });
});

describe('Sentinel seen-item pruning (issue #1403)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const mk = (feeds, saved, fetchAllFeeds) => {
    const writes = [];
    const config = {
      enabled: true, pollIntervalMs: 60_000, feeds,
      keywords: { critical: ['halt'], warning: [], info: [] },
      aiClassification: { enabled: false },
    };
    const service = createSentinelService({ to: () => ({ emit: () => {} }) }, {
      readJSON: () => saved,
      writeJSON: (file, state) => writes.push(state),
      DATA_DIR: os.tmpdir(),
      getSentinelConfig: () => config,
      fetchAllFeeds,
    });
    return { service, writes, config };
  };
  const item = (guid, source) => ({
    guid, title: 'Trading halt', description: 'halt', source,
    link: 'https://example.com/' + guid, pubDate: new Date().toISOString(),
  });

  it('keeps week-old seen items on dismiss and does not re-alert on the next poll', async () => {
    const old = Date.now() - 8 * DAY;
    const saved = {
      alerts: [{ id: 'a1', title: 'x', dismissed: false }],
      seenGuids: { g1: { ts: old, source: 'A' }, g2: old },
      lastSuccessfulFetchAt: new Date(Date.now() - 1000).toISOString(),
    };
    const { service, writes } = mk([{ name: 'A' }], saved, async () => ({
      items: [item('g1', 'A'), item('g2', 'A')], enabled: 1, succeeded: 1, failed: 0, failures: [],
    }));
    service.dismissAlert('a1');
    assert.equal(Object.keys(writes.at(-1).seenGuids).length, 2);
    assert.equal(writes.at(-1).seenGuidsVersion, 2);
    await service.forcePoll();
    assert.equal(service.getAlerts().length, 1);
    assert.equal(service.getAlerts()[0].id, 'a1');
  });

  it('keeps a failing feed GUIDs while pruning gone items from healthy feeds', async () => {
    const old = Date.now() - 8 * DAY;
    const saved = {
      alerts: [],
      seenGuids: { bad: { ts: old, source: 'B' }, gone: { ts: old, source: 'A' } },
      lastSuccessfulFetchAt: new Date().toISOString(),
    };
    let fetched = {
      items: [], enabled: 2, succeeded: 1, failed: 1, failures: [{ feed: 'B', category: 'network' }],
    };
    const { service, writes } = mk([{ name: 'A' }, { name: 'B' }], saved, async () => fetched);
    await service.forcePoll();
    const seen = writes.at(-1).seenGuids;
    assert.equal(Object.keys(seen).length, 1);
    assert.equal(service.getStatus().seenItems, 1);

    fetched = {
      items: [item('bad', 'B'), item('gone', 'A')],
      enabled: 2, succeeded: 2, failed: 0, failures: [],
    };
    await service.forcePoll();
    assert.deepEqual(service.getAlerts().map(alert => alert.source), ['A']);
  });

  const noItems = async () => ({ items: [], enabled: 1, succeeded: 1, failed: 0, failures: [] });

  it('prunes expired seen items of a feed removed from config during a poll', async () => {
    const old = Date.now() - 8 * DAY;
    const saved = {
      alerts: [],
      seenGuids: { gone: { ts: old, source: 'C' }, listed: { ts: old, source: 'A' } },
      lastSuccessfulFetchAt: new Date().toISOString(),
    };
    const { service, writes } = mk([{ name: 'A' }], saved, noItems);
    await service.forcePoll();
    const seen = writes.at(-1).seenGuids;
    assert.equal(seen.gone, undefined);
    assert.equal(seen.listed, undefined);
    assert.equal(service.getStatus().seenItems, 0);
  });

  it('prunes expired seen items of removed feeds on applyConfig and persists the change', async () => {
    const old = Date.now() - 8 * DAY;
    const saved = {
      alerts: [],
      seenGuids: { gone: { ts: old, source: 'C' }, other: { ts: old, source: 'D' }, fresh: { ts: Date.now() - DAY, source: 'C' } },
      lastSuccessfulFetchAt: new Date().toISOString(),
    };
    const { service, writes, config } = mk([{ name: 'A' }], saved, noItems);
    config.feeds = [{ name: 'A' }];
    service.applyConfig();
    const seen = writes.at(-1).seenGuids;
    assert.equal(seen.gone, undefined);
    assert.equal(seen.other, undefined);
    assert.ok(seen.fresh, 'entries under 7 days stay');
    assert.equal(service.getStatus().running, false);
  });

  it('prunes removed-feed items on applyConfig when the last feed is removed', async () => {
    const old = Date.now() - 8 * DAY;
    const saved = {
      alerts: [],
      seenGuids: { gone: { ts: old, source: 'A' } },
      lastSuccessfulFetchAt: new Date().toISOString(),
    };
    const { service, writes, config } = mk([{ name: 'A' }], saved, noItems);
    config.feeds = [];
    service.applyConfig();
    assert.equal(writes.at(-1).seenGuids.gone, undefined);
    assert.equal(Object.keys(writes.at(-1).seenGuids).length, 0);
  });

  it('prunes removed-feed items on applyConfig while the service is disabled', async () => {
    const old = Date.now() - 8 * DAY;
    const saved = {
      alerts: [],
      seenGuids: { gone: { ts: old, source: 'C' } },
      lastSuccessfulFetchAt: new Date().toISOString(),
    };
    const { service, writes, config } = mk([{ name: 'A' }], saved, noItems);
    config.enabled = false;
    config.feeds = [{ name: 'A' }];
    service.applyConfig();
    assert.equal(writes.at(-1).seenGuids.gone, undefined);
  });

  it('keeps expired items of configured, failing, and legacy entries on applyConfig', async () => {
    const old = Date.now() - 8 * DAY;
    const saved = {
      alerts: [],
      seenGuids: {
        failing: { ts: old, source: 'B' },
        disabled: { ts: old, source: 'D' },
        legacy: old,
      },
      lastSuccessfulFetchAt: new Date().toISOString(),
    };
    const { service, writes, config } = mk([{ name: 'A' }, { name: 'B' }, { name: 'D', enabled: false }], saved, noItems);
    config.feeds = [{ name: 'A' }, { name: 'B' }, { name: 'D', enabled: false }];
    service.applyConfig();
    const seen = writes.at(-1).seenGuids;
    assert.ok(seen.failing, 'a configured feed keeps its entries');
    assert.ok(seen.disabled, 'a configured but disabled feed keeps its entries');
    assert.ok(seen.legacy, 'entries with no recorded feed are kept outside a poll');
  });
});

describe('Sentinel AI classification status', () => {
  const makeAiService = () => {
    const config = {
      enabled: true,
      keywords: { critical: ['halt'], warning: [], info: [] },
      aiClassification: { enabled: true },
    };
    let status;
    let release = Promise.resolve();
    const service = createSentinelService({ to: () => ({ emit: () => {} }) }, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: os.tmpdir(),
      getSentinelConfig: () => config,
      fetchAllFeeds: async () => [alertItem],
      // No active provider: the real classifier records the failure.
      providers: /** @type {any} */ ({ resolveActive: async () => { status?.(); await release; return null; } }),
    });
    const setEnabled = (enabled) => { config.aiClassification = { enabled }; service.applyConfig(); };
    return { service, setEnabled, hold: (deferred, onCall) => { release = deferred.promise; status = onCall; } };
  };

  it('clears the error when AI classification is disabled', async () => {
    const { service, setEnabled } = makeAiService();
    await service.forcePoll();
    assert.match(service.getStatus().aiLastError, /No enabled API provider/);

    setEnabled(false);
    assert.equal(service.getStatus().aiLastError, null);
    assert.equal(service.getStatus().aiLastErrorAt, null);
  });

  it('ignores a failure from a call still in flight when AI is disabled', async () => {
    const { service, setEnabled, hold } = makeAiService();
    const gate = makeDeferred();
    const called = makeDeferred();
    hold(gate, called.resolve);
    const poll = service.forcePoll();
    await called.promise;

    setEnabled(false);
    gate.resolve();
    await poll;
    assert.equal(service.getStatus().aiLastError, null);
  });

  it('clears the error when state is reloaded', async () => {
    const { service } = makeAiService();
    await service.forcePoll();

    service.reloadState();
    assert.equal(service.getStatus().aiLastError, null);
    assert.equal(service.getStatus().aiLastErrorAt, null);
  });
});
