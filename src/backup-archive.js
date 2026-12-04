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
const path = require('path');
const { jsonReadError } = require('./json-diagnostics');
const { validatePersistedPayload, classifyPayloadPath } = require('./persisted-payload-validation');
const { isPlainObject } = require('./value-guards');
const { legacyRootArtifactTarget } = require('./migration');
const { PER_FUND_FILES } = require('./fund-paths');
const { JOURNAL_FILENAME: DCA_IMPORT_JOURNAL_FILENAME } = require('./dca-conversion-transaction');
const {
  FUND_STATE_MANIFEST_FILENAME,
  isProtectedNonPortableSegment,
  MANIFEST_FILENAME,
  MANIFEST_VERSION,
  spawnAsync,
  unzipMember,
} = require('./backup-common');
const { collectRootFilesFromEntries } = require('./backup-layout-translation');
const { archivedDcaImportRefusal, dcaImportJournalPaths } = require('./fund-state-snapshots');

// Protected names have case-sensitive meaning to the readers and exclusions.
// A differently-cased spelling can alias them on a case-insensitive disk
// without being recognized as accounting, credentials, a journal, or a lock.
const PROTECTED_ARCHIVE_NAMES = new Set([
  ...PER_FUND_FILES, FUND_STATE_MANIFEST_FILENAME, DCA_IMPORT_JOURNAL_FILENAME, 'updown-state.json',
].map((name) => name.normalize('NFC').toLowerCase()));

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

/**
 * Validate member paths. unzip collapses dot and repeated-slash components, so
 * two differently-spelled names can overwrite the same staged file. Retain the
 * original spelling for unzip -p while using the normalized path for every
 * layout, manifest and payload decision.
 *
 * Reject path traversal, absolute and drive paths, control characters, ambiguous
 * names, and file/directory collisions. Case and Unicode-equivalent spellings
 * are refused for portable restores on case-insensitive or
 * normalization-insensitive filesystems.
 * @param {string[]} names - Member names; directories end with "/"
 * @param {{listed?: boolean}} [options] - Names come from an unzip listing rather than the staged files
 * @returns {{ok: true, entries: string[], members: Map<string, string>} | {ok: false, code: string, error: string}}
 */
const parseArchivePaths = (names, { listed = false } = {}) => {
  const entries = [];
  const members = new Map();
  const destinations = new Map();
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
    if (listed && !isExactListedName(name)) continue;
    for (const segment of segments) {
      const folded = segment.normalize('NFC').toLowerCase();
      const protectedName = PROTECTED_ARCHIVE_NAMES.has(folded) || isProtectedNonPortableSegment(folded);
      if (protectedName && segment !== folded) return unsafePaths(`ambiguous protected name ${JSON.stringify(name)}`);
    }
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i).join('/');
      const key = prefix.normalize('NFC').toLowerCase();
      const kind = i < segments.length || directory ? 'directory' : 'file';
      const previous = destinations.get(key);
      if (previous && (previous.path !== prefix || previous.kind !== kind || kind === 'file')) {
        return unsafePaths(`conflicting members ${JSON.stringify(previous.name)} and ${JSON.stringify(name)}`);
      }
      destinations.set(key, { path: prefix, kind, name });
    }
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
  if (failure) return archiveCorrupt(failure.error);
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
  if (failure) return archiveCorrupt(failure.error);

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
 * A path may alias an existing destination even when it has no duplicate in
 * the archive. Refuse differing case/Unicode spelling at every existing
 * component on all hosts, so a restore cannot overwrite a protected file on
 * a case-insensitive disk while bypassing the reader's exact-name rules.
 * @param {string} dataDir
 * @param {string[]} entries
 * @returns {{ok: true} | {ok: false, code: string, error: string}}
 */
const checkDestinationAliases = (dataDir, entries) => {
  const cached = new Map();
  for (const entry of entries) {
    const parts = entry.replace(/\/$/, '').split('/');
    let dir = dataDir;
    for (let index = 0; index < parts.length; index++) {
      let names = cached.get(dir);
      if (!names) {
        try {
          names = fs.readdirSync(dir);
        } catch (error) {
          if (error.code === 'ENOENT') break;
          return { ok: false, code: 'destination-path-unsafe', error: `Cannot inspect restore destination ${dir}: ${error.message}. No files were changed.` };
        }
        cached.set(dir, names);
      }
      const segment = parts[index];
      const folded = segment.normalize('NFC').toLowerCase();
      const matches = names.filter((name) => name.normalize('NFC').toLowerCase() === folded);
      if (matches.some((name) => name !== segment)) {
        return { ok: false, code: 'destination-path-unsafe', error: `Archive path ${entry} aliases an existing destination with different spelling (${matches.join(', ')}). No files were changed.` };
      }
      if (!matches.length) break;
      const next = path.join(dir, segment);
      if (index < parts.length - 1) {
        let stat;
        try { stat = fs.lstatSync(next); } catch (error) {
          return { ok: false, code: 'destination-path-unsafe', error: `Cannot inspect restore destination ${next}: ${error.message}. No files were changed.` };
        }
        if (!stat.isDirectory()) {
          return { ok: false, code: 'destination-path-unsafe', error: `Restore destination parent ${next} is not a directory. No files were changed.` };
        }
      }
      dir = next;
    }
  }
  return { ok: true };
};

const checkTailFailure = (result, fallback) => {
  if (!result.error && result.status === 0) return null;
  return { ok: false, error: result.error ? result.error.message : (result.stderr?.toString().trim() || fallback) };
};

/** Shared decision logic once an archive's integrity, listing and manifest reads are in hand. */
const evaluateArchive = ({ archive, readManifest, allowLegacy }) => {
  const manifestName = archive.members.get(MANIFEST_FILENAME);
  if (!manifestName && allowLegacy) return { ok: true };
  if (!manifestName) return { ok: false, error: `Archive must contain exactly one ${MANIFEST_FILENAME}` };
  const read = readManifest(manifestName);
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
 * Restore's verdict on one accounting member read from an archive.
 * @returns {{ok: true} | {ok: false, code: string, error: string}}
 */
const payloadMemberVerdict = (entry, target, read) => {
  if (read.error || read.status !== 0) {
    return { ok: false, code: 'archive-corrupt', error: `Unable to read ${entry} from the archive. No files were changed.` };
  }
  const checked = validatePersistedPayload(target, read.stdout);
  return checked.ok === true
    ? { ok: true }
    : { ok: false, code: 'payload-incompatible', error: `Archive accounting is not readable by this build: ${checked.error}. No files were changed.` };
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
  // Listing skips the per-member read (one unzip spawn per accounting file);
  // creation and restore staging still validate every payload.
  if (!deep) return { ok: true };
  for (const { entry, target } of archivePayloadMembers(entries)) {
    const read = await spawnAsync('unzip', ['-p', zipPath, unzipMember(members.get(entry))]);
    const verdict = payloadMemberVerdict(entry, target, read);
    if (verdict.ok === false) return verdict;
  }
  return { ok: true };
};

/**
 * Validate an archive. Only listing may admit the supported pre-manifest format.
 * @returns {Promise<{ok: boolean, error?: string, code?: string}>}
 */
const validateBackupArchiveAsync = async (zipPath, { allowLegacy = false, deep = true } = {}) => {
  const integrity = await spawnAsync('unzip', ['-tq', zipPath]);
  const integrityFailure = checkTailFailure(integrity, 'Archive integrity check failed');
  if (integrityFailure) return integrityFailure;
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
 * @returns {Promise<{present: boolean, manifest?: Object, error?: string}>}
 */
const readArchiveManifestAsync = async (zipPath, member = MANIFEST_FILENAME) =>
  parseManifestRead(await spawnAsync('unzip', ['-p', zipPath, unzipMember(member)]));

function parseManifestRead(result) {
  if (result.error) return { present: false, error: result.error.message };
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
  checkDestinationAliases,
  checkTailFailure,
  checkArchivedDcaImports,


  validateBackupArchiveAsync,
  readArchiveManifestAsync,
  readManifestSnapshot,
};
