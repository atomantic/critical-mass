const { it } = require('node:test');
const { gatewayFeatures } = require('./helpers/gateway-features');
const assert = require('node:assert/strict');
const { createGatewayWriters } = require('../src/gateway/gateway-features');
const { updownLifecycle } = require('../src/updown/gateway-lifecycle');

it('uses the same eight writers for backup and restore with operation-specific resume behavior', async () => {
  const events = [];
  const record = (event) => () => { events.push(event); };
  const service = (name, running) => ({
    getStatus: () => ({ running }),
    stop: (options) => { events.push([name, 'stop', options]); },
    reloadState: record(`${name}:reload`),
    start: record(`${name}:start`),
  });
  const book = (name) => ({
    isRunning: () => false, stop: record(`${name}:stop`),
    reload: record(`${name}:reload`), start: record(`${name}:start`),
  });
  const features = gatewayFeatures({
    updownService: service('updown', false),
    Sentinel: service('sentinel', false), Arbitrage: service('arbitrage', false),
    upDipPaper: book('paper'),
    upDipShadow: book('shadow'),
    upDipSwing: book('swing'),
    btcFeedService: {
      pauseHistory: record('history:pause'), resumeHistory: record('history:resume'),
      pauseSeconds: record('seconds:pause'), resumeSeconds: record('seconds:resume'),
    },
  });
  const backupWriters = createGatewayWriters(features.writers(), { reloadOnResume: false });
  const restoreWriters = createGatewayWriters(features.writers(), { reloadOnResume: true });
  const names = [
    'UpDown', 'Sentinel', 'Arbitrage', 'UpDown paper book', 'UpDown shadow book', 'UpDown swing book',
    'BTC index history', 'BTC second recorder',
  ];
  assert.deepEqual(backupWriters.map(({ name }) => name), names);
  assert.deepEqual(restoreWriters.map(({ name }) => name), names);

  const stops = [
    ['updown', 'stop', undefined], ['sentinel', 'stop', { preserveAlerts: true }],
    ['arbitrage', 'stop', { preserveAlerts: true }], 'paper:stop', 'shadow:stop', 'swing:stop',
    'history:pause', 'seconds:pause',
  ];
  for (const writer of backupWriters) await writer.stop();
  for (const writer of backupWriters) await writer.resume();
  assert.deepEqual(events.splice(0), [...stops, 'history:resume', 'seconds:resume']);

  for (const writer of restoreWriters) await writer.stop();
  for (const writer of restoreWriters) await writer.resume();
  assert.deepEqual(events, [
    ...stops, 'updown:reload', 'sentinel:reload', 'sentinel:start', 'arbitrage:reload',
    'arbitrage:start', 'paper:reload', 'shadow:reload', 'swing:reload', 'history:resume', 'seconds:resume',
  ]);
});

it('reloads a running UpDown before restarting it after a restore, not after a backup', async () => {
  const events = [];
  const { writers } = updownLifecycle({
    getStatus: () => ({ running: true }),
    stop: () => { events.push('stop'); },
    reloadState: () => { events.push('reload'); },
    start: () => { events.push('start'); },
  }, { isMaintenanceActive: () => false, log: () => {}, track: (task) => task });

  for (const [reloadOnResume, expected] of /** @type {const} */ ([
    [false, ['stop', 'start']],
    [true, ['stop', 'reload', 'start']],
  ])) {
    const [writer] = createGatewayWriters(writers(), { reloadOnResume });
    await writer.stop();
    await writer.resume();
    assert.deepEqual(events.splice(0), expected);
  }
});
