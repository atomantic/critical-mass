// @ts-check
'use strict';

/**
 * Stat-keyed JSON state store with pending-write guards, generation-based race
 * detection, synchronous corrupt-file quarantine, and read-only async caching.
 *
 * Shared by updown persistence modules that check file metadata on every read
 * so backup restores and external edits take effect without reload hooks.
 */

const fs = require('node:fs');
const path = require('node:path');
const { quarantineIfUnreadable } = require('../storage/state-file-quarantine');

/** @param {fs.BigIntStats} stat */
const fileSignature = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

/**
 * Create a stat-keyed JSON store backed by `statePath`.
 *
 * @template T
 * @param {{
 *   statePath: string,
 *   readJSON: (p: string, d: any) => any,
 *   writeJSON: (p: string, d: any) => void,
 *   asyncJsonWriter?: ReturnType<typeof import('../storage/async-json-writer').createAsyncJsonWriter>,
 *   logger?: { warn: Function, error: Function },
 *   emptyValue: () => T,
 *   extract: (parsed: Record<string, any> | null) => T,
 *   serialize: (value: T) => Record<string, any>,
 *   cacheSyncReads?: boolean,
 *   treatBlankAsEmpty?: boolean,
 *   retryOnConcurrentChange?: boolean,
 * }} options
 * @returns {{
 *   read: () => T,
 *   readAsync: (retried?: boolean) => Promise<T>,
 *   write: (value: T) => void,
 *   flush: () => Promise<void>,
 * }}
 */
const createStatJsonStore = ({
  statePath,
  readJSON,
  writeJSON,
  asyncJsonWriter,
  logger = { warn: () => {}, error: () => {} },
  emptyValue,
  extract,
  serialize,
  cacheSyncReads = false,
  treatBlankAsEmpty = false,
  retryOnConcurrentChange = false,
}) => {
  /** @type {{ signature: string, value: T } | null} */
  let cache = null;
  let hasPendingWrite = false;
  /** @type {T | undefined} */
  let pendingValue;
  let writeGen = 0;
  /** @type {string | null} */
  let lastLoggedCorruptSig = null;

  /** @returns {T} */
  const read = () => {
    if (asyncJsonWriter && hasPendingWrite) {
      if (asyncJsonWriter.isPending(statePath)) return /** @type {T} */ (pendingValue);
      hasPendingWrite = false;
      pendingValue = undefined;
    }
    if (cacheSyncReads) {
      const stat = fs.statSync(statePath, { throwIfNoEntry: false, bigint: true });
      if (!stat) {
        cache = null;
        lastLoggedCorruptSig = null;
        return emptyValue();
      }
      const signature = fileSignature(stat);
      if (cache?.signature === signature) return cache.value;
      if (quarantineIfUnreadable(statePath, logger)) {
        cache = null;
        lastLoggedCorruptSig = null;
        return emptyValue();
      }
      const value = extract(readJSON(statePath, null));
      cache = { signature, value };
      lastLoggedCorruptSig = null;
      return value;
    }
    if (quarantineIfUnreadable(statePath, logger)) {
      cache = null;
      lastLoggedCorruptSig = null;
      return emptyValue();
    }
    return extract(readJSON(statePath, null));
  };

  /**
   * Read-only async reader for HTTP GET paths. Never renames or quarantines
   * `statePath` so a concurrent writer or backup restore cannot lose valid
   * state to a blind rename; synchronous write/background paths still
   * quarantine corrupt files via `read()` before any persist can overwrite them.
   * @param {boolean} [retried]
   * @returns {Promise<T>}
   */
  const readAsync = async (retried = false) => {
    if (asyncJsonWriter && hasPendingWrite) {
      if (asyncJsonWriter.isPending(statePath)) return /** @type {T} */ (pendingValue);
      hasPendingWrite = false;
      pendingValue = undefined;
    }
    const startGen = writeGen;
    let stat;
    try {
      stat = await fs.promises.stat(statePath, { bigint: true });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (retryOnConcurrentChange && writeGen !== startGen && !retried) return readAsync(true);
        if (writeGen === startGen) {
          cache = null;
          lastLoggedCorruptSig = null;
        }
        return emptyValue();
      }
      throw err;
    }
    const signature = fileSignature(stat);
    if (cache?.signature === signature && writeGen === startGen) return cache.value;

    let content;
    try {
      content = await fs.promises.readFile(statePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (retryOnConcurrentChange && !retried) return readAsync(true);
        if (writeGen === startGen) {
          cache = null;
          lastLoggedCorruptSig = null;
        }
        return emptyValue();
      }
      throw err;
    }
    if (asyncJsonWriter && hasPendingWrite && asyncJsonWriter.isPending(statePath)) {
      return /** @type {T} */ (pendingValue);
    }

    let afterStat;
    try {
      afterStat = await fs.promises.stat(statePath, { bigint: true });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (retryOnConcurrentChange && !retried) return readAsync(true);
        if (writeGen === startGen) {
          cache = null;
          lastLoggedCorruptSig = null;
        }
        return emptyValue();
      }
      throw err;
    }
    const unchanged = fileSignature(afterStat) === signature && writeGen === startGen;

    if (treatBlankAsEmpty && !content.trim()) {
      const value = emptyValue();
      if (unchanged) {
        cache = { signature, value };
        lastLoggedCorruptSig = null;
      } else if (retryOnConcurrentChange && !retried) {
        return readAsync(true);
      }
      return value;
    }

    let parsed;
    let reason = null;
    try {
      parsed = JSON.parse(content);
      if (!(parsed && typeof parsed === 'object' && !Array.isArray(parsed))) {
        reason = 'not a JSON object';
      }
    } catch (err) {
      reason = err.message;
    }
    if (reason !== null) {
      // File or in-process writer changed while reading; re-read once to observe the replacement.
      if (!unchanged && !retried) return readAsync(true);
      if (writeGen === startGen) cache = null;
      if (lastLoggedCorruptSig !== signature) {
        lastLoggedCorruptSig = signature;
        logger.error(`❌ ${path.basename(statePath)} is unreadable (${reason}); leaving file untouched on read-only async GET and using defaults`, {
          filePath: statePath,
          error: reason,
        });
      }
      return emptyValue();
    }

    const value = extract(parsed);
    if (unchanged) {
      cache = { signature, value };
      lastLoggedCorruptSig = null;
    } else if (retryOnConcurrentChange && !retried) {
      return readAsync(true);
    }
    return value;
  };

  /** @param {T} value */
  const write = (value) => {
    writeGen++;
    cache = null;
    lastLoggedCorruptSig = null;
    const payload = serialize(value);
    if (asyncJsonWriter) {
      hasPendingWrite = true;
      pendingValue = value;
      asyncJsonWriter.enqueue(statePath, payload);
    } else {
      writeJSON(statePath, payload);
    }
  };

  const flush = () => (asyncJsonWriter ? asyncJsonWriter.flush(statePath) : Promise.resolve());

  return { read, readAsync, write, flush };
};

module.exports = { createStatJsonStore, fileSignature };
