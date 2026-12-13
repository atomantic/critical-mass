// @ts-check
/**
 * IPC command contract (issue #845).
 *
 * Joins the pieces the existing suites test in isolation: the gateway client's
 * request serializer / correlation / deadline handling, the engine server's
 * dispatcher, and the real `regime:stop` lifecycle callback that consumes the
 * fund identity. Success/error transport and fund targeting run over a real
 * loopback socket (OS-assigned port); deadline, disconnect and reconnect
 * ordering run against a controllable fake socket on mock timers.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const { createIPCClient } = require('../src/ipc/ipc-client');
const { DEFAULT_TIMEOUT, MSG_TYPE, createMessage, IPC_SECRET_HEADER, getIpcSecret } = require('../src/ipc/ipc-protocol');
const configUtils = require('../src/config/config-utils');
const { registerEngineLifecycleHandlers } = require('../src/engine/engine-lifecycle-handlers');
const { fundKey, fundLabel } = require('../src/shared-utils');
const { LIFECYCLE } = require('../src/regime/regime-state-store');
const {
  FakeWebSocket, installFakeWebSocket, commands, until, deferred, trackTimers, restoreTimers, startEngineIpc,
} = require('./helpers/ipc-command-harness');

const EXCHANGE = 'coinbase';
const DEFAULT_FUND = 'BTC-USD';
const SECOND_FUND = 'ETH-USD';

/** Resources released in afterEach so a failed assertion cannot leak sockets or mocks. */
const cleanups = [];
const onCleanup = (fn) => { cleanups.push(fn); };
afterEach(async () => {
  restoreTimers();
  while (cleanups.length) await cleanups.pop()();
});

/** Connect a real client to a real server and wait for the handshake. */
const connectReal = async (register, options = {}) => {
  const { server, url } = await startEngineIpc(register);
  onCleanup(() => server.stop());
  const client = createIPCClient(url, 'contract', options);
  onCleanup(() => client.disconnect());
  client.connect();
  await until(() => client.isConnected(), 'client connection');
  return { server, client, url };
};

describe('IPC process-only upgrade boundary', () => {
  /** Raw HTTP upgrade attempt; resolves with the status the engine answered. */
  const rawUpgrade = (url, headers) => new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const req = http.request({
      host: hostname, port, method: 'GET', path: '/',
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });

  it('admits an Origin-less loopback process only when it presents the shared secret', async () => {
    let requests = 0;
    const { server, url } = await startEngineIpc((ipc) => {
      ipc.onRequest('test:echo', async () => { requests++; return { success: true }; });
    });
    onCleanup(() => server.stop());
    assert.equal(new URL(url).hostname, '127.0.0.1');
    // Loopback alone is not a credential: no Origin and no secret is refused (#1580)...
    assert.equal(await rawUpgrade(url, {}), 401);
    // ...and the same upgrade carrying the shared secret is admitted.
    assert.equal(await rawUpgrade(url, { [IPC_SECRET_HEADER]: getIpcSecret() }), 101);
    // The production client resolves and sends the secret itself.
    const client = createIPCClient(url, 'headerless');
    onCleanup(() => client.disconnect());
    client.connect();
    await until(() => client.isConnected(), 'headerless process connection');
    assert.deepEqual(await client.request('test:echo', {}), { success: true });
    assert.equal(requests, 1);
  });

  for (const origin of ['https://untrusted.example', 'same-origin', 'null', '']) {
    it(`rejects ${JSON.stringify(origin)} Origin before admitting requests or events`, async () => {
      let requests = 0;
      const { server, url } = await startEngineIpc((ipc) => {
        ipc.onRequest('test:echo', async () => { requests++; return { success: true }; });
      });
      onCleanup(() => server.stop());
      const originHeader = origin === 'same-origin' ? url.replace('ws:', 'http:') : origin;
      assert.equal(await rawUpgrade(url, { Origin: originHeader }), 401);
      // The production client class, told to send an Origin, is refused the same way.
      const browser = /** @type {WebSocket} */ (Reflect.construct(WebSocket, [url, { headers: { Origin: originHeader } }]));
      onCleanup(() => browser.close());
      let opened = false;
      const messages = [];
      browser.addEventListener('message', (event) => messages.push(event.data));
      browser.addEventListener('open', () => {
        opened = true;
        browser.send(JSON.stringify(createMessage(MSG_TYPE.REQUEST, 'test:echo', {})));
      });
      await new Promise((resolve) => browser.addEventListener('error', resolve, { once: true }));
      server.broadcast('test:event', { private: true });
      assert.equal(opened, false);
      assert.equal(requests, 0);
      assert.deepEqual(messages, []);
      // A rejected handshake must not prevent the production process client.
      const client = createIPCClient(url, 'origin-boundary');
      onCleanup(() => client.disconnect());
      client.connect();
      await until(() => client.isConnected(), 'process connection after rejection');
      assert.deepEqual(await client.request('test:echo', {}), { success: true });
      assert.equal(requests, 1);
    });
  }
});

describe('IPC command transport over a real socket', () => {
  it('delivers exchange, pair and payload exactly and resolves concurrent callers independently', async () => {
    const arrivals = [];
    const gates = { [DEFAULT_FUND]: deferred(), [SECOND_FUND]: deferred() };
    const { client } = await connectReal((server) => {
      server.onRequest('test:echo', async (payload, exchange, pair) => {
        arrivals.push(pair);
        await gates[pair].promise;
        return { success: true, seen: { payload, exchange, pair } };
      });
    });

    let btcSettled = false;
    const btc = client.request('test:echo', { n: 1 }, EXCHANGE, DEFAULT_FUND).then((r) => { btcSettled = true; return r; });
    const eth = client.request('test:echo', { n: 2 }, EXCHANGE, SECOND_FUND);
    await until(() => arrivals.length === 2, 'both requests to reach the engine');

    gates[SECOND_FUND].resolve();
    const ethResult = await eth;
    assert.equal(btcSettled, false, 'the earlier request must not settle on the later reply');
    assert.deepEqual(ethResult, { success: true, seen: { payload: { n: 2 }, exchange: EXCHANGE, pair: SECOND_FUND } });

    gates[DEFAULT_FUND].resolve();
    assert.deepEqual(await btc, { success: true, seen: { payload: { n: 1 }, exchange: EXCHANGE, pair: DEFAULT_FUND } });
  });

  it('rejects the caller when a handler throws or the channel is unknown, but keeps structured negatives as results', async () => {
    const negative = { success: false, error: 'no capital', code: 'insufficient-funds' };
    const { client } = await connectReal((server) => {
      server.onRequest('test:throw', async () => { throw new Error('handler exploded'); });
      server.onRequest('test:negative', async () => negative);
    });

    await assert.rejects(client.request('test:throw', {}, EXCHANGE, DEFAULT_FUND), { message: 'handler exploded' });
    await assert.rejects(client.request('test:missing', {}, EXCHANGE, DEFAULT_FUND), /No handler for channel: test:missing/);
    assert.deepEqual(await client.request('test:negative', {}, EXCHANGE, DEFAULT_FUND), negative);
  });

  it('rejects every outstanding request when the engine goes away, then reconnects without replaying the command', async () => {
    const received = [];
    const hold = deferred();
    const register = (server) => {
      server.onRequest('regime:stop', async (_payload, _exchange, pair) => { received.push(pair); await hold.promise; return { success: true }; });
      server.onRequest('test:ping', async () => ({ success: true }));
    };
    const first = await startEngineIpc(register);
    onCleanup(() => first.server.stop());
    const client = createIPCClient(first.url, 'contract', { reconnectMin: 10, reconnectMax: 10 });
    onCleanup(() => client.disconnect());
    client.connect();
    await until(() => client.isConnected(), 'client connection');

    const outstanding = client.request('regime:stop', {}, EXCHANGE, SECOND_FUND);
    const outcome = assert.rejects(outstanding, /IPC connection closed/);
    await until(() => received.length === 1, 'request to reach the engine');
    first.server.stop();
    await outcome;
    hold.resolve();
    await until(() => !client.isConnected(), 'client to observe closure');

    // Engine restarts on the same port: the client reconnects by itself.
    const second = await startEngineIpc(register, first.port);
    onCleanup(() => second.server.stop());
    await until(() => client.isConnected(), 'automatic reconnect');
    assert.deepEqual(await client.request('test:ping', {}, EXCHANGE, DEFAULT_FUND), { success: true });
    assert.deepEqual(received, [SECOND_FUND], 'the already-sent command must not be replayed after reconnect');
  });
});

describe('IPC request lifecycle on a controlled socket', () => {
  const setup = (options = {}) => {
    const timers = trackTimers();
    onCleanup(installFakeWebSocket());
    const client = createIPCClient('ws://127.0.0.1:1', 'fake', options);
    onCleanup(() => client.disconnect());
    client.connect();
    const sock = FakeWebSocket.instances[0];
    sock.open();
    // A live engine answers every ping, so long deadlines here are not cut
    // short by the client's liveness check (covered in ipc-client-liveness).
    const send = sock.send.bind(sock);
    sock.send = (data) => {
      send(data);
      if (JSON.parse(String(data)).type === MSG_TYPE.PING) sock.receive(JSON.stringify(createMessage(MSG_TYPE.PONG, 'ping', null)));
    };
    return { client, sock, ...timers };
  };
  const respond = (sock, request, extra = {}) =>
    sock.receive(JSON.stringify(createMessage(MSG_TYPE.RESPONSE, request.channel, extra.payload ?? { ok: true }, { id: request.id, error: extra.error })));

  it('serializes channel, exchange, pair and payload for the pair-aware signature', () => {
    const { client, sock } = setup();
    client.request('regime:resume', { reason: 'r' }, EXCHANGE, SECOND_FUND).catch(() => {});
    const [frame] = commands(sock);
    assert.equal(frame.type, MSG_TYPE.REQUEST);
    assert.equal(frame.channel, 'regime:resume');
    assert.equal(frame.exchange, EXCHANGE);
    assert.equal(frame.pair, SECOND_FUND);
    assert.deepEqual(frame.payload, { reason: 'r' });
  });

  it('honors a custom deadline in the pair-aware signature and ignores a late reply for the next request', async () => {
    const { client, sock, tick, live } = setup();
    const first = client.request('regime:rollup-body', { bodyId: 1 }, EXCHANGE, SECOND_FUND, 60_000);
    const firstFrame = commands(sock)[0];

    tick(DEFAULT_TIMEOUT + 1);
    let settled = false;
    first.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false, 'a long rollup deadline must outlive the default 10s');

    tick(60_000 - DEFAULT_TIMEOUT - 1);
    await assert.rejects(first, /IPC request timeout: regime:rollup-body/);
    assert.equal(live.size, 0, 'expired deadline is gone');

    const second = client.request('regime:status', {}, EXCHANGE, DEFAULT_FUND);
    const secondFrame = commands(sock)[1];
    let secondSettled = false;
    second.then(() => { secondSettled = true; }, () => { secondSettled = true; });

    respond(sock, firstFrame, { payload: { success: true, from: 'late' } });
    await Promise.resolve();
    assert.equal(secondSettled, false, 'a late reply to the expired request must not settle another request');

    respond(sock, secondFrame, { payload: { success: true, from: 'second' } });
    assert.deepEqual(await second, { success: true, from: 'second' });
    assert.equal(live.size, 0);
  });

  it('honors a custom deadline in the legacy fourth-argument signature and defaults otherwise', async () => {
    const { client, sock, tick } = setup();
    const legacy = client.request('regime:status', {}, EXCHANGE, 250);
    assert.equal(commands(sock)[0].pair, null, 'legacy signature carries no pair');
    const defaulted = client.request('regime:status', {}, EXCHANGE, DEFAULT_FUND);
    const outcomes = [legacy, defaulted].map((p) => p.then(() => 'resolved', (err) => err.message));

    tick(249);
    await Promise.resolve();
    assert.deepEqual(await Promise.race([legacy.then(() => 'resolved', () => 'rejected'), Promise.resolve('pending')]), 'pending');
    tick(1);
    assert.match(await outcomes[0], /IPC request timeout/);

    tick(DEFAULT_TIMEOUT - 250 - 1);
    assert.deepEqual(await Promise.race([outcomes[1], Promise.resolve('pending')]), 'pending');
    tick(1);
    assert.match(await outcomes[1], /IPC request timeout/);
  });

  it('settles only the request whose id matches, and reports an engine error as a rejection', async () => {
    const { client, sock, live } = setup();
    const a = client.request('regime:resume', {}, EXCHANGE, DEFAULT_FUND);
    const b = client.request('regime:resume', {}, EXCHANGE, SECOND_FUND);
    const [fa, fb] = commands(sock);
    assert.notEqual(fa.id, fb.id);

    respond(sock, fb, { payload: { fund: SECOND_FUND } });
    assert.deepEqual(await b, { fund: SECOND_FUND });
    assert.equal(live.size, 1, 'only the unanswered request keeps a deadline');

    respond(sock, fa, { error: 'engine said no', payload: null });
    await assert.rejects(a, { message: 'engine said no' });
    assert.equal(live.size, 0);
  });

  it('rejects every outstanding request and clears each deadline on peer closure, then reconnects without replay', async () => {
    let disconnects = 0;
    const { client, sock, tick, live } = setup({ onDisconnect: () => { disconnects++; } });
    const a = client.request('regime:stop', {}, EXCHANGE, DEFAULT_FUND);
    const b = client.request('regime:stop', {}, EXCHANGE, SECOND_FUND, 60_000);
    assert.equal(live.size, 2);
    const rejected = Promise.all([assert.rejects(a, /IPC connection closed/), assert.rejects(b, /IPC connection closed/)]);

    sock.peerClose();
    await rejected;
    assert.equal(disconnects, 1);
    assert.equal(live.size, 1, 'only the reconnect timer remains');

    tick(1000);
    assert.equal(FakeWebSocket.instances.length, 2, 'automatic reconnect opened a new socket');
    const fresh = FakeWebSocket.instances[1];
    assert.equal(commands(fresh).length, 0, 'reconnect must not replay sent commands');
    fresh.open();

    const next = client.request('regime:status', {}, EXCHANGE, SECOND_FUND);
    assert.equal(commands(fresh).length, 1);
    assert.equal(commands(fresh)[0].channel, 'regime:status');
    assert.equal(commands(sock).length, 2, 'the old socket saw only its original two commands');
    respond(fresh, commands(fresh)[0], { payload: { success: true } });
    assert.deepEqual(await next, { success: true });
  });

  it('rejects outstanding requests on intentional disconnect, clears deadlines and never reconnects', async () => {
    const { client, sock, tick, live } = setup();
    const pending = client.request('regime:rollup-all', {}, EXCHANGE, SECOND_FUND, 300_000);
    assert.equal(live.size, 1);
    const rejected = assert.rejects(pending, /IPC client disconnected/);

    client.disconnect();
    await rejected;
    assert.equal(live.size, 0);
    assert.equal(client.isConnected(), false);

    tick(10 * 60_000);
    assert.equal(FakeWebSocket.instances.length, 1, 'intentional disconnect must schedule no reconnect');
    assert.equal(commands(sock).length, 1);
    await assert.rejects(client.request('regime:status', {}, EXCHANGE, DEFAULT_FUND), /IPC not connected/);
  });
});

describe('fund targeting from the stop route to the engine lifecycle callback', () => {
  const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');
  const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
  const CONFIG = {
    exchanges: {
      [EXCHANGE]: {
        pairs: {
          [DEFAULT_FUND]: { productId: DEFAULT_FUND, enabled: true, dryRun: true, regime: { enabled: true } },
          [SECOND_FUND]: { productId: SECOND_FUND, enabled: true, dryRun: true, regime: { enabled: true } },
        },
      },
    },
  };

  /** Serve the two-fund config from memory; every other path still hits the real fs. */
  const mockConfigFiles = () => {
    const realExists = fs.existsSync;
    const realRead = fs.readFileSync;
    const realStat = fs.statSync;
    configUtils._resetConfigCacheForTests();
    mock.method(fs, 'existsSync', (p) => (p === USER_CONFIG_FILE ? true : p === BASE_CONFIG_FILE ? false : realExists(p)));
    mock.method(fs, 'readFileSync', (p, ...rest) => (p === USER_CONFIG_FILE ? JSON.stringify(CONFIG) : realRead(p, ...rest)));
    mock.method(fs, 'statSync', (p, ...rest) => (p === USER_CONFIG_FILE ? { mtimeMs: 1 } : realStat(p, ...rest)));
    onCleanup(() => configUtils._resetConfigCacheForTests());
  };

  const buildEngineSide = (server) => {
    const regimeEngines = new Map();
    const runningFlags = new Map();
    const stops = [];
    for (const pair of [DEFAULT_FUND, SECOND_FUND]) {
      regimeEngines.set(fundKey(EXCHANGE, pair), { stop: async () => { stops.push(pair); return {}; } });
      runningFlags.set(fundKey(EXCHANGE, pair), true);
    }
    registerEngineLifecycleHandlers(server, {
      regimeEngines,
      resolvePair: (exchange, pair) => {
        const resolved = configUtils.resolveConfiguredPair(exchange, pair);
        if (resolved.error) throw new Error(resolved.error);
        return resolved.pair;
      },
      fundKey,
      fundLabel,
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      getFundConfig: () => ({}),
      getAdapter: () => ({ hasValidKeys: () => true }),
      loadFundRegimeState: () => ({ position: { lifecycle: LIFECYCLE.ACTIVE } }),
      LIFECYCLE,
      createRegimeEngine: () => { throw new Error('not used'); },
      createEngineCallbacks: () => ({}),
      startMarketDataService: async () => ({ success: true }),
      fenceMarketDataService: async () => ({ drained: true }),
      invalidateStandaloneLedger: () => {},
      saveRegimeRunningFlag: (exchange, pair, isRunning) => { runningFlags.set(fundKey(exchange, pair), isRunning); },
    });
    return { regimeEngines, runningFlags, stops };
  };

  const mountRoute = async (client) => {
    const app = express();
    require('../src/routes/regime-routes')(app, { exchangeIPCMap: { [EXCHANGE]: client } });
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    onCleanup(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve(undefined))));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}/api/${EXCHANGE}/regime/stop`;
    return async (query = {}) => {
      const response = await fetch(`${base}?${new URLSearchParams(query)}`, { method: 'POST' });
      return { statusCode: response.status, body: await response.json() };
    };
  };

  const setup = async () => {
    mockConfigFiles();
    let side;
    const { client } = await connectReal((server) => { side = buildEngineSide(server); });
    return { ...side, stopRoute: await mountRoute(client) };
  };

  it('stops only the requested second fund and leaves the default fund running', async () => {
    const { regimeEngines, runningFlags, stops, stopRoute } = await setup();

    const res = await stopRoute({ pair: SECOND_FUND });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, exchange: EXCHANGE, pair: SECOND_FUND, stopped: true });
    assert.deepEqual(stops, [SECOND_FUND]);
    assert.equal(runningFlags.get(fundKey(EXCHANGE, SECOND_FUND)), false);
    assert.equal(runningFlags.get(fundKey(EXCHANGE, DEFAULT_FUND)), true);
    assert.equal(regimeEngines.has(fundKey(EXCHANGE, SECOND_FUND)), false);
    assert.equal(regimeEngines.has(fundKey(EXCHANGE, DEFAULT_FUND)), true);
  });

  it('returns 400 for an absent or empty pair and stops neither fund', async () => {
    const { runningFlags, stops, stopRoute } = await setup();

    for (const query of [{}, { pair: '' }]) {
      const res = await stopRoute(query);
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.body, { success: false, error: 'pair is required' });
    }

    assert.deepEqual(stops, []);
    assert.equal(runningFlags.get(fundKey(EXCHANGE, DEFAULT_FUND)), true);
    assert.equal(runningFlags.get(fundKey(EXCHANGE, SECOND_FUND)), true);
  });
});
