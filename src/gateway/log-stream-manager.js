// @ts-check
/**
 * Log viewer streams: follow and flush the log files the process supervisor
 * writes for each app (PM2 on native installs, scripts/container-supervisor.js
 * in the container image).
 */
const { truncate } = require('node:fs/promises');
const path = require('node:path');
const { createLogTail } = require('./log-tail');

// CSI (ESC/[ or 0x9B) + OSC (ESC]…BEL/ST). Own the helper — no strip-ansi dep.
const ANSI_RE = /(?:\u001B|\u009B)(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const stripAnsi = (text) => text.replace(ANSI_RE, '');

// Cap each `logs:batch` frame so a single huge chunk stays bounded while
// avoiding per-line RFC 6455 framing overhead during tail replay and bursts.
const MAX_BATCH_LINES = 500;

/** @typedef {{ outFile: string, errorFile: string }} LogFiles */

/**
 * The log files of each app in ecosystem.config.cjs that sets them. PM2 and
 * the container supervisor both resolve these paths against the app's `cwd`.
 * @param {{ name: string, cwd: string, out_file?: string, error_file?: string }[]} apps
 * @returns {Map<string, LogFiles>}
 */
const getLogFilesByProcess = (apps) => {
  const files = new Map();
  for (const { name, cwd, out_file, error_file } of apps) {
    if (out_file && error_file) files.set(name, { outFile: path.resolve(cwd, out_file), errorFile: path.resolve(cwd, error_file) });
  }
  return files;
};

/** Empty a log in place; the writer keeps appending to the same file. @param {string} file */
const truncateLog = async (file) => {
  try {
    await truncate(file, 0);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

/** Registry of active log tails by socket id, and of running flushes by process name. */
const createLogStreamRegistry = () => {
  /** @type {Map<string, { tail: { stop: () => void }, processName: string }>} */
  const streams = new Map();
  /** @type {Map<string, Map<string, (success: boolean, reason: string | null) => void>>} */
  const flushes = new Map();

  /**
   * A request made while the same process is being flushed joins that flush,
   * and each socket gets exactly one result.
   * @param {string} processName @param {LogFiles} files @param {string} key
   * @param {(success: boolean, reason: string | null) => void} onResult
   */
  const flush = (processName, { outFile, errorFile }, key, onResult) => {
    const active = flushes.get(processName);
    if (active) {
      active.set(key, onResult);
      return;
    }
    const waiters = new Map([[key, onResult]]);
    flushes.set(processName, waiters);
    const settle = (success, reason) => {
      flushes.delete(processName);
      for (const done of waiters.values()) done(success, reason);
    };
    Promise.all([truncateLog(outFile), truncateLog(errorFile)])
      .then(() => settle(true, null), (error) => settle(false, error.code ?? error.message));
  };

  /** Remove and stop the stream of a socket. A stopped tail reports nothing more. @param {string} key */
  const stop = (key) => {
    const entry = streams.get(key);
    if (!entry) return null;
    entry.tail.stop();
    streams.delete(key);
    return entry;
  };

  /** Start a stream for a socket in place of its current one. */
  const start = (key, processName, tail) => {
    stop(key);
    streams.set(key, { tail, processName });
  };

  const get = (key) => streams.get(key);
  const entries = () => streams.entries();

  // Gateway shutdown: stop every tail and drop unreported flush results.
  const stopAll = () => {
    for (const key of [...streams.keys()]) stop(key);
    for (const waiters of flushes.values()) waiters.clear();
  };

  return { start, stop, get, entries, flush, stopAll };
};

/**
 * Wires the `logs:subscribe` / `logs:unsubscribe` / `logs:flush` handlers
 * for one connected socket. Only the processes in `logFilesByProcess` can be
 * read or flushed.
 * @param {{
 *   socket: any, registry: ReturnType<typeof createLogStreamRegistry>,
 *   log: (level: string, message: string) => void, logFilesByProcess: Map<string, LogFiles>
 * }} options
 */
const registerLogStreamHandlers = ({ socket, registry, log, logFilesByProcess }) => {
  // Socket payloads are untrusted JSON. Validate before destructuring or
  // coercing values, so a malformed request gets a logs:error reply instead
  // of a handler exception.
  const requestedFiles = (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.processName !== 'string') {
      socket.emit('logs:error', { error: 'Invalid log request: processName must be a string' });
      return null;
    }
    const files = logFilesByProcess.get(payload.processName);
    if (!files) {
      socket.emit('logs:error', { error: `Invalid process: ${payload.processName}` });
      return null;
    }
    return files;
  };

  socket.on('logs:subscribe', (payload) => {
    const files = requestedFiles(payload);
    if (!files) return;
    const { processName, lines } = payload;
    if (lines !== undefined && typeof lines !== 'number' && typeof lines !== 'string') {
      socket.emit('logs:error', { error: 'Invalid log request: lines must be a number or string' });
      return;
    }
    const tailLines = Math.min(Math.max(parseInt(String(lines), 10) || 500, 1), 5000);

    const tail = createLogTail({
      files: [{ file: files.outFile, type: 'stdout' }, { file: files.errorFile, type: 'stderr' }],
      lines: tailLines,
      onLines: (type, rawLines) => {
        const cleaned = rawLines.map(stripAnsi).filter((line) => line.trim());
        const timestamp = Date.now();
        for (let i = 0; i < cleaned.length; i += MAX_BATCH_LINES) {
          socket.emit('logs:batch', { processName, type, timestamp, lines: cleaned.slice(i, i + MAX_BATCH_LINES) });
        }
      },
      onError: (error) => {
        registry.stop(socket.id);
        const message = `cannot read the log files (${error.code ?? error.message})`;
        socket.emit('logs:terminal', { processName, reason: 'error', message });
        log('ERROR', `📋 Log stream ended for ${processName} → ${socket.id}: ${message}`);
      },
    });
    registry.start(socket.id, processName, tail);

    socket.emit('logs:subscribed', { processName });
    log('INFO', `📋 Log stream started for ${processName} (${tailLines} lines) → ${socket.id}`);
  });

  socket.on('logs:unsubscribe', () => {
    const entry = registry.stop(socket.id);
    if (entry) {
      socket.emit('logs:unsubscribed');
      log('INFO', `📋 Log stream stopped for ${entry.processName} → ${socket.id}`);
    }
  });

  socket.on('logs:flush', (payload) => {
    const files = requestedFiles(payload);
    if (!files) return;
    const { processName } = payload;
    registry.flush(processName, files, socket.id, (success, reason) => {
      socket.emit('logs:flushed', { processName, success, ...(reason ? { reason } : {}) });
      log(success ? 'INFO' : 'ERROR', `📋 Log flush ${success ? 'succeeded' : 'failed'} for ${processName}${reason ? ` (${reason})` : ''}`);
    });
  });
};

const disconnectLogStream = ({ socket, registry, log }) => {
  const entry = registry.stop(socket.id);
  if (entry) {
    log('INFO', `📋 Log stream cleaned up for ${entry.processName} → ${socket.id}`);
  }
};

module.exports = {
  MAX_BATCH_LINES,
  getLogFilesByProcess,
  createLogStreamRegistry,
  registerLogStreamHandlers,
  disconnectLogStream,
};
