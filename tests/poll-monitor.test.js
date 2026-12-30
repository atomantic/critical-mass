// @ts-check

const { it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPollMonitor } = require('../src/gateway/poll-monitor');

const makeMonitor = (options) => createPollMonitor({
  name: 'Test monitor',
  room: 'test',
  io: { to: () => ({ emit: () => {} }) },
  getConfig: () => ({ enabled: true, pollIntervalMs: 60_000 }),
  stateFile: path.join(process.env.CRITICAL_MASS_DATA_DIR, 'test-monitor.json'),
  readJSON: () => null,
  writeJSON: () => {},
  getStatusDetails: () => ({}),
  selectAlerts: (alerts) => [...alerts],
  trimAlerts: (alerts) => alerts,
  ...options,
});

it('ignores a fenced poll and runs only the latest lifecycle request behind it', async (t) => {
  const release = Promise.withResolvers();
  let calls = 0;
  let oldWasCurrent;
  const monitor = makeMonitor({
    runPoll: async ({ finishPoll, isCurrent }) => {
      if (++calls === 1) {
        await release.promise;
        oldWasCurrent = isCurrent();
      }
      finishPoll('2026-12-03T00:00:00.000Z', false);
    },
  });
  t.after(() => monitor.stop());

  monitor.start();
  const old = monitor.forcePoll();
  monitor.applyConfig();
  const stale = monitor.forcePoll();
  monitor.applyConfig();
  const current = monitor.forcePoll();
  assert.equal(monitor.forcePoll(), current);
  await stale;
  assert.equal(calls, 1);
  release.resolve(undefined);
  await Promise.all([old, current]);
  assert.equal(calls, 2);
  assert.equal(oldWasCurrent, false);
  assert.equal(monitor.getStatus().pollCount, 1);
});

it('replaces restored alerts and counters while preserving the state shape on save', () => {
  const at = '2026-12-03T00:00:00.000Z';
  let state = { alerts: [{ id: 'from-current', dismissed: false }], lastPollAt: at, pollCount: 6, counter: 8 };
  let counter;
  const monitor = makeMonitor({
    runPoll: async () => {},
    readJSON: () => structuredClone(state),
    writeJSON: (file, saved) => { state = structuredClone(saved); },
    loadExtraState: (saved) => { counter = saved.counter; },
    saveExtraState: () => ({ counter }),
  });
  assert.deepEqual(monitor.getAlerts(), state.alerts);
  assert.equal(monitor.getStatus().lastPollAt, at);
  state = { alerts: [{ id: 'from-backup', dismissed: false }], lastPollAt: null, pollCount: 3, counter: 2 };

  monitor.reloadState();

  assert.equal(monitor.getStatus().pollCount, 3);
  assert.equal(monitor.getStatus().lastPollAt, null);
  assert.equal(monitor.dismissAlert('from-current'), false);
  assert.equal(monitor.dismissAlert('from-backup'), true);
  assert.deepEqual(state, { alerts: [{ id: 'from-backup', dismissed: true }], lastPollAt: null, pollCount: 3, counter: 2 });
});

it('does not resume a stopped monitor when settings are saved', (t) => {
  let keywords = ['old'];
  const monitor = makeMonitor({
    runPoll: async () => {},
    getConfig: () => ({ enabled: true, pollIntervalMs: 60_000, keywords }),
  });
  t.after(() => monitor.stop());

  monitor.start();
  monitor.stop();
  keywords = ['new'];
  monitor.applyConfig();

  assert.equal(monitor.getStatus().running, false);
});

it('starts on applyConfig only when enabled flips false to true, and stops when it flips false', (t) => {
  let enabled = false;
  const monitor = makeMonitor({
    runPoll: async () => {},
    getConfig: () => ({ enabled, pollIntervalMs: 60_000 }),
  });
  t.after(() => monitor.stop());

  enabled = true;
  monitor.applyConfig();
  assert.equal(monitor.getStatus().running, true);

  enabled = false;
  monitor.applyConfig();
  assert.equal(monitor.getStatus().running, false);

  enabled = true;
  monitor.applyConfig();
  assert.equal(monitor.getStatus().running, true);
});

for (const [label, onConfigChange] of [['without', undefined], ['with', () => {}]]) {
  it(`broadcasts status on every config save ${label} an onConfigChange hook`, (t) => {
    let config = { enabled: false, pollIntervalMs: 60_000, keywords: ['old'] };
    const emitted = [];
    const monitor = makeMonitor({
      runPoll: async () => {},
      getConfig: () => config,
      getStatusDetails: ({ enabled, keywords }) => ({ enabled, keywords }),
      io: { to: (room) => ({ emit: (event, status) => { emitted.push({ room, event, status }); } }) },
      onConfigChange,
    });
    t.after(() => monitor.stop());

    for (const { change, running } of [
      { change: { enabled: true }, running: true },
      { change: { keywords: ['new'] }, running: true },
      { change: { enabled: false }, running: false },
    ]) {
      config = { ...config, ...change };
      emitted.length = 0;
      monitor.applyConfig();

      assert.equal(emitted.length, 1);
      const [{ room, event, status }] = emitted;
      assert.deepEqual([room, event], ['test', 'test:status']);
      assert.deepEqual([status.enabled, status.keywords, status.running], [config.enabled, config.keywords, running]);
    }
  });
}

it('tracks monotonic alertRevision across add, dismiss, predicate dismissAll, clear, trim, and reload without bumping on no-op polls', async (t) => {
  let maxAlerts = 10;
  let state = { alerts: [{ id: 'a1', dismissed: false }, { id: 'a2', dismissed: false }] };
  let addNext = false;
  const emitted = [];
  const monitor = makeMonitor({
    getConfig: () => ({ enabled: true, pollIntervalMs: 60_000, maxAlerts }),
    readJSON: () => structuredClone(state),
    writeJSON: (_file, saved) => { state = structuredClone(saved); },
    trimAlerts: (list, cfg) => (list.length > cfg.maxAlerts ? list.slice(-cfg.maxAlerts) : list),
    io: { to: () => ({ emit: (event, payload) => { emitted.push({ event, payload }); } }) },
    runPoll: async ({ getAlertList, emitAlert, finishPoll }) => {
      if (addNext) {
        addNext = false;
        const next = { id: 'a3', dismissed: false };
        getAlertList().push(next);
        emitAlert(next);
        finishPoll('2026-12-03T00:01:00.000Z', true);
      } else {
        finishPoll('2026-12-03T00:02:00.000Z', false);
      }
    },
  });
  t.after(() => monitor.stop());

  const initialRev = monitor.getStatus().alertRevision;
  assert.equal(typeof initialRev, 'number');
  assert.ok(initialRev >= 1);

  // No-op poll emits status with unchanged alertRevision.
  await monitor.forcePoll();
  assert.equal(monitor.getStatus().alertRevision, initialRev);
  const statusAfterNoop = emitted.filter((e) => e.event === 'test:status').at(-1)?.payload;
  assert.equal(statusAfterNoop.alertRevision, initialRev);

  // Adding an alert bumps alertRevision.
  addNext = true;
  await monitor.forcePoll();
  const afterAdd = monitor.getStatus().alertRevision;
  assert.ok(afterAdd > initialRev);

  // Dismissing an alert bumps alertRevision; dismissing an already-dismissed alert does not.
  assert.equal(monitor.dismissAlert('a1'), true);
  const afterDismiss = monitor.getStatus().alertRevision;
  assert.ok(afterDismiss > afterAdd);
  assert.equal(monitor.dismissAlert('a1'), true);
  assert.equal(monitor.getStatus().alertRevision, afterDismiss);

  // Predicate-based dismissAllAlerts bumps alertRevision.
  assert.equal(monitor.dismissAllAlerts((entry) => entry.id === 'a2'), 1);
  const afterDismissAll = monitor.getStatus().alertRevision;
  assert.ok(afterDismissAll > afterDismiss);

  // Lowering maxAlerts triggers trim in applyConfig -> persistState and bumps alertRevision.
  maxAlerts = 1;
  monitor.applyConfig();
  const afterTrim = monitor.getStatus().alertRevision;
  assert.ok(afterTrim > afterDismissAll);

  // Clearing alerts bumps alertRevision.
  monitor.clearAlerts();
  const afterClear = monitor.getStatus().alertRevision;
  assert.ok(afterClear > afterTrim);

  // Reloading state from disk bumps alertRevision.
  monitor.reloadState();
  assert.ok(monitor.getStatus().alertRevision > afterClear);
});

it('maintains a monotonic alertRevision across all alert mutations while keeping idle polls unchanged', async (t) => {
  let state = { alerts: [{ id: 'a1', dismissed: false }, { id: 'a2', dismissed: false }], pollCount: 0, lastPollAt: null };
  let maxAlerts = 10;
  let pollMode = 'idle';
  let startMutates = false;
  let stopMutates = false;
  let configMutates = false;
  const seenSelectRevisions = [];

  const monitor = makeMonitor({
    getConfig: () => ({ enabled: true, pollIntervalMs: 60_000, maxAlerts }),
    readJSON: () => structuredClone(state),
    writeJSON: (file, saved) => { state = structuredClone(saved); },
    selectAlerts: (alerts, _filter, alertRevision) => {
      seenSelectRevisions.push(alertRevision);
      return [...alerts];
    },
    trimAlerts: (alerts, config) => (alerts.length > config.maxAlerts ? alerts.slice(-config.maxAlerts) : alerts),
    onStart: () => startMutates,
    onStop: () => stopMutates,
    onConfigChange: () => configMutates,
    runPoll: async ({ finishPoll, getAlertList }) => {
      const at = '2026-12-03T00:00:00.000Z';
      if (pollMode === 'idle') {
        finishPoll(at, false);
      } else if (pollMode === 'checkpoint') {
        // Explicit save=true, alertsChanged=false (e.g. periodic checkpoint)
        finishPoll(at, true, false);
      } else if (pollMode === 'compat-save') {
        // Two-arg backward-compatible call (alertsChanged defaults to save=true)
        getAlertList().push({ id: 'a3', dismissed: false });
        finishPoll(at, true);
      } else if (pollMode === 'explicit-change') {
        getAlertList().push({ id: 'a4', dismissed: false });
        finishPoll(at, true, true);
      }
    },
  });
  t.after(() => monitor.stop());

  assert.equal(monitor.getStatus().alertRevision, 1);
  assert.equal(monitor.getAlertRevision(), 1);
  monitor.getAlerts();
  assert.equal(seenSelectRevisions.at(-1), 1);

  // Idle poll (save=false) leaves alertRevision unchanged.
  pollMode = 'idle';
  await monitor.forcePoll();
  assert.equal(monitor.getStatus().alertRevision, 1);

  // Checkpoint poll (save=true, alertsChanged=false) with no trim leaves alertRevision unchanged.
  pollMode = 'checkpoint';
  await monitor.forcePoll();
  assert.equal(monitor.getStatus().alertRevision, 1);

  // Two-arg finishPoll(at, true) increments alertRevision for backward compatibility.
  pollMode = 'compat-save';
  await monitor.forcePoll();
  assert.equal(monitor.getStatus().alertRevision, 2);

  // Three-arg finishPoll(at, true, true) increments alertRevision.
  pollMode = 'explicit-change';
  await monitor.forcePoll();
  assert.equal(monitor.getStatus().alertRevision, 3);

  // dismissAlert increments alertRevision (missing id does not).
  assert.equal(monitor.dismissAlert('missing'), false);
  assert.equal(monitor.getStatus().alertRevision, 3);
  assert.equal(monitor.dismissAlert('a1'), true);
  assert.equal(monitor.getStatus().alertRevision, 4);

  // dismissAllAlerts increments alertRevision when alerts are dismissed.
  assert.equal(monitor.dismissAllAlerts(['a2']), 1);
  assert.equal(monitor.getStatus().alertRevision, 5);
  assert.equal(monitor.dismissAllAlerts(['a2']), 0);
  assert.equal(monitor.getStatus().alertRevision, 5);

  // trimAlerts dropping alerts during applyConfig increments alertRevision.
  maxAlerts = 2;
  monitor.applyConfig();
  const afterTrim = monitor.getStatus().alertRevision;
  assert.ok(afterTrim > 5, `expected trimAlerts to bump alertRevision above 5, got ${afterTrim}`);

  // onConfigChange without mutation and without trim leaves alertRevision unchanged.
  configMutates = false;
  monitor.applyConfig();
  assert.equal(monitor.getStatus().alertRevision, afterTrim);

  // onConfigChange with mutation increments alertRevision.
  configMutates = true;
  monitor.applyConfig();
  const afterConfigMutate = monitor.getStatus().alertRevision;
  assert.equal(afterConfigMutate, afterTrim + 1);
  configMutates = false;

  // onStop with mutation increments alertRevision.
  stopMutates = true;
  monitor.stop();
  const afterStopMutate = monitor.getStatus().alertRevision;
  assert.equal(afterStopMutate, afterConfigMutate + 1);
  stopMutates = false;

  // onStart with mutation increments alertRevision.
  startMutates = true;
  monitor.start();
  const afterStartMutate = monitor.getStatus().alertRevision;
  assert.equal(afterStartMutate, afterStopMutate + 1);
  startMutates = false;

  // clearAlerts increments alertRevision.
  monitor.clearAlerts();
  const afterClear = monitor.getStatus().alertRevision;
  assert.equal(afterClear, afterStartMutate + 1);

  // reloadState increments alertRevision.
  monitor.reloadState();
  assert.equal(monitor.getStatus().alertRevision, afterClear + 1);
  monitor.getAlerts();
  assert.equal(seenSelectRevisions.at(-1), afterClear + 1);
});

it('bumps alertRevision and publishes status when a poll throws after mutating alerts', async () => {
  const emitted = [];
  const seenSelectRevisions = [];
  let shouldThrowAfterMutation = true;
  let shouldThrowOnConfigChange = false;
  /** @type {any} */
  let persisted = { alerts: [{ id: 'a1', status: 'open', dismissed: false }] };
  const monitor = makeMonitor({
    io: { to: () => ({ emit: (event, payload) => emitted.push({ event, payload }) }) },
    runPoll: async ({ getAlertList, markAlertsChanged, finishPoll }) => {
      const alerts = getAlertList();
      alerts[0].status = 'closed';
      markAlertsChanged();
      if (shouldThrowAfterMutation) {
        throw new Error('notify failed after mutation');
      }
      finishPoll('2026-01-01T00:00:01.000Z', true, true);
    },
    readJSON: () => structuredClone(persisted),
    writeJSON: (_file, data) => { persisted = structuredClone(data); },
    getStatusDetails: (_config, alerts) => ({ openAlerts: alerts.filter((a) => a.status === 'open').length }),
    selectAlerts: (alerts, _filter, alertRevision) => {
      seenSelectRevisions.push(alertRevision);
      return alerts;
    },
    onConfigChange: ({ alerts, markAlertsChanged }) => {
      if (!shouldThrowOnConfigChange) return false;
      alerts[0].status = 'closed';
      markAlertsChanged();
      throw new Error('emit failed in onConfigChange');
    },
  });

  const initialRev = monitor.getStatus().alertRevision;
  assert.equal(initialRev, 1);

  // Poll mutates alert, calls markAlertsChanged, then throws before finishPoll.
  await monitor.forcePoll();
  const statusAfterThrow = /** @type {any} */ (monitor.getStatus());
  assert.equal(statusAfterThrow.alertRevision, initialRev + 1);
  assert.equal(statusAfterThrow.errorCount, 1);
  assert.equal(statusAfterThrow.openAlerts, 0);
  const statusEvents = emitted.filter((entry) => entry.event === 'test:status');
  assert.equal(statusEvents.length, 1);
  assert.equal(statusEvents[0].payload.alertRevision, initialRev + 1);
  assert.equal(statusEvents[0].payload.errorCount, 1);
  assert.equal(statusEvents[0].payload.openAlerts, 0);
  monitor.getAlerts();
  assert.equal(seenSelectRevisions.at(-1), initialRev + 1);

  // Normal poll that calls markAlertsChanged and finishPoll(..., true, true) bumps once (no double bump).
  shouldThrowAfterMutation = false;
  await monitor.forcePoll();
  assert.equal(monitor.getStatus().alertRevision, initialRev + 2);

  // onConfigChange that calls markAlertsChanged and throws still bumps revision and publishes status in finally.
  shouldThrowOnConfigChange = true;
  const beforeConfigThrow = monitor.getStatus().alertRevision;
  assert.throws(() => monitor.applyConfig(), /emit failed in onConfigChange/);
  assert.equal(monitor.getStatus().alertRevision, beforeConfigThrow + 1);
  assert.equal(emitted.filter((entry) => entry.event === 'test:status').at(-1).payload.alertRevision, beforeConfigThrow + 1);
});
