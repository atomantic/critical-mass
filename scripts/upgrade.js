#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { main: runStack } = require('./pm2-stack');

const ROOT = path.resolve(__dirname, '..');
const stoppedRecovery = 'The Critical Mass stack is stopped. Run npm start to bring it back using the currently checked-out code.';

/**
 * Start a command without blocking, so independent installs can overlap.
 * @param {string} program
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} options
 * @returns {Promise<{error?: Error, status: number | null}>}
 */
function spawnAsync(program, args, options) {
  return new Promise((resolve) => {
    const child = spawn(program, args, options);
    child.on('error', (error) => resolve({ error, status: null }));
    child.on('close', (status) => resolve({ status }));
  });
}

/** @param {{run?: import('./pm2-stack').CommandRunner, probe?: (port: number) => Promise<unknown>, log?: (message: string) => void}} [options] */
async function upgrade({ run = spawnSync, probe, log = console.log } = {}) {
  // An injected runner also serves the concurrent installs, so it never reaches a real npm.
  const runConcurrent = run === spawnSync ? spawnAsync : async (program, args, options) => run(program, args, options);

  async function installDependencies() {
    // Engines are stopped here, so the two installs run side by side. Both are
    // awaited before reporting: neither may outlive a failed upgrade.
    const installs = [
      { args: ['ci'], failure: 'Installing root dependencies (npm ci) failed.' },
      { args: ['ci', '--prefix', 'admin'], failure: 'Installing admin dependencies (npm ci --prefix admin) failed.' },
    ];
    const results = await Promise.all(installs.map(({ args }) => runConcurrent('npm', args, { cwd: ROOT, stdio: 'inherit' })));
    const failures = installs.filter((_, i) => results[i].error || results[i].status !== 0).map(({ failure }) => failure);
    if (failures.length) throw new Error(failures.join(' '));
  }

  function command(program, args, failure, capture = false) {
    const result = run(program, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    });
    if (result.error || result.status !== 0) throw new Error(failure);
    return result.stdout;
  }

  const status = command('git', ['status', '--porcelain', '--untracked-files=no'], 'Could not check for tracked changes.', true);
  if (status.trim()) throw new Error('Commit or stash tracked changes before upgrading.');
  command('git', ['fetch', '--prune'], 'Could not fetch upgrade updates.');
  command('git', ['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'],
    'The current branch needs an upstream that it can fast-forward to. Resolve the branch state before upgrading.');

  try {
    await runStack('stop', { run });
  } catch (error) {
    throw new Error(`Could not stop the Critical Mass stack: ${error.message}`);
  }

  let version;
  try {
    command('git', ['pull', '--ff-only'], 'git pull --ff-only failed.');
    await installDependencies();
    command('npm', ['run', 'build'], 'Building the admin UI (npm run build) failed.');
    ({ version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')));
  } catch (error) {
    throw new Error(`${error.message} ${stoppedRecovery}`);
  }

  try {
    await runStack('start', { run, probe });
  } catch (error) {
    const failure = `Could not finish starting the Critical Mass stack: ${error.message}`;
    try {
      await runStack('stop', { run });
    } catch (stopError) {
      throw new Error(`${failure} Could not confirm shutdown: ${stopError.message} Check PM2 status before retrying with npm start.`);
    }
    throw new Error(`${failure} ${stoppedRecovery}`);
  }
  log(`Critical Mass v${version} is running.`);
  log('Check fund status on the dashboard.');
}

if (require.main === module) {
  upgrade().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { upgrade };
