// @ts-check
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DATA_DIR } = require('./paths');

const PREFIX = '.maintenance-fence-';
const WRITER_PREFIX = PREFIX + 'writer-';
const OFFLINE_NAME = PREFIX + 'offline';
const EVIDENCE_NAME = PREFIX + 'evidence';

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
 * Startup only collects lifetime evidence where explicitly enabled against the
 * data root. An ordinary install must not accumulate stale forensic markers
 * for an offline restore command that does not exist yet.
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
 * Atomically reserve the root and reject if any registration already exists.
 * Callers must establish the compatibility boundary separately: an empty
 * registry is not evidence that an older or uninstrumented writer is absent.
 * @param {string} dataDir
 */
function reserveForOfflineMaintenance(dataDir) {
  const root = fs.realpathSync(dataDir);
  if (!evidenceEnabled(root)) throw new Error('Writer evidence is not enabled. Offline maintenance refused.');
  const marker = path.join(root, OFFLINE_NAME);
  fs.mkdirSync(marker, { mode: 0o700 });
  let released = false;
  const release = () => {
    if (released) return;
    fs.rmdirSync(marker);
    released = true;
  };
  try {
    if (fs.readdirSync(root).some((name) => name.startsWith(WRITER_PREFIX))) {
      throw new Error('Data writer registrations remain. Offline maintenance refused.');
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

module.exports = {
  PREFIX, WRITER_PREFIX, OFFLINE_NAME, EVIDENCE_NAME,
  registerConfiguredDataWriter, holdDataWriterUntilExit, reserveForOfflineMaintenance,
};
