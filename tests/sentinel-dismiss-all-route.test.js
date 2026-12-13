// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const registerSentinelRoutes = require('../src/routes/sentinel-routes');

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
});
