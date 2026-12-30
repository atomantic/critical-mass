// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const { createSentinelService } = require('../../../src/sentinel/sentinel-service');

/**
 * Seed alerts via persisted state so getAlerts is exercised without polling.
 * Insertion order here is deliberately not publication order.
 */
const makeServiceWithAlerts = (seedAlerts) => {
  const io = { to: () => ({ emit: () => {} }) };
  const dir = path.join(os.tmpdir(), `cm-sentinel-order-${process.pid}`);
  const service = createSentinelService(io, {
    readJSON: (file) => (path.basename(file) === 'sentinel-state.json' ? { alerts: seedAlerts } : null),
    writeJSON: () => {},
    DATA_DIR: dir,
    getSentinelConfig: () => ({
      enabled: false,
      pollIntervalMs: 60_000,
      feeds: [],
      keywords: { critical: [], warning: [], info: [] },
      aiClassification: { enabled: false },
    }),
    fetchAllFeeds: async () => [],
  });
  return service;
};

describe('Sentinel getAlerts ordering', () => {
  it('returns alerts newest-first by publishedAt despite out-of-order insertion', () => {
    const service = makeServiceWithAlerts([
      {
        id: 'oldest',
        severity: 'info',
        publishedAt: '2026-08-12T14:04:06Z',
        detectedAt: '2026-09-14T10:00:00Z',
      },
      {
        id: 'newest',
        severity: 'warning',
        publishedAt: '2026-09-14T18:50:32Z',
        detectedAt: '2026-09-14T19:00:00Z',
      },
      {
        id: 'mid',
        severity: 'critical',
        publishedAt: '2026-08-26T13:35:50Z',
        detectedAt: '2026-09-14T11:00:00Z',
      },
      {
        id: 'missing-pub',
        severity: 'info',
        // no publishedAt — falls back to detectedAt (older than newest)
        detectedAt: '2026-09-01T12:00:00Z',
      },
      {
        id: 'bad-pub',
        severity: 'warning',
        publishedAt: 'not-a-date',
        detectedAt: 'also-bad',
      },
    ]);

    const ids = service.getAlerts().map((a) => a.id);
    assert.deepEqual(ids, ['newest', 'missing-pub', 'mid', 'oldest', 'bad-pub']);

    // Adjacent pairs must be non-increasing by publishedAt||detectedAt
    const alerts = service.getAlerts();
    for (let i = 0; i < alerts.length - 1; i++) {
      const a = alerts[i];
      const b = alerts[i + 1];
      const aMs = new Date(a.publishedAt || a.detectedAt).getTime();
      const bMs = new Date(b.publishedAt || b.detectedAt).getTime();
      const aKey = Number.isFinite(aMs) ? aMs : Number.NEGATIVE_INFINITY;
      const bKey = Number.isFinite(bMs) ? bMs : Number.NEGATIVE_INFINITY;
      assert.ok(aKey >= bKey, `expected ${a.id} (>=${aKey}) before ${b.id} (${bKey})`);
    }
  });

  it('preserves newest-first order when filtering by severity', () => {
    const service = makeServiceWithAlerts([
      {
        id: 'crit-old',
        severity: 'critical',
        publishedAt: '2026-08-01T00:00:00Z',
        detectedAt: '2026-09-01T00:00:00Z',
      },
      {
        id: 'warn',
        severity: 'warning',
        publishedAt: '2026-09-10T00:00:00Z',
        detectedAt: '2026-09-10T01:00:00Z',
      },
      {
        id: 'crit-new',
        severity: 'critical',
        publishedAt: '2026-09-14T00:00:00Z',
        detectedAt: '2026-09-14T01:00:00Z',
      },
      {
        id: 'crit-bad-date',
        severity: 'critical',
        publishedAt: 'garbage',
        detectedAt: null,
      },
    ]);

    const critical = service.getAlerts({ severity: 'critical' });
    assert.deepEqual(critical.map((a) => a.id), ['crit-new', 'crit-old', 'crit-bad-date']);
    assert.ok(critical.every((a) => a.severity === 'critical'));
  });

  it('filters by activeOnly (48-hour window and undismissed), dismissed, and severities while preserving recency order', () => {
    const now = Date.now();
    const recent = (offsetMs) => new Date(now - offsetMs).toISOString();
    const stale = new Date(now - 72 * 60 * 60 * 1000).toISOString();
    const service = makeServiceWithAlerts([
      {
        id: 'active-warn',
        severity: 'warning',
        dismissed: false,
        publishedAt: recent(10_000),
        detectedAt: recent(10_000),
      },
      {
        id: 'active-crit',
        severity: 'critical',
        dismissed: false,
        publishedAt: recent(20_000),
        detectedAt: recent(20_000),
      },
      {
        id: 'active-info',
        severity: 'info',
        dismissed: false,
        publishedAt: recent(5_000),
        detectedAt: recent(5_000),
      },
      {
        id: 'dismissed-crit',
        severity: 'critical',
        dismissed: true,
        publishedAt: recent(1_000),
        detectedAt: recent(1_000),
      },
      {
        id: 'stale-crit',
        severity: 'critical',
        dismissed: false,
        publishedAt: stale,
        detectedAt: stale,
      },
    ]);

    // Unfiltered returns all 5 alerts newest-first.
    assert.deepEqual(
      service.getAlerts().map((a) => a.id),
      ['dismissed-crit', 'active-info', 'active-warn', 'active-crit', 'stale-crit'],
    );

    // activeOnly + severities=critical,warning matches only active critical & warning alerts.
    assert.deepEqual(
      service.getAlerts({ activeOnly: true, severities: ['critical', 'warning'] }).map((a) => a.id),
      ['active-warn', 'active-crit'],
    );

    // activeOnly alone returns all active undismissed alerts within 48 hours.
    assert.deepEqual(
      service.getAlerts({ activeOnly: true }).map((a) => a.id),
      ['active-info', 'active-warn', 'active-crit'],
    );

    // dismissed=false excludes dismissed alerts regardless of age.
    assert.deepEqual(
      service.getAlerts({ dismissed: false }).map((a) => a.id),
      ['active-info', 'active-warn', 'active-crit', 'stale-crit'],
    );

    // dismissed=true returns only dismissed alerts.
    assert.deepEqual(
      service.getAlerts({ dismissed: true }).map((a) => a.id),
      ['dismissed-crit'],
    );
  });

  it('reports the earliest banner expiry even when older critical is beyond the first page', () => {
    const now = Date.now();
    const old = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date(now - 5_000).toISOString();
    const service = makeServiceWithAlerts([
      ...Array.from({ length: 50 }, (_, i) => ({ id: `w-${i}`, severity: 'warning', detectedAt: recent, publishedAt: recent, dismissed: false })),
      { id: 'old-critical', severity: 'critical', detectedAt: old, publishedAt: old, dismissed: false },
      { id: 'older-info', severity: 'info', detectedAt: new Date(now - 36 * 60 * 60 * 1000).toISOString(), dismissed: false },
    ]);
    assert.equal(service.getStatus().nextBannerExpiryAt, Date.parse(old) + 48 * 60 * 60 * 1000 + 1);
  });

  it('reports undismissedAlerts in status separately from activeAlerts and avoids re-parsing dates across repeated getAlerts calls', () => {
    const now = Date.now();
    const recent = new Date(now - 5_000).toISOString();
    const stale = new Date(now - 72 * 60 * 60 * 1000).toISOString();
    let publishedReads = 0;
    const makeTrackedAlert = (id, severity, detectedAt, dismissed) => {
      const entry = { id, severity, detectedAt, dismissed };
      Object.defineProperty(entry, 'publishedAt', {
        enumerable: true,
        get() {
          publishedReads++;
          return detectedAt;
        },
      });
      return entry;
    };

    const service = makeServiceWithAlerts([
      makeTrackedAlert('a1', 'critical', recent, false),
      makeTrackedAlert('a2', 'warning', stale, false),
      makeTrackedAlert('a3', 'info', recent, true),
    ]);

    const status = service.getStatus();
    assert.equal(status.totalAlerts, 3);
    assert.equal(status.activeAlerts, 1);
    assert.equal(status.undismissedAlerts, 2);
    assert.equal(status.nextBannerExpiryAt, Date.parse(recent) + 48 * 60 * 60 * 1000 + 1);

    // First call parses timestamps once to build the cached sorted list.
    assert.deepEqual(service.getAlerts().map((a) => a.id), ['a1', 'a3', 'a2']);
    const readsAfterFirst = publishedReads;
    assert.ok(readsAfterFirst > 0);

    // Subsequent paged/filtered reads reuse the cached order without re-parsing timestamps.
    assert.deepEqual(service.getAlerts().map((a) => a.id), ['a1', 'a3', 'a2']);
    assert.deepEqual(service.getAlerts({ severity: 'critical' }).map((a) => a.id), ['a1']);
    assert.equal(publishedReads, readsAfterFirst);
  });
});
