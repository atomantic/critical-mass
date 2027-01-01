// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { withFakes, featureFakes } = require('./helpers/gateway-features');
const { createGatewayFeatures, stopProducers } = require('../src/gateway/gateway-features');

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The production feature list over a paper book and held contract the test controls.
 * @param {{paperStop?: () => unknown, heldFlush?: () => unknown, running?: boolean, maintenance?: boolean}} options
 */
const setup = ({ paperStop, heldFlush, running = true, maintenance = false }) => {
  const events = [];
  const idleBook = { isRunning: () => false, stop() {}, reload() {}, start() {} };
  const service = { getStatus: () => ({ running: false }), stop() {} };
  const fakes = featureFakes({
    updownService: service, Sentinel: service, Arbitrage: service,
    upDipPaper: {
      ...idleBook,
      isRunning: () => running,
      stop: () => { events.push('paper stop'); return paperStop?.(); },
    },
    upDipShadow: idleBook,
    upDipSwing: idleBook,
    cryptocomCandles: { start() {}, stop() {} },
    btcFeedService: { pauseHistory() {}, pauseSeconds() {}, stop() {} },
  }, () => maintenance);
  fakes['updown/up-dip-held'] = (actual) => ({
    ...actual,
    createUpDipHeld: () => ({ flush: async () => { events.push('held flush'); await heldFlush?.(); } }),
  });
  const { GATEWAY_FEATURES } = withFakes(fakes, () => require('../src/gateway/gateway-app'));
  const features = createGatewayFeatures(GATEWAY_FEATURES, {
    DATA_DIR: '/fixture', log() {}, onIpcEvent() {}, track: (p) => p,
  });
  return { events, features };
};

const paths = {
  'gateway stop': (features) => stopProducers(features.stopSteps()),
  'writer pause': (features) => stopProducers(features.writers().map((w) => [w.name, () => w.pause()])),
};

for (const [path, run] of Object.entries(paths)) {
  describe(`held contract flush on ${path}`, () => {
    it('waits for the paper book stop to settle', async () => {
      const stopping = Promise.withResolvers();
      const { events, features } = setup({ paperStop: () => stopping.promise });
      const done = run(features);
      await nextTurn();
      assert.deepEqual(events, ['paper stop']);
      stopping.resolve(undefined);
      await done;
      assert.deepEqual(events, ['paper stop', 'held flush']);
    });

    it('propagates a flush rejection', async () => {
      const { features } = setup({ heldFlush: () => { throw new Error('disk full'); } });
      await assert.rejects(async () => run(features), /UpDown paper book: disk full/);
    });

    it('still flushes when the paper book stop rejects, and reports both failures', async () => {
      const { events, features } = setup({
        paperStop: () => Promise.reject(new Error('book failed')),
        heldFlush: () => { throw new Error('disk full'); },
      });
      await assert.rejects(async () => run(features), /UpDown paper book: book failed; disk full/);
      assert.deepEqual(events, ['paper stop', 'held flush']);
    });
  });
}

it('flushes the held contract during maintenance without stopping a stopped book', async () => {
  const { events, features } = setup({ running: false, maintenance: true });
  await paths['gateway stop'](features);
  assert.deepEqual(events, ['held flush']);
});
