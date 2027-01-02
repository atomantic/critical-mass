// @ts-check
const path = require('node:path');
const { trackPendingWrite } = require('../storage/pending-writes');
/**
 * Market Data Service
 *
 * Maintains WebSocket connections for live market data streaming
 * even when the regime engine isn't running. Provides:
 * - Real-time price updates
 * - ATR and volatility calculations
 * - Regime detection (passive, no trading)
 * - The stopped fund's open orders, from its saved position
 *
 * This allows the UI to show live data before starting the engine.
 *
 * It never writes the fund's files. A fill that lands while the fund is
 * stopped is booked once, when the fund next starts, by startup recovery
 * (regime-startup-recovery.js), which asks the exchange about every saved
 * take-profit and entry order (issue #3060). The registry (one service per
 * fund; start / stop) lives in market-data-registry.js and is re-exported
 * from here.
 */

const { createWebSocketFeed } = require('../websocket-feed');
const { createRegimeDetector } = require('../regime/regime-detector');
const { applyMarketMetrics } = require('../regime/volatility-utils');
const { createRollingCandleWindow } = require('../storage/candle-aggregator');
const { getAdapter, isSupported } = require('../adapters');
const { createHealthMonitor, instrumentAdapterForHealth } = require('./health-monitor');
const { getRegimeConfig, getFundConfig, getDefaultPair, isDryRunFund } = require('../config/config-utils');
const { loadFundRegimeStateReadOnly, evictFundRegimeStateReadOnly } = require('../regime/regime-state-store');
const { statSignature } = require('../storage/fund-state-storage');
const { resolveFundDataDir } = require('../config/fund-paths');
const { isFilledStatus, isTerminalStatus } = require('./order-status');
const { fundKey } = require('../shared-utils');
const { buildStoppedRegimeStatus } = require('../regime/regime-status');
const { createContextLogger } = require('../logger');
const { createMarketDataRegistry } = require('./market-data-registry');

/** Interval between periodic REST metrics updates (ms) */
const METRICS_INTERVAL_MS = 60000;

const serviceKey = (exchange, pair) => fundKey(exchange, pair || getDefaultPair(exchange) || 'default');

/**
 * @typedef {Object} StatusUpdateOptions
 * @property {(sample: {market: Object, regime: Object}) => void} [onSample] - Receives the market once a second, status or not
 * @property {() => import('../ipc/status-demand').StatusDemandLevel} [getStatusDemand] - Whether a tick builds a status; every tick when omitted
 */

/**
 * Create a market data service for a fund (exchange + pair).
 * Each fund needs its own service because the WebSocket feed subscribes to a
 * single product per connection.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {Object} Market data service instance
 */
const createMarketDataService = (exchange, pair) => {
  const resolvedPair = pair || getDefaultPair(exchange);
  let logger = createContextLogger({ exchange, pair: resolvedPair });
  let wsFeed = null;
  let regimeDetector = null;
  // Created in start() once config is available; instruments getActiveAdapter()'s
  // REST calls (issue #228). Null until start() runs, or until a test injects
  // one via _test.injectHealthMonitor — instrumentAdapterForHealth no-ops when
  // this is null, so pre-start adapter calls (if any) pass through unwrapped.
  let healthMonitor = null;
  let isConnected = false;
  let metricsUpdateInterval = null;
  const candleWindow = createRollingCandleWindow();
  /** @type {Promise<void> | null} */
  let metricsInFlight = null;
  let productId = null;
  let onStatusUpdateCallback = null;
  /** @type {StatusUpdateOptions} */
  let statusOptions = {};
  /** @type {string | null} Signature of the last status pushed while nobody streamed this fund. */
  let pushedSignature = null;
  let lastStatusEmit = 0;
  const STATUS_EMIT_INTERVAL = 1000; // Throttle to ~1/sec to match chart buffer rate

  // Track when persisted orders were last re-seeded from regime state
  let hasTrackedPersistedOrders = false;
  let trackedPersistedOrdersTime = 0;
  const REGIME_STATE_CACHE_MS = 10_000; // Re-seed tracked orders at most every 10s
  // Last status-synthesis failure, so an unreadable state file logs once
  // rather than on every tick.
  let statusEmitError = null;

  // Trade flow tracking — rolling window of recent trades for imbalance calculation
  let tradeFlowWindow = [] // { price, size, side, timestamp }
  let tradeFlowHead = 0
  const TRADE_FLOW_COMPACT_MIN = 4096
  const TRADE_FLOW_MAX_AGE_MS = 300_000 // 5 minutes

  // Market state (same structure as regime engine)
  const marketState = {
    lastPrice: 0,
    bid: 0,
    ask: 0,
    spread: 0,
    atr1m: 0,
    atr5m: 0,
    realizedVol: 0,
    volBaseline: 0,
    vwap: 0,
    vwapDistance: 0,
    recentSwing: 0,
    momentum: { magnitude: 0, direction: 'neutral' },
    // 24h rolling volume from the ticker feed (issue #202) — always 0 before.
    volume24h: 0,
    lastUpdate: 0,
  };

  // Regime state
  const regimeState = {
    mode: 'HARVEST',
    since: Date.now(),
    reason: 'Initial state',
  };

  /**
   * Start the market data service
   */
  const start = async () => {
    const fundConfig = getFundConfig(exchange, resolvedPair);
    productId = fundConfig.productId || resolvedPair || 'BTC-USDC';
    logger = createContextLogger({ exchange, pair: resolvedPair || productId });

    // Create the health monitor BEFORE the first adapter call so
    // getActiveAdapter() (used below and by every REST call site) wraps the
    // adapter with REST error/rate-limit/latency instrumentation from the
    // start (issue #228 — mirrors regime-engine.js's instrumentAdapterForHealth
    // wiring, which previously only covered the live regime engine).
    const config = getRegimeConfig(exchange, resolvedPair);
    healthMonitor = createHealthMonitor(exchange, config);

    const adapter = getActiveAdapter();

    // Try to load credentials with error handling
    let credentials;
    try {
      credentials = adapter.loadCredentials();
    } catch (err) {
      logger.warn(`⚠️ [${exchange}] Market data service: Failed to load credentials: ${err.message}`, {
        error: err.message,
      });
      return { success: false, error: err.message };
    }

    if (!credentials || !credentials.apiKey || !credentials.apiSecret) {
      logger.warn(`⚠️ [${exchange}] Market data service: No API credentials, skipping`, {
        reason: 'missing_credentials',
      });
      return { success: false, error: 'No API credentials' };
    }

    // Create regime detector for passive monitoring
    regimeDetector = createRegimeDetector(exchange, config, {}, resolvedPair || productId);

    // Seed the open orders shown on the stopped-fund status. A dry-run fund's
    // status comes from dry-run-state.json, so the live regime-state.json is
    // not opened (issue #3631).
    if (isDryRunFund(exchange, resolvedPair)) {
      forgetPersistedOrders();
    } else {
      trackPersistedOrders(loadFundRegimeStateReadOnly(exchange, resolvedPair).position);
    }

    // Create WebSocket feed
    wsFeed = createWebSocketFeed(exchange, {
      productId,
      apiKey: credentials.apiKey,
      apiSecret: credentials.apiSecret,
      getCredentials: () => adapter.loadCredentials(),
      onTicker: handleTicker,
      onTrade: handleTrade,
      onOrderUpdate,
      onConnect: () => {
        isConnected = true;
        logger.info(`📊 [${exchange}] Market data service connected`);
      },
      onDisconnect: () => {
        isConnected = false;
        logger.info(`📊 [${exchange}] Market data service disconnected`);
      },
      onError: (error) => {
        logger.error(`❌ [${exchange}] Market data service error: ${error.message}`, {
          error: error.message,
        });
      },
    });

    // Connect WebSocket
    wsFeed.connect();

    // Start periodic metrics update via REST (for ATR calculations)
    if (metricsUpdateInterval) {
      clearInterval(metricsUpdateInterval);
    }
    // A stalled exchange can outlast the interval (each candle request may take
    // minutes with retries), so a run in flight is shared, never stacked.
    const runMetrics = () => {
      if (metricsInFlight) return metricsInFlight;
      const run = updateMetrics(adapter, productId).finally(() => {
        if (metricsInFlight === run) metricsInFlight = null;
      });
      metricsInFlight = run;
      return run;
    };
    // updateMetrics is async; guard the interval callback so an unhandled
    // rejection (e.g. a throw inside calculateAllMetrics) can't crash the process.
    metricsUpdateInterval = setInterval(() => {
      if (metricsInFlight) return;
      trackPendingWrite(`market-metrics:${serviceKey(exchange, resolvedPair)}`, runMetrics).catch((err) =>
        logger.error(`❌ [${exchange}] Metrics update failed: ${err.message}`, {
          error: err.message,
        })
      );
    }, METRICS_INTERVAL_MS);

    // Initial metrics fetch
    await runMetrics();

    logger.info(`📊 [${exchange}] Market data service started for ${productId}`, {
      productId,
    });
    return { success: true };
  };

  /**
   * Changes when this stopped fund's status would, apart from the market: an
   * operator write to its files, or an order the feed reported closed.
   */
  const fundSignature = (dryRun) => [
    ...(dryRun ? ['dry-run-state.json'] : ['regime-state.json', 'fill-ledger.json'])
      .map((file) => `${file}:${statSignature(path.join(resolveFundDataDir(exchange, resolvedPair), file))}`),
    ...[...trackedOrders].filter(([, { status }]) => status !== 'open').map(([orderId]) => orderId),
  ].join('|');

  /**
   * One throttled tick: sample the market for the chart buffer, then push the
   * status to the realtime bus if the gateway needs it.
   */
  const emitStatus = () => {
    if (!onStatusUpdateCallback) return;
    const now = Date.now();
    if (now - lastStatusEmit < STATUS_EMIT_INTERVAL) return;
    lastStatusEmit = now;
    statusOptions.onSample?.({ market: marketState, regime: regimeState });
    const demand = statusOptions.getStatusDemand?.() ?? 'stream';
    if (demand === 'none') return;

    // Use cached regime state to avoid disk reads every second — only for
    // re-seeding trackPersistedOrders (orders saved since startup, e.g. by a
    // manual trade import). Status synthesis below always re-reads via
    // buildStoppedRegimeStatus so lifecycle/P&L changes (e.g. an operator
    // edit, or another process closing the fund) aren't held stale for up
    // to REGIME_STATE_CACHE_MS.
    //
    // Delegate to the shared stopped/offline status synthesizer (issue #357)
    // so this socket stream re-derives realizedPnL / realizedAssetPnL from
    // the fill ledger and values the held position at the live price on
    // every tick, the same as the engine's own IPC handler and the HTTP
    // gateway fallback — previously
    // this path broadcast the un-rederived persisted position, drifting from
    // the other two enrichment paths. Drops persisted orders the WS feed has
    // already reported filled or cancelled via getOrderStatus — the engine
    // books them when it restarts, but we should not show phantom rows.
    //
    // This runs inside the WebSocket message listener, where a throw is an
    // uncaughtException that exits the whole engine process — every fund on
    // it, not just this stopped one. A corrupt regime-state.json (it throws by
    // design, issue #108) must only pause this fund's stopped-status stream.
    let status;
    let signature = null;
    try {
      // Evaluated once per tick and passed on, so the fund config is not
      // read again inside buildStoppedRegimeStatus. A dry-run fund reads
      // dry-run-state.json only: a corrupt live regime-state.json must not
      // pause its stream, and its orders are dropped so a later switch back
      // to live re-seeds them (issue #3631).
      const dryRun = isDryRunFund(exchange, resolvedPair);
      if (demand === 'changes') {
        // Taken before the files are read: a write in between is pushed next tick.
        signature = fundSignature(dryRun);
        if (signature === pushedSignature) return;
      }
      let loadedState;
      if (dryRun) {
        forgetPersistedOrders();
      } else {
        loadedState = loadFundRegimeStateReadOnly(exchange, resolvedPair);
        if (demand === 'changes' || !hasTrackedPersistedOrders || now - trackedPersistedOrdersTime > REGIME_STATE_CACHE_MS) {
          hasTrackedPersistedOrders = true;
          trackedPersistedOrdersTime = now;
          trackPersistedOrders(loadedState?.position);
        }
      }
      status = buildStoppedRegimeStatus(exchange, resolvedPair, {
        market: getMarketState(),
        regime: getRegimeState(),
        getOrderStatus,
        mode: 'STOPPED',
        regimeState: loadedState,
        dryRun,
      });
    } catch (err) {
      hasTrackedPersistedOrders = false;
      if (statusEmitError === err.message) return;
      statusEmitError = err.message;
      logger.error(`❌ [${exchange}] Stopped-fund status unavailable, live status updates paused until it loads: ${err.message}`, {
        action: 'emit-status',
        error: err.message,
      });
      return;
    }
    statusEmitError = null;
    pushedSignature = signature;
    if (status) onStatusUpdateCallback(status);
  };

  /**
   * Handle ticker updates
   */
  const handleTicker = (data) => {
    marketState.lastPrice = data.price;
    marketState.bid = data.bid;
    marketState.ask = data.ask;
    marketState.spread = data.ask - data.bid;
    // Carry 24h rolling volume through to consumers (issue #202). WS feeds emit
    // it; nullish-coalesce so a feed without it keeps the prior value.
    marketState.volume24h = data.volume24h ?? marketState.volume24h;
    marketState.lastUpdate = Date.now();

    // Regime is classified once per metrics refresh (updateMetrics), not per
    // tick: trendConfirmationPeriods must not be satisfied by one burst of ticks.

    // Push live data to UI + chart buffer
    emitStatus();
  };

  /**
   * Handle trade updates — accumulate into rolling window for buy/sell imbalance
   */
  const handleTrade = (data) => {
    if (!data?.price || !data?.size || !data?.side) return

    const now = Date.now()
    tradeFlowWindow.push({
      price: data.price,
      size: parseFloat(data.size),
      side: data.side, // 'buy' or 'sell' (taker side)
      timestamp: now,
    })

    // Consume the expired prefix without reindexing the live tail per trade.
    while (tradeFlowHead < tradeFlowWindow.length && tradeFlowWindow[tradeFlowHead].timestamp < now - TRADE_FLOW_MAX_AGE_MS) {
      tradeFlowHead++
    }
    // Copy only after enough expirations can pay for the remaining live rows.
    // Between compactions, stale storage is below 4096 rows or below live size.
    if (tradeFlowHead >= TRADE_FLOW_COMPACT_MIN && tradeFlowHead * 2 >= tradeFlowWindow.length) {
      tradeFlowWindow = tradeFlowWindow.slice(tradeFlowHead)
      tradeFlowHead = 0
    }
  };

  // Allows tests to substitute a fake adapter without monkey-patching
  // the require cache (market-data-service destructures getAdapter at
  // module load, so cache patches arrive too late).
  let _adapterOverride = null;
  // start() and the metrics interval go through this getter, so wrapping here
  // instruments every REST call site in one place (issue #228).
  // instrumentAdapterForHealth no-ops (returns the adapter unwrapped) when
  // healthMonitor is still null (pre-start, or in tests that don't inject one).
  const getActiveAdapter = () => instrumentAdapterForHealth(_adapterOverride || getAdapter(exchange), healthMonitor);

  // The stopped fund's open orders, from its saved position: body TPs (sell),
  // pending entries and ladder entries (buy). orderId -> { type, price, size,
  // placedAt, status }. Rebuilt from each fresh read of the saved position;
  // an order keeps the status the WS feed last reported for it.
  /** @type {Map<string, {type: string, price: number, size: number, placedAt: number, status: string, bodyId?: string, sizeUsdc?: number}>} */
  let trackedOrders = new Map();

  const trackPersistedOrders = (pos) => {
    const next = new Map();
    const add = (orderId, order) => {
      if (!orderId || next.has(orderId)) return;
      next.set(orderId, { ...order, status: trackedOrders.get(orderId)?.status || 'open' });
    };
    for (const body of (pos?.celestialBodies || [])) {
      add(body.tpOrderId, {
        type: 'body_tp',
        price: body.tpPrice || 0,
        size: body.assetOnOrder || body.assetQty || 0,
        placedAt: body.lastMergedAt || body.createdAt || Date.now(),
        bodyId: body.id,
      });
    }
    for (const [entries, type] of [[pos?.pendingEntryOrders, 'entry'], [pos?.pendingLadderOrders, 'ladder_entry']]) {
      for (const e of (entries || [])) {
        add(e.orderId, { type, price: e.price || 0, size: e.assetQty || 0, sizeUsdc: e.sizeUsdc, placedAt: e.placedAt || Date.now() });
      }
    }
    trackedOrders = next;
  };

  /** Drop every tracked order and force the next live tick to re-seed them. */
  const forgetPersistedOrders = () => {
    trackedOrders = new Map();
    hasTrackedPersistedOrders = false;
  };

  /**
   * WS order update (the Coinbase user channel). Marks a tracked order that
   * filled or was cancelled so the status stops listing it as open. Nothing is
   * written: the next engine start books the fill from the exchange.
   */
  const onOrderUpdate = (data) => {
    const order = trackedOrders.get(data?.orderId);
    if (!order || !isTerminalStatus(data)) return;
    order.status = isFilledStatus(data) ? 'filled' : 'cancelled';
  };

  /** Tracked orders still open. */
  const getOpenOrders = () => [...trackedOrders]
    .filter(([, order]) => order.status === 'open')
    .map(([orderId, order]) => ({ orderId, ...order }));

  /**
   * A tracked order's status ('open' / 'filled' / 'cancelled'), or null when
   * it is not tracked. The stopped-fund status uses it to drop orders the WS
   * feed has reported closed.
   * @param {string} orderId
   */
  const getOrderStatus = (orderId) => trackedOrders.get(orderId)?.status ?? null;

  /**
   * Update volatility metrics via REST API
   */
  const updateMetrics = async (adapter, productId) => {
    // A failed fetch keeps the prior metrics; the health monitor records the error.
    const { candles1m, candles5m } = await candleWindow.refresh(adapter, productId)
      .catch(() => ({ candles1m: [], candles5m: [] }));

    const config = getRegimeConfig(exchange, resolvedPair);
    applyMarketMetrics(marketState, candles1m, candles5m, config);

    // Classify once per refresh with the latest price + metrics. Same call
    // shape as the live engine (regime-engine.js updateMetrics): classify
    // reads lastPrice/atr1m/realizedVol/volBaseline/vwap from marketState.
    if (regimeDetector && marketState.atr1m > 0) {
      regimeDetector.classify(marketState);

      const mode = regimeDetector.getMode();
      if (mode !== regimeState.mode) {
        regimeState.mode = mode;
        regimeState.since = Date.now();
        regimeState.reason = `Detected via market data service`;
      }
    }
  };

  /**
   * Stop the market data service
   */
  const stop = () => {
    if (metricsUpdateInterval) {
      clearInterval(metricsUpdateInterval);
      metricsUpdateInterval = null;
    }
    // A later start() must fetch with its own adapter, not join this run.
    metricsInFlight = null;
    candleWindow.reset();

    if (wsFeed) {
      wsFeed.disconnect();
      wsFeed = null;
    }

    // This service is stopped when the fund's engine takes over (regime:start
    // handover) or the fund is torn down, so this is the "starts running"
    // eviction point. An entry for a fund that is removed instead is swept by
    // the cache's own abandoned-entry pruning, so the map stays at one entry
    // per live fund file.
    evictFundRegimeStateReadOnly(exchange, resolvedPair);

    isConnected = false;
    logger.info(`📊 [${exchange}] Market data service stopped`);
  };

  /**
   * Compute trade flow imbalance for a given time window
   * @param {number} windowMs - Window size in milliseconds
   * @returns {{ buyVolume: number, sellVolume: number, imbalance: number, tradeCount: number }}
   */
  const computeTradeFlow = (windowMs) => {
    const cutoff = Date.now() - windowMs
    let buyVolume = 0
    let sellVolume = 0
    let tradeCount = 0

    for (let i = tradeFlowWindow.length - 1; i >= tradeFlowHead; i--) {
      const t = tradeFlowWindow[i]
      if (t.timestamp < cutoff) break
      if (t.side === 'buy') buyVolume += t.size
      else sellVolume += t.size
      tradeCount++
    }

    const total = buyVolume + sellVolume
    const imbalance = total > 0 ? (buyVolume - sellVolume) / total : 0
    return { buyVolume, sellVolume, imbalance, tradeCount }
  }

  /**
   * Get current market state
   */
  const getMarketState = () => {
    const flow60 = computeTradeFlow(60_000)
    const flow300 = computeTradeFlow(300_000)

    return {
      ...marketState,
      connected: isConnected,
      tradeFlow: {
        imbalance60s: flow60.imbalance,
        imbalance300s: flow300.imbalance,
        buyVolume60s: flow60.buyVolume,
        sellVolume60s: flow60.sellVolume,
        tradeCount60s: flow60.tradeCount,
        updatedAt: Date.now(),
      },
    }
  };

  /**
   * Get current regime state
   */
  const getRegimeState = () => ({
    ...regimeState,
  });

  /**
   * Get full status
   */
  const getStatus = () => ({
    connected: isConnected,
    market: getMarketState(),
    regime: getRegimeState(),
    openOrders: getOpenOrders(),
  });

  /**
   * Set callback for status updates (used by the realtime bus)
   * @param {((status: Object) => void) | null} callback
   * @param {StatusUpdateOptions} [options]
   */
  const setOnStatusUpdate = (callback, options = {}) => {
    onStatusUpdateCallback = callback;
    statusOptions = options;
  };

  return {
    start,
    stop,
    getMarketState,
    getStatus,
    getOpenOrders,
    getOrderStatus,
    setOnStatusUpdate,
    // Health state (issue #228) — null until start() creates the monitor (or
    // a test injects one via _test.injectHealthMonitor).
    // `userChannel` ('subscribed' | 'degraded' | null when not configured)
    // surfaces lost real-time fill detection on the user channel (issue #1382).
    getHealthState: () => (healthMonitor
      ? { ...healthMonitor.getState(), userChannel: wsFeed?.getStatus?.().userChannel ?? null }
      : null),
    // Test hooks: drive the feed callbacks without spinning up the WS feed.
    _test: {
      onOrderUpdate,
      trackPersistedOrders,
      handleTicker,
      handleTrade,
      computeTradeFlow,
      getTradeFlowStorage: () => ({
        head: tradeFlowHead,
        backingLength: tradeFlowWindow.length,
        rows: tradeFlowWindow.slice(tradeFlowHead),
      }),
      updateMetrics,
      marketState,
      regimeState,
      injectAdapter: (a) => { _adapterOverride = a; },
      injectRegimeDetector: (d) => { regimeDetector = d; },
      injectHealthMonitor: (hm) => { healthMonitor = hm; },
      injectWsFeed: (feed) => { wsFeed = feed; },
      getActiveAdapter,
    },
  };
};

// The registry (one service per fund, start / stop) is built once per
// load of this module and re-exported, so callers and test stubs keep one
// module to import from.
const {
  getActiveMarketDataFunds, drainMarketDataStarts,
  startMarketDataService, stopMarketDataService,
  getMarketDataService, stopAllMarketDataServices,
} = createMarketDataRegistry({ createMarketDataService, isSupported, serviceKey });

module.exports = {
  createMarketDataService,
  getActiveMarketDataFunds,
  drainMarketDataStarts,
  startMarketDataService,
  stopMarketDataService,
  getMarketDataService,
  stopAllMarketDataServices,
};
