// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const registerSentinelRoutes = require('../src/routes/sentinel-routes');
const { createSentinelService } = require('../src/sentinel/sentinel-service');

/** Registers the sentinel routes against a fake service and returns the dismiss-all handler. */
const setup = () => {
  /** @type {Record<string, Function>} */
  const posts = {};
  /** @type {unknown[]} */
  const calls = [];
  const sentinelService = {
    getStatus: () => ({}), getAlerts: () => [], forcePoll: async () => {}, dismissAlert: () => false, clearAlerts: () => 0, applyConfig: () => {},
    dismissAllAlerts: (ids) => { calls.push(ids); return 2; },
  };
  registerSentinelRoutes(
    { get() {}, post: (p, fn) => { posts[p] = fn; }, put() {}, patch() {}, delete() {} },
    { sentinelService, getSentinelConfig: () => ({}), updateSentinelConfig: () => ({}) },
  );
  return { handler: posts['/api/sentinel/dismiss-all'], calls };
};

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

describe('POST /api/sentinel/dismiss-all', () => {
  it('dismisses only the alert ids the caller sends', () => {
    const { handler, calls } = setup();
    const res = response();
    handler({ body: { ids: ['a', 'b'] } }, res);
    assert.deepEqual(calls, [['a', 'b']]);
    assert.deepEqual(res.body, { success: true, dismissed: 2 });
  });

  it('dismisses every pending alert when no ids are sent', () => {
    const { handler, calls } = setup();
    const res = response();
    handler({ body: {} }, res);
    assert.deepEqual(calls, [undefined]);
    assert.equal(res.statusCode, 200);
  });

  it('refuses a malformed ids value instead of dismissing everything', () => {
    const { handler, calls } = setup();
    const res = response();
    handler({ body: { ids: 'a' } }, res);
    assert.deepEqual(calls, []);
    assert.equal(res.statusCode, 400);
  });

  it('refuses an unknown scope or combined ids and scope with HTTP 400', () => {
    const { handler, calls } = setup();

    const badScope = response();
    handler({ body: { scope: 'unknown-scope' } }, badScope);
    assert.equal(badScope.statusCode, 400);

    const combined = response();
    handler({ body: { ids: ['a'], scope: 'active-banner' } }, combined);
    assert.equal(combined.statusCode, 400);
    assert.deepEqual(calls, []);
  });

  it('dismisses only active critical and warning alerts within the 48h window for scope active-banner', () => {
    const now = Date.now();
    const recent = new Date(now - 60_000).toISOString();
    const expired = new Date(now - 72 * 60 * 60 * 1000).toISOString();
    const sentinelService = createSentinelService(
      { to: () => ({ emit: () => {} }) },
      {
        readJSON: (file) => (path.basename(file) === 'sentinel-state.json'
          ? {
            alerts: [
              { id: 'c1', severity: 'critical', detectedAt: recent, dismissed: false },
              { id: 'w1', severity: 'warning', detectedAt: recent, dismissed: false },
              { id: 'i1', severity: 'info', detectedAt: recent, dismissed: false },
              { id: 'old-c', severity: 'critical', detectedAt: expired, dismissed: false },
            ],
          }
          : null),
        writeJSON: () => {},
        DATA_DIR: path.join(os.tmpdir(), `cm-sentinel-dismiss-scope-${process.pid}`),
        getSentinelConfig: () => ({ enabled: false, feeds: [], keywords: { critical: [], warning: [], info: [] } }),
        fetchAllFeeds: async () => [],
      },
    );

    /** @type {Record<string, Function>} */
    const posts = {};
    registerSentinelRoutes(
      { get() {}, post: (p, fn) => { posts[p] = fn; }, put() {}, patch() {}, delete() {} },
      { sentinelService, getSentinelConfig: () => ({}), updateSentinelConfig: () => ({}) },
    );

    const res = response();
    posts['/api/sentinel/dismiss-all']({ body: { scope: 'active-banner' } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, dismissed: 2 });

    const remainingUndismissed = sentinelService.getAlerts({ dismissed: false }).map((a) => a.id).sort();
    assert.deepEqual(remainingUndismissed, ['i1', 'old-c']);
    assert.equal(sentinelService.getStatus().criticalAlerts, 0);
    assert.equal(sentinelService.getStatus().warningAlerts, 0);
  });
});

describe('DELETE /api/sentinel/alerts confirmation fence', () => {
  it('rejects a changed revision/count or id cohort before clearing; preserves explicit legacy calls', () => {
    /** @type {Record<string, Function>} */
    const deletes = {};
    let clears = 0;
    let status = { totalAlerts: 2, undismissedAlerts: 1, alertRevision: 8, alertEpoch: 'epoch-a' };
    const sentinelService = {
      getStatus: () => status, getAlerts: () => [{ id: 'a' }, { id: 'b' }],
      forcePoll: async () => {}, dismissAlert: () => false, clearAlerts: () => { clears++; },
      applyConfig: () => {}, dismissAllAlerts: () => 0,
    };
    registerSentinelRoutes(
      { get() {}, post() {}, put() {}, patch() {}, delete: (p, fn) => { deletes[p] = fn; } },
      { sentinelService, getSentinelConfig: () => ({}), updateSentinelConfig: () => ({}) },
    );
    const handler = deletes['/api/sentinel/alerts'];
    const confirmed = { expectedTotal: 2, expectedUndismissed: 1, expectedRevision: 7, expectedEpoch: 'epoch-a' };
    const staleRevision = response();
    handler({ body: confirmed }, staleRevision);
    assert.equal(staleRevision.statusCode, 409);
    assert.equal(clears, 0);
    const staleIds = response();
    handler({ body: { expectedTotal: 2, expectedUndismissed: 1, expectedIds: ['a', 'old'] } }, staleIds);
    assert.equal(staleIds.statusCode, 409);
    assert.equal(clears, 0);
    const staleCount = response();
    status = { ...status, totalAlerts: 3 };
    handler({ body: { ...confirmed, expectedRevision: 8 } }, staleCount);
    assert.equal(staleCount.statusCode, 409);
    assert.equal(clears, 0);
    const malformed = response();
    handler({ body: { expectedTotal: 3, expectedUndismissed: 1 } }, malformed);
    assert.equal(malformed.statusCode, 400);
    assert.equal(clears, 0);
    const exact = response();
    status = { ...status, totalAlerts: 2 };
    handler({ body: { ...confirmed, expectedRevision: 8 } }, exact);
    assert.equal(exact.statusCode, 200);
    assert.equal(clears, 1);
    const exactIds = response();
    handler({ body: { expectedTotal: 2, expectedUndismissed: 1, expectedIds: ['b', 'a'] } }, exactIds);
    assert.equal(exactIds.statusCode, 200);
    assert.equal(clears, 2);
    const legacy = response();
    handler({}, legacy);
    assert.equal(legacy.statusCode, 200);
    assert.equal(clears, 3);
  });
});

it('does not accept a previous process epoch even when revision and counts restart identically', () => {
  const makeService = (id) => createSentinelService(
    { to: () => ({ emit: () => {} }) },
    {
      readJSON: (file) => path.basename(file) === 'sentinel-state.json'
        ? { alerts: [{ id, severity: 'critical', detectedAt: new Date().toISOString(), dismissed: false }] }
        : null,
      writeJSON: () => {},
      DATA_DIR: path.join(os.tmpdir(), `cm-sentinel-clear-epoch-${process.pid}`),
      getSentinelConfig: () => ({ enabled: false, feeds: [], keywords: { critical: [], warning: [], info: [] } }),
      fetchAllFeeds: async () => [],
    },
  );
  const oldService = makeService('old-cohort');
  const restarted = makeService('new-cohort');
  const oldStatus = oldService.getStatus();
  const currentStatus = restarted.getStatus();
  assert.equal(oldStatus.alertRevision, 1);
  assert.equal(currentStatus.alertRevision, oldStatus.alertRevision);
  assert.equal(currentStatus.totalAlerts, oldStatus.totalAlerts);
  assert.equal(currentStatus.undismissedAlerts, oldStatus.undismissedAlerts);
  assert.notEqual(currentStatus.alertEpoch, oldStatus.alertEpoch);

  /** @type {Record<string, Function>} */
  const routes = {};
  registerSentinelRoutes(
    { get: (p, fn) => { routes['GET ' + p] = fn; }, post() {}, put() {}, patch() {}, delete: (p, fn) => { routes['DELETE ' + p] = fn; } },
    { sentinelService: restarted, getSentinelConfig: () => ({}), updateSentinelConfig: () => ({}) },
  );
  const page = response();
  routes['GET /api/sentinel/alerts']({ query: { limit: '1' } }, page);
  assert.equal(page.body.alertEpoch, currentStatus.alertEpoch);
  assert.equal(page.body.alertRevision, currentStatus.alertRevision);
  const status = response();
  routes['GET /api/sentinel/status']({}, status);
  assert.equal(status.body.alertEpoch, page.body.alertEpoch);

  const stale = response();
  routes['DELETE /api/sentinel/alerts']({ body: {
    expectedTotal: oldStatus.totalAlerts, expectedUndismissed: oldStatus.undismissedAlerts,
    expectedRevision: oldStatus.alertRevision, expectedEpoch: oldStatus.alertEpoch,
  } }, stale);
  assert.equal(stale.statusCode, 409);
  assert.deepEqual(restarted.getAlerts().map(alert => alert.id), ['new-cohort']);
  const missingEpoch = response();
  routes['DELETE /api/sentinel/alerts']({ body: {
    expectedTotal: currentStatus.totalAlerts, expectedUndismissed: currentStatus.undismissedAlerts,
    expectedRevision: currentStatus.alertRevision,
  } }, missingEpoch);
  assert.equal(missingEpoch.statusCode, 400);
  assert.deepEqual(restarted.getAlerts().map(alert => alert.id), ['new-cohort']);

  const approved = response();
  routes['DELETE /api/sentinel/alerts']({ body: {
    expectedTotal: currentStatus.totalAlerts, expectedUndismissed: currentStatus.undismissedAlerts,
    expectedRevision: currentStatus.alertRevision, expectedEpoch: currentStatus.alertEpoch,
  } }, approved);
  assert.equal(approved.statusCode, 200);
  assert.equal(restarted.getAlerts().length, 0);
});
