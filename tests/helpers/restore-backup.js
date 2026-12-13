'use strict';

// One-shot restore for tests, composed from the production path
// (`stageRestore` then `applyStagedAsync`). Production has no one-shot form.
const restoreBackup = async (filename, options = {}) => {
  const { stageRestore, applyStagedAsync } = require('../../src/backup/backup-service');
  const result = await stageRestore(filename, options);
  if (result.ok === false) {
    return { success: false, error: result.error, ...(result.code && { code: result.code }) };
  }
  return applyStagedAsync(result.handle);
};

module.exports = { restoreBackup };
