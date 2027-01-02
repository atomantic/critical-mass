// @ts-check
/**
 * Per-file coalescing async JSON writer.
 *
 * Serializes writes per target file path, coalesces superseding snapshots to
 * the latest payload while a flush is in flight, and registers every active
 * flush with `trackPendingWrite` so backup/restore drains and shutdown waits
 * observe all queued and active writes.
 */

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./durable-write');
const { trackPendingWrite } = require('./pending-writes');

/**
 * @typedef {object} FileQueue
 * @property {Promise<void> | null} inFlight
 * @property {boolean} hasPending
 * @property {string | null} pendingPayload
 * @property {((err: Error, filepath: string) => void) | null} pendingOnError
 * @property {unknown} lastError
 */

/**
 * Default durable async JSON payload writer.
 * @param {string} filepath
 * @param {string} payload
 * @param {{ mode?: number }} [options]
 * @returns {Promise<void>}
 */
const defaultWritePayload = async (filepath, payload, options) => {
  await fs.promises.mkdir(path.dirname(filepath), { recursive: true });
  await atomicWrite(filepath, payload, options);
};

/**
 * Create a per-file coalescing async JSON writer.
 * @param {{
 *   writePayload?: (filepath: string, payload: string) => Promise<void>,
 *   labelPrefix?: string,
 *   onError?: (err: Error, filepath: string) => void,
 *   space?: number | string | null,
 *   mode?: number,
 * }} [options]
 */
const createAsyncJsonWriter = ({
  writePayload,
  labelPrefix = 'json-write',
  onError,
  space = 2,
  mode,
} = {}) => {
  const writeOptions = mode !== undefined ? { mode } : undefined;
  const persistPayload = writePayload
    ?? ((filepath, payload) => defaultWritePayload(filepath, payload, writeOptions));
  /** @type {Map<string, FileQueue>} */
  const queues = new Map();

  /**
   * @param {string} filepath
   * @param {FileQueue} entry
   */
  const startPump = (filepath, entry) => {
    if (entry.inFlight) return;
    const run = trackPendingWrite(`${labelPrefix}:${path.basename(filepath)}`, async () => {
      try {
        while (entry.hasPending) {
          const payload = /** @type {string} */ (entry.pendingPayload);
          const callOnError = entry.pendingOnError;
          entry.hasPending = false;
          entry.pendingPayload = null;
          entry.pendingOnError = null;
          try {
            await persistPayload(filepath, payload);
            entry.lastError = null;
          } catch (err) {
            entry.lastError = err;
            const errorObj = err instanceof Error ? err : new Error(String(err));
            callOnError?.(errorObj, filepath);
            onError?.(errorObj, filepath);
          }
        }
      } finally {
        entry.inFlight = null;
        if (entry.hasPending) {
          startPump(filepath, entry);
        } else if (!entry.lastError) {
          queues.delete(filepath);
        }
      }
    });
    entry.inFlight = run;
  };

  /**
   * Snapshot `data` synchronously and enqueue an asynchronous durable write.
   * Supersedes any unstarted queued payload for the same `filepath`.
   * @param {string} filepath
   * @param {*} data
   * @param {{ onError?: (err: Error, filepath: string) => void }} [options]
   */
  const enqueue = (filepath, data, options) => {
    const payload = space ? JSON.stringify(data, null, space) : JSON.stringify(data);
    let entry = queues.get(filepath);
    if (!entry) {
      entry = {
        inFlight: null,
        hasPending: false,
        pendingPayload: null,
        pendingOnError: null,
        lastError: null,
      };
      queues.set(filepath, entry);
    }
    entry.hasPending = true;
    entry.pendingPayload = payload;
    entry.pendingOnError = options?.onError ?? null;
    startPump(filepath, entry);
  };

  /**
   * Wait until queued and active writes settle.
   * Rejects if the last write for the flushed file(s) failed.
   * @param {string} [filepath]
   * @returns {Promise<void>}
   */
  const flush = async (filepath) => {
    if (filepath === undefined) {
      const paths = [...queues.keys()];
      /** @type {unknown[]} */
      const errors = [];
      for (const fp of paths) {
        try {
          await flush(fp);
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length) throw errors[0];
      return;
    }
    const entry = queues.get(filepath);
    if (!entry) return;
    while (entry.inFlight) {
      await entry.inFlight;
    }
    if (entry.lastError) {
      const err = entry.lastError;
      entry.lastError = null;
      if (!entry.hasPending && !entry.inFlight) queues.delete(filepath);
      throw err;
    }
  };

  /**
   * True while a file has an in-flight or queued write.
   * @param {string} filepath
   * @returns {boolean}
   */
  const isPending = (filepath) => {
    const entry = queues.get(filepath);
    return Boolean(entry && (entry.inFlight || entry.hasPending));
  };

  return { enqueue, flush, isPending };
};

module.exports = { createAsyncJsonWriter };
