// @ts-check
/**
 * Backup archive parsing and validation
 *
 * Lists a backup ZIP with Info-ZIP and refuses unsafe or ambiguous member
 * paths, extracts it into a private staging directory and re-checks what was
 * actually written, reads and validates the configuration manifest, and decides
 * whether an archive is restorable (integrity, manifest, DCA-import journals,
 * accounting payloads). Every reader is async so no request path blocks the
 * event loop. Archives are only ever created by this install's backup service
 * inside the owner-only backups directory; there is no upload path.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { jsonReadError } = require('../storage/json-diagnostics');
const { validatePersistedPayload, classifyPayloadPath } = require('../storage/persisted-payload-validation');
const { isPlainObject } = require('../value-guards');
const { legacyRootArtifactTarget } = require('./backup-legacy-layout');
const {
  MANIFEST_FILENAME,
  MANIFEST_VERSION,
  spawnAsync,
  unzipMember,
} = require('./backup-common');
const { collectRootFilesFromEntries } = require('./backup-layout-translation');
const { archivedDcaImportRefusal, dcaImportJournalPaths } = require('./fund-state-snapshots');

// Info-ZIP's listing is exact only for printable ASCII: Apple's build renders
// other bytes as "?" or a stray lead byte, and every build renders control
// characters as "^X". Other listed names get only the structural checks until
// staging re-checks the exact names extracted.
const isExactListedName = (name) => /^[ -~]*$/.test(name) && !/[?^]/.test(name);

/** @returns {{ok: false, code: string, error: string}} */
const unsafePaths = (detail) => ({
  ok: false,
  code: 'archive-unsafe-paths',
  error: `Archive contains unsafe or ambiguous paths: ${detail}. No files were changed.`,
});

/** @returns {{ok: false, code: string, error: string}} */
const archiveCorrupt = (detail) => ({
  ok: false,
  code: 'archive-corrupt',
  error: `Archive failed its integrity check: ${detail}. No files were changed.`,
});

// Info-ZIP exits that describe this machine rather than the archive (unzip(1)):
// 4-7 could not allocate memory, 50 the disk filled, 80 the user aborted. Exit 51
// (the archive ended early) is real truncation and stays a verdict on the archive.
const TRANSIENT_UNZIP_DETAIL = new Map([
  [4, 'unzip ran out of memory'],
  [5, 'unzip ran out of memory'],
  [6, 'unzip ran out of memory'],
  [7, 'unzip ran out of memory'],
  [50, 'the disk is full'],
  [80, 'unzip was interrupted'],
]);

/**
 * A spawn error, a timeout, one of the exits above, or a process killed by a
 * signal (spawnAsync reports that as a null status) says something about this
 * machine, not about the archive, so the verdict must not be remembered. unzip
 * never exits with a null status on its own.
 * @param {{status?: number|null, error?: Error}} result
 */
const isTransientSpawnFailure = (result) => Boolean(result.error)
  || result.status === null
  || TRANSIENT_UNZIP_DETAIL.has(result.status);

/** What went wrong on this machine, for the operator. */
const transientDetail = (result) => {
  if (result.error) return result.error.message;
  if (result.status === null) return 'unzip was interrupted before it finished';
  return TRANSIENT_UNZIP_DETAIL.get(result.status) ?? `unzip exited ${result.status}`;
};

/**
 * @param {string} subject - What could not be checked, for the operator
 * @param {string} detail
 * @returns {{ok: false, code: 'verify-unavailable', transient: true, error: string}}
 */
const verifyUnavailable = (subject, detail) => ({
  ok: false,
  code: 'verify-unavailable',
  transient: true,
  error: `Unable to check ${subject} (temporary storage or unzip failed: ${detail}). No files were changed.`,
});

/**
 * Validate member paths. unzip collapses dot and repeated-slash components, so
 * two differently-spelled names can overwrite the same staged file. Retain the
 * original spelling for unzip -p while using the normalized path for every
 * layout, manifest and payload decision.
 *
 * Reject path traversal, absolute and drive paths, and control characters.
 * @param {string[]} names - Member names; directories end with "/"
 * @param {{listed?: boolean}} [options] - Names come from an unzip listing rather than the staged files
 * @returns {{ok: true, entries: string[], members: Map<string, string>} | {ok: false, code: string, error: string}}
 */
const parseArchivePaths = (names, { listed = false } = {}) => {
  const entries = [];
  const members = new Map();
  for (const name of names) {
    const directory = name.endsWith('/');
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || /[\\\x00-\x1f\x7f]/.test(name) || (!listed && name.includes('\ufffd'))) {
      return unsafePaths(`unsafe member ${JSON.stringify(name)}`);
    }
    const parts = name.split('/');
    if (parts.includes('..')) return unsafePaths(`unsafe member ${JSON.stringify(name)}`);
    const segments = parts.filter((part) => part && part !== '.');
    if (!segments.length) {
      if (directory) continue;
      return unsafePaths(`unsafe member ${JSON.stringify(name)}`);
    }
    const canonical = segments.join('/');
    entries.push(directory ? `${canonical}/` : canonical);
    if (!directory) members.set(canonical, name);
  }
  return { ok: true, entries, members };
};

/**
 * List and check member paths without extracting anything.
 * @param {string} zipPath
 */
const inspectArchivePathsAsync = async (zipPath) => {
  const listing = await spawnAsync('unzip', ['-Z1', zipPath]);
  const failure = checkTailFailure(listing, 'Archive listing failed');
  if (failure) return tailFailureVerdict(failure);
  const names = listing.stdout.toString('utf8').split('\n').filter(Boolean);
  if (!names.length) return archiveCorrupt('the archive has no members');
  return parseArchivePaths(names, { listed: true });
};

/**
 * Extract into the caller's private, empty staging directory, then check the
 * files actually written: their exact names (the listing can be lossy), that
 * they match the listing, and that each is a plain file or directory.
 * Info-ZIP itself strips traversal components and defers creating links until
 * every file is written, so a link can never redirect a member's write; the
 * walk then refuses the archive if one was created.
 * @param {string} zipPath
 * @param {string} stageDir
 * @returns {Promise<{ok: true, entries: string[]} | {ok: false, code: string, error: string}>}
 */
const extractArchiveToStage = async (zipPath, stageDir) => {
  const listed = await inspectArchivePathsAsync(zipPath);
  if (listed.ok === false) return listed;
  const result = await spawnAsync('unzip', ['-q', '-n', zipPath, '-d', stageDir]);
  const failure = checkTailFailure(result, 'Archive integrity check failed');
  if (failure) return tailFailureVerdict(failure);

  const names = [];
  for (const entry of await fs.promises.readdir(stageDir, { recursive: true, withFileTypes: true })) {
    const name = path.relative(stageDir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (entry.isSymbolicLink()) return unsafePaths(`symbolic link ${JSON.stringify(name)}`);
    if (!entry.isFile() && !entry.isDirectory()) return unsafePaths(`unsupported member type ${JSON.stringify(name)}`);
    names.push(entry.isDirectory() ? `${name}/` : name);
  }
  const extracted = parseArchivePaths(names);
  if (extracted.ok === false) return extracted;
  // Every listed file must arrive under its own name: unzip may merge aliased
  // names or rewrite ones it cannot represent (it drops control characters).
  const exactNames = (members) => [...members.keys()].filter(isExactListedName).sort().join('\n');
  if (extracted.members.size !== listed.members.size || exactNames(extracted.members) !== exactNames(listed.members)) {
    return unsafePaths('the extracted files differ from the archive listing');
  }
  return { ok: true, entries: [...extracted.members.keys()] };
};

/**
 * @returns {null | {detail: string, transient: boolean}} The failure, or null on success
 */
const checkTailFailure = (result, fallback) => {
  if (!result.error && result.status === 0) return null;
  const transient = isTransientSpawnFailure(result);
  const detail = transient ? transientDetail(result) : (result.stderr?.toString().trim() || fallback);
  return { detail, transient };
};

/** A failed unzip step: a machine failure is verify-unavailable, anything else is a corrupt archive. */
const tailFailureVerdict = ({ detail, transient }) => (transient ? verifyUnavailable('the archive', detail) : archiveCorrupt(detail));

/** Shared decision logic once an archive's integrity, listing and manifest reads are in hand. */
const evaluateArchive = ({ archive, readManifest, allowLegacy }) => {
  const manifestName = archive.members.get(MANIFEST_FILENAME);
  if (!manifestName && allowLegacy) return { ok: true };
  if (!manifestName) return { ok: false, error: `Archive must contain exactly one ${MANIFEST_FILENAME}` };
  const read = readManifest(manifestName);
  if (read.transient) return { ok: false, code: read.code, transient: true, error: read.error };
  if (read.error || !read.present) return { ok: false, error: read.error || `Missing ${MANIFEST_FILENAME}` };
  const validated = readManifestSnapshot(read.manifest);
  if (validated.ok === false) return { ok: false, error: validated.error };
  if (typeof read.manifest.createdAt !== 'string' || Number.isNaN(Date.parse(read.manifest.createdAt))) {
    return { ok: false, error: `${MANIFEST_FILENAME} has no valid creation time` };
  }
  return { ok: true };
};

/**
 * Pre-namespace root artifacts have no fund directory in the archive; their
 * restored location depends on the destination's pair, which is a restore-time
 * choice and not a property of the archive. Payload rules depend only on path
 * depth, so any stand-in pair yields the same verdict the real restore reaches.
 */
const INTRINSIC_LEGACY_PAIR = '_legacy';

/**
 * Accounting members of an archive paired with the path restore validates them
 * at (supported legacy root files are judged at their translated location).
 * @param {string[]} entries
 * @returns {Array<{entry: string, target: string}>}
 */
const archivePayloadMembers = (entries) => {
  const targets = new Map(collectRootFilesFromEntries(entries)
    .map((name) => [name, legacyRootArtifactTarget(name, INTRINSIC_LEGACY_PAIR)]));
  return entries.flatMap((entry) => {
    const target = targets.get(entry) || entry;
    return entry.endsWith('/') || !classifyPayloadPath(target) ? [] : [{ entry, target }];
  });
};

/**
 * Restore's verdict on every accounting member of an archive. One `unzip` call
 * extracts them all into a private temporary directory, so the process count
 * does not grow with the number of funds.
 * @param {string} zipPath
 * @param {Map<string, string>} members
 * @param {Array<{entry: string, target: string}>} payloads
 * @returns {Promise<{ok: true} | {ok: false, code: string, error: string, transient?: boolean}>}
 *   `transient` marks a failure of this machine, not a verdict on the archive.
 */
const checkArchivePayloadsAsync = async (zipPath, members, payloads) => {
  // With no member arguments unzip would extract the whole archive.
  if (!payloads.length) return { ok: true };
  const unreadable = (what) => ({ ok: false, code: 'archive-corrupt', error: `Unable to read ${what} from the archive. No files were changed.` });
  const unverified = (detail) => verifyUnavailable("the archive's accounting files", detail);
  let dir;
  try {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cm-backup-verify-'));
  } catch (error) {
    return unverified(error.message);
  }
  try {
    const names = payloads.map(({ entry }) => unzipMember(members.get(entry)));
    const extracted = await spawnAsync('unzip', ['-q', '-n', zipPath, ...names, '-d', dir]);
    // Includes Info-ZIP exit 50: the disk filled during extraction.
    if (isTransientSpawnFailure(extracted)) return unverified(transientDetail(extracted));
    if (extracted.status !== 0) return unreadable('the accounting files');
    for (const { entry, target } of payloads) {
      const file = path.join(dir, entry);
      // A member stored as a symlink must not be followed out of the archive.
      let content;
      try {
        content = (await fs.promises.lstat(file)).isFile() ? await fs.promises.readFile(file) : null;
      } catch (error) {
        // Only a member that was never written is the archive's fault.
        if (error.code !== 'ENOENT') return unverified(error.message);
        content = null;
      }
      if (content === null) return unreadable(entry);
      const checked = validatePersistedPayload(target, content);
      if (checked.ok !== true) {
        return { ok: false, code: 'payload-incompatible', error: `Archive accounting is not readable by this build: ${checked.error}. No files were changed.` };
      }
    }
    return { ok: true };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

/** @param {string[]} entries */
const checkArchivedDcaImports = (entries) => {
  const journals = dcaImportJournalPaths(entries);
  return journals.length > 0 ? archivedDcaImportRefusal(journals) : null;
};

/**
 * Archive-local checks for publication, listing, retention and the schedule anchor.
 * @param {string} zipPath
 * @param {{entries: string[], members: Map<string, string>}} archive
 */
const checkArchiveRestorableAsync = async (zipPath, { entries, members }, { deep = true } = {}) => {
  const refusal = checkArchivedDcaImports(entries);
  if (refusal) return { ok: false, ...refusal };
  // Listing skips reading the accounting files; creation and restore staging
  // still validate every payload.
  if (!deep) return { ok: true };
  return checkArchivePayloadsAsync(zipPath, members, archivePayloadMembers(entries));
};

/**
 * Validate an archive. Only listing may admit the supported pre-manifest format.
 * @returns {Promise<{ok: boolean, error?: string, code?: string, transient?: boolean}>}
 */
const validateBackupArchiveAsync = async (zipPath, { allowLegacy = false, deep = true } = {}) => {
  const integrity = await spawnAsync('unzip', ['-tq', zipPath]);
  const integrityFailure = checkTailFailure(integrity, 'Archive integrity check failed');
  if (integrityFailure) {
    return integrityFailure.transient
      ? verifyUnavailable('the archive', integrityFailure.detail)
      : { ok: false, error: integrityFailure.detail };
  }
  const archive = await inspectArchivePathsAsync(zipPath);
  if (archive.ok === false) return archive;
  const manifestName = archive.members.get(MANIFEST_FILENAME);
  const manifestRead = manifestName ? await spawnAsync('unzip', ['-p', zipPath, unzipMember(manifestName)]) : null;
  const evaluated = evaluateArchive({ archive, allowLegacy, readManifest: () => parseManifestRead(manifestRead) });
  return evaluated.ok ? checkArchiveRestorableAsync(zipPath, archive, { deep }) : evaluated;
};

/**
 * Read an archive's manifest without extracting the archive.
 * @param {string} zipPath
 * @returns {Promise<{present: boolean, manifest?: Object, error?: string, transient?: boolean, code?: string}>}
 *   `transient` with `code: 'verify-unavailable'` means the read failed on this machine: the
 *   manifest was not checked and the archive is not known to be legacy.
 */
const readArchiveManifestAsync = async (zipPath, member = MANIFEST_FILENAME) =>
  parseManifestRead(await spawnAsync('unzip', ['-p', zipPath, unzipMember(member)]));

function parseManifestRead(result) {
  // Exit 50 must not read as the "absent manifest" of a legacy archive below.
  if (isTransientSpawnFailure(result)) {
    return { present: false, ...verifyUnavailable("the archive's manifest", transientDetail(result)) };
  }
  const raw = result.stdout ? result.stdout.toString().trim() : '';
  // `unzip -p` exits non-zero (11) when the entry is absent — a legacy archive.
  if (result.status !== 0 || !raw) return { present: false };
  try {
    return { present: true, manifest: JSON.parse(raw) };
  } catch (err) {
    return { present: true, error: jsonReadError(err, MANIFEST_FILENAME).message };
  }
}

/**
 * Validate a manifest envelope and hand back its configuration snapshot.
 * @param {*} manifest
 * @returns {{ok: true, snapshot: Object, createdAt?: string} | {ok: false, code: 'manifest-malformed' | 'manifest-unsupported-version', error: string}}
 */
const readManifestSnapshot = (manifest) => {
  if (!isPlainObject(manifest)) {
    return { ok: false, code: 'manifest-malformed', error: `${MANIFEST_FILENAME} is malformed (not an object)` };
  }
  if (manifest.manifestVersion !== MANIFEST_VERSION) {
    return {
      ok: false,
      code: 'manifest-unsupported-version',
      error: `Backup manifest version ${JSON.stringify(manifest.manifestVersion)} is not supported by this build (expected ${MANIFEST_VERSION}) — upgrade critical-mass before restoring this archive`,
    };
  }
  if (!isPlainObject(manifest.config)) {
    return { ok: false, code: 'manifest-malformed', error: `${MANIFEST_FILENAME} has no valid configuration snapshot` };
  }
  return {
    ok: true,
    snapshot: manifest.config,
    createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : undefined,
  };
};

module.exports = {
  inspectArchivePathsAsync,
  extractArchiveToStage,
  checkArchivedDcaImports,


  validateBackupArchiveAsync,
  readArchiveManifestAsync,
  readManifestSnapshot,
};
