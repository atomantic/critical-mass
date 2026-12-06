// @ts-check
//
// Pins the per-concern steps reconcileTick delegates to (issue #1610): each
// returns its dispatched chain (or null / [] when its guard says there is
// nothing to do), and reconcileTick holds the reconcile lock until every one
// of them settles (#189).
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-reconcile-tick-steps-test');

const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createNewBody } = require('../src/regime/celestial-hierarchy');

const TEST_PAIR = '__testreconcilesteps__';
const engines = [];
after(() => {
  for (const eng of engines.splice(0)) eng._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

const makeEngine = ({ adapter = {}, executor = {} } = {}) => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, {});
  eng._test.setRunning(true);
  eng._test.setAdapter(adapter);
  eng._test.setOrderExecutor({
    capabilities: { liveReconciliation: true },
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    getPendingOrdersList: () => [],
    markSettled: () => {},
    ...executor,
  });
  engines.push(eng);
  return eng;
};

describe('reconcileTick steps (issue #1610)', () => {
  it('entry-fill and orphan-sweep steps return null without liveReconciliation', () => {
    const eng = makeEngine({ executor: { capabilities: {} } });
    assert.equal(eng._test.reconcileEntryFills(), null);
    assert.equal(eng._test.sweepOrphanedSavedOrders(), null);
  });

  it('body TP step returns no chains when no body has a resting TP', () => {
    const eng = makeEngine();
    assert.deepEqual(eng._test.reconcileBodyTps(), []);
  });

  it('entry-fill step stamps liveness only when a poll succeeded and resolves its chain', async () => {
    let polled = 0;
    const eng = makeEngine({ executor: { checkPendingOrderFills: async () => { polled++; return { polled: 0, filled: 0, cancelled: 0 }; } } });
    const chain = eng._test.reconcileEntryFills();
    assert.ok(chain instanceof Promise);
    await chain;
    assert.equal(polled, 1);
  });

  it('reconcileTick holds the lock until a slow step settles', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let settled = false;
    const eng = makeEngine({
      executor: { checkPendingOrderFills: async () => { await gate; settled = true; return { polled: 0, filled: 0, cancelled: 0 }; } },
    });
    const tick = eng._test.reconcileTick();
    let tickDone = false;
    tick.then(() => { tickDone = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(tickDone, false);
    release();
    await tick;
    assert.equal(settled, true);
  });
});

describe('reconcileTick TP sizing (issue #2710)', () => {
  for (const change of ['unchanged', 'dust', 'larger body']) {
    it(`reconciles a full-quantity TP with ${change} sizing`, async () => {
      const lookups = [];
      const cancellations = [];
      const placements = [];
      const eng = makeEngine({
        adapter: {
          getOrder: async (orderId) => {
            lookups.push(orderId);
            return { status: 'OPEN', filledSize: 0 };
          },
        },
        executor: {
          cancelBodyTpOrder: async (_bodyId, orderId) => {
            cancellations.push(orderId);
            return { cancelled: true };
          },
          removeBodyTracking() {},
          placeBodyTpOrder: async (qty) => {
            placements.push(qty);
            return { success: true, orderId: `tp-${placements.length}` };
          },
        },
      });
      const productDetails = { baseMinSize: '0.001', baseIncrement: '0.00000001' };
      eng._test.setProductDetails(productDetails);
      const assetQty = 0.001004;
      const avgPrice = 3000;
      const body = createNewBody({ assetQty, avgPrice, costBasis: assetQty * avgPrice }, 'tp-sizing-buy');
      eng._getPositionState().celestialBodies.push(body);

      assert.equal(await eng._test.placeBodyTp(body), true);
      assert.deepEqual(placements, [assetQty], 'holdback would put the sell below the exchange minimum');
      const originalTp = body.tpOrderId;
      if (change === 'dust') eng._test.setProductDetails({ ...productDetails, baseMinSize: '0.0011' });
      if (change === 'larger body') {
        body.assetQty = 0.002;
        body.costBasis = body.assetQty * avgPrice;
      }

      await eng._test.reconcileTick();
      await eng._test.reconcileTick();

      if (change === 'larger body') {
        assert.deepEqual(cancellations, [originalTp]);
        assert.equal(placements.length, 2);
        assert.ok(placements[1] > assetQty, 'the replacement covers the larger body');
        assert.deepEqual(lookups, [originalTp, body.tpOrderId]);
      } else {
        assert.deepEqual(cancellations, []);
        assert.deepEqual(placements, [assetQty]);
        assert.equal(body.tpOrderId, originalTp);
        assert.deepEqual(lookups, [originalTp, originalTp]);
      }
    });
  }
});
