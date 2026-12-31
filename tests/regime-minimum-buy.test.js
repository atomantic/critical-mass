// @ts-check
// Minimum Buy (src/regime/regime-minimum-buy.js): a fund that bought less than
// its set amount in an interval buys the rest at the ask. The first half drives
// the entry evaluator with a fake executor; the second half drives the real
// engine and executor against an in-memory exchange, and a paper fund.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-minimum-buy');
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { MINIMUM_BUY_RETRY_MS } = require('../src/regime/regime-minimum-buy');
const { heldFromLastDay, recordFilledBuy } = require('../src/regime/minimum-buy-rules');
const { NO_CASH_PACING } = require('../src/regime/aggressiveness-controller');
const { createPositionSizer } = require('../src/regime/position-sizer');
const { createRiskManager } = require('../src/regime/risk-manager');
const { createTailEventsMonitor } = require('../src/regime/tail-events');
const { ENTRY_REJECTION_COOLDOWN_MS } = require('../src/regime/regime-entry');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { LIFECYCLE } = require('../src/regime/regime-state-store');
const { createOrderExecutor } = require('../src/engine/order-executor');
const { describePlacementIntents } = require('../src/storage/placement-intent-storage');
const { tradeEvents } = require('../src/trade-events');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');
const { make } = require('./helpers/entry-evaluator-harness');
const { statusOf, fillOrder, createBookAdapter } = require('./helpers/in-memory-exchange');
const { heldBody } = require('./helpers/held-body');
const { useVirtualClock, settle } = require('./virtual-clock');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ASK = 100.05;

const cleanups = [];
after(() => {
  for (const cleanup of cleanups) cleanup();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolated.cleanup();
});

/** Trade events of one type sent while the test runs. */
const collectEvents = (t, type) => {
  const events = [];
  const listener = (/** @type {any} */ event) => { if (event.type === type) events.push(event); };
  tradeEvents.on('trade', listener);
  t.after(() => tradeEvents.off('trade', listener));
  return events;
};

/**
 * A live fund buying at least $100 an hour, 61 minutes into its hour. Its fake
 * executor fills a buy at the ask at once, cancels a resting bid on request and
 * leaves a normal bid resting. The normal bid is off unless `bids` is set.
 * @param {import('node:test').TestContext} t
 * @param {{boughtUsdc?: number, minutesIn?: number, restingUsdc?: number, bids?: boolean, config?: object, deps?: Record<string, any>}} [options]
 */
const startFund = (t, { boughtUsdc = 0, minutesIn = 61, restingUsdc = 0, bids = false, config: configOver, deps } = {}) => {
  const clock = useVirtualClock(t, { stepMs: 1000 });
  const config = {
    ...REGIME_DEFAULTS, entryMode: 'reactive', ladderAutoSwitch: false, minIntervalMs: bids ? 0 : 100 * HOUR, maxIntervalMs: 1,
    kFactor: 1, entryOffsetBps: 5, maxUsdcDeployed: 10_000, maxAssetExposure: 0, maxCycleBuys: 100, baseSizeUsdc: 42,
    minOrderSizeUsdc: 1, maxOpenOrders: 50, minBuyEnabled: true, minBuyUsdc: 100, minBuyIntervalMs: HOUR, ...configOver,
  };
  const riskManager = createRiskManager('coinbase', /** @type {any} */ (config), 'BTC-USD');
  const flashMove = { disabled: false };
  const fund = make({ config, riskManager, positionSizer: createPositionSizer('coinbase', /** @type {any} */ (config)),
    tailEvents: { canPlaceEntry: () => ({ allowed: true }), isScalingDisabled: () => flashMove }, ...deps });
  const { api, calls, positionState, live } = fund;
  const startedAt = Date.now() - minutesIn * MINUTE;
  Object.assign(positionState, { minimumBuy: { startedAt, boughtUsdc, lastBuyAt: null }, lastEntryTime: bids ? 0 : Date.now() });
  live.adapter = { getAccountBalance: async () => ({ available: 100_000 }) };

  const counts = { entries: 0, ladderEntries: 0, bodies: 0, total: 0 };
  /** @type {number[]} */
  const takerBuys = [];
  /** @type {number[]} */
  const normalBids = [];
  // The normal bid is always 'bid-1': resting while `counts.entries` is 1, with its own saved row.
  const otherRows = () => (positionState.pendingEntryOrders ?? []).filter((row) => row.orderId !== 'bid-1');
  const rest = (sizeUsdc) => {
    counts.entries = 1;
    positionState.pendingEntryOrders = [...otherRows(), { orderId: 'bid-1', price: 99.9, assetQty: sizeUsdc / 99.9, sizeUsdc, placedAt: Date.now() }];
  };
  const unrest = () => { counts.entries = 0; positionState.pendingEntryOrders = otherRows(); };
  if (restingUsdc) rest(restingUsdc);

  const exchange = {
    /** What cancelling the resting bid does. */
    onCancel: async () => { unrest(); },
    /** What the exchange does with a buy at the ask. @type {(sizeUsdc: number, bestAsk: number, options: any) => Promise<any>} */
    onTakerBuy: async (sizeUsdc) => {
      recordFilledBuy(positionState, { usdc: sizeUsdc, at: Date.now() });
      return { success: true, filled: true, orderId: 'taker-1', price: 100.15, assetQty: sizeUsdc / 100.15 };
    },
  };
  Object.assign(live.orderExecutor, {
    getPendingCounts: () => ({ ...counts }),
    getPendingEntries: () => new Map(counts.entries ? [['bid-1', {}]] : []),
    cancelAllEntries: async () => { calls.push('cancelAllEntries'); await exchange.onCancel(); return 1; },
    placeTakerBuy: async (sizeUsdc, bestAsk, options) => {
      calls.push('placeTakerBuy');
      takerBuys.push(sizeUsdc);
      return exchange.onTakerBuy(sizeUsdc, bestAsk, options);
    },
    placeEntryBid: async (sizeUsdc) => {
      calls.push('placeEntryBid');
      normalBids.push(sizeUsdc);
      counts.entries = 1; // the evaluator saves the row
      return { success: true, orderId: 'bid-1', price: 99.9, assetQty: sizeUsdc / 99.9 };
    },
  });
  const orderCalls = () => calls.filter((call) => ['cancelAllEntries', 'placeTakerBuy', 'placeEntryBid'].includes(call));
  const tick = () => api.evaluateEntryTrigger();
  const minimumBuy = () => api.getEntryGate().minimumBuy;
  return { ...fund, clock, config, riskManager, flashMove, startedAt, counts, takerBuys, normalBids, exchange, rest, unrest, orderCalls, tick, minimumBuy };
};

/**
 * `startFund` behind the real tail-event monitor. `quote` is one market tick:
 * as in the engine, the monitor sees it before the entry evaluation does.
 * @param {import('node:test').TestContext} t
 * @param {Parameters<typeof startFund>[1]} options
 */
const startWatchedFund = (t, options) => {
  const tailEvents = createTailEventsMonitor('coinbase', REGIME_DEFAULTS);
  t.after(() => tailEvents.cleanup());
  const fund = startFund(t, { ...options, deps: { tailEvents } });
  /** @type {number[]} */
  const paid = [];
  const { onTakerBuy } = fund.exchange;
  fund.exchange.onTakerBuy = (sizeUsdc, bestAsk, sent) => { paid.push(bestAsk); return onTakerBuy(sizeUsdc, bestAsk, sent); };
  const quote = async (bid, ask) => {
    const price = (bid + ask) / 2;
    Object.assign(fund.live.marketState, { bid, ask, lastPrice: price });
    tailEvents.processTicker({ price, bid, ask }, 1);
    await fund.tick();
  };
  return { ...fund, paid, quote };
};

describe('a due minimum buy', () => {
  it('buys the whole amount when nothing filled in the interval', async (t) => {
    const { tick, takerBuys, orderCalls } = startFund(t);
    await tick();
    assert.deepEqual(takerBuys, [100]);
    assert.deepEqual(orderCalls(), ['placeTakerBuy'], 'nothing rested, so nothing is cancelled');
  });

  it('buys only what is missing after a partial fill', async (t) => {
    const { tick, takerBuys } = startFund(t, { boughtUsdc: 42 });
    await tick();
    assert.deepEqual(takerBuys, [58]);
  });

  it('waits until the interval is over, then restarts it at the buy', async (t) => {
    const { tick, takerBuys, clock, minimumBuy, startedAt } = startFund(t, { boughtUsdc: 42, minutesIn: 59 });
    await tick();
    assert.deepEqual(takerBuys, []);
    assert.deepEqual(minimumBuy(), { dueAt: startedAt + HOUR, shortfallUsdc: 58, hold: null });
    await clock.advance(MINUTE);
    await tick();
    assert.deepEqual(takerBuys, [58]);
    assert.deepEqual(minimumBuy(), { dueAt: clock.now() + HOUR, shortfallUsdc: 100, hold: null });
  });

  it('cancels a resting bid first', async (t) => {
    const { tick, takerBuys, orderCalls } = startFund(t, { restingUsdc: 60 });
    await tick();
    assert.deepEqual(orderCalls(), ['cancelAllEntries', 'placeTakerBuy']);
    assert.deepEqual(takerBuys, [100]);
  });

  it('buys less when the cancel finds that the bid had filled', async (t) => {
    const { tick, takerBuys, exchange, unrest, positionState } = startFund(t, { restingUsdc: 60 });
    exchange.onCancel = async () => { unrest(); recordFilledBuy(positionState, { usdc: 60, at: Date.now() }); positionState.celestialBodies.push(heldBody(60, Date.now())); };
    await tick();
    assert.deepEqual(takerBuys, [40]);
  });

  it('buys nothing when the cancel finds that the bid had filled the amount', async (t) => {
    const { tick, takerBuys, exchange, unrest, positionState, minimumBuy, clock } = startFund(t, { restingUsdc: 100 });
    exchange.onCancel = async () => { unrest(); recordFilledBuy(positionState, { usdc: 100, at: Date.now() }); };
    await tick();
    assert.deepEqual(takerBuys, []);
    assert.deepEqual(minimumBuy(), { dueAt: clock.now() + HOUR, shortfallUsdc: 100, hold: null });
  });

  it('places nothing while the cancel is not confirmed, and tries again after a minute', async (t) => {
    const { tick, takerBuys, exchange, orderCalls, clock, minimumBuy, logs, unrest } = startFund(t, { restingUsdc: 60, bids: true });
    exchange.onCancel = async () => {};
    await tick();
    assert.deepEqual(takerBuys, []);
    assert.equal(minimumBuy()?.hold, 'cancel_unconfirmed');
    await clock.advance(MINIMUM_BUY_RETRY_MS - 1000);
    await tick();
    assert.deepEqual(orderCalls(), ['cancelAllEntries'], 'nothing at 59 seconds');
    await clock.advance(1000);
    await tick();
    assert.deepEqual(orderCalls(), ['cancelAllEntries', 'cancelAllEntries']);
    assert.equal(logs.filter(([, line]) => line.includes('Minimum buy')).length, 1, 'the same hold is logged once');
    exchange.onCancel = async () => unrest();
    await clock.advance(MINUTE);
    await tick();
    assert.deepEqual(takerBuys, [100]);
    assert.equal(minimumBuy()?.hold, null);
  });

  it('buys once after a restart that skipped five intervals', async (t) => {
    const { tick, takerBuys, clock } = startFund(t, { minutesIn: 6 * 60 });
    for (let i = 0; i < 10; i++) {
      await tick();
      await clock.advance(5 * MINUTE);
    }
    assert.deepEqual(takerBuys, [100]);
  });

  it('buys the unfilled part after a minute', async (t) => {
    const { tick, takerBuys, exchange, clock, positionState } = startFund(t);
    exchange.onTakerBuy = async () => {
      recordFilledBuy(positionState, { usdc: 42, at: Date.now() });
      return { success: true, orderId: 'taker-1', price: 100.15, assetQty: 1 };
    };
    await tick();
    await clock.advance(MINUTE - 1000);
    await tick();
    assert.deepEqual(takerBuys, [100]);
    await clock.advance(1000);
    await tick();
    assert.deepEqual(takerBuys, [100, 58]);
  });

  it('sends one order when two ticks arrive together', async (t) => {
    const { tick, takerBuys } = startFund(t);
    await Promise.all([tick(), tick()]);
    assert.deepEqual(takerBuys, [100]);
  });

  for (const during of ['cancel', 'wallet read', 'order call']) {
    it(`sends one order, and no normal bid beside it, when more ticks arrive during the ${during}`, async (t) => {
      const { tick, takerBuys, normalBids, exchange, live, unrest, orderCalls } = startFund(t, { restingUsdc: 60, bids: true });
      /** @type {PromiseWithResolvers<void>} */
      const { promise: answered, resolve: answer } = Promise.withResolvers();
      const { onTakerBuy } = exchange;
      if (during === 'cancel') exchange.onCancel = async () => { unrest(); await answered; };
      else if (during === 'wallet read') live.adapter = { getAccountBalance: async () => { await answered; return { available: 100_000 }; } };
      else exchange.onTakerBuy = async (...args) => { await answered; return onTakerBuy(...args); };
      const ticks = [tick()];
      await settle();
      for (let i = 0; i < 5; i++) ticks.push(tick());
      await settle();
      assert.deepEqual(orderCalls(), during === 'order call' ? ['cancelAllEntries', 'placeTakerBuy'] : ['cancelAllEntries'], 'the buy is still waiting');
      answer();
      await Promise.all(ticks);
      assert.deepEqual(takerBuys, [100]);
      assert.deepEqual(normalBids, []);
    });
  }

  it('is not scaled by macro, regime or Cash Pacing', async (t) => {
    const { tick, takerBuys, live } = startFund(t, {
      config: { cautionScale: 0.15 },
      deps: {
        regimeDetector: { allowsEntries: () => true, getMode: () => 'CAUTION' },
        cashPacing: { ...NO_CASH_PACING, isPacing: () => true, getPaceMultiplier: () => 0.5 },
      },
    });
    live.macroRegime = /** @type {any} */ ({ getMultipliers: () => ({ sizeMult: 0.7, tpMult: 1, offsetMult: 1 }), getMode: () => 'MARKDOWN' });
    await tick();
    assert.deepEqual(takerBuys, [100]);
  });

  it('reads the ask after the wallet, and offers no more than the wallet holds', async (t) => {
    const { tick, live, exchange, takerBuys } = startFund(t);
    const asks = [];
    exchange.onTakerBuy = async (_size, bestAsk) => { asks.push(bestAsk); return { success: false, pending: true }; };
    live.adapter = { getAccountBalance: async () => { Object.assign(live.marketState, { bid: 100.9, ask: 101 }); return { available: 50 }; } };
    await tick();
    assert.deepEqual(asks, [101]);
    assert.ok(takerBuys[0] < 50 && takerBuys[0] > 49, `trimmed to the wallet less fees: ${takerBuys[0]}`);
  });

  it('places nothing when the wallet cannot be read or cannot pay a minimum order', async (t) => {
    const { tick, live, takerBuys, api, minimumBuy, clock } = startFund(t);
    live.adapter = { getAccountBalance: async () => { throw new Error('offline'); } };
    await tick();
    assert.equal(minimumBuy()?.hold, 'blocked');
    assert.equal(api.getEntryGate().insufficientFundsUntil, null);
    live.adapter = { getAccountBalance: async () => ({ available: 0.5 }) };
    await clock.advance(MINUTE);
    await tick();
    assert.ok(Number(api.getEntryGate().insufficientFundsUntil) > clock.now());
    assert.deepEqual(takerBuys, []);
  });
});

describe('what a placed minimum buy records', () => {
  it('logs and announces the order with its limit, and starts the normal waits again', async (t) => {
    const committed = [];
    const events = collectEvents(t, 'entry_placed');
    const { tick, positionState, logs, clock, live } = startFund(t, {
      deps: { cashPacing: { ...NO_CASH_PACING, noteCommitted: (usdc) => { committed.push(usdc); } } },
    });
    positionState.lastEntryTime = 0;
    live.marketState.lastPrice = 100.02;
    await tick();
    assert.equal(positionState.lastEntryTime, clock.now());
    assert.equal(positionState.anchorPrice, 100.02);
    assert.deepEqual(committed, [100]);
    const line = logs.map(([, message]) => message).find((message) => message.includes('Entry placed'));
    assert.match(line, /buys=0 size=\$100 limit=\$100\.15 trigger=minimum/);
    assert.equal(events.length, 1);
    const { trigger, sizeUsdc, price, paceMult, macroSizeMult, step } = events[0].data;
    assert.deepEqual({ trigger, sizeUsdc, price, paceMult, macroSizeMult, step },
      { trigger: 'minimum', sizeUsdc: 100, price: 100.15, paceMult: 1, macroSizeMult: 1, step: 0 });
  });

  it('saves the accepted order as a pending entry before the executor goes on, and adds it once', async (t) => {
    const { tick, positionState, exchange, calls, clock } = startFund(t);
    let whenAccepted;
    exchange.onTakerBuy = async (_size, _ask, { onAccepted }) => {
      calls.length = 0;
      await onAccepted({ orderId: 'taker-1', price: 100.15, assetQty: 0.9985, staleMs: 10_000 });
      whenAccepted = { rows: structuredClone(positionState.pendingEntryOrders), calls: [...calls] };
      return { success: true, orderId: 'taker-1', price: 100.15, assetQty: 0.9985 };
    };
    await tick();
    const row = { orderId: 'taker-1', price: 100.15, assetQty: 0.9985, sizeUsdc: 100, placedAt: clock.now(), staleMs: 10_000 };
    assert.deepEqual(whenAccepted, { rows: [row], calls: ['saveLiveState'] });
    assert.deepEqual(positionState.pendingEntryOrders, [row]);
  });

  it('leaves the order to its placement intent when it cannot be saved', async (t) => {
    const { tick, positionState, exchange, logs } = startFund(t, { deps: { saveLiveState: () => { throw new Error('disk full'); } } });
    let thrown;
    exchange.onTakerBuy = async (_size, _ask, { onAccepted }) => {
      try {
        await onAccepted({ orderId: 'taker-1', price: 100.15, assetQty: 1, staleMs: 10_000 });
      } catch (err) { thrown = err; }
      return { success: false, pending: true, orderId: 'taker-1' };
    };
    await tick();
    assert.equal(thrown?.message, 'disk full');
    assert.deepEqual(positionState.pendingEntryOrders, []);
    assert.ok(!logs.some(([, line]) => line.includes('Entry placed')));
  });

  it('opens a single-order cycle on a flat fund, and leaves the cycle of a holding fund alone', async (t) => {
    for (const totalAsset of [0, 1]) {
      const { tick, positionState, exchange } = startFund(t);
      Object.assign(positionState, { totalAsset, totalCostBasis: totalAsset * 100, ladderFallbackOpened: totalAsset === 0 ? true : undefined });
      let duringBuy;
      exchange.onTakerBuy = async () => { duringBuy = positionState.ladderFallbackOpened; return { success: false, pending: true }; };
      await tick();
      assert.equal(duringBuy, totalAsset === 0 ? false : undefined, `with ${totalAsset} held`);
      t.mock.timers.reset();
    }
  });
});

const body = { id: 'body-1', avgPrice: 100, assetQty: 1, costBasis: 100, sourceOrderIds: ['old-buy'] };
/** @typedef {ReturnType<typeof startFund>} Fund */
/** @type {Record<string, {hold: string|null, options?: Parameters<typeof startFund>[1], arrange?: (fund: Fund) => void|Promise<void>}>} */
const HOLDS = {
  'SAFE mode': { hold: 'blocked', options: { deps: { healthMonitor: { canPlaceEntry: () => ({ allowed: false, reason: 'system_safe' }) } } } },
  'a spread pause': { hold: 'blocked', options: { deps: { tailEvents: { canPlaceEntry: () => ({ allowed: false, reason: 'spread_pause' }), isScalingDisabled: () => ({ disabled: false }) } } } },
  'a spread wider than the limit': { hold: 'blocked', arrange: ({ live }) => { live.marketState.bid = 99; } },
  'a bid above the ask': { hold: 'blocked', arrange: ({ live }) => { live.marketState.bid = 100.5; } },
  'a missing bid, whatever spread is allowed': { hold: 'blocked', options: { config: { maxSpreadBps: 10_000 } }, arrange: ({ live }) => { Object.assign(live.marketState, { bid: 0, lastPrice: 200 }); } },
  'a missing last price': { hold: 'blocked', arrange: ({ live }) => { live.marketState.lastPrice = NaN; } },
  'a flash move on a flat fund': { hold: 'blocked', arrange: ({ flashMove }) => { flashMove.disabled = true; } },
  'a regime that takes no entries': { hold: 'blocked', options: { deps: { regimeDetector: { allowsEntries: () => false, getMode: () => 'HARVEST' } } } },
  'a drawdown pause': { hold: 'blocked', arrange: ({ riskManager }) => riskManager.restoreState({ isDrawdownPaused: true, drawdownPausedAt: Date.now(), maxDrawdownSeen: 30, peakEquity: 100, capitalBase: 100 }) },
  'the capital cap': { hold: 'blocked', arrange: ({ positionState }) => { positionState.totalCostBasis = 10_000; } },
  'the asset cap': { hold: 'blocked', options: { config: { maxAssetExposure: 0.5 } } },
  'the cycle-buy limit': { hold: 'blocked', options: { config: { maxCycleBuys: 3, cycleResetHours: 0 } }, arrange: ({ positionState }) => { positionState.cycleBuys = 3; } },
  'the daily limit': { hold: 'blocked', options: { config: { dailyBuyLimitUsdc: 100 } }, arrange: ({ positionState }) => { positionState.celestialBodies = [heldBody(100, Date.now())]; } },
  'a macro size of 0': { hold: 'blocked', arrange: ({ live }) => { live.macroRegime = /** @type {any} */ ({ getMultipliers: () => ({ sizeMult: 0, tpMult: 1, offsetMult: 1 }), getMode: () => 'MARKDOWN' }); } },
  'a CAUTION size of 0': { hold: 'blocked', options: { config: { cautionScale: 0 }, deps: { regimeDetector: { allowsEntries: () => true, getMode: () => 'CAUTION' } } } },
  'the minimum gap': { hold: 'spacing', options: { config: { entryMinGapPct: 1 } }, arrange: ({ positionState }) => { positionState.celestialBodies = /** @type {any} */ ([body]); } },
  'the wait for the last buy to sell': {
    hold: 'spacing', options: { config: { entryUnsoldWaitMs: HOUR } },
    arrange: ({ positionState }) => { positionState.celestialBodies = /** @type {any} */ ([body]); positionState.lastFilledBuy = { orderId: 'old-buy', at: Date.now() }; },
  },
  'a draining fund': { hold: 'blocked', arrange: ({ positionState }) => { positionState.lifecycle = LIFECYCLE.DRAINING; } },
  'an unresolved placement': { hold: 'blocked', arrange: ({ live }) => { live.blockingIntents = /** @type {any} */ ([{ intentId: 'lost' }]); } },
  'the pause after insufficient funds': {
    hold: 'blocked', options: { config: { insufficientFundsCooldownMs: HOUR } },
    arrange: async ({ tick, live, clock, calls, rest }) => {
      const funded = live.adapter;
      live.adapter = { getAccountBalance: async () => ({ available: 0 }) };
      await tick();
      live.adapter = funded;
      await clock.advance(2 * MINUTE);
      rest(60);
      calls.length = 0;
    },
  },
  'ladder mode': { hold: 'ladder', options: { config: { entryMode: 'ladder' } } },
  'a resting rung': { hold: 'ladder', arrange: ({ counts }) => { counts.ladderEntries = 1; } },
  'a rung still being booked': { hold: 'ladder', arrange: ({ positionState }) => { positionState.pendingLadderOrders = /** @type {any} */ ([{ orderId: 'rung-1' }]); } },
  'its own take-profit at the ask': { hold: 'own_take_profit', arrange: ({ live }) => { live.orderExecutor.getLowestBodyTpPrice = () => ASK; } },
};

describe('a due minimum buy that is held places nothing and keeps the resting bid', () => {
  it('control: the same fund buys when nothing holds it', async (t) => {
    const { tick, orderCalls } = startFund(t, { restingUsdc: 60 });
    await tick();
    assert.deepEqual(orderCalls(), ['cancelAllEntries', 'placeTakerBuy']);
  });

  for (const [name, { hold, options, arrange }] of Object.entries(HOLDS)) {
    it(`by ${name}`, async (t) => {
      const caps = collectEvents(t, 'cap_reached');
      const fund = startFund(t, { restingUsdc: 60, ...options });
      await arrange?.(fund);
      for (let i = 0; i < 10; i++) {
        fund.live.marketState.ask = ASK + i / 100; // moves the figures in a cap's reason
        await fund.tick();
        await fund.clock.advance(1000);
      }
      assert.deepEqual(fund.orderCalls(), []);
      assert.equal(fund.minimumBuy()?.hold, hold);
      assert.equal(fund.minimumBuy()?.shortfallUsdc, 100);
      assert.ok(fund.logs.filter(([, line]) => line.includes('Minimum buy')).length <= 1, 'logged at most once');
      assert.deepEqual(caps, [], 'a held minimum buy raises no cap alert');
    });
  }

  it('goes out at exactly the widest spread allowed', async (t) => {
    const { tick, live, takerBuys } = startFund(t);
    Object.assign(live.marketState, { bid: 99.75, ask: 100.25, lastPrice: 100 }); // 50 bps
    await tick();
    assert.deepEqual(takerBuys, [100]);
  });

  it('never pays across a wide spread, also when the spread pause runs out', async (t) => {
    const { quote, clock, paid, orderCalls, minimumBuy, logs } = startWatchedFund(t, { restingUsdc: 60, config: { minBuyIntervalMs: 5 * MINUTE } });
    for (let second = 0; second < 17 * 60; second++) {
      await quote(98.5, 101.5);
      await clock.advance(1000);
    }
    assert.deepEqual(paid, []);
    assert.deepEqual(orderCalls(), [], 'and the resting bid stays');
    assert.equal(minimumBuy()?.hold, 'blocked');
    assert.ok(logs.filter(([, line]) => line.includes('Minimum buy')).length <= 2, 'the pause and the spread are each logged once');
    for (let second = 0; second < 6 * 60 && paid.length === 0; second++) {
      await quote(99.95, 100.05);
      await clock.advance(1000);
    }
    assert.deepEqual(paid, [100.05], 'bought once the spread is normal and the last pause is over');
  });

  it('does not buy into a sudden price move on a flat fund, until its pause is over', async (t) => {
    const { quote, clock, paid, orderCalls, minimumBuy, positionState } = startWatchedFund(t, { restingUsdc: 60, minutesIn: 59 });
    await quote(99.99, 100.01);
    await clock.advance(MINUTE);
    assert.equal(positionState.cycleBuys, 0);
    for (let second = 0; second < 10 * 60; second++) {
      await quote(111.99, 112.01); // 12 times the ATR on the first of these ticks
      assert.deepEqual(orderCalls(), [], `after ${second} s`);
      await clock.advance(1000);
    }
    assert.equal(minimumBuy()?.hold, 'blocked');
    await quote(111.99, 112.01);
    assert.deepEqual(paid, [112.01]);
  });

  it('goes out on the next tick once the hold clears', async (t) => {
    let paused = true;
    const { tick, takerBuys, minimumBuy } = startFund(t, {
      deps: { tailEvents: { canPlaceEntry: () => (paused ? { allowed: false, reason: 'spread_pause' } : { allowed: true }), isScalingDisabled: () => ({ disabled: false }) } },
    });
    await tick();
    assert.equal(minimumBuy()?.hold, 'blocked');
    paused = false;
    await tick();
    assert.deepEqual(takerBuys, [100]);
  });

  it('logs each of two holds that take turns once', async (t) => {
    const { tick, positionState, live, logs, minimumBuy } = startFund(t, { config: { maxCycleBuys: 3, cycleResetHours: 0, entryMinGapPct: 1 } });
    positionState.cycleBuys = 3;
    positionState.celestialBodies = /** @type {any} */ ([body]);
    const holds = new Set();
    for (let i = 0; i < 20; i++) {
      const ask = i % 2 ? 100.9 : 101.1; // in and out of the 1% gap above 100
      Object.assign(live.marketState, { bid: ask - 0.1, ask });
      await tick();
      holds.add(minimumBuy()?.hold);
    }
    assert.deepEqual([...holds], ['blocked', 'spacing'], 'the two holds took turns');
    assert.equal(logs.filter(([, line]) => line.includes('Minimum buy')).length, 2);
  });

  it('is logged again when the next interval is held too', async (t) => {
    const { tick, positionState, logs, clock, minimumBuy } = startFund(t, { config: { maxAssetExposure: 0.5 } });
    const holdLines = () => logs.filter(([, line]) => line.includes('Minimum buy')).length;
    await tick();
    recordFilledBuy(positionState, { usdc: 100, at: Date.now() });
    await tick();
    assert.equal(minimumBuy()?.hold, null);
    assert.equal(holdLines(), 1);
    await clock.advance(HOUR);
    await tick();
    assert.equal(holdLines(), 2);
  });

  it('reports no hold before it is due, except a ladder', async (t) => {
    const early = startFund(t, { minutesIn: 10 });
    early.positionState.lifecycle = LIFECYCLE.DRAINING;
    await early.tick();
    assert.equal(early.minimumBuy()?.hold, null);
    early.counts.ladderEntries = 1;
    assert.equal(early.minimumBuy()?.hold, 'ladder');
  });

  it('does not stop the normal bid, and does not cancel it on later ticks', async (t) => {
    const { tick, normalBids, orderCalls, positionState, minimumBuy } = startFund(t, { bids: true, config: { entryMinGapPct: 1, entryOffsetBps: 100 } });
    // The ask at 100.05 is 0.95% from 101; the bid at 98.95 is outside the 1% gap.
    positionState.celestialBodies = /** @type {any} */ ([{ ...body, avgPrice: 101 }]);
    for (let i = 0; i < 11; i++) await tick();
    assert.equal(minimumBuy()?.hold, 'spacing');
    assert.deepEqual(normalBids, [42]);
    assert.deepEqual(orderCalls(), ['placeEntryBid']);
  });

  it('raises no cap alert while the smaller normal bid still fits under the cap', async (t) => {
    const caps = collectEvents(t, 'cap_reached');
    const { tick, normalBids, takerBuys, unrest } = startFund(t, { bids: true, config: { maxAssetExposure: 0.5 } });
    for (let i = 0; i < 10; i++) {
      await tick();
      unrest();
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(10);
    }
    assert.equal(normalBids.length, 10);
    assert.deepEqual(takerBuys, []);
    assert.deepEqual(caps, []);
  });
});

describe('limits are judged without the bid the buy replaces', () => {
  for (const [amount, bought] of [[50, 50], [100, 60]]) {
    it(`cancels a bid that uses the last daily room, then buys $${bought} of $${amount}`, async (t) => {
      const { tick, orderCalls, takerBuys, positionState } = startFund(t, { restingUsdc: 60, config: { dailyBuyLimitUsdc: 100, minBuyUsdc: amount } });
      positionState.celestialBodies = [heldBody(40, Date.now())];
      await tick();
      assert.deepEqual(orderCalls(), ['cancelAllEntries', 'placeTakerBuy']);
      assert.deepEqual(takerBuys, [bought]);
    });
  }

  it('is sized again from what the cancel found', async (t) => {
    const { tick, takerBuys, positionState, exchange, unrest, minimumBuy } = startFund(t, { restingUsdc: 60, config: { dailyBuyLimitUsdc: 120 } });
    positionState.celestialBodies = [heldBody(40, Date.now())];
    exchange.onCancel = async () => { unrest(); recordFilledBuy(positionState, { usdc: 60, at: Date.now() }); positionState.celestialBodies.push(heldBody(60, Date.now())); };
    await tick();
    assert.deepEqual(takerBuys, [20], '$40 is still missing and $20 of the day is left');
    assert.equal(minimumBuy()?.shortfallUsdc, 20);
  });

  it('stops when the cancelled bid had filled the rest of the daily limit', async (t) => {
    const { tick, takerBuys, positionState, exchange, unrest, minimumBuy } = startFund(t, { restingUsdc: 60, config: { dailyBuyLimitUsdc: 100 } });
    positionState.celestialBodies = [heldBody(40, Date.now())];
    exchange.onCancel = async () => { unrest(); recordFilledBuy(positionState, { usdc: 60, at: Date.now() }); positionState.celestialBodies.push(heldBody(60, Date.now())); };
    await tick();
    assert.deepEqual(takerBuys, []);
    assert.equal(minimumBuy()?.hold, 'blocked');
  });

  it('applies the cycle-buys reset it is handed', async (t) => {
    const { tick, positionState, takerBuys, clock, logs } = startFund(t, { config: { maxCycleBuys: 3, cycleResetHours: 1 } });
    positionState.cycleBuys = 3;
    await tick();
    assert.deepEqual(takerBuys, [], 'at the limit');
    await clock.advance(61 * MINUTE);
    await tick();
    assert.equal(positionState.cycleBuys, 0);
    assert.equal(logs.filter(([, line]) => line.includes('Cycle buys auto-reset')).length, 1);
    assert.deepEqual(takerBuys, [100]);
  });
});

describe('what can change while a minimum buy waits on the exchange', () => {
  for (const [name, close] of /** @type {[string, (fund: Fund, admission: {open: boolean}) => void][]} */ ([
    ['the fund stops taking entries', (_fund, admission) => { admission.open = false; }],
    ['the macro regime pauses entries', ({ live }) => { live.macroRegime = /** @type {any} */ ({ getMultipliers: () => ({ sizeMult: 0, tpMult: 1, offsetMult: 1 }), getMode: () => 'MARKDOWN' }); }],
    ['a merge or reconcile starts', ({ locks }) => { locks._test.setReconcileInProgress(true); }],
    ['the spread widens', ({ live }) => { live.marketState.bid = 99; }],
    ['the price jumps', ({ flashMove }) => { flashMove.disabled = true; }],
    ['a take-profit is being placed', ({ tpPlacementInFlight }) => { tpPlacementInFlight.add('body-1'); }],
    ['a ladder rung starts resting', ({ counts }) => { counts.ladderEntries = 1; }],
    ['a ladder is being placed', ({ locks }) => { locks.withLadderLock(() => new Promise(() => {})); }],
  ])) {
    for (const during of ['cancel', 'wallet read']) {
      it(`${name} during the ${during}: nothing is bought`, async (t) => {
        const admission = { open: true };
        const fund = startFund(t, { restingUsdc: 60, deps: { captureReactiveEntryAdmission: () => () => admission.open } });
        const { exchange, unrest, live, tick, orderCalls } = fund;
        if (during === 'cancel') exchange.onCancel = async () => { unrest(); close(fund, admission); };
        else live.adapter = { getAccountBalance: async () => { close(fund, admission); return { available: 100_000 }; } };
        await tick();
        assert.deepEqual(orderCalls(), ['cancelAllEntries']);
      });
    }
  }

  it('the executor is given the same admission as a normal bid', async (t) => {
    const admission = { open: true };
    const { tick, exchange, live } = startFund(t, { deps: { captureReactiveEntryAdmission: () => () => admission.open } });
    const answers = [];
    exchange.onTakerBuy = async (_size, _ask, { isAdmitted }) => {
      answers.push(isAdmitted());
      admission.open = false;
      answers.push(isAdmitted());
      admission.open = true;
      live.macroRegime = /** @type {any} */ ({ getMultipliers: () => ({ sizeMult: 0, tpMult: 1, offsetMult: 1 }), getMode: () => 'MARKDOWN' });
      answers.push(isAdmitted());
      return { success: false, notAdmitted: true };
    };
    await tick();
    assert.deepEqual(answers, [true, false, false]);
  });

  it('stops while an earlier buy is still being recorded', async (t) => {
    const { tick, takerBuys, exchange, counts, minimumBuy, clock, unrest } = startFund(t, { restingUsdc: 60 });
    exchange.onCancel = async () => { counts.entries = 0; }; // gone from the exchange, its fill not booked
    await tick();
    assert.deepEqual(takerBuys, []);
    assert.equal(minimumBuy()?.hold, 'unrecorded_buy');
    unrest();
    await clock.advance(MINUTE);
    await tick();
    assert.deepEqual(takerBuys, [100]);
  });

  it('leaves normal bids alone while a buy is waiting for repair, and goes out once it is repaired', async (t) => {
    const { tick, takerBuys, normalBids, orderCalls, minimumBuy, positionState, clock, logs } = startFund(t, { bids: true });
    // Known to have filled, gone from the exchange: kept until the operator imports the fill.
    positionState.pendingEntryOrders = [{ orderId: 'stuck-1', price: 99, assetQty: 1, sizeUsdc: 99, placedAt: 1, knownFilledSize: 1 }];
    for (let elapsed = 0; elapsed < 12 * MINUTE; elapsed += 5000) {
      await tick();
      await clock.advance(5000);
    }
    assert.deepEqual(orderCalls(), ['placeEntryBid'], 'the normal bid is placed once and never cancelled');
    assert.equal(minimumBuy()?.hold, 'unrecorded_buy');
    assert.equal(logs.filter(([, line]) => line.includes('Minimum buy')).length, 1);
    positionState.pendingEntryOrders = positionState.pendingEntryOrders.filter((row) => row.orderId !== 'stuck-1');
    await tick();
    assert.deepEqual(orderCalls(), ['placeEntryBid', 'cancelAllEntries', 'placeTakerBuy']);
    assert.deepEqual(takerBuys, [100]);
    assert.equal(normalBids.length, 1);
  });

  it('does not cancel a paper bid for daily room that a row from a live run still uses', async (t) => {
    const { tick, live, positionState, orderCalls, minimumBuy, rest } = startFund(t, { config: { dailyBuyLimitUsdc: 100 }, deps: { isDryRun: true } });
    Object.assign(live.orderExecutor, { getPendingLadderOrders: () => [] });
    positionState.pendingEntryOrders = [{ orderId: 'live-1', price: 99, assetQty: 1, sizeUsdc: 99.5, placedAt: 1 }];
    rest(10);
    await tick();
    assert.deepEqual(orderCalls(), []);
    assert.equal(minimumBuy()?.hold, 'blocked');
  });

  it('does not wait on a paper fund for rows a live run left behind', async (t) => {
    const { tick, takerBuys, live, positionState } = startFund(t, { deps: { isDryRun: true } });
    Object.assign(live.orderExecutor, { getPendingLadderOrders: () => [] });
    positionState.pendingEntryOrders = [{ orderId: 'live-1', price: 99, assetQty: 1, sizeUsdc: 99, placedAt: 1 }];
    await tick();
    assert.deepEqual(takerBuys, [100]);
  });

  it('waits out a reconcile without cancelling the bid or losing a minute', async (t) => {
    const { tick, locks, orderCalls, minimumBuy } = startFund(t, { restingUsdc: 60 });
    locks._test.setReconcileInProgress(true);
    await tick();
    assert.deepEqual(orderCalls(), []);
    assert.equal(minimumBuy()?.hold, null);
    locks._test.setReconcileInProgress(false);
    await tick();
    assert.deepEqual(orderCalls(), ['cancelAllEntries', 'placeTakerBuy']);
  });
});

describe('a minimum buy the exchange refuses', () => {
  const rejection = () => Object.assign(new Error('INVALID_ORDER'), { status: 400 });
  for (const [name, answer, paused] of /** @type {[string, () => Promise<any>, 'rejectedUntil'|'insufficientFundsUntil'|null][]} */ ([
    ['a returned rejection', async () => ({ success: false, errorMessage: 'ORDER_ENTRY_DISABLED' }), 'rejectedUntil'],
    ['a thrown rejection', async () => { throw rejection(); }, 'rejectedUntil'],
    ['returned insufficient funds', async () => ({ success: false, errorMessage: 'INSUFFICIENT_FUND' }), 'insufficientFundsUntil'],
    ['thrown insufficient funds', async () => { throw new Error('Insufficient balance in source account'); }, 'insufficientFundsUntil'],
    ['closed admission', async () => ({ success: false, notAdmitted: true }), null],
    ['an unknown outcome', async () => ({ success: false, pending: true }), null],
    ['a buy the executor stops at the fund\'s own take-profit', async () => ({ success: false, ownSell: true, errorMessage: 'own take-profit' }), null],
  ])) {
    it(`${name}: ${paused ? 'pauses every entry' : 'starts no pause'}`, async (t) => {
      const { tick, exchange, api, positionState, normalBids, takerBuys, clock, logs } = startFund(t, { bids: true });
      exchange.onTakerBuy = answer;
      await tick();
      const gate = api.getEntryGate();
      assert.equal(gate.rejectedUntil !== null, paused === 'rejectedUntil');
      assert.equal(gate.insufficientFundsUntil !== null, paused === 'insufficientFundsUntil');
      assert.deepEqual(positionState.pendingEntryOrders ?? [], []);
      assert.ok(!logs.some(([, line]) => line.includes('Entry placed')));
      await clock.advance(1000);
      await tick();
      assert.deepEqual(takerBuys, [100], 'not sent again within the minute');
      assert.equal(normalBids.length, paused ? 0 : 1);
    });
  }

  it('passes on an error that is not an answer from the exchange', async (t) => {
    const { tick, exchange, api, locks } = startFund(t);
    exchange.onTakerBuy = async () => { throw new Error('socket hang up'); };
    await assert.rejects(tick(), /socket hang up/);
    assert.equal(api.getEntryGate().rejectedUntil, null);
    assert.equal(locks.isEntryInProgress(), false);
  });

  it('is tried again after a minute, once the pause after the rejection is over', async (t) => {
    const { tick, exchange, takerBuys, clock } = startFund(t);
    exchange.onTakerBuy = async () => { throw rejection(); };
    await tick();
    await clock.advance(ENTRY_REJECTION_COOLDOWN_MS + 1000);
    await tick();
    assert.equal(takerBuys.length, 1);
    await clock.advance(MINUTE);
    await tick();
    assert.equal(takerBuys.length, 2);
  });
});

describe('the wait after the exchange refuses a minimum buy', () => {
  const REFUSED = async () => ({ success: false, errorMessage: 'ORDER_ENTRY_DISABLED' });

  /**
   * Tick every 5 seconds; the minutes, from now, at which a buy was sent.
   * @param {Fund} fund
   * @param {number} minutes
   */
  const sendTimes = async ({ tick, takerBuys, clock }, minutes) => {
    const from = clock.now();
    const times = [];
    while (clock.now() < from + minutes * MINUTE) {
      const sent = takerBuys.length;
      await tick();
      if (takerBuys.length > sent) times.push((clock.now() - from) / MINUTE);
      await clock.advance(5000);
    }
    return times;
  };

  it('doubles up to 15 minutes, so normal bids keep resting', async (t) => {
    const fund = startFund(t, { bids: true });
    let resting = 0;
    let ticks = 0;
    const { api, counts } = fund;
    fund.exchange.onTakerBuy = REFUSED;
    const times = await sendTimes({ ...fund, tick: async () => { await api.evaluateEntryTrigger(); ticks++; resting += counts.entries; } }, 60);
    assert.deepEqual(times, [0, 1, 3, 7, 15, 30, 45]);
    assert.ok(resting / ticks > 0.9, `a normal bid rested ${Math.round(100 * resting / ticks)}% of the hour`);
  });

  for (const [name, answer] of /** @type {[string, () => Promise<any>][]} */ ([
    ['is thrown', async () => { throw Object.assign(new Error('INVALID_ORDER'), { status: 400 }); }],
    ['is a cancel before the order filled', async () => ({ success: false, errorMessage: 'Order cancelled by exchange before it filled' })],
    ['is insufficient funds', async () => ({ success: false, errorMessage: 'INSUFFICIENT_FUND' })],
  ])) {
    it(`doubles as well when the refusal ${name}`, async (t) => {
      const fund = startFund(t);
      fund.exchange.onTakerBuy = answer;
      assert.deepEqual(await sendTimes(fund, 10), [0, 1, 3, 7]);
    });
  }

  it('doubles when the send fails with an error that is no answer from the exchange', async (t) => {
    const fund = startFund(t);
    fund.exchange.onTakerBuy = async () => { throw new Error('socket hang up'); };
    assert.deepEqual(await sendTimes({ ...fund, tick: () => fund.tick().catch(() => {}) }, 10), [0, 1, 3, 7]);
  });

  it('is a minute again after an accepted order', async (t) => {
    const fund = startFund(t);
    const { exchange, positionState } = fund;
    exchange.onTakerBuy = REFUSED;
    assert.deepEqual(await sendTimes(fund, 7), [0, 1, 3]);
    exchange.onTakerBuy = async () => {
      recordFilledBuy(positionState, { usdc: 10, at: Date.now() });
      return { success: true, orderId: 'taker-1', price: 100.15, assetQty: 1 };
    };
    assert.deepEqual(await sendTimes(fund, 3), [0, 1, 2]);
    exchange.onTakerBuy = REFUSED;
    assert.deepEqual(await sendTimes(fund, 3), [0, 1], 'and the count starts again');
  });

  for (const [name, answer] of /** @type {[string, (fund: Fund) => void][]} */ ([
    ['closed admission', ({ exchange }) => { exchange.onTakerBuy = async () => ({ success: false, notAdmitted: true }); }],
    ['an unknown outcome', ({ exchange }) => { exchange.onTakerBuy = async () => ({ success: false, pending: true }); }],
    ['its own take-profit', ({ exchange }) => { exchange.onTakerBuy = async () => ({ success: false, ownSell: true, errorMessage: 'own take-profit' }); }],
  ])) {
    it(`is a minute after ${name}, which does not count as a refusal`, async (t) => {
      const fund = startFund(t);
      fund.exchange.onTakerBuy = REFUSED;
      assert.deepEqual(await sendTimes(fund, 7), [0, 1, 3]);
      answer(fund);
      assert.deepEqual(await sendTimes(fund, 2), [0, 1]);
      fund.exchange.onTakerBuy = REFUSED;
      assert.deepEqual(await sendTimes(fund, 9), [0, 8], 'the fourth refusal in a row');
    });
  }

  it('is a minute after a hold, which does not count as a refusal', async (t) => {
    const fund = startFund(t);
    const { exchange, rest, unrest, calls } = fund;
    exchange.onTakerBuy = REFUSED;
    assert.deepEqual(await sendTimes(fund, 7), [0, 1, 3]);
    rest(60);
    exchange.onCancel = async () => {}; // never confirmed
    calls.length = 0;
    assert.deepEqual(await sendTimes(fund, 2), []);
    assert.deepEqual(fund.orderCalls(), ['cancelAllEntries', 'cancelAllEntries']);
    exchange.onCancel = async () => { unrest(); };
    assert.deepEqual(await sendTimes(fund, 9), [0, 8], 'the fourth refusal in a row');
  });

  for (const [name, restart] of /** @type {[string, (fund: Fund) => Promise<void>][]} */ ([
    ['limit bids fill the amount', async ({ positionState }) => { recordFilledBuy(positionState, { usdc: 100, at: Date.now() }); }],
    ['Minimum Buy is switched off and on', async ({ config, tick }) => {
      config.minBuyEnabled = false;
      await tick();
      config.minBuyEnabled = true;
    }],
  ])) {
    it(`starts over when ${name}`, async (t) => {
      const fund = startFund(t, { config: { minBuyIntervalMs: 5 * MINUTE } });
      fund.exchange.onTakerBuy = REFUSED;
      assert.deepEqual(await sendTimes(fund, 16), [0, 1, 3, 7, 15]);
      await restart(fund);
      assert.deepEqual(await sendTimes(fund, 9), [5, 6, 8], 'the next interval is not delayed, and waits a minute first');
    });
  }
});

describe('the rest of the entry path', () => {
  it('reaches the normal bid in the same turn when no minimum buy goes out', async (t) => {
    /** @type {[string, Parameters<typeof startFund>[1], ((fund: Fund) => Promise<void>)?][]} */
    const cases = [
      ['off', { config: { minBuyEnabled: false } }],
      ['not due', { minutesIn: 10 }],
      ['held', { config: { maxAssetExposure: 0.5 } }],
      ['in its retry pause', {}, async ({ tick, exchange }) => {
        exchange.onTakerBuy = async () => ({ success: false, notAdmitted: true });
        await tick();
      }],
    ];
    for (const [name, options, arrange] of cases) {
      const fund = startFund(t, { bids: true, ...options });
      await arrange?.(fund);
      const evaluation = fund.tick();
      assert.equal(fund.locks.isEntryInProgress(), true, `${name}: the entry lock is taken before the first await`);
      await evaluation;
      assert.equal(fund.normalBids.length, 1, name);
      t.mock.timers.reset();
    }
  });

  it('runs the timer in ladder mode and behind an unresolved placement, and stops it when switched off', async (t) => {
    const { tick, positionState, config, live, clock } = startFund(t, { config: { entryMode: 'ladder' } });
    positionState.minimumBuy = null;
    live.blockingIntents = /** @type {any} */ ([{ intentId: 'lost' }]);
    await tick();
    assert.deepEqual(positionState.minimumBuy, { startedAt: clock.now(), boughtUsdc: 0, lastBuyAt: null });
    config.minBuyEnabled = false;
    await tick();
    assert.equal(positionState.minimumBuy, null);
  });

  it('is not made by a ladder fund that places a single order instead of a small ladder', async (t) => {
    const { tick, orderCalls, live, logs } = startFund(t, {
      bids: true, config: { entryMode: 'ladder' },
      deps: { cashPacing: { ...NO_CASH_PACING, isPacing: () => true, pacedLadderBudget: () => 5 } },
    });
    live.marketState.athLastUpdate = Date.now();
    await tick();
    assert.deepEqual(orderCalls(), ['placeEntryBid']);
    assert.ok(!logs.some(([, line]) => line.includes('Minimum buy')), 'it is not even considered');
  });
});

// ---------------------------------------------------------------------------
// The real engine and executor
// ---------------------------------------------------------------------------

let pairCount = 0;

/**
 * A running live fund whose $100 Minimum Buy is due, trading against an
 * in-memory exchange that fills a buy at the ask as soon as it is accepted.
 * @param {{onBuyAccepted?: (engine: any, order: any) => void|Promise<void>, fillsAfterMs?: number, filledShare?: number, cancelShowsAfterMs?: number}} options
 *   `fillsAfterMs`: how long a fill lookup takes. `filledShare`: the part of a buy that fills.
 *   `cancelShowsAfterMs`: how long an acknowledged cancel still reads as open; Infinity is for good
 */
const startEngine = ({ onBuyAccepted = () => {}, fillsAfterMs = 0, filledShare = 1, cancelShowsAfterMs = 0 } = {}) => {
  const pair = `MINB${++pairCount}-USD`;
  const engine = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
  const position = engine._getPositionState();
  /** @type {any[]} */
  const book = [];
  /** @type {any[]} */
  const buyOptions = [];
  const adapter = createBookAdapter(book, {
    onAccepted: async (order, options) => {
      if (order.side !== 'BUY') return;
      buyOptions.push(options);
      fillOrder(order, order.size * filledShare);
      await onBuyAccepted(engine, order);
    },
  });
  const getOrderFills = adapter.getOrderFills;
  adapter.getOrderFills = async (id) => {
    if (fillsAfterMs) await new Promise((resolve) => setTimeout(resolve, fillsAfterMs));
    return getOrderFills(id);
  };
  /** @type {number[]} */
  const cancels = [];
  const cancelOrder = adapter.cancelOrder;
  adapter.cancelOrder = async (id) => {
    cancels.push(Date.now());
    if (!cancelShowsAfterMs) return cancelOrder(id);
    if (Number.isFinite(cancelShowsAfterMs)) setTimeout(() => cancelOrder(id), cancelShowsAfterMs);
    return { success: true };
  };
  Object.assign(engine._getConfig(), {
    entryMode: 'reactive', ladderAutoSwitch: false, macroEnabled: false, maxUsdcDeployed: 10_000, depositedCapital: 10_000,
    maxAssetExposure: 0, maxCycleBuys: 100, minIntervalMs: 100 * HOUR, minBuyEnabled: true, minBuyUsdc: 100, minBuyIntervalMs: HOUR,
  });
  const executor = createOrderExecutor('coinbase', engine._getConfig(), adapter, pair, {
    isAttachedBodyTp: (id) => (position.celestialBodies || []).some((b) => b.tpOrderId === id),
    onFillDetected: (id, status) => engine._test.handlePolledFill(id, status),
    onEntryCancelled: (id, info) => engine._test.handleEntryCancelled(id, info),
  });
  engine._test.setAdapter(adapter);
  engine._test.setOrderExecutor(executor);
  engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
  Object.assign(engine._getMarketState(), { lastPrice: 50_000, bid: 49_999, ask: 50_001, atr1m: 5 });
  Object.assign(engine._test.getHealth(), { mode: 'ACTIVE', reason: null });
  Object.assign(position, { minimumBuy: { startedAt: Date.now() - 61 * MINUTE, boughtUsdc: 0, lastBuyAt: null }, lastEntryTime: Date.now() });
  engine._test.setRunning(true);
  cleanups.push(() => { engine._test.clearTimers(); executor.clearTimers(); });
  return { engine, position, book, buyOptions, pair, executor, cancels };
};

/** A $99.80 bid resting below the market, tracked and saved like any other. */
const restBid = ({ position, book, executor }) => {
  const bid = { orderId: 'bid-1', side: 'BUY', status: 'OPEN', size: 0.002, price: 49_900, filledSize: 0, fills: [] };
  book.push(bid);
  executor.restorePendingOrder('bid-1', { orderId: 'bid-1', type: 'entry', side: 'buy', price: bid.price, size: bid.size, placedAt: Date.now(), status: 'open' });
  position.pendingEntryOrders = [{ orderId: 'bid-1', price: bid.price, assetQty: bid.size, sizeUsdc: 99.8, placedAt: Date.now() }];
  return bid;
};

/** One purchase, booked once: one body, one live take-profit, nothing pending. */
const assertBoughtOnce = ({ engine, position, book, pair, executor }) => {
  const buys = book.filter((o) => o.side === 'BUY');
  assert.equal(buys.length, 1, 'one buy was sent');
  assert.equal(position.celestialBodies.length, 1, 'one body');
  const [held] = position.celestialBodies;
  assert.ok(Math.abs(held.assetQty - buys[0].size) < 1e-7, 'the body holds what was bought');
  const openSells = book.filter((o) => o.side === 'SELL' && o.status === 'OPEN');
  assert.deepEqual(openSells.map((o) => o.orderId), [held.tpOrderId], 'one take-profit');
  assert.deepEqual(position.pendingEntryOrders, []);
  assert.equal(executor.getPendingCounts().entries, 0);
  assert.equal(position.cycleBuys, 1);
  assert.equal(engine.getFillLedger().getAllFills().filter((f) => f.side === 'buy').length, 1);
  assert.deepEqual(describePlacementIntents('coinbase', pair), []);
  const bought = buys[0].filledSize * buys[0].price;
  assert.ok(Math.abs(heldFromLastDay(position.celestialBodies, Date.now()) - bought) < 0.02, 'counted once for the day');
};

describe('a minimum buy on the real engine', () => {
  it('buys at most 0.1% above the ask with post-only off, and books it once', async (t) => {
    const clock = useVirtualClock(t);
    const fund = startEngine();
    await clock.run(fund.engine._test.evaluateEntryTrigger());
    assertBoughtOnce(fund);
    assert.equal(fund.book[0].price, 50_051);
    assert.equal(fund.buyOptions[0].postOnly, false);
    await clock.run(fund.engine._test.evaluateEntryTrigger());
    const gate = fund.engine.getStatus().entryGate.minimumBuy;
    assert.equal(gate.hold, null);
    assert.ok(gate.dueAt > clock.now() + HOUR - MINUTE, 'the hour starts again');
    assert.equal(fund.book.length, 2, 'no second buy');
  });

  // The buy is accepted at 100 ms, so the executor looks it up at 850 ms.
  for (const [name, reportAtMs, fillsAfterMs] of /** @type {[string, number, number][]} */ ([
    ['before the exchange answers the order call', 50, 0],
    ['during the wait before the lookup', 400, 0],
    ['and is still being booked when the lookup finds the fill', 700, 400],
    ['while the fill the lookup found is being booked', 1000, 400],
  ])) {
    it(`books once when the WebSocket reports the fill ${name}`, async (t) => {
      const clock = useVirtualClock(t);
      const reported = [];
      const fund = startEngine({
        fillsAfterMs,
        onBuyAccepted: (engine, order) => {
          setTimeout(() => {
            reported.push(engine._test.getFlags().fillInProgress);
            engine._test.handleWsOrderUpdate({ ...statusOf(order), side: 'buy' });
          }, reportAtMs);
          return new Promise((resolve) => setTimeout(resolve, 100));
        },
      });
      await clock.run(fund.engine._test.evaluateEntryTrigger());
      await clock.advance(5000);
      assert.deepEqual(reported, [reportAtMs === 1000 ? 1 : 0], 'the report arrived at the intended moment');
      assertBoughtOnce(fund);
    });
  }

  it('is not sent when a fill during the cancel is still being booked', async (t) => {
    const clock = useVirtualClock(t);
    const fund = startEngine({ fillsAfterMs: 400 });
    const { engine, book } = fund;
    const bid = restBid(fund);
    // The bid fills in full just before the cancel; the WebSocket reports it first.
    fillOrder(bid, bid.size);
    const evaluation = engine._test.evaluateEntryTrigger();
    engine._test.handleWsOrderUpdate({ ...statusOf(bid), side: 'buy' });
    await clock.run(evaluation);
    await clock.advance(5000);
    assertBoughtOnce(fund);
    assert.equal(book[0].orderId, 'bid-1');
  });
});

describe('the Daily Buy Limit on the real engine', () => {
  it('holds the next minimum buy until a take-profit sells, in parts or in full', async (t) => {
    const clock = useVirtualClock(t);
    const fund = startEngine();
    const { engine, book, position } = fund;
    engine._getConfig().dailyBuyLimitUsdc = 150;
    const buys = () => book.filter((o) => o.side === 'BUY');
    const daily = () => engine.getStatus().entryGate.dailyBuy;
    /** Makes the next $100 due and gives the fund one chance to buy it. */
    const nextHour = async () => {
      position.minimumBuy = { startedAt: Date.now() - 61 * MINUTE, boughtUsdc: 0, lastBuyAt: null };
      await clock.advance(MINUTE);
      Object.assign(engine._getMarketState(), { lastPrice: 50_000, bid: 49_999, ask: 50_001 });
      await clock.run(engine._test.evaluateEntryTrigger());
    };
    const sell = async (share) => {
      const order = book.find((o) => o.side === 'SELL' && o.status === 'OPEN');
      fillOrder(order, order.size * share);
      await clock.run(engine._test.handlePolledFill(order.orderId, { ...statusOf(order), side: 'sell', isPartialFill: order.status !== 'FILLED' }));
      await clock.advance(5000);
    };

    await clock.run(engine._test.evaluateEntryTrigger());
    const cost = buys()[0].filledSize * buys()[0].price;
    assert.ok(Math.abs(daily().heldUsdc - cost) < 0.02);

    await nextHour();
    assert.equal(buys().length, 2, 'the second buy is trimmed to the room left');
    assert.ok(buys()[1].filledSize * buys()[1].price <= 150 - cost + 0.1);
    await nextHour();
    assert.equal(buys().length, 2, 'the limit holds the third');
    assert.equal(daily().reached, true);

    const held = daily().heldUsdc;
    await sell(0.5);
    assert.ok(Math.abs(daily().heldUsdc - held / 2) < 1, `half sold gives half back: ${held} to ${daily().heldUsdc}`);
    assert.ok(Math.abs(daily().heldUsdc - position.celestialBodies[0].costBasis) < 0.02, 'what counts is what the body still cost');
    await sell(1);
    assert.deepEqual(position.celestialBodies, []);
    assert.deepEqual(daily(), { heldUsdc: 0, limitUsdc: 150, reached: false });

    await nextHour();
    assert.equal(buys().length, 3, 'and the fund buys again');
  });
});

describe('a minimum buy whose cancel the exchange is slow to report', () => {
  const minimumBuys = (book) => book.filter((o) => o.side === 'BUY' && o.orderId !== 'bid-1');

  for (const cancelShowsAfterMs of [300, 3000]) {
    it(`buys on the first attempt when the cancel shows after ${cancelShowsAfterMs} ms`, async (t) => {
      const clock = useVirtualClock(t);
      const fund = startEngine({ cancelShowsAfterMs });
      const { engine, book, cancels, position } = fund;
      restBid(fund);
      await clock.run(engine._test.evaluateEntryTrigger());
      assert.equal(book[0].status, 'CANCELLED');
      assert.equal(cancels.length, 1, 'the cancel is asked for once');
      assert.equal(minimumBuys(book).length, 1);
      assert.equal(position.celestialBodies.length, 1);
      assert.deepEqual(position.pendingEntryOrders, []);
      assert.equal(engine.getStatus().entryGate.minimumBuy.hold, null);
    });
  }

  it('gives up after about 5 seconds when the cancel never shows, and keeps the bid tracked', async (t) => {
    const clock = useVirtualClock(t);
    const fund = startEngine({ cancelShowsAfterMs: Infinity });
    const { engine, book, cancels, executor } = fund;
    restBid(fund);
    const startedAt = clock.now();
    await clock.run(engine._test.evaluateEntryTrigger());
    const waited = clock.now() - startedAt;
    assert.ok(waited >= 4500 && waited <= 5600, `waited ${waited} ms`);
    assert.deepEqual(minimumBuys(book), []);
    assert.equal(cancels.length, 1);
    assert.equal(executor.getPendingCounts().entries, 1);
    assert.equal(engine.getStatus().entryGate.minimumBuy.hold, 'cancel_unconfirmed');
  });

  it('books a fill that beat the cancel once, and does not buy on top of it', async (t) => {
    const clock = useVirtualClock(t);
    const fund = startEngine({ cancelShowsAfterMs: Infinity });
    const { engine } = fund;
    const bid = restBid(fund);
    setTimeout(() => {
      fillOrder(bid, bid.size);
      engine._test.handleWsOrderUpdate({ ...statusOf(bid), side: 'buy' });
    }, 1000);
    await clock.run(engine._test.evaluateEntryTrigger());
    await clock.advance(5000);
    assertBoughtOnce(fund);
  });

  it('buys only what is missing after a part fill that shows with the cancel', async (t) => {
    const clock = useVirtualClock(t);
    const fund = startEngine({ cancelShowsAfterMs: 2000 });
    const { engine, book, position } = fund;
    const bid = restBid(fund);
    setTimeout(() => fillOrder(bid, 0.0008), 1000); // $39.92
    await clock.run(engine._test.evaluateEntryTrigger());
    await clock.advance(5000);
    const [buy, ...more] = minimumBuys(book);
    assert.deepEqual(more, []);
    assert.ok(Math.abs(buy.size * buy.price - 60.08) < 0.02, `bought ${buy.size * buy.price}`);
    const held = position.celestialBodies.reduce((total, b) => total + b.assetQty, 0);
    assert.ok(Math.abs(held - bid.filledSize - buy.size) < 1e-7, 'each part is held once');
  });

  for (const [name, interrupt] of /** @type {[string, (engine: any) => any][]} */ ([
    ['a flash move', (engine) => engine._test.handleTicker({ price: 50_100, bid: 50_099, ask: 50_101 })],
    ['a stop', (engine) => engine.stop()],
    ['a close', (engine) => engine.close('test')],
  ])) {
    it(`ends the wait when ${name} arrives, and buys nothing`, async (t) => {
      const clock = useVirtualClock(t);
      const fund = startEngine({ cancelShowsAfterMs: Infinity });
      const { engine, book, cancels } = fund;
      restBid(fund);
      engine._test.handleTicker({ price: 50_000, bid: 49_999, ask: 50_001 });
      await clock.advance(1100);
      assert.equal(engine._test.getFlags().entryInProgress, true, 'still waiting for the cancel');
      const interrupted = interrupt(engine);
      await clock.advance(600);
      assert.equal(engine._test.getFlags().entryInProgress, false, 'the entry lock is free again');
      if (name !== 'a stop') assert.equal(cancels.length, 2, 'its own sweep has asked for the cancel');
      assert.equal(engine._test.getFlashCancelSweep(), null);
      await clock.run(interrupted);
      await clock.advance(5000);
      assert.deepEqual(minimumBuys(book), []);
    });
  }
});

describe('a minimum buy that fills in part', () => {
  it('is cancelled after 10 seconds, and the rest is bought a minute later', async (t) => {
    const clock = useVirtualClock(t);
    const { engine, position, book, executor } = startEngine({ filledShare: 0.42 });
    await clock.run(engine._test.evaluateEntryTrigger());
    assert.equal(book[0].status, 'OPEN');
    await clock.advance(11_000);
    await clock.run(engine._test.reconcileThenEnsureTp());
    assert.equal(book[0].status, 'CANCELLED');
    assert.equal(executor.getPendingCounts().entries, 0);
    assert.ok(Math.abs(engine.getStatus().entryGate.minimumBuy.shortfallUsdc - 58) < 0.02);
    await clock.advance(MINUTE);
    await clock.run(engine._test.evaluateEntryTrigger());
    const buys = book.filter((o) => o.side === 'BUY');
    assert.equal(buys.length, 2);
    assert.ok(Math.abs(buys[1].size * buys[1].price - 58) < 0.02, 'only the rest');
    const held = position.celestialBodies.reduce((total, b) => total + b.assetQty, 0);
    assert.ok(Math.abs(held - buys[0].filledSize) < 1e-7, 'the first part is held once');
  });
});

describe('a minimum buy on a paper fund', () => {
  it('buys three times in 16 minutes at a 5-minute interval, always at the ask', async (t) => {
    const clock = useVirtualClock(t, { stepMs: 1000 });
    const engine = createRegimeEngine('coinbase', 'MINBPAPER-USD', { dryRun: true, productId: 'BTC-USD' }, {});
    engine._test.setAdapter(createBookAdapter([]));
    assert.equal((await clock.run(engine.start())).success, true);
    try {
      Object.assign(engine._getConfig(), {
        entryMode: 'reactive', ladderAutoSwitch: false, macroEnabled: false, maxUsdcDeployed: 1000, depositedCapital: 1000, baseSizeUsdc: 50,
        maxAssetExposure: 0, maxCycleBuys: 100, minIntervalMs: 0, maxIntervalMs: MINUTE, minBuyEnabled: true, minBuyUsdc: 100, minBuyIntervalMs: 5 * MINUTE,
      });
      Object.assign(engine._test.getHealth(), { mode: 'ACTIVE', reason: null });
      const executor = engine._test.getOrderExecutor();
      let bidRested = false;
      for (let elapsed = 0; elapsed <= 16 * MINUTE; elapsed += 5000) {
        engine._test.handleTicker({ price: 50_000, bid: 49_999, ask: 50_001 });
        await settle();
        bidRested ||= executor.getPendingCounts().entries > 0;
        await clock.advance(5000);
      }
      const buys = executor.getFilledOrders().filter((/** @type {any} */ o) => o.side === 'buy');
      assert.equal(bidRested, true, 'normal bids were resting in between');
      assert.deepEqual(buys.map((/** @type {any} */ o) => o.fillPrice), [50_001, 50_001, 50_001]);
      assert.ok(Math.abs(engine._getPositionState().totalCostBasis - 300) < 1);
    } finally {
      await clock.run(engine.stop()); // its intervals would keep a failed run alive
      engine._test.clearTimers();
    }
  });
});
