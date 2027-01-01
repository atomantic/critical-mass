// @ts-check
const path = require('node:path');
const { createContextLogger } = require('../logger');
const { getUpDownConfig, setUpDownPriceSourceAsync, getDefaultPair } = require('../config/config-utils');
const { isMaintenanceActive } = require('../backup/restore-maintenance');
const { createBtcTickListener } = require('../btc-tick-filter');
const { createTradeLog } = require('./trade-log');
const { createVisionClient } = require('./vision-client');
const { createScorecardJournalReader } = require('./scorecard-journal-reader');
const { scorecardDirFor } = require('./scorecard');
const { summarizeUpDown } = require('./health');
const { updownLifecycle, upDipLifecycle } = require('./gateway-lifecycle');
const registerRoutes = require('../routes/updown-routes');
const { createUpDownService } = require('./updown-service');
const { createPriceSources } = require('./price-source');
const { createCryptocomCandles } = require('./cryptocom-candles');
const { createUpDipPaper } = require('./up-dip-paper');
const { SWING_DIP_PARAMS, SWING_BACKTEST_METHOD, createSwingDipRule } = require('./swing-dip-setup');
const { createUpDipHeld } = require('./up-dip-held');
const { createAppQuotes } = require('./app-quotes');
const { DAILY_TREND_PARAMS, createDailyTrendEntryFilter } = require('./up-dip-trend-filter');

const registerFeatureRoutes = (app, deps) => registerRoutes(app, {
  ...deps,
  tradeLog: createTradeLog({ path: path.join(deps.DATA_DIR, 'updown-trades.json'), writeJSON: deps.writeJSON, writeJSONAsync: deps.writeJSONAsync }),
  visionClient: createVisionClient({ providers: deps.providers }),
  readScorecardAnalysis: deps.readScorecardAnalysis ?? createScorecardJournalReader(deps.scorecardDir ?? scorecardDirFor(deps.DATA_DIR)),
});

const createFeature = (ctx, built) => {
  const { io, candleCache, readJSON, writeJSON, writeJSONAsync, asyncJsonWriter, DATA_DIR, providers, track, log } = ctx;
  // One directory for the journal writer (the service) and the analysis reader (the routes).
  const scorecardDir = ctx.scorecardDir ?? scorecardDirFor(DATA_DIR);
  const btcFeedService = built.get('btc-feed').service;
  // UpDown prices from Coinbase (the shared candle cache) or the Crypto.com index with
  // BTC_USD trade volume; the other venue is the chart overlay, never a fallback. The
  // same Crypto.com candles feed the Up dip books, with Coinbase as a second witness
  // for bound touches: one engine seeds and polls. The books replay the seeded minutes,
  // so they read them once Coinbase has confirmed them (or two minutes have passed).
  const cryptocomCandles = createCryptocomCandles({
    subscribeIndex: btcFeedService.subscribeIndex,
    subscribeTrades: btcFeedService.subscribeTrades,
    getTradeCoverage: btcFeedService.getTradeCoverage,
    getCoinbaseMinute: btcFeedService.getCoinbaseMinute,
    DATA_DIR,
    logger: createContextLogger({ module: 'cryptocom-candles' }),
  });
  // Share the app's recorded spreads between scorecard entries and the Up-dip books.
  const upDipLogger = createContextLogger({ module: 'up-dip' });
  const appQuotes = createAppQuotes({
    statePath: path.join(DATA_DIR, 'updown', 'app-quotes.json'),
    readJSON,
    writeJSON,
    asyncJsonWriter,
    getLatest: btcFeedService.getLatest,
    logger: upDipLogger,
  });
  const getUpDipHalfSpread = (range) => appQuotes.halfSpread(range).value;
  const getUpDipHalfSpreadAsync = async (range) => (await appQuotes.halfSpreadAsync(range)).value;
  const updownService = createUpDownService(io, {
    readJSON, writeJSON, asyncJsonWriter, DATA_DIR, scorecardDir,
    priceSources: createPriceSources({ candleCache, cryptocomCandles }),
    // An unreadable setting throws its reason, so UpDown can log and report why it holds.
    getPriceSource: () => {
      const { priceSource, error } = getUpDownConfig();
      if (error) throw new Error(error);
      return priceSource;
    },
    setPriceSource: setUpDownPriceSourceAsync,
    isMaintenanceActive,
    getContractHalfSpread: getUpDipHalfSpread,
    // Built below; read when a reset is requested.
    upDipBooks: () => ({ main: upDipPaper, shadow: upDipShadow, swing: upDipSwing }),
  });
  btcFeedService.subscribeIndex(({ value, timestamp }) => updownService.handlePriceTick(value, timestamp, 'cryptocom'));
  let lastCoinbaseTickAt = 0;
  btcFeedService.subscribeCoinbaseTrades?.(({ price, size, timestamp }) => {
    candleCache?.processTrade?.('coinbase', price, timestamp, size);
    // The gateway's own keyless stream is the live price, so UpDown runs with the engine stopped.
    // One tick a second, the old engine cadence: every trade would overflow the momentum buffer.
    const now = Date.now();
    if (now - lastCoinbaseTickAt < 1_000) return;
    lastCoinbaseTickAt = now;
    updownService.handlePriceTick(price, timestamp, 'coinbase');
  });

  // Paper-only Up dip recommendations (no order paths): Crypto.com index candles, the app's
  // spread and listed contracts, with Coinbase as a second witness for bound touches.
  const getCoinbaseCandles = (tf) => (candleCache.isSeeded('coinbase') ? candleCache.getCandles('coinbase', tf) : []);
  const upDipArchiveDir = path.join(DATA_DIR, 'updown', 'archive');
  // The operator's own contract, entered by hand: exit advice only, no order paths.
  const upDipHeld = createUpDipHeld({
    getCandles: cryptocomCandles.getWitnessedCandles,
    getCoinbaseCandles,
    getHalfSpread: getUpDipHalfSpread,
    getHalfSpreadAsync: getUpDipHalfSpreadAsync,
    statePath: path.join(DATA_DIR, 'updown', 'up-dip-held.json'),
    readJSON,
    writeJSON,
    asyncJsonWriter,
    logger: upDipLogger,
    onChange: () => io.to('updown').emit('updown:up-dip', {}),
  });
  const upDipPaper = createUpDipPaper({
    getCandles: cryptocomCandles.getWitnessedCandles,
    getHalfSpread: getUpDipHalfSpread,
    getHalfSpreadAsync: getUpDipHalfSpreadAsync,
    pick: appQuotes.pick,
    archiveDir: upDipArchiveDir,
    statePath: path.join(DATA_DIR, 'updown', 'up-dip-paper.json'),
    backtestPath: path.join(DATA_DIR, 'updown', 'backtest', 'up-dip-report.json'),
    writeJSON,
    asyncJsonWriter,
    logger: createContextLogger({ module: 'up-dip-paper' }),
    onChange: () => {
      upDipHeld.observe();
      io.to('updown').emit('updown:up-dip', {});
    },
  });
  // SHADOW paper book: same rule plus the daily-trend stand-aside filter (chosen after
  // seeing held-out results, so it is under live test). Separate state file; the base
  // book above is untouched. UPDOWN_SHADOW_MAX_BELOW_SMA_PCT overrides the 4% default
  // (0 = stand aside whenever below the average; unset or blank keeps the default).
  const shadowMaxBelowRaw = process.env.UPDOWN_SHADOW_MAX_BELOW_SMA_PCT?.trim();
  const shadowMaxBelowPct = shadowMaxBelowRaw ? Number(shadowMaxBelowRaw) : NaN;
  const upDipShadow = createUpDipPaper({
    getCandles: cryptocomCandles.getWitnessedCandles,
    getHalfSpread: getUpDipHalfSpread,
    getHalfSpreadAsync: getUpDipHalfSpreadAsync,
    pick: appQuotes.pick,
    archiveDir: upDipArchiveDir,
    statePath: path.join(DATA_DIR, 'updown', 'up-dip-paper-shadow.json'),
    writeJSON,
    asyncJsonWriter,
    logger: createContextLogger({ module: 'up-dip-shadow' }),
    label: 'up-dip shadow',
    entryFilter: createDailyTrendEntryFilter({
      ...DAILY_TREND_PARAMS,
      ...(Number.isFinite(shadowMaxBelowPct) && shadowMaxBelowPct >= 0 ? { maxBelowSmaPct: shadowMaxBelowPct } : {}),
    }),
    onChange: () => io.to('updown').emit('updown:up-dip', {}),
  });
  // SWING paper book: the flush dip held for days on one contract, its floor the stop and
  // its ceiling the win (swing-dip-setup.js), with the shadow book's daily-trend filter.
  const upDipSwing = createUpDipPaper({
    getCandles: cryptocomCandles.getWitnessedCandles,
    getHalfSpread: getUpDipHalfSpread,
    getHalfSpreadAsync: getUpDipHalfSpreadAsync,
    pick: appQuotes.pick,
    archiveDir: upDipArchiveDir,
    statePath: path.join(DATA_DIR, 'updown', 'up-dip-paper-swing.json'),
    backtestPath: path.join(DATA_DIR, 'updown', 'backtest', 'swing-dip-report.json'),
    backtestMethod: SWING_BACKTEST_METHOD,
    writeJSON,
    asyncJsonWriter,
    logger: createContextLogger({ module: 'up-dip-swing' }),
    label: 'up-dip swing',
    params: SWING_DIP_PARAMS,
    rule: createSwingDipRule({ params: SWING_DIP_PARAMS }),
    entryFilter: createDailyTrendEntryFilter(DAILY_TREND_PARAMS),
    onChange: () => io.to('updown').emit('updown:up-dip', {}),
  });

  ctx.onIpcEvent(createBtcTickListener({ getDefaultPair, candleCache }));
  return {
    name: 'updown', room: 'updown',
    routes: (app) => registerFeatureRoutes(app, {
      io, DATA_DIR, scorecardDir, providers, updownService, upDipPaper, upDipShadow, upDipSwing, upDipHeld, appQuotes, cryptocomCandles, writeJSON, writeJSONAsync,
    }),
    ...updownLifecycle(updownService, {
      isMaintenanceActive, track, log,
      flushers: [
        ...(typeof appQuotes?.flush === 'function' ? [/** @type {const} */ (['UpDown app quotes', () => appQuotes.flush()])] : []),
        ...(typeof upDipHeld?.flush === 'function' ? [/** @type {const} */ (['UpDown held contract', () => upDipHeld.flush()])] : []),
      ],
    }),
    consumers: [upDipLifecycle({ upDipPaper, upDipShadow, upDipSwing, cryptocomCandles }, isMaintenanceActive)],
    health: () => summarizeUpDown(updownService.getHealthStatus()),
  };
};

module.exports = { createFeature, registerFeatureRoutes };
