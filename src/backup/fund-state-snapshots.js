// @ts-check
/**
 * Fund-state snapshots
 *
 * The lightweight hourly per-fund snapshots (create, list, prune, validate and
 * restore), plus the fund-state, placement-intent and DCA-import-journal checks
 * that full archive restore shares with them.
 */

const fs = require('fs');
const path = require('path');
const { fsyncDir, fsyncDirAsync } = require('../storage/fsync-dir');
const { fsyncFile, fsyncFileAsync } = require('../storage/durable-write');
const { validatePersistedPayload, classifyPayloadPath } = require('../storage/persisted-payload-validation');
const { applyStagedFilesAsync, STAGE_PREFIX } = require('./restore-apply');
const { normalizeExchangeBlock, GLOBAL_DEFAULTS } = require('../config/config-utils');
const { JOURNAL_FILENAME: DCA_IMPORT_JOURNAL_FILENAME } = require('../dca-legacy/dca-conversion-transaction');
const { PLACEMENT_INTENTS_FILENAME, parsePlacementIntentsDocument, assertPlacementIntentRows } = require('../storage/placement-intent-document');
const { ensureBackupsDir, ensureBackupsDirAsync, FUND_STATE_MANIFEST_FILENAME, readEffectiveConfig, resolvePaths, RETIRED_FUND_STATE_FILENAMES, SILENT_LOGGER } = require('./backup-common');
const { NON_EXCHANGE_DIRS } = require('./backup-layout-translation');

const FUND_STATE_MANIFEST_VERSION = 1;
// manual-trades.json and pending-corrective-buys.json name the open recovery
// buys that engine startup must not cancel as orphans; a fund restored without
// them loses those buys and their sell pairing.
const FUND_STATE_SNAPSHOT_FILENAMES = [
  'fill-ledger.json',
  'regime-state.json',
  'state.json',
  'dry-run-state.json',
  'manual-trades.json',
  'pending-corrective-buys.json',
];
// Placement intents are safety metadata, not accounting: a missing file means
// "no intents at snapshot time", never "erase the destination's blockers". They
// are therefore copied and validated with the snapshot but kept out of
// FUND_STATE_SNAPSHOT_FILENAMES, which drives absence operations and discovery
// of restored funds in full archives.
const FUND_STATE_CAPTURED_FILENAMES = [...FUND_STATE_SNAPSHOT_FILENAMES, PLACEMENT_INTENTS_FILENAME];

const isSafeFundStateSegment = (value) => typeof value === 'string' && /^[A-Za-z0-9._-]+$/.test(value)
  && value !== '.' && value !== '..';

/**
 * Return the configured exchange/pair identities without reading the live
 * config cache. The snapshot is deliberately derived from configuration so a
 * fund directory that is no longer configured is never copied back into the
 * recovery set by accident.
 * @param {Object} config
 * @returns {Array<{exchange: string, pair: string}>}
 */
const configuredFundIdentities = (config) => Object.entries(config?.exchanges || {}).flatMap(([exchange, block]) =>
  Object.keys(normalizeExchangeBlock(block).pairs || {}).map((pair) => ({ exchange, pair }))
);

/**
 * Complete the accounting generation for precisely the restored funds. A missing
 * sidecar means absence, so every missing file is removed from the live fund.
 */
const planAbsentFundState = (stageDir, funds) => funds.flatMap(({ exchange, pair }) => {
  if ([exchange, pair].some((segment) => !isSafeFundStateSegment(segment) || segment === '.' || segment === '..')) {
    throw new Error('Unsafe fund identity in restore plan');
  }
  return FUND_STATE_SNAPSHOT_FILENAMES.flatMap((name) => {
    const dest = path.join(exchange, pair, name);
    if (fs.existsSync(path.join(stageDir, dest))) return [];
    return [{ dest, operation: 'remove' }];
  });
});

/**
 * Full archives can include retired funds and pre-manifest layouts. After layout
 * translation, discover only directories carrying authoritative accounting files;
 * also include the archive's configured funds, including entirely empty ones.
 * Never infer a restored fund from destination state or a cache-only directory.
 */
const restoredArchiveFunds = (stageDir, snapshot) => {
  const funds = new Map(configuredFundIdentities(snapshot).map((fund) => [path.join(fund.exchange, fund.pair), fund]));
  for (const exchange of fs.readdirSync(stageDir, { withFileTypes: true })) {
    if (!exchange.isDirectory() || NON_EXCHANGE_DIRS.has(exchange.name) || exchange.name.startsWith('.')) continue;
    for (const pair of fs.readdirSync(path.join(stageDir, exchange.name), { withFileTypes: true })) {
      if (!pair.isDirectory() || pair.name.startsWith('.')) continue;
      const fundDir = path.join(stageDir, exchange.name, pair.name);
      if (fs.readdirSync(fundDir).some((name) => FUND_STATE_SNAPSHOT_FILENAMES.includes(name))) {
        funds.set(path.join(exchange.name, pair.name), { exchange: exchange.name, pair: pair.name });
      }
    }
  }
  return [...funds.values()];
};

/**
 * Funds whose directory under `dataDir` still holds an interrupted DCA import
 * journal (#1809). Its accounting files may be a partially published
 * generation, and the next recovery pass rolls the journal's target bytes
 * forward over any file still matching the recorded originals — so a snapshot
 * of that fund is not a recovery point, and a restore under it is either
 * replayed or stranded. Resolved against `dataDir` rather than through
 * hasPendingDcaImport (which uses the live DATA_DIR) so it sees exactly the
 * directories this backup or restore touches.
 * @param {string} dataDir
 * @param {Array<{exchange: string, pair: string}>} funds
 * @returns {Array<{exchange: string, pair: string}>}
 */
const fundsWithPendingDcaImport = (dataDir, funds) => funds.filter(({ exchange, pair }) =>
  fs.existsSync(path.join(dataDir, exchange, pair, DCA_IMPORT_JOURNAL_FILENAME)));

/**
 * Async variant of fundsWithPendingDcaImport.
 * @param {string} dataDir
 * @param {Array<{exchange: string, pair: string}>} funds
 * @returns {Promise<Array<{exchange: string, pair: string}>>}
 */
const fundsWithPendingDcaImportAsync = async (dataDir, funds) => {
  const pending = [];
  for (const fund of funds) {
    try {
      await fs.promises.access(path.join(dataDir, fund.exchange, fund.pair, DCA_IMPORT_JOURNAL_FILENAME));
      pending.push(fund);
    } catch {
      // Missing or inaccessible journal means no pending import for this fund.
    }
  }
  return pending;
};

/**
 * Async existence check matching fs.existsSync's boolean contract.
 * @param {string} target
 * @returns {Promise<boolean>}
 */
const pathExistsAsync = async (target) => {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
};

/**
 * Refusal for a pending import. The journal and every accounting byte are left
 * untouched: recovery, not the backup service, decides that import's outcome.
 * @param {Array<{exchange: string, pair: string}>} funds
 * @param {string} consequence - What was not done
 * @returns {{code: string, error: string}}
 */
const pendingDcaImportRefusal = (funds, consequence) => ({
  code: 'dca-import-pending',
  error: `${funds.map(({ exchange, pair }) => `${exchange}/${pair}`).join(', ')} ${funds.length === 1 ? 'has' : 'have'} an interrupted DCA import awaiting recovery (${DCA_IMPORT_JOURNAL_FILENAME}). `
    + 'Finish import recovery first — start the fund or retry the import so the journal is completed and removed — then try again. '
    + consequence,
});

/**
 * Archive-relative paths (any depth) that are DCA import journals. An archive
 * carrying one was taken mid-import: restoring it would reinstate the journal,
 * and recovery would then replay that import over the restored state.
 * @param {string[]} relPaths - `/`-separated paths
 * @returns {string[]}
 */
const dcaImportJournalPaths = (relPaths) => relPaths.filter((rel) => rel.split('/').pop() === DCA_IMPORT_JOURNAL_FILENAME);

/** @param {string[]} journals */
const archivedDcaImportRefusal = (journals) => ({
  code: 'archive-dca-import-pending',
  error: `This archive was taken while a DCA import was unresolved (${journals.join(', ')}), so its accounting files may be a partially published generation. `
    + 'Restore an archive taken after that import\'s recovery completed. No files were changed.',
});

/**
 * Apply the accounting readers' compatibility rules to files already on disk
 * (a snapshot or a staging tree), read-only. The caller supplies the paths to
 * check, relative to `root`.
 * @param {string} root
 * @param {Array<string>} relPaths - forward-slash relative paths
 * @param {Map<string, string>} [targets] - Translated destinations of legacy root artifacts
 * @returns {{ok: true, error?: undefined} | {ok: false, error: string}}
 */
const checkPersistedPayloads = (root, relPaths, targets) => {
  for (const rel of relPaths) {
    const target = targets?.get(rel) ?? rel;
    if (!classifyPayloadPath(target)) continue;
    let content;
    try {
      content = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
    } catch (error) {
      return { ok: false, error: `${rel} is not readable: ${error.message}` };
    }
    const checked = validatePersistedPayload(target, content);
    if (!checked.ok) return checked;
  }
  return { ok: true };
};

/**
 * Async variant of checkPersistedPayloads.
 * @param {string} root
 * @param {Array<string>} relPaths - forward-slash relative paths
 * @param {Map<string, string>} [targets] - Translated destinations of legacy root artifacts
 * @returns {Promise<{ok: true, error?: undefined} | {ok: false, error: string}>}
 */
const checkPersistedPayloadsAsync = async (root, relPaths, targets) => {
  for (const rel of relPaths) {
    const target = targets?.get(rel) ?? rel;
    if (!classifyPayloadPath(target)) continue;
    let content;
    try {
      content = await fs.promises.readFile(path.join(root, ...rel.split('/')), 'utf8');
    } catch (error) {
      return { ok: false, error: `${rel} is not readable: ${error.message}` };
    }
    const checked = validatePersistedPayload(target, content);
    if (!checked.ok) return checked;
  }
  return { ok: true };
};

/**
 * Relative paths of the accounting files in an extracted staging tree: the
 * data-root files plus `<exchange>/<file>` and `<exchange>/<pair>/<file>`.
 * @param {string} root
 * @returns {Array<string>}
 */
const listStagedPayloadPaths = (root) => {
  const found = [];
  const walk = (dir, segments) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = [...segments, entry.name];
      if (entry.isFile() && classifyPayloadPath(next.join('/'))) found.push(next.join('/'));
      else if (entry.isDirectory() && next.length < 3 && !(next.length === 1 && NON_EXCHANGE_DIRS.has(entry.name))) walk(path.join(dir, entry.name), next);
    }
  };
  walk(root, []);
  return found;
};

/**
 * Validate a complete recovery point without mutating it. Restore stages use
 * the selected fund's manifest in memory so it is never applied as live state.
 * @param {string} snapshotDir
 * @param {string} snapshotId
 * @param {Object} [stagedManifest]
 * @returns {{ok: true, manifest: Object, error?: undefined} | {ok: false, manifest?: undefined, error: string}}
 */
const validateFundStateSnapshot = (snapshotDir, snapshotId, stagedManifest) => {
  // lstat every component: checking only the leaf permits an exchange or pair
  // symlink to make an otherwise supported filename escape the recovery tree.
  const checkPath = (segments, directory = false, readContents = false) => {
    let current = snapshotDir;
    for (let i = -1; i < segments.length; i++) {
      if (i >= 0) current = path.join(current, segments[i]);
      const stat = fs.lstatSync(current);
      const expectDirectory = i < segments.length - 1 || directory;
      if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) {
        throw new Error(`${segments.join('/') || 'snapshot directory'} must be a regular ${expectDirectory ? 'directory' : 'file'} (symlinks are not supported)`);
      }
    }
    if (!directory) {
      // Opening with no-follow also refuses a leaf replaced after lstat. An
      // actual read detects unreadable storage, rather than trusting mode bits.
      const fd = fs.openSync(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (!fs.fstatSync(fd).isFile()) throw new Error(`${segments.join('/')} must be a regular file`);
        if (readContents) return fs.readFileSync(fd, 'utf8');
        fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
  };
  try {
    checkPath([], true);
    let manifest = stagedManifest;
    if (!manifest) {
      manifest = JSON.parse(checkPath([FUND_STATE_MANIFEST_FILENAME], false, true));
    }
    if (!manifest || Array.isArray(manifest) || manifest.manifestVersion !== FUND_STATE_MANIFEST_VERSION
      || !isSafeFundStateSegment(manifest.snapshotId) || manifest.snapshotId !== snapshotId
      || typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))
      || !Array.isArray(manifest.funds) || manifest.funds.length === 0
      || (manifest.placementIntentsCaptured !== undefined && manifest.placementIntentsCaptured !== true)) {
      throw new Error(`${FUND_STATE_MANIFEST_FILENAME} is malformed or unsupported (check identity, creation time and funds)`);
    }
    const identities = new Set();
    for (const fund of manifest.funds) {
      if (!fund || !isSafeFundStateSegment(fund.exchange) || !isSafeFundStateSegment(fund.pair)
        || !Array.isArray(fund.files) || fund.files.length === 0) {
        throw new Error('Snapshot contains a malformed fund identity or empty state file list');
      }
      const identity = `${fund.exchange}/${fund.pair}`;
      if (identities.has(identity)) throw new Error(`Snapshot contains duplicate fund identity: ${identity}`);
      identities.add(identity);
      const filenames = new Set();
      for (const name of fund.files) {
        // A snapshot taken before #2777 may list a retired file; it restores as-is.
        if (!(FUND_STATE_CAPTURED_FILENAMES.includes(name) || RETIRED_FUND_STATE_FILENAMES.includes(name)) || filenames.has(name)) {
          throw new Error(`Snapshot contains an unsupported or duplicate state file for ${identity}`);
        }
        filenames.add(name);
        const file = `${identity}/${name}`;
        // Snapshot manifests identify their own funds, including names that the
        // archive-wide path classifier reserves for non-fund data.
        const kind = classifyPayloadPath(file) ?? (name === PLACEMENT_INTENTS_FILENAME ? 'placement-intents' : null);
        if (kind === 'placement-intents' || kind === 'manual-trades' || kind === 'corrective-buys') {
          const checked = validatePersistedPayload(file, checkPath([fund.exchange, fund.pair, name], false, true), kind);
          if (!checked.ok) throw new Error(checked.error);
        } else {
          checkPath([fund.exchange, fund.pair, name]);
        }
      }
    }
    return { ok: true, manifest };
  } catch (error) {
    return { ok: false, error: `Fund-state snapshot is incomplete or invalid: ${error.message}` };
  }
};

/**
 * Async variant of validateFundStateSnapshot. Preserves per-component lstat
 * and O_NOFOLLOW/O_NONBLOCK file checks without blocking the event loop.
 * @param {string} snapshotDir
 * @param {string} snapshotId
 * @param {Object} [stagedManifest]
 * @returns {Promise<{ok: true, manifest: Object, error?: undefined} | {ok: false, manifest?: undefined, error: string}>}
 */
const validateFundStateSnapshotAsync = async (snapshotDir, snapshotId, stagedManifest) => {
  const checkPath = async (segments, directory = false) => {
    let current = snapshotDir;
    for (let i = -1; i < segments.length; i++) {
      if (i >= 0) current = path.join(current, segments[i]);
      const stat = await fs.promises.lstat(current);
      const expectDirectory = i < segments.length - 1 || directory;
      if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) {
        throw new Error(`${segments.join('/') || 'snapshot directory'} must be a regular ${expectDirectory ? 'directory' : 'file'} (symlinks are not supported)`);
      }
    }
    return current;
  };
  const openCheckedFile = async (segments, readContents = false) => {
    const current = await checkPath(segments, false);
    const handle = await fs.promises.open(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error(`${segments.join('/')} must be a regular file`);
      if (readContents) return await handle.readFile({ encoding: 'utf8' });
      await handle.read(Buffer.alloc(1), 0, 1, 0);
      return '';
    } finally {
      await handle.close();
    }
  };
  try {
    await checkPath([], true);
    let manifest = stagedManifest;
    if (!manifest) {
      manifest = JSON.parse(await openCheckedFile([FUND_STATE_MANIFEST_FILENAME], true));
    }
    if (!manifest || Array.isArray(manifest) || manifest.manifestVersion !== FUND_STATE_MANIFEST_VERSION
      || !isSafeFundStateSegment(manifest.snapshotId) || manifest.snapshotId !== snapshotId
      || typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))
      || !Array.isArray(manifest.funds) || manifest.funds.length === 0
      || (manifest.placementIntentsCaptured !== undefined && manifest.placementIntentsCaptured !== true)) {
      throw new Error(`${FUND_STATE_MANIFEST_FILENAME} is malformed or unsupported (check identity, creation time and funds)`);
    }
    const identities = new Set();
    for (const fund of manifest.funds) {
      if (!fund || !isSafeFundStateSegment(fund.exchange) || !isSafeFundStateSegment(fund.pair)
        || !Array.isArray(fund.files) || fund.files.length === 0) {
        throw new Error('Snapshot contains a malformed fund identity or empty state file list');
      }
      const identity = `${fund.exchange}/${fund.pair}`;
      if (identities.has(identity)) throw new Error(`Snapshot contains duplicate fund identity: ${identity}`);
      identities.add(identity);
      const filenames = new Set();
      for (const name of fund.files) {
        if (!(FUND_STATE_CAPTURED_FILENAMES.includes(name) || RETIRED_FUND_STATE_FILENAMES.includes(name)) || filenames.has(name)) {
          throw new Error(`Snapshot contains an unsupported or duplicate state file for ${identity}`);
        }
        filenames.add(name);
        const file = `${identity}/${name}`;
        const kind = classifyPayloadPath(file) ?? (name === PLACEMENT_INTENTS_FILENAME ? 'placement-intents' : null);
        if (kind === 'placement-intents' || kind === 'manual-trades' || kind === 'corrective-buys') {
          const checked = validatePersistedPayload(file, await openCheckedFile([fund.exchange, fund.pair, name], true), kind);
          if (!checked.ok) throw new Error(checked.error);
        } else {
          await openCheckedFile([fund.exchange, fund.pair, name]);
        }
      }
    }
    return { ok: true, manifest };
  } catch (error) {
    return { ok: false, error: `Fund-state snapshot is incomplete or invalid: ${error.message}` };
  }
};

/**
 * Async variant of directorySizeBytes without following symlinks.
 * @param {string} root
 * @returns {Promise<number>}
 */
const directorySizeBytesAsync = async (root) => {
  let total = 0;
  for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) total += await directorySizeBytesAsync(full);
    else if (entry.isFile()) total += (await fs.promises.stat(full)).size;
  }
  return total;
};

/**
 * Calculate a snapshot's size without following symlinks.
 * @param {string} root
 * @returns {number}
 */
const directorySizeBytes = (root) => {
  let total = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) total += directorySizeBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
};

/**
 * Listing entries keyed by snapshot directory identity. Published snapshots are
 * immutable, so an unchanged directory (path, mtime, ctime) and manifest
 * (mtime, size) keep their validated entry instead of re-reading every file on
 * each GET /api/backups.
 * @type {Map<string, {key: string, entry: Object|null}>}
 */
const snapshotListingCache = new Map();

/** In-flight async cold-cache validations keyed by `${snapshotDir}:${key}`. */
const pendingSnapshotListing = new Map();

const snapshotListingKey = (snapshotDir) => {
  const dir = fs.lstatSync(snapshotDir);
  const manifest = fs.lstatSync(path.join(snapshotDir, FUND_STATE_MANIFEST_FILENAME));
  return `${dir.mtimeMs}:${dir.ctimeMs}:${manifest.mtimeMs}:${manifest.ctimeMs}:${manifest.size}`;
};

const snapshotListingKeyAsync = async (snapshotDir) => {
  const dir = await fs.promises.lstat(snapshotDir);
  const manifest = await fs.promises.lstat(path.join(snapshotDir, FUND_STATE_MANIFEST_FILENAME));
  return `${dir.mtimeMs}:${dir.ctimeMs}:${manifest.mtimeMs}:${manifest.ctimeMs}:${manifest.size}`;
};

const buildSnapshotListing = (snapshotDir, name) => {
  const parsed = validateFundStateSnapshot(snapshotDir, name);
  if (!parsed.ok) return null;
  const { manifest } = parsed;
  try {
    return {
      snapshotId: manifest.snapshotId,
      createdAt: manifest.createdAt,
      funds: manifest.funds,
      // Snapshots from before intents were captured cannot recover them.
      placementIntentsCaptured: manifest.placementIntentsCaptured === true,
      sizeBytes: directorySizeBytes(snapshotDir),
    };
  } catch (_error) {
    return null; // A snapshot may disappear while it is being listed.
  }
};

const buildSnapshotListingAsync = async (snapshotDir, name) => {
  const parsed = await validateFundStateSnapshotAsync(snapshotDir, name);
  if (!parsed.ok) return null;
  const { manifest } = parsed;
  try {
    return {
      snapshotId: manifest.snapshotId,
      createdAt: manifest.createdAt,
      funds: manifest.funds,
      placementIntentsCaptured: manifest.placementIntentsCaptured === true,
      sizeBytes: await directorySizeBytesAsync(snapshotDir),
    };
  } catch (_error) {
    return null; // A snapshot may disappear while it is being listed.
  }
};

/**
 * Published snapshot directory names (staging and unsafe names excluded).
 * @param {ReturnType<typeof resolvePaths>} paths
 * @returns {string[]}
 */
const listSnapshotNames = (paths) => (!fs.existsSync(paths.fundStateBackupsDir) ? [] : fs
  .readdirSync(paths.fundStateBackupsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && isSafeFundStateSegment(entry.name) && !entry.name.startsWith('.'))
  .map((entry) => entry.name));

/**
 * Async variant of listSnapshotNames.
 * @param {ReturnType<typeof resolvePaths>} paths
 * @returns {Promise<string[]>}
 */
const listSnapshotNamesAsync = async (paths) => {
  let entries;
  try {
    entries = await fs.promises.readdir(paths.fundStateBackupsDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && isSafeFundStateSegment(entry.name) && !entry.name.startsWith('.'))
    .map((entry) => entry.name);
};

const newestSnapshotFirst = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt);

/**
 * List the hourly fund-state snapshots, newest first.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, cached?: boolean}} [options]
 *   `cached` reuses validation of unchanged snapshot directories (read-only listing
 *   endpoints); retention and recovery callers always re-validate from disk.
 * @returns {Array<{snapshotId: string, createdAt: string, funds: Array<Object>, placementIntentsCaptured: boolean, sizeBytes: number}>}
 */
const listFundStateBackups = ({ paths: pathOverrides, cached = false } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const names = listSnapshotNames(paths);
  if (cached) {
    // Forget pruned snapshots so the cache cannot grow without bound.
    const live = new Set(names.map((name) => path.join(paths.fundStateBackupsDir, name)));
    for (const dir of snapshotListingCache.keys()) {
      if (dir.startsWith(paths.fundStateBackupsDir + path.sep) && !live.has(dir)) snapshotListingCache.delete(dir);
    }
  }
  return names
    .map((name) => {
      const snapshotDir = path.join(paths.fundStateBackupsDir, name);
      if (!cached) return buildSnapshotListing(snapshotDir, name);
      let key;
      try {
        key = snapshotListingKey(snapshotDir);
      } catch (_error) {
        snapshotListingCache.delete(snapshotDir);
        return null; // Missing/unreadable manifest: not a usable snapshot.
      }
      const hit = snapshotListingCache.get(snapshotDir);
      if (hit?.key === key) return hit.entry;
      const built = buildSnapshotListing(snapshotDir, name);
      snapshotListingCache.set(snapshotDir, { key, entry: built });
      return built;
    })
    .filter(Boolean)
    .sort(newestSnapshotFirst);
};

/**
 * List the hourly fund-state snapshots asynchronously, newest first.
 * Deduplicates concurrent cold-cache validations per snapshot key and validates
 * candidates sequentially to prevent unbounded I/O fan-out.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, cached?: boolean}} [options]
 * @returns {Promise<Array<{snapshotId: string, createdAt: string, funds: Array<Object>, placementIntentsCaptured: boolean, sizeBytes: number}>>}
 */
const listFundStateBackupsAsync = async ({ paths: pathOverrides, cached = false } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const names = await listSnapshotNamesAsync(paths);
  if (cached) {
    const live = new Set(names.map((name) => path.join(paths.fundStateBackupsDir, name)));
    for (const dir of snapshotListingCache.keys()) {
      if (dir.startsWith(paths.fundStateBackupsDir + path.sep) && !live.has(dir)) snapshotListingCache.delete(dir);
    }
  }
  const results = [];
  for (const name of names) {
    const snapshotDir = path.join(paths.fundStateBackupsDir, name);
    if (!cached) {
      const built = await buildSnapshotListingAsync(snapshotDir, name);
      if (built) results.push(built);
      continue;
    }
    let key;
    try {
      key = await snapshotListingKeyAsync(snapshotDir);
    } catch (_error) {
      snapshotListingCache.delete(snapshotDir);
      continue; // Missing/unreadable manifest: not a usable snapshot.
    }
    const hit = snapshotListingCache.get(snapshotDir);
    if (hit?.key === key) {
      if (hit.entry) results.push(hit.entry);
      continue;
    }
    const pendingKey = `${snapshotDir}:${key}`;
    if (!pendingSnapshotListing.has(pendingKey)) {
      const pending = buildSnapshotListingAsync(snapshotDir, name)
        .then((built) => {
          snapshotListingCache.set(snapshotDir, { key, entry: built });
          return built;
        })
        .finally(() => pendingSnapshotListing.delete(pendingKey));
      pendingSnapshotListing.set(pendingKey, pending);
    }
    const built = await pendingSnapshotListing.get(pendingKey);
    if (built) results.push(built);
  }
  return results.sort(newestSnapshotFirst);
};

/**
 * The creation time a snapshot's manifest claims, before any validation.
 * @param {string} snapshotDir
 * @returns {number} epoch ms, or NaN when the manifest is unreadable
 */
const claimedSnapshotTime = (snapshotDir) => {
  try {
    const file = path.join(snapshotDir, FUND_STATE_MANIFEST_FILENAME);
    if (!fs.lstatSync(file).isFile()) return NaN;
    return Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).createdAt);
  } catch {
    return NaN;
  }
};

/**
 * Epoch ms of the newest valid fund-state snapshot, or null when none exist.
 * Validates newest-first and stops at the first good one.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}}} [options]
 * @returns {number | null}
 */
const getNewestFundStateBackupTime = ({ paths: pathOverrides } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const candidates = listSnapshotNames(paths)
    .map((name) => ({ name, time: claimedSnapshotTime(path.join(paths.fundStateBackupsDir, name)) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => b.time - a.time);
  const newest = candidates.find(({ name }) => validateFundStateSnapshot(path.join(paths.fundStateBackupsDir, name), name).ok);
  return newest ? newest.time : null;
};

/**
 * Async variant of claimedSnapshotTime.
 * @param {string} snapshotDir
 * @returns {Promise<number>} epoch ms, or NaN when the manifest is unreadable
 */
const claimedSnapshotTimeAsync = async (snapshotDir) => {
  try {
    const file = path.join(snapshotDir, FUND_STATE_MANIFEST_FILENAME);
    if (!(await fs.promises.lstat(file)).isFile()) return NaN;
    return Date.parse(JSON.parse(await fs.promises.readFile(file, 'utf8')).createdAt);
  } catch {
    return NaN;
  }
};

/**
 * Epoch ms of the newest valid fund-state snapshot, or null when none exist.
 * Async counterpart of getNewestFundStateBackupTime; validates newest-first and
 * stops at the first good one without blocking the event loop.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}}} [options]
 * @returns {Promise<number | null>}
 */
const getNewestFundStateBackupTimeAsync = async ({ paths: pathOverrides } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const names = await listSnapshotNamesAsync(paths);
  const candidates = [];
  for (const name of names) {
    const time = await claimedSnapshotTimeAsync(path.join(paths.fundStateBackupsDir, name));
    if (Number.isFinite(time)) candidates.push({ name, time });
  }
  candidates.sort((a, b) => b.time - a.time);
  for (const { name, time } of candidates) {
    const parsed = await validateFundStateSnapshotAsync(path.join(paths.fundStateBackupsDir, name), name);
    if (parsed.ok) return time;
  }
  return null;
};

/**
 * Prune hourly fund-state snapshots independently from the full archive
 * retention policy.
 * @param {number} [maxBackups]
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}}} [options]
 * @returns {{pruned: number, remaining: number}}
 */
const pruneFundStateBackups = (maxBackups, { paths: pathOverrides } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const keep = Number.isInteger(maxBackups) && maxBackups >= 1
    ? maxBackups
    : GLOBAL_DEFAULTS.backup.fundStateMaxBackups;
  // Only valid snapshots count toward retention or are deleted; sizes are not needed.
  const backups = listSnapshotNames(paths)
    .flatMap((name) => {
      const parsed = validateFundStateSnapshot(path.join(paths.fundStateBackupsDir, name), name);
      return parsed.ok ? [parsed.manifest] : [];
    })
    .sort(newestSnapshotFirst);
  let pruned = 0;
  for (const backup of backups.slice(keep)) {
    fs.rmSync(path.join(paths.fundStateBackupsDir, backup.snapshotId), { recursive: true, force: true });
    pruned++;
  }
  return { pruned, remaining: backups.length - pruned };
};

/**
 * Async counterpart of pruneFundStateBackups. Counts only valid snapshots
 * toward fundStateMaxBackups and never deletes damaged snapshot directories.
 * @param {number} [maxBackups]
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}}} [options]
 * @returns {Promise<{pruned: number, remaining: number}>}
 */
const pruneFundStateBackupsAsync = async (maxBackups, { paths: pathOverrides } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const keep = Number.isInteger(maxBackups) && maxBackups >= 1
    ? maxBackups
    : GLOBAL_DEFAULTS.backup.fundStateMaxBackups;
  const names = await listSnapshotNamesAsync(paths);
  const backups = [];
  for (const name of names) {
    const parsed = await validateFundStateSnapshotAsync(path.join(paths.fundStateBackupsDir, name), name);
    if (parsed.ok) backups.push(parsed.manifest);
  }
  backups.sort(newestSnapshotFirst);
  let pruned = 0;
  for (const backup of backups.slice(keep)) {
    const targetDir = path.join(paths.fundStateBackupsDir, backup.snapshotId);
    await fs.promises.rm(targetDir, { recursive: true, force: true });
    snapshotListingCache.delete(targetDir);
    pruned++;
  }
  return { pruned, remaining: backups.length - pruned };
};

/**
 * @typedef {Object} FundStateSnapshotHandle
 * @property {string} stageDir
 * @property {string} snapshotId
 * @property {string} createdAt
 * @property {Array<{exchange: string, pair: string, files: string[]}>} funds
 * @property {number} files
 * @property {string[]} snapshotDirs
 * @property {ReturnType<typeof resolvePaths>} paths
 */

/**
 * Capture phase of runtime fund-state snapshot creation: read effective config,
 * validate fund segments, check pending DCA imports before and after copying,
 * and copy captured per-fund files into a staging directory with async file I/O.
 * This is the only phase that needs live engines paused.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, now?: Date}} [options]
 * @returns {Promise<{success: true, snapshot: FundStateSnapshotHandle | null, createdAt?: string, funds?: Array<Object>, files?: number, pruned?: number} | {success: false, error: string, code?: string}>}
 */
const snapshotFundStateBackupAsync = async ({ paths: pathOverrides, now = new Date() } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const effective = readEffectiveConfig(paths);
  if (!effective.ok) return { success: false, error: effective.error };
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return { success: false, error: 'Invalid snapshot time' };

  const identities = configuredFundIdentities(effective.config);
  const unsafe = identities.find(({ exchange, pair }) => !isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair));
  if (unsafe) return { success: false, error: `Cannot snapshot unsafe fund path ${unsafe.exchange}/${unsafe.pair}` };

  const snapshotRefusal = (pending) => ({
    success: /** @type {const} */ (false),
    ...pendingDcaImportRefusal(pending, 'No fund-state snapshot was published or pruned.'),
  });
  const pendingBefore = await fundsWithPendingDcaImportAsync(paths.dataDir, identities);
  if (pendingBefore.length > 0) return snapshotRefusal(pendingBefore);

  await ensureBackupsDirAsync(paths.backupsDir);
  const createdAt = now.toISOString();
  let snapshotId = `fund-state-${now.getTime()}`;
  let suffix = 0;
  while (await pathExistsAsync(path.join(paths.fundStateBackupsDir, snapshotId))) {
    snapshotId = `fund-state-${now.getTime()}-${++suffix}`;
  }

  const stageDir = await fs.promises.mkdtemp(path.join(paths.backupsDir, '.fund-state-stage-'));
  const funds = [];
  const snapshotDirs = new Set([stageDir]);
  let files = 0;
  try {
    for (const { exchange, pair } of identities) {
      const sourceDir = path.join(paths.dataDir, exchange, pair);
      const copied = [];
      for (const name of FUND_STATE_CAPTURED_FILENAMES) {
        const source = path.join(sourceDir, name);
        let stat;
        try {
          stat = await fs.promises.lstat(source);
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          throw error;
        }
        if (!stat.isFile()) continue;
        const target = path.join(stageDir, exchange, pair, name);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.copyFile(source, target);
        for (let dir = path.dirname(target); dir !== stageDir; dir = path.dirname(dir)) snapshotDirs.add(dir);
        copied.push(name);
        files++;
      }
      if (copied.length > 0) funds.push({ exchange, pair, files: copied });
    }

    const pendingAfter = await fundsWithPendingDcaImportAsync(paths.dataDir, identities);
    if (pendingAfter.length > 0) {
      await fs.promises.rm(stageDir, { recursive: true, force: true });
      return snapshotRefusal(pendingAfter);
    }

    if (files === 0) {
      await fs.promises.rm(stageDir, { recursive: true, force: true });
      return { success: true, snapshot: null, createdAt, funds: [], files: 0, pruned: 0 };
    }

    return {
      success: true,
      snapshot: { stageDir, snapshotId, createdAt, funds, files, snapshotDirs: [...snapshotDirs], paths },
    };
  } catch (error) {
    await fs.promises.rm(stageDir, { recursive: true, force: true });
    return { success: false, error: `Fund-state snapshot failed: ${error.message}` };
  }
};

/**
 * Finalization phase of runtime fund-state snapshot creation: write manifest,
 * durably flush every copied file, manifest, and staged directory bottom-up,
 * validate the snapshot and persisted payloads, atomically rename into place,
 * flush ancestor directories, seed snapshotListingCache, and return metadata.
 * Safe to run after live engines resume under the outer maintenance lock.
 * @param {FundStateSnapshotHandle} snapshot
 * @returns {Promise<{success: boolean, snapshotId?: string, createdAt?: string, funds?: Array<Object>, files?: number, sizeBytes?: number, error?: string}>}
 */
const finalizeFundStateBackupAsync = async (snapshot) => {
  const { stageDir, snapshotId, createdAt, funds, files, snapshotDirs, paths } = snapshot;
  const publishedPath = path.join(paths.fundStateBackupsDir, snapshotId);
  let published = false;
  try {
    const manifestPath = path.join(stageDir, FUND_STATE_MANIFEST_FILENAME);
    await fs.promises.writeFile(manifestPath, JSON.stringify({
      manifestVersion: FUND_STATE_MANIFEST_VERSION,
      snapshotId,
      createdAt,
      placementIntentsCaptured: true,
      funds,
    }, null, 2), { mode: 0o600 });

    for (const { exchange, pair, files: names } of funds) {
      for (const name of names) {
        await fsyncFileAsync(path.join(stageDir, exchange, pair, name));
      }
    }
    await fsyncFileAsync(manifestPath);
    // Persist the whole staged tree, children before parents, before exposing it.
    for (const dir of [...snapshotDirs].sort((a, b) => b.length - a.length)) {
      await fsyncDirAsync(dir);
    }

    const validated = await validateFundStateSnapshotAsync(stageDir, snapshotId);
    if (!validated.ok) throw new Error(validated.error);
    const compatible = await checkPersistedPayloadsAsync(
      stageDir,
      funds.flatMap(({ exchange, pair, files: names }) => names.map((name) => `${exchange}/${pair}/${name}`)),
    );
    if (!compatible.ok) throw new Error(compatible.error);

    await fs.promises.mkdir(paths.fundStateBackupsDir, { recursive: true });
    await fs.promises.rename(stageDir, publishedPath);
    published = true;
    // Rename crosses directories; persist both parents and any new ancestors.
    await fsyncDirAsync(paths.fundStateBackupsDir);
    await fsyncDirAsync(paths.backupsDir);
    await fsyncDirAsync(paths.dataDir);
  } catch (error) {
    await fs.promises.rm(published ? publishedPath : stageDir, { recursive: true, force: true });
    return { success: false, error: `Fund-state snapshot failed: ${error.message}` };
  }

  const sizeBytes = await directorySizeBytesAsync(publishedPath);
  const entry = {
    snapshotId,
    createdAt,
    funds,
    placementIntentsCaptured: true,
    sizeBytes,
  };
  try {
    const key = await snapshotListingKeyAsync(publishedPath);
    snapshotListingCache.set(publishedPath, { key, entry });
  } catch (_error) {
    // Best-effort cache seed; next listing will validate from disk.
  }

  return {
    success: true,
    snapshotId,
    createdAt,
    funds,
    files,
    sizeBytes,
  };
};

/**
 * Copy the small set of non-reconstructable per-fund state files into a
 * separate rolling snapshot. These snapshots live under data/backups, so
 * deleting a fund directory cannot delete its recovery point.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, now?: Date, maxBackups?: number}} [options]
 * @returns {{success: boolean, snapshotId?: string, createdAt?: string, funds?: Array<Object>, files?: number, sizeBytes?: number, pruned?: number, remaining?: number, error?: string, code?: string}}
 */
const createFundStateBackup = ({ paths: pathOverrides, now = new Date(), maxBackups } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const effective = readEffectiveConfig(paths);
  if (!effective.ok) return { success: false, error: effective.error };
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return { success: false, error: 'Invalid snapshot time' };

  const identities = configuredFundIdentities(effective.config);
  const unsafe = identities.find(({ exchange, pair }) => !isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair));
  if (unsafe) return { success: false, error: `Cannot snapshot unsafe fund path ${unsafe.exchange}/${unsafe.pair}` };

  // A fund mid-import would be captured as a mixed generation without the
  // journal that completes it (#1809): refuse, publishing and pruning nothing.
  const snapshotRefusal = (pending) => ({ success: false,
    ...pendingDcaImportRefusal(pending, 'No fund-state snapshot was published or pruned.') });
  const pendingBefore = fundsWithPendingDcaImport(paths.dataDir, identities);
  if (pendingBefore.length > 0) return snapshotRefusal(pendingBefore);

  ensureBackupsDir(paths.backupsDir);
  const createdAt = now.toISOString();
  let snapshotId = `fund-state-${now.getTime()}`;
  let suffix = 0;
  while (fs.existsSync(path.join(paths.fundStateBackupsDir, snapshotId))) snapshotId = `fund-state-${now.getTime()}-${++suffix}`;

  const stageDir = fs.mkdtempSync(path.join(paths.backupsDir, '.fund-state-stage-'));
  const funds = [];
  const snapshotDirs = new Set([stageDir]);
  const publishedPath = path.join(paths.fundStateBackupsDir, snapshotId);
  let published = false;
  let files = 0;
  try {
    for (const { exchange, pair } of identities) {
      const sourceDir = path.join(paths.dataDir, exchange, pair);
      const copied = [];
      for (const name of FUND_STATE_CAPTURED_FILENAMES) {
        const source = path.join(sourceDir, name);
        if (!fs.existsSync(source)) continue;
        const stat = fs.lstatSync(source);
        if (!stat.isFile()) continue;
        const target = path.join(stageDir, exchange, pair, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
        fsyncFile(target);
        for (let dir = path.dirname(target); dir !== stageDir; dir = path.dirname(dir)) snapshotDirs.add(dir);
        copied.push(name);
        files++;
      }
      if (copied.length > 0) funds.push({ exchange, pair, files: copied });
    }

    // An import that began while the files were being copied.
    const pendingAfter = fundsWithPendingDcaImport(paths.dataDir, identities);
    if (pendingAfter.length > 0) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      return snapshotRefusal(pendingAfter);
    }

    if (files === 0) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      return { success: true, createdAt, funds: [], files: 0, pruned: 0 };
    }

    fs.writeFileSync(path.join(stageDir, FUND_STATE_MANIFEST_FILENAME), JSON.stringify({
      manifestVersion: FUND_STATE_MANIFEST_VERSION,
      snapshotId,
      createdAt,
      placementIntentsCaptured: true,
      funds,
    }, null, 2), { mode: 0o600 });
    fsyncFile(path.join(stageDir, FUND_STATE_MANIFEST_FILENAME));
    // Persist the whole staged tree, children before parents, before exposing it.
    for (const dir of [...snapshotDirs].sort((a, b) => b.length - a.length)) fsyncDir(dir);
    const validated = validateFundStateSnapshot(stageDir, snapshotId);
    if (!validated.ok) throw new Error(validated.error);
    // Never publish (and so never prune older points in favour of) a snapshot
    // whose accounting the readers would refuse (#1811).
    const compatible = checkPersistedPayloads(stageDir, funds.flatMap(({ exchange, pair, files: names }) => names.map((name) => `${exchange}/${pair}/${name}`)));
    if (!compatible.ok) throw new Error(compatible.error);
    fs.mkdirSync(paths.fundStateBackupsDir, { recursive: true });
    fs.renameSync(stageDir, publishedPath);
    published = true;
    // Rename crosses directories; persist both parents and any new ancestors.
    fsyncDir(paths.fundStateBackupsDir);
    fsyncDir(paths.backupsDir);
    fsyncDir(paths.dataDir);
  } catch (error) {
    fs.rmSync(published ? publishedPath : stageDir, { recursive: true, force: true });
    return { success: false, error: `Fund-state snapshot failed: ${error.message}` };
  }

  const pruned = pruneFundStateBackups(maxBackups, { paths: pathOverrides });
  return {
    success: true,
    snapshotId,
    createdAt,
    funds,
    files,
    sizeBytes: directorySizeBytes(path.join(paths.fundStateBackupsDir, snapshotId)),
    pruned: pruned.pruned,
    remaining: pruned.remaining,
  };
};

/**
 * Validate a fund-state snapshot's identity and manifest and list the state
 * files it holds for one fund, without staging anything.
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {{fundStateBackupsDir: string}} paths - Resolved paths
 * @returns {{ok: true, snapshotDir: string, files: Array<string>, manifest: Object} | {ok: false, error: string}}
 */
const resolveFundStateSnapshot = (snapshotId, exchange, pair, paths) => {
  if (!isSafeFundStateSegment(snapshotId) || !isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair)) {
    return { ok: false, error: 'Invalid fund-state snapshot or fund identity' };
  }
  const snapshotDir = path.join(paths.fundStateBackupsDir, snapshotId);
  let stat;
  try {
    stat = fs.lstatSync(snapshotDir);
  } catch (error) {
    return { ok: false, error: error?.code === 'ENOENT' ? 'Fund-state snapshot not found' : error.message };
  }
  if (!stat.isDirectory()) return { ok: false, error: 'Fund-state snapshot is invalid' };

  const parsed = validateFundStateSnapshot(snapshotDir, snapshotId);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const fund = parsed.manifest.funds.find((entry) => entry.exchange === exchange && entry.pair === pair);
  if (!fund) {
    return { ok: false, error: `Snapshot does not contain state for ${exchange}/${pair}` };
  }
  const compatible = checkPersistedPayloads(snapshotDir, fund.files.map((name) => `${exchange}/${pair}/${name}`));
  if (!compatible.ok) return { ok: false, error: `Fund-state snapshot is not restorable: ${compatible.error}. No files were changed.` };
  return { ok: true, snapshotDir, files: fund.files, manifest: parsed.manifest };
};

/**
 * A snapshot taken before placement intents were captured cannot say whether the
 * fund had an unresolved order POST, so presenting it as a complete
 * placement-safe recovery point would be false. Restoring one is allowed only
 * on an explicit acknowledgement; the destination's own intents are kept either way.
 * @param {Object} manifest - Validated snapshot manifest
 * @param {boolean} acceptMissingPlacementIntents
 * @returns {{ok: true} | {ok: false, code: string, error: string}}
 */
const checkPlacementIntentEvidence = (manifest, acceptMissingPlacementIntents) => (
  manifest.placementIntentsCaptured === true || acceptMissingPlacementIntents === true
    ? { ok: true }
    : {
      ok: false,
      code: 'placement-intents-not-captured',
      error: 'This snapshot predates placement-intent capture, so it cannot recover an unresolved order POST the fund may have had. Check the exchange for open orders on this fund, then retry with acceptMissingPlacementIntents. Intents already on this machine are kept.',
    }
);

/** @typedef {{paths?: {dataDir?: string, baseConfigFile?: string}, acceptMissingPlacementIntents?: boolean}} FundStateRestoreOptions */

/**
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {FundStateRestoreOptions} [options]
 * @returns {{ok: true, paths: ReturnType<typeof resolvePaths>, resolved: Extract<ReturnType<typeof resolveFundStateSnapshot>, {ok: true}>, error?: undefined, code?: undefined} | {ok: false, error: string, code?: string}}
 */
const prepareFundStateRestore = (snapshotId, exchange, pair, { paths: pathOverrides, acceptMissingPlacementIntents = false } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const resolved = resolveFundStateSnapshot(snapshotId, exchange, pair, paths);
  if (resolved.ok === false) return resolved;
  // The destination journal would otherwise roll its import forward over the
  // restored generation (#1809).
  const pending = fundsWithPendingDcaImport(paths.dataDir, [{ exchange, pair }]);
  if (pending.length > 0) return { ok: false, ...pendingDcaImportRefusal(pending, 'No files were changed.') };
  const evidence = checkPlacementIntentEvidence(resolved.manifest, acceptMissingPlacementIntents);
  if (evidence.ok === false) return evidence;
  return { ok: true, paths, resolved };
};

/**
 * Run the restore's pre-staging checks before any engine is stopped (#1384).
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {FundStateRestoreOptions} [options]
 * @returns {{ok: true} | {ok: false, error: string, code?: string}}
 */
const checkFundStateRestorePreconditions = (snapshotId, exchange, pair, options) => {
  const prepared = prepareFundStateRestore(snapshotId, exchange, pair, options);
  return prepared.ok ? { ok: true } : prepared;
};

/**
 * Merge a snapshot's intents into the destination's. Rows are never dropped:
 * the union keeps every intent id from either side (the destination's row wins
 * a shared id as the newer state), so a restore can add blockers but never
 * clear one. An intent resolved after the snapshot returns and blocks until
 * normal reconciliation proves its outcome again.
 * @param {string} snapshotFile
 * @param {string} destinationFile
 * @returns {string} Serialized intents document
 */
const mergePlacementIntentsForRestore = (snapshotFile, destinationFile) => {
  const snapshotRows = assertPlacementIntentRows(parsePlacementIntentsDocument(fs.readFileSync(snapshotFile, 'utf8'), snapshotFile), snapshotFile);
  const destinationRows = fs.existsSync(destinationFile)
    ? parsePlacementIntentsDocument(fs.readFileSync(destinationFile, 'utf8'), destinationFile)
    : [];
  const destinationIds = new Set(destinationRows.map((row) => row?.id));
  return JSON.stringify({ version: 1, intents: [...snapshotRows.filter((row) => !destinationIds.has(row.id)), ...destinationRows] }, null, 2);
};

/**
 * Replace every staged fund's placement-intents.json with its union against the
 * destination's, so a full-archive restore adds blockers but never clears one
 * (the same rule restoreFundStateBackupAsync applies). Throws on an unreadable
 * destination document: guessing "empty" there is the double-placement the
 * file exists to prevent.
 * @param {string} stageDir - extracted, layout-translated staging tree
 * @param {string} dataDir - destination data root
 */
const stageMergedPlacementIntents = (stageDir, dataDir) => {
  for (const rel of listStagedPayloadPaths(stageDir)) {
    if (classifyPayloadPath(rel) !== 'placement-intents') continue;
    const staged = path.join(stageDir, ...rel.split('/'));
    fs.writeFileSync(staged, mergePlacementIntentsForRestore(staged, path.join(dataDir, ...rel.split('/'))));
  }
};

/**
 * Stage and validate a single-fund snapshot prior to transactional apply.
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {FundStateRestoreOptions} options
 */
const stageFundStateRestore = (snapshotId, exchange, pair, options) => {
  const prepared = prepareFundStateRestore(snapshotId, exchange, pair, options);
  if (!prepared.ok) {
    const { error, code } = prepared;
    return { ok: /** @type {const} */ (false), response: code === undefined ? { success: false, error } : { success: false, error, code } };
  }
  const { paths, resolved } = prepared;
  const { snapshotDir } = resolved;

  const stageDir = fs.mkdtempSync(path.join(paths.dataDir, STAGE_PREFIX));
  try {
    for (const name of resolved.files) {
      const source = path.join(snapshotDir, exchange, pair, name);
      const sourceStat = fs.lstatSync(source);
      if (!sourceStat.isFile()) throw new Error(`Snapshot state file is not a regular file: ${name}`);
      const target = path.join(stageDir, exchange, pair, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (name === PLACEMENT_INTENTS_FILENAME) {
        // Staged with the accounting files so one journal commits or rolls back both.
        fs.writeFileSync(target, mergePlacementIntentsForRestore(source, path.join(paths.dataDir, exchange, pair, name)));
      } else {
        fs.copyFileSync(source, target);
      }
    }
    const validated = validateFundStateSnapshot(stageDir, snapshotId, {
      ...resolved.manifest,
      funds: [{ exchange, pair, files: resolved.files }],
    });
    if (!validated.ok) throw new Error(validated.error);
    // The source may have changed since preflight: re-check what will be applied.
    const compatible = checkPersistedPayloads(stageDir, resolved.files.map((name) => `${exchange}/${pair}/${name}`));
    if (!compatible.ok) throw new Error(compatible.error);
    const absent = planAbsentFundState(stageDir, [{ exchange, pair }]);
    return { ok: /** @type {const} */ (true), paths, resolved, stageDir, absent };
  } catch (error) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    return { ok: /** @type {const} */ (false), response: { success: false, error: `Fund-state restore staging failed: ${error.message}` } };
  }
};

const finalizeFundStateRestore = (applied, { snapshotId, exchange, pair, stageDir, resolved }) => {
  if (!applied.success && applied.rolledBack !== false) fs.rmSync(stageDir, { recursive: true, force: true });
  if (applied.success && resolved.manifest.placementIntentsCaptured !== true) {
    return { ...applied, warnings: [`Snapshot ${snapshotId} predates placement-intent capture: any unresolved order POST on ${exchange}/${pair} is NOT recovered. Check the exchange for open or duplicate orders before restarting this fund.`] };
  }
  return applied;
};

/**
 * Restore one fund from a rolling state snapshot through the same durable
 * transactional applier used by full archives.
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {FundStateRestoreOptions & {logger?: Object}} [options]
 * @returns {Promise<{success: boolean, filesRestored?: number, error?: string, code?: string, rolledBack?: boolean, recovery?: Object, warnings?: Array<string>}>}
 */
const restoreFundStateBackupAsync = async (snapshotId, exchange, pair, { logger = SILENT_LOGGER, ...options } = {}) => {
  const staged = stageFundStateRestore(snapshotId, exchange, pair, options);
  if (!staged.ok) return staged.response;
  const { paths, resolved, stageDir, absent } = staged;
  const applied = await applyStagedFilesAsync({
    dataDir: paths.dataDir, stageDir, filename: `${snapshotId}/${exchange}/${pair}`, logger, absent,
  });
  return finalizeFundStateRestore(applied, { snapshotId, exchange, pair, stageDir, resolved });
};

module.exports = {
  isSafeFundStateSegment,
  planAbsentFundState,
  restoredArchiveFunds,
  fundsWithPendingDcaImport,
  pendingDcaImportRefusal,
  dcaImportJournalPaths,
  archivedDcaImportRefusal,
  checkPersistedPayloads,
  listStagedPayloadPaths,
  listFundStateBackups,
  listFundStateBackupsAsync,
  getNewestFundStateBackupTime,
  getNewestFundStateBackupTimeAsync,
  pruneFundStateBackups,
  pruneFundStateBackupsAsync,
  createFundStateBackup,
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  checkFundStateRestorePreconditions,
  stageMergedPlacementIntents,
  restoreFundStateBackupAsync,
};
