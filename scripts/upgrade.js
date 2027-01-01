#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { readFileSync, rmSync } = require('node:fs');
const { main: runStack } = require('./pm2-stack');
const { atomicWriteSync } = require('../src/storage/durable-write');
const { tryLock } = require('../src/storage/file-lock');

const ROOT = path.resolve(__dirname, '..');
const stoppedRecovery = 'The Critical Mass stack is stopped. Run npm start to bring it back using the currently checked-out code.';
const runningRecovery = 'The engines were not stopped. Fix the failed step and run npm run upgrade again.';
// Lists the changed paths an unfinished upgrade still has to act on, so a retry
// after a failed install or build redoes that work although HEAD already moved,
// even if upstream has since reverted it. Kept in this worktree's git directory.
const PENDING_FILE = 'critical-mass-upgrade-pending.json';
// Changes under these paths cannot affect a running engine or gateway process.
const NO_RESTART = /^(?:admin|docs|tests|docker|umbrel|\.github|\.githooks|scripts\/lib)\/|^(?:Dockerfile|docker-(?:compose\.yml|entrypoint\.sh)|\.(?:quality\.json|gitignore|dockerignore|editorconfig))$|^scripts\/(?:docker-.+|container-supervisor|prepare-docker-storage|scan-image|should-promote-latest|pin-umbrel|release-title|admin-react19-browser-smoke|perf-browser-audit|test|check|typecheck)\.(?:js|sh)$|\.md$/;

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

/** Archive the data directory in this process; only safe while every writer is stopped. */
function backupData() {
  // Loaded here, after the runtime env, because paths resolve at require time.
  require('../src/runtime-env').loadRuntimeEnv();
  return require('../src/backup/backup-service').createBackup();
}

/**
 * @param {{run?: import('./pm2-stack').CommandRunner, probe?: (port: number) => Promise<unknown>,
 *   backup?: () => Promise<{success: boolean, filename?: string, error?: string}>, log?: (message: string) => void}} [options]
 */
async function upgrade({ run = spawnSync, probe, backup = backupData, log = console.log } = {}) {
  // An injected runner also serves the concurrent installs, so it never reaches a real npm.
  const runConcurrent = run === spawnSync ? spawnAsync : async (program, args, options) => run(program, args, options);

  /** @param {string[]} changed Paths that differ from the upgraded revision. */
  async function installDependencies(changed) {
    // The two installs run side by side. Both are awaited before reporting:
    // neither may outlive a failed upgrade.
    const installs = [
      { lockfile: 'package-lock.json', args: ['ci'], failure: 'Installing root dependencies (npm ci) failed.' },
      { lockfile: 'admin/package-lock.json', args: ['ci', '--prefix', 'admin'], failure: 'Installing admin dependencies (npm ci --prefix admin) failed.' },
    ].filter(({ lockfile }) => changed.includes(lockfile));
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

  const pendingFile = path.resolve(ROOT, command('git', ['rev-parse', '--git-path', PENDING_FILE], 'Could not locate the pending upgrade record.', true).trim());
  // One upgrade at a time: a second could restart engines mid-install or clear this one's record.
  const release = tryLock(`${pendingFile}.lock`);
  if (!release) throw new Error('Another npm run upgrade is already running in this checkout.');
  try {
    await applyUpgrade();
  } finally {
    release();
  }

  async function applyUpgrade() {
    const status = command('git', ['status', '--porcelain', '--untracked-files=no'], 'Could not check for tracked changes.', true);
    if (status.trim()) throw new Error('Commit or stash tracked changes before upgrading.');
    command('git', ['fetch', '--prune'], 'Could not fetch upgrade updates.');
    command('git', ['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'],
      'The current branch needs an upstream that it can fast-forward to. Resolve the branch state before upgrading.');

    // Everything below acts on this one revision, even if upstream moves on meanwhile.
    const [head, upstream] = command('git', ['rev-parse', 'HEAD', '@{upstream}'], 'Could not read the upgrade revisions.', true).trim().split('\n');
    /** @type {string[] | null} */
    let pending = null;
    try {
      pending = JSON.parse(readFileSync(pendingFile, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`Could not read ${pendingFile}: ${error.message}`);
    }
    if (head === upstream && !pending) {
      log('Already up to date.');
      return;
    }

    // Without rename detection, a file moved out of the runtime tree still shows its old path.
    const incoming = command('git', ['diff', '--name-only', '-z', '--no-renames', head, upstream], 'Could not list the incoming changes.', true);
    const changed = [...new Set([...(pending ?? []), ...incoming.split('\0').filter(Boolean)])];
    atomicWriteSync(pendingFile, JSON.stringify(changed));
    const finish = () => rmSync(pendingFile, { force: true });

    function pull() {
      command('git', ['merge', '--ff-only', upstream], 'git merge --ff-only failed.');
    }
    function build() {
      command('npm', ['run', 'build'], 'Building the admin UI (npm run build) failed.');
    }

    if (changed.every(file => NO_RESTART.test(file))) {
      try {
        pull();
        // The gateway reads admin/dist from disk on each request, so a rebuilt UI needs no restart.
        if (changed.some(file => file.startsWith('admin/'))) {
          await installDependencies(changed);
          build();
        }
      } catch (error) {
        throw new Error(`${error.message} ${runningRecovery}`);
      }
      finish();
      log('Upgraded without stopping the stack: no engine or gateway code changed.');
      return;
    }

    const stoppedAt = Date.now();
    try {
      await runStack('stop', { run });
    } catch (error) {
      throw new Error(`Could not stop the Critical Mass stack: ${error.message}`);
    }

    let version;
    try {
      const saved = await backup();
      if (!saved.success) throw new Error(`Backing up data before the upgrade failed: ${saved.error}`);
      log(`Backed up data to ${saved.filename}.`);
      pull();
      await installDependencies(changed);
      build();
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
    log(`The stack was stopped for ${Math.round((Date.now() - stoppedAt) / 1000)}s.`);
    finish();
    log(`Critical Mass v${version} is running.`);
    log('Check fund status on the dashboard.');
  }
}

if (require.main === module) {
  upgrade().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { upgrade };
