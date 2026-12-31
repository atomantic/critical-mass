// @ts-check
'use strict';
// Turn termination signals into an AbortSignal, so a harness that owns detached
// children and temp directories can finish its own cleanup before exiting.
const os = require('node:os');

const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);

function trapSignals() {
  const controller = new AbortController();
  /** @type {typeof SIGNALS[number] | undefined} */
  let received;
  const handlers = SIGNALS.map((name) => {
    // Stays registered until release(): a repeated signal must not cut cleanup short.
    const handler = () => { received ??= name; controller.abort(); };
    process.on(name, handler);
    return /** @type {const} */ ([name, handler]);
  });
  return {
    signal: controller.signal,
    /** First signal received, if any. */
    get received() { return received; },
    /** Conventional 128+signal status, or undefined when not interrupted. */
    get exitCode() { return received && 128 + os.constants.signals[received]; },
    release() {
      for (const [name, handler] of handlers) process.off(name, handler);
    },
  };
}

module.exports = { trapSignals };
