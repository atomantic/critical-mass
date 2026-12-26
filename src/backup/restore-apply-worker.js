// @ts-check
/**
 * Worker-thread entrypoint for transactional restore file application.
 *
 * Runs the existing synchronous `applyStagedFilesOwned` transaction off the
 * gateway main thread so disk I/O and fsync calls never stall health checks,
 * WebSocket heartbeats, or unaffected exchanges.
 */

const { parentPort, workerData } = require('node:worker_threads');
const { applyStagedFilesOwned } = require('./restore-apply');
const { isRestoreSkippedPath } = require('./backup-common');

if (!parentPort) {
  throw new Error('restore-apply-worker must run inside a worker thread');
}

const {
  dataDir,
  stageDir,
  filename = 'archive',
  absent = [],
  skippedPaths = null,
  skipOptions = null,
} = workerData || {};

const skippedSet = Array.isArray(skippedPaths) ? new Set(skippedPaths) : null;

/** @type {(name: string, isRoot: boolean, rel: string) => boolean} */
const skip = (name, isRoot, rel) =>
  Boolean(skippedSet?.has(rel))
  || Boolean(skipOptions && isRestoreSkippedPath(name, isRoot, rel, skipOptions));

/** @type {(level: 'info' | 'warn' | 'error') => (message: string, meta?: Object) => void} */
const forwardLog = (level) => (message, meta) => {
  parentPort.postMessage({ type: 'log', level, message, meta });
};

const logger = {
  info: forwardLog('info'),
  warn: forwardLog('warn'),
  error: forwardLog('error'),
};

const result = applyStagedFilesOwned({
  dataDir,
  stageDir,
  filename,
  absent,
  skip,
  logger,
});

parentPort.postMessage({ type: 'result', value: result });
parentPort.close();
