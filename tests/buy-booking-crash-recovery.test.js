// @ts-check
//
// A hard kill while a buy is being booked must restart to one body per
// purchase, one live take-profit per body and no blocking placement intent
// (#3165). Every durable write of the booking, and every order the exchange
// accepts, is a kill point: the fund's files and the exchange book are copied
// there, and a fresh engine is started on each copy.
const { describe, it, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-buy-crash');

const fundPaths = require('../src/config/fund-paths');
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { describePlacementIntents } = require('../src/storage/placement-intent-storage');
const { heldFromLastDay } = require('../src/regime/minimum-buy-rules');
const { near, statusOf, fillOrder, buyOrder, createBookAdapter } = require('./helpers/in-memory-exchange');
const { useVirtualClock } = require('./virtual-clock');

const PAIR = 'CRSH-USD';
const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);

// Each run reads and writes its own copy of the fund directory.
let dataRoot = isolated.root;
fundPaths.getExchangeDataDir = (exchange) => path.join(dataRoot, exchange);

const cleanups = [];
after(() => {
  for (const cleanup of cleanups) cleanup();
  mock.restoreAll();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolated.cleanup();
});

/** An engine on `dataRoot`, trading against the in-memory exchange `book`. */
const openFund = (book, onAccepted = (_order) => {}) => {
  const adapter = createBookAdapter(book, { onAccepted });
  const engine = createRegimeEngine('coinbase', PAIR, { dryRun: false, productId: PAIR }, {});
  const position = engine._getPositionState();
  const executor = createOrderExecutor('coinbase', { orderStaleMs: 1e9, entryOffsetBps: 5 }, adapter, PAIR, {
    isAttachedBodyTp: (id) => (position.celestialBodies || []).some((b) => b.tpOrderId === id),
    onFillDetected: (id, status) => engine._test.handlePolledFill(id, status),
    onEntryCancelled: (id, info) => engine._test.handleEntryCancelled(id, info),
  });
  engine._test.setAdapter(adapter);
  engine._test.setOrderExecutor(executor);
  cleanups.push(() => { engine._test.clearTimers(); executor.clearTimers(); });
  return { engine, position };
};

/**
 * A running fund whose files and exchange book can be copied at every durable
 * write and every accepted order.
 * @returns {{engine: any, position: any, killPoints: {label: string, root: string, book: any[], at: number}[], startCopying: () => void, close: () => void}}
 */
const openFundToKill = (name, book, onAccepted = (_order) => {}) => {
  const liveRoot = path.join(isolated.root, name, 'live');
  dataRoot = liveRoot;
  const killPoints = [];
  let copying = false;
  const copyFund = (label) => {
    if (!copying) return;
    const root = path.join(isolated.root, name, `kill-${killPoints.length}`);
    fs.cpSync(liveRoot, root, { recursive: true, filter: (src) => !src.includes('.lock') });
    // The restarted process is another instance, so the dead one's dispatch blocks.
    const intents = path.join(root, 'coinbase', PAIR, 'placement-intents.json');
    if (fs.existsSync(intents)) {
      fs.writeFileSync(intents, fs.readFileSync(intents, 'utf8').replace(/("instanceId":\s*")[^"]*/g, '$1dead-process'));
    }
    killPoints.push({ label, root, book: structuredClone(book), at: Date.now() });
  };
  const { engine, position } = openFund(book, (order) => {
    onAccepted(order);
    copyFund(`exchange accepted the ${order.side === 'BUY' ? 'buy' : 'take-profit'}`);
  });
  engine._test.setRunning(true);
  engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });

  const originalRename = fs.renameSync;
  const rename = mock.method(fs, 'renameSync', (from, to) => {
    originalRename(from, to);
    if (String(to).endsWith('.json')) copyFund(`wrote ${path.basename(String(to))}`);
  });
  const originalRenameAsync = fs.promises.rename.bind(fs.promises);
  const renameAsync = mock.method(fs.promises, 'rename', async (from, to) => {
    await originalRenameAsync(from, to);
    if (String(to).endsWith('.json')) copyFund(`wrote ${path.basename(String(to))}`);
  });
  return {
    engine, position, killPoints,
    startCopying: () => { copying = true; },
    close: () => { rename.mock.restore(); renameAsync.mock.restore(); engine._test.clearTimers(); },
  };
};

/**
 * Book `passes` in order and copy the fund at every kill point
 * of the last pass.
 */
const bookAndCopyAtEveryStep = async (name, book, passes, { clock = null } = {}) => {
  const { engine, position, killPoints, startCopying, close } = openFundToKill(name, book);
  const finish = (promise) => (clock ? clock.run(promise) : promise);
  for (const [index, { order, size }] of passes.entries()) {
    if (!position.pendingEntryOrders?.some((e) => e.orderId === order.orderId)) {
      position.pendingEntryOrders = [...(position.pendingEntryOrders || []), {
        orderId: order.orderId, price: order.price, assetQty: order.size, sizeUsdc: order.size * order.price, placedAt: Date.now(),
      }];
    }
    engine._test.saveLiveStateGuarded('seed');
    fillOrder(order, size);
    if (index === passes.length - 1) startCopying();
    await finish(engine._test.handleOrderFill({ ...statusOf(order), side: 'buy', isPartialFill: order.status === 'OPEN' }));
  }
  close();
  return { killPoints, position };
};

/**
 * Restart on a copied fund and let reconciliation settle any dead placement.
 * With a virtual clock its timers run too, as they do in the 36 minutes the
 * passes cover; otherwise only the date moves. `tick` runs once the fund is
 * started and after every pass, as price updates would.
 */
const restart = async ({ root, book, at }, { clock = null, tick = async (_engine) => {} } = {}) => {
  if (clock && at != null) clock.reset(at + 1_000);
  dataRoot = root;
  const { engine, position } = openFund(book);
  const finish = (promise) => (clock ? clock.run(promise) : promise);
  let offset = 0;
  const realNow = Date.now;
  const date = clock ? null : mock.method(Date, 'now', () => realNow() + offset);
  try {
    assert.equal((await finish(engine.start())).success, true);
    await finish(tick(engine));
    for (let pass = 0; pass < 6; pass++) {
      if (clock) await clock.advance(6 * 60_000, 60_000);
      else offset += 6 * 60_000;
      await finish(engine._test.reconcileThenEnsureTp());
      await finish(tick(engine));
    }
  } finally {
    date?.mock.restore();
    await finish(engine.stop());
  }
  return position;
};

const assertBookedOnce = (position, book, label) => {
  const buys = book.filter((o) => o.side === 'BUY');
  const bodies = position.celestialBodies;
  const openSells = book.filter((o) => o.side === 'SELL' && o.status === 'OPEN');
  const bought = sum(buys, (o) => o.filledSize);
  assert.ok(near(sum(bodies, (b) => b.assetQty), bought), `${label}: bodies hold ${sum(bodies, (b) => b.assetQty)}, bought ${bought}`);
  assert.ok(Math.abs(sum(bodies, (b) => b.costBasis) - sum(buys, (o) => o.filledSize * o.price)) < 0.011, `${label}: cost booked once`);
  assert.deepEqual(openSells.map((o) => o.orderId).sort(), bodies.map((b) => b.tpOrderId).sort(), `${label}: one live take-profit per body`);
  for (const body of bodies) {
    const tp = openSells.find((o) => o.orderId === body.tpOrderId);
    assert.ok(tp && tp.size <= body.assetQty + 1e-9 && tp.size > body.assetQty * 0.9, `${label}: take-profit covers its body`);
  }
  assert.deepEqual(describePlacementIntents('coinbase', PAIR), [], `${label}: no placement intent left`);
  assert.deepEqual(position.pendingEntryOrders ?? [], [], `${label}: entry retired`);
};

/** A price update on a fund that buys at least $100 a week: longer than any restart below, and it places no normal bids. */
const WEEK = 7 * 86_400_000;
const tickMinimumBuyFund = async (engine) => {
  Object.assign(engine._getConfig(), {
    entryMode: 'reactive', ladderAutoSwitch: false, macroEnabled: false, maxUsdcDeployed: 10_000, maxAssetExposure: 0, maxCycleBuys: 100,
    minIntervalMs: 1e13, minBuyEnabled: true, minBuyUsdc: 100, minBuyIntervalMs: WEEK,
  });
  Object.assign(engine._getMarketState(), { lastPrice: 50_000, bid: 49_999, ask: 50_001 });
  Object.assign(engine._test.getHealth(), { mode: 'ACTIVE', reason: null });
  await engine._test.evaluateEntryTrigger();
};
const DUE_WINDOW = () => ({ startedAt: Date.now() - WEEK, boughtUsdc: 0, lastBuyAt: null });

describe('a kill at any step of a buy booking restarts to one body and one take-profit (#3165)', () => {
  it('new body from a filled buy', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 500 });
    const buy = buyOrder(PAIR, 'buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('new', [buy], [{ order: buy, size: 0.01 }], { clock });
    const labels = killPoints.map((k) => k.label);
    assert.ok(labels.indexOf('wrote regime-state.json') < labels.indexOf('wrote placement-intents.json'),
      `the body is saved before its take-profit is dispatched: ${labels.join(', ')}`);
    assert.ok(labels.includes('exchange accepted the take-profit'));
    for (const [i, kill] of killPoints.entries()) {
      const position = await restart(kill, { clock });
      assertBookedOnce(position, kill.book, `kill ${i} (${kill.label})`);
      assert.equal(position.celestialBodies.length, 1, `kill ${i} (${kill.label})`);
    }
  });

  it('a partly filled buy that fills further while the engine is down', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 500 });
    const buy = buyOrder(PAIR, 'buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('partial', [buy], [{ order: buy, size: 0.004 }], { clock });
    for (const [i, kill] of killPoints.entries()) {
      fillOrder(kill.book[0], 0.006);
      assertBookedOnce(await restart(kill, { clock }), kill.book, `kill ${i} (${kill.label})`);
    }
  });

  it('a take-profit that sells while the engine is down', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 500 });
    const buy = buyOrder(PAIR, 'buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('sold', [buy], [{ order: buy, size: 0.01 }], { clock });
    const sold = killPoints.filter((k) => k.book.length > 1);
    assert.ok(sold.length > 0);
    for (const kill of sold) {
      const tp = kill.book[1];
      fillOrder(tp, tp.size);
      const position = await restart(kill, { clock });
      assert.deepEqual(position.celestialBodies, [], `${kill.label}: the sold body closes and is not rebuilt`);
      assert.deepEqual(kill.book.filter((o) => o.side === 'SELL').map((o) => o.orderId), [tp.orderId], `${kill.label}: nothing is sold twice`);
      assert.deepEqual(describePlacementIntents('coinbase', PAIR), [], kill.label);
    }
  });

  it('the second tranche of a buy a body already holds', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 500 });
    const buy = buyOrder(PAIR, 'buy-1', 0.01, 50000);
    const { killPoints } = await bookAndCopyAtEveryStep('advance', [buy], [{ order: buy, size: 0.004 }, { order: buy, size: 0.006 }], { clock });
    for (const [i, kill] of killPoints.entries()) {
      assertBookedOnce(await restart(kill, { clock }), kill.book, `kill ${i} (${kill.label})`);
    }
  });

  it('a buy merged into an existing body', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 500 });
    const first = buyOrder(PAIR, 'buy-1', 0.01, 50000);
    const second = buyOrder(PAIR, 'buy-2', 0.01, 50000);
    const book = [first, second];
    const { killPoints, position } = await bookAndCopyAtEveryStep('merge', book, [{ order: first, size: 0.01 }, { order: second, size: 0.01 }], { clock });
    assert.equal(position.celestialBodies.length, 1, 'the scenario merges');
    for (const [i, kill] of killPoints.entries()) {
      assertBookedOnce(await restart(kill, { clock }), kill.book, `kill ${i} (${kill.label})`);
    }
  });

  it('a minimum buy that fills at once', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 1000 });
    /** @type {any[]} */
    const book = [];
    // Every step from the moment the exchange has the filled buy.
    const fund = openFundToKill('minimum', book, (order) => {
      if (order.side !== 'BUY') return;
      fillOrder(order, order.size);
      fund.startCopying();
    });
    const { engine, position, killPoints, close } = fund;
    Object.assign(position, { minimumBuy: DUE_WINDOW() });
    engine._test.saveLiveStateGuarded('seed');
    await clock.run(tickMinimumBuyFund(engine));
    close();

    const labels = killPoints.map((k) => k.label);
    assert.equal(labels[0], 'exchange accepted the buy');
    assert.ok(labels.includes('wrote regime-state.json') && labels.includes('wrote placement-intents.json') && labels.includes('exchange accepted the take-profit'),
      `the scenario covers saving, the intent and the take-profit: ${labels.join(', ')}`);
    const spent = book[0].filledSize * book[0].price;
    for (const [i, kill] of killPoints.entries()) {
      const label = `kill ${i} (${kill.label})`;
      const restarted = await restart(kill, { clock, tick: tickMinimumBuyFund });
      assertBookedOnce(restarted, kill.book, label);
      assert.equal(restarted.celestialBodies.length, 1, label);
      assert.equal(kill.book.filter((o) => o.side === 'BUY').length, 1, `${label}: nothing is bought again`);
      assert.ok(restarted.minimumBuy.startedAt >= position.minimumBuy.startedAt, `${label}: the buy ended its week`);
      assert.equal(restarted.minimumBuy.boughtUsdc, 0, `${label}: and counts toward no other`);
      assert.ok(Math.abs(heldFromLastDay(restarted.celestialBodies, Date.now()) - spent) < 0.02, `${label}: the buy counts toward the day once`);
    }
  });

  it('a minimum buy the fund cannot save when the exchange accepts it', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 1000 });
    /** @type {any[]} */
    const book = [];
    let diskFull = false;
    dataRoot = path.join(isolated.root, 'unsaved');
    const { engine, position } = openFund(book, (order) => {
      if (order.side !== 'BUY') return;
      fillOrder(order, order.size);
      diskFull = true;
    });
    engine._test.setRunning(true);
    engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
    Object.assign(position, { minimumBuy: DUE_WINDOW() });
    const originalRename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (diskFull && String(to).endsWith('regime-state.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      originalRename(from, to);
    });
    await clock.run(tickMinimumBuyFund(engine));
    assert.deepEqual(position.pendingEntryOrders, [], 'the order has one owner');
    assert.equal(describePlacementIntents('coinbase', PAIR).length, 1, 'its placement intent');
    assert.deepEqual(position.celestialBodies, []);
    diskFull = false;
    for (let pass = 0; pass < 3; pass++) {
      await clock.run(tickMinimumBuyFund(engine));
      await clock.advance(6 * 60_000, 60_000);
      await clock.run(engine._test.reconcileThenEnsureTp());
    }
    assertBookedOnce(position, book, 'after the disk recovered');
    assert.equal(book.filter((o) => o.side === 'BUY').length, 1, 'nothing is bought again');
  });
});
