// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createPositionSizer } = require('../src/position-sizer');
const { floorToIncrement } = require('../src/shared-utils');
const { isStrandedDustBody } = require('../src/regime-pure-helpers');
const { loadWithFakes } = require('./helpers/module-fakes');

/** @param {number} assetQty
 * @param {string} [baseMinSize]
 * @param {{baseIncrement?: string, avgPrice?: number, tpMinPercent?: number,
 *   tpMaxPercent?: number, priceIncrement?: number, adapterBaseSize?: number}} [options]
 */
const makeHarness = (assetQty, baseMinSize = '0.29', { baseIncrement = '0.01', avgPrice = 100, tpMinPercent = 1, tpMaxPercent = 5, priceIncrement = 0.01, adapterBaseSize } = {}) => {
  const config = { ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS, holdbackRatio: 0.5, feeRate: 0.001, tpMinPercent, tpMaxPercent };
  const body = {
    id: 'test-body', tier: 'satellite', assetQty, avgPrice,
    costBasis: assetQty * avgPrice, tpOrderId: null, sourceOrderIds: ['buy-1'],
  };
  const calls = [];
  const logs = [];
  const events = [];
  const annotations = [];
  const inFlight = new Set();
  const positionSizer = createPositionSizer('test', config);
  // The module captures its trade-event emitter at load, so reload it over a fake.
  const { createTpPlacement } = loadWithFakes('regime-tp-placement', {
    'trade-events': (actual) => ({ ...actual, tradeEvents: { emitTradeEvent: (...args) => events.push(args[3]) } }),
  });
  const { placeBodyTp, planBodyTp, sizeBodyTpAt } = createTpPlacement({
    core: {
      exchange: 'test', baseCurrency: 'TEST', isDryRun: false, config, positionSizer,
      logger: { info: message => logs.push(message), warn() {} },
      positionState: { celestialBodies: [body] },
      fillLedger: { annotateFillsByOrderIds: (...args) => annotations.push(args) },
      getOrderExecutor: () => ({
        // The trailing options bag carries the ownership handoff, not order shape.
        placeBodyTpOrder: async (...args) => {
          calls.push(args.slice(0, 4));
          const baseSize = adapterBaseSize ?? args[0];
          const opts = args[4];
          if (opts?.onAccepted) await opts.onAccepted({ orderId: 'tp-1', baseSize });
          return { success: true, orderId: 'tp-1', baseSize };
        },
      }),
      getPriceIncrement: () => priceIncrement,
      orphanGate: { blocks: () => false, describeFor: () => '' },
    },
    // A zero swing makes the dynamic TP percent the configured minimum.
    regimeDetector: { getMode: () => 'RANGE' }, getMacroRegime: () => null,
    tpPlacementInFlight: inFlight, dustWaitLoggedQty: new Map(),
    getMarketState: () => ({ recentSwing: 0, lastPrice: avgPrice }),
    getProductDetails: () => ({ baseMinSize, baseIncrement }),
    saveLiveStateGuarded: () => true,
  });
  return { body, calls, logs, events, annotations, inFlight, placeBodyTp, planBodyTp, sizeBodyTpAt, positionSizer };
};

describe('body TP minimum rounding agrees with dust classification', () => {
  it('places the exact-minimum full body with zero holdback', async () => {
    const h = makeHarness(0.29);
    assert.equal(isStrandedDustBody(h.body, 0.29, 0.01), false);
    assert.equal(await h.placeBodyTp(h.body), true);
    assert.deepEqual(h.calls, [[0.29, 101, 'test-body', 100]]);
    assert.equal(h.events[0].holdbackQty, 0);
    assert.equal(h.body.assetOnOrder, 0.29);
    assert.equal(h.body.tpOrderId, 'tp-1');
    assert.equal(h.annotations.length, 1);
    assert.equal(h.inFlight.size, 0);
  });

  it('keeps genuine sub-minimum and sub-tick bodies unplaced and eligible as dust', async () => {
    for (const quantity of [0.28, 0.28999999]) {
      const h = makeHarness(quantity);
      assert.equal(isStrandedDustBody(h.body, 0.29, 0.01), true);
      assert.equal(await h.placeBodyTp(h.body), false);
      assert.equal(h.calls.length, 0);
      assert.equal(h.events.length, 0);
      assert.equal(h.annotations.length, 0);
      assert.equal(h.body.tpOrderId, null);
      assert.equal(h.inFlight.size, 0);
    }
  });

  it('retains holdback when the proposed sell is exactly the minimum', async () => {
    const h = makeHarness(0.29144279);
    const expected = h.positionSizer.calculateTakeProfitSize(h.body.assetQty, 100, 101, 1);
    assert.equal(expected.sellQty, 0.29);
    assert.equal(isStrandedDustBody(h.body, 0.29, 0.01), false);
    assert.equal(await h.placeBodyTp(h.body), true);
    assert.deepEqual(h.calls, [[expected.sellQty, 101, 'test-body', 100]]);
    assert.equal(h.events[0].holdbackQty, expected.holdbackQty);
    assert.ok(h.events[0].holdbackQty > 0);
  });

  it('floors above-minimum holdback to baseIncrement and computes consistent holdbackQty', async () => {
    const h = makeHarness(1.4);
    assert.equal(isStrandedDustBody(h.body, 0.29, 0.01), false);
    const sized = h.sizeBodyTpAt(h.body, 101);
    assert.equal(sized.sellQty, 1.39);
    assert.equal(sized.holdbackQty, 0.01);
    assert.equal(sized.fullQtyFallback, false);
    assert.equal(await h.placeBodyTp(h.body), true);
    assert.deepEqual(h.calls, [[1.39, 101, 'test-body', 100]]);
    assert.equal(h.body.assetOnOrder, 1.39);
    assert.equal(h.events[0].sellQty, 1.39);
    assert.equal(h.events[0].holdbackQty, 0.01);
    assert.ok(Math.abs(floorToIncrement(Number(h.calls[0][0]), 0.01) - 1.39) < 1e-12);
  });

  it('rejects a TP when flooring sellQty to baseIncrement turns net P&L negative', async () => {
    // 0.4 @ $100 -> raw sellQty ~0.398 floors to 0.39; 0.39 * 101 * 0.999 - 40 = -$0.65 < $0.01.
    const h = makeHarness(0.4);
    const plan = h.planBodyTp(h.body);
    assert.equal(plan.skip, 'negative_pnl');
    assert.ok(plan.finalEstPnl < 0.01);
    assert.equal(await h.placeBodyTp(h.body), false);
    assert.equal(h.calls.length, 0);
    assert.equal(h.body.tpOrderId, null);
  });

  it('floors fullQtyFallback to baseIncrement and retains the sub-increment remainder as holdback', async () => {
    // 1.001 @ $10, tp 5% ($10.50), baseIncrement = 1, baseMinSize = 1:
    // raw sellQty ~0.977 floors to 0 < 1 -> fullQtyFallback floors 1.001 to 1, holdbackQty = 0.001.
    const h = makeHarness(1.001, '1', { baseIncrement: '1', avgPrice: 10, tpMinPercent: 5, tpMaxPercent: 10 });
    const sized = h.sizeBodyTpAt(h.body, 10.5);
    assert.equal(sized.fullQtyFallback, true);
    assert.equal(sized.sellQty, 1);
    assert.equal(sized.holdbackQty, 0.001);
    assert.equal(await h.placeBodyTp(h.body), true);
    assert.deepEqual(h.calls, [[1, 10.5, 'test-body', 10]]);
    assert.equal(h.body.assetOnOrder, 1);
    assert.equal(h.events[0].holdbackQty, 0.001);
  });

  it('propagates adapter baseSize into body.assetOnOrder and emitted holdback', async () => {
    const h = makeHarness(50.9, '1', { baseIncrement: '1', avgPrice: 10, tpMinPercent: 2, adapterBaseSize: 50 });
    assert.equal(await h.placeBodyTp(h.body), true);
    assert.equal(h.body.assetOnOrder, 50);
    assert.equal(h.events[0].sellQty, 50);
    assert.equal(h.events[0].holdbackQty, 0.9);
  });
});

it('logs a rejected negative-PnL TP once per body and changed TP price', async () => {
  const h = makeHarness(0.4);
  h.body.costBasis = 1000;
  assert.equal(await h.placeBodyTp(h.body), false);
  assert.equal(await h.placeBodyTp(h.body), false);
  assert.equal(h.logs.filter(line => line.includes('estimated PnL')).length, 1);
  h.body.avgPrice = 101;
  assert.equal(await h.placeBodyTp(h.body), false);
  assert.equal(h.logs.filter(line => line.includes('estimated PnL')).length, 2);
  assert.equal(h.calls.length, 0);
});
