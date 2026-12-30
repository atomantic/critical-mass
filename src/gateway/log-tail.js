// @ts-check
/**
 * Follow log files that another process appends to: replay the last lines,
 * then deliver new ones. Polling (rather than `fs.watch`) works the same on
 * bind mounts, and covers a file that does not exist yet, is truncated by
 * src/gateway/log-rotator.js, or is replaced.
 */
const fs = require('node:fs/promises');
const { StringDecoder } = require('node:string_decoder');

const POLL_MS = 250;
const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

/**
 * Offset where the last `lines` lines start, read backwards from the end so a
 * 20 MiB log is not loaded whole. A newline byte is never part of a multi-byte
 * UTF-8 character.
 * @param {import('node:fs/promises').FileHandle} handle @param {number} size @param {number} lines
 * @param {() => boolean} isOutdated Ends the search early; the result is then meaningless.
 */
async function findTailStart(handle, size, lines, isOutdated) {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  let remaining = lines;
  for (let end = size; end > 0 && !isOutdated();) {
    const start = Math.max(0, end - CHUNK_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, end - start, start);
    for (let i = bytesRead - 1; i >= 0; i--) {
      // The final newline ends the last line; it does not start another.
      if (buffer[i] !== NEWLINE || start + i === size - 1) continue;
      remaining -= 1;
      if (remaining === 0) return start + i + 1;
    }
    end = start;
  }
  return 0;
}

/**
 * @template T
 * @param {{
 *   files: { file: string, type: T }[], lines: number,
 *   onLines: (type: T, lines: string[]) => void,
 *   onError: (error: NodeJS.ErrnoException) => void, pollMs?: number
 * }} options `onError` is called at most once, when following has ended, and never after `stop()`.
 *   An unfinished line longer than a chunk is delivered in pieces.
 */
function createLogTail({ files, lines, onLines, onError, pollMs = POLL_MS }) {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const sources = files.map(({ file, type }) => ({ file, type, ino: 0, offset: 0, partial: '', decoder: new StringDecoder('utf8') }));
  let stopped = false;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;

  /** @param {typeof sources[number]} source */
  function restartFromTop(source) {
    source.offset = 0;
    source.partial = '';
    source.decoder = new StringDecoder('utf8');
  }

  /** @param {typeof sources[number]} source @param {boolean} replay */
  async function readNew(source, replay) {
    if (stopped) return;
    let handle;
    try {
      // Ask the open file, so a replacement cannot slip in between the size and the reads.
      handle = await fs.open(source.file, 'r');
      const { ino, size } = await handle.stat();
      if (ino !== source.ino || size < source.offset) restartFromTop(source);
      source.ino = ino;
      if (size === source.offset) return;
      const { decoder } = source;
      const isOutdated = () => stopped || source.decoder !== decoder; // restartFromTop() replaces it.
      if (replay) {
        const start = await findTailStart(handle, size, lines, isOutdated);
        if (isOutdated()) return;
        source.offset = start;
      }
      while (source.offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK_BYTES, size - source.offset), source.offset);
        if (isOutdated()) return;
        if (bytesRead === 0) {
          restartFromTop(source); // Truncated since stat(): it may outgrow the old offset by the next poll.
          return;
        }
        source.offset += bytesRead;
        const parts = (source.partial + decoder.write(buffer.subarray(0, bytesRead))).split('\n');
        source.partial = parts.pop() ?? '';
        if (source.partial.length > CHUNK_BYTES) {
          parts.push(source.partial);
          source.partial = '';
        }
        if (parts.length > 0) onLines(source.type, parts);
      }
    } catch (error) {
      // Not created yet, or removed: whatever appears next is all new.
      if (error.code !== 'ENOENT') throw error;
      restartFromTop(source);
    } finally {
      await handle?.close();
    }
  }

  async function follow() {
    // Replay the file written last at the end, next to the new lines.
    const modified = new Map(await Promise.all(sources.map(async (source) => /** @type {const} */ (
      [source, await fs.stat(source.file).then(({ mtimeMs }) => mtimeMs, () => 0)]))));
    sources.sort((a, b) => (modified.get(a) ?? 0) - (modified.get(b) ?? 0));
    for (let replay = true; !stopped; replay = false) {
      for (const source of sources) await readNew(source, replay);
      if (stopped) return;
      await new Promise((resolve) => { timer = setTimeout(resolve, pollMs); });
    }
  }

  follow().catch((error) => {
    if (stopped) return;
    stopped = true;
    onError(error);
  });

  return {
    /** Call in the same tick as emptying a file: between two polls it can grow past the old offset. @param {string} file */
    fileEmptied(file) {
      sources.filter((source) => source.file === file).forEach(restartFromTop);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

module.exports = { createLogTail };
