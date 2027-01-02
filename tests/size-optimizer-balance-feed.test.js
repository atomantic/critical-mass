// @ts-check
//
// Engine-level regression for issue #694: all four
// recordCycleForSizeOptimizer() call sites in regime-engine.js used to pass
// config.maxUsdcDeployed (the deployment CAP) in as the "available balance"
// argument. size-optimizer.js's calculateAdjustment() then computed
// newMaxUsdcDeployed = availableBalance * targetUtilization — feeding the cap
// back into itself, so every evaluation multiplied the cap by
// targetUtilization (~0.9) again, ratcheting it toward the $10 floor.
//
// The fix makes recordCycleForSizeOptimizer() fetch the REAL exchange quote
// balance from the adapter (the same adapter.getAccountBalance() call the
// ladder/entry preflight paths already use) instead of accepting a
// caller-supplied balance. This file proves that value — not
// config.maxUsdcDeployed — is what reaches the size optimizer.
//
// Disk safety: throwaway pair '__test694__' -> data/coinbase/__test694__/,
// deleted in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// recordCycleForSizeOptimizer() is invoked fire-and-forget (not awaited) by
// its callers as of issue #694 review round 2, so its own async work
// (adapter.getAccountBalance() etc.) can still be pending when
// handleOrderFill()'s own promise resolves. Flush past it before asserting
// on sizeOptimizer state — waits for at least one macrotask turn, by which
// point every already-scheduled microtask (including this detached chain,
// whose mocked adapter calls resolve near-instantly) has settled.
const flushAsync = () => new Promise(resolve => setImmediate(resolve));

// The size optimizer persists per-pair into the SHARED data/config.json;
// neutralize the write before regime-engine is required (it destructures
// updateRegimeConfig at load time), mirroring the other engine-level suites.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOptimizerBridge } = require('../src/regime/regime-optimizer-bridge');
const { createSizeOptimizer } = require('../src/regime/size-optimizer');

const TEST_PAIR = '__test694__';
const JUNK_DIR = path.join(require('../src/config/paths').DATA_DIR, 'coinbase', TEST_PAIR);

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  fs.rmSync(JUNK_DIR, { recursive: true, force: true });
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
});

const makeAdapter = (over = {}) => ({
  getOpenOrders: async () => [],
  getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
  getOrderFills: async () => [],
  cancelOrder: async () => ({ success: false }),
  getPositions: async () => [],
  getAccountBalance: async () => ({ available: '0' }),
  ...over,
});

const makeExecutor = (over = {}) => ({
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-new' }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  cancelAllLadderOrders: async () => ({ cancelled: 0 }),
  getPendingLadderOrders: () => [],
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  getPendingCounts: () => ({ total: 0 }),
  getPendingEntries: () => new Map(),
  getOrderPlacedAt: () => null,
  isLadderOrder: () => false,
  ...over,
});

/** A sell fill for a body TP, shaped for adapter.getOrderFills. */
const sellFill = (orderId, size, price) => [{
  tradeId: `${orderId}-t1`,
  orderId,
  side: 'sell',
  price: String(price),
  size: String(size),
  totalCommission: '0',
  rebate: '0',
  tradeTime: new Date().toISOString(),
}];

/** @param {{adapter?: object, executor?: object}} [options] */
const makeEngine = ({ adapter, executor } = {}) => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
  eng._test.setAdapter(makeAdapter(adapter || {}));
  eng._test.setOrderExecutor(makeExecutor(executor || {}));
  engines.push(eng);
  return eng;
};

// One body whose TP is `orderId`: its fill closes the last body, so the cycle
// closes and feeds the size optimizer.
const setupLastBodyTp = (eng, orderId) => {
  Object.assign(eng._getPositionState(), {
    celestialBodies: [{
      id: 'last-body', tier: 'satellite', assetQty: 0.01, costBasis: 500, avgPrice: 50000,
      tpOrderId: orderId, tpPrice: 51000, assetOnOrder: 0.009, sourceOrderIds: ['buy-1'], buyOrders: [],
    }],
    totalAsset: 0.01,
    totalCostBasis: 500,
    avgCostBasis: 50000,
    assetOnOrder: 0.009,
    cycleBuys: 3,
    ladderActive: false,
    pendingLadderOrders: [],
  });
};

describe('issue #694 — recordCycleForSizeOptimizer feeds the real adapter balance, not the cap', () => {
  it('the balance the size optimizer records equals the mocked adapter balance, and differs from config.maxUsdcDeployed', async () => {
    const orderId = 'balance-feed-live';
    const MOCK_BALANCE = 4242.42; // deliberately far from config.maxUsdcDeployed (default 10000)

    const eng = makeEngine({
      adapter: {
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.009, averageFilledPrice: 51000 }),
        getOrderFills: async () => sellFill(orderId, 0.009, 51000),
        getAccountBalance: async () => ({ available: String(MOCK_BALANCE) }),
      },
    });
    setupLastBodyTp(eng, orderId);
    Object.assign(eng._getConfig(), { sizeAutoManaged: true });

    const configMaxUsdcDeployed = eng._getConfig().maxUsdcDeployed;
    assert.notEqual(configMaxUsdcDeployed, MOCK_BALANCE, 'test setup must keep the cap and the mocked balance distinct');

    await eng._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });
    await flushAsync();

    const { sizeOptimizer } = eng.getStatus();
    assert.equal(sizeOptimizer.totalCycleCount, 1, 'the cycle completion reached the size optimizer');
    assert.equal(
      sizeOptimizer.lastKnownBalance,
      MOCK_BALANCE,
      'recordCycleForSizeOptimizer must feed the optimizer the real adapter balance'
    );
    assert.notEqual(
      sizeOptimizer.lastKnownBalance,
      configMaxUsdcDeployed,
      'the optimizer must NOT have been fed config.maxUsdcDeployed as the balance (issue #694)'
    );
  });

  it('a failed/unavailable balance fetch does not feed the cap back in either — lastKnownBalance stays at its prior value', async () => {
    const orderId = 'balance-feed-failure';
    const eng = makeEngine({
      adapter: {
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.009, averageFilledPrice: 51000 }),
        getOrderFills: async () => sellFill(orderId, 0.009, 51000),
        getAccountBalance: async () => { throw new Error('exchange unavailable'); },
      },
    });
    setupLastBodyTp(eng, orderId);
    Object.assign(eng._getConfig(), { sizeAutoManaged: true });
    const configMaxUsdcDeployed = eng._getConfig().maxUsdcDeployed;

    await eng._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });
    await flushAsync();

    const { sizeOptimizer } = eng.getStatus();
    assert.equal(sizeOptimizer.totalCycleCount, 1, 'the cycle is still recorded for stats even without a fresh balance');
    assert.equal(
      sizeOptimizer.lastKnownBalance,
      0,
      'with no prior known balance and a failed fetch, lastKnownBalance stays at its unset (0) value — never the cap'
    );
    assert.notEqual(sizeOptimizer.lastKnownBalance, configMaxUsdcDeployed, 'must never fall back to feeding the cap as the balance');
  });

  it('adds open cost and remaining buy commitments to verified free quote on cycle close', async () => {
    const orderId = 'balance-feed-equity';
    const eng = makeEngine({
      adapter: {
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.009, averageFilledPrice: 51000 }),
        getOrderFills: async () => sellFill(orderId, 0.009, 51000),
        getAccountBalance: async () => {
          // New-cycle state visible by the time the detached wallet fetch settles.
          Object.assign(eng._getPositionState(), {
            totalCostBasis: 575, // $500 tracked in bodies; the larger aggregate counts
            celestialBodies: [{ id: 'open-body', tier: 'satellite', assetQty: 0.01, costBasis: 500, avgPrice: 50000 }],
            pendingLadderOrders: [{ orderId: 'resting-ladder', sizeUsdc: 200 }],
            pendingEntryOrders: [{ orderId: 'resting-entry', sizeUsdc: 100 }],
          });
          return { available: '125' };
        },
      },
    });
    setupLastBodyTp(eng, orderId);
    Object.assign(eng._getConfig(), {
      sizeAutoManaged: true, sizeEvaluationCycles: 1, sizeMinSampleSize: 1, maxUsdcDeployed: 1000,
    });

    await eng._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });
    await flushAsync();

    assert.equal(eng.getStatus().sizeOptimizer.lastKnownBalance, 1000);
    assert.equal(eng._getConfig().maxUsdcDeployed, 900);
  });

  it('a resetCycle() failure (e.g. ladder-cancel network error) does not drop this cycle from the optimizer stats (codex review round 1, P2)', async () => {
    // resetCycle()'s only await is cancelling any resting ladder orders,
    // BEFORE any positionState mutation — so a throw there means resetCycle()
    // changed nothing, and the outer wrapper retries the fill later. On
    // retry, fillLedger.claimCapitalCredit() would return false (already
    // claimed on this attempt), so the size-optimizer recording must NOT
    // depend on resetCycle() succeeding on THIS attempt, or the cycle's
    // stats would be lost forever.
    const orderId = 'balance-feed-resetcycle-fails';
    const eng = makeEngine({
      adapter: {
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.009, averageFilledPrice: 51000 }),
        getOrderFills: async () => sellFill(orderId, 0.009, 51000),
        getAccountBalance: async () => ({ available: '777.77' }),
      },
      executor: {
        cancelAllLadderOrders: async () => { throw new Error('exchange unavailable — cannot cancel ladder'); },
      },
    });
    setupLastBodyTp(eng, orderId);
    Object.assign(eng._getPositionState(), { ladderActive: true }); // forces resetCycle() to hit the throwing cancel
    Object.assign(eng._getConfig(), { sizeAutoManaged: true });

    await assert.rejects(
      eng._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false }),
      /exchange unavailable/,
      'resetCycle()\'s failure must still propagate so the outer wrapper retries the fill'
    );
    await flushAsync();

    const { sizeOptimizer } = eng.getStatus();
    assert.equal(sizeOptimizer.totalCycleCount, 1, 'the cycle must still reach the optimizer even though resetCycle() itself failed');
    assert.equal(sizeOptimizer.lastKnownBalance, 777.77, 'and with the real balance, not lost or zeroed');
  });
});

describe('issue #3145 — a dry-run cycle close never sizes from the real wallet', () => {
  it('makes no balance call and leaves sizing alone, even with a reading restored from saved state', async () => {
    let balanceCalls = 0;
    const config = {
      sizeAutoManaged: true, sizeEvaluationCycles: 1, sizeMinSampleSize: 1,
      baseSizeUsdc: 10, maxUsdcDeployed: 1000, maxCycleBuys: 20,
    };
    const sizeOptimizer = createSizeOptimizer('coinbase', config);
    sizeOptimizer.importState({ balanceBasis: 'fund-equity', lastKnownBalance: 50000 });

    const bridge = createOptimizerBridge({
      ctx: /** @type {any} */ ({
        exchange: 'coinbase', pair: TEST_PAIR, productId: TEST_PAIR, fundLabel: 'dry', isDryRun: true, config,
        logger: { warn: () => {} }, positionState: {},
        getAdapter: () => ({ getAccountBalance: async () => { balanceCalls += 1; return { available: '50000' }; } }),
        lookupOrNull: async (_method, _arg, promise) => promise,
      }),
      fundEventData: {},
      tpOptimizer: /** @type {any} */ ({}),
      sizeOptimizer,
      fencedWrite: (_label, run) => run(),
      getAllocatedCapital: () => 0,
      saveLiveStateGuarded: () => {},
      saveDryRunState: () => {},
    });

    await bridge.recordCycleForSizeOptimizer({ stepsUsed: 3 });

    assert.equal(balanceCalls, 0);
    assert.equal(config.maxUsdcDeployed, 1000);
    assert.equal(config.baseSizeUsdc, 10);
    assert.equal(sizeOptimizer.getStatus().totalCycleCount, 1);
  });
});
