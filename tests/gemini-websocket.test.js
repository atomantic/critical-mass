// @ts-check
/**
 * Gemini request rejections (issue #2917)
 *
 * A rejected market subscription leaves the feed with no ticker. The socket
 * stays open and the 30 s ping keeps getting acked, so the silent-socket
 * watchdog never fires. The rejection must terminate the socket and reconnect
 * with backoff. A rejected ping is only logged.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');

const restoreWebSocket = installFakeWebSocket();
after(restoreWebSocket);
const { createGeminiWebSocketFeed } = require('../src/adapters/gemini/websocket');

describe('Gemini websocket request rejections (issue #2917)', () => {
  it('terminates on a rejected market subscription and reconnects with preserved backoff', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
    FakeWebSocket.instances = [];
    const errors = [];
    const feed = createGeminiWebSocketFeed('gemini', {
      productId: 'BTC-USD',
      publicOnly: true,
      onError: (error) => errors.push(error),
    });
    feed.connect();
    let socket = FakeWebSocket.instances[0];
    socket.open();
    t.mock.timers.tick(1000);

    socket.receive(JSON.stringify({ id: 'market', status: 400, error: { msg: 'maintenance' } }));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, 'maintenance');
    assert.equal(socket.closeCalls.length, 1, 'rejected market subscription terminates its socket');
    assert.equal(feed.getStatus().reconnectAttempts, 0, 'failure does not mark the socket stable');

    t.mock.timers.tick(999);
    assert.equal(FakeWebSocket.instances.length, 1);
    t.mock.timers.tick(1);
    assert.equal(FakeWebSocket.instances.length, 2, 'lifecycle schedules a reconnect');
    assert.equal(feed.getStatus().reconnectAttempts, 1);

    socket = FakeWebSocket.instances[1];
    socket.open();
    t.mock.timers.tick(1000);
    socket.receive(JSON.stringify({ id: 'market', status: 400 }));
    assert.equal(feed.getStatus().reconnectAttempts, 1, 'the next rejection preserves the increased backoff');
    t.mock.timers.tick(1999);
    assert.equal(FakeWebSocket.instances.length, 2);
    t.mock.timers.tick(1);
    assert.equal(FakeWebSocket.instances.length, 3, 'the following reconnect uses the doubled delay');
    feed.disconnect();
  });

  it('only logs a rejected ping and keeps the socket open', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
    FakeWebSocket.instances = [];
    const errors = [];
    const feed = createGeminiWebSocketFeed('gemini', {
      productId: 'BTC-USD',
      publicOnly: true,
      onError: (error) => errors.push(error),
    });
    feed.connect();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    t.mock.timers.tick(1000);

    socket.receive(JSON.stringify({ id: 'ping', status: 500 }));
    assert.equal(errors.length, 0);
    assert.equal(socket.closeCalls.length, 0, 'rejected ping does not terminate the socket');
    assert.equal(FakeWebSocket.instances.length, 1);
    feed.disconnect();
  });
});
