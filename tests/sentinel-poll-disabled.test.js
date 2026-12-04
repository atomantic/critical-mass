// @ts-check
/**
 * POST /api/sentinel/poll must refuse while Sentinel is disabled instead of
 * answering success after fetching nothing (issue #2494).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const registerSentinelRoutes = require('../src/routes/sentinel-routes');

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => { handlers[`${method} ${route}`] = handler; };
  return { handlers, get: register('GET'), put: register('PUT'), post: register('POST'), delete: register('DELETE') };
};

const createRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});

const setup = (enabled) => {
  let forcePolls = 0;
  const app = createFakeApp();
  registerSentinelRoutes(app, {
    sentinelService: {
      getStatus: () => ({ running: false, feedState: 'ok' }),
      applyConfig: () => {},
      forcePoll: async () => { forcePolls++; },
    },
    getSentinelConfig: () => ({ enabled, feeds: [] }),
    updateSentinelConfig: () => {},
  });
  return { app, getForcePolls: () => forcePolls };
};

describe('POST /api/sentinel/poll honours the disabled state (issue #2494)', () => {
  it('returns 409 "Sentinel is disabled" and does not poll while disabled', async () => {
    const { app, getForcePolls } = setup(false);
    const res = createRes();
    await app.handlers['POST /api/sentinel/poll']({ body: {} }, res);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.body, { success: false, error: 'Sentinel is disabled' });
    assert.equal(getForcePolls(), 0);
  });

  it('polls normally when enabled', async () => {
    const { app, getForcePolls } = setup(true);
    const res = createRes();
    await app.handlers['POST /api/sentinel/poll']({ body: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(getForcePolls(), 1);
  });
});
