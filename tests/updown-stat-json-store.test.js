// @ts-check
'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStatJsonStore, fileSignature } = require('../src/updown/stat-json-store');

const readJSON = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d);
const writeJSON = (p, d) => fs.writeFileSync(p, JSON.stringify(d));

const bumpMtime = (targetPath, offsetMs = 2_000) => {
  const st = fs.statSync(targetPath);
  const next = new Date(st.mtimeMs + offsetMs);
  fs.utimesSync(targetPath, next, next);
};

describe('createStatJsonStore', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let statePath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stat-json-store-'));
    statePath = path.join(tmpDir, 'state.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('builds fileSignature from bigint dev, ino, size, mtimeNs, and ctimeNs', () => {
    fs.writeFileSync(statePath, JSON.stringify({ items: [1] }));
    const stat = fs.statSync(statePath, { bigint: true });
    assert.equal(
      fileSignature(stat),
      `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    );
  });

  describe('sync read() caching and quarantine', () => {
    it('reuses cached sync reads when cacheSyncReads is true and invalidates on metadata changes, unlink, and write', (t) => {
      let readCalls = 0;
      const store = createStatJsonStore({
        statePath,
        readJSON: (p, d) => {
          readCalls++;
          return readJSON(p, d);
        },
        writeJSON,
        emptyValue: () => /** @type {number[]} */ ([]),
        extract: (parsed) => (Array.isArray(parsed?.items) ? parsed.items : []),
        serialize: (items) => ({ items }),
        cacheSyncReads: true,
      });

      assert.deepEqual(store.read(), []);
      assert.equal(readCalls, 0);

      fs.writeFileSync(statePath, JSON.stringify({ items: [10] }));
      fs.utimesSync(statePath, 1000, 1000);
      assert.deepEqual(store.read(), [10]);
      assert.equal(readCalls, 1);

      // Warm cache hit
      assert.deepEqual(store.read(), [10]);
      assert.equal(readCalls, 1);

      // Same size, different mtime
      fs.writeFileSync(statePath, JSON.stringify({ items: [20] }));
      fs.utimesSync(statePath, 2000, 2000);
      assert.deepEqual(store.read(), [20]);
      assert.equal(readCalls, 2);

      // Same mtime, different size
      fs.writeFileSync(statePath, JSON.stringify({ items: [200] }));
      fs.utimesSync(statePath, 2000, 2000);
      assert.deepEqual(store.read(), [200]);
      assert.equal(readCalls, 3);

      // Unlink clears cache
      fs.unlinkSync(statePath);
      assert.deepEqual(store.read(), []);

      // Re-create and verify write() invalidates even when stat metadata is mocked unchanged
      store.write([1]);
      const realStatSync = fs.statSync;
      const fixedStat = realStatSync(statePath, { bigint: true });
      t.mock.method(fs, 'statSync', (p, ...args) => (p === statePath ? fixedStat : realStatSync(p, ...args)));
      assert.deepEqual(store.read(), [1]);
      const callsBeforeWrite = readCalls;
      store.write([2]);
      assert.deepEqual(store.read(), [2]);
      assert.equal(readCalls, callsBeforeWrite + 1);
    });

    it('always re-reads from disk when cacheSyncReads is false and quarantines corrupt files', () => {
      let readCalls = 0;
      const errors = [];
      const store = createStatJsonStore({
        statePath,
        readJSON: (p, d) => {
          readCalls++;
          return readJSON(p, d);
        },
        writeJSON,
        logger: { warn: () => {}, error: (...args) => errors.push(args) },
        emptyValue: () => /** @type {any} */ (null),
        extract: (parsed) => parsed?.held ?? null,
        serialize: (held) => ({ held }),
        cacheSyncReads: false,
      });

      fs.writeFileSync(statePath, JSON.stringify({ held: { id: 1 } }));
      assert.deepEqual(store.read(), { id: 1 });
      assert.deepEqual(store.read(), { id: 1 });
      assert.equal(readCalls, 2);

      fs.writeFileSync(statePath, '{corrupt');
      assert.equal(store.read(), null);
      assert.equal(fs.existsSync(statePath), false);
      assert.ok(fs.readdirSync(tmpDir).some((f) => f.startsWith('state.json.corrupt-')));
      assert.equal(errors.length, 1);
    });
  });

  describe('async readAsync() caching and metadata invalidation', () => {
    it('hits cache on unchanged stat and invalidates on mtime, size, inode replacement, and ENOENT', async (t) => {
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        emptyValue: () => /** @type {any} */ (null),
        extract: (parsed) => parsed?.value ?? null,
        serialize: (value) => ({ value }),
      });

      const readSpy = t.mock.method(fs.promises, 'readFile');

      // Missing file returns emptyValue without readFile
      assert.equal(await store.readAsync(), null);
      assert.equal(readSpy.mock.callCount(), 0);

      // Cold read populates cache
      fs.writeFileSync(statePath, JSON.stringify({ value: 'aaaa' }));
      assert.equal(await store.readAsync(), 'aaaa');
      assert.equal(readSpy.mock.callCount(), 1);

      // Warm cache hit
      assert.equal(await store.readAsync(), 'aaaa');
      assert.equal(readSpy.mock.callCount(), 1);

      // Equal-size atomic rename (new inode) invalidates cache
      const replacement = `${statePath}.tmp`;
      fs.writeFileSync(replacement, JSON.stringify({ value: 'bbbb' }));
      fs.renameSync(replacement, statePath);
      assert.equal(await store.readAsync(), 'bbbb');
      assert.equal(readSpy.mock.callCount(), 2);

      // Mtime change invalidates cache
      fs.writeFileSync(statePath, JSON.stringify({ value: 'cccc' }));
      bumpMtime(statePath);
      assert.equal(await store.readAsync(), 'cccc');
      assert.equal(readSpy.mock.callCount(), 3);

      // ENOENT clears cache
      fs.rmSync(statePath);
      assert.equal(await store.readAsync(), null);
    });
  });

  describe('pending async writes and flush()', () => {
    it('returns pending non-null and null payloads uniformly while asyncJsonWriter is pending', async (t) => {
      let pending = false;
      /** @type {any[]} */
      const enqueued = [];
      let flushedPath = null;
      const fakeWriter = {
        enqueue: (fp, payload) => {
          pending = true;
          enqueued.push({ fp, payload });
        },
        isPending: () => pending,
        flush: async (fp) => {
          flushedPath = fp;
          pending = false;
        },
      };

      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        asyncJsonWriter: /** @type {any} */ (fakeWriter),
        emptyValue: () => /** @type {any} */ (null),
        extract: (parsed) => parsed?.held ?? null,
        serialize: (held) => ({ held }),
      });

      // Seed disk with an existing contract
      fs.writeFileSync(statePath, JSON.stringify({ held: { id: 'disk' } }));

      const readSpy = t.mock.method(fs.promises, 'readFile');

      // Pending write of a non-null payload bypasses disk
      store.write({ id: 'pending' });
      assert.deepEqual(store.read(), { id: 'pending' });
      assert.deepEqual(await store.readAsync(), { id: 'pending' });
      assert.equal(readSpy.mock.callCount(), 0);

      // Pending write of a null payload ALSO bypasses disk (hasPendingWrite guard)
      store.write(null);
      assert.equal(store.read(), null);
      assert.equal(await store.readAsync(), null);
      assert.equal(readSpy.mock.callCount(), 0);

      // After flush clears pending, reads observe disk again
      await store.flush();
      assert.equal(flushedPath, statePath);
      assert.deepEqual(await store.readAsync(), { id: 'disk' });
      assert.equal(readSpy.mock.callCount(), 1);
      assert.equal(enqueued.length, 2);
    });

    it('returns pending write enqueued mid-readAsync', async (t) => {
      let pending = false;
      const fakeWriter = {
        enqueue: () => { pending = true; },
        isPending: () => pending,
        flush: async () => { pending = false; },
      };

      fs.writeFileSync(statePath, JSON.stringify({ items: ['disk'] }));
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        asyncJsonWriter: /** @type {any} */ (fakeWriter),
        emptyValue: () => /** @type {string[]} */ ([]),
        extract: (parsed) => (Array.isArray(parsed?.items) ? parsed.items : []),
        serialize: (items) => ({ items }),
      });

      const origReadFile = fs.promises.readFile.bind(fs.promises);
      let intercepted = false;
      t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
        const content = await origReadFile(p, ...args);
        if (!intercepted && p === statePath) {
          intercepted = true;
          store.write(['pending']);
        }
        return content;
      });

      assert.deepEqual(await store.readAsync(), ['pending']);
      assert.equal(intercepted, true);
    });

    it('resolves flush() cleanly when no asyncJsonWriter is configured', async () => {
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        emptyValue: () => null,
        extract: (parsed) => parsed?.v ?? null,
        serialize: (v) => ({ v }),
      });
      await assert.doesNotReject(() => store.flush());
    });
  });

  describe('treatBlankAsEmpty flag', () => {
    it('treats blank content as empty and caches it when treatBlankAsEmpty is true', async (t) => {
      const errors = [];
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        logger: { warn: () => {}, error: (...args) => errors.push(args) },
        emptyValue: () => /** @type {string[]} */ ([]),
        extract: (parsed) => (Array.isArray(parsed?.items) ? parsed.items : []),
        serialize: (items) => ({ items }),
        treatBlankAsEmpty: true,
      });

      fs.writeFileSync(statePath, '   \n\t  ');
      const readSpy = t.mock.method(fs.promises, 'readFile');
      assert.deepEqual(await store.readAsync(), []);
      assert.deepEqual(await store.readAsync(), []);
      assert.equal(readSpy.mock.callCount(), 1);
      assert.equal(errors.length, 0);
    });

    it('treats blank content as unreadable JSON when treatBlankAsEmpty is false', async () => {
      const errors = [];
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        logger: { warn: () => {}, error: (...args) => errors.push(args) },
        emptyValue: () => /** @type {any} */ (null),
        extract: (parsed) => parsed?.held ?? null,
        serialize: (held) => ({ held }),
        treatBlankAsEmpty: false,
      });

      fs.writeFileSync(statePath, '   \n');
      assert.equal(await store.readAsync(), null);
      assert.equal(await store.readAsync(), null);
      assert.equal(errors.length, 1);
      assert.match(errors[0][0], /state\.json is unreadable/);
      assert.equal(fs.existsSync(statePath), true);
    });
  });

  describe('retryOnConcurrentChange flag', () => {
    it('retries once on concurrent write when retryOnConcurrentChange is true', async (t) => {
      fs.writeFileSync(statePath, JSON.stringify({ held: { version: 1 } }));
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        emptyValue: () => /** @type {any} */ (null),
        extract: (parsed) => parsed?.held ?? null,
        serialize: (held) => ({ held }),
        retryOnConcurrentChange: true,
      });

      const origReadFile = fs.promises.readFile.bind(fs.promises);
      let overlapped = false;
      t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
        const content = await origReadFile(p, ...args);
        if (!overlapped && p === statePath) {
          overlapped = true;
          store.write({ version: 2 });
        }
        return content;
      });

      assert.deepEqual(await store.readAsync(), { version: 2 });
      assert.equal(overlapped, true);
      assert.deepEqual(await store.readAsync(), { version: 2 });
    });

    it('retries once on transient ENOENT during readFile when retryOnConcurrentChange is true', async (t) => {
      fs.writeFileSync(statePath, JSON.stringify({ held: { version: 1 } }));
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        emptyValue: () => /** @type {any} */ (null),
        extract: (parsed) => parsed?.held ?? null,
        serialize: (held) => ({ held }),
        retryOnConcurrentChange: true,
      });

      const origReadFile = fs.promises.readFile.bind(fs.promises);
      let simulatedEnoent = false;
      t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
        if (!simulatedEnoent && p === statePath) {
          simulatedEnoent = true;
          fs.writeFileSync(statePath, JSON.stringify({ held: { version: 3 } }));
          bumpMtime(statePath);
          const err = /** @type {NodeJS.ErrnoException} */ (new Error('ENOENT'));
          err.code = 'ENOENT';
          throw err;
        }
        return origReadFile(p, ...args);
      });

      assert.deepEqual(await store.readAsync(), { version: 3 });
      assert.equal(simulatedEnoent, true);
    });

    it('does not retry valid read on concurrent write when retryOnConcurrentChange is false, and does not poison cache', async (t) => {
      fs.writeFileSync(statePath, JSON.stringify({ items: [1] }));
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        emptyValue: () => /** @type {number[]} */ ([]),
        extract: (parsed) => (Array.isArray(parsed?.items) ? parsed.items : []),
        serialize: (items) => ({ items }),
        retryOnConcurrentChange: false,
      });

      const origReadFile = fs.promises.readFile.bind(fs.promises);
      let overlapped = false;
      t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
        const content = await origReadFile(p, ...args);
        if (!overlapped && p === statePath) {
          overlapped = true;
          store.write([2]);
        }
        return content;
      });

      assert.deepEqual(await store.readAsync(), [1]);
      assert.equal(overlapped, true);
      // Cache was not poisoned by the stale concurrent read
      assert.deepEqual(await store.readAsync(), [2]);
    });
  });

  describe('corrupt files on readAsync()', () => {
    it('leaves invalid JSON and non-object JSON untouched and deduplicates logs per signature', async () => {
      /** @type {any[][]} */
      const errors = [];
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        logger: { warn: () => {}, error: (...args) => errors.push(args) },
        emptyValue: () => /** @type {string[]} */ ([]),
        extract: (parsed) => (Array.isArray(parsed?.items) ? parsed.items : []),
        serialize: (items) => ({ items }),
      });

      fs.writeFileSync(statePath, '{not valid json');
      assert.deepEqual(await store.readAsync(), []);
      assert.deepEqual(await store.readAsync(), []);
      assert.equal(errors.length, 1);
      assert.match(
        errors[0][0],
        /^❌ state\.json is unreadable \(.+\); leaving file untouched on read-only async GET and using defaults$/,
      );
      assert.equal(errors[0][1].filePath, statePath);
      assert.equal(fs.existsSync(statePath), true);
      assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.includes('.corrupt-')), []);

      // Non-object JSON (array) with new signature logs once with 'not a JSON object'
      fs.writeFileSync(statePath, '[1, 2, 3]');
      bumpMtime(statePath);
      assert.deepEqual(await store.readAsync(), []);
      assert.deepEqual(await store.readAsync(), []);
      assert.equal(errors.length, 2);
      assert.equal(
        errors[1][0],
        '❌ state.json is unreadable (not a JSON object); leaving file untouched on read-only async GET and using defaults',
      );
      assert.deepEqual(errors[1][1], { filePath: statePath, error: 'not a JSON object' });
    });

    it('retries once when corrupt bytes are replaced with valid JSON mid-read without logging or quarantining', async (t) => {
      const errors = [];
      const store = createStatJsonStore({
        statePath,
        readJSON,
        writeJSON,
        logger: { warn: () => {}, error: (...args) => errors.push(args) },
        emptyValue: () => /** @type {string[]} */ ([]),
        extract: (parsed) => (Array.isArray(parsed?.items) ? parsed.items : []),
        serialize: (items) => ({ items }),
        retryOnConcurrentChange: false,
      });

      fs.writeFileSync(statePath, '{corrupt');
      const origReadFile = fs.promises.readFile.bind(fs.promises);
      let replaced = false;
      t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
        const content = await origReadFile(p, ...args);
        if (!replaced && p === statePath) {
          replaced = true;
          fs.writeFileSync(statePath, JSON.stringify({ items: ['restored'] }));
          bumpMtime(statePath);
        }
        return content;
      });

      assert.deepEqual(await store.readAsync(), ['restored']);
      assert.equal(replaced, true);
      assert.equal(errors.length, 0);
      assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.includes('.corrupt-')), []);
    });
  });
});
