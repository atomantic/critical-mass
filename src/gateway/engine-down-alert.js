// @ts-check
/**
 * Engine-down alert
 *
 * A dead or never-started engine leaves resting orders with nothing booking
 * fills or placing take-profits, so the operator is told once an engine has
 * stayed unreachable past a grace period, and once more when it comes back.
 */

// Covers a normal engine restart: kill timeout, PM2 restart delay and startup.
const ENGINE_DOWN_GRACE_MS = 120_000;

/**
 * @param {Object} deps
 * @param {(name: string) => boolean} deps.isRequired - Whether a fund on this exchange is meant to be running
 * @param {(name: string, message: string, data: {action: string}) => void} deps.alert
 * @param {(level: string, message: string) => void} deps.log
 * @param {number} [deps.graceMs]
 */
const createEngineDownAlert = ({ isRequired, alert, log, graceMs = ENGINE_DOWN_GRACE_MS }) => {
  /** @type {Map<string, NodeJS.Timeout>} */
  const timers = new Map();
  /** @type {Set<string>} engines with an alert not yet followed by a reconnect */
  const alerted = new Set();
  let stopped = false;

  const clear = (name) => {
    clearTimeout(timers.get(name));
    timers.delete(name);
  };

  const expire = (name) => {
    timers.delete(name);
    // An unreadable config must neither crash the gateway from a timer nor
    // silence the alert.
    let required = true;
    try {
      required = isRequired(name);
    } catch (err) {
      log('WARN', `Could not read required funds for ${name}, alerting anyway: ${err.message}`);
    }
    if (!required) return;
    alerted.add(name);
    alert(name, `Engine unreachable for ${Math.round(graceMs / 60_000)} min — funds are not being managed`, { action: 'engine-down' });
  };

  return {
    /** The engine is not connected: start the grace period unless one is running. */
    down: (name) => {
      if (stopped || timers.has(name) || alerted.has(name)) return;
      const timer = setTimeout(() => expire(name), graceMs);
      timer.unref?.(); // the listeners keep the gateway alive, not this
      timers.set(name, timer);
    },
    /** The engine connected. */
    up: (name) => {
      clear(name);
      if (alerted.delete(name)) alert(name, 'Engine reconnected', { action: 'engine-reconnected' });
    },
    /** Gateway shutdown: cancel pending alerts and ignore later disconnects. */
    stop: () => {
      stopped = true;
      for (const name of [...timers.keys()]) clear(name);
    },
  };
};

module.exports = { createEngineDownAlert, ENGINE_DOWN_GRACE_MS };
