// @ts-check
/**
 * Settings Routes: Aggressiveness Presets, Notifications, Backups
 */

const { getNotificationConfig, updateNotificationConfigAsync, getAggressivenessPresets, updateAggressivenessPresetsAsync, getBackupConfig, updateBackupConfigAsync, maskSecret, isMaskedSecret, getConfiguredExchanges, invalidateConfigCache } = require('../config/config-utils');
const {
  snapshotBackup,
  finalizeBackup,
  createBackup,
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  listBackups,
  listFundStateBackupsAsync,
  deleteBackupAsync,
  pruneBackups,
  pruneFundStateBackupsAsync,
  applyStagedAsync,
  restoreFundStateBackupAsync,
  stageRestore,
  checkFundStateRestorePreconditionsAsync,
  inspectFundStateSnapshotDiffAsync,
  isSafeFundStateSegment,
  inspectBackup,
} = require('../backup/backup-service');
const { createContextLogger } = require('../logger');
const { resetNotifierStateCache } = require('../gateway/daily-summary');
const { performRestore } = require('../backup/restore-coordinator');
const { withExchangesPausedForBackup } = require('../backup/backup-coordinator');
const { drainPendingWrites } = require('../storage/pending-writes');
const { validateConfigUpdate } = require('../schema-validate');
const { BACKUP_CONFIG_SCHEMA } = require('../config/settings/backup');
const { NOTIFICATION_CONFIG_SCHEMA } = require('../config/settings/notification');
const { PRESETS_CONFIG_SCHEMA, PresetValidationError } = require('../config/settings/aggressiveness');
const { asyncRoute, sendValidationErrors } = require('./route-utils');

/**
 * Context logger for the settings routes. These endpoints are global (presets,
 * notifications, backups) rather than market-scoped, so `route` is the
 * distinguishing context and no exchange/pair is fabricated.
 * @param {string} route - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const settingsLogger = (route) => createContextLogger({
  module: 'settings-routes',
  route,
});

/**
 * @param {import('./route-utils').RouteRegistrar} app
 * @param {{notifier: Object, exchangeIPCMap: Object, rescheduleBackupTimer: Function, runBackup: Function, getGatewayWriters?: () => ReturnType<typeof import('../gateway/gateway-features').createGatewayWriters>, candleCache?: Object, getBackupSchedulerStatus?: Function, clearBackupFailure?: () => void, clearFundStateBackupFailure?: () => void, createRecoveryPoint?: () => Promise<{success: boolean, filename?: string, error?: string}>, stageRestore?: Function, applyStaged?: Function}} deps
 */
module.exports = (app, deps) => {
  const { notifier, exchangeIPCMap, rescheduleBackupTimer, candleCache, runBackup, getBackupSchedulerStatus, clearBackupFailure, clearFundStateBackupFailure } = deps;
  // Both restore paths archive the live data after draining the affected writers, before
  // replacing it, so a wrong restore can be undone from the Backups page.
  // Not pruned here: the next scheduled backup applies the retention count.
  // Include telemetry for a full restore: an older archive can overwrite btc-feed/ or
  // updown/archive/, and every engine is already stopped.
  const createRecoveryPoint = deps.createRecoveryPoint || (() => createBackup({ includeTelemetry: true }));

  // A single-fund restore stops only its own exchange, so the others must be
  // held while the archive reads their files, or it captures torn state. It
  // never writes telemetry, so leaving that out keeps their pause short.
  const createFundRecoveryPoint = async (restoredExchange) => {
    /** @type {string[]} */
    const warnings = [];
    try {
      const snapped = await withExchangesPausedForBackup({
        exchanges: getConfiguredExchanges().filter((name) => name !== restoredExchange && exchangeIPCMap[name]),
        exchangeIPCMap,
        reason: 'backup pre-restore recovery',
        warnings,
        run: () => snapshotBackup(),
      });
      // Validation and publication read only the staged zip, so engines are already resumed.
      const archived = snapped.success === false ? snapped : await finalizeBackup(snapped.snapshot);
      return { ...archived, warnings };
    } catch (err) {
      return { success: false, error: err.message, warnings };
    }
  };
  const stageArchive = deps.stageRestore || stageRestore;
  const applyArchive = deps.applyStaged || applyStagedAsync;

  const getGatewayWriters = deps.getGatewayWriters ?? (() => []);

  // ============ Aggressiveness Presets ============

  app.get('/api/presets/aggressiveness', (req, res) => {
    const presets = getAggressivenessPresets();
    res.json({ success: true, presets });
  });

  app.put('/api/presets/aggressiveness', asyncRoute(async (req, res) => {
    const { value: updates, errors } = validateConfigUpdate(PRESETS_CONFIG_SCHEMA, req.body, { unknown: 'error' });
    if (errors.length > 0) return sendValidationErrors(res, errors);

    try {
      await updateAggressivenessPresetsAsync(updates);
    } catch (err) {
      if (!(err instanceof PresetValidationError)) throw err;
      return sendValidationErrors(res, err.errors);
    }
    settingsLogger('/api/presets/aggressiveness').info('ℹ️ 🔧 Aggressiveness presets updated', {
      action: 'update-presets',
      levels: Object.keys(updates),
    });
    const presets = getAggressivenessPresets();
    res.json({ success: true, presets });
  }));

  // ============ Notifications ============

  /**
   * The notification config a client sees: the bot token masked, plus the
   * server timezone (read-only metadata the hour fields are relative to).
   * GET answers with it and PUT returns it as `config`.
   */
  const notificationConfigResponse = () => {
    const config = getNotificationConfig();
    return {
      ...config,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      telegram: {
        ...config.telegram,
        botToken: maskSecret(config.telegram.botToken),
      },
    };
  };

  app.get('/api/notifications/config', (req, res) => {
    res.json(notificationConfigResponse());
  });

  app.put('/api/notifications/config', asyncRoute(async (req, res) => {
    const { value: updates, errors } = validateConfigUpdate(NOTIFICATION_CONFIG_SCHEMA, req.body, { unknown: 'error' });
    if (errors.length > 0) return sendValidationErrors(res, errors);

    // Server timezone is read-only response metadata, never configuration.
    delete updates.timezone;
    // Round-trip guard: GET /api/notifications/config masks the bot token.
    // If a client echoes the masked value back, drop it so the stored token
    // is preserved instead of being overwritten with the mask.
    if (isMaskedSecret(updates.telegram?.botToken)) delete updates.telegram.botToken;

    await updateNotificationConfigAsync(updates);
    notifier.updateConfig();
    res.json({ success: true, config: notificationConfigResponse() });
  }));

  app.post('/api/notifications/test', (req, res, next) => {
    const draft = req.body?.telegram;
    if (draft !== undefined) {
      const { value, errors } = validateConfigUpdate(NOTIFICATION_CONFIG_SCHEMA, { telegram: draft }, { unknown: 'error' });
      if (errors.length > 0) return sendValidationErrors(res, errors);
      if (isMaskedSecret(value.telegram?.botToken)) delete value.telegram.botToken;
      return notifier.sendTest(value.telegram)
        .then(result => res.json(result))
        .catch(next);
    }
    return notifier.sendTest()
      .then(result => res.json(result))
      .catch(next);
  });

  app.get('/api/notifications/stats', (req, res) => {
    res.json(notifier.getStats());
  });

  // ============ Backups ============

  app.get('/api/backups', asyncRoute(async (req, res) => {
    const [backups, fundStateBackups] = await Promise.all([
      listBackups(),
      listFundStateBackupsAsync({ cached: true, lightweight: true }),
    ]);
    const config = getBackupConfig();
    res.json({ success: true, backups, fundStateBackups, config, schedulerStatus: getBackupSchedulerStatus?.() ?? null });
  }));

  app.put('/api/backups/config', asyncRoute(async (req, res) => {
    const { value: updates, errors } = validateConfigUpdate(BACKUP_CONFIG_SCHEMA, req.body, { unknown: 'error' });
    if (errors.length > 0) return sendValidationErrors(res, errors);

    await updateBackupConfigAsync(updates);
    rescheduleBackupTimer();
    settingsLogger('/api/backups/config').info(`ℹ️ 💾 Backup config updated: enabled=${updates.enabled !== undefined ? updates.enabled : 'unchanged'}`, {
      action: 'update-backup-config',
      enabled: updates.enabled,
    });
    const config = getBackupConfig();
    res.json({ success: true, config });
  }));

  app.post('/api/backups', asyncRoute(async (req, res) => {
    const logger = settingsLogger('/api/backups');
    const config = getBackupConfig();
    logger.info('ℹ️ 💾 Manual backup triggered', { action: 'create-backup' });

    const result = await runBackup(
      'manual archive',
      () => snapshotBackup({ includePriceCache: config.includePriceCache }),
      {
        finalize: async (snapped) => {
          const archive = await finalizeBackup(snapped.snapshot);
          if (!archive.success) return archive;

          const sizeMB = (archive.sizeBytes / 1024 / 1024).toFixed(1);
          logger.info(`ℹ️ 💾 Manual backup created: ${archive.filename} (${sizeMB} MB)`, {
            action: 'create-backup',
            filename: archive.filename,
            sizeBytes: archive.sizeBytes,
          });

          try {
            const pruneResult = await pruneBackups(config.maxBackups);
            if (pruneResult.pruned > 0) {
              logger.info(`ℹ️ 💾 Pruned ${pruneResult.pruned} old backups, ${pruneResult.remaining} remaining`, {
                action: 'prune-backups',
                pruned: pruneResult.pruned,
                remaining: pruneResult.remaining,
              });
            }
          } catch (err) {
            logger.error(`❌ 💾 Backup created but retention pruning failed: ${err.message}`, { action: 'prune-backups' });
          }
          return archive;
        },
      },
    );
    if (!result.success) {
      const status = ['maintenance-in-progress', 'writers-not-quiesced'].includes(result.code) ? 409 : 500;
      return res.status(status).json(result);
    }

    clearBackupFailure?.();
    res.json(result);
  }));

  app.post('/api/backups/fund-state', asyncRoute(async (req, res) => {
    const logger = settingsLogger('/api/backups/fund-state');
    const rawExchange = req.body?.exchange;
    const rawPair = req.body?.pair;
    const hasExchange = rawExchange !== undefined && rawExchange !== null && rawExchange !== '';
    const hasPair = rawPair !== undefined && rawPair !== null && rawPair !== '';
    if (hasExchange !== hasPair) {
      return res.status(400).json({
        success: false,
        code: 'invalid-fund',
        error: 'Both exchange and pair must be provided for a single-fund snapshot',
      });
    }

    /** @type {{exchange: string, pair: string} | null} */
    let targetFund = null;
    if (hasExchange && hasPair) {
      const exchange = typeof rawExchange === 'string' ? rawExchange.trim() : '';
      const pair = typeof rawPair === 'string' ? rawPair.trim() : '';
      if (!isSafeFundStateSegment(exchange) || !isSafeFundStateSegment(pair)) {
        return res.status(400).json({
          success: false,
          code: 'invalid-fund',
          error: 'Invalid exchange or pair',
        });
      }
      targetFund = { exchange, pair };
    }

    const config = getBackupConfig();
    logger.info(
      targetFund
        ? `ℹ️ 💾 Manual fund-state snapshot triggered for ${targetFund.exchange}/${targetFund.pair}`
        : 'ℹ️ 💾 Manual fund-state snapshot triggered for all funds',
      {
        action: 'create-fund-state-snapshot',
        ...(targetFund ? { exchange: targetFund.exchange, pair: targetFund.pair } : {}),
      },
    );

    const result = await runBackup(
      targetFund ? `manual fund state (${targetFund.exchange}/${targetFund.pair})` : 'manual fund state',
      () => snapshotFundStateBackupAsync(targetFund ? { fund: targetFund } : {}),
      {
        stopGatewayWriters: false,
        ...(targetFund ? { exchanges: [targetFund.exchange] } : {}),
        finalize: async (snapped) => {
          if (!snapped.snapshot) return snapped;
          const published = await finalizeFundStateBackupAsync(snapped.snapshot);
          if (!published.success) return published;

          logger.info(
            `ℹ️ 💾 Manual fund-state snapshot created: ${published.snapshotId} (${published.files} files, ${published.funds?.length || 0} funds)`,
            {
              action: 'create-fund-state-snapshot',
              snapshotId: published.snapshotId,
              files: published.files,
              funds: published.funds?.length || 0,
            },
          );

          const pruneOptions = targetFund
            ? { scope: /** @type {const} */ ('single-fund'), fund: targetFund }
            : { scope: /** @type {const} */ ('fleet') };
          try {
            const pruneResult = await pruneFundStateBackupsAsync(config.fundStateMaxBackups, pruneOptions);
            if (pruneResult.pruned > 0) {
              logger.info(`ℹ️ 💾 Pruned ${pruneResult.pruned} old fund-state snapshots, ${pruneResult.remaining} remaining`, {
                action: 'prune-fund-state-snapshots',
                scope: pruneOptions.scope,
                ...(targetFund ? { exchange: targetFund.exchange, pair: targetFund.pair } : {}),
                pruned: pruneResult.pruned,
                remaining: pruneResult.remaining,
              });
            }
            return { ...published, pruned: pruneResult.pruned, remaining: pruneResult.remaining };
          } catch (err) {
            logger.error(`❌ 💾 Fund-state snapshot created but retention pruning failed: ${err.message}`, {
              action: 'prune-fund-state-snapshots',
              scope: pruneOptions.scope,
            });
            return published;
          }
        },
      },
    );

    if (!result.success) {
      const status = result.code === 'invalid-fund'
        ? 400
        : result.code === 'fund-not-found'
          ? 404
          : ['maintenance-in-progress', 'writers-not-quiesced', 'dca-import-pending'].includes(result.code)
            ? 409
            : 500;
      return res.status(status).json(result);
    }

    if (!targetFund) clearFundStateBackupFailure?.();
    res.json(result);
  }));

  // Pre-flight for the restore confirmation UI: reports whether the archive
  // carries a configuration manifest, which funds it would restore, and whether
  // it replays cleanly onto THIS machine's configuration — all without
  // touching a single destination file (issue #430).
  app.get('/api/backups/:filename/compatibility', asyncRoute(async (req, res) => {
    const result = await inspectBackup(req.params.filename);
    res.status(result.success ? 200 : 400).json(result);
  }));

  // Read-only pre-restore state diff for a per-fund snapshot: compares snapshot
  // accounting files against live fund files and checks restore preconditions
  // without stopping engines, acquiring locks, or writing to disk.
  app.get('/api/backups/fund-state/:snapshotId/:exchange/:pair/preview', asyncRoute(async (req, res) => {
    const { snapshotId, exchange, pair } = req.params;
    const result = await inspectFundStateSnapshotDiffAsync(snapshotId, exchange, pair);
    const status = result.success
      ? 200
      : result.code === 'snapshot-not-found'
        ? 404
        : 400;
    res.status(status).json(result);
  }));

  app.delete('/api/backups/:filename', asyncRoute(async (req, res) => {
    const { filename } = req.params;
    const result = await deleteBackupAsync(filename);
    if (!result.success) {
      return res.status(400).json(result);
    }
    settingsLogger('/api/backups/:filename').info(`ℹ️ 💾 Backup deleted: ${filename}`, {
      action: 'delete-backup',
      filename,
    });
    res.json({ success: true });
  }));

  // Fund-state snapshots contain only the non-reconstructable per-fund files
  // and are restored through the same writer-quiescence/transaction gate as a
  // full archive. The pair is explicit so an hourly snapshot cannot overwrite
  // another fund by accident.
  app.post('/api/backups/fund-state/:snapshotId/:exchange/:pair/restore', asyncRoute(async (req, res) => {
    const logger = settingsLogger('/api/backups/fund-state/:snapshotId/:exchange/:pair/restore');
    const { snapshotId, exchange, pair } = req.params;
    const filename = `${snapshotId}/${exchange}/${pair}`;
    const acceptMissingPlacementIntents = req.body?.acceptMissingPlacementIntents === true;
    const { status, body } = await performRestore({
      filename,
      force: req.body?.force === true,
      exchangeIPCMap,
      configuredExchanges: exchangeIPCMap[exchange] ? [exchange] : [],
      restoredFund: { exchange, pair },
      // Refuse a missing or malformed snapshot before any engine is stopped (#1384).
      preflight: () => checkFundStateRestorePreconditionsAsync(snapshotId, exchange, pair, { acceptMissingPlacementIntents }),
      restore: () => restoreFundStateBackupAsync(snapshotId, exchange, pair, { logger, acceptMissingPlacementIntents }),
      gatewayWriters: getGatewayWriters(),
      drainPendingWrites,
      // An injected createRecoveryPoint still wins over the quiescing default.
      createRecoveryPoint: deps.createRecoveryPoint || (() => createFundRecoveryPoint(exchange)),
      invalidateCaches: () => {
        invalidateConfigCache();
        candleCache?.invalidate();
      },
      logger,
    });
    res.status(status).json(body);
  }));

  // Restoring overwrites live data files in place, so it is gated on CONFIRMED
  // writer shutdown: every configured engine process must positively
  // acknowledge `regime:stop-all`, gateway work already in flight must finish,
  // and the gateway's own writers (UpDown, Sentinel) are drained and reloaded
  // around the copy. A rejection, timeout, disconnect, negative or malformed
  // acknowledgement — or work still running after the drain window — blocks the
  // restore with zero destination file changes (issue #429). `force: true` is an
  // explicit operator override for recovering an install whose engine is dead.
  //
  // The application itself is transactional (issue #431): a failure part-way
  // through reverts every destination to its pre-restore bytes, and a failure to
  // revert returns `code: 'restore-incomplete-recovery'` with the retained
  // rollback artifacts so the operator can retry rather than guess.
  app.post('/api/backups/:filename/restore', asyncRoute(async (req, res) => {
    const logger = settingsLogger('/api/backups/:filename/restore');
    const { filename } = req.params;
    logger.info(`ℹ️ 💾 Restore requested: ${filename}`, { action: 'restore-backup', filename });
    const restoreOptions = {
      // The source machine's base config.json makes a legacy archive portable
      // (UPGRADE.md); anything that is not an object is rejected.
      legacyBaseConfig: req.body?.legacyBaseConfig ?? null,
      // A legacy (manifest-less) archive is refused unless the operator has
      // explicitly accepted a data-only restore in the confirmation UI (#430).
      acceptLegacyWithoutBase: req.body?.acceptLegacyWithoutBase === true,
      // Explicit operator acknowledgement that the archive would remove
      // funds this machine currently runs from its configuration (#533).
      acceptFundRemoval: req.body?.acceptFundRemoval === true,
      ...(req.body?.acknowledgedRemovedFunds !== undefined && {
        acknowledgedRemovedFunds: Array.isArray(req.body.acknowledgedRemovedFunds) ? req.body.acknowledgedRemovedFunds : [],
      }),
    };

    const { status, body } = await performRestore({
      filename,
      force: req.body?.force === true,
      exchangeIPCMap,
      // Only exchanges this gateway actually proxies can own a live engine
      // process; a config key with no IPC client has no writer to drain.
      configuredExchanges: getConfiguredExchanges().filter((name) => exchangeIPCMap[name]),
      preflight: () => stageArchive(filename, { ...restoreOptions, logger }),
      restore: (_name, handle) => applyArchive(handle),
      gatewayWriters: getGatewayWriters(),
      drainPendingWrites,
      createRecoveryPoint,
      invalidateCaches: () => {
        invalidateConfigCache();
        resetNotifierStateCache();
        // Reseeding is network work — kick it off, don't hold the lock on it.
        candleCache?.invalidate();
      },
      logger,
    });
    // performRestore has released the maintenance lock and invalidated the config
    // cache, so the scheduler reads the restored backup schedule here. The restore is
    // already committed: a scheduler failure is logged, never reported as a failed restore.
    if (body.success && body.configRestored) {
      try {
        rescheduleBackupTimer();
      } catch (err) {
        logger.error(`❌ 💾 Restore applied but backup timers could not be rescheduled: ${err?.message}`, {
          action: 'restore-backup', filename, error: err?.message,
        });
      }
    }
    res.status(status).json(body);
  }));
};
