'use strict';

// One-shot restore for tests, composed from the production path
// (`stageRestore` then `applyStaged`). Production has no one-shot form.
const restoreBackup = async (filename, options = {}) => {
  const { stageRestore, applyStaged } = require('../../src/backup/backup-service');
  const result = await stageRestore(filename, options);
  if (result.ok === false) {
    return { success: false, error: result.error, ...(result.code && { code: result.code }) };
  }
  return applyStaged(result.handle);
};

module.exports = { restoreBackup };
