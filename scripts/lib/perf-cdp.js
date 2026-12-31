'use strict';
// Minimal Chrome DevTools driver over Node's global WebSocket; never
// downloads a browser or reads an operator's browser profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');
const { stopChild } = require('./perf-browser-fixture');
const { stopProcessGroup } = require('./process-group');
const DEFAULT_STARTUP_TIMEOUT_MS = 30000;
const DEFAULT_STARTUP_RETRIES = 1;
const DEFAULT_POLL_INTERVAL_MS = 50;
const MAX_STDERR_CHARS = 4096;

class ChromeStartupTimeoutError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ChromeStartupTimeoutError';
  }
}

/**
 * @param {string} portFile
 * @returns {number | null}
 */
function readDevToolsPort(portFile) {
  let content;
  try {
    content = fs.readFileSync(portFile, 'utf8');
  } catch {
    return null;
  }
  const firstLine = content.split(/\r?\n/, 1)[0].trim();
  if (!/^[1-9]\d*$/.test(firstLine)) return null;
  const port = Number(firstLine);
  return Number.isSafeInteger(port) && port <= 65535 ? port : null;
}

/**
 * @param {string} message
 * @param {string} stderrTail
 */
function withStderrDetail(message, stderrTail) {
  const detail = stderrTail.trim();
  return detail ? `${message}: ${detail}` : message;
}

/**
 * @typedef {object} StartChromeOptions
 * @property {number} [startupTimeoutMs=30000]
 * @property {number} [startupRetries=1]
 * @property {number} [pollIntervalMs=50]
 * @property {AbortSignal} [signal] Aborts startup, and every pending or later call().
 *   The caller still owns stop() for a browser that was already returned.
 */

/**
 * @param {string} executable
 * @param {{ startupTimeoutMs: number, pollIntervalMs: number, signal?: AbortSignal }} options
 */
async function launchChromeAttempt(executable, { startupTimeoutMs, pollIntervalMs, signal }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-chrome-'));
  let child;
  let socket;
  const pending = new Map();
  const failPending = error => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
  };
  const onAbort = () => failPending(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const stop = async () => {
    signal?.removeEventListener('abort', onAbort);
    failPending(new Error('Chrome stopped'));
    socket?.close();
    child?.stderr?.removeAllListeners('data');
    child?.stderr?.destroy();
    await stopChild(child);
    if (process.platform !== 'win32' && child?.pid) await stopProcessGroup(child.pid);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    const linuxArgs = process.platform === 'linux'
      ? ['--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
      : [];
    const env = Object.fromEntries(['PATH', 'SystemRoot', 'TMPDIR'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
    if (process.platform === 'linux') {
      env.HOME = dir;
      env.XDG_CONFIG_HOME = dir;
      env.XDG_CACHE_HOME = dir;
    }
    child = spawn(executable, ['--headless=new', '--window-size=1280,900', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', ...linuxArgs, 'about:blank'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
      env,
    });
    let spawnError = null;
    child.on('error', error => { spawnError = error; });
    let stderrTail = '';
    const onStderrData = chunk => {
      stderrTail += chunk;
      if (stderrTail.length > MAX_STDERR_CHARS) stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
    };
    const stderrDone = child.stderr
      ? new Promise(resolve => {
          child.stderr.once('end', resolve);
          child.stderr.once('close', resolve);
          child.stderr.once('error', resolve);
        })
      : Promise.resolve();
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', onStderrData);
    }
    const portFile = path.join(dir, 'DevToolsActivePort');
    const deadline = Date.now() + startupTimeoutMs;
    let port = null;
    for (;;) {
      port = readDevToolsPort(portFile);
      if (port !== null) break;
      if (spawnError) throw new Error(withStderrDetail(`Chrome failed to start (${spawnError.message})`, stderrTail));
      if (child.exitCode !== null || child.signalCode !== null) {
        await Promise.race([stderrDone, pause(200, undefined, { signal })]);
        signal?.throwIfAborted();
        throw new Error(withStderrDetail('Chrome exited before DevTools startup', stderrTail));
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await pause(Math.min(pollIntervalMs, remaining), undefined, { signal });
    }
    if (port === null) throw new ChromeStartupTimeoutError(withStderrDetail('Chrome DevTools startup timed out', stderrTail));
    if (child.stderr) {
      child.stderr.off('data', onStderrData);
      stderrTail = '';
      child.stderr.resume();
    }
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT', signal })).json();
    signal?.throwIfAborted();
    socket = new WebSocket(target.webSocketDebuggerUrl);
    let abortConnect;
    await new Promise((resolve, reject) => {
      abortConnect = () => reject(signal.reason);
      signal?.addEventListener('abort', abortConnect, { once: true });
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('DevTools socket failed to connect')), { once: true });
    }).finally(() => signal?.removeEventListener('abort', abortConnect));
    const listeners = new Map();
    let id = 0;
    socket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(String(data));
      if (msg.id) {
        const request = pending.get(msg.id);
        if (!request) return;
        pending.delete(msg.id);
        clearTimeout(request.timer);
        msg.error ? request.reject(new Error(msg.error.message)) : request.resolve(msg.result);
      } else for (const handler of listeners.get(msg.method) || []) handler(msg.params);
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const requestId = ++id;
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`DevTools ${method} timed out`)); }, 15000);
      pending.set(requestId, { resolve, reject, timer });
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
    let evaluation = 0;
    const evaluate = async expression => {
      const current = ++evaluation;
      const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).catch(error => { throw new Error('browser evaluation ' + current + ': ' + error.message); });
      if (result.exceptionDetails) throw new Error('browser scenario expression failed');
      return result.result.value;
    };
    await call('Runtime.enable');
    await call('Network.enable');
    await call('Page.enable');
    return { call, evaluate, on: (event, handler) => listeners.set(event, [...(listeners.get(event) || []), handler]), stop };
  } catch (error) { await stop(); throw error; }
}

/**
 * @param {string} [executable]
 * @param {StartChromeOptions} [options]
 */
async function startChrome(executable = process.env.CM_PERF_CHROME, options = {}) {
  executable ||= ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(file => fs.existsSync(file));
  if (!executable || !fs.existsSync(executable)) throw new Error('Chrome unavailable; set CM_PERF_CHROME to an installed executable');
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const startupRetries = options.startupRetries ?? DEFAULT_STARTUP_RETRIES;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const maxAttempts = Math.max(1, Math.floor(startupRetries) + 1);
  const { signal } = options;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Also covers an abort while a timed-out attempt was being cleaned up.
    signal?.throwIfAborted();
    try {
      return await launchChromeAttempt(executable, { startupTimeoutMs, pollIntervalMs, signal });
    } catch (error) {
      if (!(error instanceof ChromeStartupTimeoutError) || attempt >= maxAttempts) throw error;
    }
  }
}
module.exports = { startChrome };
