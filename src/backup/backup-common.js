// @ts-check
/**
 * Backup common
 *
 * Plumbing shared by the backup, fund-state snapshot and restore modules: the
 * resolved paths, manifest/credential constants, zip/unzip process helpers and
 * configuration readers. This module depends only on lower-level primitives.
 */

const fs = require('fs');
const path = require('path');
const { jsonReadError } = require('../storage/json-diagnostics');
const { spawn } = require('child_process');
const { DATA_DIR, BACKUP_DIR } = require('../config/paths');
const {
  isRestoreBookkeeping, JOURNAL_FILENAME, RESTORE_BOOKKEEPING_PREFIXES, RESTORE_TMP_SUFFIX,
} = require('./restore-apply');
const { CONFIG_LOCK_DIR } = require('../config/config-utils');
const { LEGACY_BASE_SNAPSHOT_FILENAME, readStoredConfig, resolveBaseConfigFile } = require('../config/config-reader');
const { normalizeToMultiExchange } = require('../config/config-schema');

const BACKUPS_DIR = BACKUP_DIR;

/** Archive entry holding the configuration snapshot. */
const MANIFEST_FILENAME = 'backup-manifest.json';

/** Manifest envelope version. Restore rejects anything it does not know. */
const MANIFEST_VERSION = 1;

/** Directory and manifest used by the lightweight hourly fund-state snapshots. */
const FUND_STATE_BACKUP_DIRNAME = 'fund-state';
const FUND_STATE_MANIFEST_FILENAME = 'fund-state-manifest.json';
// Bounds each zip/unzip child. The archive-creation path uses async spawn, so a
// slow archive no longer blocks the gateway event loop or its shutdown drain;
// the sync callers (restore, listing) still block for up to this long.
const SPAWN_TIMEOUT_MS = 60000;
// Largest archive entry the root-collision comparison will buffer from `unzip -p`.
const ROOT_COMPARE_MAX_BYTES = 512 * 1024 * 1024;

/**
 * Promise-wrapped spawn with spawnSync's result shape ({status, error, stdout,
 * stderr}), so callers keep the same exit-code and error handling.
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?: string, timeout?: number, maxBytes?: number}} [options]
 */
const spawnAsync = (command, args, { cwd, timeout = SPAWN_TIMEOUT_MS, maxBytes } = {}) => new Promise((resolve) => {
  const out = [];
  const err = [];
  let outBytes = 0;
  let errBytes = 0;
  let settled = false;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), ...result });
  };
  const child = spawn(command, args, { cwd });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    finish({ status: null, error: new Error(`${command} timed out after ${timeout}ms`) });
  }, timeout);
  const acceptChunk = (stream, chunk) => {
    if (settled) return false;
    if (Number.isFinite(maxBytes)) {
      const next = stream === 'stdout' ? (outBytes += chunk.length) : (errBytes += chunk.length);
      if (next > maxBytes) {
        child.kill('SIGKILL');
        const error = Object.assign(
          new Error(`${command} ${stream} exceeded maxBytes (${maxBytes})`),
          { code: 'ERR_CHILD_PROCESS_MAX_BYTES' },
        );
        finish({ status: null, error });
        return false;
      }
    }
    return true;
  };
  child.stdout.on('data', (chunk) => { if (acceptChunk('stdout', chunk)) out.push(chunk); });
  child.stderr.on('data', (chunk) => { if (acceptChunk('stderr', chunk)) err.push(chunk); });
  child.on('error', (error) => finish({ status: null, error }));
  child.on('close', (status) => finish({ status, error: undefined }));
});

/**
 * Run an async mapper over `items` with at most `concurrency` in-flight calls,
 * preserving result order. Stops scheduling new work on the first error while
 * waiting for already-started workers to settle before rethrowing, so callers
 * can safely clean up staging directories without racing in-flight I/O.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
const mapWithConcurrency = async (items, concurrency, fn) => {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  /** @type {R[]} */
  const results = new Array(items.length);
  let nextIndex = 0;
  let hasError = false;
  /** @type {unknown} */
  let firstError = null;
  const worker = async () => {
    while (!hasError) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  if (hasError) throw firstError;
  return results;
};

const PLACEMENT_INTENT_LOCK = 'placement-intents.json.lock';
const PLACEMENT_INTENT_LOCK_NAMES = [PLACEMENT_INTENT_LOCK, `${PLACEMENT_INTENT_LOCK}.reclaim`];
const PLACEMENT_INTENT_CONTENDER_PREFIX = `${PLACEMENT_INTENT_LOCK}.new-`;
const CONFIG_FILENAME = 'config.json';
const KEY_FILE_SUFFIX = '-keys.json';

// Any sibling of a key file (`.tmp` writer leftovers, or a hand-made `.bak`,
// `.old`, `.backup-<ts>` copy) carries the same secrets, so all are excluded.
const isKeyCredentialArtifact = (name) => name.endsWith(KEY_FILE_SUFFIX)
  || name.includes(`${KEY_FILE_SUFFIX}.`);

const RUNNING_FLAG_FILENAME = 'regime-engine-running.json';

/**
 * Archive exclusions describe Info-ZIP paths. Restore filters describe staged
 * destinations, where config.json can be locally rebuilt. The pre-#2534 base
 * snapshot can hold secrets and is never archived or restored.
 * @type {Array<{
 *   zip: string[],
 *   skip: (name: string, isRoot: boolean, rel: string, options: {legacy: boolean, restoresConfig: boolean}) => boolean
 * }>}
 */
const NON_PORTABLE_ARTIFACTS = [
  ...['backups', 'runs', 'screenshots'].map((name) => ({
    zip: [`${name}/**`],
    skip: (segment, isRoot) => isRoot && segment === name,
  })),
  ...[
    'operator-auth.json', 'providers.json', 'operator-bootstrap-secret', 'ipc-secret',
    CONFIG_FILENAME, LEGACY_BASE_SNAPSHOT_FILENAME,
  ].map((name) => {
    const prefix = `${name}.`;
    return {
      // Any `<name>.<suffix>` sibling (writer temp, .bak, .old, .backup-<ts>)
      // holds the same credential or config as the file it was copied from.
      zip: [name, `${prefix}**`],
      skip: (segment, isRoot, _rel, { legacy, restoresConfig }) => {
        if (!isRoot) return false;
        if (segment.startsWith(prefix)) return true;
        return segment === name && (name !== CONFIG_FILENAME || (legacy && !restoresConfig));
      },
    };
  }),
  ...[CONFIG_LOCK_DIR, MANIFEST_FILENAME].map((name) => ({
    zip: name === CONFIG_LOCK_DIR ? [name, `${name}/**`] : [name],
    skip: (segment, isRoot) => isRoot && segment === name,
  })),
  {
    zip: [`**${KEY_FILE_SUFFIX}`, `**/**${KEY_FILE_SUFFIX}`,
      `**${KEY_FILE_SUFFIX}.**`, `**/**${KEY_FILE_SUFFIX}.**`],
    skip: isKeyCredentialArtifact,
  },
  {
    zip: [
      JOURNAL_FILENAME,
      ...RESTORE_BOOKKEEPING_PREFIXES.flatMap((prefix) => [`${prefix}**`, `${prefix}**/**`]),
      `**${RESTORE_TMP_SUFFIX}`, `**/**${RESTORE_TMP_SUFFIX}`,
    ],
    skip: isRestoreBookkeeping,
  },
  {
    // With zip -ws, single wildcards pin ownership to <exchange>/<pair>/.
    zip: [...PLACEMENT_INTENT_LOCK_NAMES, `${PLACEMENT_INTENT_CONTENDER_PREFIX}*`]
      .flatMap((name) => [`*/*/${name}`, `*/*/${name}/**`]),
    skip: (_name, _isRoot, rel) => {
      const [, , segment = ''] = rel.split(path.sep);
      return PLACEMENT_INTENT_LOCK_NAMES.includes(segment)
        || (segment.startsWith(PLACEMENT_INTENT_CONTENDER_PREFIX) && segment.length > PLACEMENT_INTENT_CONTENDER_PREFIX.length);
    },
  },
  {
    // Process state, not fund data: restoring it would resume a fund the restore just stopped.
    zip: [`*/*/${RUNNING_FLAG_FILENAME}`],
    skip: (_name, _isRoot, rel) => {
      const parts = rel.split(path.sep);
      return parts.length === 3 && parts[2] === RUNNING_FLAG_FILENAME;
    },
  },
];

/**
 * Per-fund files the engine no longer uses (closed-trades.json, #2777;
 * pending-corrective-buys.json, #3445). New full archives and
 * fund-state snapshots leave them out; backups taken before still list them,
 * and restoring one copies the old file back unchanged (nothing reads it). No
 * code deletes a copy already on disk.
 */
const RETIRED_FUND_STATE_FILENAMES = ['closed-trades.json', 'pending-corrective-buys.json'];

const buildZipExcludeArgs = ({ includePriceCache = false, includeTelemetry = false } = {}) => {
  const patterns = NON_PORTABLE_ARTIFACTS.flatMap(({ zip }) => zip);
  // With zip -ws, the single wildcards match only <exchange>/<pair>/<name>.
  patterns.push(...RETIRED_FUND_STATE_FILENAMES.map((name) => `*/*/${name}`));
  if (!includePriceCache) patterns.push('**-price-cache**.json', '**/**-price-cache**.json');
  if (!includeTelemetry) patterns.push('btc-feed/**', 'updown/archive/**');
  return patterns.flatMap((pattern) => ['-x', pattern]);
};

const isRestoreSkippedPath = (name, isRoot, rel, options) =>
  NON_PORTABLE_ARTIFACTS.some(({ skip }) => skip(name, isRoot, rel, options));

/** Callers that have no context logger (CLI, tests) get silence, not console noise. */
const SILENT_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * Resolve every path the service touches from a single data directory, so
 * temp-directory tests can exercise create/restore without going near the live
 * install.
 * @param {{dataDir?: string, baseConfigFile?: string}} [overrides]
 * @returns {{dataDir: string, backupsDir: string, fundStateBackupsDir: string, baseConfigFile: string, userConfigFile: string}}
 */
const resolvePaths = ({ dataDir = DATA_DIR, baseConfigFile } = {}) => ({
  dataDir,
  backupsDir: path.join(dataDir, 'backups'),
  fundStateBackupsDir: path.join(dataDir, 'backups', FUND_STATE_BACKUP_DIRNAME),
  baseConfigFile: baseConfigFile || resolveBaseConfigFile(),
  userConfigFile: path.join(dataDir, CONFIG_FILENAME),
});

/**
 * Ensure backups directory exists
 * @param {string} [dir]
 */
const ensureBackupsDir = (dir = BACKUPS_DIR) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if ((fs.statSync(dir).mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  } catch (error) {
    if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
  }
};

/**
 * Ensure backups directory exists asynchronously
 * @param {string} [dir]
 * @returns {Promise<void>}
 */
const ensureBackupsDirAsync = async (dir = BACKUPS_DIR) => {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    if (((await fs.promises.stat(dir)).mode & 0o777) !== 0o700) await fs.promises.chmod(dir, 0o700);
  } catch (error) {
    if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
  }
};

/**
 * Reject filenames that could escape the backups directory or name something
 * that is not one of our archives. Shared by every filename-taking entrypoint.
 * @param {string} filename
 * @returns {string|null} Error message, or null when the name is acceptable
 */
const backupFilenameError = (filename) => {
  if (typeof filename !== 'string' || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return 'Invalid filename';
  }
  if (!filename.startsWith('backup-') || !filename.endsWith('.zip')) {
    return 'Invalid backup filename format';
  }
  return null;
};

/**
 * Resolve an archive path, rejecting bad names, missing files and non-regular
 * files (symlink protection).
 * @param {string} filename
 * @param {string} backupsDir
 * @returns {{ok: true, zipPath: string, error?: undefined} | {ok: false, zipPath?: undefined, error: string}}
 */
const resolveArchivePath = (filename, backupsDir) => {
  const nameError = backupFilenameError(filename);
  if (nameError) return { ok: false, error: nameError };

  const zipPath = path.join(backupsDir, filename);
  let stat;
  try {
    stat = fs.lstatSync(zipPath);
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'Backup not found' : 'Failed to access backup file' };
  }
  if (!stat.isFile()) return { ok: false, error: 'Invalid backup file' };
  return { ok: true, zipPath };
};

/**
 * Resolve an archive path asynchronously, rejecting bad names, missing files
 * and non-regular files (symlink protection).
 * @param {string} filename
 * @param {string} backupsDir
 * @returns {Promise<{ok: true, zipPath: string, error?: undefined} | {ok: false, zipPath?: undefined, error: string}>}
 */
const resolveArchivePathAsync = async (filename, backupsDir) => {
  const nameError = backupFilenameError(filename);
  if (nameError) return { ok: false, error: nameError };

  const zipPath = path.join(backupsDir, filename);
  let stat;
  try {
    stat = await fs.promises.lstat(zipPath);
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'Backup not found' : 'Failed to access backup file' };
  }
  if (!stat.isFile()) return { ok: false, error: 'Invalid backup file' };
  return { ok: true, zipPath };
};

/**
 * Read and parse a JSON file. A missing file is not an error (value is null).
 * @param {string} file
 * @returns {{ok: true, value: Object|null} | {ok: false, error: string}}
 */
const readJsonFile = (file) => {
  if (!fs.existsSync(file)) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    const diagnostic = jsonReadError(err, path.basename(file));
    return { ok: false, error: diagnostic.message };
  }
};

/**
 * Read the complete configuration from explicit paths, bypassing the live
 * config cache (see `readStoredConfig`).
 * @param {{baseConfigFile: string, userConfigFile: string}} paths
 * @returns {{ok: true, config: Object, error?: undefined} | {ok: false, config?: undefined, error: string}}
 */
const readEffectiveConfig = (paths) => {
  try {
    return { ok: true, config: normalizeToMultiExchange(readStoredConfig(paths).config) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
};

// unzip treats a member argument as a glob, even when passed as a separate
// argument. Escape metacharacters so a read cannot concatenate other members.
const unzipMember = (name) => name.replace(/[\\*?\[\]]/g, '\\$&');

module.exports = {
  buildZipExcludeArgs,
  isRestoreSkippedPath,
  RETIRED_FUND_STATE_FILENAMES,
  BACKUPS_DIR,
  MANIFEST_FILENAME,
  MANIFEST_VERSION,
  FUND_STATE_MANIFEST_FILENAME,
  ROOT_COMPARE_MAX_BYTES,
  spawnAsync,
  mapWithConcurrency,
  SILENT_LOGGER,
  resolvePaths,
  ensureBackupsDir,
  ensureBackupsDirAsync,
  resolveArchivePath,
  resolveArchivePathAsync,
  readJsonFile,
  readEffectiveConfig,
  unzipMember,
};
