// @ts-check
/**
 * Is a fund's engine (or the gateway) live right now?
 *
 * The CLI's DCA commands use checkGatewayStopped / claimGatewayListeners below
 * because a live writer owns the fund's files. The buy-to-sell relink script
 * uses checkExchangeEngineStopped / claimExchangeEnginePort for the same reason.
 *
 * Operator repair scripts must never write `fill-ledger.json` or
 * `regime-state.json` under a running engine — it holds both in memory and
 * rewrites them on its own timer, silently discarding the repair (AGENTS.md).
 *
 * `regime-engine-running.json` looks like a heartbeat and is not one: it is
 * written once on start (`{"running":true,...}`) and once on stop
 * (the engine writes it on start and again on stop), so its mtime is the *start* time.
 * Treating a stale mtime as "stopped" green-lights a repair under an engine
 * that has simply been up a while, and treating an ABSENT file as "stopped" is
 * worse still — the file is missing on any fund whose directory was recreated,
 * which is exactly the situation a repair script is called for.
 */

const net = require('net');

const { resolveListenHosts } = require('../gateway/gateway-listen');
const { PORTS } = require('../../ecosystem.config.cjs');
const exchanges = require('../config/exchanges');

const RUNNING_FLAG = 'regime-engine-running.json';
const LOOPBACK = '127.0.0.1';

/**
 * Does something accept TCP connections on `port`? Proves an engine process is
 * alive for that exchange even when the fund's flag is missing.
 * @param {number} port
 * @param {number} [timeoutMs]
 * @param {string} [host]
 * @returns {Promise<boolean>}
 */
const isPortListening = (port, timeoutMs = 750, host = LOOPBACK) => new Promise((resolve) => {
  const socket = new net.Socket();
  const done = (result) => {
    // Keep an error sink: a late ECONNRESET / ERR_SOCKET_CLOSED during teardown
    // would otherwise be an unhandled 'error' event and kill the repair script
    // mid-run. removeAllListeners() with no replacement is what did that.
    socket.removeAllListeners('connect');
    socket.removeAllListeners('timeout');
    socket.removeAllListeners('error');
    socket.on('error', () => {});
    socket.destroy();
    resolve(result);
  };
  socket.setTimeout(timeoutMs);
  socket.once('connect', () => done(true));
  socket.once('timeout', () => done(false));
  socket.once('error', () => done(false));
  socket.connect(port, host);
});

/**
 * The valid ports among the candidates, deduplicated.
 * @param {...number} candidates
 * @returns {number[]}
 */
const validPorts = (...candidates) =>
  [...new Set(candidates.filter(port => Number.isInteger(port) && port > 0))];

/**
 * The first host:port in `hosts` x `ports` that accepts connections, or null.
 * @param {string[]} hosts
 * @param {number[]} ports
 * @returns {Promise<{host: string, port: number} | null>}
 */
const findListener = async (hosts, ports) => {
  for (const host of hosts) {
    for (const port of ports) {
      if (await isPortListening(port, 750, host)) return { host, port };
    }
  }
  return null;
};

/**
 * Hold each host:port with a listener that drops every connection, so nothing
 * else can bind it until `release`. A failed bind releases what was already
 * held and reports which address refused.
 * @param {string[]} hosts
 * @param {number[]} ports
 * @param {string} holder - who a refusal names, e.g. 'the gateway'
 * @returns {Promise<{claimed: true, release: () => Promise<void>} | {claimed: false, reason: string}>}
 */
const holdListeners = async (hosts, ports, holder) => {
  const servers = [];
  const release = async () => {
    await Promise.all(servers.splice(0).map(server => /** @type {Promise<void>} */ (new Promise(resolve => server.close(() => resolve())))));
  };
  for (const host of hosts) {
    for (const port of ports) {
      const server = net.createServer(socket => socket.destroy());
      try {
        await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, host, resolve);
        }));
      } catch (err) {
        await release();
        return {
          claimed: false,
          reason: err.code === 'EADDRINUSE'
            ? `${holder} (or another CLI write) holds ${host}:${port}`
            : `cannot claim the ${holder} address ${host}:${port} (${err.code || err.message})`,
        };
      }
      // Never keep the CLI alive on its own; work in flight does that.
      server.unref();
      servers.push(server);
    }
  }
  return { claimed: true, release };
};

/**
 * $PORT and the PM2 port, deduplicated, valid ports only.
 * @param {number} defaultPort
 * @returns {number[]}
 */
const gatewayPorts = (defaultPort) => validPorts(Number(process.env.PORT), defaultPort);

/**
 * Is the gateway down? While it runs it owns its data writers (Convert DCA
 * serializes each fund's state.json under a process-local lock), so a second
 * process writing the same files races it.
 * Probes loopback (bound in every default topology) plus any explicit HOST,
 * on both $PORT and the PM2 port: a shell PORT meant for another app must not
 * make the check fail open.
 * @param {{defaultPort?: number}} [options] - defaultPort overrides the PM2 port (tests)
 * @returns {Promise<{safe: boolean, reason: string}>}
 */
const checkGatewayStopped = async ({ defaultPort = PORTS.API } = {}) => {
  const ports = gatewayPorts(defaultPort);
  const explicit = (process.env.HOST || '').split(',').map(h => h.trim())
    .filter(h => h && h !== '0.0.0.0' && h !== '::');
  const listener = await findListener([...new Set([LOOPBACK, ...explicit])], ports);
  if (listener) {
    return { safe: false, reason: `the gateway is accepting connections on ${listener.host}:${listener.port}` };
  }
  return { safe: true, reason: `no gateway is listening on port ${ports.join(' or ')}` };
};

/**
 * Hold the gateway's listen addresses for the whole CLI write. A probe alone
 * is a point-in-time answer; the gateway binds before it starts any writer and
 * exits when a bind fails (src/gateway/gateway-app.js), so while these listeners are held no
 * gateway can start a DCA cycle, and a second CLI write is refused too. Binds
 * every host the gateway could pick (remote listening allowed: a superset) on
 * $PORT and the PM2 port. Call after checkGatewayStopped — a held loopback
 * listener would answer that probe itself.
 * @param {{defaultPort?: number, hosts?: string[]}} [options]
 * @returns {Promise<{claimed: true, release: () => Promise<void>} | {claimed: false, reason: string}>}
 */
const claimGatewayListeners = ({ defaultPort = PORTS.API, hosts = resolveListenHosts(process.env.HOST) } = {}) =>
  holdListeners(hosts, gatewayPorts(defaultPort), 'the gateway');

/**
 * The registered entry for an exchange name (src/config/exchanges.js).
 * @param {string} exchange
 * @returns {{name: string, ipcPort: number, portEnv: string}}
 */
const exchangeEntry = (exchange) => {
  const entry = exchanges.find(e => e.name === exchange);
  if (!entry) throw new Error(`unknown exchange "${exchange}"`);
  return entry;
};

/**
 * The IPC ports one exchange engine can bind on loopback: `*_IPC_PORT` when set
 * to a positive integer (the engine's resolveIpcPort reads the same variable and
 * parses it the same way), plus the registered default. PM2 starts the engine
 * on the registered default, so that is the port a managed engine holds.
 * @param {string} exchange
 * @param {number} defaultPort
 * @returns {number[]}
 */
const exchangePorts = (exchange, defaultPort) => {
  const { portEnv } = exchangeEntry(exchange);
  return validPorts(parseInt(process.env[portEnv] || '', 10), defaultPort);
};

/**
 * Is the exchange's engine down? An engine binds its IPC port on 127.0.0.1
 * before it loads any ledger or regime state (engine-main.js `ipcServer.start()`,
 * which exits the process on EADDRINUSE), so a live engine shows up here as an
 * accepted connection. Probes both the env-configured port and the registered
 * default. Covers the PM2 topology; an engine started by hand with the legacy
 * EXCHANGE_IPC_PORT variable and no matching `*_IPC_PORT` is not probed.
 * @param {string} exchange - 'coinbase' | 'gemini' | 'cryptocom'
 * @param {{defaultPort?: number}} [options] - defaultPort overrides the registered port (tests)
 * @returns {Promise<{safe: boolean, reason: string}>}
 */
const checkExchangeEngineStopped = async (exchange, { defaultPort = exchangeEntry(exchange).ipcPort } = {}) => {
  const ports = exchangePorts(exchange, defaultPort);
  const listener = await findListener([LOOPBACK], ports);
  if (listener) {
    return { safe: false, reason: `the ${exchange} engine is accepting connections on ${listener.host}:${listener.port}` };
  }
  return { safe: true, reason: `no ${exchange} engine is listening on port ${ports.join(' or ')}` };
};

/**
 * Hold the exchange engine's loopback IPC ports for the whole CLI write. The
 * engine cannot bind a port that is held, so a starting engine exits before it
 * loads its ledger, and a second CLI write is refused too. Call after
 * checkExchangeEngineStopped, and release in `finally`.
 * @param {string} exchange
 * @param {{defaultPort?: number}} [options] - defaultPort overrides the registered port (tests)
 * @returns {Promise<{claimed: true, release: () => Promise<void>} | {claimed: false, reason: string}>}
 */
const claimExchangeEnginePort = (exchange, { defaultPort = exchangeEntry(exchange).ipcPort } = {}) =>
  holdListeners([LOOPBACK], exchangePorts(exchange, defaultPort), `the ${exchange} engine`);

module.exports = {
  RUNNING_FLAG,
  checkGatewayStopped,
  claimGatewayListeners,
  checkExchangeEngineStopped,
  claimExchangeEnginePort,
  isPortListening,
};
