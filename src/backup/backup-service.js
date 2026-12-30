// @ts-check
/**
 * Backup Service
 *
 * Handles scheduled and manual backups of trading data files.
 * Archive creation, listing, restore and the schedule anchor use async spawn for zip/unzip.
 * Excludes credentials, live configuration, and the backup directory from archives.
 *
 * This module owns create/list/prune and is the public entry point: the rest
 * lives in backup-common (shared paths and helpers), backup-archive (zip
 * parsing and validation), backup-layout-translation (legacy layouts),
 * fund-state-snapshots (hourly per-fund snapshots) and backup-restore (full
 * restore), whose public API is re-exported below.
 *
 * Archives also carry a versioned manifest (`backup-manifest.json`) holding a
 * self-contained snapshot of the effective non-secret configuration, so a
 * restore onto a machine with a different base `config.json` reproduces the
 * original funds instead of silently adopting the destination's defaults
 * (issue #430).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fsyncDirAsync } = require('../storage/fsync-dir');
const { fsyncFileAsync } = require('../storage/durable-write');
const { buildConfigSnapshot } = require('../config/config-snapshot');
const { GLOBAL_DEFAULTS } = require('../config/config-utils');
const { mapWithConcurrency } = require('../concurrency');
const {
  BACKUPS_DIR,
  buildZipExcludeArgs,
  ensureBackupsDirAsync,
  MANIFEST_FILENAME,
  MANIFEST_VERSION,
  readEffectiveConfig,
  resolveArchivePath,
  resolveArchivePathAsync,
  resolvePaths,
  spawnAsync,
} = require('./backup-common');
const {
  checkFundStateRestorePreconditionsAsync,
  finalizeFundStateBackupAsync,
  getNewestFundStateBackupTimeAsync,
  listFundStateBackupsAsync,
  pruneFundStateBackupsAsync,
  restoreFundStateBackupAsync,
  snapshotFundStateBackupAsync,
} = require('./fund-state-snapshots');
const { validateBackupArchiveAsync } = require('./backup-archive');
const { stageRestore, applyStagedAsync, inspectBackup } = require('./backup-restore');

const ARCHIVE_VALIDATION_CONCURRENCY = 4;
const ARCHIVE_STAT_CONCURRENCY = 8;

/**
 * Shared semaphore capping concurrent archive validations across all callers
 * (shallow listing, deep retention, schedule anchor, and finalization) so
 * overlapping requests never exceed `ARCHIVE_VALIDATION_CONCURRENCY` parallel
 * `unzip` validation flows. Uses slot handoff so a waking waiter cannot race
 * a newly arriving caller past `limit`.
 * @param {number} limit
 */
const createConcurrencyLimiter = (limit) => {
  let active = 0;
  /** @type {Array<() => void>} */
  const waiters = [];
  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  return async (fn) => {
    if (active >= limit) {
      await new Promise((resolve) => {
        waiters.push(() => resolve(undefined));
      });
    } else {
      active++;
    }
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        active--;
      }
    }
  };
};

const runArchiveValidation = createConcurrencyLimiter(ARCHIVE_VALIDATION_CONCURRENCY);

/**
 * Add the manifest to an already-created archive. Written from a staging
 * directory rather than into the data directory so a backup never leaves a
 * stray file behind (or races a concurrent reader of data/).
 * @param {string} zipPath
 * @param {Object} manifest
 * @returns {Promise<{success: boolean, error?: string}>}
 */
const appendManifest = async (zipPath, manifest) => {
  // A staging failure (e.g. a full temp volume) is reported, not thrown: a
  // throw would skip createBackup's cleanup and strand the unlisted
  // .backup-*.tmp.zip in backups/ for good.
  let stagingDir = null;
  let result;
  try {
    stagingDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cm-backup-manifest-'));
    await fs.promises.writeFile(path.join(stagingDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
    result = await spawnAsync('zip', ['-q', '-g', zipPath, MANIFEST_FILENAME], { cwd: stagingDir });
  } catch (error) {
    return { success: false, error: `Failed to write backup manifest: ${error.message}` };
  } finally {
    // A staging dir left in the OS temp dir is harmless; a throw here would
    // strand the archive this function exists to clean up.
    if (stagingDir) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (result.error || result.status !== 0) {
    const error = result.error
      ? result.error.message
      : (result.stderr ? result.stderr.toString().trim() : 'Unknown zip error');
    return { success: false, error: `Failed to write backup manifest: ${error}` };
  }
  return { success: true };
};

/**
 * Archive verdicts keyed by `path:mtimeMs:size`. A full integrity test
 * (`unzip -tq`) decompresses the whole archive and, run synchronously, stalls
 * the gateway event loop for ~0.5 s per 16 MB — so a given file state is tested
 * at most once per process: createBackup seeds the verdict it already earned
 * before publishing, and listing / scheduling reuse it.
 *
 * Guarantee: an archive is re-tested whenever its path, mtime or size changes,
 * and after a gateway restart. Silent corruption that changes neither mtime nor
 * size (bit rot) is NOT detected until then; verdict age is deliberately not
 * bounded, since a periodic re-test would reintroduce the event-loop stall this
 * cache removes. Restore does not use this cache or validateBackupArchiveAsync:
 * it relies on the CRC checks `unzip` performs while extracting.
 */
const archiveValidityCache = new Map();

const archiveValidityKey = (filePath, stats, deep = true) => `${filePath}:${stats.mtimeMs}:${stats.size}${deep ? '' : ':shallow'}`;

/** In-flight async validations keyed like archiveValidityCache, so concurrent listings share one test. */
const pendingArchiveValidity = new Map();

/**
 * Cached validity of an archive file in its current state (legacy pre-manifest
 * archives are admitted, as listing and scheduling always did). After a restart
 * every retained archive is cold, and testing them synchronously would stall the
 * gateway for seconds per archive (IPC requests time out meanwhile).
 * @param {string} filePath
 * @param {import('fs').Stats} stats
 * @param {{deep?: boolean}} [options] `deep: false` (the GET listing) skips reading every
 *   accounting payload out of the archive; a deep verdict also satisfies a shallow one.
 *   Retention and the schedule anchor stay deep so an unrestorable archive can never
 *   displace a usable recovery point.
 * @returns {Promise<boolean>}
 */
const isArchiveListableAsync = async (filePath, stats, { deep = true } = {}) => {
  const key = archiveValidityKey(filePath, stats, deep);
  if (archiveValidityCache.has(key)) return archiveValidityCache.get(key);
  if (!deep && archiveValidityCache.get(archiveValidityKey(filePath, stats, true)) === true) return true;
  if (deep && archiveValidityCache.get(archiveValidityKey(filePath, stats, false)) === false) return false;
  if (!pendingArchiveValidity.has(key)) {
    const pending = runArchiveValidation(() => validateBackupArchiveAsync(filePath, { allowLegacy: true, deep }))
      .then(({ ok, transient }) => {
        // A failure of this machine is retried, not remembered against the archive.
        if (!transient) archiveValidityCache.set(key, ok);
        return ok;
      })
      .finally(() => pendingArchiveValidity.delete(key));
    pendingArchiveValidity.set(key, pending);
  }
  return pendingArchiveValidity.get(key);
};

/** Drop verdicts for archive states that no longer exist so the cache cannot grow without bound. */
const pruneArchiveValidityCache = (liveKeys) => {
  for (const key of archiveValidityCache.keys()) {
    if (!liveKeys.has(key)) archiveValidityCache.delete(key);
  }
};

/**
 * @typedef {Object} BackupSnapshot
 * @property {string} zipPath - Staging archive path inside backupsDir
 * @property {string} filename - Final published archive filename
 * @property {Object} manifest - Configuration snapshot manifest built under writer quiescence
 * @property {ReturnType<typeof resolvePaths>} paths - Resolved backup paths
 */

/**
 * Snapshot phase of archive creation: read the effective configuration and run
 * `zip -r` of live `data/` into a hidden staging archive. This is the only
 * phase that reads live mutable files and therefore the only phase that needs
 * live engines and gateway writers paused.
 * @param {Object} [options]
 * @param {boolean} [options.includePriceCache=false] - Include price cache files (~45MB per exchange)
 * @param {boolean} [options.includeTelemetry=false] - Include disposable telemetry (btc-feed/**, updown/archive/**)
 * @param {{dataDir?: string, baseConfigFile?: string}} [options.paths] - Path overrides (tests)
 * @returns {Promise<{ success: true, snapshot: BackupSnapshot } | { success: false, error: string }>}
 */
const snapshotBackup = async ({ includePriceCache = false, includeTelemetry = false, paths: pathOverrides } = {}) => {
  const paths = resolvePaths(pathOverrides);
  await ensureBackupsDirAsync(paths.backupsDir);

  // Build the manifest BEFORE the archive: an unreadable/corrupt config must
  // not produce an archive that silently lacks configuration portability.
  const effective = readEffectiveConfig(paths);
  if (!effective.ok) return { success: false, error: effective.error };
  const manifest = {
    manifestVersion: MANIFEST_VERSION,
    createdAt: new Date().toISOString(),
    config: buildConfigSnapshot(effective.config),
  };

  const timestamp = new Date().toISOString().replace(/:/g, '-').replace(/\.\d+Z$/, '');
  const id = crypto.randomUUID();
  const filename = `backup-${timestamp}-${id}.zip`;
  const zipPath = path.join(paths.backupsDir, `.backup-${id}.tmp.zip`);

  try {
    // Create zip from data directory
    const result = await spawnAsync('zip', [
      '-r',               // Recursive
      '-q',               // Quiet
      '-ws',              // A single wildcard cannot cross path components
      zipPath,
      '.',                // Current directory (data/)
      ...buildZipExcludeArgs({ includePriceCache, includeTelemetry }),
    ], { cwd: paths.dataDir });

    // zip exits 12 when the live data directory contains no entries after the
    // exclusions. That is a valid backup: appendManifest creates the archive
    // containing the portable configuration snapshot below.
    const noDataFiles = !result.error && result.status === 12;
    if (result.error || (result.status !== 0 && !noDataFiles)) {
      const error = result.error
        ? result.error.message
        : (result.stderr ? result.stderr.toString().trim() : 'Unknown zip error');
      await fs.promises.rm(zipPath, { force: true });
      return { success: false, error };
    }
  } catch (error) {
    await fs.promises.rm(zipPath, { force: true });
    return { success: false, error: error.message };
  }

  return { success: true, snapshot: { zipPath, filename, manifest, paths } };
};

/**
 * Finalize phase of archive creation: append the manifest, deep-validate the
 * staging archive, durably flush and publish it into backupsDir, and seed the
 * validity cache. Safe to run after live trading engines and gateway writers
 * have resumed; on any failure the staging archive is deleted and existing
 * backups remain untouched.
 * @param {BackupSnapshot} snapshot
 * @returns {Promise<{ success: boolean, filename?: string, sizeBytes?: number, error?: string }>}
 */
const finalizeBackup = async (snapshot) => {
  const { zipPath, filename, manifest, paths } = snapshot;
  const publishedPath = path.join(paths.backupsDir, filename);
  let published = false;
  try {
    const appended = await appendManifest(zipPath, manifest);
    if (!appended.success) {
      // A manifest-less archive is exactly the bug #430 fixes — don't keep one.
      await fs.promises.rm(zipPath, { force: true });
      return { success: false, error: appended.error };
    }

    const validation = await runArchiveValidation(() => validateBackupArchiveAsync(zipPath));
    if (!validation.ok) {
      await fs.promises.rm(zipPath, { force: true });
      return { success: false, error: `Backup validation failed: ${validation.error}` };
    }

    try {
      await fs.promises.chmod(zipPath, 0o600);
      await fsyncFileAsync(zipPath);
      await fs.promises.rename(zipPath, publishedPath);
      published = true;
      await fsyncDirAsync(paths.backupsDir);
      // backups/ may have been created by this call.
      await fsyncDirAsync(paths.dataDir);
    } catch (error) {
      await fs.promises.rm(published ? publishedPath : zipPath, { force: true });
      return { success: false, error: `Failed to publish backup archive: ${error.message}` };
    }

    const stats = await fs.promises.stat(publishedPath);
    // Validated just above (the async check) — listing must not re-test it.
    archiveValidityCache.set(archiveValidityKey(publishedPath, stats), true);
    return { success: true, filename, sizeBytes: stats.size };
  } catch (error) {
    await fs.promises.rm(published ? publishedPath : zipPath, { force: true });
    return { success: false, error: `Failed to finalize backup archive: ${error.message}` };
  }
};

/**
 * Create a backup of all data files (snapshot + finalize in one call).
 * @param {Object} [options]
 * @param {boolean} [options.includePriceCache=false] - Include price cache files (~45MB per exchange)
 * @param {boolean} [options.includeTelemetry=false] - Include disposable telemetry (btc-feed/**, updown/archive/**)
 * @param {{dataDir?: string, baseConfigFile?: string}} [options.paths] - Path overrides (tests)
 * @returns {Promise<{ success: boolean, filename?: string, sizeBytes?: number, error?: string }>}
 */
const createBackup = async ({ includePriceCache = false, includeTelemetry = false, paths: pathOverrides } = {}) => {
  const snapped = await snapshotBackup({ includePriceCache, includeTelemetry, paths: pathOverrides });
  if (snapped.success === false) return snapped;
  return finalizeBackup(snapped.snapshot);
};

/**
 * Recover an archive's creation time from its stable filename timestamp.
 * Legacy or hand-named archives retain their filesystem time fallback, rounded
 * to whole ms so the listing and the schedule anchor report the same time.
 * @param {string} filename
 * @param {import('fs').Stats} stats
 * @returns {number}
 */
const archiveCreatedAtMs = (filename, stats) => {
  const match = /^backup-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-/.exec(filename);
  if (!match) return Math.round(stats.mtimeMs);

  const [, date, hours, minutes, seconds] = match;
  const iso = `${date}T${hours}:${minutes}:${seconds}.000Z`;
  const timestamp = Date.parse(iso);
  // Date.parse accepts some out-of-range dates by normalizing them. Require an
  // exact round-trip so malformed names safely use their filesystem time.
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== iso) return Math.round(stats.mtimeMs);
  return timestamp;
};

/** Newest-first archive ordering with stable tie breakers. */
const compareArchivesNewestFirst = (a, b) =>
  b.createdAtMs - a.createdAtMs
  || b.mtimeMs - a.mtimeMs
  || b.filename.localeCompare(a.filename);

/** Enumerate regular backup archives sorted newest-first without blocking the event loop. */
const listArchiveCandidatesAsync = async (backupsDir = BACKUPS_DIR) => {
  await ensureBackupsDirAsync(backupsDir);
  const filenames = (await fs.promises.readdir(backupsDir))
    .filter((filename) => filename.startsWith('backup-') && filename.endsWith('.zip'));
  const settled = await mapWithConcurrency(filenames, ARCHIVE_STAT_CONCURRENCY, async (filename) => {
    const filePath = path.join(backupsDir, filename);
    let stats;
    try {
      stats = await fs.promises.lstat(filePath);
    } catch (_error) {
      // An archive can disappear between readdir and lstat.
      return null;
    }
    if (!stats.isFile()) return null;
    return { filename, filePath, stats, createdAtMs: archiveCreatedAtMs(filename, stats), mtimeMs: stats.mtimeMs };
  });
  return settled.filter((candidate) => candidate !== null).sort(compareArchivesNewestFirst);
};

/** Archive candidates, with cached verdicts for vanished archive states dropped. */
const refreshArchiveCandidatesAsync = async () => {
  const candidates = await listArchiveCandidatesAsync();
  pruneArchiveValidityCache(new Set(candidates.flatMap(({ filePath, stats }) => [
    archiveValidityKey(filePath, stats), archiveValidityKey(filePath, stats, false),
  ])));
  return candidates;
};

/**
 * List all backups sorted newest-first. The default listing skips per-payload
 * validation (restore staging and creation always run it); `deep` re-enables it.
 * @returns {Promise<Array<{ filename: string, createdAt: string, sizeBytes: number }>>}
 */
const listBackups = async ({ deep = false } = {}) => {
  const candidates = await refreshArchiveCandidatesAsync();
  // Bounded concurrency: speeds up cold listings after a restart without
  // fanning out an unbounded number of unzip processes at once.
  const listable = await mapWithConcurrency(
    candidates,
    ARCHIVE_VALIDATION_CONCURRENCY,
    ({ filePath, stats }) => isArchiveListableAsync(filePath, stats, { deep }),
  );
  const backups = [];
  for (let i = 0; i < candidates.length; i++) {
    if (!listable[i]) continue;
    const { filename, stats, createdAtMs } = candidates[i];
    backups.push({ filename, createdAt: new Date(createdAtMs).toISOString(), sizeBytes: stats.size });
  }
  return backups;
};

/**
 * Delete a single backup
 * @param {string} filename - Backup filename to delete
 * @returns {{ success: boolean, error?: string }}
 */
const deleteBackup = (filename) => {
  const resolved = resolveArchivePath(filename, BACKUPS_DIR);
  if (!resolved.ok) return { success: false, error: resolved.error };

  try {
    fs.unlinkSync(resolved.zipPath);
  } catch (err) {
    return { success: false, error: err?.code === 'ENOENT' ? 'Backup not found' : 'Failed to delete backup file' };
  }
  return { success: true };
};

/**
 * Delete a single backup asynchronously
 * @param {string} filename - Backup filename to delete
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
const deleteBackupAsync = async (filename) => {
  const resolved = await resolveArchivePathAsync(filename, BACKUPS_DIR);
  if (!resolved.ok) return { success: false, error: resolved.error };

  try {
    await fs.promises.unlink(resolved.zipPath);
  } catch (err) {
    return { success: false, error: err?.code === 'ENOENT' ? 'Backup not found' : 'Failed to delete backup file' };
  }
  return { success: true };
};

/**
 * Prune old backups to keep only maxBackups. Falls back to
 * `GLOBAL_DEFAULTS.backup.maxBackups` when `maxBackups` is not a positive
 * integer, so an invalid retain count can never delete every archive.
 *
 * Archives are deep-validated newest-first only until `maxBackups` valid ones
 * are confirmed; everything older is deleted untested. Nothing is deleted while
 * fewer are confirmed, and invalid archives newer than that cut are kept.
 * @param {unknown} maxBackups - Maximum number of backups to keep
 * @returns {Promise<{ pruned: number, remaining: number }>} `remaining` counts the confirmed valid backups kept
 */
const pruneBackups = async (maxBackups) => {
  // A hand-edited config file (or a caller bypassing route validation) can
  // hand this a 0/null/-1/non-number. Falling back to the default retain
  // count keeps that from deleting every archive (#547).
  const keep = typeof maxBackups === 'number' && Number.isInteger(maxBackups) && maxBackups >= 1 ? maxBackups : GLOBAL_DEFAULTS.backup.maxBackups;
  const candidates = await refreshArchiveCandidatesAsync();
  let confirmed = 0;
  let cursor = 0;
  // Validate in waves bounded by both concurrency and remaining slots needed,
  // so archives older than the keep cut are never tested (#3005).
  while (confirmed < keep && cursor < candidates.length) {
    const waveSize = Math.min(ARCHIVE_VALIDATION_CONCURRENCY, keep - confirmed);
    const wave = candidates.slice(cursor, cursor + waveSize);
    cursor += wave.length;
    const verdicts = await mapWithConcurrency(
      wave,
      wave.length,
      ({ filePath, stats }) => isArchiveListableAsync(filePath, stats),
    );
    for (const valid of verdicts) {
      if (valid) confirmed++;
    }
  }
  let pruned = 0;
  if (confirmed >= keep && cursor < candidates.length) {
    const deletions = await mapWithConcurrency(
      candidates.slice(cursor),
      ARCHIVE_STAT_CONCURRENCY,
      ({ filename }) => deleteBackupAsync(filename),
    );
    for (const result of deletions) {
      if (result.success) pruned++;
    }
  }
  return { pruned, remaining: confirmed };
};

/**
 * Epoch ms of the newest valid archive, or null when none exist. Anchors the
 * schedule. A cold gateway start has an empty verdict cache, so only the first
 * look at each candidate runs `unzip` tests, and never on the event loop.
 * Only the newest candidates are integrity-tested (not every retained ZIP), and
 * verdicts are cached so a corrupt partial never anchors the schedule nor re-tests.
 * @returns {Promise<number | null>}
 */
const getNewestBackupTimeAsync = async () => {
  for (const { filePath, stats, createdAtMs } of await listArchiveCandidatesAsync()) {
    if (await isArchiveListableAsync(filePath, stats)) return createdAtMs;
  }
  return null;
};

module.exports = {
  snapshotBackup,
  finalizeBackup,
  createBackup,
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  listBackups,
  listFundStateBackupsAsync,
  getNewestBackupTimeAsync,
  getNewestFundStateBackupTimeAsync,
  deleteBackup,
  deleteBackupAsync,
  pruneBackups,
  pruneFundStateBackupsAsync,
  restoreFundStateBackupAsync,
  stageRestore,
  applyStagedAsync,
  checkFundStateRestorePreconditionsAsync,
  inspectBackup,
  MANIFEST_FILENAME,
};
