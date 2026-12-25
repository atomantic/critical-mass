'use strict';

// PM2 log-tail child lifecycle, extracted from server.js so the exit/
// replacement/unsubscribe races can be unit tested without a real PM2
// binary, a real child_process, or a real realtime bus (see #448).

// CSI (ESC/[ or 0x9B) + OSC (ESC]…BEL/ST). Own the helper — no strip-ansi dep.
const ANSI_RE = /(?:\u001B|\u009B)(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const stripAnsi = (text) => text.replace(ANSI_RE, '');

// A wedged PM2 daemon would otherwise leave `pm2 flush` running forever.
const FLUSH_TIMEOUT_MS = 10_000;
// Cap each `logs:batch` frame so a single huge pipe chunk stays bounded while
// avoiding per-line RFC 6455 framing overhead during tail replay and bursts.
const MAX_BATCH_LINES = 500;

/**
 * Registry of active PM2 children: log tails keyed by socket id, and one-shot
 * flushes keyed by process name.
 */
const createLogStreamRegistry = () => {
  const streams = new Map(); // socketId -> { process, processName }
  const flushes = new Map(); // processName -> { process, timer, timedOut, waiters }

  // At most one flush child per process name. A request made while one is in
  // flight joins it, and each socket gets exactly one result.
  const flush = (processName, key, spawnChild, onResult) => {
    const timeoutReason = `timed out after ${FLUSH_TIMEOUT_MS / 1000}s`;
    const active = flushes.get(processName);
    if (active) {
      if (active.timedOut) onResult(false, timeoutReason);
      else active.waiters.set(key, onResult);
      return;
    }
    const child = spawnChild();
    const entry = { process: child, timer: undefined, timedOut: false, waiters: new Map([[key, onResult]]) };
    const report = (success, reason) => {
      for (const done of entry.waiters.values()) done(success, reason);
      entry.waiters.clear();
    };
    // The entry is held until the child is gone, so a killed child that has
    // not exited yet is neither duplicated nor missed by stopAll(). One child
    // can emit several of 'error', 'exit' and 'close' — only the first counts.
    const release = (success, reason) => {
      if (flushes.get(processName) !== entry) return;
      clearTimeout(entry.timer);
      flushes.delete(processName);
      report(success, reason);
    };
    entry.timer = setTimeout(() => {
      entry.timedOut = true;
      child.kill('SIGKILL');
      report(false, timeoutReason);
    }, FLUSH_TIMEOUT_MS);
    entry.timer.unref?.();
    flushes.set(processName, entry);
    const exited = (code) => release(code === 0, code === 0 ? null : `exit code ${code}`);
    // 'close' also waits for the stdio pipes, which a descendant can hold open.
    child.on('exit', exited);
    child.on('close', exited);
    child.on('error', (err) => {
      // After a timeout this is a failed kill, not proof the child is gone.
      if (!entry.timedOut) release(false, err.message ? `spawn failed: ${err.message}` : 'spawn failed');
    });
  };

  const start = (key, processName, childProcess) => {
    const existing = streams.get(key);
    if (existing?.process) existing.process.kill();
    streams.set(key, { process: childProcess, processName });
  };

  // Deliberate teardown (explicit unsubscribe, socket disconnect). Kills the
  // child and removes it synchronously so its later 'close'/'error' event is
  // a no-op in `end()` below — no spurious terminal notification.
  const stop = (key) => {
    const entry = streams.get(key);
    if (!entry?.process) return null;
    entry.process.kill();
    streams.delete(key);
    return entry;
  };

  // Called from a child's own 'close'/'error' handler. Only tears down and
  // returns the entry when `childProcess` is still the active stream for
  // `key` — this is what stops a delayed close on an already-killed or
  // already-replaced child from clobbering a newer subscription, and what
  // dedupes an 'error' immediately followed by 'close' on the same child
  // into a single terminal notification.
  const end = (key, childProcess) => {
    const entry = streams.get(key);
    if (!entry || entry.process !== childProcess) return null;
    streams.delete(key);
    return entry;
  };

  const get = (key) => streams.get(key);
  const entries = () => streams.entries();
  const clear = () => streams.clear();

  // Gateway shutdown: kill every child, then drop them all.
  const stopAll = () => {
    for (const entry of streams.values()) entry.process?.kill();
    streams.clear();
    for (const entry of flushes.values()) {
      clearTimeout(entry.timer);
      entry.process.kill('SIGKILL');
    }
    flushes.clear();
  };

  return { start, stop, end, get, entries, clear, flush, stopAll };
};

/**
 * Wires the `logs:subscribe` / `logs:unsubscribe` / `logs:flush` handlers
 * for one connected socket. `spawnFn` and `log` are injected so tests can
 * supply a fake child (plain EventEmitter with stdout/stderr emitters) and
 * capture emitted socket events / log lines.
 */
const registerLogStreamHandlers = ({ socket, registry, spawnFn, log, allowedProcesses }) => {
  // Socket payloads are untrusted JSON. Validate before destructuring or
  // coercing values, so a malformed request gets a logs:error reply instead
  // of a handler exception.
  const validProcessPayload = (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.processName !== 'string') {
      socket.emit('logs:error', { error: 'Invalid log request: processName must be a string' });
      return false;
    }
    return true;
  };

  socket.on('logs:subscribe', (payload) => {
    if (!validProcessPayload(payload)) return;
    const { processName, lines } = payload;
    if (!allowedProcesses.has(processName)) {
      socket.emit('logs:error', { error: `Invalid process: ${processName}` });
      return;
    }
    if (lines !== undefined && typeof lines !== 'number' && typeof lines !== 'string') {
      socket.emit('logs:error', { error: 'Invalid log request: lines must be a number or string' });
      return;
    }
    const tailLines = Math.min(Math.max(parseInt(lines, 10) || 500, 1), 5000);

    const logProcess = spawnFn('pm2', ['logs', processName, '--raw', '--lines', String(tailLines)], { shell: false });
    registry.start(socket.id, processName, logProcess);

    let stdoutBuf = '';
    let stderrBuf = '';

    const emitChunk = (buf, chunk, type) => {
      const parts = (buf + chunk.toString()).split('\n');
      const remainder = parts.pop() ?? '';
      const batch = [];
      for (const raw of parts) {
        const line = stripAnsi(raw);
        if (line.trim()) batch.push(line);
      }
      if (batch.length === 0) return remainder;
      const timestamp = Date.now();
      if (batch.length <= MAX_BATCH_LINES) {
        socket.emit('logs:batch', { processName, type, timestamp, lines: batch });
      } else {
        for (let i = 0; i < batch.length; i += MAX_BATCH_LINES) {
          socket.emit('logs:batch', {
            processName,
            type,
            timestamp,
            lines: batch.slice(i, i + MAX_BATCH_LINES),
          });
        }
      }
      return remainder;
    };

    logProcess.stdout.on('data', (chunk) => {
      stdoutBuf = emitChunk(stdoutBuf, chunk, 'stdout');
    });

    logProcess.stderr.on('data', (chunk) => {
      stderrBuf = emitChunk(stderrBuf, chunk, 'stderr');
    });

    // Emits at most one `logs:terminal` for this child, whether it fails to
    // spawn, exits cleanly, or crashes — and never for a child that was
    // deliberately killed (unsubscribe/replace/disconnect already removed
    // it from the registry via `stop()`/`start()`).
    const endStream = (reason, level, detail = {}) => {
      const entry = registry.end(socket.id, logProcess);
      if (!entry) return;
      socket.emit('logs:terminal', { processName, reason, ...detail });
      log(level, `📋 Log stream ended for ${processName} → ${socket.id} (${reason}${detail.message ? `: ${detail.message}` : ''})`);
    };

    logProcess.on('error', (err) => endStream('error', 'ERROR', { message: err.message }));
    logProcess.on('close', (code, signal) => {
      endStream(code === 0 ? 'exited' : 'crashed', code === 0 ? 'INFO' : 'ERROR', { code, signal });
    });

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
    if (!validProcessPayload(payload)) return;
    const { processName } = payload;
    if (!allowedProcesses.has(processName)) {
      socket.emit('logs:error', { error: `Invalid process: ${processName}` });
      return;
    }
    const spawnFlush = () => spawnFn('pm2', ['flush', processName], { shell: false });
    registry.flush(processName, socket.id, spawnFlush, (success, reason) => {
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
  createLogStreamRegistry,
  registerLogStreamHandlers,
  disconnectLogStream,
};
