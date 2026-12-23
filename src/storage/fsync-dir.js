// @ts-check
const fs = require('fs');

/**
 * Flush directory metadata after creating or renaming entries. Some platforms
 * do not support opening or syncing directories; callers may also preserve a
 * best-effort contract that suppresses every directory-sync error.
 * @param {string} dir - Directory to flush
 * @param {{ignoreAllErrors?: boolean}} [options]
 * @returns {void}
 */
const fsyncDir = (dir, { ignoreAllErrors = false } = {}) => {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') throw err;
      }
    }
  }
};

/**
 * Async sibling of fsyncDir: flushes directory metadata on a libuv worker
 * thread without blocking the event loop. Preserves the same EINVAL / EPERM
 * and best-effort error handling.
 * @param {string} dir - Directory to flush
 * @param {{ignoreAllErrors?: boolean}} [options]
 * @returns {Promise<void>}
 */
const fsyncDirAsync = async (dir, { ignoreAllErrors = false } = {}) => {
  let fh;
  try {
    fh = await fs.promises.open(dir, 'r');
    await fh.sync();
  } catch (err) {
    if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') throw err;
  } finally {
    if (fh !== undefined) {
      try {
        await fh.close();
      } catch (err) {
        if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') throw err;
      }
    }
  }
};

module.exports = { fsyncDir, fsyncDirAsync };
