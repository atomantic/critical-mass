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
  let syncError;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') syncError = err;
  }
  let closeError;
  if (fd !== undefined) {
    try {
      fs.closeSync(fd);
    } catch (err) {
      if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') closeError = err;
    }
  }
  if (syncError) throw syncError;
  if (closeError) throw closeError;
};

/**
 * Flush directory metadata asynchronously after creating or renaming entries.
 * Matches fsyncDir's EINVAL/EPERM and ignoreAllErrors contract.
 * @param {string} dir - Directory to flush
 * @param {{ignoreAllErrors?: boolean}} [options]
 * @returns {Promise<void>}
 */
const fsyncDirAsync = async (dir, { ignoreAllErrors = false } = {}) => {
  let handle;
  let syncError;
  try {
    handle = await fs.promises.open(dir, 'r');
    await handle.sync();
  } catch (err) {
    if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') syncError = err;
  }
  let closeError;
  if (handle !== undefined) {
    try {
      await handle.close();
    } catch (err) {
      if (!ignoreAllErrors && err.code !== 'EINVAL' && err.code !== 'EPERM') closeError = err;
    }
  }
  if (syncError) throw syncError;
  if (closeError) throw closeError;
};

module.exports = { fsyncDir, fsyncDirAsync };
