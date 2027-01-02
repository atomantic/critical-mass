// @ts-check
/**
 * Append-only JSONL writers for the BTC feed. The directory is created only when an
 * append finds it missing: the recorders append every second, and a mkdir per line
 * was 86,400 syscalls a day. A directory removed while running (a restore) is
 * recreated by the next append.
 */

const fs = require('node:fs');
const path = require('node:path');
const { trackPendingWrite } = require('../storage/pending-writes');

/**
 * @param {string} label the pending-write label a restore drains
 * @returns {(file: string, line: string) => Promise<void>}
 */
const createLineAppender = (label) => (file, line) => trackPendingWrite(label, async () => {
  try {
    await fs.promises.appendFile(file, line, { mode: 0o600 });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.appendFile(file, line, { mode: 0o600 });
  }
});

module.exports = { createLineAppender };
