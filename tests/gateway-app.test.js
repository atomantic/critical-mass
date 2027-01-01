// @ts-check
/**
 * src/gateway/gateway-app.js builds the whole gateway without starting it: requiring
 * the module and calling createGateway() binds no socket, connects no engine
 * IPC client and arms no timer. Only start() asks for the listeners.
 */
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { DATA_DIR } = require('../src/config/paths');
const adapters = require('../src/adapters');
const { createTestGateway, featureFakes } = require('./helpers/gateway-features');

it('binds no socket and connects no IPC client until start() runs', (t) => {
  require('../src/gateway/gateway-app');
  const listens = t.mock.method(net.Server.prototype, 'listen');
  /** @type {string[]} */
  const created = [];
  /** @type {string[]} */
  const connected = [];
  /** @type {any[]} */
  const binds = [];
  const resourcesBefore = process.getActiveResourcesInfo().sort();

  const gateway = createTestGateway({
    'ipc/ipc-client': (actual) => ({ ...actual, createIPCClient: (/** @type {string} */ url, /** @type {string} */ name, /** @type {any} */ options) => {
      created.push(name);
      return { ...actual.createIPCClient(url, name, options), connect: () => { connected.push(name); } };
    } }),
    // The real bind would claim the gateway port; record the request instead.
    'gateway/gateway-listen': (actual) => ({ ...actual, bindGatewayListeners: (/** @type {any} */ args) => {
      binds.push(args);
      return new Promise(() => {});
    } }),
  });

  assert.ok(created.length > 0, 'the engine IPC clients are constructed');
  assert.deepEqual(connected, []);
  assert.equal(listens.mock.callCount(), 0);
  assert.deepEqual(binds, []);
  assert.deepEqual(process.getActiveResourcesInfo().sort(), resourcesBefore, 'construction opens no handle or timer');

  gateway.start();
  assert.equal(binds.length, 1, 'start() binds every listener first');
  assert.deepEqual(connected, [], 'engine IPC waits for the bind');
});

// Without this wiring every dashboard would stop updating: an engine streams a
// fund's status only while the gateway says somebody watches it (#3813).
it('sends every engine its own status demand when the browsers change', () => {
  /** @type {any} */
  let bus;
  /** @type {() => void} */
  let demandChanged = () => {};
  /** @type {Map<string, any>} */
  const engines = new Map();
  /** @type {string[]} */
  const sent = [];
  createTestGateway({
    'ipc/ipc-client': (actual) => ({ ...actual, createIPCClient: (/** @type {string} */ url, /** @type {string} */ name, /** @type {any} */ options) => {
      engines.set(name, options);
      return { ...actual.createIPCClient(url, name, options), sendStatusDemand: () => { sent.push(name); } };
    } }),
    'gateway/realtime-bus': (actual) => ({ ...actual, createRealtimeBus: (/** @type {any} */ options) => {
      demandChanged = options.onStatusDemand;
      bus = actual.createRealtimeBus(options);
      bus.statusDemand = (/** @type {string} */ exchange) => ({ clients: true, all: false, pairs: [exchange] });
      return bus;
    } }),
  });

  demandChanged();
  assert.ok(engines.size > 1);
  assert.deepEqual(sent, [...engines.keys()]);
  for (const [name, options] of engines) assert.deepEqual(options.getStatusDemand(), bus.statusDemand(name));
});

// Issue #3663: the :exchange guard only allowed exchanges already in the config,
// so no key or first fund could be added for any other supported exchange.
it('lets a supported exchange missing from the config be onboarded and refuses unknown names', async (t) => {
  const configFile = path.join(DATA_DIR, 'config.json');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({
    configFormat: 2,
    exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC' } } } },
    global: {},
  }));
  t.after(() => fs.rmSync(configFile, { force: true }));
  // No exchange is ever called: the adapter is a stand-in.
  t.mock.method(adapters, 'getAdapter', () => ({
    hasValidKeys: () => true,
    getAccountBalance: async () => ({ available: 1 }),
    getProductIncrements: async () => ({}),
  }));

  const { app } = createTestGateway({
    ...featureFakes({ btcFeedService: {} }),
    // Sign-in is not under test here.
    'gateway/operator-auth': (actual) => ({ ...actual, createOperatorAuth: (/** @type {any} */ options) => ({
      ...actual.createOperatorAuth(options),
      requireAuth: (/** @type {any} */ _req, /** @type {any} */ _res, /** @type {() => void} */ next) => next(),
    }) }),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  /** @param {string} method @param {string} route @param {object} [body] */
  const call = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: /** @type {any} */ (await response.json()) };
  };

  for (const [exchange, pair] of [['gemini', 'BTCUSD'], ['cryptocom', 'BTC_USD']]) {
    const keys = { apiKey: 'fixture-api-key', apiSecret: 'fixture-api-secret' };
    for (const [method, route, body] of /** @type {Array<[string, string, object?]>} */ ([
      ['GET', 'keys'], ['PUT', 'keys', keys], ['POST', 'test-connection'], ['DELETE', 'keys'],
    ])) {
      const response = await call(method, `${exchange}/${route}`, body);
      assert.equal(response.status, 200, `${method} ${exchange}/${route}`);
      // With no fund to name, the result uses the exchange's own quote currency (#3664).
      if (route === 'test-connection') {
        assert.equal(response.body.quoteCurrency, 'USD', exchange);
        assert.equal(response.body.productId, '', exchange);
      }
    }

    // Fund-scoped routes still need a configured fund and must not create one.
    const before = fs.readFileSync(configFile, 'utf8');
    assert.equal((await call('GET', `${exchange}/config?pair=${pair}`)).status, 400);
    assert.equal((await call('PUT', `${exchange}/config?pair=${pair}`, { dryRun: true })).status, 400);
    assert.equal((await call('GET', `${exchange}/regime/status?pair=${pair}`)).status, 400);
    assert.equal((await call('DELETE', `${exchange}/funds/${pair}`)).status, 404);
    const restore = await call('POST', `backups/fund-state/missing/${exchange}/${pair}/restore`);
    assert.ok(restore.status >= 400 && restore.status < 500, `restore answered ${restore.status}`);
    assert.equal(fs.readFileSync(configFile, 'utf8'), before);

    assert.equal((await call('POST', `${exchange}/funds`, { pair })).status, 200);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(configFile, 'utf8')).exchanges[exchange].pairs), [pair]);
  }

  for (const [method, route] of [['GET', 'notanexchange/keys'], ['POST', 'notanexchange/funds'], ['GET', 'Bad.Name/keys']]) {
    assert.equal((await call(method, route)).status, 400, `${method} ${route}`);
  }
});
