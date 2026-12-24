// @ts-check
/**
 * Shared test helper composing the production async fund-state snapshot API
 * (capture -> finalize -> optional retention prune) for test fixtures.
 */
const {
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  pruneFundStateBackupsAsync,
} = require('../../src/backup/backup-service');

/**
 * Create a fund-state snapshot via the production async pipeline.
 * @param {{paths?: {dataDir?: string, baseConfigFile?: string}, now?: Date, maxBackups?: number}} [options]
 * @returns {Promise<{success: boolean, snapshotId?: string, createdAt?: string, funds?: Array<Object>, files?: number, sizeBytes?: number, pruned?: number, remaining?: number, error?: string, code?: string}>}
 */
const createFundStateBackupAsync = async ({ paths, now, maxBackups } = {}) => {
  const snapped = await snapshotFundStateBackupAsync({ paths, now });
  if (snapped.success === false) return snapped;
  if (!snapped.snapshot) {
    return {
      success: true,
      createdAt: snapped.createdAt,
      funds: snapped.funds,
      files: snapped.files,
      pruned: snapped.pruned,
    };
  }
  const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
  if (!finalized.success) return finalized;
  if (maxBackups !== undefined) {
    const pruned = await pruneFundStateBackupsAsync(maxBackups, { paths });
    return { ...finalized, pruned: pruned.pruned, remaining: pruned.remaining };
  }
  return finalized;
};

module.exports = { createFundStateBackupAsync };
