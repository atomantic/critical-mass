// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { useVirtualClock } = require('./virtual-clock');
const { createEngineDownAlert, ENGINE_DOWN_GRACE_MS } = require('../src/gateway/engine-down-alert');

/**
 * @param {import('node:test').TestContext} t
 * @param {{isRequired?: (name: string) => boolean}} [options]
 */
const setup = (t, { isRequired = () => true } = {}) => {
  const clock = useVirtualClock(t, { stepMs: 1000 });
  /** @type {Array<{name: string, message: string, action: string}>} */
  const alerts = [];
  const monitor = createEngineDownAlert({
    isRequired,
    alert: (name, message, { action }) => alerts.push({ name, message, action }),
    log: () => {},
  });
  return { clock, alerts, monitor, actions: () => alerts.map((a) => a.action) };
};

describe('engine-down alert', () => {
  it('says nothing when the engine reconnects inside the grace', async (t) => {
    const { clock, monitor, actions } = setup(t);
    monitor.down('gemini');
    await clock.advance(ENGINE_DOWN_GRACE_MS - 1000);
    monitor.up('gemini');
    await clock.advance(ENGINE_DOWN_GRACE_MS);
    assert.deepEqual(actions(), []);
  });

  it('alerts exactly once past the grace, then once on reconnect', async (t) => {
    const { clock, alerts, monitor, actions } = setup(t);
    monitor.down('gemini');
    await clock.advance(ENGINE_DOWN_GRACE_MS - 1000);
    monitor.down('gemini'); // a repeat must not restart the grace
    await clock.advance(1000);
    assert.deepEqual(alerts, [{ name: 'gemini', message: 'Engine unreachable for 2 min — funds are not being managed', action: 'engine-down' }]);
    monitor.down('gemini');
    await clock.advance(ENGINE_DOWN_GRACE_MS * 2);
    monitor.up('gemini');
    monitor.up('gemini');
    assert.deepEqual(actions(), ['engine-down', 'engine-reconnected']);
  });

  it('says nothing when no fund is meant to be running', async (t) => {
    const { clock, monitor, actions } = setup(t, { isRequired: () => false });
    monitor.down('gemini');
    await clock.advance(ENGINE_DOWN_GRACE_MS);
    monitor.up('gemini');
    assert.deepEqual(actions(), []);
  });

  it('alerts when the required funds cannot be read', async (t) => {
    const { clock, monitor, actions } = setup(t, { isRequired: () => { throw new Error('bad config'); } });
    monitor.down('gemini');
    await clock.advance(ENGINE_DOWN_GRACE_MS);
    assert.deepEqual(actions(), ['engine-down']);
  });

  it('cancels pending alerts and ignores disconnects after stop', async (t) => {
    const { clock, monitor, actions } = setup(t);
    monitor.down('gemini');
    monitor.stop();
    monitor.down('coinbase');
    await clock.advance(ENGINE_DOWN_GRACE_MS);
    assert.deepEqual(actions(), []);
  });
});
