// @ts-check
/**
 * Logging entry point for `src/`. Re-exports the console loggers so the
 * modules that `require('./logger')` keep one import path.
 */
const { log, createContextLogger } = require('./console-logger');

module.exports = {
  log,
  createContextLogger,
};
