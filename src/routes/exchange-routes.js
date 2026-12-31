// @ts-check
/**
 * Exchange Management & Per-Exchange API Routes
 */

const fs = require('fs');
const dcaLegacyState = require('../dca-legacy/dca-legacy-state');
const dryRunState = require('../engine/dry-run-state');
const regimeStateStore = require('../regime/regime-state-store');
const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const {
  getFundConfig,
  getConfiguredFunds,
  resolveConfiguredPair,
  getRegimeConfig,
  getAggressivenessPresets,
  addFundAsync,
  removeFundAsync,
  checkFundProduct,
  getFundStateConflict,
  getBaseCurrency,
  getQuoteCurrency,
} = require('../config/config-utils');
const {
  resolveFundAggressivenessLevel,
  isAggressivenessAutoFollowConfigured,
} = require('../config/regime-preset-contract');
const { createContextLogger } = require('../logger');
const { shouldAutoResumeRegime, shouldAutoResumeRegimeAsync } = require('../shared-utils');
const { isPlainObject, isFiniteNumber } = require('../value-guards');
const { validateConfigUpdate } = require('../schema-validate');
const { validateAndSanitizeRegimeConfig } = require('../config/config-validator');
const { EXCHANGE_CONFIG_SCHEMA } = require('../config/settings/exchange');
const { prepareConfigUpdate, persistConfigUpdate } = require('./config-update');
const { asyncRoute, fundRoute, createIPCResolver, engineError, sendValidationErrors } = require('./route-utils');

/**
 * Tag a rejected promise's error with an HTTP status before rethrowing, so
 * the error-handling middleware (src/gateway/gateway-app.js) responds with that status
 * instead of the adapter's own `err.status` convention (an upstream HTTP
 * code, or the strings 'network'/'unknown' — never meant to be echoed back
 * as our gateway's response status).
 * @param {number} status
 * @returns {(err: Error & { status?: unknown }) => never}
 */
const tagUpstreamStatus = (status) => (err) => {
  err.status = status;
  throw err;
};

/**
 * Context logger for the per-exchange fund routes. Every endpoint here is
 * fund-scoped, so exchange and pair are real context; `route` names the
 * endpoint the operator hit.
 * @param {string} [exchange] - Exchange the request targets
 * @param {string} [pair] - Fund pair the request targets
 * @param {string} [route] - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const exchangeLogger = (exchange, pair, route) => createContextLogger({
  module: 'exchange-routes',
  exchange,
  pair,
  route,
});

/**
 * Candle granularity spec for GET /api/:exchange/candles.
 * Maps API granularity names to seconds per bucket and candleCache timeframe keys.
 */
const GRANULARITY_SPEC = {
  ONE_MINUTE: { seconds: 60, tf: '1m' },
  FIVE_MINUTE: { seconds: 300, tf: '5m' },
  FIFTEEN_MINUTE: { seconds: 900, tf: '15m' },
  ONE_HOUR: { seconds: 3600, tf: '1h' },
  ONE_DAY: { seconds: 86400, tf: '1d' },
};

/**
 * Serve candles from the shared Coinbase BTC-USD(C) candleCache when the cache
 * covers the requested window with fresh candles; return null to fall back to
 * the exchange REST adapter.
 * @param {{getCandles?: (exchange: string, tf: string) => any[], getCurrentCandle?: (exchange: string, tf: string) => any} | undefined} candleCache
 * @param {string} exchange
 * @param {string} productId
 * @param {keyof typeof GRANULARITY_SPEC} granularity
 * @param {number} limitParam
 * @param {number} nowMs
 * @returns {any[] | null}
 */
const readCachedCandles = (candleCache, exchange, productId, granularity, limitParam, nowMs) => {
  if (!candleCache || typeof candleCache.getCandles !== 'function') return null;
  if (exchange !== 'coinbase') return null;
  const quote = getQuoteCurrency(productId);
  if (getBaseCurrency(productId) !== 'BTC' || (quote !== 'USD' && quote !== 'USDC')) return null;

  const { seconds, tf } = GRANULARITY_SPEC[granularity];
  const intervalMs = seconds * 1000;
  const completed = candleCache.getCandles(exchange, tf);
  if (!Array.isArray(completed) || completed.length === 0) return null;

  const current = typeof candleCache.getCurrentCandle === 'function'
    ? candleCache.getCurrentCandle(exchange, tf)
    : null;
  const combined = current && current.timestamp > completed[completed.length - 1].timestamp
    ? [...completed, current]
    : completed;

  const latest = combined[combined.length - 1];
  if (nowMs - latest.timestamp > 2 * intervalMs) return null;

  const nowSec = Math.floor(nowMs / 1000);
  const startMs = (nowSec - limitParam * seconds) * 1000;
  const oldestRequiredMs = Math.floor(startMs / intervalMs) * intervalMs + intervalMs;
  if (combined[0].timestamp > oldestRequiredMs) return null;

  const inWindow = combined.filter((c) => c.timestamp >= startMs && c.timestamp <= nowMs);
  if (inWindow.length < Math.max(1, limitParam - 1)) return null;
  for (let i = 1; i < inWindow.length; i++) {
    if (inWindow[i].timestamp - inWindow[i - 1].timestamp !== intervalMs) return null;
  }
  return inWindow;
};

const EXCHANGES_READ_CONCURRENCY = 6;

/**
 * Map over `items` with bounded concurrency while preserving input order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
const mapWithConcurrency = async (items, limit, fn) => {
  if (items.length === 0) return [];
  /** @type {R[]} */
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
};

/**
 * @param {import('./route-utils').RouteRegistrar} app
 * @param {{exchangeIPCMap: Object, candleCache?: Object}} deps
 */
module.exports = (app, deps) => {
  const { exchangeIPCMap, candleCache } = deps;
  const getIPC = createIPCResolver(exchangeIPCMap);
  const getEngineDown = (exchange) => {
    const ipc = exchangeIPCMap?.[exchange];
    return typeof ipc?.isConnected === 'function' ? !ipc.isConnected() : false;
  };

  // Get list of all exchanges (with each fund flattened into the array).
  // Returns one entry per (exchange, pair) — the legacy `name` field is the
  // exchange name, and `pair`/`productId` identify the specific fund. The UI
  // groups by exchange when needed but iterates funds 1:1 with this array.
  app.get('/api/exchanges', asyncRoute(async (req, res) => {
    const funds = getConfiguredFunds();
    const presets = getAggressivenessPresets();

    const exchanges = await mapWithConcurrency(funds, EXCHANGES_READ_CONCURRENCY, async ({ exchange, pair }) => {
      const config = getFundConfig(exchange, pair);
      const hasRegimeConfig = !!(config.regime && Object.keys(config.regime).length > 0);
      const aggressivenessLevel = hasRegimeConfig ? resolveFundAggressivenessLevel(config.regime, presets) : null;
      const aggressivenessAutoFollow = config.regime?.aggressivenessAutoFollow === true;
      const aggressivenessAutoFollowEligible = hasRegimeConfig && isAggressivenessAutoFollowConfigured(config.regime);
      const engineDown = getEngineDown(exchange);
      // Surface fund lifecycle from saved regime state so the UI can render
      // Draining/Closed badges without an extra round-trip. A corrupt fund file
      // reports lifecycle 'unknown' with stateError rather than failing the list.
      // Dry-run funds keep their paper state in dry-run-state, not the live
      // regime-state file, so read the same store regime:status uses for them.
      // Same isolation as the live branch: one unreadable fund lists as 'unknown'.
      const readFundState = async () => {
        if (config.dryRun !== true) return regimeStateStore.loadFundRegimeStateReadOnlySafeAsync(exchange, pair);
        try {
          return { state: await dryRunState.peekStateAsync(exchange, pair), error: null };
        } catch (err) {
          return { state: null, error: err.message };
        }
      };
      const [{ state: regimeState, error: stateError }, autoResume] = await Promise.all([
        readFundState(),
        engineDown ? false : shouldAutoResumeRegimeAsync(exchange, pair),
      ]);
      const lifecycle = stateError ? 'unknown' : (regimeState?.position?.lifecycle || 'active');
      return {
        name: exchange,
        exchange,
        pair,
        dryRun: config.dryRun,
        productId: config.productId,
        regimeRunning: !engineDown && autoResume,
        engineDown,
        hasRegimeConfig,
        aggressivenessLevel,
        aggressivenessAutoFollow,
        aggressivenessAutoFollowEligible,
        lifecycle,
        lifecycleChangedAt: regimeState?.position?.lifecycleChangedAt || null,
        lifecycleReason: regimeState?.position?.lifecycleReason || null,
        stateError,
      };
    });

    res.json({ exchanges });
  }));

  // ========= Fund Management =========

  // Add a new fund (exchange + pair). Validates pair format, refuses
  // duplicates, and verifies the productId is supported by the adapter.
  app.post('/api/:exchange/funds', async (req, res) => {
    const { exchange } = req.params;
    const { pair, productId, totalAllocation, dryRun, regime } = req.body || {};

    if (!pair || typeof pair !== 'string') {
      return res.status(400).json({ success: false, error: 'pair is required (e.g. "ETH-USDC")' });
    }

    // A fund's stored identity (pair) must match what it actually trades
    // (productId) — the rule PUT /api/:exchange/config also enforces.
    // Checked before any adapter lookup or persistence so a mismatched
    // request never reaches the exchange API or the config file.
    if (productId !== undefined && productId !== null) {
      const productErrors = checkFundProduct(exchange, pair, productId);
      if (productErrors.length) {
        exchangeLogger(exchange, pair, '/api/:exchange/funds').warn(`⚠️ 🛑 [${exchange}/${pair}] Rejected fund creation: ${productErrors.join('; ')}`, {
          action: 'create-fund', productId,
        });
        return sendValidationErrors(res, productErrors);
      }
    }

    if (totalAllocation !== undefined && (!isFiniteNumber(totalAllocation) || totalAllocation <= 0)) {
      return res.status(400).json({ success: false, error: 'totalAllocation must be a positive finite number' });
    }

    // Verify the exchange has an adapter (guards against bogus exchange names)
    const { getAdapter } = require('../adapters');
    let adapter;
    try {
      adapter = getAdapter(exchange);
    } catch (err) {
      return res.status(400).json({ success: false, error: `Unknown exchange: ${exchange}` });
    }

    // Prevent a re-add before product lookup or any configuration write. The
    // addFundAsync implementation repeats this guard for non-route callers.
    const stateConflict = getFundStateConflict(exchange, pair);
    if (stateConflict) {
      return res.status(409).json({ success: false, error: stateConflict.message });
    }

    // Verify the productId is valid on this exchange by hitting the API.
    // This catches typos before we persist anything to disk.
    const resolvedProductId = productId || pair;
    if (adapter.hasValidKeys()) {
      try {
        const increments = await adapter.getProductIncrements(resolvedProductId);
        if (!increments) {
          return res.status(400).json({ success: false, error: `Product ${resolvedProductId} not found on ${exchange}` });
        }
      } catch (err) {
        return res.status(400).json({ success: false, error: `Failed to verify ${resolvedProductId} on ${exchange}: ${err.message}` });
      }
    }

    // Persist the new fund
    try {
      const initialConfig = {
        productId: resolvedProductId,
        dryRun: dryRun !== false, // Default to dry-run for safety
      };
      // The regime seed goes through the same sanitize+value-validate step every
      // other regime write does (issue #452) — a fund created with an
      // out-of-range value (e.g. maxDrawdownPercent: 999) would otherwise reach
      // the live engine with no other save surface ever having checked it.
      // There's no persisted config yet, so cross-field partner checks (e.g.
      // tpMinPercent vs tpMaxPercent) fall back to REGIME_DEFAULTS via
      // getRegimeConfig, exactly as they would for an existing fund with no
      // regime overrides.
      const regimeCandidate = regime === undefined || isPlainObject(regime)
        ? { ...regime }
        : regime;
      if (totalAllocation !== undefined) {
        initialConfig.totalAllocation = totalAllocation;
        if (isPlainObject(regimeCandidate)) {
          // Seed the engine's capital and deployment caps while preserving explicit overrides.
          if (regimeCandidate.depositedCapital === undefined) regimeCandidate.depositedCapital = totalAllocation;
          if (regimeCandidate.maxUsdcDeployed === undefined) regimeCandidate.maxUsdcDeployed = totalAllocation;
        }
      }
      const { value: sanitizedRegime, droppedKeys, valid, errors } = validateAndSanitizeRegimeConfig(regimeCandidate, getRegimeConfig(exchange, pair));
      if (valid === false) {
        return sendValidationErrors(res, errors);
      }
      if (droppedKeys.length > 0) {
        exchangeLogger(exchange, pair, '/api/:exchange/funds').warn(`⚠️ 🧹 [${exchange}/${pair}] Dropped ${droppedKeys.length} unknown regime key(s) on fund creation: ${droppedKeys.join(', ')}`, {
          action: 'create-fund',
          droppedKeys,
        });
      }
      initialConfig.regime = sanitizedRegime;
      await addFundAsync(exchange, pair, initialConfig);
      exchangeLogger(exchange, pair, '/api/:exchange/funds').info(`ℹ️ 🆕 [${exchange}/${pair}] Fund created (productId=${resolvedProductId}, dryRun=${initialConfig.dryRun})`, {
        action: 'create-fund',
        productId: resolvedProductId,
        dryRun: initialConfig.dryRun,
      });
      res.json({
        success: true,
        exchange,
        pair,
        productId: resolvedProductId,
        config: getFundConfig(exchange, pair),
      });
    } catch (err) {
      // Only explicit validation/conflict errors are client errors. Anything
      // else (ENOSPC, EACCES, lock timeout) is a server fault: rethrow so
      // errorMiddleware logs it and answers 500 instead of a misleading 400.
      const status = err.code === 'FUND_EXISTS' || err.code === 'FUND_STATE_EXISTS' ? 409
        : err.code === 'FUND_INVALID' || err.status === 400 ? 400
          : null;
      if (!status) throw err;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // Remove a fund. Refuses unless the fund is closed (lifecycle === 'closed')
  // and the engine is not running. Does NOT delete on-disk state files —
  // the directory must be moved or archived before this pair can be re-added.
  app.delete('/api/:exchange/funds/:pair', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const resolved = resolveConfiguredPair(exchange, req.params.pair);
    if (resolved.error) {
      const malformed = resolved.error === 'pair is required' || /^Invalid pair\./i.test(resolved.error);
      return res.status(malformed ? 400 : 404).json({ success: false, error: resolved.error });
    }
    const pair = resolved.pair;
    const dryRun = getFundConfig(exchange, pair).dryRun === true;
    const logger = exchangeLogger(exchange, pair, '/api/:exchange/funds/:pair');
    const loadLiveState = () => regimeStateStore.loadFundRegimeStateReadOnlySafe(exchange, pair);
    const refuseUnreadableState = (error) => {
      logger.error(`❌ [${exchange}/${pair}] Refused fund removal: ${error}`, { action: 'remove-fund', error });
      return res.status(409).json({
        success: false,
        error: 'Refusing to remove fund: saved regime state is corrupted or unreadable. Repair or move it aside before removing.',
      });
    };
    const loaded = dryRun ? { state: dryRunState.peekState(exchange, pair), error: null } : loadLiveState();
    if (loaded.error) return refuseUnreadableState(loaded.error);
    const regimeState = loaded.state;
    const lifecycle = regimeState?.position?.lifecycle || 'active';
    if (lifecycle !== 'closed') {
      return res.status(409).json({
        success: false,
        error: `Refusing to remove fund: lifecycle is '${lifecycle}'. Close the fund first via POST /api/${exchange}/regime/close?pair=${encodeURIComponent(pair)}, then wait for it to drain.`,
      });
    }
    // A closed simulation cannot make a previously live fund safe to remove.
    if (dryRun && fs.statSync(regimeStateStore.getRegimeStateFile(exchange, pair), { throwIfNoEntry: false })) {
      const live = loadLiveState();
      if (live.error) return refuseUnreadableState(live.error);
      if (live.state.position.lifecycle !== 'closed') {
        return res.status(409).json({
          success: false,
          error: 'Refusing to remove fund: its live lifecycle is still open. Close the live fund first.',
        });
      }
    }
    if (shouldAutoResumeRegime(exchange, pair)) {
      return res.status(409).json({
        success: false,
        error: 'Refusing to remove fund: regime engine is still flagged as running. Stop it first.',
      });
    }
    try {
      await removeFundAsync(exchange, pair);
    } catch (err) {
      const status = err.code === 'FUND_LAST_REMAINING' ? 409 : err.code === 'FUND_NOT_FOUND' ? 404 : null;
      if (!status) throw err;
      return res.status(status).json({ success: false, error: err.message });
    }
    logger.info(`ℹ️ 🗑️  [${exchange}/${pair}] Fund removed from config`, { action: 'remove-fund' });
    regimeStateStore.evictFundRegimeStateReadOnly(exchange, pair);
    // Awaited so the engine is done writing this fund's directory before the
    // operator is told to move it. An engine that is down holds nothing.
    const cleanup = await getIPC(exchange).request(IPC_CHANNELS.REGIME_FUND_REMOVED, {}, exchange, pair).catch(engineError);
    if (cleanup?.success === false) {
      logger.warn(`⚠️ [${exchange}/${pair}] Engine did not release the removed fund: ${cleanup.error}`, { action: 'remove-fund', error: cleanup.error });
    }
    res.json({
      success: true,
      exchange,
      pair,
      note: `On-disk state at data/${exchange}/${pair}/ was not deleted. Re-adding ${exchange}/${pair} is refused until that directory is moved or archived.`,
    });
  }));

  // Get config for an exchange/fund
  app.get('/api/:exchange/config', fundRoute((req, res) => {
    const { exchange, pair } = req.fund;
    res.json(getFundConfig(exchange, pair));
  }));

  // Update config for an exchange/fund
  app.put('/api/:exchange/config', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const logger = exchangeLogger(exchange, pair, '/api/:exchange/config');
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, req.body, { unknown: 'error' });
    if (errors.length > 0) return sendValidationErrors(res, errors);

    const { regime: rawRegime, ...updates } = value;
    const prepared = prepareConfigUpdate({
      exchange, pair, updates, rawRegime,
      onProductRejected: ({ productId, errors: productErrors }) => {
        logger.warn(`⚠️ 🛑 [${exchange}/${pair}] Rejected config save: ${productErrors.join('; ')}`, {
          action: 'update-config', productId,
        });
      },
      onDroppedKeys: (droppedKeys) => {
        logger.warn(`⚠️ 🧹 [${exchange}/${pair}] Dropped ${droppedKeys.length} unknown regime key(s) on save: ${droppedKeys.join(', ')}`, {
          action: 'update-config', droppedKeys,
        });
      },
    });
    if (!prepared.valid) {
      if (prepared.status === 409) {
        logger.warn(`⚠️ 🛑 [${exchange}/${pair}] Rejected Dry Run change while the fund is flagged running`, {
          action: 'update-config', dryRun: updates.dryRun,
        });
        return res.status(409).json({ success: false, error: prepared.error });
      }
      return sendValidationErrors(res, prepared.errors);
    }

    const result = await persistConfigUpdate(exchange, pair, prepared, getIPC(exchange));
    if (result.status === 409) {
      logger.warn(`⚠️ 🛑 [${exchange}/${pair}] Engine refused a Dry Run change, nothing was saved: ${result.error}`, {
        action: 'update-config', dryRun: updates.dryRun, error: result.error,
      });
      return res.status(409).json({ success: false, error: result.error });
    }
    if (!result.applied) {
      const { persisted } = result;
      const outcome = persisted
        ? 'Config was saved but the live engine did not apply it'
        : 'Nothing was saved because the engine did not confirm the change';
      logger.error(`❌ 🚨 [${exchange}/${pair}] ${outcome}: ${result.error}`, {
        action: 'update-config', channel: IPC_CHANNELS.REGIME_UPDATE_CONFIG,
        persisted, applied: false, error: result.error,
      });
      return res.status(503).json({
        success: false, persisted, applied: false,
        error: `${outcome}: ${result.error}`,
        config: getFundConfig(exchange, pair),
      });
    }

    res.json({ success: true, persisted: true, applied: true, config: getFundConfig(exchange, pair) });
  }));

  // Get state for an exchange/fund
  app.get('/api/:exchange/state', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const config = getFundConfig(exchange, pair);
    const state = await dcaLegacyState.loadStateAsync(config, exchange, pair);
    res.json(state);
  }));

  // Get candles for an exchange/fund (for charts)
  app.get('/api/:exchange/candles', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;

    const granularity = req.query.granularity || 'ONE_MINUTE';
    const limitParam = req.query.limit ? parseInt(String(req.query.limit), 10) : 60;

    // Validate granularity against valid keys
    if (typeof granularity !== 'string' || !Object.hasOwn(GRANULARITY_SPEC, granularity)) {
      return res.status(400).json({ success: false, error: `granularity must be one of: ${Object.keys(GRANULARITY_SPEC).join(', ')}` });
    }

    // Validate limit is a positive integer within sane bounds
    if (!Number.isFinite(limitParam) || limitParam <= 0 || limitParam > 350) {
      return res.status(400).json({ success: false, error: 'limit must be a positive integer between 1 and 350' });
    }

    const config = getFundConfig(exchange, pair);
    const productId = config.productId;
    const nowMs = Date.now();
    const cached = readCachedCandles(
      candleCache,
      exchange,
      productId,
      /** @type {keyof typeof GRANULARITY_SPEC} */ (granularity),
      limitParam,
      nowMs,
    );
    if (cached) {
      return res.json({ success: true, candles: cached });
    }

    const { getAdapter } = require('../adapters');
    const adapter = getAdapter(exchange);

    const now = Math.floor(nowMs / 1000);
    const seconds = GRANULARITY_SPEC[granularity].seconds;
    const start = now - (limitParam * seconds);

    // The adapter throws on failure (never returns an `{ error }` shape), so
    // there is no result to check here — just propagate as an upstream (502)
    // failure so the UI can tell "exchange is down" from "bad request".
    const result = await adapter.getCandles(productId, start, now, granularity).catch(tagUpstreamStatus(502));

    res.json({ success: true, candles: result });
  }));
};
