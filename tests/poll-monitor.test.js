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

it('tracks monotonic alertRevision across add, dismiss, dismissAll, clear, trim, and reload without bumping on no-op polls', async (t) => {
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

