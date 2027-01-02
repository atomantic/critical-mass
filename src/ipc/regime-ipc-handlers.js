// @ts-check
/**
 * Regime IPC request handlers.
 *
 * Registers the gateway -> engine `regime:*` request channels (status, pause,
 * resume, close, reopen, ladder, rollup, body TP, config, fills,
 * dry-run, unaccounted fills, manual trades, dismiss fills, convert DCA, fund
 * removed) on an engine process's IPC server. Extracted verbatim from
 * engines/exchange-engine.js (issue #1325), following the same pattern as
 * registerEngineLifecycleHandlers / registerEngineRecalculateHandler /
 * registerEngineBackupHandlers. The channel names come from IPC_CHANNELS
 * (ipc-protocol.js) so the gateway and engine sides cannot drift.
 */

const fs = require('node:fs');
const configUtils = require('../config/config-utils');
const dryRunState = require('../engine/dry-run-state');
const { withStartState } = require('../engine/fund-start-supervisor');
const regimeStateStore = require('../regime/regime-state-store');
const { describeUnsettledPlacement } = require('../regime/regime-cycle-lifecycle');
const { roundUSDC } = require('../regime/volatility-utils');
const { resolveDepositedCapital, recordCapitalChange } = require('../ledger/deposited-capital');
const { IPC_CHANNELS } = require('./ipc-protocol');
const { EXPORT_PAGE_SIZE, parseAggregateQuery } = require('../ledger/transactions-regime-query');
const { DATA_DIR } = require('../config/paths');
const { PAIR_RE } = require('../config/config-schema');
const { hasRestoreForExchange: hasRestoreJournal } = require('../backup/restore-apply');
const { hasPendingDcaImport } = require('../dca-legacy/dca-conversion-transaction');
const placementIntentStorage = require('../storage/placement-intent-storage');
const { parseSellImport, parseBuyImport, parsePairImport, parseDismissFills, parseTradeIdPayload, parseRetryRecovery } = require('../ledger/manual-trade-input');
const { removeManualTrade } = require('../ledger/manual-trade-removal');
const {
  parseExpectedDryRun,
  invalidExpectedDryRunResponse,
  modeMismatchResponse,
} = require('../engine/expected-dry-run');

/**
 * Validate the operator-selected lower bound before an IPC scan reserves a
 * job slot or reaches an authenticated exchange adapter. No lookback ceiling:
 * a long-running fund may legitimately scan more than a year of history, and
 * the scan route is POST-only so a cross-site page cannot start one.
 * @param {unknown} startDate
 * @returns {{success: true, startTimestampMs: number}|{success: false, error: string}}
 */
const validateUnaccountedFillsStartDate = (startDate) => {
  if (typeof startDate !== 'string' || !startDate.trim()) {
    return { success: false, error: 'startDate is required' };
  }
  const startTimestampMs = new Date(startDate).getTime();
  if (!Number.isFinite(startTimestampMs)) {
    return { success: false, error: 'Invalid startDate format' };
  }
  return { success: true, startTimestampMs };
};

/**
 * @param {Object} ipcServer - IPC server exposing onRequest(channel, handler)
 * @param {Object} deps - Engine-owned state and collaborators (all injected so
 *   the engine process keeps ownership of its maps, caches and logger)
 * @returns {void}
 */
const registerRegimeIpcHandlers = (ipcServer, deps) => {
  const {
    regimeEngines, resolvePair, fundKey, fundLabel, logger, ioProxy,
    getStartStatus, getStandaloneLedger, getActiveLedger, getManualTradeStore,
    unaccountedFillsJobs,
    getFundConfig, getMarketDataService, getChartData, getAdapter,
    loadRegimeStateSafe = regimeStateStore.loadRegimeStateSafe,
    loadFundRegimeStateReadOnlySafe = deps.loadRegimeStateSafe ?? regimeStateStore.loadFundRegimeStateReadOnlySafe,
    saveFundRegimeState = regimeStateStore.saveFundRegimeState,
    hasRegimeStateFile = (ex, p) => fs.existsSync(regimeStateStore.getRegimeStateFile(ex, p)),
    closeDrainedEmptyPosition,
    LIFECYCLE, saveRegimeRunningFlag, readBooleanFlag, parseFillsQuery,
    createManualTradeImporter,
    stoppedFundWrites, invalidateStandaloneLedger,
    cleanupClosedFund = async () => {}, startPassiveMarketData = () => {},
    isStartInFlight, isStopInFlight = () => false, isDcaImportPending = hasPendingDcaImport,
    hasRestoreForExchange = (exchange) => hasRestoreJournal(DATA_DIR, exchange),
    isDryRunFund = configUtils.isDryRunFund,
    describePlacementIntents = placementIntentStorage.describePlacementIntents,
    isBlockingPlacementIntent = placementIntentStorage.isBlockingPlacementIntent,
    resolvePlacementIntent = placementIntentStorage.resolvePlacementIntent,
  } = deps;

  // A stopping engine stays registered while it flushes its final state and
  // hands the fund to the standalone service: nothing may act on it.
  const stopRefusal = (exchange, pair, error) => (isStopInFlight(exchange, pair)
    ? { success: false, retryable: true, statusCode: 409, exchange, pair, error }
    : null);

  /**
   * Register a handler that needs a running regime engine. Resolves the pair,
   * refuses while a stop is in flight, replies "not running" when no engine is
   * registered, otherwise runs `run` and merges its result into a reply
   * carrying exchange, pair and status.
   * @param {string} channel
   * @param {(engine: any, payload: any) => any} run
   */
  const onRunningEngine = (channel, run) => {
    ipcServer.onRequest(channel, async (payload, exchange, pair) => {
      const resolvedPair = resolvePair(exchange, pair);
      const refused = stopRefusal(exchange, resolvedPair, 'Regime engine is stopping — retry once stop completes');
      if (refused) return refused;
      const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
      if (!engine) return { success: false, error: 'Regime engine not running' };
      const result = await run(engine, payload ?? {});
      return { ...result, exchange, pair: resolvedPair, status: result?.status ?? engine.getStatus() };
    });
  };

  const stoppedWriteBlock = (exchange, pair, dryRun) => {
    if (stoppedFundWrites?.isWriting?.(fundKey(exchange, pair))) {
      return 'A stopped-fund write is in progress — retry once it finishes';
    }
    if (!dryRun && isDcaImportPending(exchange, pair)) {
      return 'A DCA import is pending recovery — retry once it finishes';
    }
    return null;
  };

  // The only write in the regime:status path: the engine process owns
  // regime-state.json (the gateway must not write it), so a stopped draining
  // fund with an empty position is closed here, before status is synthesized.
  // When a live fund is draining, re-read fresh uncached state before writing
  // so the close decision never acts on a cached snapshot.
  const autoCloseDrainedFundWhileStopped = (exchange, pair, savedState, dryRun = false) => {
    if (savedState?.position?.lifecycle !== LIFECYCLE.DRAINING
      || isStartInFlight?.(exchange, pair)
      || hasRestoreForExchange(exchange)
      || stoppedWriteBlock(exchange, pair, dryRun)) {
      return { state: savedState, error: null };
    }
    let currentState = savedState;
    if (!dryRun) {
      const fresh = loadRegimeStateSafe(exchange, pair);
      if (fresh.error) return { state: null, error: fresh.error };
      currentState = fresh.state;
      if (currentState?.position?.lifecycle !== LIFECYCLE.DRAINING) {
        return { state: currentState, error: null };
      }
    }
    // peekState returns a shared cached object, so a dry-run fund changes a copy (#2664).
    const position = dryRun && currentState?.position ? { ...currentState.position } : currentState?.position;
    // Only a running engine settles these, and a closed fund cannot start (#3168).
    if (!dryRun && describeUnsettledPlacement(exchange, pair, getManualTradeStore?.(exchange, pair))) {
      return { state: currentState, error: null };
    }
    if (!closeDrainedEmptyPosition(position)) {
      return { state: currentState, error: null };
    }
    const closedState = { ...currentState, position };
    if (dryRun) dryRunState.forceSave(exchange, closedState, pair);
    else saveFundRegimeState(exchange, pair, closedState);
    saveRegimeRunningFlag(exchange, pair, false);
    // Not awaited: the status reply does not wait on the chart flush.
    cleanupClosedFund(exchange, pair).catch((err) => {
      logger(exchange, pair).warn(`⚠️ [${fundLabel(exchange, pair)}] Closed fund cleanup failed: ${err.message}`, { error: err.message });
    });
    ioProxy?.emit('regime:closed', {
      exchange,
      pair,
      isDryRun: dryRun || Boolean(getFundConfig?.(exchange, pair)?.dryRun),
    });
    logger(exchange, pair).info(`ℹ️ 🛑 [${fundLabel(exchange, pair)}] Draining fund has empty position — auto-closed`);
    return { state: closedState, error: null };
  };

  // A dry-run fund's saved position is the paper one; the live file is never opened for it (#2664).
  const loadStoppedState = (exchange, pair, dryRun) => (dryRun
    ? { state: dryRunState.peekState(exchange, pair), error: null }
    : loadFundRegimeStateReadOnlySafe(exchange, pair));

  const stateErrorResponse = (action, exchange, pair, error, startup) => {
    // Report the descriptive repair instruction instead of throwing out of
    // the handler — this is how an operator sees WHY a fund won't boot (#532).
    logger?.(exchange, pair)?.error(
      `❌ [${fundLabel ? fundLabel(exchange, pair) : `${exchange}/${pair}`}] ${action} unavailable — ${error}`,
      { action, error }
    );
    return { success: false, exchange, pair, running: false, status: null, error, startup };
  };

  ipcServer.onRequest(IPC_CHANNELS.REGIME_STATUS, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const key = fundKey(exchange, resolvedPair);
    const engine = regimeEngines.get(key);
    const startup = getStartStatus(exchange, resolvedPair);

    if (!engine) {
      const { buildStoppedRegimeStatus } = require('../regime/regime-status');
      const dryRun = isDryRunFund(exchange, resolvedPair);
      const { state: savedState, error: stateError } = loadStoppedState(exchange, resolvedPair, dryRun);
      if (stateError) return stateErrorResponse(IPC_CHANNELS.REGIME_STATUS, exchange, resolvedPair, stateError, startup);
      const marketService = getMarketDataService(exchange, resolvedPair);
      const serviceStatus = marketService ? marketService.getStatus() : null;

      const { state: resolvedState, error: autoCloseError } = autoCloseDrainedFundWhileStopped(
        exchange, resolvedPair, savedState, dryRun
      );
      if (autoCloseError) return stateErrorResponse(IPC_CHANNELS.REGIME_STATUS, exchange, resolvedPair, autoCloseError, startup);

      // Delegate to the shared stopped/offline status synthesizer (issue #357)
      // so enrichment (P&L re-derivation, APY, pendingOrders, celestial) stays
      // in one place shared with the HTTP gateway and the realtime stream.
      // Uses the read-only cached ledger (issue #183) rather than an uncached
      // instance re-parsed on every stopped status poll.
      const status = buildStoppedRegimeStatus(exchange, resolvedPair, {
        market: serviceStatus?.market || null,
        regime: serviceStatus?.regime || null,
        getOrderStatus: marketService?.getOrderStatus,
        mode: 'STOPPED',
        regimeState: resolvedState,
        dryRun,
      });

      return { success: true, exchange, pair: resolvedPair, running: false, status: withStartState(status, startup), startup };
    }

    const running = !isStopInFlight(exchange, resolvedPair) && (!startup || startup.state === 'running');
    return { success: true, exchange, pair: resolvedPair, running, status: withStartState(engine.getStatus(), startup), startup };
  });

  // The fund list needs only the start state, not a whole status.
  ipcServer.onRequest(IPC_CHANNELS.REGIME_START_STATUS, async (payload, exchange, pair) => ({
    success: true, startup: getStartStatus(exchange, resolvePair(exchange, pair)),
  }));

  // Strictly read-only health probe for GET /api/health: avoids full dashboard
  // status synthesis (P&L, APY, celestial, pendingOrders, placement intents)
  // and stopped-fund side effects.
  ipcServer.onRequest(IPC_CHANNELS.REGIME_HEALTH, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const key = fundKey(exchange, resolvedPair);
    const engine = regimeEngines.get(key);
    const startup = getStartStatus(exchange, resolvedPair);

    if (!engine) {
      const dryRun = isDryRunFund(exchange, resolvedPair);
      const { error: stateError } = loadStoppedState(exchange, resolvedPair, dryRun);
      if (stateError) return stateErrorResponse(IPC_CHANNELS.REGIME_HEALTH, exchange, resolvedPair, stateError, startup);
      return {
        success: true,
        exchange,
        pair: resolvedPair,
        running: false,
        status: { isRunning: false, health: { mode: 'STOPPED' } },
        startup,
      };
    }

    const running = !isStopInFlight(exchange, resolvedPair) && (!startup || startup.state === 'running');
    const raw = engine.getHealth();
    const health = raw?.health ? {
      mode: raw.health.mode,
      reason: raw.health.reason ?? null,
      ...(raw.health.safeModeReason !== undefined ? { safeModeReason: raw.health.safeModeReason } : {}),
      ...(raw.health.lastError !== undefined ? { lastError: raw.health.lastError } : {}),
    } : null;
    const status = {
      isRunning: raw?.isRunning === true,
      health,
      ...(typeof raw?.uptime === 'number' ? { uptime: raw.uptime } : {}),
    };
    return { success: true, exchange, pair: resolvedPair, running, status, startup };
  });

  // Read-only: the buy rows the status frame leaves out, from the same source
  // REGIME_STATUS reads for this fund.
  ipcServer.onRequest(IPC_CHANNELS.REGIME_BODY_BUYS, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const reply = { success: true, exchange, pair: resolvedPair };
    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    if (engine) return { ...reply, bodyBuys: engine.getBodyBuyOrders() };
    const { state, error } = loadStoppedState(exchange, resolvedPair, isDryRunFund(exchange, resolvedPair));
    if (error) return { success: false, exchange, pair: resolvedPair, error };
    const { buildBodyBuyOrders } = require('../regime/celestial-hierarchy');
    return { ...reply, bodyBuys: buildBodyBuyOrders(state?.position) };
  });

  onRunningEngine(IPC_CHANNELS.REGIME_RESUME, (engine) => {
    engine.resume();
    return { success: true, resumed: true };
  });

  // Mark a fund as draining: blocks new entries, lets the current TP cycle
  // fill, then auto-stops the engine via the onLifecycleClosed callback.
  onRunningEngine(IPC_CHANNELS.REGIME_CLOSE, (engine, payload) => engine.close(payload.reason));

  // Return a fund to active. A running engine can only leave DRAINING (the
  // in-memory position, so the next save cannot overwrite it). A stopped
  // engine can leave DRAINING or CLOSED on disk. Neither path starts the engine.
  // When `expectedLifecycle` is supplied (e.g. 'draining' for Reactivate),
  // enforce it atomically at mutation time so a fund that auto-closed while
  // queued or awaiting confirmation is rejected with 409 instead of reopened.
  ipcServer.onRequest(IPC_CHANNELS.REGIME_REOPEN, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const rawExpected = payload?.expectedLifecycle;
    let expectedLifecycle = null;
    if (rawExpected !== undefined && rawExpected !== null) {
      expectedLifecycle = typeof rawExpected === 'string' ? rawExpected.trim() : '';
      if (expectedLifecycle !== regimeStateStore.LIFECYCLE.DRAINING && expectedLifecycle !== regimeStateStore.LIFECYCLE.CLOSED) {
        return {
          success: false,
          statusCode: 400,
          exchange,
          pair: resolvedPair,
          error: "expectedLifecycle must be 'draining' or 'closed'",
        };
      }
    }
    const { value: expectedDryRun, error: expectedDryRunError } = parseExpectedDryRun(payload?.expectedDryRun);
    if (expectedDryRunError) {
      return invalidExpectedDryRunResponse(exchange, resolvedPair, expectedDryRunError);
    }
    const refused = stopRefusal(exchange, resolvedPair, 'Regime engine is stopping — retry reopen once stop completes');
    if (refused) return refused;
    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    if (isStartInFlight?.(exchange, resolvedPair) || engine?.isStateRestored?.() === false) {
      return { success: false, retryable: true, error: 'Regime engine is starting — retry reopen once startup completes' };
    }
    if (engine) {
      if (expectedDryRun !== null && Boolean(engine.isDryRun) !== expectedDryRun) {
        const status = typeof engine.getStatus === 'function' ? engine.getStatus() : undefined;
        return modeMismatchResponse(exchange, resolvedPair, Boolean(engine.isDryRun), expectedDryRun, { status });
      }
      if (expectedLifecycle && expectedLifecycle !== regimeStateStore.LIFECYCLE.DRAINING) {
        const status = typeof engine.getStatus === 'function' ? engine.getStatus() : undefined;
        const currentLifecycle = status?.lifecycle?.lifecycle || LIFECYCLE.ACTIVE;
        return {
          success: false,
          statusCode: 409,
          exchange,
          pair: resolvedPair,
          error: `Fund lifecycle is ${currentLifecycle}, expected ${expectedLifecycle}`,
          ...(status !== undefined ? { status } : {}),
        };
      }
      const result = expectedLifecycle
        ? await engine.reactivate({ expectedLifecycle })
        : await engine.reactivate();
      if (result?.success) {
        ioProxy.emit('regime:reopened', {
          exchange,
          pair: resolvedPair,
          isDryRun: Boolean(engine.isDryRun),
          isRunning: true,
        });
      }
      return {
        ...result,
        exchange,
        pair: resolvedPair,
        ...(typeof engine.getStatus === 'function' ? { status: result?.status ?? engine.getStatus() } : {}),
      };
    }
    const dryRun = isDryRunFund(exchange, resolvedPair);
    if (expectedDryRun !== null && Boolean(dryRun) !== expectedDryRun) {
      return modeMismatchResponse(exchange, resolvedPair, Boolean(dryRun), expectedDryRun);
    }
    const writeBlock = stoppedWriteBlock(exchange, resolvedPair, dryRun);
    if (writeBlock) return { success: false, retryable: true, error: writeBlock };
    // peekState returns a shared cached object, so a dry-run fund changes a copy (#2664).
    const peeked = dryRun ? dryRunState.peekState(exchange, resolvedPair) : null;
    let saved = peeked?.position ? { ...peeked, position: { ...peeked.position } } : null;
    if (!dryRun) {
      const { state, error } = loadRegimeStateSafe(exchange, resolvedPair);
      if (error) {
        logger(exchange, resolvedPair).error(
          `❌ [${fundLabel(exchange, resolvedPair)}] regime:reopen refused — ${error}`,
          { action: 'regime:reopen', error }
        );
        return { success: false, exchange, pair: resolvedPair, error: 'Saved regime state is corrupted or unreadable — see engine logs for details' };
      }
      saved = state;
    }
    if (!saved?.position) {
      return { success: false, error: 'No saved regime state found' };
    }
    const currentLifecycle = saved.position.lifecycle || LIFECYCLE.ACTIVE;
    if (expectedLifecycle && currentLifecycle !== expectedLifecycle) {
      return {
        success: false,
        statusCode: 409,
        exchange,
        pair: resolvedPair,
        error: `Fund lifecycle is ${currentLifecycle}, expected ${expectedLifecycle}`,
      };
    }
    if (!regimeStateStore.returnPositionToActive(saved.position)) {
      return { success: false, error: `Fund is not closed or draining (lifecycle=${currentLifecycle})` };
    }
    if (dryRun) dryRunState.forceSave(exchange, saved, resolvedPair);
    else saveFundRegimeState(exchange, resolvedPair, saved);
    logger(exchange, resolvedPair).info(`ℹ️ 🔓 [${fundLabel(exchange, resolvedPair)}] Fund reopened — lifecycle=active`);
    ioProxy.emit('regime:reopened', {
      exchange,
      pair: resolvedPair,
      isDryRun: Boolean(getFundConfig(exchange, resolvedPair)?.dryRun),
    });
    // A closed fund has no market data service; give the reopened one a price again.
    startPassiveMarketData(exchange, resolvedPair);
    return { success: true, exchange, pair: resolvedPair, lifecycle: LIFECYCLE.ACTIVE };
  });

  // The gateway has already removed the fund from config, so only the pair's
  // syntax (it becomes a path) can be checked, not `resolvePair`.
  ipcServer.onRequest(IPC_CHANNELS.REGIME_FUND_REMOVED, async (payload, exchange, pair) => {
    if (typeof pair !== 'string' || !PAIR_RE.test(pair)) {
      return { success: false, statusCode: 400, error: 'Invalid pair' };
    }
    if (regimeEngines.has(fundKey(exchange, pair))) {
      return { success: false, statusCode: 409, exchange, pair, error: 'Regime engine is running for this fund' };
    }
    await cleanupClosedFund(exchange, pair);
    return { success: true, exchange, pair };
  });

  onRunningEngine(IPC_CHANNELS.REGIME_RESUME_DRAWDOWN, (engine) => engine.forceResumeDrawdown());

  // `floorPrice` is a one-off target for this ladder only; it is never saved.
  const ladderArgs = ({ settings, floorPrice }) => (floorPrice != null ? [settings, { floorPrice }] : settings ? [settings] : []);

  onRunningEngine(IPC_CHANNELS.REGIME_PREVIEW_LADDER, (engine, payload) => engine.previewLadder(...ladderArgs(payload)));

  onRunningEngine(IPC_CHANNELS.REGIME_REBUILD_LADDER, (engine, payload) => engine.rebuildLadder(...ladderArgs(payload)));

  onRunningEngine(IPC_CHANNELS.REGIME_CANCEL_LADDER, (engine) => engine.cancelLadder());

  onRunningEngine(IPC_CHANNELS.REGIME_ROLLUP_BODY, (engine, payload) => engine.manualMergeBody(payload.bodyId));

  onRunningEngine(IPC_CHANNELS.REGIME_ROLLUP_ALL, (engine) => engine.rollupAllBodies());

  onRunningEngine(IPC_CHANNELS.REGIME_RESET_CYCLE, (engine) => engine.resetCycleBuys());

  ipcServer.onRequest(IPC_CHANNELS.REGIME_RECONCILE_PLACEMENT_INTENT, async (payload, exchange, pair) => {
    const intentId = typeof payload?.intentId === 'string' ? payload.intentId.trim() : '';
    const action = payload?.action;
    if (!intentId) return { success: false, statusCode: 400, error: 'intentId is required' };
    if (action !== 'adopt' && action !== 'discard') {
      return { success: false, statusCode: 400, error: "action must be 'adopt' or 'discard'" };
    }

    const resolvedPair = resolvePair(exchange, pair);
    const refused = stopRefusal(exchange, resolvedPair, 'Regime engine is stopping — wait for stop to complete before reconciling placement intents');
    if (refused) return refused;
    // The engine is registered before startup reconciliation finishes.
    if (action === 'discard' && isStartInFlight(exchange, resolvedPair)) {
      return { success: false, statusCode: 409, error: 'Regime engine is starting — wait for startup to complete before discarding placement intents' };
    }

    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    if (!engine) {
      if (action !== 'discard') return { success: false, error: 'Regime engine not running' };

      // Keep the check and disk removal synchronous so a start in this process
      // cannot begin recovery between them.
      const hasBlockingIntent = describePlacementIntents(exchange, resolvedPair)
        .some(intent => intent.id === intentId && isBlockingPlacementIntent(intent));
      if (!hasBlockingIntent || !resolvePlacementIntent(exchange, resolvedPair, intentId)) {
        return { success: false, statusCode: 404, error: `No unresolved placement intent ${intentId} on this fund` };
      }

      logger(exchange, resolvedPair).warn(
        `🧹 [${exchange}/${resolvedPair}] Operator discarded placement intent ${intentId} while the fund was stopped`,
        { action: 'discard-placement-intent', intentId },
      );
      return { success: true, exchange, pair: resolvedPair, message: 'Discarded the placement intent; placements resume when the engine starts' };
    }

    const result = await engine.reconcilePlacementIntent(intentId, action);
    return { ...result, exchange, pair: resolvedPair, status: engine.getStatus() };
  });

  onRunningEngine(IPC_CHANNELS.REGIME_SET_BODY_TP, (engine, payload) => (payload.limitPrice !== undefined
    ? engine.setBodyTpPrice(payload.bodyId, payload.limitPrice, ...(payload.sellNow === true ? [{ sellNow: true }] : []))
    : engine.setBodyTpPercent(payload.bodyId, payload.tpPct, ...(payload.sellNow === true ? [{ sellNow: true }] : []))));

  onRunningEngine(IPC_CHANNELS.REGIME_CLEAR_BODY_TP, (engine, payload) => engine.clearBodyManualTp(payload.bodyId));

  onRunningEngine(IPC_CHANNELS.REGIME_SPLIT_BODY_PREVIEW, (engine, payload) => engine.previewBodySplit(payload.bodyId));

  onRunningEngine(IPC_CHANNELS.REGIME_SPLIT_BODY, (engine, payload) => engine.splitBody(payload.bodyId, { movedOrderIds: payload.movedOrderIds }));

  /**
   * Persist an explicit `depositedCapital` edit for a stopped fund into its
   * persisted state file so stopped status/APY and the next engine start see
   * the operator's edit instead of the stale state value (#2838).
   * @param {string} exchange
   * @param {string} resolvedPair
   * @param {Record<string, any>} payload
   * @returns {{ success: boolean, applied: boolean, retryable?: boolean, error?: string }}
   */
  const persistStoppedDepositedCapital = (exchange, resolvedPair, payload) => {
    const raw = Number(payload.depositedCapital);
    if (!Number.isFinite(raw) || raw < 0) {
      return { success: false, applied: false, error: 'depositedCapital must be a non-negative finite number' };
    }
    if (isStartInFlight?.(exchange, resolvedPair)) {
      return { success: false, applied: false, error: 'Regime engine is starting — retry config update once startup completes' };
    }
    const nextDeposited = raw > 0 ? roundUSDC(raw) : 0;
    const dryRun = isDryRunFund(exchange, resolvedPair);
    const label = fundLabel ? fundLabel(exchange, resolvedPair) : `${exchange}/${resolvedPair}`;

    try {
      const writeBlock = stoppedWriteBlock(exchange, resolvedPair, dryRun);
      if (writeBlock) return { success: false, applied: false, retryable: true, error: writeBlock };
      if (dryRun) {
        const peeked = dryRunState.peekState(exchange, resolvedPair);
        if (peeked?.isDryRun && peeked?.position) {
          const hasMaxOverride = Boolean(peeked.configOverrides)
            && Object.hasOwn(payload, 'maxUsdcDeployed')
            && Number.isFinite(Number(payload.maxUsdcDeployed));
          const nextMax = hasMaxOverride ? Number(payload.maxUsdcDeployed) : undefined;
          const maxChanged = hasMaxOverride && peeked.configOverrides.maxUsdcDeployed !== nextMax;
          if (peeked.position.depositedCapital !== nextDeposited || Number(peeked.position.originalCapital) > 0 || maxChanged) {
            const nextPosition = { ...peeked.position, depositedCapital: nextDeposited, originalCapital: 0 };
            recordCapitalChange(nextPosition, resolveDepositedCapital(peeked.position), nextDeposited);
            const nextOverrides = maxChanged
              ? { ...peeked.configOverrides, maxUsdcDeployed: nextMax }
              : peeked.configOverrides;
            dryRunState.forceSave(exchange, { ...peeked, position: nextPosition, configOverrides: nextOverrides }, resolvedPair);
            logger?.(exchange, resolvedPair)?.info(
              `💵 [${label}] Stopped dry-run deposited capital set to ${nextDeposited > 0 ? `$${nextDeposited.toFixed(2)}` : 'auto-derive'}`
            );
          }
        }
        return { success: true, applied: true };
      }

      if (!hasRegimeStateFile(exchange, resolvedPair)) {
        return { success: true, applied: true };
      }
      const { state: saved, error: stateError } = loadRegimeStateSafe(exchange, resolvedPair);
      if (stateError) {
        logger?.(exchange, resolvedPair)?.error(
          `❌ [${label}] Cannot persist stopped depositedCapital — ${stateError}`,
          { action: 'regime:update-config', error: stateError }
        );
        return { success: false, applied: false, error: stateError };
      }
      if (saved?.position
        && (saved.position.depositedCapital !== nextDeposited || Number(saved.position.originalCapital) > 0)) {
        recordCapitalChange(saved.position, resolveDepositedCapital(saved.position), nextDeposited);
        saved.position.depositedCapital = nextDeposited;
        saved.position.originalCapital = 0;
        saveFundRegimeState(exchange, resolvedPair, saved);
        logger?.(exchange, resolvedPair)?.info(
          `💵 [${label}] Stopped fund deposited capital set to ${nextDeposited > 0 ? `$${nextDeposited.toFixed(2)}` : 'auto-derive'}`
        );
      }
      return { success: true, applied: true };
    } catch (err) {
      logger?.(exchange, resolvedPair)?.error(
        `❌ [${label}] Failed to persist stopped depositedCapital: ${err.message}`,
        { action: 'regime:update-config', error: err.message }
      );
      return { success: false, applied: false, error: err.message };
    }
  };

  ipcServer.onRequest(IPC_CHANNELS.REGIME_UPDATE_CONFIG, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const refused = stopRefusal(exchange, resolvedPair, 'Regime engine is stopping — retry config update once stop completes');
    if (refused) return { ...refused, applied: false };
    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    if (!engine) {
      // A start in flight has already read its mode, or is about to. The gateway
      // asks before it writes, so refuse a change here; a repeat of the saved
      // value changes nothing and is accepted.
      if (payload && Object.hasOwn(payload, 'dryRun') && isStartInFlight?.(exchange, resolvedPair)
        && payload.dryRun !== isDryRunFund(exchange, resolvedPair)) {
        return { success: false, applied: false, error: 'Dry Run can only change while the fund is stopped' };
      }
      if (payload && Object.hasOwn(payload, 'depositedCapital') && payload.depositedCapital !== undefined) {
        return persistStoppedDepositedCapital(exchange, resolvedPair, payload);
      }
      return { success: true, applied: true };
    }

    // dryRun selects the executor when the engine is constructed, so the gateway
    // refuses a Dry Run change while the fund is flagged running. A loaded engine
    // can still see one in a start/save race: refuse the whole request so none of
    // its keys apply and the engine keeps the mode it started with.
    const updates = { ...payload };
    if (Object.hasOwn(updates, 'dryRun')) {
      if (updates.dryRun !== engine.isDryRun) {
        return { success: false, error: 'Dry Run can only change while the fund is stopped' };
      }
      delete updates.dryRun;
    }
    // Engine is registered before startup state restoration finishes: refuse
    // capital updates mid-start so they neither overwrite disk with a blank
    // factory position nor race with startupRecovery.restoreAll() (#2838).
    if ((isStartInFlight?.(exchange, resolvedPair) || engine.isStateRestored?.() === false)
      && (Object.hasOwn(updates, 'depositedCapital') || Object.hasOwn(updates, 'maxUsdcDeployed'))) {
      return { success: false, applied: false, error: 'Regime engine is starting — retry config update once startup completes' };
    }
    if (Object.keys(updates).length > 0) engine.updateConfig(updates);

    return { success: true, applied: true };
  });

  ipcServer.onRequest(IPC_CHANNELS.REGIME_CHART_DATA, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const chartData = getChartData(exchange, resolvedPair);
    if (!chartData) {
      return { priceHistory: [], atrHistory: [], regimeHistory: [], exchange, pair: resolvedPair, timestamp: Date.now() };
    }
    return chartData;
  });

  ipcServer.onRequest(IPC_CHANNELS.REGIME_FILLS, async (payload, exchange, pair) => {
    const query = parseFillsQuery(
      payload,
      payload?.exportMode === true
        ? { maxPageSize: EXPORT_PAGE_SIZE, allowExportMode: true }
        : undefined,
    );
    if (query.success === false) return query;
    const resolvedPair = resolvePair(exchange, pair);
    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    if (!engine) {
      // getStandaloneLedger throws on cold-start ledger corruption — catch
      // and return the structured shape clients expect, so a corrupt fund
      // doesn't surface as an unstructured IPC exception.
      let ledger;
      try {
        ledger = getStandaloneLedger(exchange, resolvedPair);
      } catch (err) {
        return { running: false, success: false, error: err.message };
      }
      const lastPrice = getMarketDataService(exchange, resolvedPair)?.getMarketState().lastPrice;
      return { running: false, ...ledger.getFillPage(query, lastPrice) };
    }
    return { running: true, ...engine.getFillPage(query) };
  });

  ipcServer.onRequest(IPC_CHANNELS.REGIME_FILLS_CYCLES, async (payload, exchange, pair) => {
    const query = parseAggregateQuery(payload);
    if (query.success === false) return query;
    const resolvedPair = resolvePair(exchange, pair);
    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    if (engine) return { running: true, ...engine.getFillAggregates(query) };
    try {
      return { running: false, ...getStandaloneLedger(exchange, resolvedPair).getFillAggregates(query) };
    } catch (err) {
      return { running: false, success: false, error: err.message };
    }
  });

  onRunningEngine(IPC_CHANNELS.REGIME_DRY_RUN_RESET, (engine) => (engine.isDryRun
    ? { success: engine.resetDryRun() }
    : { success: false, error: 'Not in dry-run mode' }));

  /**
   * Build the manual-trade importer for one fund. All import behavior lives in
   * src/ledger/manual-trade-import.js; this resolves the fund's live dependencies.
   * Throws on cold-start ledger corruption (via getActiveLedger) — callers
   * convert that into the structured {success:false} IPC response.
   * @returns {Object} importSell / importBuy / importPair / checkPendingBuy / retryRecovery / resumeBodyImport
   */
  const getManualTradeImporter = (exchange, resolvedPair) => {
    const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
    // Paper positions are separate from the live ledger used by manual imports.
    const liveEngine = engine && !engine.isDryRun ? engine : null;
    return createManualTradeImporter({
      exchange,
      pair: resolvedPair,
      adapter: getAdapter(exchange),
      fillLedger: getActiveLedger(exchange, resolvedPair),
      store: getManualTradeStore(exchange, resolvedPair),
      fundConfig: getFundConfig(exchange, resolvedPair),
      logger: logger(exchange, resolvedPair),
      injectBody: liveEngine?.injectBody ? (body) => liveEngine.injectBody(body) : null,
      extendBody: liveEngine?.extendBody ? (bodyId, totals, buyOrderId) => liveEngine.extendBody(bodyId, totals, buyOrderId) : null,
    });
  };

  /**
   * Wire an IPC manual-trade request to one importer method.
   * @param {string} channel - IPC request channel
   * @param {'importSell'|'importBuy'|'importPair'|'checkPendingBuy'|'retryRecovery'|'resumeBodyImport'} method
   * @param {typeof parseSellImport|typeof parseBuyImport|typeof parsePairImport|typeof parseTradeIdPayload|typeof parseRetryRecovery} [parse]
   */
  const wireManualTradeImport = (channel, method, parse) => {
    ipcServer.onRequest(channel, async (payload, exchange, pair) => {
      // Reject malformed imports before the recovery sweeps can touch the exchange or disk.
      const parsed = parse?.(payload);
      if (parsed && !parsed.payload) return { success: false, statusCode: 400, error: parsed.error };
      const resolvedPair = resolvePair(exchange, pair);
      // On a stopped fund this is the only writer until the write is on disk
      // (issue #3057).
      return stoppedFundWrites.run(exchange, resolvedPair, 'manual trade import', async () => {
        let importer;
        try {
          importer = getManualTradeImporter(exchange, resolvedPair);
        } catch (err) {
          return { success: false, error: err.message };
        }
        const input = parsed?.payload ?? (payload || {});
        // Check and Resume own a single row and return its reconciliation outcome.
        if (method === 'checkPendingBuy' || method === 'resumeBodyImport') return importer[method](input);
        // Heal body creations a crash or failed publication interrupted (issue
        // #1022) before any new import work. Failures are logged by the importer
        // and leave the intent pending for the next request.
        await importer.recoverPendingBodyIntents();
        // Likewise reconcile recovery buys whose placement outcome a crash or
        // transport error left unrecorded (issue #1058): adopt an order the
        // exchange holds, release one it positively never received. A failed
        // lookup keeps that sell blocked from placing another buy.
        await importer.recoverPendingRecoveryIntents();
        return importer[method](input);
      });
    });
  };

  ipcServer.onRequest(IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const { startDate } = payload || {};
    const { getUnaccountedFills } = require('../ledger/sync-fills');

    const validatedStart = validateUnaccountedFillsStartDate(startDate);
    if (!validatedStart.success) return validatedStart;
    const { startTimestampMs } = validatedStart;

    // The scan only reads the ledger, so it reuses the cached standalone
    // ledger (or the running engine's) instead of getActiveLedger, which
    // drops the cache on every call (#3814). getStandaloneLedger throws on
    // cold-start ledger corruption. Surface as a structured failure rather
    // than letting it leak through the IPC framework.
    let fillLedger;
    try {
      const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
      fillLedger = engine ? engine.getFillLedger() : getStandaloneLedger(exchange, resolvedPair);
    } catch (err) {
      return { success: false, error: err.message };
    }
    const manualTradeStore = getManualTradeStore(exchange, resolvedPair);

    const jobKey = `${fundKey(exchange, resolvedPair)}::${startTimestampMs}`;
    const status = await unaccountedFillsJobs.start(jobKey, ({ signal, onProgress }) =>
      getUnaccountedFills(exchange, fillLedger, manualTradeStore, { startDate, pair: resolvedPair, signal, onProgress }));
    return { exchange, pair: resolvedPair, ...status };
  });

  ipcServer.onRequest(IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS_STATUS, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const { jobId } = payload || {};
    if (!jobId) return { success: false, error: 'jobId is required' };
    return { exchange, pair: resolvedPair, ...unaccountedFillsJobs.status(jobId) };
  });

  /**
   * Attach each completed trade's realized P&L under the cycle pairing
   * (issue #3088): `realizedPnl` is the figure Filled Orders shows for the
   * trade's sell, net of fees, or null when the pairing prices none. When the
   * ledger cannot be read, completed trades carry `realizedPnlUnavailable`
   * so the table says so instead of showing an unpriced dash.
   * @param {string} exchange
   * @param {string} resolvedPair
   * @param {Object[]} trades
   * @returns {Object[]}
   */
  const withRealizedPnl = (exchange, resolvedPair, trades) => {
    const isPriceable = (t) => t.status === 'completed' && t.sellOrderId;
    const sellIds = trades.filter(isPriceable).map((t) => t.sellOrderId);
    if (sellIds.length === 0) return trades;
    let pnlBySell;
    try {
      const engine = regimeEngines.get(fundKey(exchange, resolvedPair));
      const ledger = engine ? engine.getFillLedger() : getStandaloneLedger(exchange, resolvedPair);
      pnlBySell = ledger.getSellRealizedPnL(sellIds);
    } catch (err) {
      logger(exchange, resolvedPair).warn(`⚠️ [${fundLabel(exchange, resolvedPair)}] Manual trades: realized P&L unavailable (${err.message})`);
      return trades.map((t) => (isPriceable(t) ? { ...t, realizedPnlUnavailable: true } : t));
    }
    return trades.map((t) => (isPriceable(t) && pnlBySell.has(t.sellOrderId)
      ? { ...t, realizedPnl: pnlBySell.get(t.sellOrderId) }
      : t));
  };

  ipcServer.onRequest(IPC_CHANNELS.REGIME_MANUAL_TRADES, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const store = getManualTradeStore(exchange, resolvedPair);
    return {
      success: true,
      exchange,
      pair: resolvedPair,
      trades: withRealizedPnl(exchange, resolvedPair, store.getAll()),
      dismissedOrderIds: store.getDismissedOrderIds(),
      // Where the last drift sweep started: the scan's default start date.
      scanStartDate: regimeEngines.get(fundKey(exchange, resolvedPair))?.getFillDrift?.()?.since ?? null,
    };
  });

  ipcServer.onRequest(IPC_CHANNELS.REGIME_MANUAL_TRADE_DELETE, async (payload, exchange, pair) => {
    const parsed = parseTradeIdPayload(payload);
    if (!parsed.payload) return { success: false, statusCode: 400, error: parsed.error };
    const resolvedPair = resolvePair(exchange, pair);
    const { tradeId } = parsed.payload;
    return stoppedFundWrites.run(exchange, resolvedPair, 'manual trade delete', async () => {
      try {
        const result = await removeManualTrade({
          store: getManualTradeStore(exchange, resolvedPair),
          getFillLedger: () => getActiveLedger(exchange, resolvedPair),
          tradeId,
        });
        return { exchange, pair: resolvedPair, ...result };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });
  });

  // The importer owns trade accounting and order placement.
  wireManualTradeImport(IPC_CHANNELS.REGIME_MANUAL_TRADE, 'importSell', parseSellImport);
  wireManualTradeImport(IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, 'checkPendingBuy', parseTradeIdPayload);
  wireManualTradeImport(IPC_CHANNELS.REGIME_MANUAL_TRADE_RETRY, 'retryRecovery', parseRetryRecovery);
  wireManualTradeImport(IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, 'resumeBodyImport', parseTradeIdPayload);
  wireManualTradeImport(IPC_CHANNELS.REGIME_MANUAL_TRADE_BUY, 'importBuy', parseBuyImport);
  wireManualTradeImport(IPC_CHANNELS.REGIME_MANUAL_TRADE_PAIR, 'importPair', parsePairImport);

  ipcServer.onRequest(IPC_CHANNELS.REGIME_DISMISS_FILLS, async (payload, exchange, pair) => {
    const parsed = parseDismissFills(payload);
    if (!parsed.payload) return { success: false, statusCode: 400, error: parsed.error };
    const resolvedPair = resolvePair(exchange, pair);
    const { orderIds } = parsed.payload;

    const store = getManualTradeStore(exchange, resolvedPair);
    store.dismissFills(orderIds);

    return { success: true, exchange, pair: resolvedPair, dismissed: orderIds.length };
  });

  ipcServer.onRequest(IPC_CHANNELS.REGIME_UNDISMISS_FILLS, async (payload, exchange, pair) => {
    const parsed = parseDismissFills(payload);
    if (!parsed.payload) return { success: false, statusCode: 400, error: parsed.error };
    const resolvedPair = resolvePair(exchange, pair);
    const { orderIds } = parsed.payload;

    const restored = getManualTradeStore(exchange, resolvedPair).undismissFills(orderIds);

    return { success: true, exchange, pair: resolvedPair, restored };
  });

  /**
   * Run one DCA import (issue #2100). It runs synchronously, so once the
   * caller's checks pass no engine start or other write can interleave.
   */
  const runImport = (exchange, pair, { merge, deadlineAt }) => {
    // The gateway serializes its own DCA writers only until its request
    // deadline; past it, nothing may write from here.
    if (deadlineAt !== undefined && deadlineAt - Date.now() <= 0) {
      return { success: false, exchange, pair, error: 'The DCA import could not start before the gateway deadline — nothing was changed; try again', retryable: true };
    }
    invalidateStandaloneLedger(exchange, pair);
    const { executeConversion, mergeToRegime } = require('../dca-legacy/dca-converter');
    // Both entrypoints run as one recoverable transaction (issue #860): an
    // abort before publication leaves every file untouched (executeConversion
    // restores the DCA engine's original setting itself); an interruption
    // during publication retains the journal, which keeps this fund from
    // trading until recovery completes it. Either way the error becomes the
    // structured {success:false} response the rest of the IPC API uses.
    try {
      const result = merge ? mergeToRegime(exchange, pair) : executeConversion(exchange, pair);
      return { success: true, preview: false, exchange, pair, ...result };
    } catch (err) {
      return { success: false, exchange, pair, error: err.message, recoveryPending: err.recoveryPending === true };
    } finally {
      invalidateStandaloneLedger(exchange, pair);
    }
  };

  ipcServer.onRequest(IPC_CHANNELS.REGIME_CONVERT_DCA, async (payload, exchange, pair) => {
    const resolvedPair = resolvePair(exchange, pair);
    const key = fundKey(exchange, resolvedPair);
    if (regimeEngines.has(key)) {
      return { success: false, error: 'Regime engine is running — stop it before converting DCA orders' };
    }
    // Reject before any ledger/adapter read so a direct IPC caller cannot
    // select execution over preview (or the cross-cycle merge path) with a
    // non-boolean value such as the string "false" or a numeric 0.
    const previewFlag = readBooleanFlag(payload, 'preview', true);
    if (previewFlag.error) return { success: false, error: previewFlag.error };
    const mergeFlag = readBooleanFlag(payload, 'merge', false);
    if (mergeFlag.error) return { success: false, error: mergeFlag.error };
    const preview = previewFlag.value;
    const merge = mergeFlag.value;

    if (preview) {
      const { previewConversion } = require('../dca-legacy/dca-converter');
      return { success: true, preview: true, exchange, pair: resolvedPair, ...previewConversion(exchange, resolvedPair) };
    }

    const deadlineAt = payload?.deadlineAt;
    if (deadlineAt !== undefined && !Number.isFinite(deadlineAt)) {
      return { success: false, error: 'deadlineAt must be a finite epoch-millisecond number' };
    }
    // A manual-trade import or Recalculate awaiting the exchange, or a start
    // whose engine has already loaded the ledger, would overwrite the import.
    if (stoppedFundWrites.isWriting(key)) {
      return { success: false, exchange, pair: resolvedPair, error: 'A manual trade import or recalculate is writing this fund\'s files — try again in a few seconds', retryable: true };
    }
    if (isStartInFlight(exchange, resolvedPair)) {
      return { success: false, exchange, pair: resolvedPair, error: 'Regime engine is starting — stop it before converting DCA orders', retryable: true };
    }
    return runImport(exchange, resolvedPair, { merge, deadlineAt });
  });
};

module.exports = { registerRegimeIpcHandlers, validateUnaccountedFillsStartDate };
