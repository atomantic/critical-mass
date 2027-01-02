// @ts-check
/**
 * Fund-state snapshots
 *
 * The lightweight hourly per-fund snapshots (create, list, prune, validate and
 * restore), plus the fund-state, placement-intent and DCA-import-journal checks
 * that full archive restore shares with them.
 */

const fs = require('node:fs');
const path = require('node:path');
const { fsyncDirAsync } = require('../storage/fsync-dir');
const { fsyncFileAsync } = require('../storage/durable-write');
const { validatePersistedPayload, classifyPayloadPath } = require('../storage/persisted-payload-validation');
const { applyStagedFilesAsync, STAGE_PREFIX } = require('./restore-apply');
const { RUNNING_FLAG } = require('../engine/engine-liveness');
const { normalizeExchangeBlock, GLOBAL_DEFAULTS } = require('../config/config-utils');
const { JOURNAL_FILENAME: DCA_IMPORT_JOURNAL_FILENAME } = require('../dca-legacy/dca-conversion-transaction');
const { PLACEMENT_INTENTS_FILENAME, parsePlacementIntentsDocument, assertPlacementIntentRows } = require('../storage/placement-intent-document');
const { ensureBackupsDirAsync, FUND_STATE_MANIFEST_FILENAME, readEffectiveConfig, resolvePaths, RETIRED_FUND_STATE_FILENAMES, SILENT_LOGGER } = require('./backup-common');
const { NON_EXCHANGE_DIRS } = require('./backup-layout-translation');
const { mapWithConcurrency } = require('../concurrency');
const { createContextLogger } = require('../logger');

const pruneLogger = createContextLogger({ module: 'fund-state-snapshots', operation: 'prune' });

const FUND_STATE_MANIFEST_VERSION = 1;
// manual-trades.json names the sell and recovery-buy pairs the manual trade
// tracker follows; a fund restored without it loses that pairing.
const FUND_STATE_SNAPSHOT_FILENAMES = [
  'fill-ledger.json',
  'regime-state.json',
  'state.json',
  'dry-run-state.json',
  'manual-trades.json',
];
// Placement intents are safety metadata, not accounting: a missing file means
// "no intents at snapshot time", never "erase the destination's blockers". They
// are therefore copied and validated with the snapshot but kept out of
// FUND_STATE_SNAPSHOT_FILENAMES, which drives absence operations and discovery
// of restored funds in full archives.
const FUND_STATE_CAPTURED_FILENAMES = [...FUND_STATE_SNAPSHOT_FILENAMES, PLACEMENT_INTENTS_FILENAME];

const SNAPSHOT_CAPTURE_CONCURRENCY = 4;
const SNAPSHOT_VALIDATION_CONCURRENCY = 4;
const SNAPSHOT_FSYNC_CONCURRENCY = 8;

/** @typedef {'fleet' | 'single-fund'} FundStateSnapshotScope */
const FUND_STATE_SNAPSHOT_SCOPES = new Set(['fleet', 'single-fund']);

/**
 * Legacy manifests written before explicit snapshot scopes existed represent
 * fleet-wide snapshots; default any omitted scope to `'fleet'`.
 * @param {{scope?: string} | null | undefined} manifestOrEntry
 * @returns {FundStateSnapshotScope}
 */
const snapshotScopeOf = (manifestOrEntry) => (
  manifestOrEntry?.scope === 'single-fund' ? 'single-fund' : 'fleet'
);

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
 * Checks staged file presence via `fs.promises.access` without blocking the event loop.
 * @param {string} stageDir
 * @param {Array<{exchange: string, pair: string}>} funds
 * @returns {Promise<Array<{dest: string, operation: string}>>}
 */
const planAbsentFundStateAsync = async (stageDir, funds) => {
  const absent = [];
  for (const { exchange, pair } of funds) {
    if ([exchange, pair].some((segment) => !isSafeFundStateSegment(segment) || segment === '.' || segment === '..')) {
      throw new Error('Unsafe fund identity in restore plan');
    }
    for (const name of FUND_STATE_SNAPSHOT_FILENAMES) {
      const dest = path.join(exchange, pair, name);
      if (!(await pathExistsAsync(path.join(stageDir, dest)))) {
        absent.push({ dest, operation: 'remove' });
      }
    }
  }
  return absent;
};

/**
 * An archive taken while a fund traded carries its running flag, and a crashed
 * engine leaves one on disk. A restore applied with the stack down must not resume those funds at the next boot:
 * drop the staged flag and remove the live one in the same transaction.
 * @param {string} stageDir
 * @param {Array<{exchange: string, pair: string}>} funds
 */
const planStoppedFunds = (stageDir, funds) => funds.map(({ exchange, pair }) => {
  if (!isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair)) {
    throw new Error('Unsafe fund identity in restore plan');
  }
  const dest = path.join(exchange, pair, RUNNING_FLAG);
  fs.rmSync(path.join(stageDir, dest), { force: true });
  return { dest, operation: 'remove' };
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
 * @returns {Promise<Array<{exchange: string, pair: string}>>}
 */
const fundsWithPendingDcaImportAsync = async (dataDir, funds) => {
  const hasPending = await mapWithConcurrency(funds, SNAPSHOT_CAPTURE_CONCURRENCY, async (fund) => {
    try {
      await fs.promises.access(path.join(dataDir, fund.exchange, fund.pair, DCA_IMPORT_JOURNAL_FILENAME));
      return true;
    } catch {
      // Missing or inaccessible journal means no pending import for this fund.
      return false;
    }
  });
  return funds.filter((_fund, index) => hasPending[index]);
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
 * @returns {Promise<Array<string>>}
 */
const listStagedPayloadPathsAsync = async (root) => {
  const found = [];
  const walk = async (dir, segments) => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const next = [...segments, entry.name];
      if (entry.isFile() && classifyPayloadPath(next.join('/'))) found.push(next.join('/'));
      else if (entry.isDirectory() && next.length < 3 && !(next.length === 1 && NON_EXCHANGE_DIRS.has(entry.name))) {
        await walk(path.join(dir, entry.name), next);
      }
    }
  };
  await walk(root, []);
  return found;
};

/**
 * Verify that `snapshotDir` and every segment leading to the target are regular
 * directories/files (no symlinks), returning the resolved path and final `lstat`.
 * @param {string} snapshotDir
 * @param {string[]} segments
 * @param {boolean} [directory=false]
 * @returns {Promise<{path: string, stat: fs.Stats | null}>}
 */
const checkSnapshotPathAsync = async (snapshotDir, segments, directory = false) => {
  let current = snapshotDir;
  /** @type {fs.Stats | null} */
  let lastStat = null;
  for (let i = -1; i < segments.length; i++) {
    if (i >= 0) current = path.join(current, segments[i]);
    const stat = await fs.promises.lstat(current);
    const expectDirectory = i < segments.length - 1 || directory;
    if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error(`${segments.join('/') || 'snapshot directory'} must be a regular ${expectDirectory ? 'directory' : 'file'} (symlinks are not supported)`);
    }
    lastStat = stat;
  }
  return { path: current, stat: lastStat };
};

/**
 * Open a snapshot file with `O_NOFOLLOW | O_NONBLOCK` after per-component
 * `lstat` verification, optionally reading its UTF-8 contents, and return
 * both contents and file byte size from `handle.stat()`.
 * @param {string} snapshotDir
 * @param {string[]} segments
 * @param {boolean} [readContents=false]
 * @returns {Promise<{contents: string, sizeBytes: number}>}
 */
const openCheckedSnapshotFileAsync = async (snapshotDir, segments, readContents = false) => {
  const { path: current } = await checkSnapshotPathAsync(snapshotDir, segments, false);
  const handle = await fs.promises.open(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${segments.join('/')} must be a regular file`);
    if (readContents) return { contents: await handle.readFile({ encoding: 'utf8' }), sizeBytes: stat.size };
    const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, 0);
    if (bytesRead === 0) throw new Error(`${segments.join('/')} is empty`);
    return { contents: '', sizeBytes: stat.size };
  } finally {
    await handle.close();
  }
};

/**
 * Validate required manifest metadata fields, fund identities, and declared
 * state filenames without reading per-fund payloads.
 * @param {any} manifest
 * @param {string} snapshotId
 */
const assertValidFundStateManifest = (manifest, snapshotId) => {
  if (!manifest || Array.isArray(manifest) || manifest.manifestVersion !== FUND_STATE_MANIFEST_VERSION
    || !isSafeFundStateSegment(manifest.snapshotId) || manifest.snapshotId !== snapshotId
    || typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))
    || (manifest.scope !== undefined && !FUND_STATE_SNAPSHOT_SCOPES.has(manifest.scope))
    || !Array.isArray(manifest.funds) || manifest.funds.length === 0
    || (manifest.scope === 'single-fund' && manifest.funds.length !== 1)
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
    }
  }
};

/**
 * Validate the snapshot directory, manifest file (`lstat` + `O_NOFOLLOW`), and
 * all required manifest fields without reading or parsing per-fund payloads.
 * @param {string} snapshotDir
 * @param {string} snapshotId
 * @returns {Promise<{ok: true, manifest: Object, error?: undefined} | {ok: false, manifest?: undefined, error: string}>}
 */
const validateFundStateManifestAsync = async (snapshotDir, snapshotId) => {
  try {
    const { contents } = await openCheckedSnapshotFileAsync(snapshotDir, [FUND_STATE_MANIFEST_FILENAME], true);
    const manifest = JSON.parse(contents);
    assertValidFundStateManifest(manifest, snapshotId);
    return { ok: true, manifest };
  } catch (error) {
    return { ok: false, error: `Fund-state snapshot is incomplete or invalid: ${error.message}` };
  }
};

/**
 * Validate a complete recovery point without mutating it. Restore stages use
 * the selected fund's manifest in memory so it is never applied as live state.
 * Preserves per-component lstat and O_NOFOLLOW/O_NONBLOCK file checks without
 * blocking the event loop. When `targetFund` is specified, validates the full
 * manifest and verifies every sibling fund directory and file via `lstat`
 * (regular non-symlink entry with `size > 0`) while opening and parsing only
 * `targetFund`. When `collectPayloads` is true, returns a `targetPayloads` map
 * of `{ raw, parsed }` entries for reuse by callers.
 * @param {string} snapshotDir
 * @param {string} snapshotId
 * @param {Object | null} [stagedManifest]
 * @param {{targetFund?: {exchange: string, pair: string} | null, collectPayloads?: boolean}} [options]
 * @returns {Promise<{ok: true, manifest: Object, sizeBytes: number, targetPayloads?: Map<string, {raw: string, parsed?: any}>, error?: undefined, failedFund?: undefined} | {ok: false, manifest?: undefined, error: string, failedFund: string | null}>}
 */
const validateFundStateSnapshotAsync = async (
  snapshotDir,
  snapshotId,
  stagedManifest = null,
  { targetFund = null, collectPayloads = false } = {},
) => {
  let sizeBytes = 0;
  /** @type {string | null} */
  let currentFund = null;
  /** @type {Map<string, {raw: string, parsed?: any}> | null} */
  const targetPayloads = collectPayloads ? new Map() : null;
  try {
    await checkSnapshotPathAsync(snapshotDir, [], true);
    let manifest = stagedManifest;
    if (!manifest) {
      const manifestFile = await openCheckedSnapshotFileAsync(snapshotDir, [FUND_STATE_MANIFEST_FILENAME], true);
      sizeBytes += manifestFile.sizeBytes;
      manifest = JSON.parse(manifestFile.contents);
    }
    assertValidFundStateManifest(manifest, snapshotId);
    for (const fund of manifest.funds) {
      const identity = `${fund.exchange}/${fund.pair}`;
      currentFund = identity;
      const isTargetFund = !targetFund || (fund.exchange === targetFund.exchange && fund.pair === targetFund.pair);
      for (const name of fund.files) {
        const file = `${identity}/${name}`;
        if (!isTargetFund) {
          const { stat } = await checkSnapshotPathAsync(snapshotDir, [fund.exchange, fund.pair, name], false);
          if (!stat || stat.size === 0) throw new Error(`${file} is empty`);
          sizeBytes += stat.size;
          continue;
        }
        const kind = classifyPayloadPath(file) ?? (name === PLACEMENT_INTENTS_FILENAME ? 'placement-intents' : null);
        if (kind) {
          const { contents: raw, sizeBytes: fileSize } = await openCheckedSnapshotFileAsync(snapshotDir, [fund.exchange, fund.pair, name], true);
          sizeBytes += fileSize;
          const checked = validatePersistedPayload(file, raw, kind);
          if (!checked.ok) throw new Error(checked.error);
          if (targetPayloads) targetPayloads.set(name, { raw, parsed: checked.parsed });
        } else if (targetPayloads) {
          const { contents: raw, sizeBytes: fileSize } = await openCheckedSnapshotFileAsync(snapshotDir, [fund.exchange, fund.pair, name], true);
          sizeBytes += fileSize;
          if (raw.length === 0) throw new Error(`${file} is empty`);
          targetPayloads.set(name, { raw });
        } else {
          const { sizeBytes: fileSize } = await openCheckedSnapshotFileAsync(snapshotDir, [fund.exchange, fund.pair, name]);
          sizeBytes += fileSize;
        }
      }
    }
    currentFund = null;
    return targetPayloads
      ? { ok: true, manifest, sizeBytes, targetPayloads }
      : { ok: true, manifest, sizeBytes };
  } catch (error) {
    return {
      ok: false,
      error: `Fund-state snapshot is incomplete or invalid: ${error.message}`,
      failedFund: currentFund,
    };
  }
};

/**
 * Calculate a snapshot's size asynchronously without following symlinks.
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
 * Calculate a snapshot's size from its manifest and manifest-declared fund
 * files using bounded-concurrency `lstat` calls instead of sequential recursive
 * directory walks. Verifies intermediate `exchange` and `exchange/pair`
 * directories with `lstat` first so symlinks are never followed.
 * @param {string} snapshotDir
 * @param {Array<{exchange: string, pair: string, files: string[]}>} funds
 * @returns {Promise<number>}
 */
const snapshotManifestSizeBytesAsync = async (snapshotDir, funds) => {
  const exchangeDirs = new Set();
  /** @type {Array<[string, string]>} */
  const pairDirs = [];
  const seenPairs = new Set();
  /** @type {Array<string[]>} */
  const fileSegments = [[FUND_STATE_MANIFEST_FILENAME]];
  for (const { exchange, pair, files } of funds) {
    exchangeDirs.add(exchange);
    const pairKey = `${exchange}/${pair}`;
    if (!seenPairs.has(pairKey)) {
      seenPairs.add(pairKey);
      pairDirs.push([exchange, pair]);
    }
    for (const name of files) {
      fileSegments.push([exchange, pair, name]);
    }
  }
  await mapWithConcurrency([...exchangeDirs], SNAPSHOT_FSYNC_CONCURRENCY, async (exchange) => {
    const stat = await fs.promises.lstat(path.join(snapshotDir, exchange));
    if (!stat.isDirectory()) {
      throw new Error(`${exchange} must be a regular directory (symlinks are not supported)`);
    }
  });
  await mapWithConcurrency(pairDirs, SNAPSHOT_FSYNC_CONCURRENCY, async ([exchange, pair]) => {
    const stat = await fs.promises.lstat(path.join(snapshotDir, exchange, pair));
    if (!stat.isDirectory()) {
      throw new Error(`${exchange}/${pair} must be a regular directory (symlinks are not supported)`);
    }
  });
  const sizes = await mapWithConcurrency(fileSegments, SNAPSHOT_FSYNC_CONCURRENCY, async (segments) => {
    const stat = await fs.promises.lstat(path.join(snapshotDir, ...segments));
    if (!stat.isFile()) {
      throw new Error(`${segments.join('/')} must be a regular file (symlinks are not supported)`);
    }
    return stat.size;
  });
  return sizes.reduce((sum, size) => sum + size, 0);
};

/**
 * @typedef {'verified' | 'manifest-only' | 'invalid'} SnapshotVerificationStatus
 * @typedef {{snapshotId: string, createdAt: string, scope: FundStateSnapshotScope, funds: Array<{exchange: string, pair: string, files: string[]}>, placementIntentsCaptured: boolean, sizeBytes: number, verificationStatus: SnapshotVerificationStatus, verificationError?: string, verifiedAt?: string}} SnapshotListingEntry
 */

/**
 * Deep-validated listing entries keyed by snapshot directory identity.
 * Published snapshots are immutable, so an unchanged directory (dev, ino, mode,
 * mtime, ctime), manifest (dev, ino, mode, size, mtime, ctime), per-fund
 * subdirectories, and captured state files keep their validated entry instead
 * of re-reading every file on each deep listing, hourly prune, or newest-time
 * lookup. Invalid snapshots are never negatively cached so in-place repairs are
 * observed immediately.
 * @type {Map<string, {key: string, contentsKey: string, entry: SnapshotListingEntry}>}
 */
const snapshotListingCache = new Map();

/**
 * Lightweight manifest-driven listing entries for `GET /api/backups`, keyed on
 * `snapshotBaseKeyAsync` (directory + manifest `lstat` metadata only) so warm
 * requests issue at most 2 `lstat` calls per snapshot and zero file opens.
 * Kept separate from `snapshotListingCache` so pruning and newest-backup checks
 * still require deep payload validation.
 * @type {Map<string, {key: string, entry: SnapshotListingEntry}>}
 */
const manifestSnapshotListingCache = new Map();

/**
 * Records snapshots that failed strict deep validation (e.g. during preview,
 * restore preflight, restore, or pruning) keyed by `snapshotDir` and tied to
 * the `baseKey` observed at failure time. Distinguishes snapshot-wide failures
 * (`snapshotError`, from full-snapshot checks or structural/sibling errors)
 * from per-fund payload failures (`failedFunds`, from scoped single-fund
 * checks) so previewing a healthy sibling fund never clears known-invalid
 * evidence for an unverified or failed sibling.
 * @type {Map<string, {key: string, snapshotError: {error: string, inspectedAt: string} | null, failedFunds: Map<string, {error: string, inspectedAt: string}>}>}
 */
const invalidSnapshotEvidence = new Map();

/** In-flight async cold-cache deep validations keyed by `${snapshotDir}:${key}`. */
const pendingSnapshotListing = new Map();

/** In-flight async cold-cache lightweight manifest listings keyed by `${snapshotDir}:${key}`. */
const pendingManifestSnapshotListing = new Map();

const snapshotBaseKeyAsync = async (snapshotDir) => {
  const [dir, manifest] = await Promise.all([
    fs.promises.lstat(snapshotDir, { bigint: true }),
    fs.promises.lstat(path.join(snapshotDir, FUND_STATE_MANIFEST_FILENAME), { bigint: true }),
  ]);
  if (!dir.isDirectory()) throw new Error('Snapshot path is not a directory');
  if (!manifest.isFile()) throw new Error('Snapshot manifest is not a regular file');
  return `${dir.dev}:${dir.ino}:${dir.mode}:${dir.mtimeNs}:${dir.ctimeNs}:${manifest.dev}:${manifest.ino}:${manifest.mode}:${manifest.size}:${manifest.mtimeNs}:${manifest.ctimeNs}`;
};

/**
 * Fingerprint the unique exchange/pair subdirectories and every captured file
 * of a validated snapshot via `lstat` so in-place truncation/overwrites,
 * permission changes, unlinked files, or replaced/symlinked entries invalidate
 * cached validation results.
 * @param {string} snapshotDir
 * @param {Array<{exchange: string, pair: string, files: string[]}>} funds
 * @returns {Promise<string>}
 */
const snapshotContentsKeyAsync = async (snapshotDir, funds) => {
  const dirRels = [];
  const seenDirs = new Set();
  const fileRels = [];
  for (const { exchange, pair, files } of funds) {
    if (!isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair) || !Array.isArray(files) || files.length === 0) {
      throw new Error('Snapshot contains a malformed fund identity or empty state file list');
    }
    if (!seenDirs.has(exchange)) {
      seenDirs.add(exchange);
      dirRels.push(exchange);
    }
    const pairRel = `${exchange}/${pair}`;
    if (!seenDirs.has(pairRel)) {
      seenDirs.add(pairRel);
      dirRels.push(pairRel);
    }
    for (const name of files) {
      if (!isSafeFundStateSegment(name)) {
        throw new Error(`Snapshot contains an unsafe state file name: ${name}`);
      }
      fileRels.push(`${pairRel}/${name}`);
    }
  }
  const [dirParts, fileParts] = await Promise.all([
    mapWithConcurrency(dirRels, SNAPSHOT_FSYNC_CONCURRENCY, async (rel) => {
      const stat = await fs.promises.lstat(path.join(snapshotDir, ...rel.split('/')), { bigint: true });
      if (!stat.isDirectory()) throw new Error(`Snapshot directory ${rel} is not a regular directory`);
      return `d:${rel}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}`;
    }),
    mapWithConcurrency(fileRels, SNAPSHOT_FSYNC_CONCURRENCY, async (rel) => {
      const stat = await fs.promises.lstat(path.join(snapshotDir, ...rel.split('/')), { bigint: true });
      if (!stat.isFile()) throw new Error(`Snapshot file ${rel} is not a regular file`);
      return `f:${rel}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    }),
  ]);
  return [...dirParts, ...fileParts].join('|');
};

/**
 * Record a strict deep-validation failure for `snapshotDir` and evict its
 * cached listing entries so subsequent lightweight listings drop snapshots
 * with missing files and mark in-place corrupted snapshots as `'invalid'`.
 * When `failedFund` is provided, records fund-scoped failure evidence while
 * preserving any existing snapshot-wide or sibling-fund evidence for the same
 * `baseKey`; otherwise records snapshot-wide failure evidence that persists
 * until a full snapshot validation succeeds.
 * @param {string} snapshotDir
 * @param {string} error
 * @param {string} [inspectedAt]
 * @param {{failedFund?: string | null}} [options]
 */
const recordInvalidSnapshotEvidenceAsync = async (
  snapshotDir,
  error,
  inspectedAt = new Date().toISOString(),
  { failedFund = null } = {},
) => {
  snapshotListingCache.delete(snapshotDir);
  manifestSnapshotListingCache.delete(snapshotDir);
  try {
    const key = await snapshotBaseKeyAsync(snapshotDir);
    const existing = invalidSnapshotEvidence.get(snapshotDir);
    const entry = existing && existing.key === key
      ? existing
      : { key, snapshotError: null, failedFunds: new Map() };
    if (failedFund) {
      entry.failedFunds.set(failedFund, { error, inspectedAt });
    } else {
      entry.snapshotError = { error, inspectedAt };
    }
    invalidSnapshotEvidence.set(snapshotDir, entry);
  } catch (_error) {
    invalidSnapshotEvidence.delete(snapshotDir);
  }
};

/**
 * Clear all recorded invalid-validation evidence for `snapshotDir`.
 * @param {string} snapshotDir
 */
const clearInvalidSnapshotEvidence = (snapshotDir) => {
  invalidSnapshotEvidence.delete(snapshotDir);
};

/**
 * Clear fund-scoped invalid-validation evidence for `fundIdentity` without
 * disturbing snapshot-wide failures or sibling-fund failures on the same
 * snapshot.
 * @param {string} snapshotDir
 * @param {string} fundIdentity
 */
const clearFundInvalidSnapshotEvidence = (snapshotDir, fundIdentity) => {
  const evidence = invalidSnapshotEvidence.get(snapshotDir);
  if (!evidence) return;
  evidence.failedFunds.delete(fundIdentity);
  if (!evidence.snapshotError && evidence.failedFunds.size === 0) {
    invalidSnapshotEvidence.delete(snapshotDir);
  }
};

/**
 * Return the active invalid-validation detail for `snapshotDir` matching
 * `baseKey`, pruning stale evidence when `baseKey` no longer matches.
 * @param {string} snapshotDir
 * @param {string} baseKey
 * @returns {{error: string, inspectedAt: string} | null}
 */
const getActiveInvalidSnapshotDetail = (snapshotDir, baseKey) => {
  const evidence = invalidSnapshotEvidence.get(snapshotDir);
  if (!evidence) return null;
  if (evidence.key !== baseKey) {
    invalidSnapshotEvidence.delete(snapshotDir);
    return null;
  }
  if (evidence.snapshotError) return evidence.snapshotError;
  const firstFundError = evidence.failedFunds.values().next().value;
  if (firstFundError) return firstFundError;
  invalidSnapshotEvidence.delete(snapshotDir);
  return null;
};

/**
 * Decorate a lightweight manifest listing entry with any recorded strict
 * validation failure matching `baseKey`.
 * @param {string} snapshotDir
 * @param {string} baseKey
 * @param {SnapshotListingEntry} entry
 * @returns {SnapshotListingEntry}
 */
const withManifestVerificationStatus = (snapshotDir, baseKey, entry) => {
  const detail = getActiveInvalidSnapshotDetail(snapshotDir, baseKey);
  if (detail) {
    return {
      ...entry,
      verificationStatus: 'invalid',
      verificationError: detail.error,
      verifiedAt: detail.inspectedAt,
    };
  }
  return entry;
};

/**
 * Remove cache entries under `fundStateBackupsDir` that no longer exist on disk.
 * @param {string} fundStateBackupsDir
 * @param {string[]} names
 */
const evictStaleSnapshotCacheEntries = (fundStateBackupsDir, names) => {
  const live = new Set(names.map((name) => path.join(fundStateBackupsDir, name)));
  const prefix = fundStateBackupsDir + path.sep;
  for (const cache of [snapshotListingCache, manifestSnapshotListingCache, invalidSnapshotEvidence]) {
    for (const dir of cache.keys()) {
      if (dir.startsWith(prefix) && !live.has(dir)) cache.delete(dir);
    }
  }
};

const buildManifestSnapshotListingAsync = async (snapshotDir, name) => {
  const parsed = await validateFundStateManifestAsync(snapshotDir, name);
  if (!parsed.ok) return null;
  const { manifest } = parsed;
  try {
    return {
      snapshotId: manifest.snapshotId,
      createdAt: manifest.createdAt,
      scope: snapshotScopeOf(manifest),
      funds: manifest.funds,
      // Snapshots from before intents were captured cannot recover them.
      placementIntentsCaptured: manifest.placementIntentsCaptured === true,
      sizeBytes: await snapshotManifestSizeBytesAsync(snapshotDir, manifest.funds),
      verificationStatus: /** @type {const} */ ('manifest-only'),
    };
  } catch (_error) {
    return null; // A snapshot or declared file may disappear or be invalid while listed.
  }
};

/**
 * Resolve a snapshot's lightweight listing entry from
 * `manifestSnapshotListingCache` when the top-level directory and manifest
 * `lstat` tuple (`snapshotBaseKeyAsync`) is unchanged; otherwise deduplicate
 * cold-cache manifest reads through `pendingManifestSnapshotListing`. Invalid
 * or unreadable manifests are never negatively cached.
 * @param {string} snapshotDir
 * @param {string} name
 */
const getCachedManifestSnapshotListingAsync = async (snapshotDir, name) => {
  let baseKey;
  try {
    baseKey = await snapshotBaseKeyAsync(snapshotDir);
  } catch (_error) {
    manifestSnapshotListingCache.delete(snapshotDir);
    invalidSnapshotEvidence.delete(snapshotDir);
    return null; // Missing/unreadable manifest: not a usable snapshot.
  }
  const hit = manifestSnapshotListingCache.get(snapshotDir);
  if (hit?.key === baseKey) return withManifestVerificationStatus(snapshotDir, baseKey, hit.entry);

  const pendingKey = `${snapshotDir}:${baseKey}`;
  if (!pendingManifestSnapshotListing.has(pendingKey)) {
    const pending = buildManifestSnapshotListingAsync(snapshotDir, name)
      .then(async (built) => {
        if (!built) {
          manifestSnapshotListingCache.delete(snapshotDir);
          invalidSnapshotEvidence.delete(snapshotDir);
          return null;
        }
        try {
          const currentBaseKey = await snapshotBaseKeyAsync(snapshotDir);
          if (currentBaseKey === baseKey) {
            manifestSnapshotListingCache.set(snapshotDir, { key: baseKey, entry: built });
            return withManifestVerificationStatus(snapshotDir, baseKey, built);
          }
          manifestSnapshotListingCache.delete(snapshotDir);
        } catch (_error) {
          manifestSnapshotListingCache.delete(snapshotDir);
          invalidSnapshotEvidence.delete(snapshotDir);
          return null;
        }
        return built;
      })
      .finally(() => pendingManifestSnapshotListing.delete(pendingKey));
    pendingManifestSnapshotListing.set(pendingKey, pending);
  }
  return pendingManifestSnapshotListing.get(pendingKey);
};

const buildSnapshotListingAsync = async (snapshotDir, name) => {
  const parsed = await validateFundStateSnapshotAsync(snapshotDir, name);
  if (!parsed.ok) {
    await recordInvalidSnapshotEvidenceAsync(snapshotDir, parsed.error);
    return null;
  }
  clearInvalidSnapshotEvidence(snapshotDir);
  const { manifest } = parsed;
  try {
    return {
      snapshotId: manifest.snapshotId,
      createdAt: manifest.createdAt,
      scope: snapshotScopeOf(manifest),
      funds: manifest.funds,
      // Snapshots from before intents were captured cannot recover them.
      placementIntentsCaptured: manifest.placementIntentsCaptured === true,
      sizeBytes: await directorySizeBytesAsync(snapshotDir),
      verificationStatus: /** @type {const} */ ('verified'),
    };
  } catch (_error) {
    return null; // A snapshot may disappear while it is being listed.
  }
};

/**
 * Resolve a snapshot's listing entry from `snapshotListingCache` when top-level
 * directory, manifest, per-fund subdirectories, and captured files are
 * unchanged; otherwise deduplicate cold-cache disk validation through
 * `pendingSnapshotListing`. Invalid snapshots are never negatively cached.
 * @param {string} snapshotDir
 * @param {string} name
 */
const getCachedSnapshotListingAsync = async (snapshotDir, name) => {
  let baseKey;
  try {
    baseKey = await snapshotBaseKeyAsync(snapshotDir);
  } catch (_error) {
    snapshotListingCache.delete(snapshotDir);
    return null; // Missing/unreadable manifest: not a usable snapshot.
  }
  const hit = snapshotListingCache.get(snapshotDir);
  if (hit?.key === baseKey) {
    try {
      const contentsKey = await snapshotContentsKeyAsync(snapshotDir, hit.entry.funds);
      if (contentsKey === hit.contentsKey) return hit.entry;
    } catch (_error) {
      // Missing or altered directory/file: fall through to re-validation.
    }
    snapshotListingCache.delete(snapshotDir);
  }
  const pendingKey = `${snapshotDir}:${baseKey}`;
  if (!pendingSnapshotListing.has(pendingKey)) {
    const pending = buildSnapshotListingAsync(snapshotDir, name)
      .then(async (built) => {
        if (!built) {
          snapshotListingCache.delete(snapshotDir);
          return null;
        }
        try {
          const [currentBaseKey, contentsKey] = await Promise.all([
            snapshotBaseKeyAsync(snapshotDir),
            snapshotContentsKeyAsync(snapshotDir, built.funds),
          ]);
          if (currentBaseKey === baseKey) {
            snapshotListingCache.set(snapshotDir, { key: baseKey, contentsKey, entry: built });
          } else {
            snapshotListingCache.delete(snapshotDir);
          }
        } catch (_error) {
          snapshotListingCache.delete(snapshotDir);
          return null;
        }
        return built;
      })
      .finally(() => pendingSnapshotListing.delete(pendingKey));
    pendingSnapshotListing.set(pendingKey, pending);
  }
  return pendingSnapshotListing.get(pendingKey);
};

/**
 * Published snapshot directory names (staging and unsafe names excluded).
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
 * List the hourly fund-state snapshots asynchronously, newest first.
 * Deduplicates concurrent cold-cache validations per snapshot key and bounds
 * snapshot directory validation concurrency to prevent unbounded I/O fan-out.
 * When `lightweight` is true, validates only the snapshot directory, manifest,
 * and manifest-declared file sizes without reading per-fund accounting files,
 * and keys the cache on `snapshotBaseKeyAsync`.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, cached?: boolean, lightweight?: boolean}} [options]
 * @returns {Promise<Array<SnapshotListingEntry>>}
 */
const listFundStateBackupsAsync = async ({ paths: pathOverrides, cached = false, lightweight = false } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const names = await listSnapshotNamesAsync(paths);
  if (cached) evictStaleSnapshotCacheEntries(paths.fundStateBackupsDir, names);
  const entries = await mapWithConcurrency(names, SNAPSHOT_VALIDATION_CONCURRENCY, (name) => {
    const snapshotDir = path.join(paths.fundStateBackupsDir, name);
    if (lightweight) {
      return cached
        ? getCachedManifestSnapshotListingAsync(snapshotDir, name)
        : buildManifestSnapshotListingAsync(snapshotDir, name);
    }
    return cached
      ? getCachedSnapshotListingAsync(snapshotDir, name)
      : buildSnapshotListingAsync(snapshotDir, name);
  });
  return entries.filter((entry) => entry !== null).sort(newestSnapshotFirst);
};

/**
 * The creation time and scope a snapshot's manifest claims, before any validation.
 * @param {string} snapshotDir
 * @returns {Promise<{time: number, scope: FundStateSnapshotScope} | null>}
 */
const claimedSnapshotMetadataAsync = async (snapshotDir) => {
  try {
    const file = path.join(snapshotDir, FUND_STATE_MANIFEST_FILENAME);
    if (!(await fs.promises.lstat(file)).isFile()) return null;
    const manifest = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (!manifest || Array.isArray(manifest)) return null;
    if (manifest.scope !== undefined && !FUND_STATE_SNAPSHOT_SCOPES.has(manifest.scope)) return null;
    const time = Date.parse(manifest.createdAt);
    if (!Number.isFinite(time)) return null;
    return { time, scope: snapshotScopeOf(manifest) };
  } catch {
    return null;
  }
};

/**
 * Epoch ms of the newest valid fleet fund-state snapshot, or null when none exist.
 * Excludes manual single-fund snapshots so ad-hoc captures never delay the fleet
 * schedule. Consults `snapshotListingCache` before disk validation, validates
 * newest-first and stops at the first good one without walking directory sizes
 * or blocking the event loop.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}}} [options]
 * @returns {Promise<number | null>}
 */
const getNewestFundStateBackupTimeAsync = async ({ paths: pathOverrides } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const names = await listSnapshotNamesAsync(paths);
  evictStaleSnapshotCacheEntries(paths.fundStateBackupsDir, names);
  const resolvedCandidates = await mapWithConcurrency(names, SNAPSHOT_VALIDATION_CONCURRENCY, async (name) => {
    const snapshotDir = path.join(paths.fundStateBackupsDir, name);
    const hit = snapshotListingCache.get(snapshotDir);
    if (hit) {
      try {
        const baseKey = await snapshotBaseKeyAsync(snapshotDir);
        if (hit.key === baseKey) {
          if (snapshotScopeOf(hit.entry) !== 'fleet') return null;
          const time = Date.parse(hit.entry.createdAt);
          if (Number.isFinite(time)) {
            return { name, snapshotDir, time, cachedHit: hit };
          }
        }
      } catch {
        snapshotListingCache.delete(snapshotDir);
        return null;
      }
      snapshotListingCache.delete(snapshotDir);
    }
    const meta = await claimedSnapshotMetadataAsync(snapshotDir);
    return meta && meta.scope === 'fleet' ? { name, snapshotDir, time: meta.time, cachedHit: null } : null;
  });
  const candidates = resolvedCandidates.filter((candidate) => candidate !== null);
  candidates.sort((a, b) => b.time - a.time);
  for (const { name, snapshotDir, time, cachedHit } of candidates) {
    if (cachedHit) {
      try {
        const contentsKey = await snapshotContentsKeyAsync(snapshotDir, cachedHit.entry.funds);
        if (contentsKey === cachedHit.contentsKey) return time;
      } catch {
        // Directory or captured file missing or altered; fall through to full disk validation.
      }
      snapshotListingCache.delete(snapshotDir);
    }
    const parsed = await validateFundStateSnapshotAsync(snapshotDir, name);
    if (!parsed.ok) {
      await recordInvalidSnapshotEvidenceAsync(snapshotDir, parsed.error);
      continue;
    }
    clearInvalidSnapshotEvidence(snapshotDir);
    if (snapshotScopeOf(parsed.manifest) === 'fleet') return time;
  }
  return null;
};

/**
 * Prune fund-state snapshots independently from the full archive retention
 * policy and independently by snapshot scope (`'fleet'` vs `'single-fund'`).
 * Fleet pruning ignores manual single-fund snapshots; single-fund pruning
 * bounds each fund's manual snapshots independently (or a single specified
 * `fund`) without touching fleet snapshots or other funds. Reuses
 * `snapshotListingCache` for unchanged retained snapshots, re-validates every
 * candidate selected for removal before deleting, counts only valid snapshots
 * toward the retention limit, and never deletes damaged snapshot directories.
 * @param {number} [maxBackups]
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, scope?: FundStateSnapshotScope, fund?: {exchange: string, pair: string} | null}} [options]
 * @returns {Promise<{pruned: number, remaining: number}>}
 */
const pruneFundStateBackupsAsync = async (maxBackups, { paths: pathOverrides, scope = 'fleet', fund = null } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const keep = Number.isInteger(maxBackups) && maxBackups >= 1
    ? maxBackups
    : GLOBAL_DEFAULTS.backup.fundStateMaxBackups;
  const targetScope = scope === 'single-fund' ? 'single-fund' : 'fleet';
  const names = await listSnapshotNamesAsync(paths);
  evictStaleSnapshotCacheEntries(paths.fundStateBackupsDir, names);
  const entries = await mapWithConcurrency(
    names,
    SNAPSHOT_VALIDATION_CONCURRENCY,
    (name) => getCachedSnapshotListingAsync(path.join(paths.fundStateBackupsDir, name), name),
  );
  const scoped = entries
    .filter((entry) => entry !== null && snapshotScopeOf(entry) === targetScope)
    .sort(newestSnapshotFirst);

  /** @type {typeof scoped} */
  let toPrune;
  let validCount;
  if (targetScope === 'single-fund') {
    if (fund) {
      const matching = scoped.filter((entry) => (
        entry.funds.length === 1
        && entry.funds[0].exchange === fund.exchange
        && entry.funds[0].pair === fund.pair
      ));
      validCount = matching.length;
      toPrune = matching.slice(keep);
    } else {
      const byFund = new Map();
      for (const entry of scoped) {
        const key = `${entry.funds[0].exchange}/${entry.funds[0].pair}`;
        if (!byFund.has(key)) byFund.set(key, []);
        byFund.get(key).push(entry);
      }
      validCount = scoped.length;
      toPrune = [...byFund.values()].flatMap((group) => group.slice(keep));
    }
  } else {
    validCount = scoped.length;
    toPrune = scoped.slice(keep);
  }

  let pruned = 0;
  for (const backup of toPrune) {
    const targetDir = path.join(paths.fundStateBackupsDir, backup.snapshotId);
    const verified = await validateFundStateSnapshotAsync(targetDir, backup.snapshotId);
    if (!verified.ok) {
      await recordInvalidSnapshotEvidenceAsync(targetDir, verified.error);
      validCount--;
      continue;
    }
    try {
      await fs.promises.rm(targetDir, { recursive: true, force: true });
    } catch (err) {
      // rm may have removed files before failing: drop the cached listing and count the
      // snapshot in `remaining` only if it still validates. Older snapshots behind it still get pruned.
      snapshotListingCache.delete(targetDir);
      manifestSnapshotListingCache.delete(targetDir);
      invalidSnapshotEvidence.delete(targetDir);
      pruneLogger.error(`🗑️ Could not prune fund-state snapshot ${targetDir}: ${err.message}`, { snapshotId: backup.snapshotId });
      const revalidated = await validateFundStateSnapshotAsync(targetDir, backup.snapshotId);
      if (!revalidated.ok) {
        await recordInvalidSnapshotEvidenceAsync(targetDir, revalidated.error);
        validCount--;
      }
      continue;
    }
    snapshotListingCache.delete(targetDir);
    manifestSnapshotListingCache.delete(targetDir);
    invalidSnapshotEvidence.delete(targetDir);
    pruned++;
  }
  return { pruned, remaining: validCount - pruned };
};

/**
 * @typedef {Object} FundStateSnapshotHandle
 * @property {string} stageDir
 * @property {string} snapshotId
 * @property {string} createdAt
 * @property {FundStateSnapshotScope} scope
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
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, now?: Date, fund?: {exchange: string, pair: string} | null}} [options]
 * @returns {Promise<{success: true, snapshot: FundStateSnapshotHandle | null, createdAt?: string, funds?: Array<Object>, files?: number, pruned?: number} | {success: false, error: string, code?: string}>}
 */
const snapshotFundStateBackupAsync = async ({ paths: pathOverrides, now = new Date(), fund = null } = {}) => {
  const paths = resolvePaths(pathOverrides);
  if (fund !== null && fund !== undefined) {
    if (!isSafeFundStateSegment(fund.exchange) || !isSafeFundStateSegment(fund.pair)) {
      return { success: false, code: 'invalid-fund', error: 'Invalid fund identity' };
    }
  }
  const effective = readEffectiveConfig(paths);
  if (!effective.ok) return { success: false, error: effective.error };
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return { success: false, error: 'Invalid snapshot time' };

  const allIdentities = configuredFundIdentities(effective.config);
  const identities = fund
    ? allIdentities.filter(({ exchange, pair }) => exchange === fund.exchange && pair === fund.pair)
    : allIdentities;
  if (fund && identities.length === 0) {
    return { success: false, code: 'fund-not-found', error: `Configured fund not found: ${fund.exchange}/${fund.pair}` };
  }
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
  const snapshotDirs = new Set([stageDir]);
  try {
    const copiedFunds = await mapWithConcurrency(identities, SNAPSHOT_CAPTURE_CONCURRENCY, async ({ exchange, pair }) => {
      const sourceDir = path.join(paths.dataDir, exchange, pair);
      const targetDir = path.join(stageDir, exchange, pair);
      let targetDirCreated = false;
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
        if (!targetDirCreated) {
          await fs.promises.mkdir(targetDir, { recursive: true });
          targetDirCreated = true;
        }
        await fs.promises.copyFile(source, path.join(targetDir, name));
        copied.push(name);
      }
      return copied.length > 0 ? { exchange, pair, files: copied } : null;
    });

    const funds = [];
    let files = 0;
    for (const fund of copiedFunds) {
      if (!fund) continue;
      funds.push(fund);
      files += fund.files.length;
      for (let dir = path.join(stageDir, fund.exchange, fund.pair); dir !== stageDir; dir = path.dirname(dir)) {
        snapshotDirs.add(dir);
      }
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

    const scope = /** @type {FundStateSnapshotScope} */ (fund ? 'single-fund' : 'fleet');
    return {
      success: true,
      snapshot: { stageDir, snapshotId, createdAt, scope, funds, files, snapshotDirs: [...snapshotDirs], paths },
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
 * @returns {Promise<{success: boolean, snapshotId?: string, createdAt?: string, scope?: FundStateSnapshotScope, funds?: Array<Object>, files?: number, sizeBytes?: number, error?: string}>}
 */
const finalizeFundStateBackupAsync = async (snapshot) => {
  const { stageDir, snapshotId, createdAt, funds, files, snapshotDirs, paths } = snapshot;
  const scope = snapshotScopeOf(snapshot);
  const publishedPath = path.join(paths.fundStateBackupsDir, snapshotId);
  let published = false;
  let sizeBytes = 0;
  try {
    const manifestPath = path.join(stageDir, FUND_STATE_MANIFEST_FILENAME);
    await fs.promises.writeFile(manifestPath, JSON.stringify({
      manifestVersion: FUND_STATE_MANIFEST_VERSION,
      snapshotId,
      createdAt,
      scope,
      placementIntentsCaptured: true,
      funds,
    }, null, 2), { mode: 0o600 });

    const copiedFiles = funds.flatMap(({ exchange, pair, files: names }) =>
      names.map((name) => path.join(stageDir, exchange, pair, name)));
    await mapWithConcurrency(copiedFiles, SNAPSHOT_FSYNC_CONCURRENCY, fsyncFileAsync);
    await fsyncFileAsync(manifestPath);
    // Persist the whole staged tree, children before parents, before exposing it.
    for (const dir of [...snapshotDirs].sort((a, b) => b.length - a.length)) {
      await fsyncDirAsync(dir);
    }

    const validated = await validateFundStateSnapshotAsync(stageDir, snapshotId);
    if (!validated.ok) throw new Error(validated.error);
    sizeBytes = validated.sizeBytes;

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

  const baseEntry = {
    snapshotId,
    createdAt,
    scope,
    funds,
    placementIntentsCaptured: true,
    sizeBytes,
  };
  clearInvalidSnapshotEvidence(publishedPath);
  try {
    const key = await snapshotBaseKeyAsync(publishedPath);
    const contentsKey = await snapshotContentsKeyAsync(publishedPath, funds);
    snapshotListingCache.set(publishedPath, {
      key,
      contentsKey,
      entry: { ...baseEntry, verificationStatus: 'verified' },
    });
    manifestSnapshotListingCache.set(publishedPath, {
      key,
      entry: { ...baseEntry, verificationStatus: 'manifest-only' },
    });
  } catch (_error) {
    // Best-effort cache seed; next listing will validate from disk.
  }

  return {
    success: true,
    snapshotId,
    createdAt,
    scope,
    funds,
    files,
    sizeBytes,
  };
};

/**
 * Validate a fund-state snapshot's identity and manifest and list the state
 * files it holds for one fund, without staging anything.
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {{fundStateBackupsDir: string}} paths - Resolved paths
 * @param {{collectPayloads?: boolean}} [options]
 * @returns {Promise<{ok: true, snapshotDir: string, files: Array<string>, manifest: Object, targetPayloads?: Map<string, {raw: string, parsed?: any}>} | {ok: false, error: string}>}
 */
const resolveFundStateSnapshotAsync = async (snapshotId, exchange, pair, paths, { collectPayloads = false } = {}) => {
  if (!isSafeFundStateSegment(snapshotId) || !isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair)) {
    return { ok: false, error: 'Invalid fund-state snapshot or fund identity' };
  }
  const snapshotDir = path.join(paths.fundStateBackupsDir, snapshotId);
  let stat;
  try {
    stat = await fs.promises.lstat(snapshotDir);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      snapshotListingCache.delete(snapshotDir);
      manifestSnapshotListingCache.delete(snapshotDir);
      clearInvalidSnapshotEvidence(snapshotDir);
      return { ok: false, error: 'Fund-state snapshot not found' };
    }
    return { ok: false, error: error.message };
  }
  if (!stat.isDirectory()) {
    await recordInvalidSnapshotEvidenceAsync(snapshotDir, 'Fund-state snapshot is invalid');
    return { ok: false, error: 'Fund-state snapshot is invalid' };
  }

  const parsed = await validateFundStateSnapshotAsync(snapshotDir, snapshotId, null, {
    targetFund: { exchange, pair },
    collectPayloads,
  });
  const targetIdentity = `${exchange}/${pair}`;
  if (!parsed.ok) {
    await recordInvalidSnapshotEvidenceAsync(snapshotDir, parsed.error, undefined, {
      failedFund: parsed.failedFund === targetIdentity ? targetIdentity : null,
    });
    return { ok: false, error: parsed.error };
  }
  const fund = parsed.manifest.funds.find((entry) => entry.exchange === exchange && entry.pair === pair);
  if (!fund) {
    return { ok: false, error: `Snapshot does not contain state for ${exchange}/${pair}` };
  }
  if (parsed.manifest.funds.length === 1) {
    clearInvalidSnapshotEvidence(snapshotDir);
  } else {
    clearFundInvalidSnapshotEvidence(snapshotDir, targetIdentity);
  }
  return collectPayloads
    ? { ok: true, snapshotDir, files: fund.files, manifest: parsed.manifest, targetPayloads: parsed.targetPayloads }
    : { ok: true, snapshotDir, files: fund.files, manifest: parsed.manifest };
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

/**
 * Check pending DCA imports and placement-intent evidence against an already
 * resolved snapshot so preview and preflight share the exact same checks
 * without re-validating the snapshot on disk.
 * @param {{manifest: Object}} resolved
 * @param {string} exchange
 * @param {string} pair
 * @param {string} dataDir
 * @param {boolean} [acceptMissingPlacementIntents]
 * @returns {Promise<{ok: true} | {ok: false, code: string, error: string}>}
 */
const checkResolvedRestorePreconditionsAsync = async (resolved, exchange, pair, dataDir, acceptMissingPlacementIntents = false) => {
  // The destination journal would otherwise roll its import forward over the
  // restored generation (#1809).
  const pending = await fundsWithPendingDcaImportAsync(dataDir, [{ exchange, pair }]);
  if (pending.length > 0) return { ok: /** @type {const} */ (false), ...pendingDcaImportRefusal(pending, 'No files were changed.') };
  const evidence = checkPlacementIntentEvidence(resolved.manifest, acceptMissingPlacementIntents);
  if (evidence.ok === false) return evidence;
  return { ok: /** @type {const} */ (true) };
};

/** @typedef {{paths?: {dataDir?: string, baseConfigFile?: string}, acceptMissingPlacementIntents?: boolean}} FundStateRestoreOptions */

/**
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {FundStateRestoreOptions} [options]
 * @returns {Promise<{ok: true, paths: ReturnType<typeof resolvePaths>, resolved: Extract<Awaited<ReturnType<typeof resolveFundStateSnapshotAsync>>, {ok: true}>, error?: undefined, code?: undefined} | {ok: false, error: string, code?: string}>}
 */
const prepareFundStateRestoreAsync = async (snapshotId, exchange, pair, { paths: pathOverrides, acceptMissingPlacementIntents = false } = {}) => {
  const paths = resolvePaths(pathOverrides);
  const resolved = await resolveFundStateSnapshotAsync(snapshotId, exchange, pair, paths);
  if (resolved.ok === false) return resolved;
  const preconditions = await checkResolvedRestorePreconditionsAsync(resolved, exchange, pair, paths.dataDir, acceptMissingPlacementIntents);
  if (preconditions.ok === false) return preconditions;
  return { ok: true, paths, resolved };
};

/**
 * Run the restore's pre-staging checks before any engine is stopped (#1384).
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {FundStateRestoreOptions} [options]
 * @returns {Promise<{ok: true} | {ok: false, error: string, code?: string}>}
 */
const checkFundStateRestorePreconditionsAsync = async (snapshotId, exchange, pair, options) => {
  const prepared = await prepareFundStateRestoreAsync(snapshotId, exchange, pair, options);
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
 * @returns {Promise<string>} Serialized intents document
 */
const mergePlacementIntentsForRestoreAsync = async (snapshotFile, destinationFile) => {
  const snapshotRaw = await fs.promises.readFile(snapshotFile, 'utf8');
  const snapshotRows = assertPlacementIntentRows(parsePlacementIntentsDocument(snapshotRaw, snapshotFile), snapshotFile);
  const destinationRows = (await pathExistsAsync(destinationFile))
    ? parsePlacementIntentsDocument(await fs.promises.readFile(destinationFile, 'utf8'), destinationFile)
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
 * @returns {Promise<void>}
 */
const stageMergedPlacementIntentsAsync = async (stageDir, dataDir) => {
  for (const rel of await listStagedPayloadPathsAsync(stageDir)) {
    if (classifyPayloadPath(rel) !== 'placement-intents') continue;
    const staged = path.join(stageDir, ...rel.split('/'));
    const merged = await mergePlacementIntentsForRestoreAsync(staged, path.join(dataDir, ...rel.split('/')));
    await fs.promises.writeFile(staged, merged);
  }
};

/**
 * Stage and validate a single-fund snapshot prior to transactional apply.
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {FundStateRestoreOptions} options
 */
const stageFundStateRestoreAsync = async (snapshotId, exchange, pair, options) => {
  const prepared = await prepareFundStateRestoreAsync(snapshotId, exchange, pair, options);
  if (!prepared.ok) {
    const { error, code } = prepared;
    return { ok: /** @type {const} */ (false), response: code === undefined ? { success: false, error } : { success: false, error, code } };
  }
  const { paths, resolved } = prepared;
  const { snapshotDir } = resolved;

  const stageDir = await fs.promises.mkdtemp(path.join(paths.dataDir, STAGE_PREFIX));
  try {
    for (const name of resolved.files) {
      const source = path.join(snapshotDir, exchange, pair, name);
      const sourceStat = await fs.promises.lstat(source);
      if (!sourceStat.isFile()) throw new Error(`Snapshot state file is not a regular file: ${name}`);
      const target = path.join(stageDir, exchange, pair, name);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      if (name === PLACEMENT_INTENTS_FILENAME) {
        // Staged with the accounting files so one journal commits or rolls back both.
        const merged = await mergePlacementIntentsForRestoreAsync(source, path.join(paths.dataDir, exchange, pair, name));
        await fs.promises.writeFile(target, merged);
      } else {
        await fs.promises.copyFile(source, target);
      }
    }
    const validated = await validateFundStateSnapshotAsync(stageDir, snapshotId, {
      ...resolved.manifest,
      funds: [{ exchange, pair, files: resolved.files }],
    });
    if (!validated.ok) throw new Error(validated.error);
    const absent = await planAbsentFundStateAsync(stageDir, [{ exchange, pair }]);
    absent.push(...planStoppedFunds(stageDir, [{ exchange, pair }]));
    return { ok: /** @type {const} */ (true), paths, resolved, stageDir, absent };
  } catch (error) {
    await fs.promises.rm(stageDir, { recursive: true, force: true });
    return { ok: /** @type {const} */ (false), response: { success: false, error: `Fund-state restore staging failed: ${error.message}` } };
  }
};

const finalizeFundStateRestoreAsync = async (applied, { snapshotId, exchange, pair, stageDir, resolved }) => {
  if (!applied.success && applied.rolledBack !== false) await fs.promises.rm(stageDir, { recursive: true, force: true });
  if (applied.success && resolved.manifest.placementIntentsCaptured !== true) {
    // Keep any warning the applier already raised (e.g. an uncleared journal).
    const predates = `Snapshot ${snapshotId} predates placement-intent capture: any unresolved order POST on ${exchange}/${pair} is NOT recovered. Check the exchange for open or duplicate orders before restarting this fund.`;
    return { ...applied, warnings: [...(applied.warnings ?? []), predates] };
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
  const staged = await stageFundStateRestoreAsync(snapshotId, exchange, pair, options);
  if (!staged.ok) return staged.response;
  const { paths, resolved, stageDir, absent } = staged;
  const applied = await applyStagedFilesAsync({
    dataDir: paths.dataDir, stageDir, filename: `${snapshotId}/${exchange}/${pair}`, logger, absent,
  });
  return finalizeFundStateRestoreAsync(applied, { snapshotId, exchange, pair, stageDir, resolved });
};

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Read a single fund accounting file without throwing on missing or corrupted
 * files. Returns `{ present: false }` on ENOENT, `{ present: true, available: false, error }`
 * on read/parse/shape failures, or `{ present: true, available: true, raw, parsed }` on success.
 * @param {string} filePath
 * @param {string} filename
 * @returns {Promise<{present: false} | {present: true, available: false, error: string, raw?: string} | {present: true, available: true, raw: string, parsed: any}>}
 */
const readAccountingFileSafeAsync = async (filePath, filename) => {
  let raw;
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { present: false };
    return { present: true, available: false, error: error?.message || 'File is unreadable' };
  }
  try {
    if (filename === PLACEMENT_INTENTS_FILENAME) {
      const intents = parsePlacementIntentsDocument(raw, filePath);
      return { present: true, available: true, raw, parsed: intents };
    }
    const parsed = JSON.parse(raw);
    if (filename === 'fill-ledger.json') {
      if (!Array.isArray(parsed)) {
        return { present: true, available: false, raw, error: 'fill-ledger.json is not an array' };
      }
    } else if (!isPlainObject(parsed)) {
      return { present: true, available: false, raw, error: `${filename} did not parse to an object` };
    }
    if (filename === 'manual-trades.json' && parsed.trades != null && !Array.isArray(parsed.trades)) {
      return { present: true, available: false, raw, error: 'manual-trades.json has a non-array trades container' };
    }
    return { present: true, available: true, raw, parsed };
  } catch (error) {
    return { present: true, available: false, raw, error: error?.message || 'Invalid JSON' };
  }
};

/**
 * Summarize a fund's accounting files (either live or snapshot side).
 * @param {Map<string, Awaited<ReturnType<typeof readAccountingFileSafeAsync>>>} filesByName
 */
const summarizeAccountingSide = (filesByName) => {
  /** @type {Array<{filename: string, error: string}>} */
  const unavailableFiles = [];
  for (const [filename, entry] of filesByName.entries()) {
    if (entry.present && entry.available === false) {
      unavailableFiles.push({ filename, error: entry.error });
    }
  }

  const ledger = filesByName.get('fill-ledger.json');
  /** @type {number | null} */
  let fillCount = 0;
  /** @type {number | null} */
  let newestFillAt = null;
  /** @type {Set<string> | null} */
  let tradeIds = new Set();
  if (ledger?.present) {
    if (!ledger.available) {
      fillCount = null;
      newestFillAt = null;
      tradeIds = null;
    } else {
      fillCount = ledger.parsed.length;
      for (const fill of ledger.parsed) {
        if (fill && typeof fill.tradeId === 'string' && fill.tradeId) {
          tradeIds.add(fill.tradeId);
        }
        const ts = Number(fill?.timestamp);
        if (Number.isFinite(ts) && (newestFillAt === null || ts > newestFillAt)) {
          newestFillAt = ts;
        }
      }
    }
  }

  const regimeFile = filesByName.get('regime-state.json');
  const dryRunFile = filesByName.get('dry-run-state.json');
  /** @type {string | null} */
  let regimeMode = null;
  let regimeAvailable = true;
  if (regimeFile?.present) {
    if (!regimeFile.available) {
      regimeAvailable = false;
    } else if (typeof regimeFile.parsed?.regime?.mode === 'string') {
      regimeMode = regimeFile.parsed.regime.mode;
    }
  } else if (dryRunFile?.present) {
    if (!dryRunFile.available) {
      regimeAvailable = false;
    } else if (typeof dryRunFile.parsed?.regime?.mode === 'string') {
      regimeMode = dryRunFile.parsed.regime.mode;
    }
  }

  const manualFile = filesByName.get('manual-trades.json');
  /** @type {number | null} */
  let manualTradeCount = 0;
  /** @type {number | null} */
  let manualTradeActiveCount = 0;
  if (manualFile?.present) {
    if (!manualFile.available) {
      manualTradeCount = null;
      manualTradeActiveCount = null;
    } else {
      const trades = Array.isArray(manualFile.parsed?.trades) ? manualFile.parsed.trades : [];
      manualTradeCount = trades.length;
      manualTradeActiveCount = trades.filter(
        (trade) => trade && typeof trade === 'object' && trade.status !== 'completed' && trade.status !== 'dismissed',
      ).length;
    }
  }

  const intentsFile = filesByName.get(PLACEMENT_INTENTS_FILENAME);
  /** @type {number | null} */
  let placementIntentCount = 0;
  /** @type {Array<any> | null} */
  let placementIntentRows = [];
  if (intentsFile?.present) {
    if (!intentsFile.available) {
      placementIntentCount = null;
      placementIntentRows = null;
    } else {
      placementIntentRows = intentsFile.parsed;
      placementIntentCount = intentsFile.parsed.length;
    }
  }

  return {
    summary: {
      fillCount,
      newestFillAt,
      regimeMode,
      regimeAvailable,
      manualTradeCount,
      manualTradeActiveCount,
      placementIntentCount,
      unavailableFiles,
    },
    tradeIds,
    placementIntentRows,
  };
};

/**
 * Parse an unclassified snapshot file (such as dry-run-state.json) from already
 * read raw text into the same shape returned by `readAccountingFileSafeAsync`.
 * @param {string} raw
 * @param {string} filename
 * @returns {{present: true, available: false, error: string, raw: string} | {present: true, available: true, raw: string, parsed: any}}
 */
const parseUnclassifiedSnapshotPayload = (raw, filename) => {
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return { present: true, available: false, raw, error: `${filename} did not parse to an object` };
    }
    return { present: true, available: true, raw, parsed };
  } catch (error) {
    return { present: true, available: false, raw, error: error?.message || 'Invalid JSON' };
  }
};

/**
 * Strictly read-only pre-restore inspection of a per-fund snapshot compared
 * against the live fund files on disk. Never stops engines, acquires the backup
 * mutation lock, or writes to disk.
 * @param {string} snapshotId
 * @param {string} exchange
 * @param {string} pair
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}}} [options]
 */
const inspectFundStateSnapshotDiffAsync = async (snapshotId, exchange, pair, { paths: pathOverrides } = {}) => {
  if (!isSafeFundStateSegment(snapshotId) || !isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair)) {
    return { success: false, code: 'invalid-fund', error: 'Invalid fund-state snapshot or fund identity' };
  }
  const paths = resolvePaths(pathOverrides);
  const snapshotDir = path.join(paths.fundStateBackupsDir, snapshotId);
  const inspectedAt = new Date().toISOString();
  try {
    const stat = await fs.promises.lstat(snapshotDir);
    if (!stat.isDirectory()) {
      await recordInvalidSnapshotEvidenceAsync(snapshotDir, 'Fund-state snapshot is invalid', inspectedAt);
      return {
        success: true,
        snapshotId,
        exchange,
        pair,
        createdAt: null,
        inspectedAt,
        restorable: false,
        blocked: { code: 'snapshot-invalid', error: 'Fund-state snapshot is invalid' },
        snapshotVerificationStatus: /** @type {const} */ ('invalid'),
        placementIntentsCaptured: null,
        warnings: [],
        live: null,
        snapshot: null,
        diff: null,
        files: [],
      };
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      snapshotListingCache.delete(snapshotDir);
      manifestSnapshotListingCache.delete(snapshotDir);
      clearInvalidSnapshotEvidence(snapshotDir);
      return { success: false, code: 'snapshot-not-found', error: 'Fund-state snapshot not found' };
    }
    return { success: false, code: 'snapshot-unreadable', error: error.message };
  }

  const resolved = await resolveFundStateSnapshotAsync(snapshotId, exchange, pair, paths, { collectPayloads: true });
  if (resolved.ok === false) {
    return {
      success: true,
      snapshotId,
      exchange,
      pair,
      createdAt: null,
      inspectedAt,
      restorable: false,
      blocked: { code: 'snapshot-invalid', error: resolved.error },
      snapshotVerificationStatus: /** @type {const} */ ('invalid'),
      placementIntentsCaptured: null,
      warnings: [],
      live: null,
      snapshot: null,
      diff: null,
      files: [],
    };
  }

  /** @type {{code: string, error: string} | null} */
  let blocked = null;
  /** @type {string[]} */
  const warnings = [];
  const preconditions = await checkResolvedRestorePreconditionsAsync(resolved, exchange, pair, paths.dataDir, false);
  if (preconditions.ok === false) {
    if (preconditions.code === 'placement-intents-not-captured') {
      warnings.push(preconditions.error);
    } else {
      blocked = { code: preconditions.code || 'precondition-failed', error: preconditions.error };
    }
  }

  const targetPayloads = resolved.targetPayloads ?? new Map();
  const liveFundDir = path.join(paths.dataDir, exchange, pair);

  /** @type {Map<string, Awaited<ReturnType<typeof readAccountingFileSafeAsync>>>} */
  const snapshotFiles = new Map();
  /** @type {Map<string, Awaited<ReturnType<typeof readAccountingFileSafeAsync>>>} */
  const liveFiles = new Map();

  for (const filename of FUND_STATE_CAPTURED_FILENAMES) {
    const payload = targetPayloads.get(filename);
    if (!payload) {
      snapshotFiles.set(filename, { present: false });
    } else if (payload.parsed !== undefined) {
      snapshotFiles.set(filename, { present: true, available: true, raw: payload.raw, parsed: payload.parsed });
    } else {
      snapshotFiles.set(filename, parseUnclassifiedSnapshotPayload(payload.raw, filename));
    }
  }

  await Promise.all(FUND_STATE_CAPTURED_FILENAMES.map(async (filename) => {
    liveFiles.set(filename, await readAccountingFileSafeAsync(path.join(liveFundDir, filename), filename));
  }));

  const snapStats = summarizeAccountingSide(snapshotFiles);
  const liveStats = summarizeAccountingSide(liveFiles);

  /** @type {number | null} */
  let fillsRolledBack = null;
  /** @type {number | null} */
  let fillsRestored = null;
  if (liveStats.tradeIds !== null && snapStats.tradeIds !== null) {
    let rolledBack = 0;
    for (const id of liveStats.tradeIds) {
      if (!snapStats.tradeIds.has(id)) rolledBack++;
    }
    let restored = 0;
    for (const id of snapStats.tradeIds) {
      if (!liveStats.tradeIds.has(id)) restored++;
    }
    fillsRolledBack = rolledBack;
    fillsRestored = restored;
  }

  /** @type {number | null} */
  let placementIntentsAfterMerge = null;
  if (liveStats.placementIntentRows !== null && snapStats.placementIntentRows !== null) {
    const liveIds = new Set(liveStats.placementIntentRows.map((row) => row?.id));
    const addedFromSnapshot = snapStats.placementIntentRows.filter((row) => !liveIds.has(row?.id));
    placementIntentsAfterMerge = liveStats.placementIntentRows.length + addedFromSnapshot.length;
  }

  /** @type {Array<{filename: string, action: 'replace' | 'remove' | 'add' | 'unchanged', mergeUnion?: boolean, liveAvailable?: boolean, liveError?: string}>} */
  const files = [];
  for (const filename of FUND_STATE_SNAPSHOT_FILENAMES) {
    const snapEntry = snapshotFiles.get(filename);
    const liveEntry = liveFiles.get(filename);
    const inSnap = Boolean(snapEntry?.present);
    const inLive = Boolean(liveEntry?.present);
    if (!inSnap && !inLive) continue;
    /** @type {'replace' | 'remove' | 'add' | 'unchanged'} */
    let action;
    if (inSnap && inLive) {
      action = snapEntry?.present && snapEntry.available && liveEntry?.present && liveEntry.available && snapEntry.raw === liveEntry.raw
        ? 'unchanged'
        : 'replace';
    } else if (inSnap) {
      action = 'add';
    } else {
      action = 'remove';
    }
    const item = { filename, action };
    if (liveEntry?.present && liveEntry.available === false) {
      files.push({ ...item, liveAvailable: false, liveError: liveEntry.error });
    } else {
      files.push(item);
    }
  }

  const snapIntents = snapshotFiles.get(PLACEMENT_INTENTS_FILENAME);
  const liveIntents = liveFiles.get(PLACEMENT_INTENTS_FILENAME);
  if (snapIntents?.present || liveIntents?.present) {
    if (snapIntents?.present) {
      /** @type {'replace' | 'add' | 'unchanged'} */
      let action = 'replace';
      if (!liveIntents?.present) {
        action = 'add';
      } else if (liveIntents.available && snapIntents.available) {
        const liveIds = new Set(liveIntents.parsed.map((row) => row?.id));
        const hasNewFromSnapshot = snapIntents.parsed.some((row) => !liveIds.has(row?.id));
        action = hasNewFromSnapshot ? 'replace' : 'unchanged';
      }
      if (blocked === null && liveIntents?.present && liveIntents.available === false) {
        // mergePlacementIntentsForRestoreAsync refuses during staging when the
        // destination placement-intents document cannot be read/parsed so
        // unresolved order blockers are never dropped.
        blocked = {
          code: 'placement-intents-unreadable',
          error: `Live ${PLACEMENT_INTENTS_FILENAME} for ${exchange}/${pair} cannot be parsed (${liveIntents.error}). Restore must merge snapshot intents with the live file to avoid dropping unresolved order blockers; repair or inspect the live file before restoring.`,
        };
      }
      files.push({
        filename: PLACEMENT_INTENTS_FILENAME,
        action,
        mergeUnion: true,
        ...(liveIntents?.present && liveIntents.available === false ? { liveAvailable: false, liveError: liveIntents.error } : {}),
      });
    } else if (liveIntents?.present) {
      // Snapshot does not carry placement-intents.json; live intents are kept safe.
      files.push({
        filename: PLACEMENT_INTENTS_FILENAME,
        action: 'unchanged',
        mergeUnion: false,
        ...(liveIntents.available === false ? { liveAvailable: false, liveError: liveIntents.error } : {}),
      });
    }
  }

  /** @type {'manifest-only' | 'invalid'} */
  let snapshotVerificationStatus = 'manifest-only';
  if (invalidSnapshotEvidence.has(snapshotDir)) {
    try {
      const baseKey = await snapshotBaseKeyAsync(snapshotDir);
      if (getActiveInvalidSnapshotDetail(snapshotDir, baseKey)) {
        snapshotVerificationStatus = 'invalid';
      }
    } catch (_error) {
      // Snapshot disappeared or became unreadable after resolution.
    }
  }

  return {
    success: true,
    snapshotId,
    exchange,
    pair,
    createdAt: resolved.manifest.createdAt,
    inspectedAt,
    restorable: blocked === null,
    blocked,
    snapshotVerificationStatus,
    placementIntentsCaptured: resolved.manifest.placementIntentsCaptured === true,
    warnings,
    live: liveStats.summary,
    snapshot: snapStats.summary,
    diff: {
      totalFillsDelta: liveStats.summary.fillCount !== null && snapStats.summary.fillCount !== null
        ? snapStats.summary.fillCount - liveStats.summary.fillCount
        : null,
      fillsRolledBack,
      fillsRestored,
      newestFillAtLive: liveStats.summary.newestFillAt,
      newestFillAtSnapshot: snapStats.summary.newestFillAt,
      regimeModeChanged: liveStats.summary.regimeAvailable && snapStats.summary.regimeAvailable
        ? liveStats.summary.regimeMode !== snapStats.summary.regimeMode
        : null,
      manualTradeDelta: liveStats.summary.manualTradeCount !== null && snapStats.summary.manualTradeCount !== null
        ? snapStats.summary.manualTradeCount - liveStats.summary.manualTradeCount
        : null,
      placementIntentsAfterMerge,
    },
    files,
  };
};

module.exports = {
  isSafeFundStateSegment,
  planAbsentFundStateAsync,
  planStoppedFunds,
  restoredArchiveFunds,
  fundsWithPendingDcaImportAsync,
  pendingDcaImportRefusal,
  dcaImportJournalPaths,
  archivedDcaImportRefusal,
  checkPersistedPayloadsAsync,
  listFundStateBackupsAsync,
  getNewestFundStateBackupTimeAsync,
  pruneFundStateBackupsAsync,
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  checkFundStateRestorePreconditionsAsync,
  inspectFundStateSnapshotDiffAsync,
  stageMergedPlacementIntentsAsync,
  restoreFundStateBackupAsync,
  finalizeFundStateRestoreAsync,
};
