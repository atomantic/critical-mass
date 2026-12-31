// @ts-check
const backupService = require('./backup-service');
const MIN_DELAY_MS = 60_000;
const FAILURE_RETRY_MS = 5 * 60_000;
const MAINTENANCE_RETRY_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

// Retention runs after the backup is published: a prune failure is logged and never fails the run.
const pruneAfterPublish = async (log, label, prune) => {
  try {
    return await prune();
  } catch (err) {
    // A rejection need not be an Error; formatting it must not throw inside the catch.
    log('ERROR', `💾 ${label} retention pruning failed; the new backup was kept: ${err?.message ?? String(err)}`);
    return { pruned: 0, remaining: null };
  }
};

// Full archives quiesce gateway writers. Fund-state snapshots cover per-fund
// files and leave the gateway producers running.
const createBackupKinds = ({ runBackup, log, backups = backupService }) => ({
  archive: {
    label: 'full archive',
    failLabel: 'Scheduled backup',
    intervalKey: 'intervalMs',
    newest: backups.getNewestBackupTimeAsync,
    run: async (config) => {
      log('INFO', '💾 Running scheduled backup...');
      return runBackup(
        'full archive',
        () => backups.snapshotBackup({ includePriceCache: config.includePriceCache }),
        {
          finalize: async (snapped) => {
            const result = await backups.finalizeBackup(snapped.snapshot);
            if (!result.success) return result;
            log('INFO', `💾 Scheduled backup created: ${result.filename} (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB)`);
            const pruneResult = await pruneAfterPublish(log, 'Full archive', () => backups.pruneBackups(config.maxBackups));
            if (pruneResult.pruned > 0) {
              log('INFO', `💾 Pruned ${pruneResult.pruned} old backups, ${pruneResult.remaining} remaining`);
            }
            return result;
          },
        },
      );
    },
  },
  fundState: {
    label: 'fund state',
    failLabel: 'Fund-state snapshot',
    intervalKey: 'fundStateIntervalMs',
    // Keeps the first snapshot off the archive's instant when both are due at boot.
    startupOffsetMs: 2 * 60_000,
    newest: backups.getNewestFundStateBackupTimeAsync,
    run: async (config) => runBackup(
      'fund state',
      () => backups.snapshotFundStateBackupAsync(),
      {
        stopGatewayWriters: false,
        finalize: async (snapped) => {
          if (!snapped.snapshot) return snapped;
          const result = await backups.finalizeFundStateBackupAsync(snapped.snapshot);
          if (!result.success) return result;
          log('INFO', `💾 Fund-state snapshot created: ${result.snapshotId} (${result.files} files, ${result.funds.length} funds)`);
          const pruneResult = await pruneAfterPublish(log, 'Fund-state', () => backups.pruneFundStateBackupsAsync(config.fundStateMaxBackups));
          if (pruneResult.pruned > 0) {
            log('INFO', `💾 Pruned ${pruneResult.pruned} old fund-state snapshots, ${pruneResult.remaining} remaining`);
          }
          return { ...result, pruned: pruneResult.pruned, remaining: pruneResult.remaining };
        },
      },
    ),
  },
});

/**
 * Disk-anchored scheduler for the recurring backup kinds. The next due time
 * derives from the newest artifact on disk (or the last in-process run), so
 * gateway restarts and settings saves never push a due backup later.
 *
 * @param {Object} deps
 * @param {() => {enabled: boolean} & Record<string, any>} deps.getConfig
 * @param {Record<string, {label: string, failLabel: string, intervalKey: string, startupOffsetMs?: number, newest: () => number | null | Promise<number | null>, run: (config: any) => Promise<{success: boolean, code?: string, error?: string}>}>} deps.kinds
 * @param {() => number} [deps.now]
 * @param {(fn: () => void, ms: number) => any} [deps.setTimer]
 * @param {(handle: any) => void} [deps.clearTimer]
 * @param {() => boolean} [deps.isStopping]
 * @param {(promise: Promise<any>) => Promise<any>} [deps.track]
 * @param {(level: string, message: string) => void} deps.log
 * @param {(message: string, data: object) => void} [deps.alert]
 */
const createBackupScheduler = ({
  getConfig, kinds, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  isStopping = () => false, track = (promise) => promise, log, alert = () => {},
}) => {
  const timers = new Map();
  // Bumped on every disarm so a pending async newest() lookup from an earlier arm is dropped.
  const armTokens = new Map();
  const inFlight = new Set();
  const lastRunAt = new Map();
  let firstArm = true;
  const failures = new Map(); // name -> { count, at, error, capAlerted }

  /** Record a failed run; returns the exponential retry delay (5, 10, 20 min... capped at the interval). */
  const recordFailure = (name, config, error) => {
    const kind = kinds[name];
    const prev = failures.get(name);
    const count = (prev?.count ?? 0) + 1;
    const interval = config[kind.intervalKey];
    const retryMs = Math.min(FAILURE_RETRY_MS * 2 ** Math.min(count - 1, 30), interval);
    const atCap = retryMs >= interval;
    const entry = { count, at: now(), error, capAlerted: prev?.capAlerted ?? false };
    failures.set(name, entry);
    log('ERROR', `💾 ${kind.failLabel} failed (${count} consecutive): ${error}`);
    if (count === 1 || (atCap && !entry.capAlerted)) {
      if (atCap) entry.capAlerted = true;
      try {
        alert(`${kind.failLabel} failed ${count} time(s): ${error}. Next retry in ${Math.round(retryMs / 60000)} min.`, { kind: name, failures: count, error, atCap });
      } catch (err) {
        log('ERROR', `💾 ${kind.failLabel} alert failed: ${err.message}`);
      }
    }
    return retryMs;
  };

  const disarm = (name) => {
    armTokens.set(name, (armTokens.get(name) ?? 0) + 1);
    if (timers.has(name)) clearTimer(timers.get(name));
    timers.delete(name);
  };

  // Absolute due times survive repeated arms, so an overdue run's grace and the
  // startup offset are applied once rather than re-granted on every settings save.
  const deadlines = new Map();

  const dueFor = (name, config, newest) => {
    const kind = kinds[name];
    const last = Math.max(newest ?? -Infinity, lastRunAt.get(name) ?? -Infinity);
    return last === -Infinity ? -Infinity : last + config[kind.intervalKey];
  };

  const startTimer = (name, deadline) => {
    const remaining = Math.max(0, deadline - now());
    const delay = Math.min(remaining, MAX_TIMER_MS);
    timers.set(name, setTimer(() => {
      timers.delete(name);
      if (remaining > MAX_TIMER_MS) startTimer(name, deadline);
      else fire(name);
    }, delay));
  };

  const arm = (name, retryMs) => {
    disarm(name);
    if (isStopping() || inFlight.has(name)) return;
    const config = getConfig();
    if (!config.enabled) {
      // A run in flight when scheduling was turned off may have recorded a failure since.
      failures.delete(name);
      return;
    }
    const token = armTokens.get(name);
    // Snapshot now: reschedule() flips firstArm before a promised newest() settles.
    const startup = firstArm;
    const schedule = (deadline) => {
      if (armTokens.get(name) !== token || isStopping()) return;
      deadlines.set(name, deadline);
      startTimer(name, deadline);
    };
    const lookupFailed = (err) => {
      log('ERROR', `💾 ${kinds[name].failLabel} schedule lookup failed: ${err.message}`);
      schedule(now() + FAILURE_RETRY_MS);
    };
    if (retryMs !== undefined) {
      schedule(now() + retryMs);
      return;
    }
    const applyDue = (newest) => {
      const due = dueFor(name, config, newest);
      const offset = kinds[name].startupOffsetMs ?? 0;
      const pending = deadlines.get(name);
      // A pending deadline stays valid only while it is still the grace for the same overdue state.
      const keep = pending !== undefined && due <= pending && pending <= Math.max(due, now() + MIN_DELAY_MS + offset);
      schedule(keep ? pending : Math.max(due, now() + MIN_DELAY_MS + (startup ? offset : 0)));
    };
    // A sync newest() arms immediately (the timer is in place on return); a
    // promised one (non-blocking archive validation) arms when it settles.
    let newest;
    try {
      newest = kinds[name].newest();
    } catch (err) {
      lookupFailed(err);
      return;
    }
    if (newest && typeof newest === 'object' && typeof newest.then === 'function') {
      newest.then(applyDue).catch(lookupFailed);
      return;
    }
    try {
      applyDue(newest);
    } catch (err) {
      lookupFailed(err);
    }
  };

  const fire = (name) => {
    if (isStopping() || inFlight.has(name)) return;
    const kind = kinds[name];
    inFlight.add(name);
    deadlines.delete(name);
    let retryMs;
    track((async () => {
      const config = getConfig();
      if (!config.enabled) return;
      const result = await kind.run(config);
      if (result.success) {
        lastRunAt.set(name, now());
        failures.delete(name);
      } else if (result.code === 'maintenance-in-progress') {
        retryMs = MAINTENANCE_RETRY_MS;
      } else {
        retryMs = recordFailure(name, config, result.error);
      }
    })()).catch((err) => {
      retryMs = recordFailure(name, getConfig(), err.message);
    }).finally(() => {
      inFlight.delete(name);
      arm(name, retryMs);
    });
  };

  /** (Re)arm every kind from disk state; disabled config just clears the timers. */
  const reschedule = () => {
    Object.keys(kinds).forEach(disarm);
    if (isStopping()) return;
    const config = getConfig();
    if (!config.enabled) {
      deadlines.clear();
      failures.clear();
      log('INFO', '💾 Backup scheduler disabled');
      return;
    }
    Object.keys(kinds).forEach((name) => arm(name));
    firstArm = false;
    const parts = Object.values(kinds).map((kind) => `${kind.label} every ${(config[kind.intervalKey] / 3600000).toFixed(1)}h`);
    log('INFO', `💾 Backup scheduler started: ${parts.join('; ')}`);
  };

  const stop = () => Object.keys(kinds).forEach(disarm);

  /** Forget a kind's failure once something else has made it out of date. Timers are left alone. */
  const clearFailure = (name) => { failures.delete(name); };

  /** Per-kind last failure, or null when there is none since the last success or clear. */
  const getStatus = () => Object.fromEntries(Object.keys(kinds).map((name) => {
    const f = failures.get(name);
    return [name, f ? { lastFailure: { at: f.at, error: f.error }, consecutiveFailures: f.count } : { lastFailure: null, consecutiveFailures: 0 }];
  }));

  return { reschedule, stop, getStatus, clearFailure };
};

module.exports = { createBackupScheduler, createBackupKinds, MIN_DELAY_MS, FAILURE_RETRY_MS, MAINTENANCE_RETRY_MS };
