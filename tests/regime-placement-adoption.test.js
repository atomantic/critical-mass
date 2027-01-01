// @ts-check
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fundPaths = require('../src/config/fund-paths');
const configUtils = require('../src/config/config-utils');
const originalUpdate = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const { createRegimeEngine } = require('../src/regime/regime-engine');
configUtils.updateRegimeConfig = originalUpdate;
const placementIntents = require('../src/storage/placement-intent-storage');
const { seedPlacementIntent } = require('./helpers/seed-placement-intent');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { CLIENT_ID_SETTLE_MS } = require('../src/storage/placement-evidence');
const PAIR = 'BTC-USDC';
let root;
let engine;
let executor;
let adapter;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'regime-adoption-'));
  mock.method(fundPaths, 'getExchangeDataDir', () => path.join(root, 'coinbase'));
  engine = createRegimeEngine('coinbase', PAIR, { dryRun: false, productId: PAIR }, {});
  adapter = {
    findOrderByClientOrderId: async () => ({ orderId: 'adopted', status: 'OPEN' }),
    getProductIncrements: async () => ({ baseIncrement: '0.00000001', quoteIncrement: '0.00000001', baseMinSize: '0' }),
  };
  executor = createOrderExecutor('coinbase', { entryOffsetBps: 10, orderStaleMs: 30_000 }, adapter, PAIR, {}, PAIR);
  engine._test.setAdapter(adapter);
  engine._test.setOrderExecutor(executor);
});
afterEach(() => {
  engine._test.clearTimers();
  executor.clearTimers();
  mock.restoreAll();
  fs.rmSync(root, { recursive: true, force: true });
});
const makeIntent = async (action, extra = {}) => {
  const intent = await seedPlacementIntent({ exchange: 'coinbase', pair: PAIR, action, price: 120, size: 0.9, sizeUsdc: 108, ...extra });
  await placementIntents.markPlacementIntentUnresolvedAsync('coinbase', PAIR, intent.id, { clientOrderId: 'client-1' });
  return intent.id;
};
const diskPosition = () => JSON.parse(fs.readFileSync(path.join(root, 'coinbase', PAIR, 'regime-state.json'), 'utf8')).position;
const seedBody = () => {
  const body = { id: 'body-1', tier: 'satellite', assetQty: 1, costBasis: 100, avgPrice: 100, tpOrderId: null, tpPrice: 0, assetOnOrder: 0, sourceOrderIds: ['buy-1'], buyOrders: [] };
  engine._getPositionState().celestialBodies = [body];
  engine.getFillLedger().ingestFill({ tradeId: 'buy-fill', orderId: 'buy-1', side: 'buy', price: 100, size: 1, tradeTime: new Date().toISOString() });
  return body;
};

describe('regime operator placement adoption', () => {
  it('persists an entry once when two operator lookups overlap', async () => {
    const id = await makeIntent('entry_bid');
    const results = await Promise.all([
      engine.reconcilePlacementIntent(id, 'adopt'),
      engine.reconcilePlacementIntent(id, 'adopt'),
    ]);
    assert.equal(results.filter(r => r.success).length, 1);
    assert.equal(diskPosition().pendingEntryOrders.length, 1);
    assert.equal(diskPosition().pendingEntryOrders[0].orderId, 'adopted');
    assert.equal(executor.getPendingCounts().total, 1);
  });
  it('persists body ownership and buy-to-sell linkage before releasing the intent', async () => {
    const body = seedBody();
    const id = await makeIntent('body_tp', { bodyId: body.id });
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, true);
    assert.equal(body.tpOrderId, 'adopted');
    assert.equal(body.assetOnOrder, 0.9);
    assert.equal(diskPosition().celestialBodies[0].tpOrderId, 'adopted');
    assert.equal(diskPosition().assetOnOrder, 0.9);
    assert.equal(engine.getFillLedger().getFillsForOrder('buy-1')[0].sellOrderId, 'adopted');
    assert.equal(executor._test.getBodyByTpOrderId('adopted').bodyId, 'body-1');
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, false);
  });
  it('persists an adopted ladder rung for restart and post-poll fill classification', async () => {
    const id = await makeIntent('ladder_entry', { ladderIndex: 3 });
    await engine.reconcilePlacementIntent(id, 'adopt');
    assert.equal(diskPosition().ladderActive, true);
    assert.deepEqual(diskPosition().pendingLadderOrders.map(o => [o.orderId, o.ladderIndex, o.assetQty]), [['adopted', 3, 0.9]]);
    assert.equal(diskPosition().pendingLadderOrders[0].ladderIndex, executor.getPendingLadderOrders()[0].ladderIndex);
    assert.equal(executor.isLadderOrder('adopted'), true);
  });
  for (const action of ['take_profit', 'take_profit_taker', 'take_profit_replacement']) {
    it(`leaves a live legacy ${action} intent blocking: nothing adopts it (#2576)`, async () => {
      engine.getFillLedger().startNewCycle();
      engine.getFillLedger().ingestFill({ tradeId: 'legacy-fill', orderId: 'legacy-buy', side: 'buy', price: 100, size: 1, tradeTime: new Date().toISOString() });
      const id = await makeIntent(action);
      const result = await engine.reconcilePlacementIntent(id, 'adopt');
      assert.equal(result.success, false);
      assert.match(result.error, /No position owner exists/);
      await engine._test.reconcilePendingPlacements();
      assert.equal(placementIntents.getBlockingPlacementIntents('coinbase', PAIR).length, 1);
      assert.equal(executor.getPendingCounts().total, 0);
      assert.equal('activeTpOrderId' in engine._getPositionState(), false);
      assert.equal(engine.getFillLedger().getFillsForOrder('legacy-buy')[0].sellOrderId, undefined);
    });
  }
  it('clears a legacy take_profit intent once the exchange shows it terminal with nothing filled', async () => {
    await makeIntent('take_profit');
    adapter.findOrderByClientOrderId = async () => ({ orderId: 'cancelled', status: 'CANCELLED', filledSize: 0 });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(executor.getPendingCounts().total, 0);
  });
  it('keeps an intent blocked when its body has disappeared or owns another TP', async () => {
    const id = await makeIntent('body_tp', { bodyId: 'body-1' });
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, false);
    const body = seedBody();
    body.tpOrderId = 'different-live-order';
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, false);
    assert.equal(placementIntents.getBlockingPlacementIntents('coinbase', PAIR).length, 1);
    assert.equal(executor.getPendingCounts().total, 0);
  });
  it('releases a body take-profit intent once its sale is booked, and only then (#3165)', async () => {
    const id = await makeIntent('body_tp', { bodyId: 'body-1' });
    adapter.findOrderByClientOrderId = async () => ({ orderId: 'sold', status: 'FILLED', filledSize: 0.9 });
    const ledger = engine.getFillLedger();
    ledger.ingestFill({ tradeId: 'sell-fill', orderId: 'sold', side: 'sell', price: 120, size: 0.9, tradeTime: new Date().toISOString() });
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, false, 'an unbooked sale with no body stays blocked');
    ledger.annotateFillsByOrderId('sold', { bodyPnl: 8, bodyBookedSize: 0.5 });
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, false, 'a partly booked sale stays blocked');
    ledger.annotateFillsByOrderId('sold', { bodyBookedSize: 0.9 });
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, true);
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(executor.getPendingCounts().total, 0);
  });
  it('retains the intent after persistence failure and permits an idempotent retry', async () => {
    seedBody();
    const id = await makeIntent('body_tp', { bodyId: 'body-1' });
    const originalRename = fs.renameSync;
    const rename = mock.method(fs, 'renameSync', (from, to) => {
      if (String(to).endsWith('regime-state.json')) throw new Error('disk failure');
      return originalRename(from, to);
    });
    await assert.rejects(engine.reconcilePlacementIntent(id, 'adopt'), /disk failure/);
    assert.equal(placementIntents.getBlockingPlacementIntents('coinbase', PAIR).length, 1);
    rename.mock.restore();
    assert.equal((await engine.reconcilePlacementIntent(id, 'adopt')).success, true);
    assert.equal(diskPosition().celestialBodies[0].tpOrderId, 'adopted');
    assert.equal(executor.getPendingCounts().total, 1);
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
  });
  it('discards an intent without asking the exchange, and only once (#3446)', async () => {
    const id = await makeIntent('entry_bid');
    const exchangeReads = [];
    adapter.findOrderByClientOrderId = async () => { exchangeReads.push('lookup'); return { orderId: 'adopted', status: 'OPEN' }; };
    adapter.getOpenOrders = async () => { exchangeReads.push('open'); return []; };
    assert.equal((await engine.reconcilePlacementIntent(id, 'discard')).success, true);
    assert.deepEqual(placementIntents.loadPlacementIntents('coinbase', PAIR), []);
    assert.equal(executor.getPendingCounts().total, 0);
    assert.deepEqual(exchangeReads, [], 'discard never searches the exchange, so it cannot adopt the order');
    assert.equal((await engine.reconcilePlacementIntent(id, 'discard')).success, false);
  });
});

describe('automatic placement recovery', () => {
  it('adopts a body TP and persists ownership without operator input', async () => {
    const body = seedBody();
    await makeIntent('body_tp', { bodyId: body.id });
    await engine._test.reconcilePendingPlacements();
    assert.equal(diskPosition().celestialBodies[0].tpOrderId, 'adopted');
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
  });
  it('clears a confirmed unfilled cancellation automatically', async () => {
    await makeIntent('body_tp', { bodyId: 'body-1' });
    adapter.findOrderByClientOrderId = async () => ({ orderId: 'cancelled', status: 'CANCELLED', filledSize: 0 });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(executor.getPendingCounts().total, 0);
  });
  it('retries a failed lookup and retains partial fills for normal accounting', async () => {
    seedBody();
    await makeIntent('body_tp', { bodyId: 'body-1' });
    adapter.findOrderByClientOrderId = async () => { throw new Error('timeout'); };
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
    adapter.findOrderByClientOrderId = async () => ({ orderId: 'partial', status: 'CANCELLED', filledSize: 0.1 });
    await engine._test.reconcilePendingPlacements();
    assert.equal(diskPosition().celestialBodies[0].tpOrderId, 'partial');
    assert.equal(executor.getPendingCounts().total, 1);
  });
  it('keeps an empty history lookup blocked', async () => {
    await makeIntent('entry_bid');
    adapter.findOrderByClientOrderId = async () => null;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
  });
  it('keeps unknown statuses blocked', async () => {
    await makeIntent('entry_bid');
    adapter.findOrderByClientOrderId = async () => ({ orderId: 'unknown', status: 'UNKNOWN' });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
  });
});

describe('automatic placement recovery from exchange evidence', () => {
  const HOUR = 60 * 60_000;
  /** Rewrite one intent so it looks hours old, optionally left by a dead process with no client id. */
  const ageIntent = (intentId, patch = {}) => {
    const intents = placementIntents.loadPlacementIntents('coinbase', PAIR)
      .map(i => (i.id === intentId ? { ...i, createdAt: Date.now() - HOUR, ...patch } : i));
    placementIntents.savePlacementIntents(intents, 'coinbase', PAIR);
    return intents.find(i => i.id === intentId);
  };
  const strandedEntry = async () => {
    const intent = await seedPlacementIntent({ exchange: 'coinbase', pair: PAIR, action: 'entry_bid', side: 'buy', price: 120, size: 0.9, sizeUsdc: 108 });
    return ageIntent(intent.id, { instanceId: 'a-process-that-died' });
  };
  const withExchange = ({ openOrders = [], fills = undefined, order = null } = {}) => {
    adapter.getOpenOrders = async () => openOrders;
    // A larger unrelated trade proves the exchange has indexed a fill since the open-order read.
    adapter.getReconciliationFills = async () => fills ?? [{ tradeId: 'recent', orderId: 'other', side: 'sell', price: 120, size: 10, timestamp: Date.now() }];
    adapter.getOrder = async (orderId) => order ?? { orderId, side: 'BUY', status: 'OPEN', filledSize: 0 };
  };

  it('clears an intent with no client order id when the exchange shows no matching order or fill', async () => {
    await strandedEntry();
    withExchange();
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(executor.getPendingCounts().total, 0);
  });

  it('keeps a stranded intent on disk while the exchange has no indexed fills', async () => {
    const intent = await strandedEntry();
    withExchange({ fills: [] });
    await engine._test.reconcilePendingPlacements();
    assert.ok(placementIntents.loadPlacementIntents('coinbase', PAIR).some(i => i.id === intent.id));
  });

  it('adopts the one resting order that matches an intent with no client order id', async () => {
    const intent = await strandedEntry();
    withExchange({ openOrders: [{ orderId: 'resting', side: 'BUY', price: 120, size: 0.9, originalSize: 0.9, createdTime: new Date(intent.createdAt + 500).toISOString() }] });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(executor.getPendingCounts().total, 1);
    assert.ok(diskPosition().pendingEntryOrders.some(o => o.orderId === 'resting'));
  });

  it('corroborates an empty client-id lookup before clearing it', async () => {
    ageIntent(await makeIntent('entry_bid', { side: 'buy' }));
    adapter.findOrderByClientOrderId = async () => null;
    withExchange();
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
  });

  // Coinbase's client-id lookup scans product history newest-first and throws
  // once it exhausts its page budget, so a busy fund could never settle a
  // stuck intent through that lookup alone.
  const historyBudgetExceeded = async () => { throw new Error('Coinbase client order lookup inconclusive: exceeded 64-page history budget'); };

  it('clears a stuck body TP from exchange evidence when the client-id lookup cannot finish', async () => {
    seedBody();
    const intent = ageIntent(await makeIntent('body_tp', { bodyId: 'body-1', side: 'sell' }));
    let lookupOptions;
    adapter.findOrderByClientOrderId = (...args) => { lookupOptions = args[2]; return historyBudgetExceeded(); };
    withExchange();
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(engine._getPositionState().celestialBodies[0].tpOrderId, null, 'nothing adopted — the body re-places its TP');
    assert.equal(lookupOptions?.placedAt, intent.createdAt, 'the lookup is scoped to the dispatch time');
  });

  it('adopts the resting TP that matches a stuck intent when the client-id lookup cannot finish', async () => {
    seedBody();
    const intent = ageIntent(await makeIntent('body_tp', { bodyId: 'body-1', side: 'sell' }));
    adapter.findOrderByClientOrderId = historyBudgetExceeded;
    const resting = { orderId: 'resting-tp', side: 'SELL', price: 120, size: 0.9, originalSize: 0.9, createdTime: new Date(intent.createdAt + 500).toISOString() };
    withExchange({ openOrders: [resting], order: { ...resting, status: 'OPEN', filledSize: 0 } });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(diskPosition().celestialBodies[0].tpOrderId, 'resting-tp');
  });

  it('keeps the intent when a resting match reports a terminal unfilled status', async () => {
    seedBody();
    const intent = ageIntent(await makeIntent('body_tp', { bodyId: 'body-1', side: 'sell' }));
    adapter.findOrderByClientOrderId = historyBudgetExceeded;
    const resting = { orderId: 'resting-tp', side: 'SELL', price: 120, size: 0.9, originalSize: 0.9, createdTime: new Date(intent.createdAt + 500).toISOString() };
    withExchange({ openOrders: [resting], order: { ...resting, status: 'CANCELLED', filledSize: 0 } });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1, 'a live-listed order is never released on a stale status');
  });

  it('keeps the intent when tracking cannot be saved before an absent verdict releases it', async () => {
    await strandedEntry();
    withExchange();
    const originalRename = fs.renameSync;
    const rename = mock.method(fs, 'renameSync', (from, to) => {
      if (String(to).endsWith('regime-state.json')) throw new Error('disk failure');
      return originalRename(from, to);
    });
    await engine._test.reconcilePendingPlacements();
    rename.mock.restore();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
  });

  it('keeps the intent when both the client-id lookup and the exchange search fail', async () => {
    ageIntent(await makeIntent('entry_bid', { side: 'buy' }));
    adapter.findOrderByClientOrderId = historyBudgetExceeded;
    withExchange();
    adapter.getReconciliationFills = async () => { throw new Error('rate limited'); };
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
  });

  it('never clears an intent from an operator adopt, which does not search exchange evidence', async () => {
    const stranded = await strandedEntry();
    ageIntent(await makeIntent('entry_bid', { side: 'buy' }));
    adapter.findOrderByClientOrderId = async () => null;
    withExchange();
    for (const intent of placementIntents.loadPlacementIntents('coinbase', PAIR)) {
      const result = await engine.reconcilePlacementIntent(intent.id, 'adopt');
      assert.equal(result.success, false);
      assert.match(result.error, intent.id === stranded.id ? /no client order id/ : /reports no order/);
    }
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 2);
  });

  it('keeps the intent when the exchange evidence is ambiguous, and does not rescan immediately', async () => {
    const intent = await strandedEntry();
    const resting = (orderId) => ({ orderId, side: 'BUY', price: 120, size: 0.9, originalSize: 0.9, createdTime: new Date(intent.createdAt + 500).toISOString() });
    withExchange({ openOrders: [resting('a'), resting('b')] });
    let scans = 0;
    const listOpen = adapter.getOpenOrders;
    adapter.getOpenOrders = async (...args) => { scans += 1; return listOpen(...args); };
    await engine._test.reconcilePendingPlacements();
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
    assert.equal(scans, 1);
  });

  /** A dispatching entry bid, with its client order id, left by a dead process. */
  const strandBid = async () => {
    const seeded = await seedPlacementIntent({ exchange: 'coinbase', pair: PAIR, action: 'entry_bid', side: 'buy', price: 120, size: 0.9, sizeUsdc: 108, clientOrderId: 'stranded-bid' });
    placementIntents.savePlacementIntents(
      placementIntents.loadPlacementIntents('coinbase', PAIR).map(i => ({ ...i, instanceId: 'a-process-that-died' })), 'coinbase', PAIR,
    );
    return seeded;
  };

  // Gemini ETHUSD, 2026-12-12: a dead process's entry bid held every body TP,
  // and with no trades the evidence search could never date the fill history.
  it('places a body TP past a stranded entry bid on a quiet fund, then clears the bid after the settle window (#3051)', async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    mock.method(Date, 'now', () => realNow() + offsetMs);
    seedBody();
    const seeded = await strandBid();
    adapter.findOrderByClientOrderId = async () => null;
    adapter.placeLimitSell = async () => ({ success: true, orderId: 'tp-1', status: 'OPEN', baseSize: 0.9, limitPrice: 130 });
    withExchange({ fills: [] });

    const tp = await executor.placeBodyTpOrder(0.9, 130, 'body-1');
    assert.equal(tp.success, true, 'the stranded buy does not hold the body TP');
    assert.equal(tp.orderId, 'tp-1');
    adapter.getOpenOrders = async () => [{ orderId: 'tp-1', side: 'SELL', price: 130, size: 0.9, originalSize: 0.9, createdTime: new Date().toISOString() }];

    let submittedBuys = 0;
    adapter.placeLimitBuy = async () => { submittedBuys += 1; return { success: true, orderId: 'buy-2', status: 'OPEN' }; };
    const entry = await executor.placeEntryBid(108, 119, 121);
    assert.equal(entry.pending, true, 'a new entry is still refused');
    assert.equal(submittedBuys, 0);

    offsetMs = 3 * 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.deepEqual(placementIntents.loadPlacementIntents('coinbase', PAIR).map(i => i.id), [seeded.id], 'kept inside the settle window');

    offsetMs = CLIENT_ID_SETTLE_MS + 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1, 'the first settled search only arms the confirmation');

    offsetMs += 6 * 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(executor.getPendingCounts().total, 1, 'only the TP is tracked; nothing was adopted for the bid');
  });

  it('times the confirming search from when a slow first search finished (#3051)', async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    mock.method(Date, 'now', () => realNow() + offsetMs);
    await strandBid();
    offsetMs = CLIENT_ID_SETTLE_MS + 60_000;
    adapter.findOrderByClientOrderId = async () => null;
    withExchange({ fills: [] });
    let slow = true;
    adapter.getReconciliationFills = async () => {
      if (slow) offsetMs += 4 * 60_000;
      slow = false;
      return [];
    };
    await engine._test.reconcilePendingPlacements();
    offsetMs += 60_000 + 1_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1, 'a search started under an interval after the first finished does not confirm');
    offsetMs += 6 * 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
  });

  it('adopts a settled-window bid whose fill was indexed only after the first quiet search (#3051)', async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    mock.method(Date, 'now', () => realNow() + offsetMs);
    const seeded = await strandBid();
    adapter.findOrderByClientOrderId = async () => null;
    withExchange({ fills: [], order: { orderId: 'late-fill', side: 'BUY', status: 'FILLED', filledSize: 0.9, completionPercentage: 100, createdTime: new Date(seeded.createdAt + 500).toISOString() } });

    offsetMs = CLIENT_ID_SETTLE_MS + 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);

    // The bid filled just before the first open-order read; the history indexes it late.
    adapter.getReconciliationFills = async () => [{ tradeId: 'late', orderId: 'late-fill', side: 'buy', price: 120, size: 0.9, timestamp: seeded.createdAt + 60_000 }];
    offsetMs += 6 * 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.ok(diskPosition().pendingEntryOrders.some(o => o.orderId === 'late-fill'), 'the filled bid is adopted, not cleared');
  });

  it('does not read a failed client-id lookup as proof the order is missing (#3446)', async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    mock.method(Date, 'now', () => realNow() + offsetMs);
    await makeIntent('entry_bid', { side: 'buy' });
    adapter.findOrderByClientOrderId = async () => { throw new Error('timeout'); };
    withExchange({ fills: [] });

    offsetMs = CLIENT_ID_SETTLE_MS + 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);

    offsetMs += 6 * 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
  });

  it('does not adopt again an order the fund already tracks (#3446)', async () => {
    const first = await makeIntent('entry_bid', { side: 'buy' });
    adapter.findOrderByClientOrderId = async () => ({ orderId: 'tracked-1', status: 'OPEN', filledSize: 0 });
    assert.equal((await engine.reconcilePlacementIntent(first, 'adopt')).success, true);
    assert.equal(executor.getPendingCounts().total, 1);

    const intent = await strandedEntry();
    const adoptPlacement = mock.method(executor, 'adoptPlacement');
    withExchange({ openOrders: [{ orderId: 'tracked-1', side: 'BUY', price: 120, size: 0.9, originalSize: 0.9, filledSize: 0, createdTime: new Date(intent.createdAt + 500).toISOString() }] });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(adoptPlacement.mock.callCount(), 0, 'the tracked order is not adopted a second time');
  });

  it('does not adopt again an order whose partial fill the ledger already holds (#3446)', async () => {
    const intent = await strandedEntry();
    engine.getFillLedger().ingestFill({ tradeId: 'partial-fill', orderId: 'partial-1', side: 'buy', price: 120, size: 0.3, tradeTime: new Date().toISOString() });
    const adoptPlacement = mock.method(executor, 'adoptPlacement');
    withExchange({ openOrders: [{ orderId: 'partial-1', side: 'BUY', price: 120, size: 0.9, originalSize: 0.9, filledSize: 0.3, createdTime: new Date(intent.createdAt + 500).toISOString() }] });
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(adoptPlacement.mock.callCount(), 0, 'an order the ledger already books is not adopted again');
  });

  it('keeps the intent when the exchange search fails', async () => {
    await strandedEntry();
    withExchange();
    adapter.getReconciliationFills = async () => { throw new Error('rate limited'); };
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);
  });

  it('shares exchange snapshots and deduplicates getOrder calls across multiple stuck intents per pass', async () => {
    const baseCreatedAt = Date.now() - HOUR;
    for (let i = 0; i < 4; i += 1) {
      const seeded = await seedPlacementIntent({
        exchange: 'coinbase', pair: PAIR, action: 'ladder_entry', ladderIndex: i,
        side: 'buy', price: 120 + i, size: 0.9, sizeUsdc: (120 + i) * 0.9,
      });
      ageIntent(seeded.id, { createdAt: baseCreatedAt + i * 1_000, instanceId: 'a-process-that-died' });
    }

    const counts = { increments: 0, openOrders: 0, fills: 0, getOrder: 0 };
    adapter.getProductIncrements = async () => {
      counts.increments += 1;
      return { baseIncrement: '0.00000001', quoteIncrement: '0.00000001', baseMinSize: '0' };
    };
    adapter.getOpenOrders = async () => {
      counts.openOrders += 1;
      return [];
    };
    adapter.getReconciliationFills = async () => {
      counts.fills += 1;
      return [
        { tradeId: 'cand-1', orderId: 'unrelated-1', side: 'buy', price: 115, size: 0.1, timestamp: baseCreatedAt + 5_000 },
        { tradeId: 'cand-2', orderId: 'unrelated-2', side: 'buy', price: 116, size: 0.1, timestamp: baseCreatedAt + 6_000 },
        { tradeId: 'recent', orderId: 'other', side: 'sell', price: 120, size: 10, timestamp: Date.now() },
      ];
    };
    adapter.getOrder = async (orderId) => {
      counts.getOrder += 1;
      return { orderId, side: 'BUY', status: 'FILLED', filledSize: 0.1, completionPercentage: 100, createdTime: new Date(baseCreatedAt + 500).toISOString() };
    };

    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(counts.increments, 1, 'product increments fetched once per pass');
    assert.equal(counts.openOrders, 2, 'getOpenOrders called at most twice per pass');
    assert.equal(counts.fills, 1, 'getReconciliationFills called once per pass');
    assert.equal(counts.getOrder, 2, 'each candidate fill order looked up once per pass');

    // A subsequent pass must not reuse the previous pass's snapshots.
    await strandedEntry();
    await engine._test.reconcilePendingPlacements();
    assert.equal(counts.openOrders, 4, 'next pass takes fresh open-order snapshots');
    assert.equal(counts.fills, 2, 'next pass takes a fresh fill-history snapshot');
  });

  it('adopts distinct exchange orders for identical-price intents in the same pass', async () => {
    const firstTime = Date.now() - HOUR;
    // Second intent is 30s later: both orders fall inside its dispatch window,
    // while only order-1 falls inside firstTime's window if order-2 is 150s after firstTime.
    const secondTime = firstTime + 60_000;
    const firstSeeded = await seedPlacementIntent({
      exchange: 'coinbase', pair: PAIR, action: 'entry_bid', side: 'buy', price: 120, size: 0.9, sizeUsdc: 108,
    });
    const secondSeeded = await seedPlacementIntent({
      exchange: 'coinbase', pair: PAIR, action: 'entry_bid', side: 'buy', price: 120, size: 0.9, sizeUsdc: 108,
    });
    ageIntent(firstSeeded.id, { createdAt: firstTime, instanceId: 'a-process-that-died' });
    ageIntent(secondSeeded.id, { createdAt: secondTime, instanceId: 'a-process-that-died' });

    const fills = [
      { tradeId: 't-1', orderId: 'filled-1', side: 'buy', price: 120, size: 0.9, timestamp: firstTime + 5_000 },
      { tradeId: 't-2', orderId: 'filled-2', side: 'buy', price: 120, size: 0.9, timestamp: secondTime + 5_000 },
    ];
    const orderDetails = {
      'filled-1': { orderId: 'filled-1', side: 'BUY', status: 'FILLED', filledSize: 0.9, completionPercentage: 100, createdTime: new Date(firstTime + 400).toISOString() },
      'filled-2': { orderId: 'filled-2', side: 'BUY', status: 'FILLED', filledSize: 0.9, completionPercentage: 100, createdTime: new Date(secondTime + 70_000).toISOString() },
    };
    const counts = { openOrders: 0, fills: 0, getOrder: 0 };
    adapter.getOpenOrders = async () => { counts.openOrders += 1; return []; };
    adapter.getReconciliationFills = async () => { counts.fills += 1; return fills; };
    adapter.getOrder = async (orderId) => { counts.getOrder += 1; return orderDetails[orderId]; };

    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    const adoptedIds = diskPosition().pendingEntryOrders.map(o => o.orderId).sort();
    assert.deepEqual(adoptedIds, ['filled-1', 'filled-2']);
    assert.equal(counts.openOrders, 1);
    assert.equal(counts.fills, 1);
    assert.equal(counts.getOrder, 2, 'each fill order is fetched once with no duplicate match lookup');
  });

  it('makes zero evidence calls when all intents resolve via clientOrderId', async () => {
    await makeIntent('entry_bid', { side: 'buy' });
    let evidenceCalls = 0;
    adapter.getProductIncrements = async () => { evidenceCalls += 1; return { baseIncrement: '0.00000001', quoteIncrement: '0.00000001' }; };
    adapter.getOpenOrders = async () => { evidenceCalls += 1; return []; };
    adapter.getReconciliationFills = async () => { evidenceCalls += 1; return []; };
    adapter.getOrder = async () => { evidenceCalls += 1; return {}; };

    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.equal(evidenceCalls, 0);
  });

  it('re-reads fresh and adopts an OPEN order when a later intent crosses MIN_INTENT_AGE_MS after the shared snapshot', async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    mock.method(Date, 'now', () => realNow() + offsetMs);

    const t0 = Date.now();
    const first = await seedPlacementIntent({ exchange: 'coinbase', pair: PAIR, action: 'entry_bid', side: 'buy', price: 120, size: 0.9, sizeUsdc: 108 });
    const second = await seedPlacementIntent({ exchange: 'coinbase', pair: PAIR, action: 'entry_bid', side: 'buy', price: 121, size: 0.9, sizeUsdc: 108.9 });
    ageIntent(first.id, { createdAt: t0, instanceId: 'a-process-that-died' });
    ageIntent(second.id, { createdAt: t0 + 10_000, instanceId: 'a-process-that-died' });

    // Start pass when first is age 120s and second is age 110s.
    offsetMs = 120_000;
    let openOrderAppeared = false;
    let fillCalls = 0;
    adapter.getOpenOrders = async () => (openOrderAppeared
      ? [{ orderId: 'late-open', side: 'BUY', price: 121, size: 0.9, originalSize: 0.9, createdTime: new Date(t0 + 10_500).toISOString() }]
      : []);
    adapter.getReconciliationFills = async () => {
      fillCalls += 1;
      const fillTs = Date.now();
      // After the first intent's shared snapshot is taken, 20s elapse and second's order appears.
      if (fillCalls === 1) {
        offsetMs += 20_000;
        openOrderAppeared = true;
      }
      return [{ tradeId: `recent-${fillCalls}`, orderId: 'other', side: 'sell', price: 120, size: 10, timestamp: fillTs }];
    };
    adapter.getOrder = async (orderId) => ({ orderId, side: 'BUY', status: 'OPEN', filledSize: 0 });

    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
    assert.deepEqual(diskPosition().pendingEntryOrders.map(o => o.orderId), ['late-open']);
  });

  it('does not confirm settlement from a shared snapshot acquired before the settle confirmation interval elapsed', async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    mock.method(Date, 'now', () => realNow() + offsetMs);

    const armedIntent = await strandBid();
    adapter.findOrderByClientOrderId = async () => null;
    withExchange({ fills: [] });

    // Arm the quiet-fund settlement confirmation on pass 1.
    offsetMs = CLIENT_ID_SETTLE_MS + 60_000;
    await engine._test.reconcilePendingPlacements();
    assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 1);

    // Add an earlier intent that triggers a shared snapshot 10s before the
    // 5-minute confirmation interval elapses for armedIntent.
    const earlierIntent = await seedPlacementIntent({ exchange: 'coinbase', pair: PAIR, action: 'entry_bid', side: 'buy', price: 119, size: 0.9, sizeUsdc: 107.1, clientOrderId: 'earlier-bid' });
    const allIntents = placementIntents.loadPlacementIntents('coinbase', PAIR).map(i => (
      i.id === earlierIntent.id ? { ...i, createdAt: armedIntent.createdAt - 60_000, instanceId: 'a-process-that-died' } : i
    ));
    // Place earlierIntent first so it acquires the shared snapshot before armedIntent runs.
    placementIntents.savePlacementIntents([
      allIntents.find(i => i.id === earlierIntent.id),
      allIntents.find(i => i.id === armedIntent.id),
    ], 'coinbase', PAIR);

    offsetMs += 5 * 60_000 - 10_000;
    let openOrderAppeared = false;
    let fillCalls = 0;
    adapter.getOpenOrders = async () => (openOrderAppeared
      ? [{ orderId: 'confirmed-late-open', side: 'BUY', price: 120, size: 0.9, originalSize: 0.9, createdTime: new Date(armedIntent.createdAt + 500).toISOString() }]
      : []);
    adapter.getReconciliationFills = async () => {
      fillCalls += 1;
      if (fillCalls === 1) {
        // Advance 20s so armedIntent is now 10s past its confirmation interval and its order has appeared.
        offsetMs += 20_000;
        openOrderAppeared = true;
      }
      return [];
    };
    adapter.getOrder = async (orderId) => ({ orderId, side: 'BUY', status: 'OPEN', filledSize: 0 });

    await engine._test.reconcilePendingPlacements();
    assert.ok(diskPosition().pendingEntryOrders.some(o => o.orderId === 'confirmed-late-open'), 're-reads fresh and adopts the appearing OPEN order instead of clearing');
  });
});

// Exercise the production scheduler entry point, including its overlap guard.
it('periodic reconciliation holds its lock through recovery and adopts before fill polling', async () => {
  await makeIntent('entry_bid');
  let finishLookup;
  let lookups = 0;
  adapter.findOrderByClientOrderId = () => {
    lookups++;
    const { promise, resolve } = Promise.withResolvers();
    finishLookup = resolve;
    return promise;
  };
  let trackedAtPoll = false;
  executor.checkPendingOrderFills = async () => {
    trackedAtPoll = executor.getPendingCounts().total === 1;
    return { polled: 0, filled: 0, cancelled: 0 };
  };
  engine._test.setRunning(true);
  const pass = engine._test.reconcileTick();
  engine._test.reconcileTick();
  assert.equal(lookups, 1);
  assert.equal(engine._test.getFlags().reconcileInProgress, true);
  finishLookup({ orderId: 'recovered', status: 'OPEN' });
  await pass;
  assert.equal(trackedAtPoll, true);
  assert.equal(engine._test.getFlags().reconcileInProgress, false);
  assert.equal(placementIntents.loadPlacementIntents('coinbase', PAIR).length, 0);
});
