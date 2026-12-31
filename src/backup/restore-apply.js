// @ts-check
/**
 * Transactional Restore Application
 *
 * Applying a backup archive replaces live accounting files (fill ledgers,
 * regime/position state, config). Copying them one by one straight over their
 * destinations has two failure modes that both destroy a coherent recovery
 * point (issue #431):
 *
 *  - A mid-way error (ENOSPC, EACCES) leaves earlier files on the archive's
 *    generation and later files on the current one, with no way back.
 *  - A process death during an overwrite leaves a truncated destination, and
 *    nothing on disk tells the next start that the data is a mixed generation.
 *
 * This module applies a staged file set as a single recoverable transaction:
 *
 *  1. Validate the WHOLE staged set (readable regular files, writable
 *     destination directories) before touching anything.
 *  2. Copy every destination that will be replaced into an originals directory
 *     and record it — plus every "this file did not exist" entry and every
 *     directory we create — in a durably-fsynced journal.
 *  3. Replace each destination with same-directory temp file + `rename`, which
 *     is atomic: a reader sees the old bytes or the new bytes, never a
 *     truncated file.
 *  4. Mark the journal committed only once every destination succeeded, then
 *     drop the originals and the journal.
 *
 * Any failure in step 3 rolls every destination back to its pre-restore bytes
 * and removes files the attempt created. If the rollback itself fails, the
 * journal and originals are RETAINED and an incomplete-recovery status is
 * returned so the operator can retry instead of guessing.
 *
 * `recoverIncompleteRestore` is the restart half: the gateway and every engine
 * process run it before they load persisted state, so a crash between file
 * replacements finishes its rollback (or blocks startup) rather than letting
 * trading resume on a half-restored ledger.
 */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { Worker } = require('node:worker_threads');
const { acquireLock, acquireLockAsync } = require('../storage/file-lock');
const { DATA_DIR } = require('../config/paths');
const { fsyncDir } = require('../storage/fsync-dir');
const { atomicWriteSync, fsyncFile } = require('../storage/durable-write');
const { EXIT_STARTUP_REFUSED } = require('../config/layout-preflight');

/** Durable marker + rollback plan. Lives in the data dir so any process finds it. */
const JOURNAL_FILENAME = '.restore-journal.json';

/** Journal envelope version — recovery refuses anything it does not understand. */
const JOURNAL_VERSION = 2;

/** Pre-restore copies of every destination the attempt replaces. */
const ORIGINALS_PREFIX = '.restore-originals-';

/** Archive extraction staging directory. */
const STAGE_PREFIX = '.restore-temp-';

/** Immutable, per-contender identities; never archive or restore these files. */
const OWNER_PREFIX = '.restore-owner-';
/**
 * Markers the removed offline restore's writer fence left in a data directory
 * (#2726). Nothing creates them now, but existing installs still hold some, so
 * backups keep leaving them out and restores keep leaving them in place.
 */
const LEGACY_WRITER_FENCE_PREFIX = '.maintenance-fence-';
const RESTORE_BOOKKEEPING_PREFIXES = [OWNER_PREFIX, STAGE_PREFIX, ORIGINALS_PREFIX, LEGACY_WRITER_FENCE_PREFIX];
const RESTORE_TMP_SUFFIX = '.restore-tmp';

/** Restore transaction files belong to the live destination, never the staged set. */
const isRestoreBookkeeping = (name, isRoot) => name.endsWith(RESTORE_TMP_SUFFIX)
  || (isRoot && (name === JOURNAL_FILENAME || RESTORE_BOOKKEEPING_PREFIXES.some((prefix) => name.startsWith(prefix))));

const OWNER_DIR = `${OWNER_PREFIX}lock`;
const OWNER_WAIT_MS = 5_000;
const OWNER_POLL_MS = 25;

/** A staging directory younger than this may still be extracting in another process. */
const ORPHAN_STAGE_MIN_AGE_MS = 10 * 60_000;

/** Journal lifecycle. Anything but `committed` means data/ may be mixed-generation. */
const STATUS = {
  APPLYING: 'applying',
  ROLLING_BACK: 'rolling-back',
  COMMITTED: 'committed',
  INCOMPLETE: 'incomplete',
};

/** A committed restore whose journal could not be removed. Data is coherent; the journal still blocks engine mutations. */
const COMMITTED_JOURNAL_RETIRE_FAILED = 'restore-journal-retire-failed';

/** @type {{info: Function, warn: Function, error: Function}} */
const NOOP_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * Outcome of `attempt`. Each arm declares the other arm's field as absent so a
 * caller can read `error` (or `value`) before narrowing on `ok`, which
 * non-strict checking cannot do through a truthiness test.
 * @typedef {{ok: true, value: any, error?: undefined} | {ok: false, value?: undefined, error: Error}} AttemptResult
 */

/**
 * Outcome of `writeJournal`: the journal as written, or the failure.
 * @typedef {{ok: true, journal: Object, error?: undefined} | {ok: false, journal?: undefined, error: Error}} JournalWriteResult
 */

/**
 * Outcome of `withRestoreOwnership`: the operation's value, or why ownership
 * or the operation failed.
 * @typedef {{ok: true, value: any, error?: undefined} | {ok: false, value?: undefined, error: string}} OwnedResult
 */

/**
 * Run a filesystem operation and hand back the failure instead of throwing.
 * The whole module is fault-injection plumbing, so every step needs this; it is
 * the one try/catch here rather than one per call site.
 * @param {() => any} fn - Operation to run
 * @returns {AttemptResult} Outcome
 */
const attempt = (fn) => {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
};

/**
 * Async counterpart of `attempt`.
 * @param {() => any} fn - Sync or async operation to run
 * @returns {Promise<AttemptResult>} Outcome
 */
const attemptAsync = async (fn) => {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error };
  }
};

/**
 * Restore ownership uses the shared owner-directory lock (src/storage/file-lock.js):
 * ESRCH is the only proof of death, and live or reused PIDs never expire with
 * time. Candidates use the restore bookkeeping prefix so archives skip them.
 */
const restoreOwnershipOptions = (dataDir, waitMs) => ({
  waitMs,
  pollMs: OWNER_POLL_MS,
  now: () => performance.now(),
  candidatePrefix: path.join(dataDir, OWNER_PREFIX),
  invalidOwner: () => new Error('Unrecognized restore ownership identity'),
});

/**
 * @param {string} dataDir
 * @param {number} waitMs
 * @returns {{ok: true, release: () => void, error?: undefined} | {ok: false, release?: undefined, error: string}}
 */
const acquireRestoreOwnership = (dataDir, waitMs) => {
  const acquired = attempt(() => acquireLock(path.join(dataDir, OWNER_DIR), restoreOwnershipOptions(dataDir, waitMs)));
  if (!acquired.ok) return { ok: false, error: acquired.error.message };
  if (!acquired.value) return { ok: false, error: `Restore ownership is busy after ${waitMs}ms; retry after the current owner exits` };
  return { ok: true, release: acquired.value };
};

/**
 * Async counterpart of `acquireRestoreOwnership` that waits via `acquireLockAsync`
 * without blocking the Node.js event loop.
 * @param {string} dataDir
 * @param {number} waitMs
 * @returns {Promise<{ok: true, release: () => void, error?: undefined} | {ok: false, release?: undefined, error: string}>}
 */
const acquireRestoreOwnershipAsync = async (dataDir, waitMs) => {
  try {
    const release = await acquireLockAsync(path.join(dataDir, OWNER_DIR), restoreOwnershipOptions(dataDir, waitMs));
    if (!release) return { ok: false, error: `Restore ownership is busy after ${waitMs}ms; retry after the current owner exits` };
    return { ok: true, release };
  } catch (error) {
    return { ok: false, error: error.message };
  }
};

/**
 * Never let a release error hide a result that must keep writers stopped.
 * @param {string} dataDir
 * @param {number} waitMs
 * @param {() => unknown} operation
 * @returns {OwnedResult}
 */
const withRestoreOwnership = (dataDir, waitMs, operation) => {
  const owner = acquireRestoreOwnership(dataDir, waitMs);
  if (owner.ok === false) return owner;
  const result = attempt(operation);
  const released = attempt(owner.release);
  if (!released.ok) return { ok: false, error: `Could not release restore ownership: ${released.error.message}` };
  if (!result.ok) return { ok: false, error: `Restore operation could not establish coherent state: ${result.error.message}` };
  return result;
};

/**
 * Async counterpart of `withRestoreOwnership`.
 * @param {string} dataDir
 * @param {number} waitMs
 * @param {() => unknown} operation
 * @returns {Promise<OwnedResult>}
 */
const withRestoreOwnershipAsync = async (dataDir, waitMs, operation) => {
  const owner = await acquireRestoreOwnershipAsync(dataDir, waitMs);
  if (owner.ok === false) return owner;
  const result = await attemptAsync(operation);
  const released = attempt(owner.release);
  if (!released.ok) return { ok: false, error: `Could not release restore ownership: ${released.error.message}` };
  if (!result.ok) return { ok: false, error: `Restore operation could not establish coherent state: ${result.error.message}` };
  return result;
};

/**
 * Deterministic sibling temp path for staging a replacement of `dest`. The name
 * is predictable (no pid/timestamp) so a temp file orphaned by a process death
 * can be found and removed by rollback before the next attempt. A
 * restore is serialized by cross-process ownership and the maintenance lock,
 * so two live writers never share a name.
 * @param {string} dest - Destination file
 * @returns {string} Temp file path next to `dest`
 */
const restoreTmpPath = (dest) => path.join(path.dirname(dest), `.${path.basename(dest)}${RESTORE_TMP_SUFFIX}`);

/**
 * Copy `src` over `dest` without ever leaving `dest` partially written: the
 * bytes land in a sibling temp file on the SAME filesystem, are flushed, and
 * then replace the destination with a single atomic rename.
 *
 * An existing destination's permission mode is preserved across the replace —
 * tmp+rename creates a new inode, so without this an operator who tightened a
 * file to 0600 would silently get it widened.
 * @param {string} src - Source file
 * @param {string} dest - Destination file
 * @param {boolean} [preserveMode] - Preserve destination mode, or restore source mode during rollback
 * @returns {void}
 */
const replaceFileAtomic = (src, dest, preserveMode = true) => {
  atomicWriteSync(dest, fs.readFileSync(src), {
    preserveMode,
    mode: fs.statSync(src).mode & 0o777,
    temporaryPath: restoreTmpPath(dest),
  });
  if (!preserveMode) {
    fs.chmodSync(dest, fs.statSync(src).mode & 0o777);
    fsyncFile(dest);
  }
};

/**
 * Walk a staged extraction directory and return every file it would apply,
 * as paths relative to the staging root, plus the directories that would have
 * to be created under the destination.
 *
 * @param {Object} params
 * @param {string} params.stageDir - Extraction root
 * @param {string} params.dataDir - Destination root
 * @param {(name: string, isRoot: boolean, rel: string) => boolean} [params.skip] - Entry filter (name, at-stage-root, path relative to stage root)
 * @returns {{files: string[], dirs: string[]}} Relative file and directory paths
 */
const collectStagedSet = ({ stageDir, dataDir, skip = () => false }) => {
  const files = [];
  const dirs = [];

  const walk = (relDir) => {
    const entries = fs.readdirSync(path.join(stageDir, relDir), { withFileTypes: true });
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : path.join(relDir, entry.name);
      if (skip(entry.name, relDir === '', rel)) continue;
      if (entry.isDirectory()) {
        if (!fs.existsSync(path.join(dataDir, rel))) dirs.push(rel);
        walk(rel);
      } else {
        files.push(rel);
      }
    }
  };

  walk('');
  return { files, dirs };
};

/**
 * Reject the whole staged set before a single destination is touched: a source
 * that is not a readable regular file (a symlink smuggled into the archive, an
 * unreadable extraction) would otherwise be discovered halfway through the
 * application, with earlier destinations already replaced.
 *
 * @param {Object} params
 * @param {string} params.stageDir - Extraction root
 * @param {string} params.dataDir - Destination root
 * @param {string[]} params.files - Relative staged file paths
 * @returns {{ok: true} | {ok: false, error: string}} Validation outcome
 */
const validateStagedSet = ({ stageDir, dataDir, files }) => {
  for (const rel of files) {
    const src = path.join(stageDir, rel);
    const stat = attempt(() => fs.lstatSync(src));
    if (!stat.ok) return { ok: false, error: `Staged file ${rel} is not readable: ${stat.error.message}` };
    if (!stat.value.isFile()) return { ok: false, error: `Staged entry ${rel} is not a regular file — refusing to apply the archive` };
    const readable = attempt(() => fs.accessSync(src, fs.constants.R_OK));
    if (!readable.ok) return { ok: false, error: `Staged file ${rel} is not readable: ${readable.error.message}` };

    // The destination's parent must be writable NOW, not at rename time.
    const destDir = path.dirname(path.join(dataDir, rel));
    const existing = attempt(() => fs.statSync(destDir));
    if (existing.ok) {
      const writable = attempt(() => fs.accessSync(destDir, fs.constants.W_OK));
      if (!writable.ok) return { ok: false, error: `Destination directory for ${rel} is not writable: ${writable.error.message}` };
    }
  }
  return { ok: true };
};

/**
 * Add explicit absence operations to the staged replacements. No operation may
 * escape the data root, overlap a staged file, or traverse a destination symlink.
 * Removals are journalled with their originals so rollback can restore them.
 */
const planOperations = ({ dataDir, files, dirs, absent = [] }) => {
  const operations = files.map((dest) => ({ dest, operation: 'replace' }));
  const seen = new Set(files);
  for (const entry of absent) {
    const { dest, operation } = entry;
    if (typeof dest !== 'string' || path.isAbsolute(dest) || path.normalize(dest) !== dest
      || dest.split(path.sep).some((part) => !part || part === '.' || part === '..')
      || seen.has(dest) || operation !== 'remove') {
      throw new Error('Invalid or conflicting restore absence operation');
    }
    seen.add(dest);
    operations.push({ dest, operation });
  }
  const createdDirs = new Set(dirs);
  for (const entry of operations) {
    const parts = entry.dest.split(path.sep);
    for (let i = 1; i <= parts.length; i++) {
      const rel = parts.slice(0, i).join(path.sep);
      const target = path.join(dataDir, rel);
      let stat;
      try { stat = fs.lstatSync(target); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const isParent = i < parts.length;
      if (stat && (stat.isSymbolicLink() || (isParent ? !stat.isDirectory() : !stat.isFile()))) {
        throw new Error(`Restore destination ${rel} is not a regular ${isParent ? 'directory' : 'file'}`);
      }
      if (stat && isParent) fs.accessSync(target, fs.constants.W_OK);
      if (!stat && isParent && entry.operation !== 'remove') createdDirs.add(rel);
    }
  }
  return { operations, dirs: [...createdDirs].sort((a, b) => a.length - b.length) };
};

/**
 * Read and validate the journal, if one is present.
 * @param {string} dataDir - Data directory
 * @returns {{present: false, ok?: undefined, journal?: undefined, error?: undefined} | {present: true, ok: true, journal: Object, error?: undefined} | {present: true, ok: false, journal?: undefined, error: string}} Journal state
 */
const readJournal = (dataDir) => {
  const file = path.join(dataDir, JOURNAL_FILENAME);
  if (!fs.existsSync(file)) return { present: false };
  const parsed = attempt(() => JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!parsed.ok) return { present: true, ok: false, error: `${JOURNAL_FILENAME} is unreadable or not valid JSON: ${parsed.error.message}` };
  const journal = parsed.value;
  if (!journal || typeof journal !== 'object' || Array.isArray(journal) || !Array.isArray(journal.entries)) {
    return { present: true, ok: false, error: `${JOURNAL_FILENAME} is malformed (no entry list)` };
  }
  if (![1, JOURNAL_VERSION].includes(journal.journalVersion)) {
    return { present: true, ok: false, error: `${JOURNAL_FILENAME} version ${JSON.stringify(journal.journalVersion)} is not supported by this build (expected ${JOURNAL_VERSION})` };
  }
  return { present: true, ok: true, journal };
};

/**
 * Full archives have a basename. Fund restores name snapshot/exchange/pair.
 * Confirm every rollback destination belongs to that same fund before letting
 * another exchange continue. Unrecognized journals keep the global gate.
 */
const isOtherExchangeFundRestore = (journal, exchange) => {
  if (!exchange || typeof journal.filename !== 'string') return false;
  const parts = journal.filename.split('/');
  if (parts.length !== 3 || !parts.every((part) => /^[a-z0-9._-]+$/i.test(part) && part !== '.' && part !== '..')) return false;
  const [, owner, pair] = parts;
  if (owner.toLowerCase() === exchange.toLowerCase()) return false;
  // Recovery also removes the staging and originals directories after rollback.
  const artifactInRoot = (dir, prefix) => typeof dir === 'string' && path.basename(dir) === dir && dir.startsWith(prefix);
  if (!artifactInRoot(journal.stageDir, STAGE_PREFIX) || !artifactInRoot(journal.originalsDir, ORIGINALS_PREFIX)) return false;
  const fundDir = path.join(owner, pair);
  return journal.entries.length > 0 && journal.entries.every((entry) =>
    typeof entry?.dest === 'string' && path.dirname(entry.dest) === fundDir
    && !['.', '..'].includes(path.basename(entry.dest)))
    && Array.isArray(journal.createdDirs) && journal.createdDirs.every((dir) => dir === owner || dir === fundDir);
};

/** An unreadable journal or one without a proven foreign scope blocks writes. */
const hasRestoreForExchange = (dataDir, exchange) => {
  const read = readJournal(dataDir);
  return read.present && !(read.ok === true && isOtherExchangeFundRestore(read.journal, exchange));
};

/**
 * Persist the journal at the given status, flushed before the caller acts on it.
 * @param {string} dataDir - Data directory
 * @param {Object} journal - Journal object
 * @param {string} status - One of STATUS
 * @returns {JournalWriteResult} Write outcome
 */
const writeJournal = (dataDir, journal, status) => {
  const next = { ...journal, status, updatedAt: new Date().toISOString() };
  const written = attempt(() => atomicWriteSync(path.join(dataDir, JOURNAL_FILENAME), JSON.stringify(next, null, 2)));
  return written.ok ? { ok: true, journal: next } : { ok: false, error: written.error };
};

/**
 * Delete the journal and every artifact it references. Called once the
 * transaction has reached a safe state (committed, or fully rolled back) —
 * never while destinations may still be mixed-generation.
 * @param {string} dataDir - Data directory
 * @param {Object} journal - Journal object
 * The journal must be durably absent BEFORE any original is deleted. Otherwise
 * a crash during cleanup can leave a rollback marker with missing originals.
 * @returns {AttemptResult} Journal retirement outcome
 */
const cleanupArtifacts = (dataDir, journal) => {
  const retired = attempt(() => {
    fs.rmSync(path.join(dataDir, JOURNAL_FILENAME), { force: true });
    fsyncDir(dataDir);
  });
  if (!retired.ok) return retired;
  for (const rel of [journal.originalsDir, journal.stageDir].filter(Boolean)) {
    attempt(() => fs.rmSync(path.join(dataDir, rel), { recursive: true, force: true }));
  }
  return retired;
};

/**
 * Put every destination named by the journal back the way it was: restore the
 * saved bytes for files that existed, remove files the attempt created, and
 * drop directories the attempt created (only while empty — a directory that
 * picked up unrelated content stays).
 *
 * @param {Object} params
 * @param {string} params.dataDir - Data directory
 * @param {Object} params.journal - Journal object
 * @param {{info: Function, warn: Function, error: Function}} params.logger - Context logger
 * @returns {{ok: boolean, restored: number, removed: number, failures: string[]}} Rollback outcome
 */
const rollbackFromJournal = ({ dataDir, journal, logger }) => {
  const failures = [];
  let restored = 0;
  let removed = 0;

  for (const entry of journal.entries) {
    const dest = path.join(dataDir, entry.dest);
    // A crash between copy and rename orphans the staged temp copy.
    const cleared = attempt(() => fs.rmSync(restoreTmpPath(dest), { force: true }));
    if (!cleared.ok) failures.push(`${entry.dest}: ${cleared.error.message}`);
    if (entry.existed) {
      const original = path.join(dataDir, journal.originalsDir, entry.dest);
      if (!fs.existsSync(original)) {
        failures.push(`${entry.dest}: saved original is missing at ${journal.originalsDir}/${entry.dest}`);
        continue;
      }
      const back = attempt(() => replaceFileAtomic(original, dest, false));
      if (back.ok) restored++;
      else failures.push(`${entry.dest}: ${back.error.message}`);
      continue;
    }
    // The attempt created this file; the pre-restore state had nothing here.
    const gone = attempt(() => {
      fs.rmSync(dest, { force: true });
      if (fs.existsSync(path.dirname(dest))) fsyncDir(path.dirname(dest));
    });
    if (gone.ok) removed++;
    else failures.push(`${entry.dest}: ${gone.error.message}`);
  }

  // Deepest first, so nested creations unwind cleanly.
  for (const rel of [...(journal.createdDirs || [])].sort((a, b) => b.length - a.length)) {
    const dir = path.join(dataDir, rel);
    const removedDir = attempt(() => fs.rmdirSync(dir));
    if (removedDir.ok) {
      const synced = attempt(() => fsyncDir(path.dirname(dir)));
      if (!synced.ok) failures.push(`${rel}: ${synced.error.message}`);
    }
  }

  if (failures.length > 0) {
    logger.error(`❌ 💾 Restore rollback incomplete: ${failures.length} of ${journal.entries.length} destination(s) could not be reverted — ${failures.join('; ')}`, {
      action: 'restore-rollback', restoreId: journal.restoreId, failures: failures.length,
    });
  }
  return { ok: failures.length === 0, restored, removed, failures };
};

/**
 * Describe the artifacts an operator needs to retry a failed rollback by hand.
 * @param {Object} journal - Journal object
 * @returns {{restoreId: string, journal: string, originalsDir: string, status: string}} Artifact summary
 */
const describeArtifacts = (journal) => ({
  restoreId: journal.restoreId,
  journal: JOURNAL_FILENAME,
  originalsDir: journal.originalsDir,
  status: journal.status,
});

/**
 * Move the journal to `rolling-back`, revert, and settle it: cleaned away on
 * success, flipped to `incomplete` and RETAINED on failure. Shared verbatim by
 * the in-flight failure path and by restart recovery so the two can never drift
 * on which artifacts survive.
 *
 * The rollback marker must land before any reversion: a failed commit flush
 * may have left a `committed` marker visible. Reverting under that marker
 * would let startup treat a partial rollback as a committed restore.
 *
 * @param {Object} params
 * @param {string} params.dataDir - Data directory
 * @param {Object} params.journal - Journal object
 * @param {{info: Function, warn: Function, error: Function}} params.logger - Context logger
 * @returns {{ok: boolean, restored: number, removed: number, failures: string[], recovery?: Object}} Outcome
 */
const revertAndSettle = ({ dataDir, journal, logger }) => {
  const marked = writeJournal(dataDir, journal, STATUS.ROLLING_BACK);
  if (!marked.ok) {
    const failures = [`Could not persist rollback marker: ${marked.error.message}`];
    return { ok: false, restored: 0, removed: 0, failures, recovery: { ...describeArtifacts(journal), failures } };
  }
  const current = marked.journal;

  const rolled = rollbackFromJournal({ dataDir, journal: current, logger });
  if (rolled.ok) {
    const cleaned = cleanupArtifacts(dataDir, current);
    if (cleaned.ok) return rolled;
    rolled.ok = false;
    rolled.failures.push(`Could not retire rollback journal: ${cleaned.error.message}`);
  }

  const incomplete = writeJournal(dataDir, current, STATUS.INCOMPLETE);
  const retained = incomplete.ok ? incomplete.journal : { ...current, status: STATUS.INCOMPLETE };
  return { ...rolled, recovery: { ...describeArtifacts(retained), failures: rolled.failures } };
};

/**
 * Apply an extracted archive to the data directory as one recoverable
 * transaction. See the module header for the full contract.
 *
 * @param {Object} params
 * @param {string} params.dataDir - Destination root
 * @param {string} params.stageDir - Extraction root (absolute, inside dataDir)
 * @param {string} [params.filename] - Archive filename, for journal/log context
 * @param {(name: string, isRoot: boolean, rel: string) => boolean} [params.skip] - Staged-entry filter (name, at-stage-root, path relative to stage root)
 * @param {Array<{dest: string, operation: string}>} [params.absent] - Authoritative missing state operations
 * @param {{info: Function, warn: Function, error: Function}} [params.logger] - Context logger
 * @returns {{success: true, filesRestored: number, warnings?: string[]} |
 *   {success: false, code: string, error: string, rolledBack: boolean, recovery?: Object}} Application outcome.
 *   `warnings` is set when the restore committed but its journal could not be
 *   removed; nothing was rolled back in that case.
 *   `rolledBack: true` is the caller's guarantee that the data directory is at
 *   its pre-restore state — whether the attempt was refused before the first
 *   write or reverted after one. `false` means coherence cannot be established
 *   (including unavailable ownership); callers must keep writers stopped.
 *   When a journal could be read, `recovery` names the artifacts a retry needs.
 */
const applyStagedFilesOwned = ({ dataDir, stageDir, filename = 'archive', skip, absent = [], logger = NOOP_LOGGER }) => {
  // Ownership must be acquired BEFORE inspecting the journal or destinations.
  const read = readJournal(dataDir);
  if (read.present) {
    return { success: false, code: 'restore-recovery-pending', rolledBack: false,
      error: read.ok ? 'An earlier restore journal must be recovered before applying another archive.' : read.error,
      ...(read.ok ? { recovery: describeArtifacts(read.journal) } : {}),
    };
  }
  const startedAt = Date.now();
  // Nothing is journalled yet, so a walk that throws must be reported as a
  // refusal (rolledBack: true) — the caller then disposes of the staging tree.
  let staged;
  try {
    staged = collectStagedSet({ stageDir, dataDir, skip: (name, isRoot, rel) =>
      isRestoreBookkeeping(name, isRoot) || Boolean(skip?.(name, isRoot, rel)) });
  } catch (error) {
    logger.error(`❌ 💾 Restore refused before any write: could not read the staged set: ${error.message}`, { action: 'restore-apply', filename, error: error.message });
    return { success: false, code: 'staged-set-unreadable', error: `Could not read the extracted archive: ${error.message}. No files were changed.`, rolledBack: true };
  }
  const { files } = staged;
  let operations;
  let dirs;
  let valid;
  try {
    valid = validateStagedSet({ stageDir, dataDir, files });
    if (valid.ok) ({ operations, dirs } = planOperations({ dataDir, files, dirs: staged.dirs, absent }));
  } catch (error) {
    valid = { ok: false, error: `Could not validate the extracted archive: ${error.message}. No files were changed.` };
  }
  if (!valid.ok) {
    logger.error(`❌ 💾 Restore refused before any write: ${valid.error}`, { action: 'restore-apply', filename, error: valid.error });
    return { success: false, code: 'staged-set-invalid', error: valid.error, rolledBack: true };
  }

  const restoreId = `${Date.now()}-${process.pid}`;
  const originalsDir = `${ORIGINALS_PREFIX}${restoreId}`;
  const originalsPath = path.join(dataDir, originalsDir);

  // ---- Save every destination we are about to replace -------------------
  const entries = [];
  const saved = attempt(() => {
    fs.mkdirSync(originalsPath, { recursive: true, mode: 0o700 });
    const snapshotDirs = new Set([originalsPath]);
    for (const { dest: rel, operation } of operations) {
      const dest = path.join(dataDir, rel);
      const existed = fs.existsSync(dest);
      if (existed) {
        const copyTo = path.join(originalsPath, rel);
        fs.mkdirSync(path.dirname(copyTo), { recursive: true });
        fs.copyFileSync(dest, copyTo);
        fs.chmodSync(copyTo, fs.statSync(dest).mode & 0o777);
        fsyncFile(copyTo);
        for (let dir = path.dirname(copyTo); dir !== originalsPath; dir = path.dirname(dir)) {
          snapshotDirs.add(dir);
        }
      }
      entries.push({ dest: rel, existed, operation });
    }
    // Flush the entire rollback tree, children before parents, before its
    // journal can authorize replacing even one live file.
    for (const dir of [...snapshotDirs].sort((a, b) => b.length - a.length)) fsyncDir(dir);
    fsyncDir(dataDir);
  });
  if (!saved.ok) {
    attempt(() => fs.rmSync(originalsPath, { recursive: true, force: true }));
    logger.error(`❌ 💾 Restore refused: could not snapshot destinations for rollback: ${saved.error.message}`, {
      action: 'restore-apply', filename, error: saved.error.message,
    });
    return { success: false, code: 'rollback-snapshot-failed', error: `Could not snapshot current files for rollback: ${saved.error.message}. No files were changed.`, rolledBack: true };
  }

  // ---- Durable marker, written BEFORE the first destination changes ------
  const journalPlan = {
    journalVersion: JOURNAL_VERSION,
    restoreId,
    filename,
    startedAt: new Date(startedAt).toISOString(),
    originalsDir,
    stageDir: path.relative(dataDir, stageDir),
    entries,
    createdDirs: dirs,
  };
  const journalWrite = writeJournal(dataDir, journalPlan, STATUS.APPLYING);
  if (!journalWrite.ok) {
    // The rename may have succeeded before a directory flush failed. Retire
    // that possible marker durably before disposing of its rollback copies.
    const cleaned = cleanupArtifacts(dataDir, journalPlan);
    logger.error(`❌ 💾 Restore refused: could not persist the rollback journal: ${journalWrite.error.message}`, {
      action: 'restore-apply', filename, error: journalWrite.error.message,
    });
    return {
      success: false, code: 'journal-write-failed',
      error: `Could not persist the restore rollback journal: ${journalWrite.error.message}. No destination files were changed.`,
      rolledBack: cleaned.ok,
      ...(!cleaned.ok ? { recovery: describeArtifacts({ ...journalPlan, status: STATUS.APPLYING }) } : {}),
    };
  }
  const journal = journalWrite.journal;

  logger.info(`ℹ️ 💾 Restore applying ${files.length} file(s) from ${filename} (restoreId=${restoreId}, rollback journal written)`, {
    action: 'restore-apply', filename, restoreId, files: files.length,
  });

  // ---- Apply: every destination replaced atomically ----------------------
  const applied = attempt(() => {
    for (const rel of dirs) {
      const dir = path.join(dataDir, rel);
      fs.mkdirSync(dir, { recursive: true });
      fsyncDir(path.dirname(dir));
    }
    for (const { dest: rel, operation } of operations) {
      const dest = path.join(dataDir, rel);
      if (operation === 'replace') replaceFileAtomic(path.join(stageDir, rel), dest);
      else {
        fs.rmSync(dest, { force: true });
        if (fs.existsSync(path.dirname(dest))) fsyncDir(path.dirname(dest));
      }
    }
  });

  // Success requires the durable commit marker too. A failed marker write is
  // still an uncommitted transaction and must use the same rollback path.
  const committed = applied.ok === true ? writeJournal(dataDir, journal, STATUS.COMMITTED) : applied;
  if (!committed.ok) {
    const message = committed.error.message;
    logger.error(`❌ 💾 Restore failed after ${Date.now() - startedAt}ms applying ${filename}: ${message} — rolling back ${entries.length} destination(s)`, {
      action: 'restore-apply', filename, restoreId, error: message, elapsedMs: Date.now() - startedAt,
    });
    const rolled = revertAndSettle({ dataDir, journal, logger });
    if (!rolled.ok) {
      return {
        success: false,
        code: 'restore-incomplete-recovery',
        error: `Restore failed (${message}) AND the rollback could not fully revert the data directory: ${rolled.failures.join('; ')}. Original files are retained in ${originalsDir}; startup will retry recovery.`,
        rolledBack: false,
        recovery: rolled.recovery,
      };
    }
    logger.info(`ℹ️ 💾 Restore rolled back cleanly in ${Date.now() - startedAt}ms: ${rolled.restored} file(s) reverted, ${rolled.removed} removed`, {
      action: 'restore-apply', filename, restoreId, reverted: rolled.restored, removed: rolled.removed, elapsedMs: Date.now() - startedAt,
    });
    return { success: false, code: 'restore-apply-failed', error: `${message}. All files were rolled back to their pre-restore state.`, rolledBack: true };
  }

  // ---- Commit: one durable flip, then the artifacts go ------------------
  // The restore is complete either way. A journal that survives cleanup still
  // blocks mutating engine IPC and future restores, so it must be reported.
  const cleaned = cleanupArtifacts(dataDir, committed.journal);
  if (!cleaned.ok) {
    const message = cleaned.error.message;
    logger.error(`❌ 💾 Restore of ${filename} is committed, but ${JOURNAL_FILENAME} could not be removed: ${message}. No files need rolling back.`, {
      action: 'restore-apply', filename, restoreId, error: message,
    });
    return {
      success: true,
      filesRestored: files.length,
      warnings: [`The restore itself completed, but ${JOURNAL_FILENAME} could not be removed (${message}). Trading mutations and further restores stay blocked until it is cleared: fix the filesystem error, then restart the gateway and engines; startup retries removing it. No files need rolling back.`],
    };
  }
  logger.info(`ℹ️ 💾 Restore applied and committed in ${Date.now() - startedAt}ms: ${files.length} file(s) from ${filename}`, {
    action: 'restore-apply', filename, restoreId, filesRestored: files.length, elapsedMs: Date.now() - startedAt,
  });
  return { success: true, filesRestored: files.length };
};

const DEFAULT_WORKER_SCRIPT = path.join(__dirname, 'restore-apply-worker.js');

/** @type {Set<Promise<unknown>>} */
const activeRestoreWorkers = new Set();

/** Test seam: fault-injection tests that mock `fs.*Sync` in the calling isolate can disable worker offload. */
let restoreWorkerEnabled = true;

/**
 * Enable or disable worker-thread offloading for `applyStagedFilesAsync`.
 * Intended as a test seam for main-thread `fs.*Sync` fault-injection tests.
 * @param {boolean} enabled
 * @returns {boolean} Previous value
 */
const setRestoreWorkerEnabled = (enabled) => {
  const previous = restoreWorkerEnabled;
  restoreWorkerEnabled = Boolean(enabled);
  return previous;
};

/** @returns {boolean} True while at least one restore worker thread is running */
const hasActiveRestores = () => activeRestoreWorkers.size > 0;

/** Wait for all in-flight restore worker threads to settle before shutdown. */
const waitForActiveRestores = async () => {
  while (activeRestoreWorkers.size > 0) {
    await Promise.allSettled([...activeRestoreWorkers]);
  }
};

/**
 * Pre-evaluate a non-cloneable `skip` predicate asynchronously on the main
 * thread so only a plain `string[]` crosses into the worker isolate.
 * @param {string} stageDir
 * @param {(name: string, isRoot: boolean, rel: string) => boolean} skip
 * @returns {Promise<string[]>}
 */
const collectSkippedPathsAsync = async (stageDir, skip) => {
  const skipped = [];
  const walk = async (relDir) => {
    const entries = await fs.promises.readdir(path.join(stageDir, relDir), { withFileTypes: true });
    for (const entry of entries) {
      const isRoot = relDir === '';
      const rel = isRoot ? entry.name : path.join(relDir, entry.name);
      if (isRestoreBookkeeping(entry.name, isRoot)) continue;
      if (skip(entry.name, isRoot, rel)) {
        skipped.push(rel);
        continue;
      }
      if (entry.isDirectory()) await walk(rel);
    }
  };
  await walk('');
  return skipped;
};

/**
 * Forward a structured log message emitted by the restore worker to the caller logger.
 * @param {{info?: Function, warn?: Function, error?: Function}} logger
 * @param {{level?: string, message?: string, meta?: Object}} msg
 */
const forwardWorkerLog = (logger, msg) => {
  const level = msg?.level;
  if (level !== 'info' && level !== 'warn' && level !== 'error') return;
  const fn = logger?.[level];
  if (typeof fn !== 'function') return;
  if (msg.meta !== undefined) fn.call(logger, msg.message, msg.meta);
  else fn.call(logger, msg.message);
};

/**
 * Build a fail-closed result when the worker thread terminates abnormally.
 * Ownership is still held here so reading the journal is safe.
 * @param {string} dataDir
 * @param {string} filename
 * @param {string} reason
 * @param {{info?: Function, warn?: Function, error?: Function}} logger
 */
const buildWorkerCrashResult = (dataDir, filename, reason, logger) => {
  const read = readJournal(dataDir);
  logger.error?.(`❌ 💾 Restore worker terminated unexpectedly while applying ${filename}: ${reason}`, {
    action: 'restore-apply', filename, error: reason,
  });
  return {
    success: false,
    code: 'restore-worker-failed',
    error: `Restore worker terminated unexpectedly (${reason}). Writers remain stopped; the rollback journal will recover the data directory on next start.`,
    rolledBack: false,
    ...(read.present && read.ok ? { recovery: describeArtifacts(read.journal) } : {}),
  };
};

/**
 * Execute `applyStagedFilesOwned` inside a dedicated short-lived worker thread.
 * Resolves only after the worker exits so restore ownership is never released
 * while worker I/O could still be running.
 * @param {Object} params
 * @param {string} params.dataDir
 * @param {string} params.stageDir
 * @param {string} [params.filename]
 * @param {(name: string, isRoot: boolean, rel: string) => boolean} [params.skip]
 * @param {{legacy: boolean, restoresConfig: boolean}} [params.skipOptions]
 * @param {Array<{dest: string, operation: string}>} [params.absent]
 * @param {{info: Function, warn: Function, error: Function}} [params.logger]
 * @param {string} [params.workerScript]
 */
const runApplyInWorker = async ({
  dataDir,
  stageDir,
  filename = 'archive',
  skip,
  skipOptions = null,
  absent = [],
  logger = NOOP_LOGGER,
  workerScript = DEFAULT_WORKER_SCRIPT,
}) => {
  let skippedPaths = null;
  if (!skipOptions && typeof skip === 'function') {
    try {
      skippedPaths = await collectSkippedPathsAsync(stageDir, skip);
    } catch (error) {
      logger.error(`❌ 💾 Restore refused before any write: could not read the staged set: ${error.message}`, {
        action: 'restore-apply', filename, error: error.message,
      });
      return {
        success: false,
        code: 'staged-set-unreadable',
        error: `Could not read the extracted archive: ${error.message}. No files were changed.`,
        rolledBack: true,
      };
    }
  }

  const workerData = {
    dataDir,
    stageDir,
    filename,
    absent: Array.isArray(absent)
      ? absent.map((entry) => ({ dest: entry?.dest, operation: entry?.operation }))
      : [],
    skippedPaths,
    skipOptions: skipOptions
      ? { legacy: Boolean(skipOptions.legacy), restoresConfig: Boolean(skipOptions.restoresConfig) }
      : null,
  };

  const runPromise = new Promise((resolve) => {
    let worker;
    try {
      // Clear execArgv so test-runner flags or preloads do not interfere with the worker isolate.
      worker = new Worker(workerScript, { workerData, execArgv: [] });
    } catch (error) {
      resolve(buildWorkerCrashResult(dataDir, filename, error.message, logger));
      return;
    }

    let workerResult = null;
    let hasResult = false;
    let workerError = null;
    let settled = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'log') {
        forwardWorkerLog(logger, msg);
      } else if (msg.type === 'result') {
        workerResult = msg.value;
        hasResult = true;
      }
    });

    worker.on('error', (error) => {
      workerError = error;
    });

    worker.on('messageerror', (error) => {
      workerError = error;
    });

    worker.on('exit', (code) => {
      if (hasResult && code === 0 && !workerError) {
        finish(workerResult);
        return;
      }
      const reason = workerError?.message || `exit code ${code}`;
      finish(buildWorkerCrashResult(dataDir, filename, reason, logger));
    });
  });

  activeRestoreWorkers.add(runPromise);
  try {
    return await runPromise;
  } finally {
    activeRestoreWorkers.delete(runPromise);
  }
};

/** Apply a staged tree, acquiring restore ownership without blocking the event loop. */
const applyStagedFilesAsync = async (params) => {
  const useWorker = params.useWorker ?? restoreWorkerEnabled;
  const result = await withRestoreOwnershipAsync(
    params.dataDir,
    params.ownershipWaitMs ?? OWNER_WAIT_MS,
    () => (useWorker ? runApplyInWorker(params) : applyStagedFilesOwned(params)),
  );
  return result.ok ? result.value : { success: false, code: 'restore-ownership-unavailable', error: result.error, rolledBack: false };
};

// A directory's own mtime only moves when a direct child is added or removed,
// so a restore still writing into nested entries looks idle; take the newest
// mtime anywhere in the tree.
const newestMtimeMs = (dir, own) => {
  let newest = own;
  const listed = attempt(() => fs.readdirSync(dir, { withFileTypes: true }));
  if (!listed.ok) return newest;
  for (const entry of listed.value) {
    const child = path.join(dir, entry.name);
    const st = attempt(() => fs.lstatSync(child));
    if (!st.ok) continue;
    newest = Math.max(newest, st.value.mtimeMs);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(child, st.value.mtimeMs));
  }
  return newest;
};

/**
 * Remove `.restore-temp-*` staging directories that no journal references.
 * A failed in-process restore disposes of its own staging tree; this backstops
 * the cases it cannot reach (a process killed mid-extraction). Directories
 * younger than ORPHAN_STAGE_MIN_AGE_MS are kept, since they may belong to a
 * restore still extracting in another process.
 *
 * @param {Object} params
 * @param {string} params.dataDir - Data directory
 * @param {Set<string>} params.referenced - Staging directory names a journal owns
 * @param {{info: Function, warn: Function, error: Function}} params.logger - Context logger
 * @returns {number} Number of directories removed
 */
const sweepOrphanStageDirs = ({ dataDir, referenced, logger }) => {
  const listed = attempt(() => fs.readdirSync(dataDir));
  if (!listed.ok) return 0;
  let removed = 0;
  for (const name of listed.value) {
    if (!name.startsWith(STAGE_PREFIX) || referenced.has(name)) continue;
    const target = path.join(dataDir, name);
    const stat = attempt(() => fs.lstatSync(target));
    if (!stat.ok || !stat.value.isDirectory() || Date.now() - newestMtimeMs(target, stat.value.mtimeMs) < ORPHAN_STAGE_MIN_AGE_MS) continue;
    const gone = attempt(() => fs.rmSync(target, { recursive: true, force: true }));
    if (gone.ok) {
      removed += 1;
      logger.info(`ℹ️ 💾 Removed orphaned restore staging directory ${name}`, { action: 'restore-recovery', stageDir: name });
    } else {
      logger.warn(`⚠️ 💾 Could not remove orphaned restore staging directory ${name}: ${gone.error.message}`, {
        action: 'restore-recovery', stageDir: name, error: gone.error.message,
      });
    }
  }
  return removed;
};

/**
 * Finish (or block on) a restore that a crash interrupted. Every process that
 * consumes persisted trading data calls this BEFORE loading any of it: the
 * journal is the only thing that distinguishes "these files are coherent" from
 * "these files are half archive-generation, half current-generation".
 *
 * @param {Object} params
 * @param {string} [params.exchange] - Exchange of a starting engine, if any
 * @param {string} [params.dataDir] - Data directory
 * @param {{info: Function, warn: Function, error: Function}} [params.logger] - Context logger
 * @returns {{pending: boolean, recovered: boolean, blocked: boolean, code?: string, error?: string, recovery?: Object}} Recovery outcome
 */
const recoverIncompleteRestoreOwned = ({ dataDir, logger, exchange }) => {
  const read = readJournal(dataDir);
  if (!read.present) {
    sweepOrphanStageDirs({ dataDir, referenced: new Set(), logger });
    return { pending: false, recovered: false, blocked: false };
  }
  if (!read.ok) {
    logger.error(`❌ 💾 Incomplete restore detected but its journal is unusable: ${read.error} — refusing to load persisted state`, {
      action: 'restore-recovery', error: read.error,
    });
    return { pending: true, recovered: false, blocked: true, error: read.error };
  }

  const journal = read.journal;
  if (isOtherExchangeFundRestore(journal, exchange)) return { pending: true, recovered: false, blocked: false };
  sweepOrphanStageDirs({ dataDir, referenced: new Set([journal.stageDir].filter(Boolean)), logger });
  if (journal.status === STATUS.COMMITTED) {
    // The transaction reached its commit point; only cleanup was interrupted.
    const cleaned = cleanupArtifacts(dataDir, journal);
    if (!cleaned.ok) {
      // Blocked, not rolled back: the files are the committed generation.
      const message = cleaned.error.message;
      logger.error(`❌ 💾 Restore ${journal.filename} is committed, but ${JOURNAL_FILENAME} could not be removed: ${message}. No files need rolling back.`, {
        action: 'restore-recovery', restoreId: journal.restoreId, filename: journal.filename, error: message,
      });
      return {
        pending: true,
        recovered: false,
        blocked: true,
        code: COMMITTED_JOURNAL_RETIRE_FAILED,
        error: `Restore ${journal.restoreId} (${journal.filename}) is complete, but ${JOURNAL_FILENAME} could not be removed (${message}). No files need rolling back; startup retries removing the journal.`,
        recovery: describeArtifacts(journal),
      };
    }
    logger.info(`ℹ️ 💾 Cleaned up artifacts from a committed restore (restoreId=${journal.restoreId}, ${journal.filename})`, {
      action: 'restore-recovery', restoreId: journal.restoreId, filename: journal.filename,
    });
    return { pending: true, recovered: true, blocked: false };
  }

  logger.warn(`⚠️ 💾 Incomplete restore detected (restoreId=${journal.restoreId}, status=${journal.status}, ${journal.filename}) — rolling ${journal.entries.length} file(s) back before any state loads`, {
    action: 'restore-recovery', restoreId: journal.restoreId, status: journal.status, filename: journal.filename,
  });

  const rolled = revertAndSettle({ dataDir, journal, logger });
  if (!rolled.ok) {
    return {
      pending: true,
      recovered: false,
      blocked: true,
      error: `Rollback of restore ${journal.restoreId} could not revert every file: ${rolled.failures.join('; ')}. Originals are retained in ${journal.originalsDir}.`,
      recovery: rolled.recovery,
    };
  }

  logger.info(`ℹ️ 💾 Incomplete restore rolled back: ${rolled.restored} file(s) reverted, ${rolled.removed} removed (restoreId=${journal.restoreId})`, {
    action: 'restore-recovery', restoreId: journal.restoreId, reverted: rolled.restored, removed: rolled.removed,
  });
  return { pending: true, recovered: true, blocked: false };
};

/** Acquire first, then re-read: no pre-ownership journal snapshot may be used. */
const recoverIncompleteRestore = ({ dataDir = DATA_DIR, logger = NOOP_LOGGER, ownershipWaitMs = OWNER_WAIT_MS, exchange = null } = {}) => {
  const result = withRestoreOwnership(dataDir, ownershipWaitMs, () => recoverIncompleteRestoreOwned({ dataDir, logger, exchange }));
  return result.ok ? result.value : { pending: true, recovered: false, blocked: true, code: 'restore-ownership-unavailable', error: result.error };
};

/**
 * Startup gate: recover an interrupted restore, and hard-stop the process if
 * the data directory cannot be proven coherent. Shared verbatim by the gateway
 * and every engine process so neither can be the one that skips it.
 *
 * @param {Object} params
 * @param {string} params.processLabel - Who is starting ("gateway", "coinbase engine")
 * @param {{info: Function, warn: Function, error: Function}} params.logger - Context logger
 * @param {string} [params.dataDir] - Data directory
 * @param {string} [params.exchange] - Engine whose files must be coherent before startup
 * @param {number} [params.ownershipWaitMs] - How long to wait for restore ownership
 * @param {(code: number) => any} [params.exit] - Process exit (injectable for tests)
 * @returns {{pending: boolean, recovered: boolean, blocked: boolean, code?: string, error?: string, recovery?: Object}} Recovery outcome
 */
const guardIncompleteRestore = ({ processLabel, logger, dataDir = DATA_DIR, ownershipWaitMs, exchange, exit = process.exit }) => {
  const result = recoverIncompleteRestore({ dataDir, logger, ownershipWaitMs, exchange });
  if (result.blocked) {
    // A committed restore is coherent; only its journal is stuck. Never tell the operator to roll it back.
    const committed = result.code === COMMITTED_JOURNAL_RETIRE_FAILED;
    const reason = committed
      ? result.error
      : `restore recovery could not prove the data directory coherent — ${result.error}`;
    logger.error(`❌ 💾 Refusing to start ${processLabel}: ${reason}`, {
      action: 'restore-recovery', processLabel, error: result.error,
    });
    const transient = result.code === 'restore-ownership-unavailable';
    if (committed) {
      logger.error(`❌ 💾 Fix the filesystem error blocking removal of ${JOURNAL_FILENAME}, then restart this process. Do not restore files from ${result.recovery?.originalsDir ?? 'the originals directory'}: the restore is committed.`, {
        action: 'restore-recovery', processLabel,
      });
    } else if (transient) {
      logger.error('Restore ownership is unavailable; let the supervisor retry. Do not remove a live process ownership marker or its recovery artifacts.', { action: 'restore-recovery', processLabel });
    } else {
      logger.error(`❌ 💾 Resolve it by hand: restore the files listed in ${JOURNAL_FILENAME} from ${result.recovery?.originalsDir ?? 'the retained originals directory'}, then delete both. Trading data may be a mixed generation until then.`, {
        action: 'restore-recovery', processLabel,
      });
    }
    // Ownership may clear on its own, so PM2 keeps retrying exit 1; a failed rollback needs a manual repair.
    exit(transient ? 1 : EXIT_STARTUP_REFUSED);
  }
  return result;
};

module.exports = {
  applyStagedFilesAsync,
  applyStagedFilesOwned,
  hasActiveRestores,
  waitForActiveRestores,
  setRestoreWorkerEnabled,
  isRestoreBookkeeping,
  RESTORE_BOOKKEEPING_PREFIXES,
  RESTORE_TMP_SUFFIX,
  guardIncompleteRestore,
  hasRestoreForExchange,
  JOURNAL_FILENAME,
  JOURNAL_VERSION,
  STAGE_PREFIX,
  OWNER_PREFIX,
  OWNER_DIR,
  STATUS,
};
