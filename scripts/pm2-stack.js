#!/usr/bin/env node
// Native whole-stack lifecycle. Never stop engines until the gateway has drained.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { createServer } = require('node:net');
const exchanges = require('../src/exchanges');
const { sweepLocksAtColdStart } = require('../src/file-lock');

const ROOT = path.resolve(__dirname, '..');
const GATEWAY = 'critical-mass';
const ENGINES = exchanges.map(({ pm2Name }) => pm2Name);
const UI = 'critical-mass-ui';
const PRODUCTION_NAMES = [GATEWAY, ...ENGINES];
const NAMES = [...PRODUCTION_NAMES, UI];

/** @typedef {(command: string, args: string[], options: import('node:child_process').SpawnSyncOptionsWithStringEncoding) => {error?: Error, status: number | null, stdout: string}} CommandRunner */

/** @param {CommandRunner} run */
function createStack(run) {
  function pm2(args, capture = false) {
    const result = run('pm2', ['--silent', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: capture ? 'pipe' : 'inherit',
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
    });
    // jlist contains environment secrets. Never include its output or the spawn
    // error (which may embed output) in an exception or diagnostic.
    if (result.error || result.status !== 0) throw new Error(`PM2 ${args[0]} failed; stack operation stopped.`);
    return result.stdout;
  }

  function inventory() {
    let list;
    try { list = JSON.parse(pm2(['jlist'], true)); }
    catch { throw new Error('Unable to read PM2 process inventory; stack operation stopped.'); }
    if (!Array.isArray(list)) throw new Error('Invalid PM2 process inventory; stack operation stopped.');
    return list;
  }

  function processes() {
    const owned = inventory().filter(app => NAMES.includes(app?.name));
    if (owned.some(app => !Number.isInteger(app.pm_id) || app.pm_id < 0)) {
      throw new Error('Invalid Critical Mass process ID; stack operation stopped.');
    }
    return owned;
  }

  const isRunning = app => app.pm2_env?.status !== 'stopped' || app.pid !== 0;

  function assertStopped(names, expected = []) {
    const observed = processes().filter(app => names.includes(app.name));
    if (observed.some(isRunning) || expected.some(target => !observed.some(app => app.pm_id === target.pm_id && app.name === target.name))) {
      throw new Error('PM2 did not confirm Critical Mass stopped; stack operation stopped.');
    }
  }

  function stopGroup(names) {
    const targets = processes().filter(app => names.includes(app.name));
    if (!targets.length) return [];
    const toStop = targets.filter(isRunning).map(app => String(app.pm_id));
    if (!toStop.length) return targets;
    pm2(['stop', ...toStop]);
    // Stop preserves registrations. A vanished ID or a writer relaunched under
    // a new ID is not evidence that the original process drained.
    assertStopped(names, targets);
    return targets;
  }

  function confirmOnline(names) {
    const owned = processes();
    if (names.some(name => !owned.some(app => app.name === name && app.pm2_env?.status === 'online' && app.pid > 0))) {
      throw new Error('PM2 did not report every requested Critical Mass process online; stack operation stopped without saving.');
    }
  }

  /** Stop the gateway, then everything else, and confirm PM2 kept every registration stopped. */
  function stopAll() {
    const stopped = [...stopGroup([GATEWAY]), ...stopGroup([...ENGINES, UI])];
    assertStopped(NAMES, stopped);
    return stopped;
  }

  const anyRunning = () => processes().some(app => PRODUCTION_NAMES.includes(app.name) && isRunning(app));

  return { pm2, stopGroup, stopAll, assertStopped, confirmOnline, anyRunning };
}

/** @param {number} port */
function checkPort(port) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', () => reject(new Error(`Required port ${port} is occupied or could not be checked; startup stopped.`)));
    probe.listen(port, () => probe.close(error => error ? reject(error) : resolve(undefined)));
  });
}

/** @param {string} action
 * @param {{run?: CommandRunner, ports?: Record<string, number>, probe?: (port: number) => Promise<unknown>}} [options]
 */
async function main(action = 'start', { run = spawnSync, ports, probe = checkPort } = {}) {
  if (!['start', 'stop'].includes(action)) throw new Error('Usage: node scripts/pm2-stack.js [start|stop]');
  const { pm2, stopAll, assertStopped, confirmOnline } = createStack(run);
  // A stop needs the same environment as startup, but does not need the port configuration.
  if (action === 'stop' && ports === undefined) require('../src/runtime-env').loadRuntimeEnv();
  const { UI: devPort, ...productionPorts } = ports ?? (action === 'start' ? require('../ecosystem.config.cjs').PORTS : {});
  const requiredPorts = Object.values(productionPorts);
  if (action === 'start' && requiredPorts.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Invalid Critical Mass production port; no processes were stopped.');
  }

  const dataDir = action === 'start' ? require('../src/paths').resolveDataDir() : null;
  const release = dataDir && require('../src/data-writer-fence').registerConfiguredDataWriter(dataDir);
  try {
    const stopped = stopAll();
    if (action === 'stop') return;
    for (const port of requiredPorts) await probe(port);
    assertStopped(NAMES, stopped);
    if (stopped.length) pm2(['delete', ...stopped.map(app => String(app.pm_id))]);

    // This confirms this PM2 daemon's state only. A second supervisor or
    // checkout on the same data directory is outside the supported stack.
    assertStopped(NAMES);

    if (dataDir) {
      sweepLocksAtColdStart(dataDir);
      // Every process this stack starts now registers for its whole life, which
      // is the census offline restore (scripts/offline-restore.js) relies on.
      require('../src/data-writer-fence').enableWriterEvidence(dataDir);
    }

    // Recreate rather than restart so edited .env values replace PM2's old env.
    pm2(['start', 'ecosystem.config.cjs', '--only', ENGINES.join(',')]);
    confirmOnline(ENGINES);
    pm2(['start', 'ecosystem.config.cjs', '--only', GATEWAY]);
    confirmOnline(PRODUCTION_NAMES);
    pm2(['save']);
  } finally {
    if (release) release();
  }
}

if (require.main === module) {
  main(process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main, checkPort, createStack, NAMES };
