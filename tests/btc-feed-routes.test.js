// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createTestGateway, featureFakes } = require('./helpers/gateway-features');
const registerBtcFeedRoutes = require('../src/routes/btc-feed-routes');

const request = (query) => {
  let handler;
  const asked = [];
  registerBtcFeedRoutes({ get: (path, fn) => { assert.equal(path, '/api/btc-feed/seconds'); handler = fn; } }, {
    btcFeedService: { getWindow: (n) => { asked.push(n); return { bars: ['b'], index: ['i'], status: { now: 1 } }; } },
  });
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  handler({ query }, res);
  return { res, asked };
};

describe('GET /api/btc-feed/seconds', () => {
  for (const [seconds, expected] of /** @type {Array<[any, number]>} */ ([[undefined, 300], ['1', 1], ['3600', 3600]])) {
    it(`serves ${seconds ?? 'the default window'}`, () => {
      const { res, asked } = request(seconds === undefined ? {} : { seconds });
      assert.deepEqual(asked, [expected]);
      assert.deepEqual(res.body, { success: true, bars: ['b'], index: ['i'], status: { now: 1 } });
    });
  }

  for (const seconds of ['0', '3601', '-1', '1.5', 'abc', '', ['5', '6']]) {
    it(`refuses ${JSON.stringify(seconds)}`, () => {
      const { res, asked } = request({ seconds });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.body, { success: false, error: 'seconds must be a whole number from 1 to 3600' });
      assert.deepEqual(asked, []);
    });
  }

  it('is registered behind operator authentication', async () => {
    const { app } = createTestGateway({
      ...featureFakes({ btcFeedService: { getWindow: () => ({ bars: [], index: [], status: { now: 1 } }) } }),
      // A fixed bearer stands in for the operator; anything else gets the real check.
      'gateway/operator-auth': (actual) => ({ ...actual, createOperatorAuth: (/** @type {any} */ options) => {
        const auth = actual.createOperatorAuth(options);
        return { ...auth, requireAuth: (/** @type {any} */ req, /** @type {any} */ res, /** @type {() => void} */ next) => (
          req.headers.authorization === 'Bearer fixture-operator' ? next() : auth.requireAuth(req, res, next)
        ) };
      } }),
    });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    try {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      const url = `http://127.0.0.1:${port}/api/btc-feed/seconds?seconds=5`;
      const refused = await fetch(url);
      assert.equal(refused.status, 401);
      assert.deepEqual(await refused.json(), { success: false, error: 'Operator authentication required' });
      const served = await fetch(url, { headers: { authorization: 'Bearer fixture-operator' } });
      assert.equal(served.status, 200);
      assert.deepEqual(await served.json(), { success: true, bars: [], index: [], status: { now: 1 } });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});
