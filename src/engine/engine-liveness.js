// @ts-check
/**
 * Is a fund's engine (or the gateway) live right now?
 *
 * The CLI's DCA commands use checkGatewayStopped / claimGatewayListeners below
 * because a live writer owns the fund's files.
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

const RUNNING_FLAG = 'regime-engine-running.json';

/**
 * Does something accept TCP connections on `port`? Proves an engine process is
 * alive for that exchange even when the fund's flag is missing.
 * @param {number} port
 * @param {number} [timeoutMs]
 * @param {string} [host]
 * @returns {Promise<boolean>}
 */
const isPortListening = (port, timeoutMs = 750, host = '127.0.0.1') => new Promise((resolve) => {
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
 * $PORT and the PM2 port, deduplicated, valid ports only.
 * @param {number} defaultPort
 * @returns {number[]}
 */
const gatewayPorts = (defaultPort) =>
  [...new Set([Number(process.env.PORT) || 0, defaultPort].filter(port => Number.isInteger(port) && port > 0))];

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
  for (const host of new Set(['127.0.0.1', ...explicit])) {
    for (const port of ports) {
      if (await isPortListening(port, 750, host)) {
        return { safe: false, reason: `the gateway is accepting connections on ${host}:${port}` };
      }
    }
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
const claimGatewayListeners = async ({ defaultPort = PORTS.API, hosts = resolveListenHosts(process.env.HOST) } = {}) => {
  const servers = [];
  const release = async () => {
    await Promise.all(servers.splice(0).map(server => /** @type {Promise<void>} */ (new Promise(resolve => server.close(() => resolve())))));
  };
  for (const host of hosts) {
    for (const port of gatewayPorts(defaultPort)) {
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
            ? `the gateway (or another CLI write) holds ${host}:${port}`
            : `cannot claim the gateway address ${host}:${port} (${err.code || err.message})`,
        };
      }
      // Never keep the CLI alive on its own; work in flight does that.
      server.unref();
      servers.push(server);
    }
  }
  return { claimed: true, release };
};

module.exports = { RUNNING_FLAG, checkGatewayStopped, claimGatewayListeners, isPortListening };
