// @ts-check
/**
 * Engine IPC lifecycle handlers: `regime:start` / `regime:stop`.
 *
 * Extracted from engines/exchange-engine.js (issue #504) so the ownership
 * ordering these two handlers enforce can be exercised directly against the
 * real production callbacks instead of only through HTTP-proxy tests (which
 * stub IPC) or isolated service tests (which never invoke these handlers at
 * all). Automatic and manual starts share the same supervision and cleanup.
 * src/engine/engine-main.js is the only production registration, shared by
 * every exchange in src/config/exchanges.js, so every exchange gets the same injected
 * dependencies.
 *
 * The engine is the fund's only fill-ledger writer. The standalone
 * market-data service that watches a stopped fund writes nothing, so a stop
 * drains and flushes the engine before it hands the fund to that service, and
 * a start just stops the service. Fills that land while the fund is stopped
 * are booked by the engine's startup recovery (issue #3060).
 */

const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const configUtils = require('../config/config-utils');
const { tradeEvents } = require('../trade-events');
const dryRunState = require('./dry-run-state');
const { createFundStartSupervisor, isTransientStartError } = require('./fund-start-supervisor');
const {
  parseExpectedDryRun,
  invalidExpectedDryRunResponse,
  modeMismatchResponse,
} = require('./expected-dry-run');

/**
 * @typedef {Object} EngineLifecycleDeps
 * @property {Map<string, Object>} regimeEngines - Active regime engines keyed by `${exchange}::${pair}`
 * @property {(exchange: string, pair: string) => string} resolvePair - Resolves an IPC pair to its configured fund pair; throws on an invalid pair
 * @property {(exchange: string, pair: string) => string} fundKey - Composes the `${exchange}::${pair}` registry key
 * @property {(exchange: string, pair: string) => string} fundLabel - Human-readable `exchange/pair` label for logs
 * @property {(exchange: string, pair: string) => {info: Function, warn: Function, error: Function}} logger - Context logger factory
 * @property {(exchange: string, pair: string) => Object} getFundConfig - Loads merged fund configuration
 * @property {(exchange: string) => {hasValidKeys?: () => boolean}} getAdapter - Exchange adapter factory
 * @property {(exchange: string, pair: string) => {position?: {lifecycle?: string}}} loadFundRegimeState - Loads on-disk regime state for a fund
 * @property {{CLOSED: string}} LIFECYCLE - Fund lifecycle constants
 * @property {(exchange: string, pair: string) => boolean} [isDryRunFund] - Whether the fund runs on paper (defaults to the config check); a dry-run fund's lifecycle is read from its paper state
 * @property {(exchange: string, pair: string, fundConfig: Object, callbacks: Object) => Object} createRegimeEngine - Regime engine factory
 * @property {(exchange: string, pair: string) => Object} createEngineCallbacks - Builds the callbacks handed to a new regime engine
 * @property {(exchange: string, pair: string) => Promise<MarketDataStartResult>} startMarketDataService - Starts the standalone market-data service with status forwarding
 * @property {(exchange: string, pair: string) => void} stopMarketDataService - Stops the fund's standalone market-data service, including a start still in flight
 * @property {(exchange: string, pair: string) => Promise<void>} [cleanupClosedFund] - Drops everything the engine process keeps for a closed fund
 * @property {(exchange: string, pair: string) => void} invalidateStandaloneLedger - Drops the cached standalone fill ledger for a fund
 * @property {(exchange: string, pair: string, isRunning: boolean) => void} saveRegimeRunningFlag - Persists the fund's running flag to disk
 * @property {(exchange: string, pair: string) => {recovered: boolean}} [recoverPendingImport] - Completes/discards an interrupted DCA import; throws when the fund must stay offline (issue #860)
 * @property {(exchange: string, pair: string) => Promise<{drained: boolean}>} [drainFundWrites] - Waits for accepted fund callbacks before releasing ownership
 * @property {(exchange: string, pair: string) => boolean} [isFundWriting] - Whether a stopped-fund ledger write owns the fund's files right now (issue #3057)
 * @property {(fundKey: string) => unknown} [beforeStop] - Cancel/join retained backup recovery before fund stop
 * @property {() => unknown} [beforeCancelAll] - Cancel/join backup recovery before restore or shutdown
 * @property {() => ReturnType<typeof import('./engine-maintenance').refuseDuringMaintenance>} [isPaused] - Retry maintenance gate
 * @property {typeof setTimeout} [setTimer] - Injectable retry timer
 * @property {typeof clearTimeout} [clearTimer] - Injectable retry cancellation
 * @property {(exchange: string, message: string, data: {action: string, pair: string}) => void} [alert] - Operator alert for a fund that does not start (defaults to an `error` trade event)
 * @property {(exchange: string, pair: string) => void} [onStartStateChange] - A fund's start state changed, so its stopped status should be pushed
 */

/**
 * @typedef {Object} MarketDataStartResult
 * @property {boolean} success
 * @property {string} [error]
 * @property {string} [message]
 */

/**
 * Register the `regime:start` and `regime:stop` IPC request handlers on a
 * registry (the engine's IPC server, or any object exposing the same
 * `onRequest(channel, handler)` surface — e.g. a fake registrar in tests).
 *
 * @param {{onRequest: (channel: string, handler: (payload: any, exchange: string, pair: string) => Promise<any>) => void}} registry
 * @param {EngineLifecycleDeps} deps
 */
const registerEngineLifecycleHandlers = (registry, deps) => {
  const {
    regimeEngines,
    resolvePair,
    fundKey,
    fundLabel,
    logger,
    getFundConfig,
    getAdapter,
    loadFundRegimeState,
    LIFECYCLE,
    createRegimeEngine,
    createEngineCallbacks,
    startMarketDataService,
    invalidateStandaloneLedger,
    saveRegimeRunningFlag,
    stopMarketDataService,
    cleanupClosedFund = async () => {},
    drainFundWrites = async () => ({ drained: true }),
    recoverPendingImport = () => ({ recovered: false }),
    isFundWriting = () => false,
    isDryRunFund = configUtils.isDryRunFund,
  } = deps;

  /**
   * Hand a stopped fund to the standalone market-data service, which shows its
   * price, metrics and open orders while it is stopped.
   */
  const startStandaloneConsumer = async (exchange, pair, fundLogger, label) => {
    // A rejected start (e.g. its candle fetch threw) only leaves the stopped
    // fund without live status; the engine has already let go.
    const result = await startMarketDataService(exchange, pair)
      .catch(/** @returns {MarketDataStartResult} */ (err) => ({ success: false, error: err.message }));
    if (!result?.success) {
      fundLogger.warn(`⚠️ [${label}] Standalone market-data-service not available (${result?.error || 'unknown'}) — fund has no WS service while stopped`, { error: result?.error || 'unknown' });
    }
    return result;
  };

  const resolveMode = (exchange, pair) => {
    const key = fundKey(exchange, pair);
    const engine = regimeEngines.get(key);
    if (engine) {
      const engineDryRun = engine.isDryRun !== undefined
        ? Boolean(engine.isDryRun)
        : (engine.getStatus?.()?.isDryRun !== undefined ? Boolean(engine.getStatus().isDryRun) : null);
      if (engineDryRun !== null) {
        return { actualDryRun: engineDryRun, fundConfig: null };
      }
    }
    const fundConfig = getFundConfig(exchange, pair);
    const actualDryRun = fundConfig && Object.hasOwn(fundConfig, 'dryRun')
      ? fundConfig.dryRun === true
      : Boolean(isDryRunFund(exchange, pair));
    return { actualDryRun, fundConfig };
  };

  const startAttempt = async (payload, exchange, pair, isCurrent, verifiedFundConfig = null) => {
    const resolvedPair = resolvePair(exchange, pair);
    const key = fundKey(exchange, resolvedPair);
    const label = fundLabel(exchange, resolvedPair);
    const fundLogger = logger(exchange, resolvedPair);

    const { value: expectedDryRun, error: expectedDryRunError } = parseExpectedDryRun(payload?.expectedDryRun);
    if (expectedDryRunError) {
      return invalidExpectedDryRunResponse(exchange, resolvedPair, expectedDryRunError);
    }

    if (regimeEngines.has(key)) {
      return { success: false, error: 'Regime engine already running for this fund' };
    }

    // A stopped-fund write is rewriting this fund's files (#3057): the engine
    // may not load them until it finishes.
    if (isFundWriting(exchange, resolvedPair)) {
      return { success: false, error: 'A ledger write is in progress for this fund — click Start again once it finishes', retryable: true };
    }

    // When the caller confirmed a specific mode (Dry-Run vs Live), reuse the
    // authoritative fundConfig snapshot verified by the supervisor (or load it
    // once before any side effects) so a concurrent config write while queued
    // cannot flip Dry-Run -> Live between confirmation and admission.
    /** @type {Record<string, any> | null} */
    let preloadedFundConfig = verifiedFundConfig ?? null;
    if (expectedDryRun !== null) {
      if (!preloadedFundConfig) {
        preloadedFundConfig = getFundConfig(exchange, resolvedPair);
      }
      const actualDryRun = preloadedFundConfig && Object.hasOwn(preloadedFundConfig, 'dryRun')
        ? preloadedFundConfig.dryRun === true
        : Boolean(isDryRunFund(exchange, resolvedPair));
      if (actualDryRun !== expectedDryRun) {
        return modeMismatchResponse(exchange, resolvedPair, actualDryRun, expectedDryRun);
      }
    }

    // Never trade on a mixed DCA-import generation (issue #860): complete or
    // discard an interrupted import first, and stay down if that is unsafe.
    try {
      recoverPendingImport(exchange, resolvedPair);
    } catch (err) {
      fundLogger.error(`❌ [${label}] DCA import recovery failed on regime:start: ${err.message}`, { error: err.message });
      return { success: false, error: `An interrupted DCA import for ${exchange}/${resolvedPair} could not be recovered — see engine logs for details`, needsOperator: true };
    }

    // Refuse to start a closed fund — operator must reopen it first.
    // A dry-run fund keeps its lifecycle on the paper position, never in the live file (#2664).
    const startDryRun = preloadedFundConfig && Object.hasOwn(preloadedFundConfig, 'dryRun')
      ? preloadedFundConfig.dryRun === true
      : isDryRunFund(exchange, resolvedPair);
    const savedState = startDryRun
      ? dryRunState.peekState(exchange, resolvedPair)
      : loadFundRegimeState(exchange, resolvedPair);
    if (savedState?.position?.lifecycle === LIFECYCLE.CLOSED) {
      saveRegimeRunningFlag(exchange, resolvedPair, false);
      return { success: false, error: 'Fund is closed — click Reopen in the fund header, then Start', needsOperator: true };
    }

    const adapter = getAdapter(exchange);

    if (!adapter.hasValidKeys()) {
      return { success: false, error: 'API keys not configured for this exchange', needsOperator: true };
    }

    // The engine streams its own status; the standalone service steps aside.
    stopMarketDataService(exchange, resolvedPair);
    invalidateStandaloneLedger(exchange, resolvedPair);
    // Any exit that leaves the fund stopped hands it back to passive
    // monitoring; the engine object (if any) has been released by then.
    const restoreStandalone = () => startStandaloneConsumer(exchange, resolvedPair, fundLogger, label);
    if (!isCurrent()) {
      await restoreStandalone();
      return { success: false, error: 'Engine start cancelled' };
    }

    // createRegimeEngine builds its fill ledger eagerly in the constructor
    // (regime-engine.js:226). createFillLedger refuses to boot on cold-start
    // corruption, so a corrupt ledger file would otherwise bubble up through
    // the IPC framework. Catch it and return a per-fund failure so other
    // funds in this engine process stay usable. Log full detail server-side
    // and return a sanitized message to the client so we don't leak the
    // absolute ledger path / parser internals across the IPC boundary.
    let engine;
    try {
      const fundConfig = preloadedFundConfig ?? getFundConfig(exchange, resolvedPair);
      engine = createRegimeEngine(exchange, resolvedPair, fundConfig, createEngineCallbacks(exchange, resolvedPair));
    } catch (err) {
      fundLogger.error(`❌ [${label}] Fill ledger init failed on regime:start: ${err.message}`, { error: err.message });
      await restoreStandalone();
      return { success: false, error: `Fill ledger init failed for ${exchange}/${resolvedPair} — see engine logs for details`, needsOperator: true };
    }
    regimeEngines.set(key, engine);

    // Retain registry ownership until teardown has completed. A failed stop
    // must block replacement: the old object may still own callbacks/writers.
    const releaseAttempt = async () => {
      const stopped = await engine.stop();
      if (stopped?.error) throw new Error(stopped.error);
      const drain = await drainFundWrites(exchange, resolvedPair);
      if (!drain.drained) throw new Error('Fund startup writers are still draining');
      if (regimeEngines.get(key) === engine) regimeEngines.delete(key);
      invalidateStandaloneLedger(exchange, resolvedPair);
    };
    let startResult;
    try {
      startResult = await engine.start();
    } catch (err) {
      fundLogger.error(`❌ [${label}] regime:start threw during engine startup: ${err.message}`, { error: err.message });
      startResult = { success: false, error: `Engine startup failed for ${exchange}/${resolvedPair} — see engine logs for details`, retryable: isTransientStartError(err) };
    }
    if (!startResult?.success || startResult.autoClosed || !isCurrent()) {
      try {
        await releaseAttempt();
      } catch (err) {
        fundLogger.error(`❌ [${label}] Failed startup cleanup: ${err.message}`, { error: err.message });
        return { success: false, error: 'Engine cleanup failed — operator action required', needsOperator: true };
      }
      // A closed fund has nothing left to watch (mirrors onLifecycleClosed).
      if (startResult?.autoClosed) await cleanupClosedFund(exchange, resolvedPair);
      else await restoreStandalone();
      if (!isCurrent()) return { success: false, error: 'Engine start cancelled' };
      if (startResult?.autoClosed) {
        saveRegimeRunningFlag(exchange, resolvedPair, false);
        return { success: true, exchange, pair: resolvedPair, autoClosed: true };
      }
      return { ...startResult, success: false, error: startResult?.error || 'Failed to start regime engine' };
    }

    try {
      invalidateStandaloneLedger(exchange, resolvedPair);
      saveRegimeRunningFlag(exchange, resolvedPair, true);
      fundLogger.info(`ℹ️ 🚀 [${label}] Regime engine started`);
      return { success: true, exchange, pair: resolvedPair, status: engine.getStatus() };
    } catch (err) {
      fundLogger.error(`❌ [${label}] Failed startup handover: ${err.message}`, { error: err.message });
      await releaseAttempt();
      await restoreStandalone();
      return { success: false, error: 'Engine startup handover failed — operator action required', needsOperator: true };
    }
  };
  const supervisor = createFundStartSupervisor({
    startAttempt, fundKey, resolvePair, regimeEngines,
    saveRegimeRunningFlag, logger, resolveMode,
    isPaused: deps.isPaused,
    beforeStop: deps.beforeStop, beforeCancelAll: deps.beforeCancelAll,
    setTimer: deps.setTimer, clearTimer: deps.clearTimer,
    alert: deps.alert ?? ((exchange, message, data) => tradeEvents.error(exchange, message, data)),
    onStateChange: deps.onStartStateChange,
  });
  const { startFund, autoResumeFund, resumeAfterBackup } = supervisor;
  registry.onRequest(IPC_CHANNELS.REGIME_START, startFund);

  const stopFund = async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const key = fundKey(exchange, resolvedPair);
    const label = fundLabel(exchange, resolvedPair);
    const fundLogger = logger(exchange, resolvedPair);

    const { value: expectedDryRun, error: expectedDryRunError } = parseExpectedDryRun(payload?.expectedDryRun);
    if (expectedDryRunError) {
      return invalidExpectedDryRunResponse(exchange, resolvedPair, expectedDryRunError);
    }

    const engine = regimeEngines.get(key);
    if (!engine) {
      return { success: false, error: 'Regime engine not running for this fund' };
    }

    if (expectedDryRun !== null) {
      const actualDryRun = engine.isDryRun !== undefined
        ? Boolean(engine.isDryRun)
        : Boolean(engine.getStatus?.()?.isDryRun);
      if (actualDryRun !== expectedDryRun) {
        return modeMismatchResponse(exchange, resolvedPair, actualDryRun, expectedDryRun);
      }
    }

    fundLogger.info(`ℹ️ 🛑 [${label}] Stopping regime engine...`);

    // Close engine admission, wait for every accepted fund mutation, and let
    // stop() flush the final state + ledger. Until that succeeds the engine
    // remains the fund's only ledger writer and stays registered, so a failed
    // drain or flush returns failure with no second consumer started.
    // A drained callback (a metrics tick placing a TP) can finish AFTER stop()
    // saved; publish that final generation as stop-all does, but never flush a
    // partially started, unrecovered engine.
    const wasRunning = engine.getStatus?.().isRunning === true;
    const stopResult = await engine.stop().then(async (result) => {
      if (result?.error) return result;
      const drain = await drainFundWrites(exchange, resolvedPair);
      if (!drain.drained) throw new Error('Fund writers are still draining');
      if (wasRunning) engine.flushForBackup?.();
      return result;
    }).catch((err) => {
      fundLogger.error(`❌ [${label}] Error stopping engine: ${err.message}`, { error: err.message });
      return { error: err.message };
    });

    if (stopResult?.error) {
      return { success: false, error: stopResult.error };
    }

    // The engine is stopped and its final generation is on disk, so record the
    // operator's stop intent before the handover below. That handover waits on
    // candle fetches and can take minutes on a slow exchange; a restart inside
    // it must not leave the fund set to auto-resume (#1552).
    // If this write throws, the stopped engine stays registered with no
    // consumer started, so retrying Stop completes the handover.
    saveRegimeRunningFlag(exchange, resolvedPair, false);

    // The engine stays registered until the standalone service has started,
    // so no replacement start can enter the transfer. A service that cannot
    // start is reported, not fatal — the operator's stop intent takes
    // precedence.
    await startStandaloneConsumer(exchange, resolvedPair, fundLogger, label);

    regimeEngines.delete(key);
    invalidateStandaloneLedger(exchange, resolvedPair);

    fundLogger.info(`ℹ️ ✅ [${label}] Regime engine stopped successfully`);
    return { success: true, exchange, pair: resolvedPair, stopped: true };
  };
  registry.onRequest(IPC_CHANNELS.REGIME_STOP, supervisor.wrapStop(stopFund));
  return { startFund, autoResumeFund, resumeAfterBackup, getStartStatus: supervisor.getStatus,
    isStartInFlight: supervisor.isStarting, isStopInFlight: supervisor.isStopping, cancelStarts: supervisor.cancelAll, settleStarts: supervisor.settle };

};

module.exports = { registerEngineLifecycleHandlers };
