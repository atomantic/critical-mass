// @ts-check
/**
 * The one cross-process lock protocol for the data directory: config writes,
 * placement intents and restore ownership all use it.
 *
 * A held lock is a directory containing exactly one owner file named
 * `<pid>-<uuid>`. Its JSON body (host, start time, caller metadata) is
 * diagnostic only; the filename is the identity.
 * - Acquire publishes a populated candidate directory with one rename. rename
 *   cannot replace a populated directory, so a lock is never ownerless.
 * - Release and reclaim unlink only the observed owner file, then rmdir. A late
 *   reclaimer can never unlink a successor's differently named identity, and
 *   rmdir cannot remove a populated successor.
 * - Only an owner the OS reports gone (ESRCH) is reclaimed, on the next attempt
 *   by any contender, so a crash never wedges a lock. A live, inaccessible or
 *   reused PID keeps the lock; age never counts.
 * An empty lock directory is a retirement in progress (or a pre-v3 plain-mkdir
 * config lock). It is honored for EMPTY_LOCK_GRACE_MS, then replaced.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const timersPromises = require('node:timers/promises');

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleeper, 0, 0, ms);
/** @param {number} ms @returns {Promise<void>} */
const sleepAsync = (ms) => timersPromises.setTimeout(ms);
const isOccupied = (error) => ['EEXIST', 'ENOTEMPTY'].includes(error.code);
const OWNER_IDENTITY = /^([1-9]\d*)-[0-9a-f-]{36}$/;
const EMPTY_LOCK_GRACE_MS = 10_000;

/** An inaccessible or reused PID alone never establishes that an owner died. */
const isDeadPid = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
};

/** @template T @param {() => T} read @returns {T|null} */
const readIfPresent = (read) => {
  try { return read(); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

/** Publish a populated sibling directory in one operation. */
const publishDirectory = (lockPath, candidate, ownerName, body) => {
  fs.mkdirSync(candidate, { mode: 0o700 });
  let published = false;
  try {
    const descriptor = fs.openSync(path.join(candidate, ownerName), 'wx', 0o600);
    try {
      const bytes = Buffer.from(body);
      if (fs.writeSync(descriptor, bytes) !== bytes.length) throw new Error('Incomplete lock owner write');
    } finally {
      fs.closeSync(descriptor);
    }
    try { fs.renameSync(candidate, lockPath); } catch (error) {
      if (isOccupied(error)) return false;
      throw error;
    }
    published = true;
    return true;
  } finally {
    if (!published) fs.rmSync(candidate, { recursive: true, force: true });
  }
};

/**
 * Retire one observed owner. Never recursively remove the shared path: only
 * the exact identity is unlinked, and only this call's unlink earns the rmdir.
 * @returns {boolean} Whether this call removed the owner
 */
const retireOwner = (lockPath, name) => {
  try { fs.rmSync(path.join(lockPath, name)); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try { fs.rmdirSync(lockPath); } catch (error) {
    if (error.code !== 'ENOENT' && !isOccupied(error)) throw error;
  }
  return true;
};

/**
 * @param {string} lockPath
 * @returns {{state: 'absent'|'empty'|'unrecognized'} | {state: 'held', name: string, pid: number}}
 */
const inspectLock = (lockPath) => {
  const names = readIfPresent(() => fs.readdirSync(lockPath));
  if (names === null) return { state: 'absent' };
  if (names.length === 0) return { state: 'empty' };
  const pid = names.length === 1 ? Number(OWNER_IDENTITY.exec(names[0])?.[1]) : NaN;
  return Number.isSafeInteger(pid) ? { state: 'held', name: names[0], pid } : { state: 'unrecognized' };
};

const emptyLockExpired = (lockPath) => {
  const age = readIfPresent(() => Date.now() - fs.statSync(lockPath).mtimeMs);
  return age === null || age >= EMPTY_LOCK_GRACE_MS;
};

/**
 * @typedef {Object} LockOptions
 * @property {object} [metadata] - Diagnostic fields recorded in the owner file
 * @property {string} [candidatePrefix] - Where unpublished candidates are built (a sibling of the lock)
 * @property {() => Error} [invalidOwner] - Throw this for unrecognized lock contents instead of waiting
 * @property {(pid: number) => void} [onReclaim] - Called after this call retires a dead owner
 */

/**
 * Try once to take a lock. A dead owner is reclaimed and the lock retried at once.
 * @param {string} lockPath
 * @param {LockOptions} [options]
 * @returns {(() => void)|null} An idempotent release, or null while another owner holds the lock
 */
const tryLock = (lockPath, { metadata = {}, candidatePrefix = `${lockPath}.new-`, invalidOwner, onReclaim } = {}) => {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const identity = `${process.pid}-${randomUUID()}`;
  const body = JSON.stringify({ ...metadata, pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    const lock = inspectLock(lockPath);
    if (lock.state === 'absent' || (lock.state === 'empty' && emptyLockExpired(lockPath))) {
      if (publishDirectory(lockPath, candidatePrefix + identity, identity, body)) return () => { retireOwner(lockPath, identity); };
      continue;
    }
    if (lock.state === 'unrecognized' && invalidOwner) throw invalidOwner();
    if (lock.state !== 'held' || !isDeadPid(lock.pid)) return null;
    if (retireOwner(lockPath, lock.name)) onReclaim?.(lock.pid);
  }
  return null;
};

/**
 * Owner metadata of a held lock, for diagnostics.
 * @param {string} lockPath
 * @returns {{pid: number, [key: string]: unknown}|null}
 */
const readLockOwner = (lockPath) => {
  const lock = inspectLock(lockPath);
  if (lock.state !== 'held') return null;
  let metadata = {};
  try { metadata = JSON.parse(fs.readFileSync(path.join(lockPath, lock.name), 'utf8')); } catch { /* identity alone */ }
  return { ...metadata, pid: lock.pid };
};

/**
 * @typedef {{waitMs: number, pollMs: number, now?: () => number, sleep?: (ms: number) => void}} WaitOptions
 * @typedef {{waitMs: number, pollMs: number, maxPollMs?: number, now?: () => number, sleep?: (ms: number) => Promise<void>}} AsyncWaitOptions
 */

/** @template T @param {() => T|null} acquire @param {WaitOptions} options @returns {T|null} */
const waitForLock = (acquire, { waitMs, pollMs, now = Date.now, sleep = sleepSync }) => {
  const deadline = now() + Math.max(0, waitMs);
  for (;;) {
    const lock = acquire();
    if (lock !== null) return lock;
    const remaining = deadline - now();
    if (remaining <= 0) return null;
    sleep(Math.min(remaining, pollMs));
  }
};

/**
 * Poll asynchronously with bounded exponential backoff so contended callers
 * yield to the event loop instead of freezing it with `Atomics.wait()`.
 * @template T
 * @param {() => T|null|Promise<T|null>} acquire
 * @param {AsyncWaitOptions} options
 * @returns {Promise<T|null>}
 */
const waitForLockAsync = async (acquire, { waitMs, pollMs, maxPollMs = Math.max(pollMs, 100), now = Date.now, sleep = sleepAsync }) => {
  const deadline = now() + Math.max(0, waitMs);
  let delay = pollMs;
  for (;;) {
    const lock = await acquire();
    if (lock !== null) return lock;
    const remaining = deadline - now();
    if (remaining <= 0) return null;
    await sleep(Math.min(remaining, delay));
    delay = Math.min(maxPollMs, delay * 2);
  }
};

/**
 * Take a lock, polling synchronously until `waitMs` elapses.
 * @param {string} lockPath
 * @param {LockOptions & WaitOptions} options
 */
const acquireLock = (lockPath, options) => waitForLock(() => tryLock(lockPath, options), options);

/**
 * Take a lock asynchronously using non-blocking setTimeout backoff until `waitMs` elapses.
 * @param {string} lockPath
 * @param {LockOptions & AsyncWaitOptions} options
 * @returns {Promise<(() => void)|null>}
 */
const acquireLockAsync = (lockPath, options) => waitForLockAsync(() => tryLock(lockPath, options), options);

/** Remove abandoned writer locks only when the entire stack is stopped.
 * @param {string} dataDir
 */
const sweepLocksAtColdStart = (dataDir) => {
  // Older builds took a scorecard `.maintenance-lock`; clear any they left behind.
  const scorecardDir = path.join(dataDir, 'updown', 'scorecard');
  // `.reclaim` is a pre-unification reclaimer mutex; clear any left behind.
  const isLockArtifact = (name, lock) => name === lock || name === `${lock}.reclaim` || name.startsWith(`${lock}.new-`);

  const sweep = (directory) => {
    for (const entry of readIfPresent(() => fs.readdirSync(directory, { withFileTypes: true })) ?? []) {
      const target = path.join(directory, entry.name);
      const isWriterLock = isLockArtifact(entry.name, 'placement-intents.json.lock')
        || (directory === scorecardDir && isLockArtifact(entry.name, '.maintenance-lock'))
        || (directory === dataDir && isLockArtifact(entry.name, '.config-write.lock'));
      if (isWriterLock) {
        fs.rmSync(target, { recursive: true, force: true });
        console.log(`Cleared stale lock at cold start: ${target}`);
      } else if (entry.isDirectory()) {
        sweep(target);
      }
    }
  };

  sweep(dataDir);
};

module.exports = {
  EMPTY_LOCK_GRACE_MS, tryLock, acquireLock, acquireLockAsync, readLockOwner, waitForLock, waitForLockAsync, sweepLocksAtColdStart,
};
