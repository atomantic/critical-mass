// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setImmediate: tick } = require('node:timers/promises');
const { WebSocketServer, OPEN } = require('../src/ipc/ws-server');
const { createIPCServer, MAX_PENDING_BYTES, MAX_HELD_EVENTS, MAX_REPLY_BYTES } = require('../src/ipc/ipc-server');
const { createMessage, MSG_TYPE, IPC_SECRET_HEADER } = require('../src/ipc/ipc-protocol');
const { forwardTradeEvents } = require('../src/ipc/realtime-proxy');
const { createIPCClient } = require('../src/ipc/ipc-client');
const { createTradeWindow } = require('../src/regime/trade-window');
const { EventEmitter } = require('node:events');
const { getFreePort, until } = require('./helpers/ipc-command-harness');

/** The text of a server frame handed to `sendEncoded`. */
const textOf = (frame) => frame.subarray(frame[1] < 126 ? 2 : frame[1] === 126 ? 4 : 10).toString();

const fixture = async (t) => {
  const peers = [];
  const emit = WebSocketServer.prototype.emit;
  t.mock.method(WebSocketServer.prototype, 'emit', function (event, ...args) {
    if (event === 'connection') peers.push(args[0]);
    return emit.call(this, event, ...args);
  });
  const port = await getFreePort();
  const secret = 'synthetic-backpressure-test';
  const server = createIPCServer(port, 'backpressure-test', { secret });
  await server.start();
  t.after(() => { for (const peer of peers) peer.terminate(); server.stop(); });
  const connect = async (paused = false) => {
    const before = peers.length;
    const socket = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', [IPC_SECRET_HEADER]: secret,
      } });
      req.on('error', reject);
      req.on('response', (res) => { res.resume(); reject(new Error(`Upgrade refused: ${res.statusCode}`)); });
      req.on('upgrade', (_res, socket) => resolve(socket));
      req.end();
    });
    t.after(() => socket.destroy());
    await until(() => peers.length > before, 'IPC handshake');
    if (paused) socket.pause(); else socket.resume();
    return { socket, peer: peers[before] };
  };
  // Small masked text commands, sufficient for requests, pings and subscribe.
  const command = (socket, type, channel = 'test') => {
    const data = Buffer.from(JSON.stringify(createMessage(type, channel, {})));
    assert.ok(data.length < 65536);
    const header = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length])
      : Buffer.from([0x81, 0xfe, data.length >> 8, data.length & 255]);
    socket.write(Buffer.concat([header, Buffer.alloc(4), data]));
  };
  return { server, connect, command, port };
};

it('keeps a real IPC peer connected after high-rate status and serves a following read', { timeout: 10000 }, async (t) => {
  const { server, port } = await fixture(t);
  const window = createTradeWindow(180_000);
  const now = 1_800_000;
  for (let i = 0; i < 180_000; i++) {
    window.add({ id: 100000000 + i, timestamp: now - 180_000 + i, price: 50000,
      size: 0.001, side: i % 2 ? 'sell' : 'buy' }, now);
  }
  let snapshots = 0;
  const market = { lastPrice: 50000, tradeImbalance: 0, realizedVol: 0.01 };
  Object.defineProperty(market, 'trades', { enumerable: false, get() { snapshots++; return window.getTrades(); } });
  server.onRequest('regime:status', async () => ({ success: true, market }));
  server.onRequest('control:read', async () => ({ alive: true }));
  const client = createIPCClient(`ws://127.0.0.1:${port}`, 'high-rate-status', {
    secret: 'synthetic-backpressure-test', reconnectMin: 50, reconnectMax: 100,
  });
  t.after(() => client.disconnect());
  client.connect();
  await until(() => client.isConnected(), 'authenticated IPC connection');

  const status = await client.request('regime:status', {});
  assert.equal(status.market.trades, undefined, 'real IPC status response omits the raw window');
  assert.equal(snapshots, 0, 'status serialization never invokes the snapshot getter');
  assert.equal(window.getTrades().length, 180_000, 'the internal high-rate window remains complete');
  assert.equal(client.isConnected(), true, 'status response stays below IPC backpressure limit');
  assert.deepEqual(await client.request('control:read', {}), { alive: true });
  assert.equal(client.isConnected(), true, 'the peer answers a following control/read request');
});

it('disconnects a real paused IPC reader within 8 MiB, flushes and lets a healthy peer progress', { timeout: 10000 }, async (t) => {
  const { server, connect } = await fixture(t);
  const slow = await connect(true);
  const healthy = await connect();
  const healthyChunks = [];
  healthy.socket.on('data', (data) => { healthyChunks.push(data); });
  const events = new EventEmitter();
  t.after(forwardTradeEvents(server, events));
  let peak = 0;
  let emitted = 0;
  for (; emitted < 512 && slow.peer.readyState === OPEN; emitted++) {
    events.emit('trade', { sequence: emitted, data: 'x'.repeat(64 * 1024) });
    peak = Math.max(peak, slow.peer.bufferedAmount);
    // Allow the healthy socket to drain; the paused peer retains its backlog.
    await tick();
  }
  assert.notEqual(slow.peer.readyState, OPEN, 'slow peer must be terminated');
  assert.ok(peak > MAX_PENDING_BYTES / 2, 'real transport accumulated backpressure');
  assert.ok(peak <= MAX_PENDING_BYTES, `queued bytes ${peak} never exceed cap`);
  await server.flush();
  assert.equal(server.getHeldEventCount(), 0, 'healthy peer accepted the trade event');
  server.broadcast('after-disconnect', { alive: true });
  await server.flush();
  await until(() => Buffer.concat(healthyChunks).includes(Buffer.from('after-disconnect')), 'healthy delivery after slow disconnect');
  assert.equal(healthy.peer.readyState, OPEN);
});

it('retains the newly refused trade event and bounds disconnected holding for the next gateway', async (t) => {
  const { server, connect, command } = await fixture(t);
  const slow = await connect(true);
  // Leave precisely no room for even a small prospective frame. No socket write
  // is allowed, including the held trade event that must survive this refusal.
  Object.defineProperty(slow.peer, 'bufferedAmount', { get: () => MAX_PENDING_BYTES });
  const events = new EventEmitter();
  t.after(forwardTradeEvents(server, events));
  events.emit('trade', { trade: 'refused-fill' });
  assert.notEqual(slow.peer.readyState, OPEN);
  assert.equal(server.getHeldEventCount(), 1);
  const next = await connect();
  const received = [];
  next.socket.on('data', (data) => received.push(data));
  command(next.socket, MSG_TYPE.SUBSCRIBE);
  await until(() => server.getHeldEventCount() === 0, 'held trade replay');
  await server.flush();
  await until(() => received.length > 0, 'trade bytes');
  assert.match(Buffer.concat(received).toString(), /refused-fill/);
  next.peer.terminate();
  for (let i = 0; i < MAX_HELD_EVENTS + 20; i++) server.broadcast('trade:event', { i }, { hold: true });
  assert.equal(server.getHeldEventCount(), MAX_HELD_EVENTS);
});

it('bounds held replay and preserves the unaccepted tail for another subscribing gateway', async (t) => {
  const { server, connect, command } = await fixture(t);
  for (let i = 0; i < 10; i++) server.broadcast('trade:event', { i, data: 'x'.repeat(64 * 1024) }, { hold: true });
  const slow = await connect(true);
  let peak = 0;
  let queued = 0;
  // Control remaining capacity rather than relying on platform TCP buffer sizes.
  Object.defineProperty(slow.peer, 'bufferedAmount', { get: () => MAX_PENDING_BYTES - 150000 + queued });
  const send = slow.peer.sendEncoded.bind(slow.peer);
  t.mock.method(slow.peer, 'sendEncoded', (...args) => {
    send(...args);
    queued += args[0].length;
    peak = Math.max(peak, slow.peer.bufferedAmount);
  });
  command(slow.socket, MSG_TYPE.SUBSCRIBE);
  await until(() => slow.peer.readyState !== OPEN, 'replay cap disconnect');
  await server.flush();
  assert.ok(peak <= MAX_PENDING_BYTES);
  assert.ok(server.getHeldEventCount() > 0 && server.getHeldEventCount() < 10);
  const next = await connect();
  command(next.socket, MSG_TYPE.SUBSCRIBE);
  await until(() => server.getHeldEventCount() === 0, 'remaining replay');
  await server.flush();
  assert.equal(next.peer.readyState, OPEN);
});

for (const kind of ['response', 'initializing', 'shutting-down', 'unknown-handler', 'pong']) {
  it(`queues a ${kind} reply behind a full event backlog without disconnecting`, async (t) => {
    const { server, connect, command } = await fixture(t);
    server.onRequest('test', async () => ({ success: true }));
    if (kind === 'initializing') server.setInitializing(true);
    const client = await connect(true);
    if (kind === 'shutting-down') server.setShuttingDown(true);
    Object.defineProperty(client.peer, 'bufferedAmount', { get: () => MAX_PENDING_BYTES - 1 });
    const sent = [];
    t.mock.method(client.peer, 'sendEncoded', (frame, cb) => { sent.push(JSON.parse(textOf(frame))); cb(); });
    command(client.socket, kind === 'pong' ? MSG_TYPE.PING : MSG_TYPE.REQUEST, kind === 'unknown-handler' ? 'unknown' : 'test');
    await until(() => sent.length === 1, `${kind} reply`);
    assert.equal(sent[0].type, kind === 'pong' ? MSG_TYPE.PONG : MSG_TYPE.RESPONSE);
    assert.equal(client.peer.readyState, OPEN);
    // The same backlog still disconnects a slow reader on the next event.
    server.broadcast('trade:event', { x: 1 });
    assert.notEqual(client.peer.readyState, OPEN);
    await server.flush();
  });
}

it('replaces a reply that does not fit the reply backlog with an error reply for that request', async (t) => {
  const { server, connect, command } = await fixture(t);
  server.onRequest('test', async () => ({ data: 'x'.repeat(1024 * 1024) }));
  const client = await connect(true);
  Object.defineProperty(client.peer, 'bufferedAmount', { get: () => MAX_PENDING_BYTES + MAX_REPLY_BYTES - 1024 });
  const sent = [];
  t.mock.method(client.peer, 'sendEncoded', (frame, cb) => { sent.push(JSON.parse(textOf(frame))); cb(); });
  command(client.socket, MSG_TYPE.REQUEST);
  await until(() => sent.length === 1, 'error reply');
  assert.equal(sent[0].type, MSG_TYPE.RESPONSE);
  assert.equal(sent[0].payload, null);
  assert.match(sent[0].error, /reply queue is full; retry test shortly/);
  assert.equal(client.peer.readyState, OPEN, 'the shared socket survives');
});

it('answers a ping even when the reply backlog is full', async (t) => {
  const { connect, command } = await fixture(t);
  const client = await connect(true);
  Object.defineProperty(client.peer, 'bufferedAmount', { get: () => MAX_PENDING_BYTES + MAX_REPLY_BYTES });
  const sent = [];
  t.mock.method(client.peer, 'sendEncoded', (frame, cb) => { sent.push(JSON.parse(textOf(frame))); cb(); });
  command(client.socket, MSG_TYPE.PING);
  await until(() => sent.length === 1, 'pong');
  assert.equal(sent[0].type, MSG_TYPE.PONG);
  assert.equal(client.peer.readyState, OPEN);
});

it('keeps at most one PONG queued for a peer that stopped draining', async (t) => {
  const { connect, command } = await fixture(t);
  const client = await connect(true);
  const sent = [];
  const callbacks = [];
  // Never complete the write, as for a peer whose socket stopped draining.
  t.mock.method(client.peer, 'sendEncoded', (frame, cb) => { sent.push(JSON.parse(textOf(frame))); callbacks.push(cb); });
  for (let i = 0; i < 5; i++) command(client.socket, MSG_TYPE.PING);
  await until(() => sent.length === 1, 'first pong');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sent.length, 1, 'later pings reuse the queued PONG');
  callbacks[0]();
  command(client.socket, MSG_TYPE.PING);
  await until(() => sent.length === 2, 'pong after the first flushed');
});

it('disconnects when even the error reply cannot be queued', async (t) => {
  const { server, connect, command } = await fixture(t);
  server.onRequest('test', async () => ({ success: true }));
  const client = await connect(true);
  Object.defineProperty(client.peer, 'bufferedAmount', { get: () => MAX_PENDING_BYTES + MAX_REPLY_BYTES });
  t.mock.method(client.peer, 'sendEncoded', () => assert.fail('over-cap reply must not be queued'));
  command(client.socket, MSG_TYPE.REQUEST);
  await until(() => client.peer.readyState !== OPEN, 'stalled reader disconnect');
  await server.flush();
});

it('serves an RPC reply over 8 MiB without dropping the socket or sibling requests', { timeout: 20000 }, async (t) => {
  const { server, port } = await fixture(t);
  const big = 'x'.repeat(MAX_PENDING_BYTES + 1024 * 1024);
  /** @type {() => void} */
  let releaseSlow = () => {};
  // Broadcast only after the large reply has been queued on the socket.
  server.onRequest('regime:fills:cycles', async () => {
    setImmediate(() => server.broadcast('regime:tick', { tick: 1 }));
    return { success: true, big };
  });
  server.onRequest('control:read', () => {
    const { promise, resolve } = Promise.withResolvers();
    releaseSlow = () => resolve({ alive: true });
    return promise;
  });
  let disconnects = 0;
  const events = [];
  const client = createIPCClient(`ws://127.0.0.1:${port}`, 'large-reply', {
    secret: 'synthetic-backpressure-test', reconnectMin: 50, reconnectMax: 100,
    onDisconnect: () => { disconnects++; },
    onEvent: (msg) => { events.push(msg.channel); },
  });
  t.after(() => client.disconnect());
  client.connect();
  await until(() => client.isConnected(), 'authenticated IPC connection');
  const sibling = client.request('control:read', {});
  const reply = await client.request('regime:fills:cycles', {});
  assert.equal(reply.big.length, big.length);
  // The status broadcast queued behind the large reply must not read as a slow reader.
  await until(() => events.includes('regime:tick'), 'event queued behind the large reply');
  releaseSlow();
  assert.deepEqual(await sibling, { alive: true });
  assert.equal(disconnects, 0);
  assert.equal(client.isConnected(), true);
});

it('does not count queued reply bytes against the event cap', async (t) => {
  const { server, connect, command } = await fixture(t);
  server.onRequest('test', async () => ({ data: 'x'.repeat(MAX_PENDING_BYTES) }));
  const client = await connect(true);
  let queued = 0;
  Object.defineProperty(client.peer, 'bufferedAmount', { get: () => queued });
  // Hold every write in the buffer, as a paused gateway would.
  t.mock.method(client.peer, 'sendEncoded', (frame) => { queued += frame.length; });
  command(client.socket, MSG_TYPE.REQUEST);
  await until(() => queued > MAX_PENDING_BYTES, 'large reply queued');
  server.broadcast('regime:tick', { tick: 1 });
  assert.equal(client.peer.readyState, OPEN, 'a small event behind a large reply is not backpressure');
  server.broadcast('trade:event', { data: 'x'.repeat(MAX_PENDING_BYTES) });
  assert.notEqual(client.peer.readyState, OPEN, 'event bytes alone still trip the cap');
});


it('drops a permanently oversized held event so later trade replay can progress', async (t) => {
  const { server, connect, command } = await fixture(t);
  server.broadcast('trade:event', { data: 'x'.repeat(MAX_PENDING_BYTES) }, { hold: true });
  server.broadcast('trade:event', { trade: 'after-oversized' }, { hold: true });
  assert.equal(server.getHeldEventCount(), 1);
  const client = await connect();
  const received = [];
  client.socket.on('data', (data) => received.push(data));
  command(client.socket, MSG_TYPE.SUBSCRIBE);
  await until(() => server.getHeldEventCount() === 0, 'replay past oversized event');
  await server.flush();
  await until(() => Buffer.concat(received).includes(Buffer.from('after-oversized')), 'following trade delivery');
  assert.equal(client.peer.readyState, OPEN);
});

it('encodes a broadcast once for every connected peer', async (t) => {
  const { server, connect } = await fixture(t);
  const peers = [await connect(), await connect()];
  const frames = [];
  for (const { peer } of peers) t.mock.method(peer, 'sendEncoded', (frame, cb) => { frames.push(frame); cb(); });
  server.broadcast('trade:event', { note: 'é€🚀' });
  assert.equal(frames.length, 2);
  assert.equal(frames[0], frames[1]);
  assert.equal(JSON.parse(textOf(frames[0])).payload.note, 'é€🚀');
});
