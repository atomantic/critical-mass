// @ts-check
/**
 * Regression tests for issue #3430 — UpDown Start and Stop answer the refusals the
 * service defines (busy switch, newer-build state) instead of a generic 500 or a false success.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { registerFeatureRoutes } = require('../../../src/updown');

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => {
    handlers[`${method} ${route}`] = handler;
  };
  return {
    handlers,
    get: register('GET'),
    put: register('PUT'),
    patch: register('PATCH'),
    post: register('POST'),
    delete: register('DELETE'),
  };
};

const createResponse = () => {
  const res = {
    statusCode: 200,
    body: /** @type {any} */ (null),
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return res;
};

const coded = (message, code) => Object.assign(new Error(message), { code });

/** @param {Record<string, unknown>} overrides */
const registerWith = (overrides) => {
  const app = createFakeApp();
  registerFeatureRoutes(app, {
    updownService: {
      getTradeContext: () => ({}),
      isSwitching: () => false,
      start: async () => {},
      stop: async () => {},
      ...overrides,
    },
    candleCache: { getAllCandles: () => [] },
    readJSON: (_filepath, def) => def,
    DATA_DIR: '/nonexistent',
    writeJSON: () => {},
  });
  return app;
};

describe('UpDown start and stop during a price source switch (#3430)', () => {
  it('POST /api/updown/start answers 409 with the service message and code while a switch runs', async () => {
    const message = 'A price source switch is running; it restarts UpDown when it finishes';
    const app = registerWith({ start: async () => { throw coded(message, 'UPDOWN_SWITCH_BUSY'); } });
    const res = createResponse();
    /** @type {unknown[]} */
    const forwarded = [];
    await app.handlers['POST /api/updown/start']({ body: {}, params: {}, query: {} }, res, (/** @type {unknown} */ err) => forwarded.push(err));

    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.body, { success: false, error: message, code: 'UPDOWN_SWITCH_BUSY' });
    assert.equal(forwarded.length, 0);
  });

  it('POST /api/updown/start rethrows a newer-build state error to the shared error handler', async () => {
    const error = new Error('UpDown state was written by a newer build');
    const app = registerWith({ start: async () => { throw error; } });
    const res = createResponse();
    // Express 5 passes a rejected async handler to the error middleware, so the route must reject.
    await assert.rejects(app.handlers['POST /api/updown/start']({ body: {}, params: {}, query: {} }, res, () => {}), error);
    assert.equal(res.body, null, 'route must not write its own response');
  });

  it('POST /api/updown/stop answers 409 with UPDOWN_SWITCH_BUSY and does not stop while a switch runs', async () => {
    let stopped = false;
    const app = registerWith({ isSwitching: () => true, stop: async () => { stopped = true; } });
    const res = createResponse();
    await app.handlers['POST /api/updown/stop']({ body: {}, params: {}, query: {} }, res, () => {});

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'UPDOWN_SWITCH_BUSY');
    assert.equal(res.body.error, 'A price source switch is running; stop UpDown when it finishes');
    assert.equal(stopped, false);
  });

  it('POST /api/updown/stop stops UpDown at any other time', async () => {
    let stopped = false;
    const app = registerWith({ stop: async () => { stopped = true; } });
    const res = createResponse();
    await app.handlers['POST /api/updown/stop']({ body: {}, params: {}, query: {} }, res, () => {});

    assert.equal(stopped, true);
    assert.deepEqual(res.body, { success: true });
  });
});
