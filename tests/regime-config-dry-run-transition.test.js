// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');

const setup = (engine, deps = {}) => {
  const handlers = new Map();
  const regimeEngines = new Map();
  if (engine) regimeEngines.set('coinbase/BTC-USDC', engine);
  registerRegimeIpcHandlers({
    onRequest: (channel, handler) => handlers.set(channel, handler),
  }, {
    regimeEngines,
    resolvePair: (_exchange, pair) => pair,
    fundKey: (exchange, pair) => `${exchange}/${pair}`,
    ...deps,
  });
  return handlers.get(IPC_CHANNELS.REGIME_UPDATE_CONFIG);
};

describe('regime dry-run config transitions', () => {
  for (const isDryRun of [false, true]) {
    it(`refuses the whole request when a loaded ${isDryRun ? 'paper' : 'live'} engine receives a different dryRun (start/save race)`, async () => {
      const applied = [];
      const engine = {
        isDryRun,
        updateConfig: updates => applied.push(updates),
      };
      const update = setup(engine);

      const result = await update(
        { dryRun: !isDryRun, baseSizeUsdc: 25, productId: 'BTC-USDC' },
        'coinbase',
        'BTC-USDC',
      );

      assert.deepEqual(result, { success: false, error: 'Dry Run can only change while the fund is stopped' });
      assert.deepEqual(applied, [], 'none of the request\'s keys apply');
      assert.equal(engine.isDryRun, isDryRun, 'the engine keeps the mode it started with');
    });
  }

  it('hot-applies other settings sent with a dryRun matching the engine, without copying dryRun', async () => {
    const applied = [];
    const update = setup({
      isDryRun: false,
      updateConfig: updates => applied.push(updates),
    });

    const result = await update({ dryRun: false, baseSizeUsdc: 25 }, 'coinbase', 'BTC-USDC');

    assert.deepEqual(result, { success: true, applied: true });
    assert.deepEqual(applied, [{ baseSizeUsdc: 25 }]);
  });

  it('accepts a dry-run value matching the running executor', async () => {
    const applied = [];
    const update = setup({
      isDryRun: true,
      updateConfig: updates => applied.push(updates),
    });

    const result = await update({ dryRun: true }, 'coinbase', 'BTC-USDC');

    assert.deepEqual(result, { success: true, applied: true });
    assert.deepEqual(applied, [], 'a matching mode needs no mutation');
  });

  it('accepts the persisted mode when no engine is running', async () => {
    const update = setup(null);

    const result = await update({ dryRun: true }, 'coinbase', 'BTC-USDC');

    assert.deepEqual(result, { success: true, applied: true });
  });

  it('refuses a mode change while a start has not yet registered its engine (#3675)', async () => {
    const update = setup(null, { isStartInFlight: () => true, isDryRunFund: () => true });

    const result = await update({ dryRun: false, depositedCapital: 100 }, 'coinbase', 'BTC-USDC');

    assert.deepEqual(result, { success: false, applied: false, error: 'Dry Run can only change while the fund is stopped' });
  });

  it('accepts a repeat of the saved mode while a start is in flight (#3675)', async () => {
    const update = setup(null, { isStartInFlight: () => true, isDryRunFund: () => true });

    const result = await update({ dryRun: true }, 'coinbase', 'BTC-USDC');

    assert.deepEqual(result, { success: true, applied: true });
  });
});
