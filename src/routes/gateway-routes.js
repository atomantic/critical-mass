// @ts-check
/**
 * Gateway process control routes.
 */

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createContextLogger } = require('../logger');

// Promisified child_process.execFile (argument array, no shell) for use in async routes
const execFileAsync = promisify(execFile);

// PM2 process names are passed as argv entries, but still constrain them.
const PM2_PROCESS_NAME_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const PM2_PREFLIGHT_TIMEOUT_MS = 10_000;

const gatewayRouteLogger = (route) => createContextLogger({ module: 'gateway-routes', route });

// Leaves time for the 202 response to reach the browser first.
const RESTART_DELAY_MS = 500;

/** Ask scripts/container-supervisor.js, the parent process, to restart only the gateway. */
const restartFromSupervisor = (res, logger) => {
  if (!process.connected) {
    logger.error('❌ 🔄 The container supervisor is not connected', { action: 'restart-preflight' });
    return res.status(503).json({ success: false, error: 'The gateway lost contact with the container supervisor — restart the container' });
  }
  res.status(202).json({ success: true, message: 'Restarting...' });
  setTimeout(() => {
    process.send({ type: 'restart' }, (err) => {
      if (err) logger.error(`❌ 🔄 Restart request failed err=${err.message}`, { action: 'restart-exec', error: err.message });
    });
  }, RESTART_DELAY_MS);
};

module.exports = (app) => {
  app.post('/api/gateway/restart', async (req, res) => {
    if (process.env.CRITICAL_MASS_SUPERVISOR === '1') {
      const logger = gatewayRouteLogger('/api/gateway/restart');
      logger.info('ℹ️ 🔄 Gateway restart requested via API', { action: 'restart' });
      return restartFromSupervisor(res, logger);
    }

    const processName = process.env.PM2_PROCESS_NAME ?? 'critical-mass';
    const logger = gatewayRouteLogger('/api/gateway/restart');

    logger.info('ℹ️ 🔄 PM2 restart requested via API', { action: 'restart', processName });

    if (!PM2_PROCESS_NAME_RE.test(processName)) {
      logger.error('❌ 🔄 PM2_PROCESS_NAME contains unsupported characters', { action: 'restart-preflight', processName });
      return res.status(500).json({ success: false, error: 'PM2_PROCESS_NAME is invalid — fix the server configuration' });
    }

    // Pre-flight check: verify PM2 is managing this process
    try {
      // A wedged PM2 daemon would otherwise hold this request open forever.
      await execFileAsync('pm2', ['describe', processName], { timeout: PM2_PREFLIGHT_TIMEOUT_MS });
    } catch (err) {
      const errorMsg = err.killed
        ? `PM2 did not respond within ${PM2_PREFLIGHT_TIMEOUT_MS / 1000}s — check the PM2 daemon on the host, then retry`
        : 'PM2 is not managing this process — restart it from the host (see README)';
      logger.error(`❌ 🔄 PM2 pre-flight check failed code=${err.code} err=${err.message}`, {
        action: 'restart-preflight',
        processName,
        error: err.message,
        exitCode: err.code,
      });
      return res.status(503).json({ success: false, error: errorMsg });
    }

    // Pre-flight passed, respond with 202 Accepted
    res.status(202).json({ success: true, message: 'Restarting...' });

    // Schedule the actual restart with error logging
    setTimeout(() => {
      execFile('pm2', ['restart', processName], (err, stdout, stderr) => {
        if (err) {
          const firstLine = stderr?.split('\n')[0] || err.message || 'Unknown error';
          logger.error(`❌ 🔄 PM2 restart failed code=${err.code} stderr=${firstLine}`, {
            action: 'restart-exec',
            processName,
            exitCode: err.code,
            error: err.message,
            stderr,
          });
        } else {
          logger.info('ℹ️ ✅ 🔄 PM2 restart succeeded', {
            action: 'restart-exec',
            processName,
          });
        }
      });
    }, RESTART_DELAY_MS);
  });
};
