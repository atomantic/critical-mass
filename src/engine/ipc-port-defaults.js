// @ts-check
/**
 * IPC port resolution for the gateway and exchange engines.
 *
 * PM2 and standalone processes share the exchange topology defaults, so a
 * missing override never sends an IPC client to the gateway or Vite dev
 * server (issue #690).
 *
 * Pure and side-effect-free — unlike requiring an `engines/*.js` file, this
 * module never starts an IPC server or binds a port, so it can be required
 * directly by tests.
 */

const exchanges = require('../config/exchanges');

/** @type {Record<string, string>} */
const IPC_PORT_ENV_VAR = Object.fromEntries(exchanges.map(({ name, portEnv }) => [name, portEnv]));

/** @type {Record<string, number>} */
const IPC_PORT_DEFAULT = Object.fromEntries(exchanges.map(({ name, ipcPort }) => [name, ipcPort]));

/**
 * Resolve the IPC port for one exchange engine: its own `*_IPC_PORT` env var
 * when set to a positive integer, otherwise the registered default.
 * @param {string} exchange - 'coinbase' | 'gemini' | 'cryptocom'
 * @param {NodeJS.ProcessEnv} [env] - defaults to `process.env`; pass a plain object in tests
 * @returns {number}
 */
function resolveIpcPort(exchange, env = process.env) {
  const envVar = IPC_PORT_ENV_VAR[exchange];
  const fallback = IPC_PORT_DEFAULT[exchange];
  if (!envVar || !fallback) {
    throw new Error(`resolveIpcPort: unknown exchange "${exchange}"`);
  }
  const parsed = parseInt(env[envVar], 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

module.exports = { resolveIpcPort, IPC_PORT_ENV_VAR, IPC_PORT_DEFAULT };
