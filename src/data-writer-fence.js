// @ts-check
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DATA_DIR } = require('./paths');
const { isDeadPid } = require('./file-lock');

const PREFIX = '.maintenance-fence-';
const WRITER_PREFIX = PREFIX + 'writer-';
const OFFLINE_NAME = PREFIX + 'offline';
const EVIDENCE_NAME = PREFIX + 'evidence';
const OWNER_FILE = 'owner.json';

const OFFLINE_RESERVED = 'Offline maintenance has reserved the data directory. No state was loaded; check the maintenance operation before restarting.';

/** @param {string} dataDir */
function evidenceEnabled(dataDir) {
  const entry = fs.lstatSync(path.join(dataDir, EVIDENCE_NAME), { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isDirectory()) throw new Error('The data writer evidence marker must be a directory.');
  return true;
}

/**
 * Register before any state read, write, or recovery, and hold until exit.
 * Publishing the writer before checking the reservation is essential: a writer
 * that cannot see the reservation must be visible to the reserving process.
 *
 * This coordinates cooperating processes on one local filesystem. It does not
 * identify old/uncooperative binaries. Do not infer death from a numeric PID
 * or clean these automatically across hosts, containers, or crashes.
 * @param {string} [dataDir]
 */
function registerDataWriter(dataDir = DATA_DIR) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(dataDir);
  const marker = path.join(root, WRITER_PREFIX + process.pid + '-' + randomUUID());
  fs.mkdirSync(marker, { mode: 0o700 });
  let released = false;
  const release = () => {
    if (released) return;
    fs.rmdirSync(marker);
    released = true;
  };
  try {
    if (fs.lstatSync(path.join(root, OFFLINE_NAME), { throwIfNoEntry: false })) {
      throw new Error(OFFLINE_RESERVED);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Startup collects lifetime evidence only where it is enabled against the data
 * root. Native `npm start` enables it while the whole stack is stopped; dev and
 * Docker launches do not, so they never accumulate markers.
 * @param {string} [dataDir]
 * @returns {undefined | (() => void)}
 */
function registerConfiguredDataWriter(dataDir = DATA_DIR) {
  if (evidenceEnabled(dataDir)) return registerDataWriter(dataDir);
  if (fs.lstatSync(path.join(dataDir, OFFLINE_NAME), { throwIfNoEntry: false })) {
    throw new Error(OFFLINE_RESERVED);
  }
}

/**
 * Hold the registration for the whole life of a supported process. Forced
 * exit can leave a marker: an orphan can block maintenance, not normal boots.
 * Application shutdown handlers drain writes before exiting. No writer may
 * defer state writes to a later process 'exit' listener.
 */
function holdDataWriterUntilExit() {
  const release = registerConfiguredDataWriter();
  if (!release) return;
  process.once('exit', () => {
    try { release(); } catch (error) {
      console.error('Could not remove this process’s data-writer registration:', error.message);
    }
  });
}

/**
 * Create the evidence marker. Call only while the whole supervised stack is
 * confirmed stopped, so every process started afterwards is in the census.
 * @param {string} dataDir
 */
function enableWriterEvidence(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (evidenceEnabled(dataDir)) return;
  fs.mkdirSync(path.join(dataDir, EVIDENCE_NAME), { mode: 0o700 });
}

/** @param {string} dataDir @returns {string[]} */
function listWriterRegistrations(dataDir) {
  return fs.readdirSync(dataDir).filter((name) => name.startsWith(WRITER_PREFIX)).sort();
}

/**
 * Atomically reserve the root and reject if any registration already exists.
 * The reservation is published already holding its owner record, so a killed
 * owner always leaves an identifiable reservation for explicit recovery.
 * Callers must establish the compatibility boundary separately: an empty
 * registry is not evidence that an older or uninstrumented writer is absent.
 * `allowRegistrations` is only for removing registrations the operator has
 * confirmed stale: the reservation then stops new ones arriving meanwhile.
 * @param {string} dataDir
 * @param {{purpose?: string, allowRegistrations?: boolean}} [owner]
 * @returns {(() => void) & {id: string}}
 */
function reserveForOfflineMaintenance(dataDir, { purpose = 'offline maintenance', allowRegistrations = false } = {}) {
  const root = fs.realpathSync(dataDir);
  if (!evidenceEnabled(root)) throw new Error('Writer evidence is not enabled. Offline maintenance refused.');
  const marker = path.join(root, OFFLINE_NAME);
  const id = randomUUID();
  const candidate = path.join(root, `${OFFLINE_NAME}.new-${id}`);
  fs.mkdirSync(candidate, { mode: 0o700 });
  try {
    const record = JSON.stringify({ id, pid: process.pid, purpose, reservedAt: new Date().toISOString() });
    fs.writeFileSync(path.join(candidate, OWNER_FILE), record, { mode: 0o600, flag: 'wx' });
    // rename() cannot replace a populated directory, so a second reserver
    // fails. Some platforms replace an empty one: refuse that case explicitly.
    if (fs.lstatSync(marker, { throwIfNoEntry: false })) throw Object.assign(new Error('reserved'), { code: 'EEXIST' });
    fs.renameSync(candidate, marker);
  } catch (error) {
    fs.rmSync(candidate, { recursive: true, force: true });
    if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) {
      throw Object.assign(new Error('The data directory is already reserved for offline maintenance.'), { code: 'EEXIST' });
    }
    throw error;
  }
  let released = false;
  const release = () => {
    if (released) return;
    releaseReservation(root, id);
    released = true;
  };
  try {
    if (!allowRegistrations && listWriterRegistrations(root).length) {
      throw new Error('Data writer registrations remain. Offline maintenance refused.');
    }
    return Object.assign(release, { id });
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * @param {string} dataDir
 * @returns {null | {id: string | null, pid?: number, purpose?: string, reservedAt?: string}}
 *   null when unreserved; id null when the owner record is unreadable.
 */
function readOfflineReservation(dataDir) {
  const marker = path.join(dataDir, OFFLINE_NAME);
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })) return null;
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(marker, OWNER_FILE), 'utf8'));
    return typeof owner?.id === 'string' ? owner : { id: null };
  } catch {
    return { id: null };
  }
}

/**
 * Remove a reservation only while it still carries the expected owner id. Also
 * the explicit operator recovery for a killed owner: the caller must have
 * proven the stack stopped and the journal coherent, and a stale id cannot
 * retire a later reservation. A PID is never consulted.
 * @param {string} dataDir
 * @param {string} id
 */
function releaseReservation(dataDir, id) {
  const root = fs.realpathSync(dataDir);
  const marker = path.join(root, OFFLINE_NAME);
  const owner = readOfflineReservation(root);
  if (!owner || owner.id !== id) throw new Error('The offline reservation is not owned by this operation.');
  // One rename retires it with its owner record intact, so an interruption
  // never leaves an active reservation that no id can recover.
  const retired = path.join(root, `${OFFLINE_NAME}.retired-${id}`);
  fs.renameSync(marker, retired);
  fs.rmSync(retired, { recursive: true, force: true });
}

/**
 * Remove registrations whose recorded process no longer exists (ESRCH), the
 * same proof of death the repository's identity locks use. A live, reused or
 * unparseable PID keeps its marker. Native only: a PID from another namespace
 * proves nothing.
 * @param {string} dataDir
 * @returns {{cleared: string[], kept: string[]}}
 */
function clearStaleWriterRegistrations(dataDir) {
  const root = fs.realpathSync(dataDir);
  const cleared = [];
  const kept = [];
  for (const name of listWriterRegistrations(root)) {
    const pid = Number(/^(\d+)-[0-9a-f-]{36}$/.exec(name.slice(WRITER_PREFIX.length))?.[1]);
    if (isDeadPid(pid)) {
      fs.rmdirSync(path.join(root, name));
      cleared.push(name);
    } else kept.push(name);
  }
  return { cleared, kept };
}

module.exports = {
  PREFIX, WRITER_PREFIX, OFFLINE_NAME, EVIDENCE_NAME,
  evidenceEnabled, registerConfiguredDataWriter, holdDataWriterUntilExit, enableWriterEvidence, listWriterRegistrations,
  reserveForOfflineMaintenance, readOfflineReservation, releaseReservation, clearStaleWriterRegistrations,
};
