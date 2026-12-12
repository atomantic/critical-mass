// @ts-check
/**
 * src/gateway/gateway-app.js builds the whole gateway without starting it: requiring
 * the module and calling createGateway() binds no socket, connects no engine
 * IPC client and arms no timer. Only start() asks for the listeners.
 */
const { it } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createTestGateway } = require('./helpers/gateway-features');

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
