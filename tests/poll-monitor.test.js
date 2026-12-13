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
