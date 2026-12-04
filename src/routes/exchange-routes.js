// @ts-check
/**
 * Exchange Management & Per-Exchange API Routes
 */

const dcaLegacyState = require('../dca-legacy-state');
const regimeStateStore = require('../regime-state-store');
const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const { buildActiveFundSummary } = require('../fund-summary');
const {
  getFundConfig,
  getGlobalConfig,
  getConfiguredFunds,
  getEnabledExchanges,
  resolveConfiguredPair,
  getRegimeConfig,
  addFund,
  removeFund,
  checkFundProduct,
  getFundStateConflict,
} = require('../config-utils');
const { createContextLogger } = require('../logger');
const { shouldAutoResumeRegime } = require('../shared-utils');
const { isPlainObject, isFiniteNumber } = require('../value-guards');
const { validateConfigUpdate } = require('../schema-validate');
const { validateAndSanitizeRegimeConfig } = require('../config-validator');
const { EXCHANGE_CONFIG_SCHEMA } = require('../config-settings/exchange');
const { prepareConfigUpdate, persistConfigUpdate } = require('./config-update');
const { fundRoute, createIPCResolver, sendValidationErrors } = require('./route-utils');

/**
 * Tag a rejected promise's error with an HTTP status before rethrowing, so
 * the error-handling middleware (src/gateway-app.js) responds with that status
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
 * @param {import('express').Express} app
 * @param {{exchangeIPCMap: Object}} deps
 */
module.exports = (app, deps) => {
  const { exchangeIPCMap } = deps;
  const getIPC = createIPCResolver(exchangeIPCMap);
  const getEngineDown = (exchange) => {
    const ipc = exchangeIPCMap?.[exchange];
    return typeof ipc?.isConnected === 'function' ? !ipc.isConnected() : false;
  };

  // Get list of all exchanges (with each fund flattened into the array).
  // Returns one entry per (exchange, pair) — the legacy `name` field is the
  // exchange name, and `pair`/`productId` identify the specific fund. The UI
  // groups by exchange when needed but iterates funds 1:1 with this array.
  app.get('/api/exchanges', (req, res) => {
    const funds = getConfiguredFunds();
    const enabled = getEnabledExchanges();

    const exchanges = funds.map(({ exchange, pair }) => {
      const config = getFundConfig(exchange, pair);
      const strategy = config.dcaStrategy || 'fixed';
      const hasRegimeConfig = !!(config.regime && Object.keys(config.regime).length > 0);
      const engineDown = getEngineDown(exchange);
      // Surface fund lifecycle from saved regime state so the UI can render
      // Draining/Closed badges without an extra round-trip. A corrupt fund file
      // reports lifecycle 'unknown' with stateError rather than failing the list.
      const { state: regimeState, error: stateError } = regimeStateStore.loadFundRegimeStateReadOnlySafe(exchange, pair);
      const lifecycle = stateError ? 'unknown' : (regimeState?.position?.lifecycle || 'active');
      return {
        name: exchange,
        exchange,
        pair,
        enabled: config.enabled,
        dryRun: config.dryRun,
        productId: config.productId,
        strategy,
        regimeRunning: !engineDown && shouldAutoResumeRegime(exchange, pair),
        engineDown,
        hasRegimeConfig,
        lifecycle,
        lifecycleChangedAt: regimeState?.position?.lifecycleChangedAt || null,
        lifecycleReason: regimeState?.position?.lifecycleReason || null,
        stateError,
      };
    });

    const globalConfig = getGlobalConfig();
    res.json({ exchanges, enabled, simpleDcaEnabled: globalConfig.simpleDcaEnabled ?? false });
  });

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

    if (totalAllocation !== undefined && (!isFiniteNumber(totalAllocation) || totalAllocation < 100)) {
      return res.status(400).json({ success: false, error: 'totalAllocation must be a finite number of at least 100' });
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
    // addFund implementation repeats this guard for non-route callers.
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
        enabled: false, // Operator must explicitly enable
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
      addFund(exchange, pair, initialConfig);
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
      const duplicate = /already exists/i.test(err.message);
      res.status(duplicate ? 409 : 400).json({ success: false, error: err.message });
    }
  });

  // Remove a fund. Refuses unless the fund is closed (lifecycle === 'closed')
  // and the engine is not running. Does NOT delete on-disk state files —
  // the directory must be moved or archived before this pair can be re-added.
  app.delete('/api/:exchange/funds/:pair', (req, res) => {
    const { exchange } = req.params;
    const resolved = resolveConfiguredPair(exchange, req.params.pair);
    if (resolved.error) {
      const malformed = /^Invalid pair\./i.test(resolved.error);
      return res.status(malformed ? 400 : 404).json({ success: false, error: resolved.error });
    }
    const pair = resolved.pair;
    const regimeState = regimeStateStore.loadFundRegimeState(exchange, pair);
    const lifecycle = regimeState?.position?.lifecycle || 'active';
    if (lifecycle !== 'closed') {
      return res.status(400).json({
        success: false,
        error: `Refusing to remove fund: lifecycle is '${lifecycle}'. Close the fund first via POST /api/${exchange}/regime/close?pair=${encodeURIComponent(pair)}, then wait for it to drain.`,
      });
    }
    if (shouldAutoResumeRegime(exchange, pair)) {
      return res.status(400).json({
        success: false,
        error: 'Refusing to remove fund: regime engine is still flagged as running. Stop it first.',
      });
    }
    try {
      removeFund(exchange, pair);
      exchangeLogger(exchange, pair, '/api/:exchange/funds/:pair').info(`ℹ️ 🗑️  [${exchange}/${pair}] Fund removed from config`, { action: 'remove-fund' });
      res.json({
        success: true,
        exchange,
        pair,
        note: `On-disk state at data/${exchange}/${pair}/ was not deleted. Re-adding ${exchange}/${pair} is refused until that directory is moved or archived.`,
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  const readFundConfig = fundRoute((req, res) => {
    const { exchange, pair } = req.fund;
    res.json(getFundConfig(exchange, pair));
  });

  // Get config for an exchange/fund. Keep the reserved backup namespace out of exchange config routing.
  app.get('/api/:exchange/config', (req, res, next) => {
    if (req.params.exchange.toLowerCase() === 'backups') return next();
    return readFundConfig(req, res, next);
  });

  // Update config for an exchange/fund
  app.put('/api/:exchange/config', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const logger = exchangeLogger(exchange, pair, '/api/:exchange/config');
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, req.body, { unknown: 'error' });
    if (errors.length > 0) return sendValidationErrors(res, errors);

    const { regime: rawRegime, schedulerInterval: _schedulerInterval, simpleDcaEnabled: _simpleDcaEnabled, daysToSpread: _daysToSpread, ...updates } = value;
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
    if (!result.applied) {
      logger.error(`❌ 🚨 [${exchange}/${pair}] Config persisted but live engine update failed: ${result.error}`, {
        action: 'update-config', channel: IPC_CHANNELS.REGIME_UPDATE_CONFIG,
        persisted: true, applied: false, error: result.error,
      });
      return res.status(503).json({
        success: false, persisted: true, applied: false,
        error: `Config was saved but the live engine did not apply it: ${result.error}`,
        config: getFundConfig(exchange, pair),
      });
    }

    res.json({ success: true, persisted: true, applied: true, config: getFundConfig(exchange, pair) });
  }));

  // Get state for an exchange/fund
  app.get('/api/:exchange/state', fundRoute((req, res) => {
    const { exchange, pair } = req.fund;
    const config = getFundConfig(exchange, pair);
    const state = dcaLegacyState.loadState(config, exchange, pair);
    res.json(state);
  }));

  // Get summary for an exchange/fund.
  // Match App.jsx's strategy selection. With Simple DCA disabled, keep using
  // regime data even when the config still carries a legacy DCA strategy.
  app.get('/api/:exchange/summary', fundRoute((req, res) => {
    const { exchange, pair } = req.fund;

    res.json(buildActiveFundSummary(exchange, pair));
  }));

  // Get candles for an exchange/fund (for charts)
  app.get('/api/:exchange/candles', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;

    const granularitySeconds = {
      'ONE_MINUTE': 60, 'FIVE_MINUTE': 300, 'FIFTEEN_MINUTE': 900,
      'ONE_HOUR': 3600, 'SIX_HOUR': 21600, 'ONE_DAY': 86400,
    };

    const granularity = req.query.granularity || 'ONE_MINUTE';
    const limitParam = req.query.limit ? parseInt(String(req.query.limit), 10) : 60;

    // Validate granularity against valid keys
    if (typeof granularity !== 'string' || !Object.hasOwn(granularitySeconds, granularity)) {
      return res.status(400).json({ success: false, error: `granularity must be one of: ${Object.keys(granularitySeconds).join(', ')}` });
    }

    // Validate limit is a positive integer within sane bounds
    if (!Number.isFinite(limitParam) || limitParam <= 0 || limitParam > 350) {
      return res.status(400).json({ success: false, error: 'limit must be a positive integer between 1 and 350' });
    }

    const config = getFundConfig(exchange, pair);
    const { getAdapter } = require('../adapters');
    const adapter = getAdapter(exchange);

    const productId = config.productId;
    const now = Math.floor(Date.now() / 1000);
    const seconds = granularitySeconds[granularity];
    const start = now - (limitParam * seconds);

    // The adapter throws on failure (never returns an `{ error }` shape), so
    // there is no result to check here — just propagate as an upstream (502)
    // failure so the UI can tell "exchange is down" from "bad request".
    const result = await adapter.getCandles(productId, start, now, granularity).catch(tagUpstreamStatus(502));

    res.json({ success: true, candles: result });
  }));
};
