#!/usr/bin/env node
// @ts-check
/**
 * Process supervisor for the container image: docker-entrypoint.sh execs it to
 * run the gateway and the exchange engines from ecosystem.config.cjs. Native
 * installs use PM2 (scripts/pm2-stack.js) with the same app settings.
 *
 * A stop always waits for the gateway to exit before any engine gets SIGTERM,
 * so commands the gateway already accepted can still reach the engines.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const GATEWAY = 'critical-mass';
const DEFAULT_STATUS_FILE = '/tmp/critical-mass-supervisor-status.json';
const MEMORY_CHECK_MS = 30_000;
// Longest wait for output still in the pipes once every process has exited.
const OUTPUT_DRAIN_MS = 1_000;
// Longest unfinished line held in memory; a longer one is written in pieces.
const MAX_PARTIAL_CHARS = 64 * 1024;
// Output held for a container log that has stopped reading. More is left out
// there; the log files still get every line.
const MAX_QUEUED_BYTES = 1024 ** 2;
// Container exit code when no process is left to supervise. Non-zero, so the
// container restart policy (`unless-stopped`, `on-failure`) starts it again.
const EXIT_NOTHING_RUNNING = 2;

/**
 * @typedef {{
 *   name: string, script: string, cwd: string, env: Record<string, string | number | undefined>,
 *   out_file: string, error_file: string, max_restarts: number, min_uptime: string, restart_delay: number,
 *   stop_exit_codes: number[], kill_timeout: number, max_memory_restart: string
 * }} App The ecosystem.config.cjs settings the supervisor applies.
 *
 * @typedef {{ write: (text: string) => unknown, writableLength: number }} ContainerLog
 *
 * @typedef {'online' | 'stopping' | 'waiting' | 'stopped' | 'errored'} Status
 *   `waiting` is the delay before a restart; `errored` means it used up its restarts.
 *
 * @typedef {{
 *   app: App, status: Status, child: import('node:child_process').ChildProcess | null,
 *   restarts: number, crashes: number, startedAt: number | null,
 *   timer?: NodeJS.Timeout, onStopped?: () => void
 * }} Managed `timer` is the pending restart, or the pending SIGKILL while stopping.
 */

const UNITS = { s: 1000, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

/** Parse the PM2 forms used in ecosystem.config.cjs: "10s" to ms, "4G" to bytes. @param {string} value */
function parseUnit(value) {
  const match = /^(\d+)([sKMG])$/.exec(value);
  if (!match) throw new Error(`Unsupported value in ecosystem.config.cjs: ${value}`);
  return Number(match[1]) * UNITS[match[2]];
}

/** @param {number} pid */
function readRssFromProc(pid) {
  try {
    const kilobytes = /^VmRSS:\s+(\d+) kB$/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    return Number(kilobytes ?? 0) * 1024;
  } catch {
    return 0; // The process has just exited.
  }
}

// The Swedish locale writes the log date format: YYYY-MM-DD HH:mm:ss, in TZ.
const timestampFormat = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium' });

/**
 * @param {{
 *   apps: App[],
 *   spawnFn?: typeof spawn,
 *   killGroup?: (pid: number) => void,
 *   readRssBytes?: (pid: number) => number,
 *   statusFile?: string,
 *   stdout?: ContainerLog,
 *   stderr?: ContainerLog,
 * }} options
 */
function createSupervisor({
  apps,
  spawnFn = spawn,
  killGroup = (pid) => process.kill(-pid, 'SIGKILL'),
  readRssBytes = readRssFromProc,
  statusFile = process.env.CRITICAL_MASS_SUPERVISOR_STATUS_FILE || DEFAULT_STATUS_FILE,
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  /** @type {Managed[]} */
  const managed = apps.map((app) => ({ app, status: 'stopped', child: null, restarts: 0, crashes: 0, startedAt: null }));
  const gateway = managed.find(({ app }) => app.name === GATEWAY);
  if (!gateway) throw new Error(`ecosystem.config.cjs has no ${GATEWAY} app`);
  const engines = managed.filter((proc) => proc !== gateway);

  /** @type {Set<Promise<void>>} Output pipes that are still open. */
  const openPipes = new Set();
  const failedFiles = new Set();
  let stopping = false;
  let forcedKill = false;
  /** @type {NodeJS.Timeout | undefined} */
  let memoryTimer;
  /** @type {Promise<void> | undefined} */
  let stopRun;
  /** @type {(code: number) => void} */
  let resolveDone;
  /** @type {Promise<number>} Resolves with the exit code once nothing is left to supervise. */
  const done = new Promise((resolve) => { resolveDone = resolve; });

  /** Write to a container log unless it has stopped reading. @param {ContainerLog} containerLog @param {string} text */
  const writeBounded = (containerLog, text) => {
    if (containerLog.writableLength < MAX_QUEUED_BYTES) containerLog.write(text);
  };

  /** @param {string} message */
  const report = (message) => writeBounded(stdout, `supervisor: ${message}\n`);

  /**
   * A full disk must not take the supervisor, and every process with it, down.
   * Report the first failure per file and keep trying.
   * @param {string} file @param {() => void} write
   */
  function tryWrite(file, write) {
    try {
      write();
      failedFiles.delete(file);
    } catch (error) {
      if (failedFiles.has(file)) return;
      failedFiles.add(file);
      writeBounded(stderr, `supervisor: cannot write ${file}: ${error.code ?? error.message}\n`);
    }
  }

  // Never add `env` here: it holds the bootstrap secret.
  function writeStatus() {
    const status = managed.map(({ app, status, child, restarts, startedAt }) => ({
      name: app.name, status, pid: child?.pid ?? null, restarts,
      startedAt: startedAt === null ? null : new Date(startedAt).toISOString(),
    }));
    tryWrite(statusFile, () => {
      fs.writeFileSync(`${statusFile}.tmp`, JSON.stringify({ apps: status }));
      fs.renameSync(`${statusFile}.tmp`, statusFile);
    });
  }

  /** @param {Managed} proc @param {Status} status */
  function setStatus(proc, status) {
    proc.status = status;
    writeStatus();
  }

  /**
   * Append each line to the app's log file with a timestamp and copy it to the
   * container log. Appending by path keeps src/gateway/log-rotator.js, which
   * truncates the live file, safe: the next write lands at the new end.
   * @param {import('node:stream').Readable} stream
   * @param {string} file
   * @param {ContainerLog} containerLog
   */
  function captureOutput(stream, file, containerLog) {
    let partial = '';
    tryWrite(file, () => fs.appendFileSync(file, '')); // The log rotator warns about a missing file.
    /** @param {string[]} lines */
    const write = (lines) => {
      const stamp = timestampFormat.format(Date.now());
      const text = lines.map((line) => `${stamp}: ${line}\n`).join('');
      writeBounded(containerLog, text);
      tryWrite(file, () => fs.appendFileSync(file, text));
    };
    stream.setEncoding('utf8'); // Holds back a character split across two chunks.
    stream.on('data', (chunk) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      if (partial.length > MAX_PARTIAL_CHARS) {
        lines.push(partial);
        partial = '';
      }
      if (lines.length > 0) write(lines);
    });
    // Unhandled, this would end the supervisor and every process. `close` follows.
    stream.on('error', (error) => report(`cannot read the output for ${file}: ${error.message}`));
    /** @type {Promise<void>} */
    const closed = new Promise((resolve) => {
      stream.once('close', () => {
        if (partial) write([partial]);
        openPipes.delete(closed);
        resolve();
      });
    });
    openPipes.add(closed);
  }

  /** @param {Managed} proc */
  function launch(proc) {
    const { app } = proc;
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, CRITICAL_MASS_SUPERVISOR: '1' };
    for (const [key, value] of Object.entries(app.env)) {
      if (value !== undefined) env[key] = String(value);
    }
    proc.startedAt = Date.now();
    proc.status = 'online';
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      // `detached` gives each app its own process group: Ctrl+C in an attached
      // terminal must not reach the engines before the gateway has drained.
      child = spawnFn(process.execPath, [app.script], {
        cwd: app.cwd,
        env,
        detached: true,
        stdio: proc === gateway ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // The host is out of memory. The other processes must keep running.
      report(`${app.name}: ${error.message}`);
      onExit(proc, null, null);
      return;
    }
    proc.child = child;
    if (child.stdout) captureOutput(child.stdout, path.resolve(app.cwd, app.out_file), stdout);
    if (child.stderr) captureOutput(child.stderr, path.resolve(app.cwd, app.error_file), stderr);
    child.once('exit', (code, signal) => onExit(proc, code, signal));
    child.on('error', (error) => {
      report(`${app.name}: ${error.message}`);
      // A process that never started has no pid and sends no exit event.
      if (child.pid === undefined) onExit(proc, null, null);
    });
    if (proc === gateway) {
      child.on('message', (/** @type {any} */ message) => {
        if (message?.type === 'restart') restart(gateway, 'restart requested by the operator');
      });
    }
    writeStatus();
    if (child.pid !== undefined) report(`${app.name} started (pid ${child.pid})`);
  }

  /** @param {Managed} proc @param {number | null} code @param {NodeJS.Signals | null} signal */
  function onExit(proc, code, signal) {
    const { app } = proc;
    const requested = proc.status === 'stopping';
    clearTimeout(proc.timer);
    proc.child = null;
    if (signal !== null || code !== null) report(`${app.name} exited with ${signal ?? `code ${code}`}`);
    const failedStart = Date.now() - (proc.startedAt ?? 0) < parseUnit(app.min_uptime);
    if (!failedStart) proc.crashes = 0;

    if (stopping) {
      setStatus(proc, 'stopped');
      proc.onStopped?.();
      return;
    }
    if (requested) {
      proc.restarts += 1;
      launch(proc);
      return;
    }
    if (code !== null && app.stop_exit_codes.includes(code)) {
      setStatus(proc, 'stopped');
      report(`${app.name} refused to start and stays stopped; fix the problem in its error log, then restart the container`);
    } else {
      if (failedStart) proc.crashes += 1;
      if (proc.crashes >= app.max_restarts) {
        setStatus(proc, 'errored');
        report(`${app.name} stopped after ${proc.crashes} failed starts in a row; restart the container to try again`);
      } else {
        setStatus(proc, 'waiting');
        proc.timer = setTimeout(() => {
          proc.restarts += 1;
          launch(proc);
        }, app.restart_delay);
      }
    }
    if (managed.every(({ status }) => status === 'stopped' || status === 'errored')) {
      report('no process is left running; exiting');
      finish(EXIT_NOTHING_RUNNING);
    }
  }

  /** Send SIGTERM once, then SIGKILL if the process outlives its kill_timeout. @param {Managed} proc */
  function terminate(proc) {
    const { app, child } = proc;
    if (!child || proc.status === 'stopping') return;
    setStatus(proc, 'stopping');
    child.kill('SIGTERM');
    proc.timer = setTimeout(() => {
      report(`${app.name} did not exit within ${app.kill_timeout / 1000}s; killing it`);
      forcedKill ||= stopping;
      try {
        killGroup(/** @type {number} */ (child.pid));
      } catch {
        // It exited just now; its exit event follows.
      }
    }, app.kill_timeout);
  }

  /** @param {Managed} proc @param {string} reason */
  function restart(proc, reason) {
    if (stopping || proc.status !== 'online') return;
    report(`${proc.app.name}: ${reason}`);
    terminate(proc); // onExit starts it again.
  }

  /** @param {Managed} proc @returns {Promise<void>} */
  function stopAndWait(proc) {
    if (!proc.child) {
      setStatus(proc, proc.status === 'errored' ? 'errored' : 'stopped');
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      proc.onStopped = resolve;
      terminate(proc);
    });
  }

  function scheduleMemoryCheck() {
    memoryTimer = setTimeout(() => {
      for (const proc of managed) {
        if (proc.status !== 'online' || !proc.child?.pid) continue;
        const rss = readRssBytes(proc.child.pid);
        if (rss > parseUnit(proc.app.max_memory_restart)) {
          restart(proc, `restarting: ${Math.round(rss / UNITS.M)} MB of memory is over the ${proc.app.max_memory_restart} limit`);
        }
      }
      scheduleMemoryCheck();
    }, MEMORY_CHECK_MS);
  }

  /** @param {number} code */
  async function finish(code) {
    clearTimeout(memoryTimer);
    // An exit event can arrive before the last output. A leftover descendant
    // can hold a pipe open, so the wait is bounded.
    await Promise.race([
      Promise.all(openPipes),
      new Promise((resolve) => { setTimeout(resolve, OUTPUT_DRAIN_MS); }),
    ]);
    resolveDone(code);
  }

  /** @param {string} signal */
  async function runStop(signal) {
    stopping = true;
    report(`received ${signal}; stopping the gateway before the engines`);
    for (const proc of managed) {
      if (proc.status === 'waiting') clearTimeout(proc.timer);
    }
    await stopAndWait(/** @type {Managed} */ (gateway));
    await Promise.all(engines.map(stopAndWait));
    report('all processes stopped');
    await finish(forcedKill ? 1 : 0);
  }

  return {
    done,
    start() {
      for (const proc of [...engines, gateway]) launch(proc);
      scheduleMemoryCheck();
    },
    /** Stop everything in order. Repeated signals join the first stop. @param {string} signal */
    stop(signal) {
      stopRun ??= runStop(signal);
      return stopRun;
    },
  };
}

function main() {
  const { apps } = require('../ecosystem.config.cjs');
  const supervisor = createSupervisor({ apps: /** @type {App[]} */ (apps) });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => supervisor.stop(signal));
  // Losing the container log stream must not stop trading.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  supervisor.start();
  supervisor.done.then((code) => process.exit(code));
}

if (require.main === module) main();

module.exports = { createSupervisor, EXIT_NOTHING_RUNNING };
