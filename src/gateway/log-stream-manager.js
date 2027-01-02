// @ts-check
/**
 * Log viewer streams: follow and flush the log files the process supervisor
 * writes for each app (PM2 on native installs, scripts/container-supervisor.js
 * in the container image).
 */
const fs = require('node:fs');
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

/** @typedef {number | string} CorrelationToken */

/**
 * Accepts finite numbers or non-empty strings as correlation tokens so
 * untrusted non-primitive payloads cannot throw or leak onto emitted frames.
 * @param {unknown} value
 * @returns {value is CorrelationToken}
 */
const isValidToken = (value) => (
  (typeof value === 'number' && Number.isFinite(value))
  || (typeof value === 'string' && value.length > 0)
);

/**
 * Safely extracts a valid correlation token from an untrusted payload.
 * @param {unknown} payload
 * @param {'subscriptionId' | 'requestId'} key
 * @returns {CorrelationToken | undefined}
 */
const readToken = (payload, key) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const value = /** @type {Record<string, unknown>} */ (payload)[key];
  return isValidToken(value) ? value : undefined;
};

/** Registry of active log tails by socket id. */
const createLogStreamRegistry = () => {
  /** @type {Map<string, { tail: { stop: () => void, fileEmptied: (file: string) => void }, processName: string, subscriptionId?: CorrelationToken }>} */
  const streams = new Map();

  /**
   * Empty the logs of a process in place; the writer keeps appending to the
   * same files. Synchronous, so no tail can poll between the truncation and
   * its reset.
   * @param {string} processName @param {LogFiles} files
   * @returns {string | null} Why it failed, or null.
   */
  const flush = (processName, { outFile, errorFile }) => {
    let reason = null;
    for (const file of [outFile, errorFile]) {
      try {
        fs.truncateSync(file, 0);
        for (const stream of streams.values()) if (stream.processName === processName) stream.tail.fileEmptied(file);
      } catch (error) {
        if (error.code !== 'ENOENT') reason = error.code ?? error.message;
      }
    }
    return reason;
  };

  /** Remove and stop the stream of a socket. A stopped tail reports nothing more. @param {string} key */
  const stop = (key) => {
    const entry = streams.get(key);
    if (!entry) return null;
    entry.tail.stop();
    streams.delete(key);
    return entry;
  };

  /**
   * Start a stream for a socket in place of its current one.
   * @param {string} key
   * @param {string} processName
   * @param {{ stop: () => void, fileEmptied: (file: string) => void }} tail
   * @param {CorrelationToken} [subscriptionId]
   */
  const start = (key, processName, tail, subscriptionId) => {
    stop(key);
    streams.set(
      key,
      subscriptionId !== undefined ? { tail, processName, subscriptionId } : { tail, processName },
    );
  };

  const get = (key) => streams.get(key);
  const entries = () => streams.entries();

  // Gateway shutdown: stop every tail.
  const stopAll = () => {
    for (const key of [...streams.keys()]) stop(key);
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
  /**
   * Emits a scoped `logs:error` payload with operation, optional processName,
   * and optional correlation token.
   * @param {'subscribe' | 'flush'} operation
   * @param {unknown} payload
   * @param {string} error
   */
  const emitLogError = (operation, payload, error) => {
    const isObj = Boolean(payload && typeof payload === 'object' && !Array.isArray(payload));
    const processName = isObj && typeof (/** @type {Record<string, unknown>} */ (payload)).processName === 'string'
      ? /** @type {string} */ ((/** @type {Record<string, unknown>} */ (payload)).processName)
      : undefined;
    const tokenKey = operation === 'flush' ? 'requestId' : 'subscriptionId';
    const token = readToken(payload, tokenKey);
    socket.emit('logs:error', {
      error,
      operation,
      ...(processName !== undefined ? { processName } : {}),
      ...(token !== undefined ? { [tokenKey]: token } : {}),
    });
  };

  // Socket payloads are untrusted JSON. Validate before destructuring or
  // coercing values, so a malformed request gets a logs:error reply instead
  // of a handler exception.
  /**
   * @param {unknown} payload
   * @param {'subscribe' | 'flush'} operation
   */
  const requestedFiles = (payload, operation) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof (/** @type {Record<string, unknown>} */ (payload)).processName !== 'string') {
      emitLogError(operation, payload, 'Invalid log request: processName must be a string');
      return null;
    }
    const processName = /** @type {string} */ ((/** @type {Record<string, unknown>} */ (payload)).processName);
    const files = logFilesByProcess.get(processName);
    if (!files) {
      emitLogError(operation, payload, `Invalid process: ${processName}`);
      return null;
    }
    return files;
  };

  socket.on('logs:subscribe', (payload) => {
    const files = requestedFiles(payload, 'subscribe');
    if (!files) return;
    const { processName, lines, subscriptionId: rawSubscriptionId } = payload;
    if (lines !== undefined && typeof lines !== 'number' && typeof lines !== 'string') {
      emitLogError('subscribe', payload, 'Invalid log request: lines must be a number or string');
      return;
    }
    if (rawSubscriptionId !== undefined && !isValidToken(rawSubscriptionId)) {
      emitLogError('subscribe', payload, 'Invalid log request: subscriptionId must be a number or string');
      return;
    }
    const subscriptionId = rawSubscriptionId !== undefined ? rawSubscriptionId : undefined;
    const tokenField = subscriptionId !== undefined ? { subscriptionId } : {};
    const tailLines = Math.min(Math.max(parseInt(String(lines), 10) || 500, 1), 5000);

    const tail = createLogTail({
      files: [{ file: files.outFile, type: 'stdout' }, { file: files.errorFile, type: 'stderr' }],
      lines: tailLines,
      onLines: (type, rawLines) => {
        const cleaned = rawLines.map(stripAnsi).filter((line) => line.trim());
        const timestamp = Date.now();
        for (let i = 0; i < cleaned.length; i += MAX_BATCH_LINES) {
          socket.emit('logs:batch', { processName, ...tokenField, type, timestamp, lines: cleaned.slice(i, i + MAX_BATCH_LINES) });
        }
      },
      onError: (error) => {
        const current = registry.get(socket.id);
        if (current?.tail !== tail) return;
        registry.stop(socket.id);
        const message = `cannot read the log files (${error.code ?? error.message})`;
        socket.emit('logs:terminal', { processName, ...tokenField, reason: 'error', message });
        log('ERROR', `📋 Log stream ended for ${processName} → ${socket.id}: ${message}`);
      },
    });
    registry.start(socket.id, processName, tail, subscriptionId);

    socket.emit('logs:subscribed', { processName, ...tokenField });
    log('INFO', `📋 Log stream started for ${processName} (${tailLines} lines) → ${socket.id}`);
  });

  socket.on('logs:unsubscribe', (payload) => {
    if (payload !== undefined && payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) {
      return;
    }
    const rawSubscriptionId = payload ? payload.subscriptionId : undefined;
    if (rawSubscriptionId !== undefined && !isValidToken(rawSubscriptionId)) {
      return;
    }
    const current = registry.get(socket.id);
    if (!current) return;
    if (rawSubscriptionId !== undefined && current.subscriptionId !== rawSubscriptionId) {
      return;
    }
    const entry = registry.stop(socket.id);
    if (entry) {
      socket.emit('logs:unsubscribed', {
        processName: entry.processName,
        ...(entry.subscriptionId !== undefined ? { subscriptionId: entry.subscriptionId } : {}),
      });
      log('INFO', `📋 Log stream stopped for ${entry.processName} → ${socket.id}`);
    }
  });

  socket.on('logs:flush', (payload) => {
    const files = requestedFiles(payload, 'flush');
    if (!files) return;
    const { processName, requestId: rawRequestId } = payload;
    if (rawRequestId !== undefined && !isValidToken(rawRequestId)) {
      emitLogError('flush', payload, 'Invalid log request: requestId must be a number or string');
      return;
    }
    const requestId = rawRequestId !== undefined ? rawRequestId : undefined;
    const reason = registry.flush(processName, files);
    socket.emit('logs:flushed', {
      processName,
      ...(requestId !== undefined ? { requestId } : {}),
      success: !reason,
      ...(reason ? { reason } : {}),
    });
    log(reason ? 'ERROR' : 'INFO', `📋 Log flush ${reason ? 'failed' : 'succeeded'} for ${processName}${reason ? ` (${reason})` : ''}`);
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
