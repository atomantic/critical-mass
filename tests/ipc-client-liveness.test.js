// @ts-check
/**
 * IPC client liveness (issue #3002): a gateway socket to an engine that stops
 * answering PING, or that never completes the upgrade, is terminated and
 * reconnected instead of staying "connected" (or "connecting") forever.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');

const restoreWebSocket = installFakeWebSocket();
after(restoreWebSocket);

const { createIPCClient } = require('../src/ipc/ipc-client');
const { MSG_TYPE, createMessage, serialize } = require('../src/ipc/ipc-protocol');

/** @param {import('node:test').TestContext} t */
const setup = (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  FakeWebSocket.reset();
  const events = { connects: 0, disconnects: 0 };
  const client = createIPCClient('ws://127.0.0.1:5573', 'liveness-test', {
    secret: 'synthetic-liveness-test',
    reconnectMin: 1000,
    onConnect: () => { events.connects++; },
    onDisconnect: () => { events.disconnects++; },
  });
  t.after(() => client.disconnect());
  client.connect();
  return { client, events };
};

/** @param {InstanceType<typeof FakeWebSocket>} sock */
const pings = (sock) => sock.frames.filter((f) => f.type === MSG_TYPE.PING).length;

describe('IPC client liveness', () => {
  it('terminates and reconnects after two unanswered pings', (t) => {
    const { client, events } = setup(t);
    const first = FakeWebSocket.instances[0];
    first.open();
    assert.equal(client.isConnected(), true);
    const pending = client.request('regime:status', {}, 'coinbase', 120_000);

    t.mock.timers.tick(10_000);
    t.mock.timers.tick(10_000);
    assert.equal(pings(first), 2, 'a ping goes out each interval');
    assert.equal(client.isConnected(), true, 'two outstanding pings are still tolerated');

    t.mock.timers.tick(10_000);
    assert.equal(client.isConnected(), false, 'silent engine is dropped ~30s after its last frame');
    assert.equal(events.disconnects, 1);

    t.mock.timers.tick(1000);
    assert.equal(FakeWebSocket.instances.length, 2, 'reconnect scheduled after the liveness drop');
    FakeWebSocket.instances[1].open();
    assert.equal(client.isConnected(), true);
    assert.equal(events.connects, 2);
    return assert.rejects(pending, { code: 'transport' });
  });

  it('stays connected while the engine answers pings', (t) => {
    const { client } = setup(t);
    const sock = FakeWebSocket.instances[0];
    sock.open();
    for (let i = 0; i < 10; i++) {
      t.mock.timers.tick(10_000);
      sock.receive(serialize(createMessage(MSG_TYPE.PONG, 'ping', null)));
    }
    assert.equal(client.isConnected(), true);
    assert.equal(FakeWebSocket.instances.length, 1);
  });

  it('counts any inbound frame as liveness', (t) => {
    const { client } = setup(t);
    const sock = FakeWebSocket.instances[0];
    sock.open();
    for (let i = 0; i < 10; i++) {
      t.mock.timers.tick(10_000);
      sock.receive(serialize(createMessage(MSG_TYPE.EVENT, 'regime:tick', { i })));
    }
    assert.equal(client.isConnected(), true);
  });

  it('times out a handshake that never completes and retries', (t) => {
    const { client } = setup(t);
    const first = FakeWebSocket.instances[0];
    t.mock.timers.tick(9_999);
    client.connect();
    assert.equal(FakeWebSocket.instances.length, 1, 'connect() waits on the in-flight handshake');

    t.mock.timers.tick(1);
    assert.equal(first.closeCalls.length, 1, 'wedged upgrade is abandoned');
    t.mock.timers.tick(1000);
    assert.equal(FakeWebSocket.instances.length, 2, 'a fresh handshake is attempted');
    FakeWebSocket.instances[1].open();
    assert.equal(client.isConnected(), true);
    t.mock.timers.tick(10_000);
    assert.equal(client.isConnected(), true, 'an opened socket has no pending handshake timer');
  });
});
