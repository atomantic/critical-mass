// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createDryRunExecutor } = require('../../../src/engine/dry-run-executor');
const { mergeIntoBody, mergeBodies, checkPromotions } = require('../../../src/regime/celestial-hierarchy');

const createCapturingLogger = () => {
  const events = [];
  return {
    events,
    logger: {
      info: (message, context) => events.push({ message, context }),
      warn: (message, context) => events.push({ message, context }),
      error: (message, context) => events.push({ message, context }),
    },
  };
};

describe('dry-run and celestial lifecycle structured logging (#253)', () => {
  it('preserves dry-run order messages and adds order/fill context', async () => {
    const { events, logger } = createCapturingLogger();
    const config = {
      entryOffsetBps: 0,
      orderStaleMs: 60_000,
      holdbackRatio: 0.5,
      feeRate: 0.001,
    };
    const executor = createDryRunExecutor(
      'coinbase',
      config,
      { lastPrice: 100_000, regime: 'NEUTRAL' },
      {},
      'BTC-USD',
      { logger }
    );

    const placed = await executor.placeEntryBid(1000, 100_000, 100_010);
    executor.checkEntryFills(placed.price);

    assert.match(events[0].message, /^🧪 \[coinbase\] \[DRY-RUN\] Entry bid placed:/);
    assert.deepEqual(
      {
        orderId: events[0].context.orderId,
        orderType: events[0].context.orderType,
        side: events[0].context.side,
        sizeUsdc: events[0].context.sizeUsdc,
        price: events[0].context.price,
      },
      { orderId: placed.orderId, orderType: 'entry', side: 'buy', sizeUsdc: 1000, price: placed.price }
    );

    assert.match(events[1].message, /^🧪 \[coinbase\] \[DRY-RUN\] Entry FILLED:/);
    assert.equal(events[1].context.orderId, placed.orderId);
    assert.equal(events[1].context.fillPrice, placed.price);
    assert.ok(events[1].context.costBasis > 1000);

    const tp = await executor.placeBodyTpOrder(placed.assetQty, 110_000, 'body-1', placed.price);
    executor.checkTpFills(110_000);

    const fillEvent = events.find(e => /^🧪 \[coinbase\] \[DRY-RUN\] Body TP FILLED:/.test(e.message));
    assert.ok(fillEvent, 'body TP fill is logged');
    assert.equal(fillEvent.context.orderId, tp.orderId);
    assert.equal(fillEvent.context.fillPrice, 110_000);
    assert.ok(fillEvent.context.pnl > 0);
    assert.ok(fillEvent.context.holdbackAsset >= 0);
    assert.ok(!events.some(e => /analytics:/.test(e.message)), 'no optimal-TP analytics log');

    executor.importState(executor.exportState());
    const restored = events.find(e => /State restored:/.test(e.message));
    assert.ok(restored, 'state restore is logged');
  });

  it('preserves body promotion messages and adds body/tier context', () => {
    const { events, logger } = createCapturingLogger();
    const body = {
      id: 'body-test-12345678',
      tier: 'satellite',
      assetQty: 0.001,
      costBasis: 50,
      avgPrice: 50_000,
      tpOrderId: null,
      tpPrice: 0,
      assetOnOrder: 0,
      createdAt: Date.now(),
      lastMergedAt: Date.now(),
      sourceOrderIds: [],
      buyOrders: [],
      mergeCount: 0,
    };

    mergeIntoBody(
      body,
      { totalSize: 0.001, totalValue: 100, totalFees: 0, avgPrice: 100_000 },
      10_000,
      'buy-order-1',
      logger
    );

    assert.match(events[0].message, /^⬆️ Body 12345678 promoted:/);
    assert.deepEqual(
      {
        bodyId: events[0].context.bodyId,
        orderId: events[0].context.orderId,
        oldTier: events[0].context.oldTier,
        newTier: events[0].context.newTier,
      },
      { bodyId: body.id, orderId: 'buy-order-1', oldTier: 'satellite', newTier: 'asteroid' }
    );

    body.tier = 'satellite';
    checkPromotions([body], 10_000, logger);
    assert.match(events[1].message, /^⬆️ Body 12345678 reclassified:/);
    assert.equal(events[1].context.newTier, 'asteroid');

    const collapseTarget = {
      ...body,
      id: 'body-target-12345678',
      tier: 'satellite',
      assetQty: 0.001,
      costBasis: 50,
      sourceOrderIds: [],
      buyOrders: [],
      mergeCount: 0,
    };
    const collapseSource = {
      ...body,
      id: 'body-source-87654321',
      tier: 'asteroid',
      assetQty: 0.001,
      costBasis: 100,
      sourceOrderIds: [],
      buyOrders: [],
      mergeCount: 0,
    };
    mergeBodies(collapseTarget, collapseSource, 10_000, logger);

    assert.match(events[2].message, /^⬆️ Body 12345678 promoted:/);
    assert.equal(events[2].context.bodyId, collapseTarget.id);
    assert.equal(events[2].context.sourceBodyId, collapseSource.id);
    assert.equal(events[2].context.capitalPercent, 1.5);
  });

  it('logs null capitalPercent and 0% when maxUsdcDeployed <= 0 and skips logging when tier is unchanged', () => {
    const { events, logger } = createCapturingLogger();
    const baseBody = {
      id: 'body-zero-12345678',
      tier: 'asteroid',
      assetQty: 0.001,
      costBasis: 100,
      avgPrice: 100_000,
      tpOrderId: null,
      tpPrice: 0,
      assetOnOrder: 0,
      createdAt: Date.now(),
      lastMergedAt: Date.now(),
      sourceOrderIds: [],
      buyOrders: [],
      mergeCount: 0,
    };

    mergeIntoBody(
      baseBody,
      { totalSize: 0.001, totalValue: 50, totalFees: 0, avgPrice: 50_000 },
      0,
      'buy-zero-cap',
      logger
    );

    assert.equal(baseBody.tier, 'satellite');
    assert.equal(events.length, 1);
    assert.match(events[0].message, /\(0% of capital, \$150\)$/);
    assert.deepEqual(events[0].context, {
      bodyId: baseBody.id,
      orderId: 'buy-zero-cap',
      oldTier: 'asteroid',
      newTier: 'satellite',
      capitalPercent: null,
      costBasis: 150,
    });

    // No-op when tier does not change
    mergeIntoBody(
      baseBody,
      { totalSize: 0.0001, totalValue: 10, totalFees: 0, avgPrice: 100_000 },
      100_000,
      'buy-same-tier',
      logger
    );
    assert.equal(baseBody.tier, 'satellite');
    assert.equal(events.length, 1);

    const mergeTarget = {
      ...baseBody,
      id: 'body-neg-target12',
      tier: 'asteroid',
      costBasis: 100,
      sourceOrderIds: [],
      buyOrders: [],
      mergeCount: 0,
    };
    const mergeSource = {
      ...baseBody,
      id: 'body-neg-source34',
      tier: 'satellite',
      costBasis: 50,
      sourceOrderIds: [],
      buyOrders: [],
      mergeCount: 0,
    };
    mergeBodies(mergeTarget, mergeSource, -100, logger);

    assert.equal(mergeTarget.tier, 'satellite');
    assert.equal(events.length, 2);
    assert.match(events[1].message, /\(0% of capital, \$150\)$/);
    assert.deepEqual(events[1].context, {
      bodyId: mergeTarget.id,
      sourceBodyId: mergeSource.id,
      oldTier: 'asteroid',
      newTier: 'satellite',
      capitalPercent: null,
      costBasis: 150,
    });
  });
});
