const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createBackupScheduler, createBackupKinds, MIN_DELAY_MS, FAILURE_RETRY_MS, MAINTENANCE_RETRY_MS } = require('../src/backup/backup-scheduler');


const HOUR = 3600000;
const harness = ({ archiveNewest = null, fundNewest = null, runs = {}, config = {}, alert = () => {} } = {}) => {
  let clock = 1_000_000_000_000;
  const pending = [];
  const logs = [];
  const calls = [];
  const alerts = [];
  const state = { archiveNewest, fundNewest, config: { enabled: true, intervalMs: 24 * HOUR, fundStateIntervalMs: HOUR, ...config } };
  const mk = (name, intervalKey, newestKey, startupOffsetMs) => ({
    label: name, failLabel: name, intervalKey, startupOffsetMs,
    newest: () => state[newestKey],
    run: async () => { calls.push(name); return (runs[name] ? runs[name]() : { success: true }); },
  });
  const scheduler = createBackupScheduler({
    getConfig: () => state.config,
    now: () => clock,
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms, ms, live: true }; pending.push(t); return t; },
    clearTimer: (t) => { t.live = false; },
    log: (level, msg) => logs.push([level, msg]),
    alert: (message, data) => { alerts.push([message, data]); alert(message, data); },
    kinds: { archive: mk('archive', 'intervalMs', 'archiveNewest'), fundState: mk('fundState', 'fundStateIntervalMs', 'fundNewest', 120000) },
  });
  const live = (i) => pending.filter((t) => t.live)[i];
  const flush = () => new Promise((r) => setImmediate(r));
  return { scheduler, state, logs, calls, alerts, pending, live, flush, now: () => clock, advance: (ms) => { clock += ms; } };
};

describe('backup scheduler', () => {
  it('releases engine pause before finalizing and pruning a scheduled archive, and skips finalize/prune on failure', async () => {
    for (const scenario of ['success', 'snapshot-fails', 'finalize-fails']) {
      const calls = [];
      const snapResult = scenario === 'snapshot-fails'
        ? { success: false, error: 'zip failed' }
        : { success: true, snapshot: { zipPath: '/tmp/.backup-1.tmp.zip', filename: 'archive.zip' } };
      const finalResult = scenario === 'finalize-fails'
        ? { success: false, error: 'validation failed' }
        : { success: true, filename: 'archive.zip', sizeBytes: 42 };
      const kinds = createBackupKinds({
        log() {},
        runBackup: async (name, copy, { finalize } = {}) => {
          calls.push(['begin', name]);
          let out;
          try { out = await copy(); } finally { calls.push('release-pause'); }
          try {
            if (out?.success && typeof finalize === 'function') out = await finalize(out);
            return out;
          } finally {
            calls.push('release-lock');
          }
        },
        backups: {
          snapshotBackup: async (options) => { calls.push(['snapshot', options]); return snapResult; },
          finalizeBackup: async (snapshot) => { calls.push(['finalize', snapshot.filename]); return finalResult; },
          pruneBackups: async (limit) => { calls.push(['prune', limit]); return { pruned: 0 }; },
        },
      });
      const expected = scenario === 'snapshot-fails' ? snapResult : finalResult;
      assert.equal(await kinds.archive.run({ includePriceCache: true, maxBackups: 7 }), expected);
      assert.deepEqual(calls, [
        ['begin', 'full archive'],
        ['snapshot', { includePriceCache: true }],
        'release-pause',
        ...(scenario === 'snapshot-fails' ? [] : [['finalize', 'archive.zip']]),
        ...(scenario === 'success' ? [['prune', 7]] : []),
        'release-lock',
      ]);
    }
  });

  it('releases engine pause before finalizing and pruning a scheduled fund-state snapshot, and uses async newest lookup', async () => {
    for (const scenario of ['success', 'snapshot-fails', 'finalize-fails', 'no-files']) {
      const calls = [];
      const snapResult = scenario === 'snapshot-fails'
        ? { success: false, error: 'copy failed' }
        : scenario === 'no-files'
          ? { success: true, snapshot: null, createdAt: '2026-10-01T00:00:00.000Z', funds: [], files: 0, pruned: 0 }
          : { success: true, snapshot: { stageDir: '/tmp/.stage', snapshotId: 'fund-state-1' } };
      const finalResult = scenario === 'finalize-fails'
        ? { success: false, error: 'validation failed' }
        : { success: true, snapshotId: 'fund-state-1', files: 3, funds: [{ exchange: 'coinbase', pair: 'BTC-USDC' }], sizeBytes: 128 };
      const getNewestFundStateBackupTimeAsync = async () => 12345;
      const kinds = createBackupKinds({
        log() {},
        runBackup: async (name, copy, { finalize, stopGatewayWriters } = {}) => {
          calls.push(['begin', name, stopGatewayWriters]);
          let out;
          try { out = await copy(); } finally { calls.push('release-pause'); }
          try {
            if (out?.success && typeof finalize === 'function') out = await finalize(out);
            return out;
          } finally {
            calls.push('release-lock');
          }
        },
        backups: {
          getNewestFundStateBackupTimeAsync,
          snapshotFundStateBackupAsync: async () => { calls.push('snapshot'); return snapResult; },
          finalizeFundStateBackupAsync: async (snapshot) => { calls.push(['finalize', snapshot.snapshotId]); return finalResult; },
          pruneFundStateBackupsAsync: async (limit) => { calls.push(['prune', limit]); return { pruned: 1, remaining: 24 }; },
        },
      });
      assert.equal(kinds.fundState.newest, getNewestFundStateBackupTimeAsync);
      const out = await kinds.fundState.run({ fundStateMaxBackups: 24 });
      if (scenario === 'success') {
        assert.deepEqual(out, { ...finalResult, pruned: 1, remaining: 24 });
      } else if (scenario === 'finalize-fails') {
        assert.equal(out, finalResult);
      } else {
        assert.equal(out, snapResult);
      }
      assert.deepEqual(calls, [
        ['begin', 'fund state', false],
        'snapshot',
        'release-pause',
        ...(scenario === 'snapshot-fails' || scenario === 'no-files' ? [] : [['finalize', 'fund-state-1']]),
        ...(scenario === 'success' ? [['prune', 24]] : []),
        'release-lock',
      ]);
    }
  });

  it('records a published scheduled run as success when retention pruning throws, for archive and fundState', async () => {
    const backups = {
      snapshotBackup: async () => ({ success: true, snapshot: { filename: 'archive.zip' } }),
      finalizeBackup: async () => ({ success: true, filename: 'archive.zip', sizeBytes: 42 }),
      pruneBackups: async () => { throw new Error('EACCES: old-archive.zip'); },
      getNewestBackupTimeAsync: async () => null,
      snapshotFundStateBackupAsync: async () => ({ success: true, snapshot: { snapshotId: 'fund-state-1' } }),
      finalizeFundStateBackupAsync: async () => ({ success: true, snapshotId: 'fund-state-1', files: 3, funds: [] }),
      pruneFundStateBackupsAsync: async () => { throw new Error('EPERM: old-snapshot'); },
      getNewestFundStateBackupTimeAsync: async () => null,
    };
    const kindLogs = [];
    const kinds = createBackupKinds({
      log: (level, message) => kindLogs.push([level, message]),
      backups,
      runBackup: async (name, copy, { finalize } = {}) => {
        const out = await copy();
        return out?.success && typeof finalize === 'function' ? finalize(out) : out;
      },
    });
    const config = { enabled: true, intervalMs: 24 * HOUR, fundStateIntervalMs: HOUR, maxBackups: 7, fundStateMaxBackups: 24 };
    for (const [name, interval] of [['archive', config.intervalMs], ['fundState', config.fundStateIntervalMs]]) {
      const clock = 1_000_000_000_000;
      const timers = [];
      const logs = [];
      const alerts = [];
      const scheduler = createBackupScheduler({
        getConfig: () => config,
        kinds: { [name]: kinds[name] },
        now: () => clock,
        log: (level, message) => logs.push([level, message]),
        alert: (message, data) => alerts.push([message, data]),
        setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
        clearTimer: (t) => { t.live = false; },
      });
      const flush = () => new Promise((r) => setImmediate(r));
      scheduler.reschedule();
      await flush(); // the async newest() lookup arms the timer when it settles
      const live = () => timers.filter((t) => t.live);
      const kindLogsBefore = kindLogs.length;
      live()[0].fn();
      await flush();

      assert.equal(scheduler.getStatus()[name].consecutiveFailures, 0, `${name}: published run is not a failure`);
      assert.equal(scheduler.getStatus()[name].lastFailure, null);
      assert.equal(alerts.length, 0, `${name}: no failure alert`);
      assert.equal(live().at(-1).ms, interval, `${name}: next run is a full interval away, not a 5-minute retry`);
      assert.ok(kindLogs.slice(kindLogsBefore).some(([level, message]) => level === 'ERROR' && message.includes('retention pruning failed')), `${name}: prune error is logged`);
    }
  });

  it('keeps a scheduled archive successful when pruning rejects with a non-Error value', async () => {
    const logs = [];
    const kinds = createBackupKinds({
      log: (level, message) => logs.push([level, message]),
      backups: {
        snapshotBackup: async () => ({ success: true, snapshot: { filename: 'archive.zip' } }),
        finalizeBackup: async () => ({ success: true, filename: 'archive.zip', sizeBytes: 42 }),
        pruneBackups: async () => Promise.reject(undefined),
      },
      runBackup: async (name, copy, { finalize } = {}) => {
        const out = await copy();
        return out?.success && typeof finalize === 'function' ? finalize(out) : out;
      },
    });
    const result = await kinds.archive.run({ includePriceCache: false, maxBackups: 7 });
    assert.equal(result.success, true);
    assert.ok(logs.some(([level, message]) => level === 'ERROR' && message.includes('retention pruning failed')));
  });

  it('derives the archive due time from disk, not boot time', () => {
    const h = harness();
    h.state.archiveNewest = h.now() - 23 * HOUR;
    h.scheduler.reschedule();
    assert.equal(h.live(0).ms, HOUR);
    h.state.archiveNewest = h.now() - 30 * HOUR;
    h.scheduler.reschedule();
    assert.equal(h.pending.filter((t) => t.live)[0].ms, MIN_DELAY_MS);
  });

  it('keeps the due time across repeated restarts and settings saves', () => {
    const h = harness();
    h.state.archiveNewest = h.now() - 10 * HOUR;
    h.scheduler.reschedule();
    const first = h.live(0).at;
    h.advance(0);
    h.scheduler.reschedule();
    h.scheduler.reschedule();
    assert.equal(h.pending.filter((t) => t.live)[0].at, first);
  });

  it('arms 60s with no artifact and offsets only the first fund-state arm', () => {
    const h = harness();
    h.scheduler.reschedule();
    const [archive, fund] = h.pending.filter((t) => t.live);
    assert.equal(archive.ms, MIN_DELAY_MS);
    assert.equal(fund.ms, MIN_DELAY_MS + 120000);
    h.scheduler.reschedule();
    assert.equal(h.pending.filter((t) => t.live)[1].ms, MIN_DELAY_MS + 120000);
  });

  it('does not re-grant the overdue grace on frequent settings saves', () => {
    const h = harness();
    h.state.archiveNewest = h.now() - 30 * HOUR;
    h.scheduler.reschedule();
    h.advance(30_000);
    h.scheduler.reschedule();
    assert.equal(h.live(0).ms, MIN_DELAY_MS - 30_000);
  });

  it('survives a throwing artifact lookup and retries later', () => {
    const h = harness();
    h.state.config.intervalMs = HOUR;
    Object.defineProperty(h.state, 'archiveNewest', { get() { throw new Error('EIO'); } });
    assert.doesNotThrow(() => h.scheduler.reschedule());
    assert.equal(h.live(0).ms, 5 * 60_000);
    assert.ok(h.logs.some(([level, msg]) => level === 'ERROR' && msg.includes('EIO')));
  });

  it('arms the failure retry when the artifact lookup returns a rejected Promise', async () => {
    const h = harness();
    h.state.archiveNewest = Promise.reject(new Error('EIO async'));
    h.scheduler.reschedule();
    await h.flush();
    assert.ok(h.logs.some(([level, msg]) => level === 'ERROR' && msg.includes('schedule lookup failed: EIO async')));
    const retries = h.pending.filter((t) => t.live && t.ms === FAILURE_RETRY_MS);
    assert.equal(retries.length, 1, 'exactly one failure retry is armed for the rejected lookup');
  });

  it('drops a stale rejected artifact lookup that reschedule() has superseded', async () => {
    const h = harness();
    let rejectStale;
    h.state.archiveNewest = new Promise((_, reject) => { rejectStale = reject; });
    h.scheduler.reschedule();
    // A newer arm supersedes the pending lookup before it settles.
    h.state.archiveNewest = h.now();
    h.scheduler.reschedule();
    const armed = h.pending.filter((t) => t.live).map((t) => t.ms);
    rejectStale(new Error('stale EIO'));
    await h.flush();
    assert.ok(h.logs.some(([, msg]) => msg.includes('stale EIO')), 'the stale failure is still logged');
    assert.deepEqual(h.pending.filter((t) => t.live).map((t) => t.ms), armed, 'a superseded rejection must not arm a retry');
  });

  it('records a rejected run as a failure, alerts, and arms the backoff retry', async () => {
    const h = harness({ runs: { archive: () => Promise.reject(new Error('run rejected')) } });
    h.scheduler.reschedule();
    h.pending.filter((t) => t.live)[0].fn();
    await h.flush();
    assert.equal(h.alerts.length, 1, 'the first failure alerts once');
    assert.equal(h.alerts[0][1].kind, 'archive');
    assert.equal(h.alerts[0][1].failures, 1);
    assert.ok(h.alerts[0][0].includes('run rejected'));
    assert.ok(h.logs.some(([level, msg]) => level === 'ERROR' && msg.includes('run rejected')));
    assert.equal(h.pending.filter((t) => t.live).at(-1).ms, FAILURE_RETRY_MS, 'the first retry uses the base backoff');
  });

  it('logs a throwing alert() and still arms the retry timer', async () => {
    const h = harness({
      runs: { archive: () => ({ success: false, error: 'disk full' }) },
      alert: () => { throw new Error('pager down'); },
    });
    h.scheduler.reschedule();
    h.pending.filter((t) => t.live)[0].fn();
    await h.flush();
    assert.equal(h.alerts.length, 1, 'the alert was attempted');
    assert.ok(h.logs.some(([level, msg]) => level === 'ERROR' && msg.includes('alert failed: pager down')));
    assert.equal(h.pending.filter((t) => t.live).at(-1).ms, FAILURE_RETRY_MS, 'a broken alert must not stop the retry');
  });

  it('chunks delays beyond the Node timer limit', () => {
    const h = harness({ config: { fundStateIntervalMs: 3_000_000_000 } });
    h.state.fundNewest = h.now();
    h.scheduler.reschedule();
    const fund = h.pending.filter((t) => t.live)[1];
    assert.equal(fund.ms, 2147483647);
    h.advance(2147483647);
    fund.fn();
    assert.equal(h.calls.length, 0);
    assert.equal(h.pending.at(-1).ms, 3_000_000_000 - 2147483647);
  });

  it('retries a maintenance-locked run in 60s without logging an error', async () => {
    const h = harness({ runs: { fundState: () => ({ success: false, code: 'maintenance-in-progress', error: 'busy' }) } });
    h.scheduler.reschedule();
    h.pending.filter((t) => t.live)[1].fn();
    await h.flush();
    assert.deepEqual(h.calls, ['fundState']);
    assert.equal(h.logs.filter(([l]) => l === 'ERROR').length, 0);
    assert.equal(h.pending.filter((t) => t.live).at(-1).ms, MAINTENANCE_RETRY_MS);
  });

  it('re-arms a full interval after a success even with no new artifact', async () => {
    const h = harness();
    h.scheduler.reschedule();
    h.pending.filter((t) => t.live)[0].fn();
    await h.flush();
    assert.equal(h.pending.filter((t) => t.live).at(-1).ms, 24 * HOUR);
  });

  it('logs real failures and retries sooner than the interval', async () => {
    const h = harness({ runs: { archive: () => ({ success: false, error: 'disk full' }) } });
    h.scheduler.reschedule();
    h.pending.filter((t) => t.live)[0].fn();
    await h.flush();
    assert.equal(h.logs.filter(([l]) => l === 'ERROR').length, 1);
    assert.ok(h.pending.filter((t) => t.live).at(-1).ms < 24 * HOUR);
  });

  it('backs off exponentially up to the interval, alerts once, and resets on success', async () => {
    let fail = true;
    const alerts = [];
    const h = harness({ config: { fundStateIntervalMs: 30 * 60_000 } });
    const pending = [];
    let clock = 1_000_000_000_000;
    const s2 = require('../src/backup/backup-scheduler').createBackupScheduler({
      getConfig: () => h.state.config, now: () => clock, log: () => {},
      alert: (m, d) => alerts.push([m, d]),
      setTimer: (fn, ms) => { const t = { fn, ms, live: true }; pending.push(t); return t; },
      clearTimer: (t) => { t.live = false; },
      kinds: { fundState: { label: 'f', failLabel: 'f', intervalKey: 'fundStateIntervalMs', newest: () => null, run: async () => (fail ? { success: false, error: 'no zip' } : { success: true }) } },
    });
    s2.reschedule();
    const delays = [];
    for (let i = 0; i < 5; i += 1) {
      pending.filter((t) => t.live)[0].fn();
      await h.flush();
      delays.push(pending.filter((t) => t.live).at(-1).ms);
    }
    assert.deepEqual(delays, [5, 10, 20, 30, 30].map((m) => m * 60_000));
    assert.equal(alerts.length, 2); // first failure + cap reached
    assert.deepEqual(alerts[0][1], { kind: 'fundState', failures: 1, error: 'no zip', atCap: false });
    assert.deepEqual(alerts[1][1], { kind: 'fundState', failures: 4, error: 'no zip', atCap: true });
    assert.equal(s2.getStatus().fundState.lastFailure.error, 'no zip');
    fail = false;
    pending.filter((t) => t.live)[0].fn();
    await h.flush();
    assert.equal(s2.getStatus().fundState.lastFailure, null);
    assert.equal(alerts.length, 2);
  });

  it('marks failure #1 with atCap=true at the 5-minute minimum interval vs atCap=false on longer intervals for both archive and fundState', async () => {
    for (const [name, intervalKey] of [['archive', 'intervalMs'], ['fundState', 'fundStateIntervalMs']]) {
      const flush = () => new Promise((r) => setImmediate(r));

      // Supported 5-minute minimum interval (300,000ms === FAILURE_RETRY_MS):
      // failure #1 is immediately at cap and no later escalation is emitted.
      const minAlerts = [];
      const minTimers = [];
      const minScheduler = createBackupScheduler({
        getConfig: () => ({ enabled: true, [intervalKey]: FAILURE_RETRY_MS }),
        now: () => 1_000_000_000_000,
        log: () => {},
        alert: (m, d) => minAlerts.push([m, d]),
        setTimer: (fn, ms) => { const t = { fn, ms, live: true }; minTimers.push(t); return t; },
        clearTimer: (t) => { t.live = false; },
        kinds: { [name]: { label: name, failLabel: name, intervalKey, newest: () => null, run: async () => ({ success: false, error: 'disk full' }) } },
      });
      minScheduler.reschedule();
      for (let i = 0; i < 3; i += 1) {
        minTimers.filter((t) => t.live)[0].fn();
        await flush();
      }
      assert.equal(minAlerts.length, 1, `${name} at 5-minute minimum emits only the initial cap alert`);
      assert.deepEqual(minAlerts[0][1], { kind: name, failures: 1, error: 'disk full', atCap: true });

      // Ordinary longer interval (> FAILURE_RETRY_MS):
      // failure #1 is not at cap; cap is reached on a later retry.
      const ordinaryAlerts = [];
      const ordinaryTimers = [];
      const ordinaryScheduler = createBackupScheduler({
        getConfig: () => ({ enabled: true, [intervalKey]: 15 * 60_000 }),
        now: () => 1_000_000_000_000,
        log: () => {},
        alert: (m, d) => ordinaryAlerts.push([m, d]),
        setTimer: (fn, ms) => { const t = { fn, ms, live: true }; ordinaryTimers.push(t); return t; },
        clearTimer: (t) => { t.live = false; },
        kinds: { [name]: { label: name, failLabel: name, intervalKey, newest: () => null, run: async () => ({ success: false, error: 'disk full' }) } },
      });
      ordinaryScheduler.reschedule();
      for (let i = 0; i < 3; i += 1) {
        ordinaryTimers.filter((t) => t.live)[0].fn();
        await flush();
      }
      assert.equal(ordinaryAlerts.length, 2, `${name} on longer interval emits first retry and cap escalation`);
      assert.deepEqual(ordinaryAlerts[0][1], { kind: name, failures: 1, error: 'disk full', atCap: false });
      assert.deepEqual(ordinaryAlerts[1][1], { kind: name, failures: 3, error: 'disk full', atCap: true });
    }
  });

  it('arms from a promised newest() once it settles, and drops a lookup superseded by a later arm', async () => {
    const clock = 1_000_000_000_000;
    const timers = [];
    const resolvers = [];
    let lookups = 0;
    const scheduler = createBackupScheduler({
      getConfig: () => ({ enabled: true, intervalMs: 24 * HOUR }),
      now: () => clock,
      setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
      clearTimer: (t) => { t.live = false; },
      log: () => {},
      kinds: {
        archive: {
          label: 'archive', failLabel: 'archive', intervalKey: 'intervalMs',
          newest: () => { lookups += 1; const { promise, resolve } = Promise.withResolvers(); resolvers.push(resolve); return promise; },
          run: async () => ({ success: true }),
        },
      },
    });
    const flush = () => new Promise((r) => setImmediate(r));
    const liveTimers = () => timers.filter((t) => t.live);

    scheduler.reschedule();
    assert.equal(liveTimers().length, 0, 'nothing armed until the lookup settles');
    // A second arm supersedes the first lookup; only the latest one may schedule.
    scheduler.reschedule();
    assert.equal(lookups, 2);
    resolvers[0](clock - 30 * HOUR); // stale: must be dropped
    resolvers[1](clock - 23 * HOUR);
    await flush();
    assert.equal(liveTimers().length, 1);
    assert.equal(liveTimers()[0].ms, HOUR);
  });

  it('clears one kind on request, keeps its retry timer, and counts the next failure from 1', async () => {
    const fail = () => ({ success: false, error: 'no zip' });
    const h = harness({ runs: { archive: fail, fundState: fail } });
    h.scheduler.reschedule();
    const [archive, fund] = h.pending;
    archive.fn();
    fund.fn();
    await h.flush();
    const armed = h.pending.filter((t) => t.live).slice(-2); // the two retries, archive first
    h.scheduler.clearFailure('archive');
    assert.deepEqual(h.scheduler.getStatus().archive, { lastFailure: null, consecutiveFailures: 0 });
    assert.equal(h.scheduler.getStatus().fundState.consecutiveFailures, 1);
    assert.ok(armed.every((t) => t.live));
    armed[0].fn();
    await h.flush();
    assert.equal(h.scheduler.getStatus().archive.consecutiveFailures, 1);
  });

  it('clears both kinds when disabled, including a run that fails after the switch is turned off', async () => {
    const gate = Promise.withResolvers();
    const h = harness({ runs: { archive: () => gate.promise, fundState: () => ({ success: false, error: 'copy failed' }) } });
    h.scheduler.reschedule();
    const [archive, fund] = h.pending;
    archive.fn();
    fund.fn();
    await h.flush();
    assert.equal(h.scheduler.getStatus().fundState.consecutiveFailures, 1);
    h.state.config.enabled = false;
    h.scheduler.reschedule();
    assert.equal(h.scheduler.getStatus().fundState.lastFailure, null);
    gate.resolve({ success: false, error: 'no zip' });
    await h.flush();
    assert.equal(h.scheduler.getStatus().archive.lastFailure, null);
    assert.ok(h.logs.some(([level, msg]) => level === 'ERROR' && msg.includes('no zip')), 'the late failure ran');
  });

  it('arms nothing when disabled and stop() clears timers', () => {
    const h = harness({ config: { enabled: false } });
    h.scheduler.reschedule();
    assert.equal(h.pending.length, 0);
    h.state.config.enabled = true;
    h.scheduler.reschedule();
    h.scheduler.stop();
    assert.equal(h.pending.filter((t) => t.live).length, 0);
  });
});
