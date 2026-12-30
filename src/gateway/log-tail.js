// @ts-check
/**
 * Follow log files that another process appends to: replay the last lines,
 * then deliver new ones. Polling (rather than `fs.watch`) works the same on
 * bind mounts, and covers a file that does not exist yet, is truncated by
 * src/gateway/log-rotator.js, or is replaced.
 */
const { open, stat } = require('node:fs/promises');
const { StringDecoder } = require('node:string_decoder');

const POLL_MS = 250;
const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

/**
 * Offset where the last `lines` lines start, read backwards from the end so a
 * 20 MiB log is not loaded whole. A newline byte is never part of a multi-byte
 * UTF-8 character.
 * @param {import('node:fs/promises').FileHandle} handle @param {number} size @param {number} lines
 */
async function findTailStart(handle, size, lines) {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  let remaining = lines;
  for (let end = size; end > 0;) {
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
    let handle;
    try {
      const { ino, size } = await stat(source.file);
      if (ino !== source.ino || size < source.offset) restartFromTop(source);
      source.ino = ino;
      if (size === source.offset) return;
      const { decoder } = source; // Replaced by restartFromTop(), which makes this read outdated.
      handle = await open(source.file, 'r');
      if (replay) {
        const start = await findTailStart(handle, size, lines);
        if (source.decoder !== decoder) return;
        source.offset = start;
      }
      while (!stopped && source.offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK_BYTES, size - source.offset), source.offset);
        // Truncated since stat(): the next poll starts over.
        if (bytesRead === 0 || stopped || source.decoder !== decoder) return;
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
      [source, await stat(source.file).then(({ mtimeMs }) => mtimeMs, () => 0)]))));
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
    /** Call in the same tick as emptying the files: between two polls they can grow past the old offset. */
    filesEmptied() {
      sources.forEach(restartFromTop);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

module.exports = { createLogTail };
