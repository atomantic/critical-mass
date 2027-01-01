// @ts-check
/**
 * Status demand (issue #3813): an engine builds the full `regime:status` once a
 * second only for funds a browser is watching. These tests cover the demand the
 * gateway sends over real sockets, and the 1 Hz tick of a real running engine
 * and a real stopped-fund market data service. The engine process wiring is in
 * tests/engine-ipc-startup.test.js.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-status-demand');

const { createRealtimeBus } = require('../src/gateway/realtime-bus');
const { createIPCServer } = require('../src/ipc/ipc-server');
const { createIPCClient } = require('../src/ipc/ipc-client');
const { statusDemandFor } = require('../src/ipc/status-demand');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createMarketDataService } = require('../src/engine/market-data-service');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');
const { getFreePort, until } = require('./helpers/ipc-command-harness');
const { useVirtualClock } = require('./virtual-clock');

const SECRET = 'status-demand-test';
const NOBODY = { clients: false, all: false, pairs: [] };

const engines = [];
after(() => {
  for (const engine of engines) { engine._test.setRunning(false); engine._test.clearTimers(); }
  isolated.cleanup();
});

describe('status demand levels', () => {
  it('streams until a gateway says what it needs, then follows the rooms', () => {
    assert.equal(statusDemandFor(null, 'BTC-USDC'), 'stream');
    assert.equal(statusDemandFor(NOBODY, 'BTC-USDC'), 'none');
    assert.equal(statusDemandFor({ ...NOBODY, clients: true }, 'BTC-USDC'), 'changes');
    assert.equal(statusDemandFor({ clients: true, all: false, pairs: ['ETH-USDC'] }, 'BTC-USDC'), 'changes');
    assert.equal(statusDemandFor({ clients: true, all: false, pairs: ['BTC-USDC'] }, 'BTC-USDC'), 'stream');
    assert.equal(statusDemandFor({ clients: true, all: false, pairs: ['BTC%2FUSD'] }, 'BTC/USD'), 'stream');
    assert.equal(statusDemandFor({ clients: true, all: true, pairs: [] }, 'BTC-USDC'), 'stream');
  });
});

describe('demand from the gateway to each engine', { timeout: 20_000 }, () => {
  /** A gateway (bus + one IPC client per engine) over real loopback sockets. */
  const setup = async (t) => {
    const startEngine = async (port) => {
      const server = createIPCServer(port, `engine-${port}`, { secret: SECRET });
      await server.start();
      t.after(() => server.stop());
      return server;
    };
    const ports = { coinbase: await getFreePort(), gemini: await getFreePort() };
    const servers = { coinbase: await startEngine(ports.coinbase), gemini: await startEngine(ports.gemini) };

    /** @type {any[]} */
    let clients = [];
    const httpServer = http.createServer();
    const bus = createRealtimeBus({
      httpServer,
      onStatusDemand: () => { for (const client of clients) client.sendStatusDemand(); },
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve(undefined)));
    const host = `127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (httpServer.address()).port}`;
    t.after(async () => {
      await bus.close();
      httpServer.close();
      httpServer.closeAllConnections();
    });

    const connectGateway = async () => {
      clients = Object.entries(ports).map(([name, port]) => createIPCClient(`ws://127.0.0.1:${port}`, name, {
        secret: SECRET, reconnectMin: 10, reconnectMax: 20, getStatusDemand: () => bus.statusDemand(name),
      }));
      const opened = clients;
      t.after(() => { for (const client of opened) client.disconnect(); });
      for (const client of opened) client.connect();
      await until(() => opened.every((client) => client.isConnected()), 'gateway IPC connections');
    };
    await connectGateway();

    const openTab = async () => {
      const ws = new WebSocket(`ws://${host}/realtime`);
      t.after(() => ws.close());
      await new Promise((resolve, reject) => {
        ws.addEventListener('message', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
      });
      const send = (type, room) => ws.send(JSON.stringify({ t: type, r: room }));
      return { sub: (room) => send('sub', room), unsub: (room) => send('unsub', room), close: () => ws.close() };
    };
    const expectDemand = (name, expected) => until(() => {
      try { assert.deepEqual(servers[name].getStatusDemand(), expected); return true; } catch { return false; }
    }, `${name} demand ${JSON.stringify(expected)}`);

    return { bus, servers, ports, startEngine, connectGateway, gateway: () => clients, openTab, expectDemand };
  };

  it('follows subscribe, a second tab, unsubscribe and socket close, for the engine concerned only', async (t) => {
    const { servers, openTab, expectDemand } = await setup(t);
    await expectDemand('coinbase', NOBODY);
    await expectDemand('gemini', NOBODY);

    const first = await openTab();
    await expectDemand('coinbase', { clients: true, all: false, pairs: [] });
    await expectDemand('gemini', { clients: true, all: false, pairs: [] });
    let geminiMessages = 0;
    servers.gemini.onStatusDemand(() => { geminiMessages += 1; });

    first.sub('regime:status:coinbase:BTC-USDC');
    await expectDemand('coinbase', { clients: true, all: false, pairs: ['BTC-USDC'] });
    const second = await openTab();
    second.sub('regime:status:coinbase:BTC-USDC');
    second.sub('regime:status:coinbase:ETH-USDC');
    await expectDemand('coinbase', { clients: true, all: false, pairs: ['BTC-USDC', 'ETH-USDC'] });

    first.close();
    second.unsub('regime:status:coinbase:ETH-USDC');
    await expectDemand('coinbase', { clients: true, all: false, pairs: ['BTC-USDC'] });
    assert.equal(geminiMessages, 0, 'an engine is not told about rooms of another exchange');

    second.sub('regime:status:all');
    await expectDemand('gemini', { clients: true, all: true, pairs: [] });
    second.close();
    await expectDemand('coinbase', NOBODY);
    await expectDemand('gemini', NOBODY);
  });

  it('is sent again after an engine restart and after a gateway restart', async (t) => {
    const { servers, ports, startEngine, connectGateway, gateway, openTab, expectDemand } = await setup(t);
    const watching = { clients: true, all: false, pairs: ['BTC-USDC'] };
    const tab = await openTab();
    tab.sub('regime:status:coinbase:BTC-USDC');
    await expectDemand('coinbase', watching);

    servers.coinbase.stop();
    servers.coinbase = await startEngine(ports.coinbase);
    assert.equal(servers.coinbase.getStatusDemand(), null, 'a new engine streams until it is told otherwise');
    await expectDemand('coinbase', watching);

    for (const client of gateway()) client.disconnect();
    await expectDemand('coinbase', null);
    const previous = [];
    servers.coinbase.onStatusDemand((before) => previous.push(before));
    await connectGateway();
    await expectDemand('coinbase', watching);
    assert.deepEqual(previous, [null], 'a gateway that has just connected knows nothing yet');
  });

  it('keeps the live gateway\'s demand when an older connection closes late, and streams for a client that never sends one', async (t) => {
    const { servers, ports, gateway, expectDemand } = await setup(t);
    await expectDemand('coinbase', NOBODY);
    const stale = gateway();

    const live = createIPCClient(`ws://127.0.0.1:${ports.coinbase}`, 'live', {
      secret: SECRET, getStatusDemand: () => ({ clients: true, all: true, pairs: [] }),
    });
    t.after(() => live.disconnect());
    live.connect();
    await expectDemand('coinbase', { clients: true, all: true, pairs: [] });
    let closed = false;
    servers.coinbase.onClientDisconnect(() => { closed = true; });
    for (const client of stale) client.disconnect();
    await until(() => closed, 'the older connection to close');
    assert.deepEqual(servers.coinbase.getStatusDemand(), { clients: true, all: true, pairs: [] });

    live.disconnect();
    await expectDemand('coinbase', null);
    const legacy = createIPCClient(`ws://127.0.0.1:${ports.coinbase}`, 'legacy', { secret: SECRET });
    t.after(() => legacy.disconnect());
    legacy.connect();
    await until(() => legacy.isConnected(), 'legacy client');
    assert.equal(servers.coinbase.getStatusDemand(), null);
  });
});

/** Shared by both tick suites: a demand the test sets, and what each callback received. */
const recorder = () => {
  const seen = { demand: 'none', samples: /** @type {any[]} */ ([]), statuses: /** @type {any[]} */ ([]) };
  return {
    seen,
    hooks: {
      onSample: ({ market, regime }) => seen.samples.push({ price: market.lastPrice, volume24h: market.volume24h, mode: regime.mode }),
      getStatusDemand: () => seen.demand,
    },
    onStatusUpdate: (status) => seen.statuses.push(status),
  };
};

describe('running fund 1 Hz tick', () => {
  const setup = (t, pair, { dryRun = false } = {}) => {
    const clock = useVirtualClock(t);
    const { seen, hooks, onStatusUpdate } = recorder();
    const engine = createRegimeEngine('coinbase', pair, { dryRun, productId: pair, strategy: { enabled: false } }, {
      onStatusUpdate, onMarketSample: hooks.onSample, getStatusDemand: hooks.getStatusDemand,
    });
    engines.push(engine);
    const orders = { total: 0, entries: 0, bodies: 0 };
    let builds = 0;
    if (!dryRun) {
      engine._test.setOrderExecutor({
        capabilities: { liveReconciliation: true },
        cancelAllEntries: async () => {},
        getPendingCounts: () => ({ ...orders }),
        getPendingOrdersList: () => [],
        getEffectiveStaleMs: () => { builds += 1; return 60_000; }, // read only by the full status build
      });
      // No entry may be placed by these ticks.
      engine._test.healthMonitor.enterSafeMode('test');
    }
    engine._test.setRunning(true);
    let price = 50_000;
    const tick = async (ms = 1000) => {
      await clock.advance(ms, ms);
      price += 1;
      engine._test.handleTicker({ price, bid: price - 1, ask: price + 1, volume24h: 10 });
    };
    return { engine, seen, orders, tick, builds: () => builds };
  };

  it('samples the market every second and builds no status while no browser is connected', async (t) => {
    const { engine, seen, orders, tick, builds } = setup(t, 'TICK-NONE');
    for (let i = 0; i < 3; i++) await tick();
    orders.total = 1;
    await tick();
    assert.equal(builds(), 0);
    const { mode } = engine.getStatus().regime;
    assert.deepEqual(seen.samples, [1, 2, 3, 4].map((n) => ({ price: 50_000 + n, volume24h: 10, mode })));
    assert.deepEqual(seen.statuses, []);
  });

  it('pushes an unwatched fund only when its orders, position or lifecycle change', async (t) => {
    const { engine, seen, orders, tick, builds } = setup(t, 'TICK-CHANGES');
    seen.demand = 'changes';
    await tick();
    assert.equal(seen.statuses.length, 1, 'the first tick reports the fund');
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(builds(), 1, 'price ticks build nothing');

    const position = engine._getPositionState();
    for (const [what, change] of /** @type {Array<[string, () => void]>} */ ([
      ['an order count', () => { orders.total = 1; orders.entries = 1; }],
      ['a held quantity', () => { position.totalAsset = 0.1; }],
      ['a take-profit id', () => { position.celestialBodies = [{ id: 'b', tier: 'moon', tpOrderId: 'tp-1', assetQty: 0.1, costBasis: 10, avgPrice: 100 }]; }],
      ['a replaced take-profit', () => { position.celestialBodies[0].tpOrderId = 'tp-2'; }],
      ['the lifecycle', () => { position.lifecycle = 'draining'; }],
    ])) {
      const before = seen.statuses.length;
      change();
      await tick();
      assert.equal(seen.statuses.length, before + 1, `${what} is pushed on the next tick`);
      await tick();
      assert.equal(seen.statuses.length, before + 1, `${what} is pushed once`);
    }
    assert.equal(seen.statuses.at(-1).lifecycle.lifecycle, 'draining');
  });

  it('streams a watched fund once a second', async (t) => {
    const { seen, tick } = setup(t, 'TICK-STREAM');
    seen.demand = 'stream';
    await tick();
    await tick(400);
    await tick(600);
    await tick();
    assert.deepEqual(seen.statuses.map((status) => status.isRunning), [true, true, true]);
    assert.equal(seen.samples.length, 3);
  });

  it('keeps the dry-run P&L that risk limits and saves read current with nobody watching', async (t) => {
    const { engine, seen, tick } = setup(t, 'TICK-DRYRUN', { dryRun: true });
    const executor = engine._test.getOrderExecutor();
    t.mock.method(executor, 'getSimulatedPnL', () => ({ realizedPnL: 12.5, realizedAssetPnL: 0.25 }));
    await tick();
    const { realizedPnL, realizedAssetPnL } = engine._getPositionState();
    assert.deepEqual({ realizedPnL, realizedAssetPnL }, { realizedPnL: 12.5, realizedAssetPnL: 0.25 });
    assert.deepEqual(seen.statuses, []);
  });
});

describe('stopped fund 1 Hz tick', () => {
  const setup = (t, pair) => {
    const clock = useVirtualClock(t);
    const { seen, hooks, onStatusUpdate } = recorder();
    const service = createMarketDataService('coinbase', pair);
    service.setOnStatusUpdate(onStatusUpdate, hooks);
    const dir = isolated.fundDir('coinbase', pair);
    fs.mkdirSync(dir, { recursive: true });
    const stateFile = path.join(dir, 'regime-state.json');
    const save = (position) => fs.writeFileSync(stateFile, JSON.stringify({ position: { ...createInitialRegimePositionState(), ...position } }));
    save({});
    let price = 100;
    const tick = async (ms = 1000) => {
      await clock.advance(ms, ms);
      price += 1;
      service._test.handleTicker({ price, bid: price - 1, ask: price + 1, volume24h: 7 });
    };
    return { service, seen, stateFile, save, tick, dir };
  };
  const body = (tpOrderId) => ({ id: 'b', tier: 'moon', tpOrderId, tpPrice: 120, assetQty: 1, costBasis: 100, avgPrice: 100, assetOnOrder: 1 });

  it('samples the market every second and reads no fund file while no browser is connected', async (t) => {
    const { seen, tick, dir } = setup(t, 'IDLE-NONE');
    const touched = [];
    for (const method of /** @type {const} */ (['statSync', 'readFileSync'])) {
      const original = fs[method];
      t.mock.method(fs, method, (/** @type {any} */ file, /** @type {any} */ options) => {
        if (String(file).startsWith(dir)) touched.push(file);
        return /** @type {any} */ (original)(file, options);
      });
    }
    for (let i = 0; i < 12; i++) await tick();
    assert.deepEqual(seen.samples, Array.from({ length: 12 }, (_, i) => ({ price: 101 + i, volume24h: 7, mode: 'HARVEST' })));
    assert.deepEqual(seen.statuses, []);
    assert.deepEqual(touched, []);
  });

  it('pushes an unwatched fund only when its saved files or open orders change', async (t) => {
    const { service, seen, save, tick, dir } = setup(t, 'IDLE-CHANGES');
    seen.demand = 'changes';
    await tick();
    for (let i = 0; i < 12; i++) await tick();
    assert.equal(seen.statuses.length, 1, 'price ticks build nothing');

    save({ celestialBodies: [body('tp-saved-late')], totalAsset: 1, totalCostBasis: 100 });
    await tick();
    assert.equal(seen.statuses.length, 2);
    assert.deepEqual(seen.statuses[1].pendingOrders.map((order) => order.orderId), ['tp-saved-late']);

    service._test.onOrderUpdate({ orderId: 'tp-saved-late', status: 'FILLED' });
    await tick();
    assert.equal(seen.statuses.length, 3, 'an order saved while unwatched is tracked at once');
    assert.deepEqual(seen.statuses[2].pendingOrders, []);

    fs.writeFileSync(path.join(dir, 'fill-ledger.json'), '{"version":1,"fills":[]}');
    await tick();
    await tick();
    assert.equal(seen.statuses.length, 4, 'a ledger write is pushed once');
  });

  for (const demand of ['stream', 'changes']) {
    it(`pauses only the status for an unreadable state file, logs once and resumes (${demand})`, async (t) => {
      const { seen, stateFile, save, tick } = setup(t, `IDLE-CORRUPT-${demand}`);
      const errors = [];
      t.mock.method(console, 'error', (message) => {
        if (/Stopped-fund status unavailable/.test(String(message))) errors.push(message);
      });
      seen.demand = demand;
      fs.writeFileSync(stateFile, '{ not valid json');
      await tick();
      await tick();
      await tick();
      assert.deepEqual(seen.statuses, []);
      assert.equal(seen.samples.length, 3, 'the chart keeps its samples');
      assert.equal(errors.length, 1);
      save({});
      await tick();
      assert.equal(seen.statuses.length, 1);
    });
  }
});
