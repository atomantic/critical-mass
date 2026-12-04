// @ts-check
const fs = require('fs');
const path = require('path');
const exchanges = require('./exchanges');
const { DATA_DIR } = require('./paths');

const IGNORED_CHMOD_ERRORS = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM']);

/** Tighten existing credential files without making startup depend on chmod support. */
const tightenCredentialFileModes = (dataDir = DATA_DIR) => {
  const files = [
    ...exchanges.map(({ name }) => `${name}-keys.json`),
    'providers.json',
    'operator-auth.json',
    'config.json',
  ];
  for (const filename of files) {
    const file = path.join(dataDir, filename);
    if (!fs.existsSync(file)) continue;
    try {
      fs.chmodSync(file, 0o600);
    } catch (error) {
      if (!IGNORED_CHMOD_ERRORS.has(/** @type {NodeJS.ErrnoException} */ (error).code || '')) throw error;
    }
  }
};

module.exports = { tightenCredentialFileModes };
