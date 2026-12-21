// @ts-check
// The aggressiveness controller reads the wallet after every macro update,
// even with Auto-follow and Cash Pacing off. That read is informational: a
// failure must not count toward the exchange health counters that put the
// fund in SAFE mode. Drives a real engine with its real health-instrumented
// adapter wiring around a fake exchange adapter. No network.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-aggr-wallet-read-health');

// regime-engine destructures getAdapter at load: stub before requiring it.
const adapters = require('../src/adapters');
const originalGetAdapter = adapters.getAdapter;
/** @type {{error: (Error & {status?: number})|null, reads: number}} */
const wallet = { error: null, reads: 0 };
adapters.getAdapter = () => /** @type {any} */ ({
  name: 'coinbase',
  getAccountBalance: async () => {
    wallet.reads++;
    if (wallet.error) throw wallet.error;
    return { available: 500 };
  },
});
const { createRegimeEngine } = require('../src/regime/regime-engine');

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  adapters.getAdapter = originalGetAdapter;
  isolated.cleanup();
});

describe('the macro-update wallet reading', () => {
  it('does not count a failed read toward SAFE mode, with both switches off or on', async () => {
    for (const [i, switches] of [[false, false], [true, true]].entries()) {
      const eng = createRegimeEngine('coinbase', `__aggr_health_${i}__`, { dryRun: false, productId: 'BTC-USDC' }, {});
      engines.push(eng);
      Object.assign(eng._getConfig(), {
        macroEnabled: true, longTermBiasEnabled: true, maxUsdcDeployed: 1000,
        aggressivenessAutoFollow: switches[0], cashPacingEnabled: switches[1],
      });
      eng._test.setMacroRegime({
        getState: () => ({}), restoreState: () => {}, getMode: () => 'RANGING',
        getMultipliers: () => ({ sizeMult: 1, tpMult: 1, offsetMult: 1 }), getDailyCandles: () => [],
      });
      eng._test.setRunning(true);

      const before = wallet.reads;
      for (const error of [Object.assign(new Error('503 Service Unavailable'), { status: 503 }),
        Object.assign(new Error('429 Too Many Requests'), { status: 429 })]) {
        wallet.error = error;
        await eng._test.refreshAggressiveness(true);
      }
      wallet.error = null;
      assert.equal(wallet.reads, before + 2, 'the reads went through the engine adapter');
      const { healthChecks } = eng._test.getHealth();
      assert.deepEqual([healthChecks.restErrorCount, healthChecks.rateLimitCount], [0, 0], `switches ${switches}`);
      assert.equal(eng._test.getHealth().mode, 'ACTIVE');
      assert.equal(eng.getStatus().aggressiveness.used, 0, 'the cap alone, with no reading');
    }
  });
});
