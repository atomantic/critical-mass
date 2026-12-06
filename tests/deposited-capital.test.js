// @ts-check
/**
 * Issue #2517 — one depositedCapital precedence for APY and drawdown, kept
 * current by deposits, withdrawals and DCA conversions.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { resolveDepositedCapital } = require('../src/deposited-capital');
const { calculateApyMetrics } = require('../src/apy-calculator');
const { resolveDrawdownCapitalBase, computeFundEquity } = require('../src/risk-manager');
const configUtils = require('../src/config-utils');

const DAY = 86_400_000;
const market = { lastPrice: 100_000 };

const apyPrincipal = (position, config) => calculateApyMetrics(
  { celestialBodies: [], engineStartTime: Date.now() - DAY, realizedPnL: 0, ...position },
  { maxUsdcDeployed: 10_000, ...config },
  market,
).depositedCapital;

describe('resolveDepositedCapital', () => {
  it('prefers position, then config, then originalCapital, else 0', () => {
    assert.equal(resolveDepositedCapital({ depositedCapital: 10_000 }, { depositedCapital: 5000 }), 10_000);
    assert.equal(resolveDepositedCapital({ depositedCapital: 0 }, { depositedCapital: 5000 }), 5000);
    assert.equal(resolveDepositedCapital({ originalCapital: 400 }, {}), 400);
    assert.equal(resolveDepositedCapital({}, {}), 0);
    assert.equal(resolveDepositedCapital(undefined, undefined), 0);
  });
});

describe('APY and drawdown share one principal (#2517)', () => {
  /** @type {[string, {depositedCapital?: number}, {depositedCapital: number}, number][]} */
  const cases = [
    ['deposit ($5k -> $10k)', { depositedCapital: 10_000 }, { depositedCapital: 5000 }, 10_000],
    ['withdrawal ($10k -> $4k)', { depositedCapital: 4000 }, { depositedCapital: 10_000 }, 4000],
    ['DCA conversion attributed capital', { depositedCapital: 7500 }, { depositedCapital: 5000 }, 7500],
    ['config-only seed', {}, { depositedCapital: 5000 }, 5000],
  ];
  for (const [name, position, config, expected] of cases) {
    it(name, () => {
      assert.equal(apyPrincipal(position, config), expected);
      assert.equal(resolveDrawdownCapitalBase(position, { maxUsdcDeployed: 10_000, ...config }), expected);
    });
  }
});

describe('updateConfig keeps config.depositedCapital in step (#2517)', () => {
  it('maxUsdcDeployed deposit and withdrawal update position and config; dry-run never writes config.json', (t) => {
    const writes = [];
    t.mock.method(configUtils, 'updateRegimeConfig', (_e, _p, updates) => { writes.push(updates); return {}; });
    // regime-engine destructures updateRegimeConfig at require time, so load a fresh copy.
    const enginePath = require.resolve('../src/regime-engine');
    delete require.cache[enginePath];
    const { createRegimeEngine: freshCreate } = require('../src/regime-engine');
    t.after(() => { delete require.cache[enginePath]; });

    const live = freshCreate('coinbase', 'ZZZ-USDC', {}, {});
    Object.assign(live._getConfig(), { dryRun: false, maxUsdcDeployed: 5000, depositedCapital: 5000 });
    t.after(() => live._test.clearTimers());
    live._getPositionState().depositedCapital = 5000;

    live.updateConfig({ maxUsdcDeployed: 10_000 });
    assert.equal(live._getPositionState().depositedCapital, 10_000);
    assert.equal(live._getConfig().depositedCapital, 10_000);
    assert.deepEqual(writes, [{ depositedCapital: 10_000 }]);
    assert.equal(apyPrincipal(live._getPositionState(), live._getConfig()), 10_000);

    live.updateConfig({ maxUsdcDeployed: 6000 });
    assert.equal(live._getPositionState().depositedCapital, 6000);
    assert.equal(live._getConfig().depositedCapital, 6000);
    assert.deepEqual(writes[1], { depositedCapital: 6000 });

    writes.length = 0;
    const dry = freshCreate('coinbase', 'ZZZ-USDC', { dryRun: true }, {});
    Object.assign(dry._getConfig(), { maxUsdcDeployed: 5000, depositedCapital: 5000 });
    t.after(() => dry._test.clearTimers());
    dry._getPositionState().depositedCapital = 5000;
    dry.updateConfig({ maxUsdcDeployed: 8000 });
    assert.equal(dry._getPositionState().depositedCapital, 8000);
    assert.deepEqual(writes, []);
  });

  it('auto-derived principal excludes credited realizedPnL when maxUsdcDeployed is edited (#2837)', (t) => {
    const writes = [];
    t.mock.method(configUtils, 'updateRegimeConfig', (_e, _p, updates) => { writes.push(updates); return {}; });
    const enginePath = require.resolve('../src/regime-engine');
    delete require.cache[enginePath];
    const { createRegimeEngine: freshCreate } = require('../src/regime-engine');
    t.after(() => { delete require.cache[enginePath]; });

    // Principal $1000 + $500 realized profit -> maxUsdcDeployed = $1500, depositedCapital = 0 (auto-derive).
    const live = freshCreate('coinbase', 'ZZZ-USDC', {}, {});
    Object.assign(live._getConfig(), { dryRun: false, maxUsdcDeployed: 1500, depositedCapital: 0 });
    t.after(() => live._test.clearTimers());
    const ledger = live.getFillLedger();
    ledger.ingestFill({ tradeId: 't-sell-2837', orderId: 'o-sell-2837', side: 'sell', price: '1500', size: '1', fee: '0' }, null, { skipPersist: true });
    ledger.annotateFillsByOrderId('o-sell-2837', { bodyPnl: 500, bodyHoldbackAsset: 0 });
    Object.assign(live._getPositionState(), { depositedCapital: 0, originalCapital: 0, realizedPnL: 500 });

    // Operator deposits +$500 (maxUsdcDeployed 1500 -> 2000): principal must become $1500, not $2000.
    live.updateConfig({ maxUsdcDeployed: 2000 });
    assert.equal(live._getPositionState().depositedCapital, 1500);
    assert.equal(live._getConfig().depositedCapital, 1500);
    assert.deepEqual(writes, [{ depositedCapital: 1500 }]);
    assert.deepEqual(computeFundEquity(live._getPositionState(), live._getConfig(), 100), {
      capitalBase: 1500,
      equity: 2000,
    });
  });
});
