#!/usr/bin/env node
// @ts-check
/**
 * Run the independent development gates concurrently, buffering their output
 * and replaying it only for failed gates.
 */
const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const path = require('node:path');
const { checkInstall } = require('./check-install');
const { signalProcessGroup, stopProcessGroup } = require('./lib/process-group');

const ROOT = path.join(__dirname, '..');
const GATES = [
  { name: 'backend tests', script: 'test', ownsTestGroup: true },
  { name: 'admin tests', script: 'test:admin' },
  { name: 'admin lint', script: 'lint:admin' },
  { name: 'typecheck', script: 'typecheck' },
  { name: 'build', script: 'build' },
];

const WINDOWS = process.platform === 'win32';
const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM']);
const KILL_GRACE_MS = 5000;

/** @param {typeof GATES[number]} gate
 * @param {Map<import('node:child_process').ChildProcess, boolean>} children
 */
async function runGate(gate, children) {
  const startedAt = Date.now();
  let output = '';
  let code = 1;
  try {
    // The test runner owns a second, detached group and cleans it and its temp
    // directory on signal. Call it directly so an npm wrapper cannot hide its
    // exit or make the check finish before that cleanup.
    const command = gate.ownsTestGroup ? process.execPath : WINDOWS ? 'npm.cmd' : 'npm';
    const args = gate.ownsTestGroup ? ['scripts/test.js'] : ['run', gate.script];
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !WINDOWS,
      shell: WINDOWS && !gate.ownsTestGroup,
      env: { ...process.env, CRITICAL_MASS_SKIP_INSTALL_CHECK: '1' },
    });
    children.set(child, Boolean(gate.ownsTestGroup));
    try {
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => { output += chunk; });
      }
      code = await /** @type {Promise<number>} */ (new Promise((resolve) => {
        child.on('error', (error) => { output += `${error.message}\n`; });
        child.on('close', (status) => resolve(status ?? 1));
      }));
    } finally {
      children.delete(child);
      if (!WINDOWS) await stopProcessGroup(child.pid);
    }
  } catch (error) {
    code = 1;
    output += `${error instanceof Error ? error.message : error}\n`;
  }
  return { ...gate, code, output, seconds: ((Date.now() - startedAt) / 1000).toFixed(1) };
}

async function main() {
  const rootReady = checkInstall(ROOT);
  const adminReady = checkInstall(path.join(ROOT, 'admin'));
  if (!rootReady || !adminReady) return 1;

  /** @type {Map<import('node:child_process').ChildProcess, boolean>} */
  const children = new Map();
  /** @type {typeof SIGNALS[number] | undefined} */
  let interrupted;
  let killTimer;

  const forward = (signal, force = false) => {
    for (const [child, ownsTestGroup] of children) {
      // The backend runner enforces its own timeout and escalation.
      if (force && ownsTestGroup) continue;
      try {
        if (WINDOWS) child.kill(signal);
        else signalProcessGroup(child.pid, signal);
      } catch (error) {
        console.error(`check: could not forward ${signal}: ${error.message}`);
      }
    }
  };
  const handlers = SIGNALS.map((signal) => {
    const handler = () => {
      if (interrupted) return;
      interrupted = signal;
      forward(signal);
      killTimer = setTimeout(() => forward('SIGKILL', true), KILL_GRACE_MS);
    };
    process.on(signal, handler);
    return /** @type {const} */ ([signal, handler]);
  });

  try {
    console.log(`Running ${GATES.length} gates in parallel: ${GATES.map((g) => g.name).join(', ')}`);
    const results = await Promise.all(GATES.map((gate) => runGate(gate, children)));
    if (interrupted) {
      console.log(`Check interrupted by ${interrupted}`);
      return 128 + constants.signals[interrupted];
    }

    const failed = results.filter((r) => r.code !== 0);
    for (const r of failed) console.log(`\n===== ${r.name} (npm run ${r.script}) FAILED =====\n${r.output}`);
    console.log('\nSummary:');
    for (const r of results) console.log(`  ${r.code === 0 ? 'PASS' : 'FAIL'}  ${r.name} (${r.seconds}s)`);
    return failed.length ? 1 : 0;
  } finally {
    clearTimeout(killTimer);
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
