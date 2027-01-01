// @ts-check
//
// Issue #3167: a body's take-profit is reported cancelled with nothing filled,
// the body is merged away, and a fill then arrives for the old order. The sale
// must come out of whatever body holds those buys now.
//
// Issue #3166: a roll-up that starts while a fill is re-placing a body's
// take-profit must be refused, or that take-profit is left live with no owner.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-late-merged-tp-fill-test');
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const celestialHierarchy = require('../src/regime/celestial-hierarchy');

/** @type {any[]} */
const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

const near = (/** @type {number} */ actual, /** @type {number} */ expected, /** @type {string} */ label, eps = 1e-7) =>
  assert.ok(Math.abs(actual - expected) < eps, `${label}: expected ${expected}, got ${actual}`);

const rawFill = (/** @type {string} */ side, /** @type {string} */ orderId, /** @type {string} */ tradeId, /** @type {number} */ size, /** @type {number} */ price) => ({
  tradeId, orderId, side, price: String(price), size: String(size), totalCommission: '0', rebate: '0',
  liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString(),
});

/** An engine over an in-memory exchange book that can report a cancel before its fill. */
const setup = (/** @type {Array<[string, number, number]>} */ specs) => {
  const pair = `__test3167${String.fromCharCode(97 + engines.length)}__`;

  /** @type {Map<string, {size: number, open: boolean, filledOnCancel?: number}>} */
  const book = new Map();
  /** @type {Record<string, any[]>} */
  const fills = {};
  let seq = 0;
  const adapter = {
    getOrder: async (/** @type {string} */ _id) => (/** @type {any} */ ({ filledSize: 0, status: 'OPEN' })),
    getOpenOrders: async () => [],
    getOrderFills: async (/** @type {string} */ id) => fills[id] || [],
  };
  const executor = {
    cancelBodyTpOrder: async (/** @type {string} */ _bodyId, /** @type {string} */ id) => {
      const order = book.get(id);
      if (order) order.open = false;
      const filledSize = order?.filledOnCancel || 0;
      return { cancelled: true, filled: false, filledSize, filledValue: filledSize * 53000, averageFilledPrice: filledSize ? 53000 : 0, totalFees: 0 };
    },
    placeBodyTpOrder: async (/** @type {number} */ size) => {
      const orderId = `new-tp-${++seq}`;
      book.set(orderId, { size, open: true });
      return { success: true, orderId };
    },
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    markSettled() {}, removeBodyTracking() {}, handleOrderFill(/** @type {string} */ _id) {}, handleOrderCancel() {},
    getPendingCounts: () => ({ total: 0 }), getPendingLadderOrders: () => [], getPendingOrdersList: () => [],
    getPendingEntries: () => [], getOrderPlacedAt: () => null, isLadderOrder: () => false,
  };
  const newEngine = () => {
    /** @type {any} */
    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
    engines.push(eng);
    eng._test.setRunning(true);
    eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
    eng._test.setAdapter(adapter);
    eng._test.setOrderExecutor(executor);
    return eng;
  };
  const eng = newEngine();
  const ledger = eng.getFillLedger();
  ledger.startNewCycle();
  const pos = eng._getPositionState();
  pos.celestialBodies = specs.map(([id, qty, price]) => {
    ledger.ingestFill(rawFill('buy', `buy-${id}`, `buy-${id}-t`, qty, price));
    book.set(`tp-${id}`, { size: qty * 0.99, open: true });
    return {
      ...celestialHierarchy.createNewBody({ assetQty: qty, costBasis: qty * price, avgPrice: price }, `buy-${id}`),
      id, tpOrderId: `tp-${id}`, tpPrice: price * 1.04, assetOnOrder: qty * 0.99,
    };
  });
  const bodies = () => pos.celestialBodies;
  const bodyOf = (/** @type {string} */ id) => bodies().find((/** @type {any} */ b) => b.id === id);
  let bought = specs.reduce((sum, [, qty]) => sum + qty, 0);
  let spent = specs.reduce((sum, [, qty, price]) => sum + qty * price, 0);
  return {
    eng, pair, pos, ledger, book, fills, adapter, executor, bodies, bodyOf, newEngine,
    addBought: (/** @type {number} */ qty, /** @type {number} */ price) => { bought += qty; spent += qty * price; },
    /** Deliver a sell fill of `size` (a new trade) on `orderId`. */
    sell: (/** @type {string} */ orderId, /** @type {number} */ size, price = 52000) => {
      const rows = (fills[orderId] ||= []);
      rows.push(rawFill('sell', orderId, `${orderId}-t${rows.length}`, size, price));
      const total = rows.reduce((sum, r) => sum + Number(r.size), 0);
      return eng._test.handleOrderFill({ orderId, side: 'sell', status: 'FILLED', filledSize: total, averageFilledPrice: price, isPartialFill: false });
    },
    /** bodies + reserves == bought − sold, the ledger agrees per buy, and P&L is the cash gained. */
    assertIdentities: () => {
      const sells = Object.values(fills).flat().filter(f => f.side === 'sell');
      const sold = sells.reduce((sum, f) => sum + Number(f.size), 0);
      const proceeds = sells.reduce((sum, f) => sum + Number(f.size) * Number(f.price), 0);
      const inBodies = bodies().reduce((/** @type {number} */ sum, /** @type {any} */ b) => sum + b.assetQty, 0);
      const bodyCost = bodies().reduce((/** @type {number} */ sum, /** @type {any} */ b) => sum + b.costBasis, 0);
      const derived = ledger.getDerivedRealizedPnL();
      near(inBodies + derived.realizedAssetPnL, bought - sold, 'bodies + reserves');
      near(derived.heldOpenAssetQty, inBodies, 'ledger open quantity');
      near(derived.realizedPnL, proceeds - spent + bodyCost, 'realized P&L', 0.011);
      return { inBodies, derived };
    },
    /** Every body has one live sell no larger than it, and no other sell is live. */
    assertSellsOwned: () => {
      const open = [...book].filter(([, o]) => o.open).map(([id]) => id).sort();
      assert.deepEqual(open, bodies().map((/** @type {any} */ b) => b.tpOrderId).sort());
      for (const b of bodies()) assert.ok(/** @type {any} */ (book.get(b.tpOrderId)).size <= b.assetQty + 1e-9, 'sell is covered by its body');
    },
  };
};

const rollUp = async (/** @type {any} */ eng, /** @type {string} */ id, /** @type {string} */ targetId) => {
  const result = await eng.manualMergeBody(id, { targetId });
  assert.equal(result.success, true, result.message);
};

describe('late fill of a merged-away body\'s old take-profit (#3167)', () => {
  for (const [name, size] of /** @type {Array<[string, number]>} */ ([['full', 0.0099], ['partial', 0.004]])) {
    it(`a ${name} fill comes out of the survivor, books no holdback and re-sizes its sell`, async () => {
      const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
      await rollUp(t.eng, 'src', 'tgt');
      await t.sell('tp-src', size);

      near(t.bodyOf('tgt').assetQty, 0.02 - size, 'survivor quantity');
      near(t.bodyOf('tgt').costBasis, 1015 - size * 50000, 'survivor cost', 0.011);
      near(t.ledger.getSellBooking('tp-src').bodyPnl, size * 2000, 'P&L uses the cost removed', 0.011);
      assert.deepEqual(t.ledger.getBuyOrderConsumption('buy-src').consumedBy, { 'tp-src': size });
      assert.equal(t.ledger.getBuyOrderConsumption('buy-tgt').consumedBy, null);
      assert.equal(t.assertIdentities().derived.realizedAssetPnL, 0, 'no holdback booked');
      t.assertSellsOwned();
    });
  }

  it('replaying the fill changes nothing, and a later tranche of the order is added', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    await rollUp(t.eng, 'src', 'tgt');
    await t.sell('tp-src', 0.004);
    const before = JSON.stringify([t.bodies(), t.ledger.getSellBooking('tp-src'), t.eng.getStatus().config?.maxUsdcDeployed]);
    t.eng._test.expiringStores.sell.clear();
    await t.eng._test.handleOrderFill({ orderId: 'tp-src', side: 'sell', status: 'FILLED', filledSize: 0.004, averageFilledPrice: 52000 });
    assert.equal(JSON.stringify([t.bodies(), t.ledger.getSellBooking('tp-src'), t.eng.getStatus().config?.maxUsdcDeployed]), before);

    await t.sell('tp-src', 0.005);
    near(t.bodyOf('tgt').assetQty, 0.011, 'survivor quantity');
    near(t.ledger.getBuyOrderConsumption('buy-src').consumedBy['tp-src'], 0.009, 'consumption adds up');
    t.assertIdentities();
    t.assertSellsOwned();
  });

  it('books a fill delivered days after a merge without a restart', async context => {
    const now = Date.now();
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    await rollUp(t.eng, 'src', 'tgt');
    context.mock.timers.tick(3 * 24 * 60 * 60 * 1000);
    await t.sell('tp-src', 0.009);

    near(t.bodyOf('tgt').assetQty, 0.011, 'survivor quantity');
    t.assertIdentities();
    t.assertSellsOwned();
  });

  it('recovers cumulative fills from exchange status across two restarts', async context => {
    const now = Date.now();
    context.mock.timers.enable({ apis: ['Date'], now });
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    await rollUp(t.eng, 'src', 'tgt');
    t.adapter.getOpenOrders = async () => [...t.book]
      .filter(([, order]) => order.open)
      .map(([orderId]) => ({ orderId }));
    const checked = new Set();
    t.adapter.getOrder = async (orderId) => {
      checked.add(orderId);
      const filledSize = (t.fills[orderId] || []).reduce((sum, row) => sum + Number(row.size), 0);
      return { orderId, status: 'CANCELLED', filledSize, averageFilledPrice: 52000, totalFees: 0 };
    };
    t.eng._test.clearTimers();

    for (const [index, size] of [0.004, 0.005].entries()) {
      context.mock.timers.setTime(now + (index + 1) * 3 * 24 * 60 * 60 * 1000);
      (t.fills['tp-src'] ||= []).push(rawFill('sell', 'tp-src', `offline-${index}`, size, 52000));
      const restored = t.newEngine();
      assert.equal(restored._test.loadLiveState(), true);
      checked.clear();
      await restored._test.checkOfflineOrderFills();

      assert.deepEqual([...checked].filter(orderId => orderId === 'tp-src' || orderId === 'tp-tgt').sort(), ['tp-src', 'tp-tgt']);
      const ledger = restored.getFillLedger();
      const [survivor] = restored._getPositionState().celestialBodies;
      const totalSold = index === 0 ? 0.004 : 0.009;
      near(survivor.assetQty, 0.02 - totalSold, 'survivor quantity');
      near(survivor.costBasis, 1015 - totalSold * 50000, 'survivor cost', 0.011);
      assert.deepEqual(ledger.getBuyOrderConsumption('buy-src').consumedBy, { 'tp-src': totalSold });
      assert.ok(t.book.get(survivor.tpOrderId).size <= survivor.assetQty);
      const booking = ledger.getSellBooking('tp-src');
      near(booking.bodyPnl, totalSold * 2000, 'P&L for the cumulative sale', 0.011);

      await restored._test.checkOfflineOrderFills();
      assert.deepEqual(ledger.getSellBooking('tp-src'), booking, 'recovery is idempotent');
      near(survivor.assetQty, 0.02 - totalSold, 'replay leaves the position alone');
      restored._test.clearTimers();
    }
  });

  it('follows the buys when the survivor has merged again', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500], ['top', 0.02, 53000]]);
    await rollUp(t.eng, 'src', 'tgt');
    await rollUp(t.eng, 'tgt', 'top');
    await t.sell('tp-src', 0.0099);
    near(t.bodyOf('top').assetQty, 0.0301, 'final survivor quantity');
    await t.sell('tp-tgt', 0.0099);
    near(t.bodyOf('top').assetQty, 0.0202, 'both late sales are out');
    t.assertIdentities();
    t.assertSellsOwned();
  });

  it('charges a second late sale what its still-open buys cost, not the old average', async () => {
    const t = setup([['a', 0.01, 50000], ['b', 0.01, 52000], ['top', 0.02, 53000]]);
    await rollUp(t.eng, 'a', 'b');
    const merged = t.bodyOf('b').tpOrderId; // covers both buys at an average of 51000
    await rollUp(t.eng, 'b', 'top');
    await t.sell('tp-a', 0.0099); // leaves almost only the 52000 buy of that pair
    await t.sell(merged, 0.0101);
    near(t.ledger.getSellBooking(merged).bodyCostBasis, 0.0001 * 50000 + 0.01 * 52000, 'cost of the open buys', 0.011);
    const { pairCycleFills } = require('../shared/cycle-pairing.mjs');
    near(t.ledger.getSellBooking(merged).bodyCostBasis, pairCycleFills(t.ledger.getAllFills()).sells.get(merged).linkedCost, 'cost of its linked buys', 0.011);
    t.assertIdentities();
  });

  for (const late of ['src', 'tgt']) {
    it(`handles a survivor that already sold part of itself (late fill of ${late})`, async () => {
      const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
      await rollUp(t.eng, 'src', 'tgt');
      const tp = t.bodyOf('tgt').tpOrderId;
      t.book.get(tp).open = false;
      await t.sell(tp, 0.008, 53000);
      near(t.bodyOf('tgt').assetQty, 0.012, 'after its own partial sale');
      await t.sell(`tp-${late}`, 0.0099);
      near(t.bodyOf('tgt').assetQty, 0.0021, 'after the late sale');
      t.assertIdentities();
      t.assertSellsOwned();
    });
  }

  it('draws the sale from reserves at zero cost when the survivor has sold out', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500], ['other', 0.02, 60000]]);
    await rollUp(t.eng, 'src', 'tgt');
    const tp = t.bodyOf('tgt').tpOrderId;
    t.book.get(tp).open = false;
    await t.sell(tp, t.book.get(tp).size, 53000);
    assert.equal(t.bodyOf('tgt'), undefined);
    await t.sell('tp-src', 0.004);
    near(t.ledger.getSellBooking('tp-src').bodyReservesSoldAsset, 0.004, 'reserves sold');
    near(t.ledger.getSellBooking('tp-src').bodyPnl, 208, 'all proceeds are gain', 0.011);
    near(t.bodyOf('other').assetQty, 0.02, 'an unrelated body is untouched');
    t.assertIdentities();
  });

  it('removes a survivor the late sale drains and owes the cycle reset', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    await rollUp(t.eng, 'src', 'tgt');
    const tp = t.bodyOf('tgt').tpOrderId;
    t.book.get(tp).open = false;
    await t.sell(tp, 0.0105, 53000);
    await t.sell('tp-src', 0.0099);
    assert.deepEqual(t.bodies(), []);
    assert.equal(t.pos.pendingCycleResetFor, 'tp-src');
    assert.equal(t.pos.cyclesCompleted, 1);
    near(t.ledger.getSellBooking('tp-src').bodyReservesSoldAsset, 0.0004, 'the excess came from reserves');
    t.assertIdentities();
    assert.deepEqual([...t.book].filter(([id, o]) => o.open && id.startsWith('new')), []);
  });

  it('closes a drained survivor whose own sell also executed during its cancel', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500], ['other', 0.02, 60000]]);
    await rollUp(t.eng, 'src', 'tgt');
    const first = t.bodyOf('tgt').tpOrderId;
    t.book.get(first).open = false;
    await t.sell(first, 0.0105, 53000);
    const tp = t.bodyOf('tgt').tpOrderId;
    t.book.get(tp).filledOnCancel = 0.001;
    t.fills[tp] = [rawFill('sell', tp, `${tp}-t0`, 0.001, 53000)];
    t.adapter.getOrder = async (id) => ({ orderId: id, filledSize: id === tp ? 0.001 : 0, averageFilledPrice: 53000, status: 'CANCELLED' });
    await t.sell('tp-src', 0.0099);
    assert.deepEqual(t.bodies().map((/** @type {any} */ b) => b.id), ['other'], 'no body is left with a negative quantity');
    t.assertIdentities();
    t.assertSellsOwned();
  });

  it('books a partial fill of the survivor\'s own sell before re-placing it', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    await rollUp(t.eng, 'src', 'tgt');
    const tp = t.bodyOf('tgt').tpOrderId;
    t.book.get(tp).filledOnCancel = 0.003;
    t.fills[tp] = [rawFill('sell', tp, `${tp}-t0`, 0.003, 53000)];
    t.adapter.getOrder = async (/** @type {string} */ id) => ({ orderId: id, filledSize: id === tp ? 0.003 : 0, averageFilledPrice: 53000, status: 'CANCELLED' });
    await t.sell('tp-src', 0.0099);
    near(t.bodyOf('tgt').assetQty, 0.0071, 'both sales are out');
    near(t.ledger.getSellBooking(tp).bookedSize, 0.003, 'the survivor\'s own sale is booked');
    t.assertIdentities();
    t.assertSellsOwned();
  });

  for (const marker of ['pendingTpCancelExecution', 'knownTpFilled']) {
    it(`leaves a survivor's sell alone while a known sale of it waits to be booked (${marker})`, async () => {
      const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
      await rollUp(t.eng, 'src', 'tgt');
      const tp = t.bodyOf('tgt').tpOrderId;
      t.bodyOf('tgt')[marker] = { orderId: tp, filledSize: 0.003 };
      await t.sell('tp-src', 0.0099);
      assert.equal(t.bodyOf('tgt').tpOrderId, tp);
      assert.equal(t.bodyOf('tgt')[marker].filledSize, 0.003);
      near(t.bodyOf('tgt').assetQty, 0.0101, 'the late sale is still deducted');
    });
  }

  it('takes the sale from both halves of a split survivor', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    await rollUp(t.eng, 'src', 'tgt');
    const split = await t.eng.splitBody('tgt', { movedOrderIds: ['buy-src'] });
    assert.equal(split.success, true, split.message);
    await t.sell('tp-src', 0.0099);
    near(t.bodyOf('tgt').assetQty, 0.01, 'the half without those buys is untouched');
    await t.sell('tp-tgt', 0.004);
    near(t.bodyOf('tgt').assetQty, 0.006, 'the half holding the buy is reduced');
    t.assertIdentities();
  });
});

describe('advancing execution after an aborted body operation (#3192)', () => {
  for (const operation of ['roll-up', 'split']) {
    it(`books only the newly reported sale after an aborted ${operation}`, { timeout: 5000 }, async () => {
      const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
      if (operation === 'split') await rollUp(t.eng, 'src', 'tgt');
      const orderId = operation === 'split' ? t.bodyOf('tgt').tpOrderId : 'tp-src';
      const order = t.book.get(orderId);
      order.filledOnCancel = 0.004;
      t.fills[orderId] = [rawFill('sell', orderId, 'initial', 0.004, 53000)];
      t.adapter.getOrder = async id => id === orderId && !order.open
        ? { status: 'CANCELLED', filledSize: order.filledOnCancel, averageFilledPrice: 53000, totalFees: 0 }
        : { status: 'OPEN', filledSize: 0 };

      const result = operation === 'split'
        ? await t.eng.splitBody('tgt', { movedOrderIds: ['buy-src'] })
        : await t.eng.manualMergeBody('src', { targetId: 'tgt' });
      assert.equal(result.success, false);
      assert.match(result.message, /filled during cancel/);
      near(t.assertIdentities().inBodies, 0.016, 'first reported execution');

      t.fills[orderId].push(rawFill('sell', orderId, 'later', 0.002, 53000));
      /** @type {PromiseWithResolvers<void>} */
      const acknowledged = Promise.withResolvers();
      t.executor.handleOrderFill = id => {
        if (id === orderId) acknowledged.resolve();
      };
      const laterReport = { orderId, side: 'sell', status: 'CANCELLED', isPartialFill: true,
        filledSize: 0.006, averageFilledPrice: 53000 };
      t.eng._test.handleWsOrderUpdate(laterReport);
      await acknowledged.promise;
      near(t.assertIdentities().inBodies, 0.014, 'cumulative execution');
      near(t.ledger.getSellBooking(orderId).bookedSize, 0.006, 'cumulative booking');
      t.assertSellsOwned();

      const before = JSON.stringify([t.bodies(), t.ledger.getSellBooking(orderId)]);
      t.eng._test.expiringStores.sell.clear();
      await t.eng._test.handleOrderFill(laterReport);
      assert.equal(JSON.stringify([t.bodies(), t.ledger.getSellBooking(orderId)]), before);
      t.assertSellsOwned();
    });
  }
});

describe('a late sale that changes a body another action is waiting on', () => {
  /**
   * `tgt` holds the bought `src` buys. Cancels of its sell park in call order;
   * `release(i)` lets the i-th one return.
   */
  const parkedCancels = async (/** @type {number} */ ownSale) => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    await rollUp(t.eng, 'src', 'tgt');
    if (ownSale) {
      const tp = t.bodyOf('tgt').tpOrderId;
      t.book.get(tp).open = false;
      await t.sell(tp, ownSale, 53000);
    }
    /** @type {Array<() => void>} */
    const parked = [];
    const cancel = t.executor.cancelBodyTpOrder;
    t.executor.cancelBodyTpOrder = async (bodyId, id) => {
      const { promise, resolve } = Promise.withResolvers();
      parked.push(() => resolve(undefined));
      await promise;
      return cancel(bodyId, id);
    };
    const waitFor = async (/** @type {number} */ count) => {
      while (parked.length < count) await new Promise((resolve) => { setImmediate(resolve); });
    };
    const buy = () => {
      t.executor.getPendingCounts = () => ({ total: 1_000_000 }); // force a merge into the nearest body
      t.fills['buy-new'] = [rawFill('buy', 'buy-new', 'buy-new-t', 0.01, 51000)];
      t.addBought(0.01, 51000);
      return t.eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', status: 'FILLED', filledSize: 0.01, averageFilledPrice: 51000 });
    };
    /** Let every later cancel through, including those of a follow-up re-place. */
    const releaseAll = () => {
      t.executor.cancelBodyTpOrder = cancel;
      for (const go of parked) go();
    };
    return { t, buy, waitFor, release: (/** @type {number} */ i) => parked[i](), releaseAll };
  };

  for (const [name, ownSale, first] of /** @type {Array<[string, number, number]>} */ ([
    ['drained and removed', 0.012, 1],
    ['drained but not yet removed', 0.012, 0],
    ['reduced and re-placed', 0, 1],
    ['reduced and not yet re-placed', 0, 0],
  ])) {
    it(`a buy keeps an owner and a sell when its merge target is ${name}`, async () => {
      const { t, buy, waitFor, release, releaseAll } = await parkedCancels(ownSale);
      const buying = buy();
      await waitFor(1);
      const selling = t.sell('tp-src', 0.0099);
      await waitFor(2);
      release(first);
      await (first === 1 ? selling : new Promise((resolve) => { setTimeout(resolve, 20); }));
      releaseAll();
      await Promise.all([buying, selling]);

      const owners = t.bodies().filter((/** @type {any} */ b) => b.buyOrders.some((/** @type {any} */ e) => e.orderId === 'buy-new'));
      assert.equal(owners.length, 1, 'one body owns the buy');
      assert.ok(t.bodies().every((/** @type {any} */ b) => b.assetQty > 0), 'no empty body is left');
      t.assertIdentities();
      t.assertSellsOwned();
      assert.equal(t.eng._test.getMergeTpSnapshots().pending.size, 0, 'no snapshot is left pending');
    });
  }

  it('an extend is refused, and stays retryable, when the body sells out during its cancel', async () => {
    const { t, waitFor, releaseAll, release } = await parkedCancels(0.012);
    const extending = t.eng.extendBody('tgt', { assetQty: 0.02, costBasis: 1030, avgPrice: 51500 }, 'buy-tgt');
    await waitFor(1);
    const selling = t.sell('tp-src', 0.0099);
    await waitFor(2);
    release(1);
    await selling;
    releaseAll();
    const result = await extending;
    assert.equal(result.success, false);
    assert.match(result.error, /retry/);
    assert.deepEqual(t.bodies(), []);
  });

  it('a target edit leaves a sell the late sale re-placed during its cancel', async () => {
    const { t, waitFor, releaseAll, release } = await parkedCancels(0);
    const editing = t.eng.setBodyTpPercent('tgt', 5);
    await waitFor(1);
    const selling = t.sell('tp-src', 0.0099);
    await waitFor(2);
    release(1);
    await selling;
    releaseAll();
    assert.equal((await editing).success, false);
    t.assertSellsOwned();
    t.assertIdentities();
  });
});

describe('roll-up while a fill is in flight (#3166)', () => {
  const busy = /order fill is being processed/i;
  /** A buy fill merging into `src`, parked while its new take-profit is being placed. */
  const parkedFill = async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500], ['top', 0.02, 53000]]);
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const entered = Promise.withResolvers();
    const cancel = t.executor.cancelBodyTpOrder;
    t.executor.cancelBodyTpOrder = async (bodyId, id) => { entered.resolve(); await gate.promise; return cancel(bodyId, id); };
    t.executor.getPendingCounts = () => ({ total: 1_000_000 }); // force a merge into the nearest body
    t.fills['buy-new'] = [rawFill('buy', 'buy-new', 'buy-new-t', 0.01, 50000)];
    const fill = t.eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', status: 'FILLED', filledSize: 0.01, averageFilledPrice: 50000 });
    await entered.promise;
    return { t, fill, gate };
  };

  for (const [name, act] of /** @type {Array<[string, (eng: any) => Promise<any>]>} */ ([
    ['roll-up', (eng) => eng.manualMergeBody('src')],
    ['Collapse All', (eng) => eng.rollupAllBodies()],
  ])) {
    it(`refuses a ${name}, which then works once the fill is done`, async () => {
      const { t, fill, gate } = await parkedFill();
      const refused = await act(t.eng);
      assert.equal(refused.success, false);
      assert.match(refused.message, busy);
      assert.equal(t.bodies().length, 3);
      gate.resolve();
      await fill;
      t.assertSellsOwned();
      const done = await act(t.eng);
      assert.equal(done.success, true, done.message);
      t.assertSellsOwned();
    });
  }

  it('a fill arriving during Collapse All waits, and does not abort it', async () => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500], ['top', 0.02, 53000]]);
    /** @type {Promise<any>|undefined} */
    let fill;
    const cancel = t.executor.cancelBodyTpOrder;
    t.fills['buy-new'] = [rawFill('buy', 'buy-new', 'buy-new-t', 0.01, 50000)];
    t.executor.cancelBodyTpOrder = async (bodyId, id) => {
      fill ??= t.eng._test.handleOrderFill({ orderId: 'buy-new', side: 'buy', status: 'FILLED', filledSize: 0.01, averageFilledPrice: 50000 });
      return cancel(bodyId, id);
    };
    const result = await t.eng.rollupAllBodies();
    assert.equal(result.success, true, result.message);
    assert.equal(result.mergedCount, 2);
    await fill;
    t.assertSellsOwned();
  });
});

// A partial fill that outwaits the merge lock books while the roll-up is still
// cancelling that same take-profit. It leaves the cancelled order on the body
// for the roll-up to clear, so the roll-up (or, when it cannot, reconcile) must
// put a sell back on what the body still holds.
describe('a fill booked while a roll-up cancels the same take-profit (#3809)', () => {
  /**
   * Roll `src` into `tgt` while a fill of `orderId` books `booked` mid-cancel.
   * The cancel then reports `reported`, or is not confirmed when that is null.
   */
  const rollUpWithFill = async (/** @type {{orderId: string, booked: number, reported: number|null, afterFill?: (t: any) => Promise<void>}} */ { orderId, booked, reported, afterFill }) => {
    const t = setup([['src', 0.01, 50000], ['tgt', 0.01, 51500]]);
    const order = /** @type {any} */ (t.book.get(orderId));
    const sold = () => (t.fills[orderId] || []).reduce((/** @type {number} */ sum, /** @type {any} */ row) => sum + Number(row.size), 0);
    t.adapter.getOrder = async id => id === orderId && !order.open
      ? { status: 'CANCELLED', filledSize: sold(), averageFilledPrice: 53000, totalFees: 0 }
      : { status: 'OPEN', filledSize: 0 };
    const cancel = t.executor.cancelBodyTpOrder;
    t.executor.cancelBodyTpOrder = async (bodyId, id) => {
      if (id !== orderId) return cancel(bodyId, id);
      order.open = false;
      t.fills[orderId] = [rawFill('sell', orderId, `${orderId}-first`, booked, 53000)];
      // The fill has waited out the merge lock.
      t.eng._test.setMergeInProgress(false);
      await t.eng._test.handleOrderFill({
        orderId, side: 'sell', status: 'CANCELLED', isPartialFill: true, filledSize: booked, averageFilledPrice: 53000, totalFees: 0,
      });
      t.eng._test.setMergeInProgress(true);
      await afterFill?.(t);
      if (reported == null) return { cancelled: false, filled: false, filledSize: 0, filledValue: 0, averageFilledPrice: 0, totalFees: 0 };
      if (reported > booked) t.fills[orderId].push(rawFill('sell', orderId, `${orderId}-rest`, reported - booked, 53000));
      order.filledOnCancel = reported;
      return cancel(bodyId, id);
    };
    const result = await t.eng.manualMergeBody('src', { targetId: 'tgt' });
    t.executor.cancelBodyTpOrder = cancel;
    assert.equal(result.success, false, 'a body that sold during its cancel is not merged');
    return { t, result };
  };
  const reconcile = async (/** @type {any} */ eng) => {
    eng._test.expiringStores.sell.clear(); // past the five-minute dedup window
    await eng._test.reconcileTick();
  };

  for (const leg of ['src', 'tgt']) {
    for (const [name, booked] of /** @type {Array<[string, number]>} */ ([['all', 0.004], ['part', 0.003]])) {
      it(`re-sizes the ${leg} sell when the fill booked ${name} of what the cancel reports`, async () => {
        const orderId = `tp-${leg}`;
        const { t, result } = await rollUpWithFill({ orderId, booked, reported: 0.004 });

        assert.match(result.message, /filled during cancel \(0\.004 .*— booked/);
        const check = () => {
          assert.equal(t.bodies().length, 2);
          near(t.bodyOf(leg).assetQty, 0.006, 'the sale is deducted once');
          assert.equal(t.bodyOf(leg).pendingTpCancelExecution, undefined);
          near(t.ledger.getSellBooking(orderId).bookedSize, 0.004, 'booked size');
          t.assertIdentities();
          t.assertSellsOwned();
        };
        check();
        const sells = t.bodies().map((/** @type {any} */ b) => b.tpOrderId);
        await reconcile(t.eng);
        check();
        assert.deepEqual(t.bodies().map((/** @type {any} */ b) => b.tpOrderId), sells, 'reconcile leaves the sells alone');
      });
    }
  }

  it('books a whole take-profit once and places nothing for the closed body', async () => {
    const { t } = await rollUpWithFill({ orderId: 'tp-src', booked: 0.0099, reported: 0.0099 });

    assert.deepEqual(t.bodies().map((/** @type {any} */ b) => b.id), ['tgt']);
    assert.equal(t.pos.celestialState.bodiesCompleted, 1);
    assert.equal(t.eng._test.getMergeTpSnapshots().completed.has('tp-src'), false);
    t.assertIdentities();
    t.assertSellsOwned();
  });

  it('a repeat of the fill places no sell while the roll-up is still cancelling', async () => {
    /** @type {string|undefined} */
    let tpDuringCancel;
    const { t } = await rollUpWithFill({
      orderId: 'tp-src', booked: 0.004, reported: 0.004,
      afterFill: async (running) => {
        running.eng._test.expiringStores.sell.clear();
        // Past the lock wait, but the roll-up still holds the lock when it is handled.
        running.eng._test.setMergeInProgress(false);
        const getOrderFills = running.adapter.getOrderFills;
        running.adapter.getOrderFills = async (/** @type {string} */ id) => {
          running.eng._test.setMergeInProgress(true);
          return getOrderFills(id);
        };
        await running.eng._test.handleOrderFill({
          orderId: 'tp-src', side: 'sell', status: 'CANCELLED', isPartialFill: true, filledSize: 0.004, averageFilledPrice: 53000, totalFees: 0,
        });
        assert.equal(running.eng._test.getFlags().mergeInProgress, true);
        tpDuringCancel = running.bodyOf('src').tpOrderId;
      },
    });
    assert.equal(tpDuringCancel, 'tp-src', 'the roll-up still owns the cancelled order');
    near(t.bodyOf('src').assetQty, 0.006, 'the sale is deducted once');
    t.assertIdentities();
    t.assertSellsOwned();
  });

  it('reconcile re-sizes the sell when the roll-up could not confirm its cancel', async () => {
    const { t } = await rollUpWithFill({ orderId: 'tp-src', booked: 0.004, reported: null });
    assert.equal(t.bodyOf('src').tpOrderId, 'tp-src', 'an unconfirmed cancel keeps the order on its body');

    await reconcile(t.eng);

    near(t.bodyOf('src').assetQty, 0.006, 'the sale is deducted once');
    t.assertIdentities();
    t.assertSellsOwned();
  });

  for (const [name, reported] of /** @type {Array<[string, number|null]>} */ ([['under-reports the sale', 0.004], ['is not confirmed', null]])) {
    it(`keeps the cancelled order while a known trade is not booked and the cancel ${name}`, async () => {
      const { t } = await rollUpWithFill({
        orderId: 'tp-src', booked: 0.004, reported,
        // Reconcile saw one more trade of this order in the exchange's history.
        afterFill: async (running) => { running.bodyOf('src').knownTpFilled = { orderId: 'tp-src', filledSize: 0.005 }; },
      });
      const placedForSource = () => t.bodyOf('src').tpOrderId !== 'tp-src';
      assert.equal(placedForSource(), false, 'the roll-up lists nothing for inventory that may be sold');
      await reconcile(t.eng);
      assert.equal(placedForSource(), false, 'reconcile waits for the missing trade');

      t.fills['tp-src'].push(rawFill('sell', 'tp-src', 'tp-src-rest', 0.001, 53000));
      await reconcile(t.eng);
      // Without a recorded cancel execution, one pass books and the next re-lists.
      await reconcile(t.eng);

      near(t.bodyOf('src').assetQty, 0.005, 'both trades are deducted once');
      near(t.ledger.getSellBooking('tp-src').bookedSize, 0.005, 'booked size');
      t.assertIdentities();
      t.assertSellsOwned();
    });
  }

  for (const ledgerSaved of [true, false]) {
    it(`a restart during the cancel re-sizes the sell when the sale ${ledgerSaved ? 'was' : 'was not'} saved to the ledger`, async () => {
      /** @type {any} */
      let restored;
      const { t } = await rollUpWithFill({
        orderId: 'tp-src', booked: 0.004, reported: 0.004,
        afterFill: async (running) => {
          if (!ledgerSaved) {
            const file = path.join(isolatedData.fundDir('coinbase', running.pair), 'fill-ledger.json');
            const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
            fs.writeFileSync(file, JSON.stringify(rows.filter((/** @type {any} */ row) => row.orderId !== 'tp-src')));
          }
          restored = running.newEngine();
          assert.equal(restored._test.loadLiveState(), true);
        },
      });
      const body = restored._getPositionState().celestialBodies.find((/** @type {any} */ b) => b.id === 'src');
      assert.equal(body.tpOrderId, 'tp-src', 'the saved body still names the cancelled order');
      const before = restored.getFillLedger().getSellBooking('tp-src');
      assert.equal(before?.bookedSize, ledgerSaved ? 0.004 : undefined);

      t.adapter.getOpenOrders = async () => /** @type {any} */ ([{ orderId: 'tp-tgt' }]);
      await restored._test.checkOfflineOrderFills();

      near(body.assetQty, 0.006, 'the sale is deducted once');
      assert.match(body.tpOrderId, /^new-tp-/);
      assert.ok(/** @type {any} */ (t.book.get(body.tpOrderId)).size <= 0.006, 'the new sell is covered by the body');
      assert.deepEqual(restored.getFillLedger().getSellBooking('tp-src'), before, 'not booked again');
    });
  }
});
