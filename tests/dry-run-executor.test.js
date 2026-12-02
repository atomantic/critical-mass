// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createDryRunExecutor } = require('../src/dry-run-executor');

// Minimal config: only the fields exercised by the body-TP round-trip path.
const baseConfig = (overrides = {}) => ({
  entryOffsetBps: 0,
  orderStaleMs: 60_000,
  tpUpdateThresholdPct: 0.5,
  holdbackRatio: 0.5,
  maxOpenOrders: 100,
  feeRate: 0.001, // 0.1% per side
  ...overrides,
});

// Market state stub (only lastPrice/regime are read for logging).
const marketState = () => ({ lastPrice: 0, regime: 'NEUTRAL' });

describe('dry-run body-TP cost basis — round-trip fee parity (#133)', () => {
  it('folds the buy-side entry fee into the body cost basis', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    // 1) Place + fill an entry so the executor knows the body's real entry price.
    const entryPrice = 100_000;
    const sizeUsdc = 1000; // 0.01 BTC @ 100k
    const placed = await exec.placeEntryBid(sizeUsdc, entryPrice, entryPrice * 1.0001);
    assert.ok(placed.success);
    // Drop price to the bid level so the entry fills at entryPrice.
    exec.checkEntryFills(placed.price);

    const qty = placed.assetQty; // filled buy size
    const expectedEntryFee = qty * placed.price * config.feeRate;

    // 2) Place a body TP for the full filled qty and capture the stamped basis.
    const tpPrice = 110_000;
    const tpRes = await exec.placeBodyTpOrder(qty, tpPrice, 'body-1');
    assert.ok(tpRes.success);

    const bodyInfo = exec._test.getBodyByTpOrderId(tpRes.orderId);
    assert.ok(bodyInfo, 'body tracking should exist');

    // Cost basis must be entry-priced + entry fee (NOT TP-priced, NOT gross).
    const expectedBasis = (qty * placed.price) + expectedEntryFee;
    assert.ok(
      Math.abs(bodyInfo.costBasis - expectedBasis) < 1e-6,
      `body cost basis ${bodyInfo.costBasis} should equal entry notional + entry fee ${expectedBasis}`,
    );
    // Regression guard: must not be the old TP-notional stamp.
    assert.notEqual(bodyInfo.costBasis, qty * tpPrice);

    // 3) Fill the body TP and verify P&L nets BOTH legs' fees.
    exec.checkTpFills(tpPrice);

    const filled = exec.getFilledOrders().find((o) => o.isBody);
    assert.ok(filled, 'body TP should be filled');

    // Expected round-trip P&L:
    //   netProceeds = qty*tpPrice*(1 - feeRate)
    //   costBasis   = qty*entryPrice + entryFee
    //   pnl         = netProceeds - costBasis
    const grossProceeds = qty * tpPrice;
    const sellFee = grossProceeds * config.feeRate;
    const expectedPnl = (grossProceeds - sellFee) - expectedBasis;

    assert.ok(
      Math.abs(filled.pnl - expectedPnl) < 1e-6,
      `body PnL ${filled.pnl} should net both legs' fees (expected ${expectedPnl})`,
    );

    // Round-trip fee total embedded in the cycle should be ~both legs (~0.2% of
    // notional combined), proving the buy-side leg is no longer omitted.
    const grossPnl = grossProceeds - (qty * placed.price);
    const totalFees = grossPnl - filled.pnl;
    const expectedTotalFees = expectedEntryFee + sellFee;
    assert.ok(
      Math.abs(totalFees - expectedTotalFees) < 1e-6,
      `round-trip fees ${totalFees} should equal entry+sell fees ${expectedTotalFees}`,
    );
    assert.ok(expectedEntryFee > 0, 'entry fee leg must be non-zero');
  });

  it('honors an explicit zero fee rate (no fee folded)', async () => {
    const config = baseConfig({ feeRate: 0 });
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const placed = await exec.placeEntryBid(1000, 100_000, 100_010);
    exec.checkEntryFills(placed.price);
    const qty = placed.assetQty;

    const tpRes = await exec.placeBodyTpOrder(qty, 110_000, 'body-1');
    const bodyInfo = exec._test.getBodyByTpOrderId(tpRes.orderId);
    // Zero fee => basis is exactly the entry notional.
    assert.ok(Math.abs(bodyInfo.costBasis - qty * placed.price) < 1e-6);
  });
});

describe('dry-run body-TP cost basis — per-body avgBuyPrice, not cross-body drift (#213E follow-up)', () => {
  it('seeds a new body from its own avgBuyPrice instead of the running cross-body average', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    // Body 1 buys at 100k. In a celestial-hierarchy engine no legacy TP ever
    // fills to reset currentCycleTracking, so by the time body 2 buys the
    // running cross-body average has already drifted toward 100k.
    const placed1 = await exec.placeEntryBid(1000, 100_000, 100_010);
    exec.checkEntryFills(placed1.price);
    await exec.placeBodyTpOrder(placed1.assetQty, 110_000, 'body-1', 100_000);

    // Body 2 buys at 150k — a very different price. Without threading its own
    // avgBuyPrice through, placeBodyTpOrder would fall back to
    // getAverageEntryPrice(), which is still weighted toward body 1's 100k.
    const placed2 = await exec.placeEntryBid(1000, 150_000, 150_015);
    exec.checkEntryFills(placed2.price);
    const tpRes2 = await exec.placeBodyTpOrder(placed2.assetQty, 165_000, 'body-2', 150_000);

    const bodyInfo2 = exec._test.getBodyByTpOrderId(tpRes2.orderId);
    const expectedBasis2 = (placed2.assetQty * 150_000) * (1 + config.feeRate);
    assert.ok(
      Math.abs(bodyInfo2.costBasis - expectedBasis2) < 1e-6,
      `body-2 cost basis ${bodyInfo2.costBasis} should be seeded from its own avgBuyPrice (150k), got basis implying a blended average (expected ${expectedBasis2})`,
    );
  });

  it('falls back to getAverageEntryPrice() when no avgBuyPrice is supplied (back-compat)', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const placed = await exec.placeEntryBid(1000, 100_000, 100_010);
    exec.checkEntryFills(placed.price);
    const tpRes = await exec.placeBodyTpOrder(placed.assetQty, 110_000, 'body-1');

    const bodyInfo = exec._test.getBodyByTpOrderId(tpRes.orderId);
    const expectedBasis = (placed.assetQty * placed.price) * (1 + config.feeRate);
    assert.ok(Math.abs(bodyInfo.costBasis - expectedBasis) < 1e-6);
  });
});

describe('dry-run multi-entry weighted entry price — per-cycle, not global (#152)', () => {
  // Fill an entry at `price` and return its filled asset qty.
  const fillEntry = async (exec, sizeUsdc, price) => {
    const placed = await exec.placeEntryBid(sizeUsdc, price, price * 1.0001);
    assert.ok(placed.success);
    exec.checkEntryFills(placed.price);
    return placed.assetQty;
  };

  it('weights the 2nd+ entry of a later cycle by that cycle\'s volume only', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    // --- Cycle 1: two entries, then close via a body TP so the cycle resets. ---
    const q1a = await fillEntry(exec, 1000, 100_000);
    const q1b = await fillEntry(exec, 1000, 100_000);
    const cycle1Qty = q1a + q1b; // stays in the GLOBAL simulatedTotalBought after the sell

    const tpRes = await exec.placeTakeProfitOrder(cycle1Qty, 110_000, { forceUpdate: true });
    assert.ok(tpRes.success);
    exec.checkTpFills(110_000); // take_profit fill records cycle analytics + resets tracking
    // Cycle closed: currentCycleTracking reset, but global cumulative bought retained.
    assert.equal(exec.getOptimalTpAnalytics().currentCycle, null);

    // --- Cycle 2: two entries at different prices. ---
    const q2a = await fillEntry(exec, 1000, 50_000);
    const q2b = await fillEntry(exec, 1000, 70_000);

    // Correct weighted average uses ONLY cycle 2's accumulated quantity.
    const expected = (50_000 * q2a + 70_000 * q2b) / (q2a + q2b);

    // Buggy value (pre-#152): weights by the GLOBAL cumulative bought, which still
    // includes cycle 1's volume — inflating the basis on the 2nd entry.
    const buggy = (50_000 * (cycle1Qty + q2a) + 70_000 * q2b) / (cycle1Qty + q2a + q2b);

    const entryPrice = exec.getOptimalTpAnalytics().currentCycle.entryPrice;
    assert.ok(
      Math.abs(entryPrice - expected) < 1e-6,
      `cycle-2 entry price ${entryPrice} should be the per-cycle weighted avg ${expected}`,
    );
    // Regression guard: must NOT match the global-weighted (buggy) value.
    assert.ok(
      Math.abs(entryPrice - buggy) > 1e-6,
      `cycle-2 entry price ${entryPrice} must not use global cumulative bought (${buggy})`,
    );
  });

  it('first-cycle multi-entry average is unchanged (no regression)', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const qa = await fillEntry(exec, 1000, 80_000);
    const qb = await fillEntry(exec, 1000, 120_000);
    const expected = (80_000 * qa + 120_000 * qb) / (qa + qb);

    const entryPrice = exec.getOptimalTpAnalytics().currentCycle.entryPrice;
    assert.ok(
      Math.abs(entryPrice - expected) < 1e-6,
      `first-cycle entry price ${entryPrice} should equal weighted avg ${expected}`,
    );
  });
});

it('dry-run blocks zero and crossed books with the live rejection reason', async () => {
  const exec = createDryRunExecutor('coinbase', baseConfig(), marketState(), {}, 'BTC-USD');
  for (const [bid, ask] of [[0, 100], [100, 0], [101, 100]]) {
    assert.deepEqual(
      await exec.placeEntryBid(100, bid, ask),
      { success: false, errorMessage: 'invalid bid/ask' }
    );
  }

  assert.equal(exec.getPendingCounts().entries, 0);
  assert.deepEqual(exec.getDecisionLog().map(({ action, details }) => [action, details.reason]), [
    ['entry_blocked', 'invalid bid/ask'],
    ['entry_blocked', 'invalid bid/ask'],
    ['entry_blocked', 'invalid bid/ask'],
  ]);
});

describe('dry-run entry fills only at or below the limit price (#154)', () => {
  it('does NOT fill a buy limit while the market trades above it', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const bid = 100_000;
    const placed = await exec.placeEntryBid(1000, bid, bid * 1.0001);
    assert.ok(placed.success);
    assert.equal(placed.price, bid, 'entryOffsetBps=0 ⇒ bid placed at the limit');

    // Market 0.05% ABOVE the limit — inside the old +0.1% tolerance that wrongly filled.
    exec.checkEntryFills(placed.price * 1.0005);
    assert.equal(
      exec.getOptimalTpAnalytics().currentCycle,
      null,
      'entry must not fill while price is above the limit',
    );

    // Even right at the old tolerance edge (+0.1%) it must stay unfilled.
    exec.checkEntryFills(placed.price * 1.001);
    assert.equal(
      exec.getOptimalTpAnalytics().currentCycle,
      null,
      'entry must not fill at the +0.1% tolerance edge',
    );
  });

  it('fills exactly at the limit price (parity with the TP-side check)', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const bid = 100_000;
    const placed = await exec.placeEntryBid(1000, bid, bid * 1.0001);
    assert.ok(placed.success);

    exec.checkEntryFills(placed.price);
    const cycle = exec.getOptimalTpAnalytics().currentCycle;
    assert.ok(cycle, 'entry fills when the market reaches the limit');
    assert.equal(cycle.entryPrice, placed.price, 'fill price is the limit price');
  });

  it('fills when the market trades below the limit', async () => {
    const config = baseConfig();
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const bid = 100_000;
    const placed = await exec.placeEntryBid(1000, bid, bid * 1.0001);
    assert.ok(placed.success);

    exec.checkEntryFills(placed.price * 0.999);
    assert.ok(
      exec.getOptimalTpAnalytics().currentCycle,
      'entry fills when price drops below the limit',
    );
  });
});

describe('dry-run per-order adaptive stale timeout', () => {
  it('checkEntryFills honors order.staleMs over config.orderStaleMs', async () => {
    const config = baseConfig(); // orderStaleMs: 60_000
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const bid = 100_000;
    // Deep momentum-down bid placed with a 5-minute adaptive window.
    const placed = await exec.placeEntryBid(1000, bid, bid * 1.0001, 0, 18, 300_000);
    assert.ok(placed.success);

    // Backdate past the 60s global timeout but inside the adaptive window.
    const order = exec.getPendingEntries().get(placed.orderId);
    order.placedAt = Date.now() - 120_000;
    exec.checkEntryFills(placed.price * 1.001); // price above limit — no fill
    assert.ok(
      exec.getPendingEntries().has(placed.orderId),
      'order with adaptive staleMs must survive past the global timeout',
    );

    // Backdate past the adaptive window — now it goes stale.
    order.placedAt = Date.now() - 400_000;
    exec.checkEntryFills(placed.price * 1.001);
    assert.ok(
      !exec.getPendingEntries().has(placed.orderId),
      'order must be cancelled once its adaptive window elapses',
    );
  });

  it('falls back to config.orderStaleMs when no per-order timeout was given', async () => {
    const config = baseConfig(); // orderStaleMs: 60_000
    const exec = createDryRunExecutor('coinbase', config, marketState(), {}, 'BTC-USD');
    exec.setPriceIncrement(0.01);

    const bid = 100_000;
    const placed = await exec.placeEntryBid(1000, bid, bid * 1.0001);
    assert.ok(placed.success);

    const order = exec.getPendingEntries().get(placed.orderId);
    order.placedAt = Date.now() - 120_000;
    exec.checkEntryFills(placed.price * 1.001);
    assert.ok(
      !exec.getPendingEntries().has(placed.orderId),
      'order without staleMs must expire on the global timeout',
    );
  });
});
