'use strict';
// Run the real gateway in an external, credential-free application copy. Only
// synthetic engine handlers and public-market seeding are substituted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const exchanges = require('../../src/config/exchanges');
const ROOT = path.resolve(__dirname, '../..');
const FUNDS = [['coinbase', 'BTC-USDC'], ['coinbase', 'ETH-USDC'], ['gemini', 'BTCUSD'], ['cryptocom', 'CRO_USD']];

function syntheticFills(count, startMs = Date.UTC(2025, 0, 1)) {
  const fills = [];
  for (let i = 0; i < count; i++) {
    const cycle = Math.floor(i / 10) + 1;
    const sell = i % 10 === 9;
    fills.push({
      tradeId: `synthetic-trade-${i}`,
      orderId: `synthetic-${i}`,
      side: sell ? 'sell' : 'buy',
      price: 50000 + (i % 500),
      size: 0.001,
      quoteAmount: (50000 + (i % 500)) * 0.001,
      fee: 0.1,
      netFee: 0.1,
      timestamp: startMs + i * 60000,
      cycleId: `cycle-${cycle}`,
    });
  }
  return fills;
}

const freePort = async () => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  await new Promise(resolve => server.close(resolve));
  return port;
};
const childEnv = () => Object.fromEntries(['PATH', 'SystemRoot', 'TMPDIR'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
async function stopChild(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await done;
  clearTimeout(timer);
}
/**
 * @param {{ fills?: number, buildUi?: boolean, signal?: AbortSignal, viteBin?: string }} [options]
 *   viteBin replaces the installed Vite CLI, so tests need no admin dependencies.
 */
async function startBrowserFixture({ fills = 30000, buildUi = true, signal = undefined, viteBin = undefined } = {}) {
  signal?.throwIfAborted();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-browser-perf-'));
  const engines = [];
  let build;
  let gateway;
  let feed;
  const stop = async () => {
    clearInterval(feed);
    await stopChild(build);
    await stopChild(gateway);
    await Promise.all(engines.map(engine => engine.stop()));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    for (const file of ['server.js', 'package.json', 'ecosystem.config.cjs', 'config.example.json', 'src', 'shared']) {
      fs.cpSync(path.join(ROOT, file), path.join(dir, file), { recursive: true });
    }
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(dir, 'node_modules'), 'dir');
    if (buildUi) {
      fs.mkdirSync(path.join(dir, 'admin'));
      for (const file of ['src', 'public', 'index.html', 'package.json', 'vite.config.js', 'tailwind.config.js', 'postcss.config.js']) {
        if (fs.existsSync(path.join(ROOT, 'admin', file))) fs.cpSync(path.join(ROOT, 'admin', file), path.join(dir, 'admin', file), { recursive: true });
      }
      if (!viteBin) fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'admin/node_modules')), path.join(dir, 'admin/node_modules'), 'dir');
      // Fixture-only introspection; production bundles never expose this handle.
      fs.appendFileSync(path.join(dir, 'admin/src/main.jsx'), '\nimport { getRealtimeClient } from "./lib/realtime"; window.__perfSocket = getRealtimeClient;\n');
      build = spawn(process.execPath, [viteBin || path.join(dir, 'admin/node_modules/vite/bin/vite.js'), 'build'], { cwd: path.join(dir, 'admin'), env: childEnv(), stdio: 'ignore' });
      if ((await once(build, 'exit', { signal }))[0] !== 0) throw new Error('fixture UI build failed');
    } else {
      fs.mkdirSync(path.join(dir, 'admin/dist'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'admin/dist/index.html'), '<!doctype html><title>Synthetic audit fixture</title>');
    }
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.example.json'), 'utf8'));
    config.exchanges = {};
    for (const [exchange, pair] of FUNDS) {
      config.exchanges[exchange] ||= { pairs: {} };
      config.exchanges[exchange].pairs[pair] = { productId: pair, enabled: false, dryRun: true, dcaStrategy: 'regime', totalAllocation: 10000, regime: { depositedCapital: 10000 } };
    }
    config.global = { simpleDcaEnabled: false, backup: { enabled: false }, sentinel: { enabled: false } };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
    fs.mkdirSync(path.join(dir, 'data'));
    const ledger = syntheticFills(fills).map(fill => ({ ...fill, rawExchangeResponse: 'synthetic-detail-only'.repeat(10) }));
    require(path.join(dir, 'src/logger')).createContextLogger = () => ({ info() {}, warn() {}, error() {} });
    const { createIPCServer } = require(path.join(dir, 'src/ipc/ipc-server'));
    const { createTransactionsReadView } = require(path.join(dir, 'src/ledger/transactions-regime-query'));
    const { createFillLedger } = require(path.join(dir, 'src/ledger/fill-ledger'));
    const { resolveFundPath, withFundDataDirOverride } = require(path.join(dir, 'src/config/fund-paths'));
    const views = new Map();
    const storedRows = new Map();
    for (const [exchange, pair] of FUNDS) {
      const fundDir = resolveFundPath(path.join(dir, 'data', exchange), pair);
      fs.mkdirSync(fundDir, { recursive: true });
      fs.writeFileSync(path.join(fundDir, 'fill-ledger.json'), JSON.stringify(ledger));
      // Read the stored schema, not an in-memory stub that can conceal drift.
      const stored = createFillLedger(exchange, pair, pair, { quiet: true });
      withFundDataDirOverride(exchange, pair, fundDir, () => stored.load());
      storedRows.set(`${exchange}:${pair}`, stored.getAllFills());
      views.set(`${exchange}:${pair}`, createTransactionsReadView(() => stored.getAllFills(), () => 'synthetic-1'));
    }
    const ipcSecret = require('node:crypto').randomBytes(32).toString('hex');
    const env = { ...childEnv(), CRITICAL_MASS_IPC_SECRET: ipcSecret };
    for (const { name: exchange, portEnv } of exchanges) {
      const port = await freePort();
      env[portEnv] = String(port);
      const engine = createIPCServer(port, `perf-${exchange}`, { secret: ipcSecret });
      engines.push(engine);
      const viewFor = pair => views.get(`${exchange}:${pair || FUNDS.find(fund => fund[0] === exchange)[1]}`);
      engine.onRequest('regime:fills', (query, _exchange, pair) => query.paged ? viewFor(pair).query(query) : ({ fills: storedRows.get(`${exchange}:${pair || FUNDS.find(fund => fund[0] === exchange)[1]}`) }));
      engine.onRequest('regime:fills:cycles', (query, _exchange, pair) => viewFor(pair).aggregates(query));
      engine.onRequest('regime:chart-data', () => ({ priceHistory: [], atrHistory: [], regimeHistory: [] }));
      engine.onRequest('regime:update-config', () => ({ success: true }));
      engine.onRequest('regime:status', () => ({ success: true, status: { isRunning: false, isDryRun: true, market: { lastPrice: 50000 }, health: { mode: 'STOPPED' }, position: {} } }));
      engine.onRequest('regime:manual-trades', () => ({ success: true, trades: [] }));
      await engine.start();
    }
    let sequence = 0;
    const publishStatus = (hold = false) => {
      for (const [index, [exchange, pair]] of FUNDS.entries()) {
        const engine = engines[exchanges.findIndex(entry => entry.name === exchange)];
        engine.broadcast('regime:status', {
          exchange, pair, status: { isRunning: false, isDryRun: true, market: { lastPrice: 61000 + index * 1000 + sequence }, health: { mode: 'STOPPED' }, position: {} },
        }, { hold });
      }
      sequence++;
    };
    // Let the gateway learn the initial compact state on IPC connect, before
    // the browser measures an idle window of price-only ticks.
    publishStatus(true);
    // Seeding public candles and starting prediction workers are outside this
    // scenario. Block outbound HTTP and WebSockets as well, so new startup work fails closed.
    fs.writeFileSync(path.join(dir, 'perf-preload.cjs'), `
      const cache = require('./src/storage/candle-cache');
      const original = cache.createCandleCache;
      cache.createCandleCache = (...args) => ({ ...original(...args), seedAll: async () => {} });
      const adapters = require('./src/adapters');
      const getAdapter = adapters.getAdapter;
      adapters.getAdapter = (...args) => {
        const adapter = getAdapter(...args);
        adapter.getCandles = async () => [];
        return adapter;
      };
      const updown = require('./src/updown/updown-service');
      const create = updown.createUpDownService;
      updown.createUpDownService = (...args) => ({ ...create(...args), start: async () => {} });
      const feed = require('./src/btc-feed/btc-feed-service');
      const createFeed = feed.createBtcFeedService;
      feed.createBtcFeedService = (...args) => ({ ...createFeed(...args), start() {} });
      global.fetch = async () => { throw new Error('fixture outbound fetch disabled'); };
      const ipcPorts = () => require('./src/config/exchanges').map(({ portEnv }) => process.env[portEnv]);
      const NativeWebSocket = globalThis.WebSocket;
      globalThis.WebSocket = class extends NativeWebSocket {
        constructor(url, ...args) {
          const { hostname, port } = new URL(url);
          if (hostname !== '127.0.0.1' || !ipcPorts().includes(port)) throw new Error('fixture outbound WebSocket disabled');
          super(url, ...args);
        }
      };
      for (const name of ['http', 'https']) {
        const transport = require(name);
        for (const method of ['request', 'get']) {
          const original = transport[method];
          transport[method] = (options, ...args) => {
            const host = options?.hostname || options?.host;
            if (host !== '127.0.0.1' || !ipcPorts().includes(String(options.port))) throw new Error('fixture outbound HTTP disabled');
            return original(options, ...args);
          };
        }
      }
    `);
    const port = await freePort();
    gateway = spawn(process.execPath, ['--require', './perf-preload.cjs', 'server.js'], {
      cwd: dir, env: { ...env, PORT: String(port), HOST: '127.0.0.1' }, stdio: 'ignore',
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 200; i++) {
      if (gateway.exitCode !== null) throw new Error('isolated gateway exited');
      try { ready = (await fetch(`${baseUrl}/api/auth/session`, { signal })).ok; } catch { /* still starting */ }
      if (ready) break;
      await pause(50, undefined, { signal });
    }
    if (!ready) throw new Error('isolated gateway startup timed out');
    // Enroll only in the disposable fixture. The browser subsequently uses the
    // ordinary sign-in form, rather than a bearer or authentication bypass.
    const password = require('node:crypto').randomBytes(24).toString('hex');
    const enrolled = await fetch(`${baseUrl}/api/auth/password`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }), signal });
    if (!enrolled.ok) throw new Error('fixture enrollment failed');
    feed = setInterval(publishStatus, 1000);
    return { dir, baseUrl, password, stop, funds: FUNDS }; 
  } catch (error) {
    await stop();
    throw error;
  }
}
module.exports = { startBrowserFixture, stopChild, freePort, FUNDS };
