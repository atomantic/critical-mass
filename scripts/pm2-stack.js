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

  function stopGroup(names) {
    const targets = processes().filter(app => names.includes(app.name));
    if (!targets.length) return [];
    const ids = targets.map(app => String(app.pm_id));
    const isRunning = app => app.pm2_env?.status !== 'stopped' || app.pid !== 0;
    const toStop = targets.filter(isRunning).map(app => String(app.pm_id));
    if (!toStop.length) return ids;
    pm2(['stop', ...toStop]);
    if (processes().some(app => ids.includes(String(app.pm_id)) && isRunning(app))) {
      throw new Error('PM2 did not confirm Critical Mass stopped; dependent processes were left untouched.');
    }
    return ids;
  }

  function confirmOnline(names) {
    const owned = processes();
    if (names.some(name => !owned.some(app => app.name === name && app.pm2_env?.status === 'online' && app.pid > 0))) {
      throw new Error('PM2 did not report every requested Critical Mass process online; stack operation stopped without saving.');
    }
  }

  return { pm2, stopGroup, confirmOnline };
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
  const { pm2, stopGroup, confirmOnline } = createStack(run);
  // A stop needs the same environment as startup, but does not need the port configuration.
  if (action === 'stop' && ports === undefined) require('../src/runtime-env').loadRuntimeEnv();
  const { UI: devPort, ...productionPorts } = ports ?? (action === 'start' ? require('../ecosystem.config.cjs').PORTS : {});
  const requiredPorts = Object.values(productionPorts);
  if (action === 'start' && requiredPorts.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Invalid Critical Mass production port; no processes were stopped.');
  }

  const stopped = [...stopGroup([GATEWAY]), ...stopGroup([...ENGINES, UI])];
  if (action === 'stop') return;
  for (const port of requiredPorts) await probe(port);
  if (stopped.length) pm2(['delete', ...stopped]);

  sweepLocksAtColdStart(require('../src/paths').resolveDataDir());

  // Recreate rather than restart so edited .env values replace PM2's old env.
  pm2(['start', 'ecosystem.config.cjs', '--only', ENGINES.join(',')]);
  confirmOnline(ENGINES);
  pm2(['start', 'ecosystem.config.cjs', '--only', GATEWAY]);
  confirmOnline(PRODUCTION_NAMES);
  pm2(['save']);
}

if (require.main === module) {
  main(process.argv[2]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main, checkPort };
