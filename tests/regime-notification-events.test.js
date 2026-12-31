// @ts-check
//
// Issue #1030: the Notifications page advertises SAFE Mode Activated, Active
// Mode Restored, Cap Reached, Cycle Reset, Spread Pause and Hourly Summary,
// but no production path published those event types. These tests drive the
// REAL engine transitions (health monitor, tail-event monitor, risk caps,
// cycle turnover, metrics tick) and assert each reaches the trade bus once
// per transition with the fund's pair — and that the notifier applies its
// event toggles and quiet-hour/critical-bypass rules to them.
//
// Offline: dry-run engine, mock adapter, stubbed fetch. Disk: a disposable
// data root, and the notifier config is served from a stub (no config writes).
const { describe, it, after, mock } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-regime-notification-events-test');

// Notifier config comes from this stub, installed BEFORE notifier.js
// destructures getNotificationConfig at load.
const configUtils = require('../src/config/config-utils');
let notificationConfig = null;
const originalGetNotificationConfig = configUtils.getNotificationConfig;
configUtils.getNotificationConfig = () => notificationConfig || originalGetNotificationConfig();

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { tradeEvents } = require('../src/trade-events');
const { createNotifier } = require('../src/gateway/notifier');

const NOTIFICATION_TYPES = new Set([
  'safe_mode', 'active_mode', 'cap_reached', 'cycle_reset', 'spread_pause', 'regime_hourly',
  'api_key_denied', 'flash_move', 'regime_change', 'tp_adjusted', 'size_adjusted', 'fund_draining', 'fund_reactivated', 'fund_closed',
  'drawdown_pause', 'drawdown_resumed',
]);

let pairSeq = 0;
const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  configUtils.getNotificationConfig = originalGetNotificationConfig;
  isolatedData.cleanup();
});

const makeEngine = (callbacks = {}) => {
  const pair = `__test1030${String.fromCharCode(97 + pairSeq++)}__`;
  const eng = createRegimeEngine('coinbase', pair, { dryRun: true, productId: 'BTC-USDC' }, callbacks);
  engines.push(eng);
  const config = eng._getConfig();
  config.maxUsdcDeployed = 1000;
  config.maxAssetExposure = 0;
  config.maxCycleBuys = 100;
  config.cycleResetHours = 0;
  config.minIntervalMs = 0;
  config.maxIntervalMs = 0; // timer trigger always fires
  config.entryMode = 'reactive';
  config.ladderAutoSwitch = false;
  eng._test.setRunning(true);
  eng._test.setAdapter({
    getCandles: async () => { throw new Error('offline (test)'); },
    getAccountBalance: async () => ({ available: 1_000_000 }),
    getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
    getOrderFills: async () => [],
    getPositions: async () => [],
  });
  const m = eng._getMarketState();
  m.lastPrice = 100;
  m.bid = 99.99;
  m.ask = 100.01;
  return { eng, pair, config };
};

/** Capture this fund's notification-type events from the process trade bus. */
const captureEvents = (t, pair) => {
  const events = [];
  const listener = (event) => {
    if (NOTIFICATION_TYPES.has(event.type) && event.data?.pair === pair) events.push(event);
  };
  tradeEvents.on('trade', listener);
  t.after(() => tradeEvents.removeListener('trade', listener));
  return events;
};

const ofType = (events, type) => events.filter(e => e.type === type);

/** Entry evaluation with health forced ACTIVE (no websocket in the test). */
const evaluateEntry = async (eng) => {
  const health = eng._test.getHealth();
  health.mode = 'ACTIVE';
  health.reason = null;
  await eng._test.evaluateEntryTrigger();
};


describe('regime engine publishes advertised notification events (issue #1030)', () => {
  it('still publishes a micro-regime transition on the trade bus', (t) => {
    const { eng, pair } = makeEngine();
    const changes = [];
    const listener = (event) => { if (event.type === 'regime_change' && event.data?.pair === pair) changes.push(event); };
    tradeEvents.on('trade', listener);
    t.after(() => tradeEvents.off('trade', listener));

    eng._test.forceRegimeMode('TREND', 'test transition');

    assert.equal(changes.length, 1);
    assert.equal(changes[0].exchange, 'coinbase');
    assert.deepEqual(changes[0].data, { pair, prevMode: 'HARVEST', newMode: 'TREND', reason: 'forced:test transition' });
  });

  // issue #2619 — these events used to omit data.pair, so on an exchange with
  // several funds the alert did not say which fund it was about.
  it('names the fund on api_key_denied, tp_adjusted, size_adjusted and the fund lifecycle events', async (t) => {
    const { eng, pair } = makeEngine({ onLifecycleClosed: async () => {} });
    const events = captureEvents(t, pair);

    eng._test.healthMonitor.recordAuthDenied('403 forbidden');
    eng._test.handleTpAdjustment({ tpMinPercent: 0.5, tpMaxPercent: 1.5, holdbackRatio: 0.1, reason: 'volatility' });
    eng._test.handleSizeAdjustment({ baseSizeUsdc: 25, maxUsdcDeployed: 1000, reason: 'equity' });
    assert.equal(eng.close('operator test').success, true);
    eng._getPositionState().ladderActive = true;
    eng._getPositionState().cyclesCompleted = 2;
    eng._test.getOrderExecutor().cancelAllLadderOrders = async () => ({ cancelled: 0, partialFills: 0 });
    await eng._test.resetCycleUnserialised();

    for (const type of ['api_key_denied', 'tp_adjusted', 'size_adjusted', 'fund_draining', 'fund_closed']) {
      assert.equal(ofType(events, type).length, 1, `${type} carries this fund's pair`);
    }
  });

  it('says new orders are refused, without IP allowlist advice, for an orders denial', (t) => {
    const { eng, pair } = makeEngine();
    const events = captureEvents(t, pair);

    eng._test.healthMonitor.recordAuthDenied('403 Order entry is disabled', 'orders');

    const [alert] = ofType(events, 'api_key_denied');
    assert.match(alert.message, /refusing new orders.*403 Order entry is disabled/);
    assert.doesNotMatch(alert.message, /allowlist|API key/i);
  });

  it('publishes fund_reactivated with the fund pair when a drain is cancelled', async (t) => {
    const { eng, pair } = makeEngine();
    const events = captureEvents(t, pair);
    eng._getPositionState().totalAsset = 1; // an empty fund would close at the end of the sweep (#3168)
    assert.equal(eng.close('changed mind').success, true);
    await eng._test.getCloseCancelSweep();
    assert.equal(eng.reactivate().success, true);
    const reactivated = ofType(events, 'fund_reactivated');
    assert.equal(reactivated.length, 1);
    assert.equal(reactivated[0].exchange, 'coinbase');
    assert.equal(reactivated[0].data.pair, pair);
  });

  it('publishes SAFE before a stalled cancel resolves, and SAFE/ACTIVE once per transition', async (t) => {
    const healthChanges = [];
    const { eng, pair } = makeEngine({
      onHealthChange: (mode, reason) => healthChanges.push([mode, reason]),
    });
    const events = captureEvents(t, pair);
    const exec = eng._test.getOrderExecutor();
    const cancel = Promise.withResolvers();
    exec.cancelAllEntries = () => cancel.promise;

    eng._test.healthMonitor.enterSafeMode('ws_disconnected');
    // Synchronous: the cancel sweep has not even been allowed to run yet.
    assert.deepEqual(ofType(events, 'safe_mode').map(e => [e.exchange, e.data.reason]), [['coinbase', 'ws_disconnected']]);

    eng._test.healthMonitor.enterSafeMode('ws_disconnected');
    assert.equal(ofType(events, 'safe_mode').length, 1, 'already SAFE: no repeat alert');

    eng._test.healthMonitor.exitSafeMode();
    eng._test.healthMonitor.exitSafeMode();
    assert.equal(ofType(events, 'active_mode').length, 1, 'one ACTIVE alert per real recovery');
    assert.deepEqual(healthChanges, [['SAFE', 'ws_disconnected'], ['ACTIVE', null]],
      'realtime health transitions stay in order while cancellation stalls');
    cancel.resolve({ cancelled: 0 });
  });

  it('still publishes SAFE when the cancel sweep rejects, without an unhandled rejection', async (t) => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.removeListener('unhandledRejection', onUnhandled));

    const healthChanges = [];
    const pair = `__test1030${String.fromCharCode(97 + pairSeq++)}__`;
    const eng = createRegimeEngine('coinbase', pair, { dryRun: true, productId: 'BTC-USDC' }, {
      onHealthChange: (mode) => healthChanges.push(mode),
    });
    engines.push(eng);
    const events = captureEvents(t, pair);
    eng._test.getOrderExecutor().cancelAllEntries = async () => { throw new Error('exchange 503'); };

    eng._test.healthMonitor.enterSafeMode('rest_errors');
    assert.equal(ofType(events, 'safe_mode').length, 1);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(healthChanges, ['SAFE'], 'the dashboard health callback still fires');
    assert.deepEqual(unhandled, []);
  });

  it('publishes spread_pause once per pause, not once per breaching ticker', async (t) => {
    const { eng, pair, config } = makeEngine();
    const events = captureEvents(t, pair);
    config.maxSpreadBps = 10;
    const wide = { price: 100, bid: 99, ask: 101 }; // 200 bps
    eng._test.handleTicker(wide);
    eng._test.handleTicker(wide);
    eng._test.handleTicker(wide);
    const spread = ofType(events, 'spread_pause');
    assert.equal(spread.length, 1);
    assert.equal(spread[0].data.threshold, 10);
    assert.ok(spread[0].data.spreadBps > 10);
  });

  it('publishes cap_reached once per cap episode and again after the cap clears', async (t) => {
    const { eng, pair, config } = makeEngine();
    const events = captureEvents(t, pair);
    const pos = eng._getPositionState();
    config.maxCycleBuys = 2;

    pos.cycleBuys = 2;
    await evaluateEntry(eng);
    await evaluateEntry(eng);
    await evaluateEntry(eng);
    let caps = ofType(events, 'cap_reached');
    assert.equal(caps.length, 1, 'repeated blocked checks do not flood');
    assert.deepEqual([caps[0].data.capType, caps[0].data.current, caps[0].data.limit], ['Cycle buys', 2, 2]);

    // Leave the cap: an allowed entry check clears the episode.
    pos.cycleBuys = 0;
    await evaluateEntry(eng);
    const exec = eng._test.getOrderExecutor();
    await exec.cancelAllEntries();
    pos.pendingEntryOrders = [];

    pos.cycleBuys = 2;
    await evaluateEntry(eng);
    caps = ofType(events, 'cap_reached');
    assert.equal(caps.length, 2, 're-entering the cap alerts again');
  });

  it('publishes cycle_reset once for a committed turnover and never for a stale queued reset', async (t) => {
    const { eng, pair } = makeEngine();
    const events = captureEvents(t, pair);
    /** @type {PromiseWithResolvers<void>[]} */
    const sweeps = [Promise.withResolvers(), Promise.withResolvers()];
    let n = 0;
    const exec = eng._test.getOrderExecutor();
    exec.cancelAllLadderOrders = async () => {
      await sweeps[n++].promise;
      return { cancelled: 0, partialFills: 0 };
    };
    const pos = eng._getPositionState();
    pos.ladderActive = true;
    pos.cyclesCompleted = 4;

    // Two resets that both timed out on the ladder lock: only one turns over.
    const a = eng._test.resetCycleUnserialised();
    const b = eng._test.resetCycleUnserialised();
    sweeps[0].resolve();
    assert.equal((await a).turnedOver, true);
    sweeps[1].resolve();
    assert.equal((await b).turnedOver, false);

    const resets = ofType(events, 'cycle_reset');
    assert.equal(resets.length, 1);
    assert.equal(resets[0].data.cyclesCompleted, 4);
    assert.equal(resets[0].data.resetKind, 'close');
    assert.equal(resets[0].data.cycleId, pos.activeCycleId);
  });

  it('publishes regime_hourly at most once per hour of metrics ticks', async (t) => {
    const { eng, pair } = makeEngine();
    const events = captureEvents(t, pair);
    const realNow = Date.now();
    let now = realNow;
    mock.method(Date, 'now', () => now);
    const logs = [];
    mock.method(console, 'log', message => logs.push(String(message)));
    t.after(() => mock.restoreAll());

    await eng._test.updateMetrics();
    assert.equal(ofType(events, 'regime_hourly').length, 0, 'no summary before the first hour elapses');
    now = realNow + 60 * 60 * 1000;
    await eng._test.updateMetrics();
    now += 60 * 1000;
    await eng._test.updateMetrics();
    const hourly = ofType(events, 'regime_hourly');
    assert.equal(hourly.length, 1);
    assert.equal(typeof hourly[0].data.regime, 'string');
    assert.equal(logs.filter(line => line.includes('Hour:')).length, 1, 'summary log shares the hourly event gate');
    now += 60 * 60 * 1000;
    await eng._test.updateMetrics();
    assert.equal(logs.filter(line => line.includes('Hour:')).length, 2);
  });
});

/** Stub Telegram, and run producer code under a notifier with the given settings. */
const startTelegramCapture = (t) => {
  const telegram = [];
  mock.method(global, 'fetch', async (url, options) => {
    telegram.push(JSON.parse(options.body).text);
    return { ok: true, json: async () => ({ ok: true }) };
  });
  t.after(() => mock.restoreAll());

  const notify = async (events, quietAllDay, run) => {
    notificationConfig = {
      ...originalGetNotificationConfig(),
      enabled: true,
      telegram: { botToken: 'FAKE:TEST-TOKEN', chatId: 'test-chat' },
      events: { ...originalGetNotificationConfig().events, ...events },
      rateLimitMs: 60000,
      quietHours: { enabled: quietAllDay, start: 0, end: 24 },
    };
    const notifier = createNotifier();
    notifier.start();
    try {
      run();
      await notifier.flush();
    } finally {
      await notifier.stop();
      notificationConfig = null;
    }
  };
  return { telegram, notify };
};

describe('notifier delivers the real producer events (issue #1030)', () => {
  it('applies event toggles and quiet-hour critical bypass to engine transitions', async (t) => {
    const { eng, pair } = makeEngine();
    eng._test.getOrderExecutor().cancelAllEntries = async () => ({ cancelled: 0 });
    const { telegram, notify } = startTelegramCapture(t);

    // Explicit opt-out wins even for a critical event.
    await notify({ safe_mode: false }, false, () => eng._test.healthMonitor.enterSafeMode('ws_disconnected'));
    assert.equal(telegram.length, 0, 'safe_mode opt-out suppresses delivery');
    eng._test.healthMonitor.exitSafeMode();

    // Quiet hours: critical SAFE bypasses, informational ACTIVE is held back.
    await notify({}, true, () => {
      eng._test.healthMonitor.enterSafeMode('ws_disconnected');
      eng._test.healthMonitor.exitSafeMode();
    });
    assert.equal(telegram.length, 1);
    assert.match(telegram[0], /SAFE mode: ws\\_disconnected/);
    assert.ok(telegram[0].includes(pair.replace(/_/g, '\\_')), 'alert names the fund pair');
    assert.doesNotMatch(telegram[0], /ACTIVE/);

    // Outside quiet hours the held recovery arrives as a digest (#3093) and new
    // events are delivered.
    await notify({}, false, () => {
      eng._test.healthMonitor.enterSafeMode('ws_disconnected');
      eng._test.healthMonitor.exitSafeMode();
    });
    assert.equal(telegram.length, 3);
    const later = telegram.slice(1);
    assert.ok(later.some(text => /Quiet hours digest[\s\S]*Returned to ACTIVE mode/.test(text)), 'digest');
    assert.ok(later.some(text => /SAFE mode[\s\S]*Returned to ACTIVE mode/.test(text)), 'live events');
  });
});

// Issue #3734 — a drawdown pause stops every new buy, and nothing said so.
describe('regime engine announces drawdown pauses (issue #3734)', () => {
  const HOUR = 60 * 60 * 1000;

  /**
   * One open body (5 asset, cost 500) against 1000 deposited, so fund equity is
   * 500 + 5 x price: 1000 at $100, 750 (25% down) at $50.
   */
  const makePausable = (t, { resetHours = 72, capital = 1000 } = {}) => {
    const { eng, pair, config } = makeEngine();
    config.maxDrawdownPercent = 20;
    config.drawdownResetHours = resetHours;
    config.depositedCapital = capital;
    const pos = eng._getPositionState();
    pos.celestialBodies = [{ id: 'body-seed', tier: 'ASTEROID', assetQty: 5, costBasis: 500, avgPrice: 100, buyOrders: [], sourceOrderIds: [] }];
    pos.totalAsset = 5;
    pos.totalCostBasis = 500;
    const tickAt = (price) => {
      eng._getMarketState().lastPrice = price;
      return eng._test.refreshDrawdownGuard();
    };
    return { eng, pair, config, pos, tickAt, events: captureEvents(t, pair) };
  };

  const mockClock = (t) => {
    const clock = { now: Date.now() };
    mock.method(Date, 'now', () => clock.now);
    t.after(() => mock.restoreAll());
    return clock;
  };

  const types = (events) => events.map(e => e.type);

  it('sends one drawdown_pause per pause, after the pause is in persisted state', (t) => {
    const { eng, pair, pos, tickAt, events } = makePausable(t);
    const persistedAtEmit = [];
    const listener = (event) => {
      if (event.type === 'drawdown_pause' && event.data?.pair === pair) persistedAtEmit.push(pos.drawdownGuard?.isDrawdownPaused);
    };
    tradeEvents.on('trade', listener);
    t.after(() => tradeEvents.removeListener('trade', listener));

    tickAt(100);
    assert.deepEqual(types(events), []);
    tickAt(50);
    tickAt(50);
    tickAt(40);

    assert.deepEqual(types(events), ['drawdown_pause']);
    assert.deepEqual(persistedAtEmit, [true]);
    const [{ exchange, message, data }] = events;
    assert.equal(exchange, 'coinbase');
    assert.equal(data.pair, pair);
    assert.match(message, /25\.0%.*20% limit/);
    assert.match(message, /New buys are paused; take-profits stay in place/);
    assert.match(message, /falls below 10%, after 72h, or when you press Resume/);
    assert.equal(eng.getStatus().risk.isDrawdownPaused, true);
  });

  it('promises no timed resume when the timed reset is off', (t) => {
    const { tickAt, events } = makePausable(t, { resetHours: 0 });
    tickAt(100);
    tickAt(50);
    assert.deepEqual(types(events), ['drawdown_pause']);
    assert.match(events[0].message, /falls below 10% or when you press Resume/);
    assert.doesNotMatch(events[0].message, /after \d+h|timer/);
  });

  it('sends one drawdown_pause without a timed resume for depleted equity', (t) => {
    const clock = mockClock(t);
    const { tickAt, events } = makePausable(t, { capital: 400 });
    tickAt(100);
    tickAt(10); // equity 400 - 500 + 50 < 0
    clock.now += 100 * HOUR;
    tickAt(10);
    tickAt(21); // barely positive again: still paused, no timer
    assert.deepEqual(types(events), ['drawdown_pause']);
    assert.match(events[0].message, /equity is depleted \(drawdown 100\.0%, limit 20%\)/);
    assert.match(events[0].message, /does not resume on a timer/);
    assert.doesNotMatch(events[0].message, /after \d+h/);
  });

  it('keeps a pause that deepens into depleted equity as one pause', (t) => {
    const { tickAt, events } = makePausable(t, { capital: 400 });
    tickAt(100);
    tickAt(80);
    tickAt(10);
    tickAt(10);
    assert.deepEqual(types(events), ['drawdown_pause']);
  });

  it('sends one drawdown_resumed when the drawdown recovers, and alerts the next pause', (t) => {
    const { pair, tickAt, events } = makePausable(t);
    tickAt(100);
    tickAt(50);
    tickAt(70); // 15% down: still above half the limit
    assert.deepEqual(types(events), ['drawdown_pause']);
    tickAt(90); // 5% down
    tickAt(90);
    assert.deepEqual(types(events), ['drawdown_pause', 'drawdown_resumed']);
    assert.equal(events[1].data.pair, pair);
    assert.equal(events[1].data.reason, 'recovered');
    assert.match(events[1].message, /recovered to 5\.0% \(limit 20%\)/);
    tickAt(50);
    assert.deepEqual(types(events), ['drawdown_pause', 'drawdown_resumed', 'drawdown_pause']);
  });

  it('sends one drawdown_resumed when the timed reset re-bases the peak', (t) => {
    const clock = mockClock(t);
    const { tickAt, events } = makePausable(t);
    tickAt(100);
    tickAt(50);
    clock.now += 72 * HOUR;
    tickAt(50);
    tickAt(50);
    assert.deepEqual(types(events), ['drawdown_pause', 'drawdown_resumed']);
    assert.equal(events[1].data.reason, 'timed_reset');
    assert.match(events[1].message, /72h timed reset.*peak.*0\.0% of a 20% limit/);
  });

  it('sends nothing when an engine restarts into a pause, and still reports how it ends', (t) => {
    const first = makePausable(t);
    first.tickAt(100);
    first.tickAt(50);
    const saved = JSON.parse(JSON.stringify(first.pos.drawdownGuard));

    const restarted = makePausable(t);
    restarted.pos.drawdownGuard = saved;
    restarted.tickAt(50);
    restarted.tickAt(50);
    assert.deepEqual(types(restarted.events), []);
    restarted.tickAt(100);
    assert.deepEqual(types(restarted.events), ['drawdown_resumed']);
  });

  it('sends no drawdown_resumed for the operator Resume button', (t) => {
    const { eng, tickAt, events } = makePausable(t);
    tickAt(100);
    tickAt(50);
    assert.equal(eng.forceResumeDrawdown().success, true);
    tickAt(50);
    tickAt(100);
    assert.deepEqual(types(events), ['drawdown_pause']);
  });

  it('has a switch for both, delivering the pause and holding the resume in quiet hours', async (t) => {
    const { notificationEventGroups } = require('../shared/notification-events.mjs');
    const groupOf = (key) => notificationEventGroups().find(g => g.events.some(e => e.key === key))?.group;
    assert.equal(groupOf('drawdown_pause'), 'Critical');
    assert.equal(groupOf('drawdown_resumed'), 'Informational');

    const { pair, tickAt } = makePausable(t);
    const { telegram, notify } = startTelegramCapture(t);
    tickAt(100);
    await notify({}, true, () => {
      tickAt(50);
      tickAt(100);
    });
    assert.equal(telegram.length, 1);
    assert.match(telegram[0], /Drawdown pause/);
    assert.ok(telegram[0].includes(pair.replace(/_/g, '\\_')), 'alert names the fund pair');
    assert.doesNotMatch(telegram[0], /pause ended/);

    await notify({}, false, () => {});
    assert.equal(telegram.length, 2);
    assert.match(telegram[1], /Quiet hours digest[\s\S]*Drawdown pause ended/);
  });
});
