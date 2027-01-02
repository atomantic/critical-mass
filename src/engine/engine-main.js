// @ts-check
/**
 * Crypto Exchange Engine
 *
 * The body of the PM2 exchange engine process (entry: engines/exchange-engine.js),
 * which runs a single exchange's:
 * - Regime engine (buy/sell cycle management)
 * - Market data service (WebSocket price feeds, ATR, regime detection)
 * - Chart data buffer
 * - IPC WebSocket server for communication with the gateway
 *
 * Set EXCHANGE_NAME env var to select which exchange this process manages.
 * PM2 sets EXCHANGE_NAME and EXCHANGE_IPC_PORT for each engine process.
 * The `regime:*` IPC request handlers live in src/ipc/regime-ipc-handlers.js.
 *
 * The gateway (server.js) connects as an IPC client and forwards:
 * - Realtime bus events from the engine (regime:status, trade:event, etc.)
 * - Regime control commands from the admin UI (start/stop/pause/resume/etc.)
 *
 * Requiring this module only loads dependencies; `runEngine` starts everything.
 */

const fs = require('node:fs');
const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const { statusDemandFor } = require('../ipc/status-demand');
const { isBtcFeedTick } = require('../btc-tick-filter');
const { createContextLogger } = require('../logger');
const {
  initializeConfig,
  getFundConfig,
  getRegimeConfig,
  getFundsForExchange,
  getDefaultPair,
  resolveConfiguredPair,
  isDryRunFund,
} = require('../config/config-utils');
const dryRunState = require('./dry-run-state');
const { createRegimeEngine } = require('../regime/regime-engine');
const {
  startMarketDataService,
  getActiveMarketDataFunds,
  drainMarketDataStarts,
  stopAllMarketDataServices,
  getMarketDataService,
  stopMarketDataService,
} = require('./market-data-service');
const { getChartDataBuffer, getChartData, removeChartDataBuffer, shutdownAllBuffers, resumeAllBuffers, removeAllChartDataBuffers } = require('../storage/chart-data-buffer');
const { createFillLedger, getFillLedgerPath } = require('../ledger/fill-ledger');
const { parseFillsQuery } = require('../ledger/transactions-regime-query');
const { createManualTradeImporter } = require('../ledger/manual-trade-import');
const { createPendingManualTradeSettler } = require('../ledger/manual-trade-watch');
const { createUnaccountedFillsJobs } = require('../ledger/unaccounted-fills-jobs');
const { createIPCServer } = require('../ipc/ipc-server');
const { registerRegimeIpcHandlers } = require('../ipc/regime-ipc-handlers');
const { createRealtimeProxy, forwardTradeEvents } = require('../ipc/realtime-proxy');
const { saveRegimeRunningFlag, shouldAutoResumeRegime, fundKey, fundLabel, readBooleanFlag } = require('../shared-utils');
const { registerEngineBackupHandlers } = require('./engine-backup-window');
const { drainPendingWrites } = require('../storage/pending-writes');
const { createEngineStopAllHandler } = require('./engine-stop-all');
const { getEngineMaintenance, setEngineRestoreQuiescing } = require('./engine-maintenance');
const { registerEngineLifecycleHandlers } = require('./engine-lifecycle-handlers');
const { withStartState } = require('./fund-start-supervisor');
const { registerEngineRecalculateHandler } = require('./engine-recalculate-handler');
const { createStoppedFundWriteFence } = require('./stopped-fund-write-fence');
const { guardCurrentLayout } = require('../config/layout-preflight');
const { guardIncompleteRestore } = require('../backup/restore-apply');
const { recoverDcaImport } = require('../dca-legacy/dca-conversion-transaction');
const { LIFECYCLE, closeDrainedEmptyPosition, loadFundRegimeState, loadFundRegimeStateReadOnlySafe, loadRegimeStateSafe, saveFundRegimeState } = require('../regime/regime-state-store');
const { getAdapter } = require('../adapters');
const { getExchangeKeysPath } = require('../config/fund-paths');
const { scrubSecretText } = require('../gateway/ai-security');
const { registerProcessGuards } = require('./process-guard');
const { resolveIpcPort } = require('./ipc-port-defaults');
const { createEngineShutdown } = require('./engine-shutdown');

/**
 * Build a context logger for one engine operation.
 *
 * The engine's handlers are keyed by fund (exchange + pair), so the stable
 * trading context is derived per call site rather than bound once. `pair` is
 * omitted for process-level events (startup banner, shutdown) that belong to
 * no single fund — JSON.stringify drops undefined keys.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Trading pair the event belongs to
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const engineLogger = (exchange, pair) => createContextLogger({
  module: 'exchange-engine',
  exchange,
  pair,
});

// Must cover the bounded pre-stop joins plus FILL_DRAIN_MS (the shared flash-
// cancel/in-flight-fill drain in regime-engine stop()) and the post-stop process
// drain, and stay below `kill_timeout` for the engines in ecosystem.config.cjs.
// Kept a literal (and exported): tests/pm2-kill-timeout.test.js reads it.
const SHUTDOWN_WATCHDOG_MS = 22000;

/**
 * Start the exchange engine: bind the IPC server, run startup recovery, resume
 * funds, and install the shutdown handlers and process guards.
 * @param {{ proc?: Pick<NodeJS.Process, 'env' | 'on' | 'exit'> }} [options] - Process to read env from and attach handlers to
 * @returns {Promise<void>} Settles once startup finished (a failure is logged and exits the process with code 1)
 */
const runEngine = ({ proc = process } = {}) => {
  // ============ Configuration ============

  const EXCHANGE_NAME = proc.env.EXCHANGE_NAME || 'coinbase';
  // Standalone runs may set the exchange-specific port or use the registered default.
  const IPC_PORT = parseInt(proc.env.EXCHANGE_IPC_PORT, 10) || resolveIpcPort(EXCHANGE_NAME);
  const ENGINE_NAME = `cm-${EXCHANGE_NAME}`;

  // ============ IPC Server ============

  const ipcServer = createIPCServer(IPC_PORT, ENGINE_NAME, {
    redactHandlerError: (message, exchange) => {
      const resolvedExchange = (exchange || EXCHANGE_NAME).toLowerCase();
      const adapter = getAdapter(resolvedExchange);
      let credentials;
      try {
        credentials = adapter.loadCredentials();
      } catch (error) {
        // No key file means there are no exchange secrets to redact. Check the
        // adapter's canonical path and only treat a definite ENOENT as empty;
        // unreadable files, malformed JSON, and other lookup failures stay
        // fail-closed so a possibly present secret is never relayed.
        try {
          fs.lstatSync(getExchangeKeysPath(resolvedExchange));
          throw error;
        } catch (statError) {
          if (statError?.code !== 'ENOENT') throw error;
        }
        credentials = { apiKey: '', apiSecret: '' };
      }
      return scrubSecretText(message, [credentials.apiKey, credentials.apiSecret])
        .replace(/\r?\n\s*at\s[\s\S]*$/, '');
    },
  });
  const ioProxy = createRealtimeProxy(ipcServer);
  forwardTradeEvents(ipcServer);

  // ============ Engine State ============
  //
  // Each fund (exchange + pair) has its own regime engine instance and its own
  // standalone fill ledger. Maps are keyed by `${exchange}::${pair}` so multiple
  // funds can coexist within the same engine process.

  /** Resolve IPC pairs to configured funds before they reach engine state or disk. */
  const resolvePair = (exchange, pair) => {
    const resolved = resolveConfiguredPair(exchange, pair);
    if (resolved.error) throw new Error(resolved.error);
    return resolved.pair;
  };

  /** @type {Map<string, Object>} Active regime engines keyed by `${exchange}::${pair}` */
  const regimeEngines = new Map();

  /** @type {Map<string, {ledger: Object, mtimeMs: number, size: number}>} Cached standalone fill ledgers keyed by `${exchange}::${pair}` */
  const standaloneLedgers = new Map();

  const getStandaloneLedger = (exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const key = fundKey(exchange, resolvedPair);
    const filePath = getFillLedgerPath(exchange, resolvedPair);
    let mtimeMs = 0;
    let size = 0;
    try {
      const stat = fs.statSync(filePath);
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        engineLogger(exchange, resolvedPair).error(`❌ [${exchange}/${resolvedPair}] Fill ledger stat failed: ${err.message}`, { error: err.message });
        throw new Error(`Fill ledger read failed for ${exchange}/${resolvedPair} — see engine logs for details`);
      }
    }
    const cached = standaloneLedgers.get(key);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.ledger;

    const fundConfig = getFundConfig(exchange, resolvedPair);
    // createFillLedger loads the ledger during construction and refuses a
    // corrupt cold-start file so a later persist cannot overwrite recovery data.
    // Log full detail server-side and keep filesystem internals out of IPC.
    let ledger;
    try {
      ledger = createFillLedger(exchange, fundConfig?.productId, resolvedPair);
    } catch (err) {
      engineLogger(exchange, resolvedPair).error(`❌ [${exchange}/${resolvedPair}] Fill ledger init failed: ${err.message}`, { error: err.message });
      throw new Error(`Fill ledger init failed for ${exchange}/${resolvedPair} — see engine logs for details`);
    }
    standaloneLedgers.set(key, { ledger, mtimeMs, size });
    return ledger;
  };

  const invalidateStandaloneLedger = (exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    standaloneLedgers.delete(fundKey(exchange, resolvedPair));
  };

  /** Get the best available fill ledger — engine's own if running, standalone otherwise */
  const getActiveLedger = (exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    if (engine) return engine.getFillLedger();
    invalidateStandaloneLedger(exchange, resolvedPair);
    return getStandaloneLedger(exchange, resolvedPair);
  };

  /** A fund saved as closed has nothing to watch. An unreadable state reads as not closed. */
  const isFundClosed = (exchange, pair) => {
    const state = isDryRunFund(exchange, pair)
      ? dryRunState.peekState(exchange, pair)
      : loadFundRegimeStateReadOnlySafe(exchange, pair).state;
    return state?.position?.lifecycle === LIFECYCLE.CLOSED;
  };

  /**
   * Drop everything this process keeps for a closed or removed fund. The pair is
   * not resolved against config: a removed fund is no longer there. The chart
   * buffer flush comes last, so everything else is gone before the first await.
   */
  const cleanupClosedFund = async (exchange, pair) => {
    stopMarketDataService(exchange, pair);
    standaloneLedgers.delete(fundKey(exchange, pair));
    manualTradeStores.delete(fundKey(exchange, pair));
    await removeChartDataBuffer(exchange, pair);
  };

  // ============ Engine Callbacks ============

  const getStatusDemand = (pair) => statusDemandFor(ipcServer.getStatusDemand(), pair);

  /** Once a second for every fund with a live feed, whether or not its status is built. */
  const recordSample = (exchange, pair, sample) => {
    getChartDataBuffer(exchange, pair).processStatus(sample);
    // The gateway's BTC candles read this price; a streamed status already carries it.
    if (getStatusDemand(pair) !== 'stream' && isBtcFeedTick(exchange, pair, getDefaultPair)) {
      const { lastPrice, volume24h } = sample.market;
      ioProxy.emit('regime:status', { exchange, pair, market: { lastPrice, volume24h } });
    }
  };

  const wireMarketDataCallbacks = (exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const service = getMarketDataService(exchange, resolvedPair);
    if (!service) return;
    service.setOnStatusUpdate((status) => {
      ioProxy.emit('regime:status', { exchange, pair: resolvedPair, status: withStartState(status, getStartStatus(exchange, resolvedPair)) });
    }, {
      onSample: (sample) => recordSample(exchange, resolvedPair, sample),
      getStatusDemand: () => getStatusDemand(resolvedPair),
    });
  };

  /** Push a stopped fund's status now. A blocked start happens once, so it is held for a gateway that has not connected yet. */
  const publishStoppedStatus = (exchange, pair) => {
    const startup = getStartStatus(exchange, pair);
    try {
      const { buildStoppedRegimeStatus } = require('../regime/regime-status');
      const service = getMarketDataService(exchange, pair);
      const live = service?.getStatus();
      const status = buildStoppedRegimeStatus(exchange, pair, {
        market: live?.market ?? null,
        regime: live?.regime ?? null,
        getOrderStatus: service?.getOrderStatus,
        mode: 'STOPPED',
        dryRun: isDryRunFund(exchange, pair),
      });
      ipcServer.broadcast('regime:status', { exchange, pair, status: withStartState(status, startup) }, { hold: startup?.state === 'blocked' });
    } catch (err) {
      // Unreadable saved state: regime:status reports the reason when the dashboard reads it.
      engineLogger(exchange, pair).warn(`⚠️ [${fundLabel(exchange, pair)}] Stopped status not published: ${err.message}`, { error: err.message });
    }
  };

  /**
   * Push a fund's stopped status when its start state changes: a fund that is
   * retrying or blocked may have no market data service to report it.
   */
  const publishStartState = (exchange, pair) => {
    if (!regimeEngines.has(fundKey(exchange, pair))) publishStoppedStatus(exchange, pair);
  };

  // A page that has just opened must not wait for the next tick, and a gateway
  // or first browser that has just connected needs one status of every fund:
  // the gateway reports a lost engine only for funds it has seen.
  ipcServer.onStatusDemand((previous) => {
    const exchange = EXCHANGE_NAME;
    for (const pair of getFundsForExchange(exchange)) {
      const demand = getStatusDemand(pair);
      if (demand === 'none' || (previous && demand === statusDemandFor(previous, pair))) continue;
      const engine = regimeEngines.get(fundKey(exchange, pair));
      // Like a tick: nothing while a fund starts or stops, or has no live feed.
      if (engine?.getHealth().isRunning) ioProxy.emit('regime:status', { exchange, pair, status: engine.getStatus() });
      else if (!engine && getMarketDataService(exchange, pair)) publishStoppedStatus(exchange, pair);
    }
  });

  const startMarketDataServiceWithCallbacks = async (exchange, pair) => {
    const result = await startMarketDataService(exchange, pair);
    if (result?.success) wireMarketDataCallbacks(exchange, pair);
    return result;
  };

  /** Watch a stopped fund's market, without holding up the caller. */
  const startPassiveMarketData = (exchange, pair) => {
    const regimeConfig = getRegimeConfig(exchange, pair);
    if (!regimeConfig || Object.keys(regimeConfig).length === 0 || isFundClosed(exchange, pair)) return;
    const label = fundLabel(exchange, pair);
    const fundLogger = engineLogger(exchange, pair);
    fundLogger.info(`ℹ️ 📊 [${label}] Starting market data service...`);
    startMarketDataServiceWithCallbacks(exchange, pair)
      .catch((err) => {
        fundLogger.warn(`⚠️ [${label}] Failed to start market data service: ${err.message}`, { error: err.message });
      });
  };

  const createEngineCallbacks = (exchange, pair) => ({
    // The shared per-fund store, so the ledger drift sweep sees the same
    // dismissals the Manual Trades handlers write.
    getManualTradeStore: () => getManualTradeStore(exchange, pair),
    settlePendingManualTrades: createPendingManualTradeSettler({
      getStore: () => getManualTradeStore(exchange, pair),
      getImporter: () => createManualTradeImporter({
        exchange,
        pair,
        adapter: getAdapter(exchange),
        fillLedger: getActiveLedger(exchange, pair),
        store: getManualTradeStore(exchange, pair),
        fundConfig: getFundConfig(exchange, pair),
        logger: engineLogger(exchange, pair),
      }),
      logger: engineLogger(exchange, pair),
    }),
    onHealthChange: (mode, reason, denialScope) =>
      ioProxy.emit('regime:health', { exchange, pair, mode, reason, denialScope, message: reason || `Health: ${mode}` }),
    onMarketSample: (sample) => recordSample(exchange, pair, sample),
    getStatusDemand: () => getStatusDemand(pair),
    onStatusUpdate: (status) => {
      ioProxy.emit('regime:status', { exchange, pair, status: withStartState(status, getStartStatus(exchange, pair)) });
    },
    // Fired by the regime engine when a draining fund's TP fills and lifecycle
    // transitions to closed. We stop the engine here (rather than from inside
    // the engine itself) to avoid re-entrancy in the cycle-completion path.
    onLifecycleClosed: async () => {
      const label = fundLabel(exchange, pair);
      const fundLogger = engineLogger(exchange, pair);
      fundLogger.info(`ℹ️ 🛑 [${label}] Lifecycle closed — stopping regime engine`);
      const key = fundKey(exchange, pair);
      const engine = regimeEngines.get(key);
      if (!engine) return;
      try {
        await engine.stop();
      } catch (err) {
        fundLogger.error(`❌ [${label}] Error stopping engine after lifecycle close: ${err.message}`, { error: err.message });
      }
      regimeEngines.delete(key);
      // Operator can reopen and start the fund again later — everything is
      // re-created on demand. Clear the running flag before the chart flush is
      // awaited: a fund restarted during it must keep its own flag.
      saveRegimeRunningFlag(exchange, pair, false);
      await cleanupClosedFund(exchange, pair);
      ioProxy.emit('regime:closed', { exchange, pair, isDryRun: engine.isDryRun });
    },
  });

  // ============ IPC Request Handlers ============

  // Regime engine control — regime:start / regime:stop
  // Extracted to src/engine/engine-lifecycle-handlers.js (issue #504) so the
  // handover ordering around engine stop/start can be tested directly against
  // these production callbacks.
  let backupRecovery;
  const { autoResumeFund, getStartStatus, isStartInFlight, isStopInFlight, cancelStarts, settleStarts } = registerEngineLifecycleHandlers(ipcServer, {
    regimeEngines,
    beforeStop: (key) => backupRecovery?.cancelFund(key),
    beforeCancelAll: () => backupRecovery?.cancelAll(),
    resolvePair,
    fundKey,
    fundLabel,
    logger: engineLogger,
    getFundConfig,
    getAdapter,
    loadFundRegimeState,
    LIFECYCLE,
    createRegimeEngine,
    createEngineCallbacks,
    startMarketDataService: startMarketDataServiceWithCallbacks,
    stopMarketDataService,
    cleanupClosedFund,
    invalidateStandaloneLedger,
    saveRegimeRunningFlag,
    onStartStateChange: publishStartState,
    recoverPendingImport: recoverDcaImport,
    isFundWriting: (exchange, pair) => stoppedFundWrites.isWriting(fundKey(exchange, pair)),
    drainFundWrites: (exchange, pair) => drainPendingWrites(30_000,
      entry => entry.label.startsWith('engine-') && entry.label.endsWith(`:${fundLabel(exchange, pair)}`)),
  });

  // Every operator write to a stopped fund's files goes through this one fence.
  const stoppedFundWrites = createStoppedFundWriteFence({
    regimeEngines, fundKey, fundLabel,
    invalidateStandaloneLedger, isStartInFlight, isStopInFlight,
  });

  // Stop all running regime engines (used by backup restore). The reply is the
  // restore path's proof of writer quiescence, so a fund that failed to stop is
  // reported as failed and stays owned by this process (issue #429).
  backupRecovery = registerEngineBackupHandlers(ipcServer, {
    regimeEngines, getMarketFunds: getActiveMarketDataFunds,
    stopMarketServices: stopAllMarketDataServices, drainMarketStarts: drainMarketDataStarts,
    drainPendingWrites, drainStarts: async () => { await settleStarts(); },
    pauseBuffers: shutdownAllBuffers, resumeBuffers: resumeAllBuffers,
    // A status poll can auto-close a stopped fund during the pause.
    startMarketService: async (exchange, pair) => (isFundClosed(exchange, pair)
      ? { success: true }
      : startMarketDataServiceWithCallbacks(exchange, pair)),
    // A gateway that dies mid-backup can never send backup-resume; the window
    // reopens the held fences and restarts paused producers itself once its
    // only client is gone.
    onGatewayDisconnect: (listener) => ipcServer.onClientDisconnect((remaining) => { if (remaining === 0) listener(); }),
    isShuttingDown: ipcServer.isShuttingDown,
    logger: engineLogger(EXCHANGE_NAME),
  });

  ipcServer.onRequest(IPC_CHANNELS.REGIME_STOP_ALL, createEngineStopAllHandler({
    regimeEngines, cancelStarts, drainPendingWrites,
    stopMarketServices: stopAllMarketDataServices, drainMarketStarts: drainMarketDataStarts,
    clearCaches: async () => { await removeAllChartDataBuffers(); standaloneLedgers.clear(); manualTradeStores.clear(); },
    getMaintenance: getEngineMaintenance, setQuiescing: setEngineRestoreQuiescing,
    logger: engineLogger, label: fundLabel, setRunningFlag: saveRegimeRunningFlag,
  }));

  // regime:recalculate — extracted to src/engine/engine-recalculate-handler.js
  // (issue #505) so the preview-vs-apply / live-vs-stopped selection it
  // enforces can be tested directly against these production callbacks.
  registerEngineRecalculateHandler(ipcServer, {
    regimeEngines,
    resolvePair,
    fundKey,
    readBooleanFlag,
    loadRegimeStateSafe,
    saveFundRegimeState,
    invalidateStandaloneLedger,
    getStandaloneLedger,
    runStoppedFundWrite: stoppedFundWrites.run,
    logger: engineLogger,
  });


  // ============ Manual Trade Tracking ============

  /** @type {Map<string, Object>} Cached manual trade stores keyed by `${exchange}::${pair}` */
  const manualTradeStores = new Map();

  const getManualTradeStore = (exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const key = fundKey(exchange, resolvedPair);
    if (!manualTradeStores.has(key)) {
      const { createManualTradeStore } = require('../ledger/manual-trade-store');
      const store = createManualTradeStore(exchange, resolvedPair);
      store.load();
      manualTradeStores.set(key, store);
    }
    return manualTradeStores.get(key);
  };

  // Manual Trades history reads run as engine-owned jobs (issue #966): a long
  // exchange history (e.g. hundreds of paced Crypto.com pages) outlasts the
  // gateway's IPC deadline, so start/status answer promptly while the scan runs
  // here. A start for a fund+startDate that is already scanning joins that job.
  const unaccountedFillsJobs = createUnaccountedFillsJobs({ logger: engineLogger(EXCHANGE_NAME) });

  registerRegimeIpcHandlers(ipcServer, {
    regimeEngines, resolvePair, fundKey, fundLabel, logger: engineLogger, ioProxy,
    getStartStatus, getStandaloneLedger, getActiveLedger, getManualTradeStore,
    unaccountedFillsJobs,
    getFundConfig, getMarketDataService, getChartData, getAdapter,
    loadRegimeStateSafe, loadFundRegimeStateReadOnlySafe, saveFundRegimeState, closeDrainedEmptyPosition,
    LIFECYCLE, saveRegimeRunningFlag, readBooleanFlag, parseFillsQuery,
    createManualTradeImporter,
    stoppedFundWrites, invalidateStandaloneLedger,
    isStartInFlight, isStopInFlight,
    cleanupClosedFund, startPassiveMarketData,
  });

  // ============ Startup ============

  const startup = async () => {
    const { version } = require('../../package.json');
    const label = EXCHANGE_NAME.charAt(0).toUpperCase() + EXCHANGE_NAME.slice(1);
    const startupLogger = engineLogger(EXCHANGE_NAME);
    startupLogger.info(`ℹ️ \n📡 ${label} Engine v${version}`);
    startupLogger.info(`ℹ️    IPC: ws://127.0.0.1:${IPC_PORT}`);

    const exchange = EXCHANGE_NAME;

    // Own the configured local IPC port before any recovery, migration or fund
    // writer can run. A duplicate process must fail without touching fund data.
    ipcServer.setInitializing(true);
    await ipcServer.start();

    // ===== Interrupted-restore recovery =====
    // Runs before the migration and before any fund loads its ledger or regime
    // state: a crash mid-restore leaves data/ a mixed generation, and resuming a
    // fund on one would trade against another era's accounting (issue #431).
    // A rollback that cannot complete exits the process rather than trading blind.
    guardIncompleteRestore({ processLabel: `${exchange} engine`, exchange, logger: startupLogger });

    guardCurrentLayout({ processLabel: `${exchange} engine`, logger: startupLogger });
    initializeConfig();

    // Auto-resume each fund (exchange + pair) that was running before restart
    const fundsForExchange = getFundsForExchange(exchange);
    for (const fundPair of fundsForExchange) {
      const label = fundLabel(exchange, fundPair);
      const fundLogger = engineLogger(exchange, fundPair);
      const key = fundKey(exchange, fundPair);

      // Finish (or discard) an interrupted DCA import before anything reads
      // this fund's files (issue #860). An unrecoverable journal keeps the fund
      // offline — no auto-resume and no stopped-fund fill writer — so nothing
      // trades or ingests on a mixed import generation.
      try {
        const recovery = recoverDcaImport(exchange, fundPair);
        if (recovery.recovered) {
          fundLogger.warn(`⚠️ [${label}] Interrupted DCA import ${recovery.id} ${recovery.action}`, { importId: recovery.id, action: recovery.action });
        }
      } catch (err) {
        fundLogger.error(`❌ [${label}] DCA import recovery failed — fund stays offline: ${err.message}`, { error: err.message });
        continue;
      }

      // Hand the first attempt to the start supervisor without awaiting it
      // (issue #1554). The supervisor registers the fund's start entry
      // synchronously, so a regime:stop landing mid-attempt is owned by
      // wrapStop and backups quiesce on settleStarts. Awaiting here held the
      // IPC gate closed for every fund's full exchange startup chain in turn.
      if (shouldAutoResumeRegime(exchange, fundPair)) {
        autoResumeFund(exchange, fundPair).catch((err) => {
          fundLogger.error(`❌ [${label}] Auto-resume failed: ${err.message}`, { error: err.message });
        });
      }

      // Start passive market data service for funds whose engine isn't running
      // and that have no supervised start (the entry above exists synchronously).
      if (!regimeEngines.has(key) && !getStartStatus(exchange, fundPair)) {
        startPassiveMarketData(exchange, fundPair);
      }
    }

    // Only the synchronous recovery above (restore, migrations, DCA import
    // journals) holds requests back; in-flight fund starts admit stop/status
    // and backup maintenance, as a manual regime:start already does.
    ipcServer.setInitializing(false);
  };

  const startupDone = startup().catch((err) => {
    engineLogger(EXCHANGE_NAME).error(`❌ Startup failed: ${err.message}`, { error: err.message });
    proc.exit(1);
  });

  // ============ Graceful Shutdown ============

  // Install signal handlers with error handling and watchdog
  const engineShutdown = createEngineShutdown({
    ipcServer,
    regimeEngines,
    cancelStarts,
    settleStarts,
    unaccountedFillsJobs,
    stopMarketServices: stopAllMarketDataServices,
    drainMarketStarts: drainMarketDataStarts,
    drainPendingWrites,
    shutdownAllBuffers,
    logger: engineLogger(EXCHANGE_NAME),
    watchdogMs: SHUTDOWN_WATCHDOG_MS,
  });

  const gracefulShutdown = engineShutdown.shutdown;

  const setupShutdownHandlers = () => {
    proc.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    proc.on('SIGINT', () => gracefulShutdown('SIGINT'));
  };

  setupShutdownHandlers();

  // Last-resort fault reporters (issue #532). The engine process has no notifier
  // of its own — trade events reach Telegram through the gateway's IPC
  // subscription. Drain the outbound frame before exit so the gateway can send
  // the notification even after this process has terminated.
  registerProcessGuards({
    logger: engineLogger(EXCHANGE_NAME),
    source: `${EXCHANGE_NAME}-engine`,
    flush: () => ipcServer.flush(),
  });

  return startupDone;
};

module.exports = { runEngine, SHUTDOWN_WATCHDOG_MS };
