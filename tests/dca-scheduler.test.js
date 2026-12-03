const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createDcaScheduler } = require('../src/dca-scheduler');

it('polls the configured interval and trades each enabled fund once after maintenance clears', async (t) => {
  const funds = [{ exchange: 'coinbase', pair: 'BTC-USDC' }, { exchange: 'coinbase', pair: 'ETH-USDC' }];
  const calls = [];
  let enabled = false;
  let maintenance = false;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 0, 2, 12) });
  const scheduler = createDcaScheduler({
    isStopping: () => false, track: (p) => p, maintenanceActive: () => maintenance, log() {},
    config: {
      getGlobalConfig: () => ({ schedulerInterval: 7000, simpleDcaEnabled: enabled }),
      getEnabledFunds: () => funds,
      getFundConfig: () => ({ intervalType: '1hour' }),
    },
    runCycle: async (exchange, pair) => { calls.push({ exchange, pair }); return { status: 'completed' }; },
  });
  scheduler.start();
  assert.deepEqual(calls, []);
  enabled = true;
  maintenance = true;
  t.mock.timers.tick(7000);
  assert.deepEqual(calls, []);
  maintenance = false;
  t.mock.timers.tick(6999);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(calls, funds);
  t.mock.timers.tick(7000);
  assert.deepEqual(calls, funds);
  scheduler.stop();
  t.mock.timers.tick(3600_000);
  assert.deepEqual(calls, funds);
});
