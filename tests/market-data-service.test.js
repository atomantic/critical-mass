// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { createMarketDataService } = require('../src/engine/market-data-service');
const { createHealthMonitor, instrumentAdapterForHealth, isRateLimitError } = require('../src/engine/health-monitor');
const { calculateRealizedVol, VOL_BASELINE_WINDOW } = require('../src/regime/volatility-utils');

// ---------------------------------------------------------------------------
// Stopped-fund open orders (issue #3060)
// ---------------------------------------------------------------------------
// The service lists the stopped fund's saved orders and drops one the WS feed
// reports filled or cancelled. It writes nothing: the engine books the fill
// from the exchange on its next start.
describe('stopped-fund open orders (issue #3060)', () => {
  const position = {
    celestialBodies: [
      { id: 'body-1', tpOrderId: 'tp-1', tpPrice: 110, assetOnOrder: 0.9, assetQty: 1, createdAt: 1 },
      { id: 'body-2', assetQty: 1 }, // no TP yet
    ],
    pendingEntryOrders: [{ orderId: 'entry-1', price: 95, assetQty: 0.5, sizeUsdc: 47.5, placedAt: 2 }],
    pendingLadderOrders: [{ orderId: 'ladder-1', price: 90, assetQty: 0.5, placedAt: 3 }],
  };

  it('lists every saved order as open', () => {
    const svc = createMarketDataService('coinbase', 'BTC-USD');
    svc._test.trackPersistedOrders(position);

    assert.deepEqual(svc.getOpenOrders(), [
      { orderId: 'tp-1', type: 'body_tp', price: 110, size: 0.9, placedAt: 1, bodyId: 'body-1', status: 'open' },
      { orderId: 'entry-1', type: 'entry', price: 95, size: 0.5, sizeUsdc: 47.5, placedAt: 2, status: 'open' },
      { orderId: 'ladder-1', type: 'ladder_entry', price: 90, size: 0.5, sizeUsdc: undefined, placedAt: 3, status: 'open' },
    ]);
    assert.equal(svc.getOrderStatus('tp-1'), 'open');
    assert.equal(svc.getOrderStatus('unknown'), null);
    assert.deepEqual(svc.getStatus().openOrders.map((o) => o.orderId), ['tp-1', 'entry-1', 'ladder-1']);
  });

  it('drops an order the feed reports filled or cancelled, and keeps it dropped across reloads', () => {
    const svc = createMarketDataService('coinbase', 'BTC-USD');
    svc._test.trackPersistedOrders(position);

    svc._test.onOrderUpdate({ orderId: 'tp-1', status: 'OPEN', filledSize: 0.4 });
    assert.equal(svc.getOrderStatus('tp-1'), 'open', 'a partial fill leaves the order open');
    svc._test.onOrderUpdate({ orderId: 'tp-1', status: 'FILLED', filledSize: 0.9, completionPercentage: 100 });
    svc._test.onOrderUpdate({ orderId: 'entry-1', status: 'CANCELLED', filledSize: 0 });
    svc._test.onOrderUpdate({ orderId: 'not-tracked', status: 'FILLED' });

    assert.equal(svc.getOrderStatus('tp-1'), 'filled');
    assert.equal(svc.getOrderStatus('entry-1'), 'cancelled');
    assert.equal(svc.getOrderStatus('not-tracked'), null);
    assert.deepEqual(svc.getOpenOrders().map((o) => o.orderId), ['ladder-1']);

    // The saved position still names both until the engine restarts.
    svc._test.trackPersistedOrders(position);
    assert.deepEqual(svc.getOpenOrders().map((o) => o.orderId), ['ladder-1']);
  });

  it('forgets an order the saved position no longer names', () => {
    const svc = createMarketDataService('coinbase', 'BTC-USD');
    svc._test.trackPersistedOrders(position);
    svc._test.trackPersistedOrders({ ...position, pendingLadderOrders: [] });
    assert.equal(svc.getOrderStatus('ladder-1'), null);
  });
});

// ---------------------------------------------------------------------------
// updateMetrics + regime classification pipeline (issue #102)
// ---------------------------------------------------------------------------
// Three bugs fixed together:
//  1. adapters return bare Candle[] arrays — the old code read
//     result.value?.candles and never assigned anything, so metrics stayed 0.
//  2. regimeDetector.update() does not exist — the correct call is
//     classify(marketState), which needs a vwap field.
//  3. calculateAllMetrics was passed lastPrice as prevBaseline (poisoning the
//     vol EMA with a ~$100k price) with config omitted, and the code read
//     metrics.vwapDistance — a key calculateAllMetrics never returns.
describe('updateMetrics + regime classification (issue #102)', () => {
  const { createRegimeDetector } = require('../src/regime/regime-detector');

  /**
   * Build a bare Candle[] array the way all three adapters return them
   * (coinbase/gemini/cryptocom): { timestamp, open, high, low, close, volume }.
   * Slight zig-zag around basePrice so ATR / realizedVol are non-zero.
   */
  const makeCandles = (count, intervalSec, basePrice = 100) => {
    const nowMs = Date.now();
    const candles = [];
    for (let i = 0; i < count; i++) {
      const drift = (i % 2 === 0 ? 1 : -1) * 0.5;
      const close = basePrice + drift;
      candles.push({
        timestamp: nowMs - (count - i) * intervalSec * 1000,
        open: basePrice,
        high: close + 0.5,
        low: basePrice - 1,
        close,
        volume: 10,
      });
    }
    return candles;
  };

  const makeCandleAdapter = (candles1m, candles5m) => ({
    getCandles: async (_productId, _start, _end, granularity) =>
      granularity === 'ONE_MINUTE' ? candles1m : candles5m,
  });

  it('populates marketState metrics from bare candle arrays (no .candles wrapper)', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    const ms = svc._test.marketState;
    assert.ok(ms.atr1m > 0, `atr1m must populate from bare arrays, got ${ms.atr1m}`);
    assert.ok(ms.atr5m > 0, `atr5m must populate, got ${ms.atr5m}`);
    assert.ok(ms.realizedVol > 0, `realizedVol must populate, got ${ms.realizedVol}`);
    assert.ok(ms.volBaseline > 0, `volBaseline must populate, got ${ms.volBaseline}`);
    assert.ok(ms.vwap > 0, `vwap must populate, got ${ms.vwap}`);
    assert.ok(ms.momentum && typeof ms.momentum.magnitude === 'number', 'momentum must populate');
  });

  it('derives volBaseline from the 1-minute candles on the vol scale, not from lastPrice (baseline poisoning)', async () => {
    const svc = createMarketDataService('coinbase');
    const candles1m = makeCandles(240, 60);
    /** @type {Array<{start: number, end: number, granularity: string}>} */
    const requests = [];
    const adapter = {
      getCandles: async (_productId, start, end, granularity) => {
        requests.push({ start, end, granularity });
        return granularity === 'ONE_MINUTE' ? [...candles1m] : makeCandles(48, 300);
      },
    };

    // Old bug: lastPrice (~100k) was passed as prevBaseline, so the EMA
    // produced ~0.9 * 100000 and volExpansion collapsed to ~0 forever.
    svc._test.marketState.lastPrice = 100000;

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    const first = svc._test.marketState.volBaseline;
    assert.ok(first > 0 && first < 100, `volBaseline must be on the realizedVol scale, got ${first}`);
    assert.equal(first, calculateRealizedVol([...candles1m], VOL_BASELINE_WINDOW), 'baseline is the 4 h 1-minute realized vol');

    // The baseline's 4 h window is what the 1-minute fetch asks for (#2913).
    const oneMinute = requests.find(r => r.granularity === 'ONE_MINUTE');
    assert.ok(oneMinute, 'updateMetrics must fetch 1-minute candles');
    assert.equal(oneMinute.end - oneMinute.start, VOL_BASELINE_WINDOW * 60);

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.equal(svc._test.marketState.volBaseline, first, 'the same window gives the same baseline');
  });

  it('derives vwapDistance locally as (lastPrice - vwap) / atr1m', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));
    svc._test.marketState.lastPrice = 105;

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    const ms = svc._test.marketState;
    assert.notEqual(ms.vwapDistance, undefined, 'vwapDistance must not be undefined');
    const expected = (ms.lastPrice - ms.vwap) / ms.atr1m;
    assert.ok(Math.abs(ms.vwapDistance - expected) < 1e-12,
      `vwapDistance ${ms.vwapDistance} must equal (lastPrice - vwap)/atr1m = ${expected}`);
  });

  it('does NOT update metrics when the 5m candle fetch fails (would zero vwap and misclassify)', async () => {
    const svc = createMarketDataService('coinbase');
    // First, a healthy run to populate metrics.
    const healthy = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));
    svc._test.marketState.lastPrice = 105;
    await svc._test.updateMetrics(healthy, 'BTC-USDC');
    const goodVwap = svc._test.marketState.vwap;
    const goodAtr5m = svc._test.marketState.atr5m;
    assert.ok(goodVwap > 0 && goodAtr5m > 0, 'precondition: healthy run populated vwap/atr5m');

    // Now a run where only the 5m fetch fails (returns empty). vwap/atr5m derive
    // from candles5m — proceeding would zero them while atr1m stays positive,
    // and the next ticker would classify with vwap=0. The guard must keep the
    // prior metrics instead (issue #102 / codex review).
    const partial = {
      getCandles: async (_p, _s, _e, granularity) =>
        granularity === 'ONE_MINUTE' ? makeCandles(60, 60) : [],
    };
    await svc._test.updateMetrics(partial, 'BTC-USDC');
    assert.equal(svc._test.marketState.vwap, goodVwap, 'vwap must be preserved, not zeroed, on 5m fetch failure');
    assert.equal(svc._test.marketState.atr5m, goodAtr5m, 'atr5m must be preserved on 5m fetch failure');
  });

  it('classifies once per metrics refresh, not per ticker (#3061)', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));
    let classifyCalls = 0;
    svc._test.injectRegimeDetector({
      classify: () => { classifyCalls += 1; return 'HARVEST'; },
      getMode: () => 'HARVEST',
    });

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.equal(classifyCalls, 1, 'one classify per metrics refresh');

    for (let i = 0; i < 50; i++) {
      svc._test.handleTicker({ price: 100 + i * 0.01, bid: 99.9, ask: 100.1 });
    }
    assert.equal(classifyCalls, 1, '50 tickers between refreshes must not classify');

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.equal(classifyCalls, 2, 'the next refresh classifies once more');
  });

  it('updateMetrics classifies via the REAL regime detector without throwing (no .update())', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));

    // Real detector — exposes classify/getMode but NOT update(). The old
    // code called regimeDetector.update(...) which would TypeError inside
    // the ws 'message' listener and crash the process once atr1m > 0.
    svc._test.injectRegimeDetector(createRegimeDetector('coinbase', {
      volExpansionMult: 1.5,
      volContractionMult: 1.0,
      momentumMult: 1.0,
      trendConfirmationPeriods: 3,
      harvestScale: 1.0,
      cautionScale: 0.5,
      trendScale: 0.0,
    }));

    await svc._test.updateMetrics(adapter, 'BTC-USDC');
    assert.ok(svc._test.marketState.atr1m > 0, 'precondition: metrics populated so the classify branch runs');

    assert.doesNotThrow(() => {
      svc._test.handleTicker({ price: 100.5, bid: 100.4, ask: 100.6 });
    });
    assert.ok(['HARVEST', 'CAUTION', 'TREND'].includes(svc._test.regimeState.mode),
      `regimeState.mode must be a valid mode, got ${svc._test.regimeState.mode}`);
  });

  it('updateMetrics passes the full marketState (with vwap) to classify', async () => {
    const svc = createMarketDataService('coinbase');
    const adapter = makeCandleAdapter(makeCandles(60, 60), makeCandles(48, 300));

    let captured = null;
    svc._test.injectRegimeDetector({
      classify: (ms) => { captured = ms; return 'HARVEST'; },
      getMode: () => 'HARVEST',
    });

    svc._test.handleTicker({ price: 101, bid: 100.9, ask: 101.1 });
    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    assert.ok(captured, 'classify must be invoked once atr1m > 0');
    assert.equal(captured.lastPrice, 101, 'classify sees the latest tick price');
    assert.ok(captured.vwap > 0, 'classify input must carry vwap (not vwapDistance-only)');
    assert.ok(captured.volBaseline > 0, 'classify input must carry volBaseline');
  });

  it('skips classification while atr1m is 0 (metrics not yet populated)', () => {
    const svc = createMarketDataService('coinbase');
    let classifyCalls = 0;
    svc._test.injectRegimeDetector({
      classify: () => { classifyCalls += 1; return 'HARVEST'; },
      getMode: () => 'HARVEST',
    });

    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 });

    assert.equal(classifyCalls, 0, 'no classification before metrics populate');
    assert.equal(svc._test.marketState.lastPrice, 100, 'ticker still updates price');
  });
});

// ---------------------------------------------------------------------------
// Candle ordering: consumers must sort oldest-first before metrics (issue #203)
// ---------------------------------------------------------------------------
describe('updateMetrics sorts newest-first adapter candles oldest-first (issue #203)', () => {
  // A strictly RISING series in oldest→newest order. Fed newest-first (the real
  // Coinbase/Gemini order), the un-sorted metrics path read the oldest candle as
  // "current" and inverted momentum to 'down' while price was actually rising.
  const risingOldestFirst = (count, intervalSec, base = 100, step = 1) => {
    const nowMs = Date.now();
    const out = [];
    for (let i = 0; i < count; i++) {
      const close = base + i * step;
      out.push({
        timestamp: nowMs - (count - i) * intervalSec * 1000,
        open: close - step,
        high: close + 0.5,
        low: close - step - 0.5,
        close,
        volume: 10,
      });
    }
    return out;
  };

  it('reports UP momentum for a rising series delivered newest-first', async () => {
    const svc = createMarketDataService('coinbase');
    const oldest1m = risingOldestFirst(60, 60);
    const oldest5m = risingOldestFirst(48, 300);
    // Deliver newest-first, exactly as the Coinbase/Gemini adapters do.
    const newestFirst1m = [...oldest1m].reverse();
    const newestFirst5m = [...oldest5m].reverse();
    const adapter = {
      getCandles: async (_p, _s, _e, granularity) =>
        granularity === 'ONE_MINUTE' ? newestFirst1m : newestFirst5m,
    };

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    assert.equal(
      svc._test.marketState.momentum.direction,
      'up',
      'rising price must read as UP momentum after oldest-first sort',
    );
    assert.ok(svc._test.marketState.momentum.magnitude > 0, 'momentum magnitude must be non-zero');
  });

  it('produces identical metrics whether candles arrive oldest- or newest-first', async () => {
    const oldest1m = risingOldestFirst(60, 60);
    const oldest5m = risingOldestFirst(48, 300);

    const svcOldest = createMarketDataService('coinbase');
    await svcOldest._test.updateMetrics({
      getCandles: async (_p, _s, _e, g) => (g === 'ONE_MINUTE' ? [...oldest1m] : [...oldest5m]),
    }, 'BTC-USDC');

    const svcNewest = createMarketDataService('coinbase');
    await svcNewest._test.updateMetrics({
      getCandles: async (_p, _s, _e, g) => (g === 'ONE_MINUTE' ? [...oldest1m].reverse() : [...oldest5m].reverse()),
    }, 'BTC-USDC');

    assert.equal(svcOldest._test.marketState.momentum.direction, svcNewest._test.marketState.momentum.direction);
    assert.ok(Math.abs(svcOldest._test.marketState.atr1m - svcNewest._test.marketState.atr1m) < 1e-9, 'atr1m order-invariant');
    assert.ok(Math.abs(svcOldest._test.marketState.recentSwing - svcNewest._test.marketState.recentSwing) < 1e-9, 'recentSwing order-invariant');
  });
});

// ---------------------------------------------------------------------------
// volume24h carried from ticker into marketState (issue #202)
// ---------------------------------------------------------------------------
describe('handleTicker carries volume24h into marketState (issue #202)', () => {
  it('initial marketState has a volume24h field defaulting to 0', () => {
    const svc = createMarketDataService('coinbase');
    assert.equal(svc._test.marketState.volume24h, 0);
  });

  it('copies data.volume24h from the ticker into marketState', () => {
    const svc = createMarketDataService('coinbase');
    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1, volume24h: 12345.67 });
    assert.equal(svc._test.marketState.volume24h, 12345.67, 'ticker volume24h must reach marketState');
  });

  it('keeps the prior volume24h when a tick omits it', () => {
    const svc = createMarketDataService('coinbase');
    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1, volume24h: 500 });
    svc._test.handleTicker({ price: 101, bid: 100.9, ask: 101.1 }); // no volume24h
    assert.equal(svc._test.marketState.volume24h, 500, 'missing volume24h must not zero the prior value');
  });
});

describe('stopped-fund status stream with an unreadable regime-state.json', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const fundPaths = require('../src/config/fund-paths');
  const regimeStateStore = require('../src/regime/regime-state-store');
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
  /** @type {string|null} */
  let tmpDir = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mds-corrupt-state-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(/** @type {string} */ (tmpDir), exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  it('pauses the status stream instead of throwing out of the ticker handler, and resumes once the file loads', (t) => {
    const stateFile = regimeStateStore.getRegimeStateFile('coinbase', 'BTC-USD');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{ not valid json');
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);

    const svc = createMarketDataService('coinbase', 'BTC-USD');
    const emitted = [];
    svc.setOnStatusUpdate((status) => emitted.push(status));

    // A throw here escapes the WebSocket message listener and exits the engine.
    assert.doesNotThrow(() => svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 }));
    assert.equal(emitted.length, 0);

    fs.rmSync(stateFile);
    now += 2000;
    svc._test.handleTicker({ price: 101, bid: 100.9, ask: 101.1 });
    assert.equal(emitted.length, 1, 'the stream resumes once the state file loads again');
  });

  it('uses loadFundRegimeStateReadOnly, passes regimeState into buildStoppedRegimeStatus, and avoids uncached loadFundRegimeState across repeated 10s intervals', (t) => {
    const stateFile = regimeStateStore.getRegimeStateFile('coinbase', 'BTC-USD');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const position = {
      ...regimeStateStore.createInitialRegimePositionState(),
      celestialBodies: [{ id: 'b1', tier: 'MOON', tpOrderId: 'tp-ro-1', assetQty: 0.01, costBasis: 100, avgPrice: 10000, tpPrice: 10500 }],
      totalAsset: 0.01,
      totalCostBasis: 100,
    };
    fs.writeFileSync(stateFile, JSON.stringify({ position, regime: { mode: 'HARVEST', since: 100 } }, null, 2));
    regimeStateStore.evictFundRegimeStateReadOnly('coinbase', 'BTC-USD');

    const MDS_PATH = require.resolve('../src/engine/market-data-service');
    const RSS_PATH = require.resolve('../src/regime/regime-state-store');
    const RS_PATH = require.resolve('../src/regime/regime-status');
    const saved = {
      mds: require.cache[MDS_PATH],
      rss: require.cache[RSS_PATH],
      rs: require.cache[RS_PATH],
    };

    const realStore = require('../src/regime/regime-state-store');
    const realStatus = require('../src/regime/regime-status');
    let uncachedCalls = 0;
    let readOnlyCalls = 0;
    /** @type {Array<any>} */
    const buildStatusOptions = [];

    t.after(() => {
      if (saved.mds) require.cache[MDS_PATH] = saved.mds;
      else delete require.cache[MDS_PATH];
      if (saved.rss) require.cache[RSS_PATH] = saved.rss;
      else delete require.cache[RSS_PATH];
      if (saved.rs) require.cache[RS_PATH] = saved.rs;
      else delete require.cache[RS_PATH];
      regimeStateStore.evictFundRegimeStateReadOnly('coinbase', 'BTC-USD');
    });

    require.cache[RSS_PATH] = /** @type {any} */ ({
      id: RSS_PATH,
      filename: RSS_PATH,
      loaded: true,
      exports: {
        ...realStore,
        loadFundRegimeState: (/** @type {string} */ ex, /** @type {string} */ p) => {
          uncachedCalls += 1;
          return realStore.loadFundRegimeState(ex, p);
        },
        loadFundRegimeStateReadOnly: (/** @type {string} */ ex, /** @type {string} */ p) => {
          readOnlyCalls += 1;
          return realStore.loadFundRegimeStateReadOnly(ex, p);
        },
      },
    });
    require.cache[RS_PATH] = /** @type {any} */ ({
      id: RS_PATH,
      filename: RS_PATH,
      loaded: true,
      exports: {
        ...realStatus,
        buildStoppedRegimeStatus: (/** @type {string} */ ex, /** @type {string} */ p, /** @type {any} */ opts) => {
          buildStatusOptions.push(opts);
          return realStatus.buildStoppedRegimeStatus(ex, p, opts);
        },
      },
    });
    delete require.cache[MDS_PATH];
    const isolatedMds = require('../src/engine/market-data-service');

    let now = 2_000_000;
    t.mock.method(Date, 'now', () => now);
    const readSpy = t.mock.method(fs, 'readFileSync');

    const svc = isolatedMds.createMarketDataService('coinbase', 'BTC-USD');
    const emitted = [];
    svc.setOnStatusUpdate((/** @type {any} */ status) => emitted.push(status));

    // Tick 1 (initial load): 1 read-only lookup, 1 disk read, seeds tracked orders, passes regimeState.
    svc._test.handleTicker({ price: 10000, bid: 9999, ask: 10001 });
    assert.equal(emitted.length, 1);
    assert.equal(uncachedCalls, 0);
    assert.equal(readOnlyCalls, 1);
    assert.ok(buildStatusOptions[0].regimeState, 'emitStatus must pass loadedState as regimeState');
    assert.deepEqual(svc.getOpenOrders().map((/** @type {any} */ o) => o.orderId), ['tp-ro-1']);
    const initialStateReads = readSpy.mock.calls.filter((c) => String(c.arguments[0]) === stateFile).length;
    assert.equal(initialStateReads, 1);

    // Tick 2 (2s later, within 10s TTL): hits read-only cache, 0 disk reads.
    readSpy.mock.resetCalls();
    now += 2_000;
    svc._test.handleTicker({ price: 10010, bid: 10009, ask: 10011 });
    assert.equal(emitted.length, 2);
    assert.equal(uncachedCalls, 0);
    assert.equal(readOnlyCalls, 2);
    assert.ok(buildStatusOptions[1].regimeState);
    assert.equal(readSpy.mock.calls.filter((c) => String(c.arguments[0]) === stateFile).length, 0);

    // Ticks 3 and 4 (across repeated 10s intervals): still zero uncached loadFundRegimeState calls,
    // and each tick passes regimeState so buildStoppedRegimeStatus never double-reads.
    now += 11_000;
    svc._test.handleTicker({ price: 10020, bid: 10019, ask: 10021 });
    now += 11_000;
    svc._test.handleTicker({ price: 10030, bid: 10029, ask: 10031 });
    assert.equal(emitted.length, 4);
    assert.equal(uncachedCalls, 0, 'emitStatus must never call uncached loadFundRegimeState');
    assert.equal(readOnlyCalls, 4, 'emitStatus calls loadFundRegimeStateReadOnly once per throttled tick');
    assert.ok(buildStatusOptions[2].regimeState && buildStatusOptions[3].regimeState);
  });
});

// ---------------------------------------------------------------------------
// Dry-run funds never read the live regime-state.json (issue #3631)
// ---------------------------------------------------------------------------
// A stopped dry-run fund's status comes from dry-run-state.json, so start() and
// the 1 Hz status tick must not open the live regime-state.json. A corrupt live
// file must not pause a dry-run status stream.
describe('stopped dry-run fund status ignores the live regime-state.json (issue #3631)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const fundPaths = require('../src/config/fund-paths');
  const configUtils = require('../src/config/config-utils');
  const dryRunState = require('../src/engine/dry-run-state');
  const regimeStateStore = require('../src/regime/regime-state-store');
  const MDS_PATH = require.resolve('../src/engine/market-data-service');
  const STUBBED = {
    adapters: require.resolve('../src/adapters'),
    wsFeed: require.resolve('../src/websocket-feed'),
    regimeStateStore: require.resolve('../src/regime/regime-state-store'),
    health: require.resolve('../src/engine/health-monitor'),
  };
  const EXCHANGE = 'coinbase';
  const PAIR = 'BTC-USD';
  const TP = 'tp-3631';
  const originalDir = fundPaths.getExchangeDataDir;
  const originalIsDryRunFund = configUtils.isDryRunFund;

  /** @type {Record<string, any>} */
  let savedCache;
  /** @type {any} */
  let mds;
  /** @type {boolean} */
  let fundDryRun;
  /** @type {number} */
  let liveReads;
  /** @type {string} */
  let root;
  /** @type {string} */
  let liveStateFile;

  const liveStateWithTp = () => JSON.stringify({
    position: {
      ...regimeStateStore.createInitialRegimePositionState(),
      celestialBodies: [{ id: 'body-1', tier: 'MOON', tpOrderId: TP, tpPrice: 110, assetOnOrder: 0.9, assetQty: 1, costBasis: 100, avgPrice: 100 }],
    },
    regime: regimeStateStore.createInitialRegimeState(),
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mds-3631-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(root, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    liveStateFile = regimeStateStore.getRegimeStateFile(EXCHANGE, PAIR);
    fundDryRun = true;
    liveReads = 0;

    savedCache = {};
    for (const p of [...Object.values(STUBBED), MDS_PATH]) savedCache[p] = require.cache[p];
    const adapter = {
      loadCredentials: () => ({ apiKey: 'k', apiSecret: 's' }),
      getCandles: async () => [],
    };
    const realAdapters = require('../src/adapters');
    const realHealth = require('../src/engine/health-monitor');
    /** @param {string} p @param {any} exports */
    const stub = (p, exports) => { require.cache[p] = /** @type {any} */ ({ id: p, filename: p, loaded: true, exports }); };
    stub(STUBBED.adapters, { ...realAdapters, isSupported: () => true, getAdapter: () => adapter });
    stub(STUBBED.health, { ...realHealth, instrumentAdapterForHealth: (/** @type {any} */ a) => a });
    stub(STUBBED.wsFeed, { createWebSocketFeed: () => ({ connect: () => {}, disconnect: () => {} }) });
    stub(STUBBED.regimeStateStore, { ...regimeStateStore, loadFundRegimeStateReadOnly: (/** @type {string} */ ex, /** @type {string} */ p) => {
      liveReads += 1;
      return regimeStateStore.loadFundRegimeStateReadOnly(ex, p);
    } });
    // market-data-service destructures isDryRunFund at load, so the fake is in
    // place before the fresh require.
    configUtils.isDryRunFund = () => fundDryRun;
    delete require.cache[MDS_PATH];
    mds = require('../src/engine/market-data-service');
  });

  afterEach(() => {
    mds.stopAllMarketDataServices();
    configUtils.isDryRunFund = originalIsDryRunFund;
    for (const [p, entry] of Object.entries(savedCache)) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
    fundPaths.getExchangeDataDir = originalDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const saveDryRunState = () => dryRunState.forceSave(EXCHANGE, {
    isDryRun: true,
    executor: /** @type {any} */ ({ pendingOrders: [] }),
    position: { ...regimeStateStore.createInitialRegimePositionState(), totalAsset: 0.5 },
  }, PAIR);

  it('start() does not read regime-state.json for a stopped dry-run fund, even when the file is corrupt', async (t) => {
    fs.mkdirSync(path.dirname(liveStateFile), { recursive: true });
    fs.writeFileSync(liveStateFile, '{ not valid json');
    const svc = mds.createMarketDataService(EXCHANGE, PAIR);
    // start() arms a metrics interval; stop it so the test process can exit.
    t.after(() => svc.stop());

    assert.deepEqual(await svc.start(), { success: true });
    assert.equal(liveReads, 0);
  });

  it('the 1 Hz status stream reads no live regime state for a dry-run fund and keeps emitting beside a corrupt regime-state.json', (t) => {
    saveDryRunState();
    fs.mkdirSync(path.dirname(liveStateFile), { recursive: true });
    fs.writeFileSync(liveStateFile, '{ not valid json');
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const svc = mds.createMarketDataService(EXCHANGE, PAIR);
    const emitted = [];
    svc.setOnStatusUpdate((/** @type {any} */ status) => emitted.push(status));

    assert.doesNotThrow(() => svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 }));
    now += 2000;
    svc._test.handleTicker({ price: 101, bid: 100.9, ask: 101.1 });

    assert.equal(emitted.length, 2, 'the dry-run status keeps flowing');
    assert.equal(emitted[1].isDryRun, true);
    assert.equal(liveReads, 0);
  });

  it('a live fund still reads and tracks its persisted orders on start and on the status tick', (t) => {
    fundDryRun = false;
    fs.mkdirSync(path.dirname(liveStateFile), { recursive: true });
    fs.writeFileSync(liveStateFile, liveStateWithTp());
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const svc = mds.createMarketDataService(EXCHANGE, PAIR);
    const emitted = [];
    svc.setOnStatusUpdate((/** @type {any} */ status) => emitted.push(status));

    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 });
    assert.equal(emitted.length, 1);
    assert.ok(liveReads >= 1);
    assert.deepEqual(svc.getOpenOrders().map((/** @type {any} */ o) => o.orderId), [TP]);
  });

  it('switching live to dry-run drops the tracked live orders, and switching back reloads them on the next tick', (t) => {
    fundDryRun = false;
    fs.mkdirSync(path.dirname(liveStateFile), { recursive: true });
    fs.writeFileSync(liveStateFile, liveStateWithTp());
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const svc = mds.createMarketDataService(EXCHANGE, PAIR);
    svc.setOnStatusUpdate(() => {});
    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 });
    assert.deepEqual(svc.getOpenOrders().map((/** @type {any} */ o) => o.orderId), [TP]);

    fundDryRun = true;
    now += 2000;
    liveReads = 0;
    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 });
    assert.deepEqual(svc.getOpenOrders(), [], 'a dry-run fund shows no live tracked orders');
    assert.equal(liveReads, 0);

    fundDryRun = false;
    now += 1000;
    svc._test.handleTicker({ price: 100, bid: 99.9, ask: 100.1 });
    assert.deepEqual(svc.getOpenOrders().map((/** @type {any} */ o) => o.orderId), [TP],
      'the next live tick reloads the orders without waiting out the 10s cache');
  });
});

// ---------------------------------------------------------------------------
// Health-monitor instrumentation (issue #228 — follow-up to #211/#225, which
// wired recordRestError/recordRateLimit/recordRestLatency into regime-engine.js
// but left market-data-service.js uninstrumented).
// ---------------------------------------------------------------------------

/** Fake health monitor that just records what was called, for unit tests. */
const makeHealthSpy = () => {
  const calls = { latency: [], error: 0, rateLimit: 0, authDenied: 0, authCleared: 0 };
  return {
    calls,
    recordRestLatency: (ms) => calls.latency.push(ms),
    recordRestError: () => { calls.error += 1; },
    recordRateLimit: () => { calls.rateLimit += 1; },
    recordAuthDenied: () => { calls.authDenied += 1; },
    clearAuthDenied: () => { calls.authCleared += 1; },
  };
};

describe('instrumentAdapterForHealth (issue #228)', () => {
  it('records latency on a successful instrumented call (getOrderFills)', async () => {
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getOrderFills: async () => ['ok'] }, monitor);
    const result = await adapter.getOrderFills('order-1');
    assert.deepEqual(result, ['ok']);
    assert.equal(monitor.calls.latency.length, 1);
    assert.equal(monitor.calls.error, 0);
    assert.equal(monitor.calls.rateLimit, 0);
  });

  it('records latency on a successful instrumented call (getCandles)', async () => {
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getCandles: async () => [] }, monitor);
    await adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE');
    assert.equal(monitor.calls.latency.length, 1);
    assert.equal(monitor.calls.error, 0);
  });

  it('records a generic REST error and re-throws it', async () => {
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ getOrderFills: async () => { throw new Error('boom'); } }, monitor);
    await assert.rejects(() => adapter.getOrderFills('order-1'), /boom/);
    assert.equal(monitor.calls.error, 1);
    assert.equal(monitor.calls.rateLimit, 0);
    assert.equal(monitor.calls.latency.length, 1, 'latency must still be recorded on failure');
  });

  it('classifies a 429-shaped error as a rate limit, not a generic error', async () => {
    const monitor = makeHealthSpy();
    const err = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const adapter = instrumentAdapterForHealth({ getCandles: async () => { throw err; } }, monitor);
    await assert.rejects(() => adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE'));
    assert.equal(monitor.calls.rateLimit, 1);
    assert.equal(monitor.calls.error, 0);
  });

  it('passes through methods outside the instrumented REST surface untouched', () => {
    const loadCredentials = () => ({ apiKey: 'k', apiSecret: 's' });
    const monitor = makeHealthSpy();
    const adapter = instrumentAdapterForHealth({ loadCredentials, getCandles: async () => [] }, monitor);
    assert.equal(adapter.loadCredentials, loadCredentials, 'non-REST method must be the original reference');
  });

  it('is a no-op passthrough when adapter or monitor is missing', () => {
    const adapter = { getCandles: async () => [] };
    assert.equal(instrumentAdapterForHealth(adapter, null), adapter);
    assert.equal(instrumentAdapterForHealth(null, makeHealthSpy()), null);
  });
});

describe('isRateLimitError (issue #228)', () => {
  it('detects rate limits via status, statusCode, response.status, or message', () => {
    assert.equal(isRateLimitError({ status: 429 }), true);
    assert.equal(isRateLimitError({ statusCode: 429 }), true);
    assert.equal(isRateLimitError({ response: { status: 429 } }), true);
    assert.equal(isRateLimitError({ message: 'HTTP 429 rate limit exceeded' }), true);
    assert.equal(isRateLimitError({ message: 'rate-limited' }), true);
  });

  it('does not misclassify generic errors as rate limits', () => {
    assert.equal(isRateLimitError({ status: 500, message: 'server error' }), false);
    assert.equal(isRateLimitError(new Error('timeout')), false);
    assert.equal(isRateLimitError(null), false);
  });
});

describe('createMarketDataService: health monitor wiring (issue #228)', () => {
  it('getHealthState() is null before start()/injection', () => {
    const svc = createMarketDataService('coinbase');
    assert.equal(svc.getHealthState(), null);
  });

  it('getHealthState() surfaces the feed user-channel status (issue #1382)', () => {
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor({ getState: () => ({ mode: 'ACTIVE' }) });
    assert.equal(svc.getHealthState().userChannel, null, 'null with no feed');
    let userChannel = 'degraded';
    svc._test.injectWsFeed({ getStatus: () => ({ connected: true, reconnectAttempts: 0, userChannel }) });
    assert.deepEqual(svc.getHealthState(), { mode: 'ACTIVE', userChannel: 'degraded' });
    userChannel = 'subscribed';
    assert.equal(svc.getHealthState().userChannel, 'subscribed');
  });

  it('updateMetrics REST errors from getCandles feed the injected health monitor', async () => {
    const monitor = makeHealthSpy();
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor(monitor);

    // updateMetrics receives its adapter as a direct argument (not via
    // getActiveAdapter), mirroring the real start()/setInterval call sites —
    // so instrument it the same way production code does via getActiveAdapter().
    svc._test.injectAdapter({ getCandles: async () => { throw new Error('candles unavailable'); } });
    const adapter = svc._test.getActiveAdapter();

    await svc._test.updateMetrics(adapter, 'BTC-USDC');

    assert.equal(monitor.calls.error, 2, 'both the 1m and 5m getCandles calls fail independently');
    assert.equal(monitor.calls.latency.length, 2);

    svc.stop();
  });

  it('getHealthState() reflects a real health monitor after a REST error burst crosses the threshold', async () => {
    const config = {
      maxRestErrors: 2, maxRateLimits: 100, maxLatencyMs: 999999,
      staleDataMs: 999999999, staleOrdersMs: 999999999, safeRecoveryMs: 999999999,
    };
    const monitor = createHealthMonitor('coinbase', config);
    const svc = createMarketDataService('coinbase');
    svc._test.injectHealthMonitor(monitor);
    svc._test.injectAdapter({ getCandles: async () => { throw new Error('adapter unavailable'); } });

    // Each refresh fetches 1m and 5m candles: two refreshes, four errors.
    for (let i = 0; i < 2; i++) await svc._test.updateMetrics(svc._test.getActiveAdapter(), 'BTC-USDC');

    assert.equal(svc.getHealthState().healthChecks.restErrorCount, 4);
    // checkHealth() is what actually flips mode to SAFE; recording alone
    // only accumulates counters, mirroring health-monitor.js's checkHealth
    // gate used by the live regime engine (regime-engine.js:3222).
    monitor.checkHealth({ openOrderCount: 0 });
    assert.equal(svc.getHealthState().mode, 'SAFE', 'error burst above maxRestErrors must trip SAFE mode on checkHealth()');

    svc.stop();
  });
});

// ---------------------------------------------------------------------------
// startMarketDataService / stopMarketDataService lifecycle races (issue #415)
// ---------------------------------------------------------------------------
// A service is only registered in the settled map after `await service.start()`
// resolves — a window spanning a WS connect plus a REST candle fetch. A stop
// issued inside that window used to be a silent no-op, so the fund ended up
// running both a live regime engine and an orphaned market data service.
// These tests drive that interleaving by gating the adapter's getCandles call
// (the last await inside start()).
describe('startMarketDataService stop-during-start cancellation (issue #415)', () => {
  const MDS_PATH = require.resolve('../src/engine/market-data-service');
  const STUBBED = {
    adapters: require.resolve('../src/adapters'),
    wsFeed: require.resolve('../src/websocket-feed'),
    regimeStateStore: require.resolve('../src/regime/regime-state-store'),
    health: require.resolve('../src/engine/health-monitor'),
  };

  const EXCHANGE = 'test-mds-415';

  /** @type {Record<string, any>} */
  let savedCache;
  /** @type {any} */
  let mds;
  /** Services created so far — one WS feed is built per service.start(). */
  let servicesCreated;
  /** Times any service's stop() ran (stop() is the only wsFeed.disconnect() caller). */
  let stopCount;
  /** Mutable holder so each start in a test gets its own gated adapter. */
  /** @type {any} */
  let currentAdapter;
  /** @type {Array<() => void>} */
  let gateReleases;
  /** @type {Array<Promise<any>>} */
  let pendingStarts;

  /**
   * Start a service whose start() parks on the REST candle fetch until
   * release() is called. Registered for afterEach cleanup so a failed
   * assertion can't leak a live 60s metrics interval into the test run.
   * @returns {{ started: Promise<any>, reached: Promise<void>, release: () => void }}
   */
  const beginGatedStart = () => {
    /** @type {() => void} */
    let release;
    /** @type {() => void} */
    let markReached;
    const gate = new Promise((resolve) => { release = /** @type {any} */ (resolve); });
    const reached = new Promise((resolve) => { markReached = /** @type {any} */ (resolve); });

    currentAdapter = {
      loadCredentials: () => ({ apiKey: 'k', apiSecret: 's' }),
      getCandles: async () => {
        markReached();
        await gate;
        return [];
      },
    };
    gateReleases.push(() => release());

    const started = mds.startMarketDataService(EXCHANGE);
    pendingStarts.push(started);
    return { started, reached, release: () => release() };
  };

  beforeEach(() => {
    savedCache = {};
    for (const p of [...Object.values(STUBBED), MDS_PATH]) {
      savedCache[p] = require.cache[p];
    }

    servicesCreated = 0;
    stopCount = 0;
    currentAdapter = null;
    gateReleases = [];
    pendingStarts = [];

    const realAdapters = require('../src/adapters');
    const realHealth = require('../src/engine/health-monitor');

    /** @param {string} p @param {any} exports */
    const stub = (p, exports) => {
      require.cache[p] = /** @type {any} */ ({ id: p, filename: p, loaded: true, exports });
    };

    stub(STUBBED.adapters, {
      ...realAdapters,
      isSupported: () => true,
      getAdapter: () => currentAdapter,
    });
    // Identity instrumentation: the health wrapper only adds REST telemetry,
    // which is irrelevant to a lifecycle race.
    stub(STUBBED.health, { ...realHealth, instrumentAdapterForHealth: (/** @type {any} */ a) => a });
    stub(STUBBED.wsFeed, {
      createWebSocketFeed: () => {
        servicesCreated += 1;
        return {
          connect: () => {},
          disconnect: () => { stopCount += 1; },
        };
      },
    });
    // Keep the race off the real data directory entirely.
    stub(STUBBED.regimeStateStore, { evictFundRegimeStateReadOnly: () => {}, loadFundRegimeStateReadOnly: () => ({ position: { celestialBodies: [] } }) });

    delete require.cache[MDS_PATH];
    mds = require('../src/engine/market-data-service');
  });

  afterEach(async () => {
    // Drain every gate and stop every service before restoring the cache, so
    // a mid-test assertion failure can't leave a metrics interval running and
    // hang the whole file.
    mds.stopAllMarketDataServices();
    for (const release of gateReleases) release();
    await Promise.allSettled(pendingStarts);
    mds.stopAllMarketDataServices();

    for (const [p, entry] of Object.entries(savedCache)) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  it('stopMarketDataService mid-start tears the service down and never registers it', async () => {
    const first = beginGatedStart();
    await first.reached; // start() is parked on the REST candle fetch

    // The settled map is still empty — this is exactly the blind spot.
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined, 'not registered yet');
    mds.stopMarketDataService(EXCHANGE);

    first.release();
    const result = await first.started;

    assert.equal(result.success, false, 'a cancelled start must not report success');
    assert.equal(result.error, 'stopped during start');
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined,
      'cancelled start must never publish its service');
    assert.equal(stopCount, 1, 'the orphaned service must be stopped exactly once');
  });

  it('stopAllMarketDataServices cancels in-flight starts too', async () => {
    const first = beginGatedStart();
    await first.reached;

    mds.stopAllMarketDataServices();

    first.release();
    const result = await first.started;

    assert.equal(result.success, false);
    assert.equal(mds.getMarketDataService(EXCHANGE), undefined,
      'SIGTERM path must not leak a service that was still connecting');
    assert.equal(stopCount, 1, 'the in-flight service must be stopped exactly once');
  });

  it('a later start for the same key still succeeds (the guard does not poison the key)', async () => {
    const first = beginGatedStart();
    await first.reached;
    mds.stopMarketDataService(EXCHANGE);
    first.release();
    assert.equal((await first.started).success, false);

    const second = beginGatedStart();
    await second.reached;
    second.release();

    assert.equal((await second.started).success, true, 'a fresh start after a cancel must work');
    assert.ok(mds.getMarketDataService(EXCHANGE), 'the new service is registered');
    assert.equal(stopCount, 1, 'only the cancelled service was stopped');

    mds.stopAllMarketDataServices();
    assert.equal(stopCount, 2);
  });

  it('a start issued while a cancelled start is still settling is not coalesced onto it', async () => {
    const first = beginGatedStart();
    await first.reached;

    // Stop lands mid-start, then the fund is immediately restarted — the
    // regime:stop → handover sequence. Coalescing the restart onto the
    // doomed first start would leave the fund with no service at all.
    mds.stopMarketDataService(EXCHANGE);

    const second = beginGatedStart();
    await second.reached;
    assert.equal(servicesCreated, 2, 'the restart must build its own service');

    first.release();
    assert.equal((await first.started).success, false);

    second.release();
    assert.equal((await second.started).success, true);
    assert.ok(mds.getMarketDataService(EXCHANGE), 'the restart is the surviving service');
    assert.equal(stopCount, 1, 'only the cancelled service was stopped');
  });

  it('concurrent starts with no stop in between still coalesce onto one service', async () => {
    const first = beginGatedStart();
    // Second caller overlaps the first; the coalescing map must absorb it.
    const alsoStarted = mds.startMarketDataService(EXCHANGE);
    pendingStarts.push(alsoStarted);

    await first.reached;
    assert.equal(servicesCreated, 1, 'overlapping starts must share one service');

    first.release();
    assert.equal((await first.started).success, true);
    assert.equal((await alsoStarted).success, true);

    mds.stopAllMarketDataServices();
    assert.equal(stopCount, 1, 'only one service was ever created');
  });
});

// A start() that throws after the WS feed and metrics interval are live must
// be torn down (issue #3612). Driven through the registry factory with a fake
// service, so the rejection is exact and no real feed or timer is involved.
describe('startMarketDataService rejected start (issue #3612)', () => {
  const { createMarketDataRegistry } = require('../src/engine/market-data-registry');
  const EXCHANGE = 'test-mds-3612';
  const key = (/** @type {string} */ e, /** @type {string} */ p) => `${e}::${p || 'default'}`;

  /**
   * Build a registry whose services are scripted per creation: each entry is
   * the outcome of that service's start(). Records every service's stop() calls.
   * @param {Array<{ start: () => Promise<any>, stop?: () => void }>} plans
   */
  const makeRegistry = (plans) => {
    const created = [];
    const registry = createMarketDataRegistry({
      createMarketDataService: () => {
        const plan = plans[created.length];
        const svc = { stops: 0, start: plan.start, stop: () => { svc.stops += 1; plan.stop?.(); } };
        created.push(svc);
        return svc;
      },
      isSupported: () => true,
      serviceKey: key,
    });
    return { registry, created };
  };

  it('stops the service, rethrows the error, and leaves nothing registered', async () => {
    const boom = new Error('corrupt regime config');
    const { registry, created } = makeRegistry([{ start: async () => { throw boom; } }]);

    await assert.rejects(registry.startMarketDataService(EXCHANGE), (err) => err === boom);

    assert.equal(created.length, 1);
    assert.equal(created[0].stops, 1, 'the partially started service must be stopped');
    assert.equal(registry.getMarketDataService(EXCHANGE), undefined);
    assert.deepEqual(registry.getActiveMarketDataFunds(), [], 'the in-flight entry must be cleared');
  });

  it('every caller sharing the in-flight promise receives the same rejection', async () => {
    const boom = new Error('start failed');
    /** @type {() => void} */
    let fail;
    const gate = new Promise((_resolve, reject) => { fail = () => reject(boom); });
    const { registry, created } = makeRegistry([{ start: () => gate }]);

    const first = registry.startMarketDataService(EXCHANGE);
    const second = registry.startMarketDataService(EXCHANGE);
    fail();

    const [a, b] = await Promise.allSettled([first, second]);
    assert.equal(a.status, 'rejected');
    assert.equal(b.status, 'rejected');
    assert.equal(a.reason, boom);
    assert.equal(b.reason, boom);
    assert.equal(created.length, 1, 'overlapping starts still share one service');
    assert.equal(created[0].stops, 1);
  });

  it('a throwing stop() during cleanup does not replace the original start error', async () => {
    const boom = new Error('original start error');
    const { registry, created } = makeRegistry([{
      start: async () => { throw boom; },
      stop: () => { throw new Error('stop failed'); },
    }]);

    await assert.rejects(registry.startMarketDataService(EXCHANGE), (err) => err === boom);
    assert.equal(created[0].stops, 1, 'stop was attempted once');
    assert.deepEqual(registry.getActiveMarketDataFunds(), []);
  });

  it('a fresh start for the same fund succeeds after a rejected one', async () => {
    const { registry, created } = makeRegistry([
      { start: async () => { throw new Error('first attempt'); } },
      { start: async () => ({ success: true }) },
    ]);

    await assert.rejects(registry.startMarketDataService(EXCHANGE), /first attempt/);
    const result = await registry.startMarketDataService(EXCHANGE);

    assert.equal(result.success, true);
    assert.equal(created.length, 2, 'the retry builds its own service');
    assert.equal(created[0].stops, 1, 'only the rejected service was stopped');
    assert.equal(created[1].stops, 0, 'the healthy service stays running');
    assert.equal(registry.getMarketDataService(EXCHANGE), created[1]);
    registry.stopAllMarketDataServices();
    assert.equal(created[1].stops, 1);
  });
});

// ---------------------------------------------------------------------------
// A started service never writes the fund's ledger (issue #3060)
// ---------------------------------------------------------------------------
// Drives a real service through the registry over a real ledger in disposable
// storage. A take-profit the feed reports filled leaves the ledger untouched
// and the exchange unasked: the engine books it on its next start.
describe('started service leaves the fill ledger alone (issue #3060)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const fundPaths = require('../src/config/fund-paths');
  const MDS_PATH = require.resolve('../src/engine/market-data-service');
  const STUBBED = {
    adapters: require.resolve('../src/adapters'),
    wsFeed: require.resolve('../src/websocket-feed'),
    regimeStateStore: require.resolve('../src/regime/regime-state-store'),
    health: require.resolve('../src/engine/health-monitor'),
  };
  const EXCHANGE = 'test-mds-3060';
  const TP = 'tp-stopped';
  const originalDir = fundPaths.getExchangeDataDir;

  /** @type {Record<string, any>} */
  let savedCache;
  /** @type {any} */
  let mds;
  /** @type {any} */
  let feedConfig;
  /** @type {string[]} */
  let restCalls;
  /** @type {string} */
  let root;

  const openLedger = () => require('../src/ledger/fill-ledger').createFillLedger(EXCHANGE, 'BTC-USDC', undefined, { quiet: true });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mds-3060-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(root, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    openLedger().ingestFill({ tradeId: 'A', orderId: 'buy-a', side: 'buy', price: 100, size: 1, totalCommission: 0.1 });

    savedCache = {};
    for (const p of [...Object.values(STUBBED), MDS_PATH]) savedCache[p] = require.cache[p];
    feedConfig = null;
    restCalls = [];
    const adapter = {
      loadCredentials: () => ({ apiKey: 'k', apiSecret: 's' }),
      getCandles: async () => [],
      getOrder: async () => { restCalls.push('getOrder'); return null; },
      getOrderFills: async () => { restCalls.push('getOrderFills'); return []; },
    };
    const realAdapters = require('../src/adapters');
    const realHealth = require('../src/engine/health-monitor');
    const realState = require('../src/regime/regime-state-store');
    /** @param {string} p @param {any} exports */
    const stub = (p, exports) => { require.cache[p] = /** @type {any} */ ({ id: p, filename: p, loaded: true, exports }); };
    stub(STUBBED.adapters, { ...realAdapters, isSupported: () => true, getAdapter: () => adapter });
    stub(STUBBED.health, { ...realHealth, instrumentAdapterForHealth: (/** @type {any} */ a) => a });
    stub(STUBBED.wsFeed, { createWebSocketFeed: (/** @type {any} */ _exchange, /** @type {any} */ config) => {
      feedConfig = config;
      return { connect: () => {}, disconnect: () => {} };
    } });
    stub(STUBBED.regimeStateStore, { ...realState, evictFundRegimeStateReadOnly: () => {}, loadFundRegimeStateReadOnly: () => ({
      position: { celestialBodies: [{ id: 'body-1', tpOrderId: TP, tpPrice: 110, assetOnOrder: 0.9, assetQty: 1 }] },
    }) });
    delete require.cache[MDS_PATH];
    mds = require('../src/engine/market-data-service');
  });

  afterEach(() => {
    mds.stopAllMarketDataServices();
    for (const [p, entry] of Object.entries(savedCache)) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
    fundPaths.getExchangeDataDir = originalDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a take-profit filled while stopped is shown closed, not written', async () => {
    const ledgerFile = require('../src/ledger/fill-ledger').getFillLedgerPath(EXCHANGE);
    const before = fs.readFileSync(ledgerFile, 'utf8');

    assert.deepEqual(await mds.startMarketDataService(EXCHANGE), { success: true });
    const svc = mds.getMarketDataService(EXCHANGE);
    assert.deepEqual(svc.getOpenOrders().map((/** @type {any} */ o) => o.orderId), [TP]);

    feedConfig.onOrderUpdate({ orderId: TP, status: 'FILLED', filledSize: 0.9, averageFilledPrice: 110, totalFees: 0.1, completionPercentage: 100 });

    assert.equal(svc.getOrderStatus(TP), 'filled');
    assert.deepEqual(svc.getOpenOrders(), []);
    assert.deepEqual(restCalls, [], 'no exchange lookups for the fill');
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before, 'the ledger file is untouched');
  });
});

// The benchmark baseline keeps the pre-cursor callback/scan semantics verbatim.
// Drive the actual factory hooks rather than a source-extracted replacement.
describe('passive trade flow cursor (issue #1735)', () => {
  const createLegacy = () => {
    const rows = [];
    return {
      add(data) {
        if (!data?.price || !data?.size || !data?.side) return;
        const now = Date.now();
        rows.push({ price: data.price, size: parseFloat(data.size), side: data.side, timestamp: now });
        while (rows.length > 0 && rows[0].timestamp < now - 300_000) rows.shift();
      },
      flow(windowMs) {
        const cutoff = Date.now() - windowMs;
        let buyVolume = 0, sellVolume = 0, tradeCount = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i];
          if (row.timestamp < cutoff) break;
          if (row.side === 'buy') buyVolume += row.size;
          else sellVolume += row.size;
          tradeCount++;
        }
        const total = buyVolume + sellVolume;
        return { buyVolume, sellVolume, tradeCount, imbalance: total > 0 ? (buyVolume - sellVolume) / total : 0 };
      },
      rows: () => rows,
    };
  };

  it('matches boundary, invalid arrival, burst, rollback and idle-gap flows', (t) => {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const svc = createMarketDataService('coinbase', 'BTC-USD');
    const baseline = createLegacy();
    const check = () => {
      for (const windowMs of [60_000, 300_000]) {
        assert.deepEqual(svc._test.computeTradeFlow(windowMs), baseline.flow(windowMs));
      }
      const flow60 = baseline.flow(60_000);
      const market = svc.getMarketState().tradeFlow;
      assert.equal(market.tradeCount60s, flow60.tradeCount);
      assert.equal(market.buyVolume60s, flow60.buyVolume);
      assert.equal(market.sellVolume60s, flow60.sellVolume);
      assert.equal(market.imbalance300s, baseline.flow(300_000).imbalance);
      assert.deepEqual(svc._test.getTradeFlowStorage().rows, baseline.rows());
    };
    const arrive = (delta, data) => {
      now += delta;
      svc._test.handleTrade(data);
      baseline.add(data);
      check();
    };
    const buy = { price: 100, size: '0.25', side: 'buy', timestamp: 0 };
    arrive(0, buy);
    arrive(60_000, { ...buy, side: 'sell' }); // cutoff is inclusive
    arrive(1, buy);
    arrive(239_999, buy); // exactly the five-minute boundary
    arrive(1, buy); // consumes the original row
    arrive(-300_001, buy); // consumed rows must never reappear after rollback
    for (const data of [null, {}, { ...buy, size: 0 }, { ...buy, price: 0 }, { ...buy, side: '' }]) {
      arrive(400_000, data); // rejected arrivals must not trigger pruning
    }
    for (const size of ['0', 'bad', '-2', '1.5']) arrive(0, { ...buy, size });
    arrive(0, { ...buy, side: 'unknown' }); // existing non-buy classification
    for (let i = 0; i < 100; i++) arrive(0, { ...buy, side: i % 2 ? 'buy' : 'sell' });
    now += 400_000;
    check(); // status-only idle gap keeps reverse-scan semantics
    arrive(0, buy);
  });

  it('compacts long streams and releases the stale prefix after an idle gap', (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const svc = createMarketDataService('coinbase', 'BTC-USD');
    const baseline = createLegacy();
    let compactions = 0;
    let previousHead = 0;
    for (let i = 0; i < 36_000; i++) {
      now = i * 100;
      const trade = { price: 100, size: String(1 + i % 3), side: i % 2 ? 'buy' : 'sell' };
      svc._test.handleTrade(trade);
      baseline.add(trade);
      // Inspect at intervals; slicing the live rows is intentionally off the hot path.
      if (i % 1000 !== 0) continue;
      const storage = svc._test.getTradeFlowStorage();
      if (storage.head < previousHead) compactions++;
      previousHead = storage.head;
      assert.ok(storage.head < 4096 || storage.head < storage.rows.length);
      assert.equal(storage.backingLength, storage.head + storage.rows.length);
      assert.deepEqual(storage.rows, baseline.rows());
      for (const windowMs of [60_000, 300_000]) {
        assert.deepEqual(svc._test.computeTradeFlow(windowMs), baseline.flow(windowMs));
      }
    }
    assert.ok(compactions >= 3, 'the stream must exercise repeated prefix compaction');
    // Accumulate a larger live burst so the following gap must compact immediately.
    for (let i = 0; i < 5000; i++) svc._test.handleTrade({ price: 100, size: '1', side: 'buy' });
    now += 300_001;
    svc._test.handleTrade({ price: 100, size: '2', side: 'sell' });
    const storage = svc._test.getTradeFlowStorage();
    assert.equal(storage.head, 0);
    assert.equal(storage.backingLength, 1);
    assert.deepEqual(svc._test.computeTradeFlow(300_000), {
      buyVolume: 0, sellVolume: 2, tradeCount: 1, imbalance: -1,
    });
  });
});

// ---------------------------------------------------------------------------
// Module split (issue #1975)
// ---------------------------------------------------------------------------
// market-data-service.js keeps its public exports after its order mailbox,
// stopped-fund order tracker and registry moved to their own files.
describe('market-data-service module split (issue #1975)', () => {
  it('exports the service API (moved helpers are imported from their owning modules)', () => {
    const mds = require('../src/engine/market-data-service');
    for (const name of [
      'createMarketDataService', 'getActiveMarketDataFunds', 'drainMarketDataStarts', 'startMarketDataService',
      'stopMarketDataService', 'getMarketDataService', 'stopAllMarketDataServices',
    ]) {
      assert.equal(typeof mds[name], 'function', `${name} is still exported`);
    }
  });

  it('exposes no fill callback on the service', () => {
    const svc = createMarketDataService('coinbase');
    assert.equal('setOnOrderFill' in svc, false);
    assert.equal('setOnOrderFill' in svc._test, false);
  });

  it('each registry owns its own services and uses the collaborators it was given', async () => {
    const { createMarketDataRegistry } = require('../src/engine/market-data-registry');
    /** @type {Array<any>} */
    const built = [];
    /** @param {(exchange: string) => boolean} isSupported */
    const makeRegistry = (isSupported) => createMarketDataRegistry({
      isSupported,
      serviceKey: (exchange, pair) => `${exchange}::${pair || 'default'}`,
      createMarketDataService: () => {
        const service = { stopped: 0, start: async () => ({ success: true }), stop: () => { service.stopped += 1; } };
        built.push(service);
        return service;
      },
    });

    const unsupported = makeRegistry(() => false);
    assert.deepEqual(await unsupported.startMarketDataService('x', 'BTC-USDC'), {
      success: false, error: 'Market data service not supported for x',
    });
    assert.equal(built.length, 0, 'an unsupported exchange never builds a service');

    const first = makeRegistry(() => true);
    const second = makeRegistry(() => true);
    assert.equal((await first.startMarketDataService('x', 'BTC-USDC')).success, true);
    assert.equal(first.getMarketDataService('x', 'BTC-USDC'), built[0]);
    assert.equal(second.getMarketDataService('x', 'BTC-USDC'), undefined, 'registries do not share state');
    assert.deepEqual(first.getActiveMarketDataFunds(), [{ exchange: 'x', pair: 'BTC-USDC' }]);
    assert.deepEqual(second.getActiveMarketDataFunds(), []);

    first.stopMarketDataService('x', 'BTC-USDC');
    assert.equal(built[0].stopped, 1);
    assert.equal(first.getMarketDataService('x', 'BTC-USDC'), undefined);
  });
});
