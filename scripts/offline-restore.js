#!/usr/bin/env node
// @ts-check
// Restore a backup with the native PM2 stack offline. See src/offline-restore.js.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const USAGE = `Usage:
  npm run restore:offline -- <backup-file.zip> [--accept-fund-removal] [--acknowledge-removed-fund <exchange/pair>]...
                                [--accept-legacy-without-base] [--legacy-base-config <config.json>]
  npm run restore:offline -- --recover <reservation-id>
  npm run restore:offline -- --clear-stale-writers`;

/** @param {string[]} argv */
function parseArgs(argv) {
  const parsed = { mode: 'restore', filename: '', reservationId: '', options: /** @type {Record<string, unknown>} */ ({}) };
  const setMode = (mode) => {
    if (parsed.mode !== 'restore') throw new Error(`Choose one of --recover or --clear-stale-writers.\n${USAGE}`);
    parsed.mode = mode;
  };
  const acknowledged = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error(`${arg} needs a value.\n${USAGE}`);
      return next;
    };
    if (arg === '--recover') { setMode('recover'); parsed.reservationId = value(); }
    else if (arg === '--clear-stale-writers') setMode('clear');
    else if (arg === '--accept-fund-removal') parsed.options.acceptFundRemoval = true;
    else if (arg === '--acknowledge-removed-fund') acknowledged.push(value());
    else if (arg === '--accept-legacy-without-base') parsed.options.acceptLegacyWithoutBase = true;
    else if (arg === '--legacy-base-config') parsed.options.legacyBaseConfig = JSON.parse(fs.readFileSync(value(), 'utf8'));
    else if (!arg.startsWith('--') && !parsed.filename) parsed.filename = arg;
    else throw new Error(`Unexpected argument ${arg}.\n${USAGE}`);
  }
  if (acknowledged.length) parsed.options.acknowledgedRemovedFunds = acknowledged;
  if (parsed.mode === 'restore' && !parsed.filename) throw new Error(USAGE);
  if (parsed.mode !== 'restore' && (parsed.filename || Object.keys(parsed.options).length)) {
    throw new Error(`--${parsed.mode === 'recover' ? 'recover' : 'clear-stale-writers'} takes no archive or restore options.\n${USAGE}`);
  }
  return parsed;
}

/** @param {string[]} argv @param {{run?: import('./pm2-stack').CommandRunner, dataDir?: string, inContainer?: boolean}} [deps] */
async function main(argv, { run = spawnSync, dataDir, inContainer = fs.existsSync('/.dockerenv') } = {}) {
  const args = parseArgs(argv);
  if (inContainer) {
    return { ok: /** @type {const} */ (false), code: 'unsupported-deployment', error: 'Offline restore supports the native PM2 stack only. In Docker, restore from the dashboard.' };
  }
  // Resolve the data directory exactly as `npm start` does before loading modules that capture it.
  require('../src/runtime-env').loadRuntimeEnv();
  const DATA_DIR = dataDir ?? require('../src/paths').DATA_DIR;
  const { createStack, NAMES, main: stackMain } = require('./pm2-stack');
  const { runOfflineRestore, recoverOfflineRestore, clearStaleWriters } = require('../src/offline-restore');
  const stack = { ...createStack(run), names: NAMES };
  const logger = { info: console.log, warn: console.log, error: console.error };

  if (args.mode === 'clear') return clearStaleWriters({ dataDir: DATA_DIR, stack });
  if (args.mode === 'recover') {
    const { recoverIncompleteRestore } = require('../src/restore-apply');
    return recoverOfflineRestore({ dataDir: DATA_DIR, reservationId: args.reservationId, stack, recoverIncompleteRestore, logger });
  }
  const { stageRestore, applyStaged, createBackup } = require('../src/backup-service');
  return runOfflineRestore({
    filename: args.filename,
    options: args.options,
    dataDir: DATA_DIR,
    stack,
    stageRestore,
    applyStaged,
    createBackup: () => createBackup(),
    startStack: () => stackMain('start', { run }),
    logger,
  });
}

if (require.main === module) {
  main(process.argv.slice(2)).then((outcome) => {
    if (outcome.ok) console.log(outcome.message);
    else {
      console.error(outcome.error);
      process.exitCode = 1;
    }
  }, (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs };
