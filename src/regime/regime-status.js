// @ts-check
/**
 * Regime Status Synthesis (Stopped / Engine-Down)
 *
 * Canonical builder for the status payload served when a fund's regime
 * engine process is not running for the caller — cleanly stopped (the
 * engine PM2 process's own IPC handler answering `regime:status` with no
 * live engine instance), unreachable (the HTTP gateway's IPC-down
 * fallback), or between ticks while stopped (market-data-service's socket
 * stream). All three previously synthesized this payload independently
 * (issue #357), which let them drift — e.g. the socket stream never
 * re-derived P&L from the fill ledger while the other two did. Any future
 * change to the "engine not running" status shape now only needs to land
 * here.
 */

const { loadFundRegimeStateReadOnly, createInitialRegimePositionState, LIFECYCLE } = require('./regime-state-store');
const dryRunState = require('../engine/dry-run-state');
const { describePlacementIntents } = require('../storage/placement-intent-storage');
const { getCachedFillLedger, createFillLedger } = require('../ledger/fill-ledger');
const { applyDerivedRealized } = require('../ledger/fill-ledger-realized');
const { calculateApyMetrics, valueHeldPosition } = require('../ledger/apy-calculator');
const { buildPendingOrderFinancials } = require('./regime-engine-status');
const celestialHierarchy = require('./celestial-hierarchy');
const { getRegimeConfig, isDryRunFund } = require('../config/config-utils');
const { resolveFundDataDir } = require('../config/fund-paths');
const { createContextLogger } = require('../logger');

const statusLogger = (exchange, pair) => createContextLogger({ module: 'regime-status', exchange, pair });

/**
 * Best-effort last traded price read from an already-loaded fill ledger's
 * parsed fills (no disk I/O of its own — the ledger instance already did
 * that). Used as a stale-but-reasonable market.lastPrice fallback when no
 * live market snapshot is available, e.g. a hard dashboard refresh with no
 * prior socket snapshot to merge with.
 * @param {{getAllFills?: () => Array<{price?: number, timestamp?: number}>}} ledger
 * @returns {number}
 */
const lastPriceFromLedger = (ledger) => {
  const fills = ledger?.getAllFills ? ledger.getAllFills() : [];
  let latest = null;
  for (const fill of fills) {
    if (!latest || (fill.timestamp || 0) > (latest.timestamp || 0)) latest = fill;
  }
  return Number(latest?.price) || 0;
};

/**
 * Stopped status for a dry-run fund: its paper position, realized P&L and
 * paper-tuned config come from dry-run-state.json. The live fill ledger and
 * the live regime-state.json are never opened, and the position is valued at
 * the market price only (no ledger fallback, so no ticker means 0 unrealized).
 * @param {string} exchange
 * @param {string} pair
 * @param {Object} options - The `buildStoppedRegimeStatus` options
 * @returns {Object|null}
 */
const buildStoppedDryRunStatus = (exchange, pair, options) => {
  const { market = null, regime = null, mode = 'STOPPED', requireExistingState = false } = options;

  const loaded = dryRunState.peekState(exchange, pair);
  const saved = loaded?.isDryRun ? loaded : null;
  if (!saved && requireExistingState) return null;

  const position = { ...createInitialRegimePositionState(), ...(saved?.position || {}) };
  const baseConfig = options.config || getRegimeConfig(exchange, pair);
  const config = { ...baseConfig };
  for (const [key, value] of Object.entries(saved?.configOverrides || {})) {
    if (Number.isFinite(value)) config[key] = value;
  }

  const lastPrice = market?.lastPrice || 0;
  position.unrealizedPnL = valueHeldPosition(position, lastPrice).unrealizedPnL;
  // No exchange order lookup applies to simulated orders.
  const { pendingOrders, expectedGainAtTarget } = buildPendingOrderFinancials(
    celestialHierarchy.buildPersistedPendingOrders(position), position, config);

  const status = {
    isRunning: false,
    health: { mode },
    position: celestialHierarchy.omitBodyHistory(position),
    market,
    regime: regime || null,
    pendingOrders,
    apy: calculateApyMetrics(position, config, { lastPrice }),
    lifecycle: {
      lifecycle: position.lifecycle || LIFECYCLE.ACTIVE,
      lifecycleChangedAt: position.lifecycleChangedAt || null,
      lifecycleReason: position.lifecycleReason || null,
      lifecycleClosedCycle: position.lifecycleClosedCycle || null,
    },
    celestial: { ...celestialHierarchy.buildCelestialPayload(position), expectedGainAtTarget },
    config: { maxCycleBuys: config?.maxCycleBuys },
    placementIntents: describePlacementIntents(exchange, pair),
    isDryRun: true,
  };
  if (mode === 'ENGINE_DOWN') status.engineDown = true;
  return status;
};

/**
 * Build the canonical "regime engine not running" status payload for a fund.
 *
 * Re-derives `realizedPnL` / `realizedAssetPnL` from the fill ledger's
 * cycle-pair source of truth, and values the held position at the payload's
 * `market.lastPrice` (`unrealizedPnL`, #2642) — the persisted
 * regime-state.json can be stale (engine stopped before a bugfix landed, or
 * an operator-edited ledger) — and assembles the same payload shape a
 * running engine's `getStatus()` returns, so downstream consumers (IPC
 * callers, HTTP routes, the realtime stream, and the dashboard hooks that
 * read all three) never need to branch on running vs. stopped.
 *
 * Ownership: the returned payload is a read-only view for serialization and
 * inspection. Top-level `position` and `regime` objects are shallow copies
 * (and `celestial` / `pendingOrders` are freshly assembled), while nested
 * objects/arrays carried through from the cached `regime-state.json` (e.g.
 * `position.celestialState`, `position.pendingEntryOrders`,
 * `position.pendingLadderOrders`, `position.drawdownGuard`,
 * `position.macroRegime`, or nested fields on `regime`) may share deeply-frozen
 * references from `loadFundRegimeStateReadOnly` and MUST NOT be mutated.
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {Object} [options]
 * @param {{lastPrice?: number, bid?: number}|null} [options.market] - Live market snapshot to embed; when omitted or still unpriced, `market.lastPrice` falls back to the most recent fill price and `market.stale` is set
 * @param {Object|null} [options.regime] - Live regime-detector snapshot to embed (e.g. from a still-running market-data service); when omitted, falls back to the persisted regime state
 * @param {(orderId: string) => string|null} [options.getOrderStatus] - Live order-status lookup passed through to `buildPersistedPendingOrders` so persisted TPs already known filled/cancelled are dropped rather than shown as phantom rows
 * @param {'STOPPED'|'ENGINE_DOWN'} [options.mode='STOPPED'] - `health.mode`: a clean operator/engine stop vs. an unreachable engine process
 * @param {boolean} [options.cachedLedger=true] - Use the read-only cached ledger (issue #183 — cheap for the HTTP/socket poll paths that call this repeatedly) instead of constructing a fresh instance. Ignored when `options.fillLedger` is provided.
 * @param {boolean} [options.requireExistingState=false] - Return `null` instead of a synthesized default when no regime-state.json exists yet, or it fails to load — lets a genuine IPC outage on a first-time fund surface as an error rather than a fake "stopped" status
 * @param {Object} [options.config] - Pre-loaded regime config (skips `getRegimeConfig`) — mainly for tests
 * @param {Object} [options.regimeState] - Pre-loaded `{position, regime, isDryRun}` state (skips the read-only cached state load) — mainly for tests
 * @param {Object} [options.fillLedger] - Pre-loaded fill ledger instance (skips `getCachedFillLedger`/`createFillLedger`) — mainly for tests
 * @param {boolean} [options.dryRun] - Override the fund's `dryRun` flag (otherwise read from the fund config, as the engine does) — mainly for tests
 * @returns {Object|null} Status payload shape-compatible with a running engine's `getStatus()`, or `null` when `requireExistingState` is set and there's nothing on disk to report
 */
const buildStoppedRegimeStatus = (exchange, pair, options = {}) => {
  const {
    market = null,
    regime = null,
    getOrderStatus,
    mode = 'STOPPED',
    cachedLedger = true,
    requireExistingState = false,
  } = options;

  const logger = statusLogger(exchange, pair);

  // A dry-run fund's position and P&L live in dry-run-state.json, never in
  // the live regime-state.json or fill ledger (#2648).
  if (options.dryRun ?? isDryRunFund(exchange, pair)) {
    return buildStoppedDryRunStatus(exchange, pair, options);
  }

  // loadFundRegimeState synthesizes an initial empty state when no file exists,
  // so a caller that must distinguish "no fund data yet" from "cleanly
  // stopped with real data" (the HTTP offline fallback — it wants a true IPC
  // outage on a first-time fund to surface as a 503, not a fake stopped
  // status) needs the existence check up front. Skipped when the caller
  // already supplies regimeState directly (tests, mainly).
  if (requireExistingState && !options.regimeState) {
    const fs = require('fs');
    const path = require('path');
    const stateFile = path.join(resolveFundDataDir(exchange, pair), 'regime-state.json');
    if (!fs.existsSync(stateFile)) return null;
  }

  let savedState;
  try {
    savedState = options.regimeState || loadFundRegimeStateReadOnly(exchange, pair);
  } catch (err) {
    if (requireExistingState) return null;
    throw err;
  }

  // Derived shallow copy: `savedState` may be a caller-supplied or deeply-frozen
  // cached object and this builder enriches top-level scalars (`realizedPnL`,
  // `unrealizedPnL`) without writing back into it. Nested objects/arrays remain
  // shared read-only references from the frozen cache.
  const position = savedState?.position ? { ...savedState.position } : null;
  const config = options.config || getRegimeConfig(exchange, pair);

  // Re-derive over the ledger so realizedPnL / realizedAssetPnL reflect
  // current state — persisted values can be stale (engine stopped before a
  // bugfix landed, or operator-edited ledger).
  let ledger = null;
  if (position) {
    try {
      const productId = config.productId || pair;
      ledger = options.fillLedger || (cachedLedger
        ? getCachedFillLedger(exchange, productId, pair)
        : createFillLedger(exchange, productId, pair));
      const derived = ledger.getDerivedRealizedPnL();
      applyDerivedRealized(position, derived);
    } catch (e) {
      logger.warn(`⚠️ [${exchange}/${pair}] offline cycle-pair derivation failed: ${e.message}`, {
        action: 'offline-derive',
        error: e.message,
      });
    }
  }

  const lastPrice = market?.lastPrice || (ledger ? lastPriceFromLedger(ledger) : 0);
  // The saved unrealizedPnL is from the engine's last tick; value the held
  // position at the same price this payload carries and APY uses.
  if (position) position.unrealizedPnL = valueHeldPosition(position, lastPrice).unrealizedPnL;
  const apy = position ? calculateApyMetrics(position, config, { lastPrice }) : {};
  const { pendingOrders, expectedGainAtTarget } = buildPendingOrderFinancials(
    celestialHierarchy.buildPersistedPendingOrders(position, getOrderStatus), position, config);
  const celestial = { ...celestialHierarchy.buildCelestialPayload(position), expectedGainAtTarget };

  const status = {
    isRunning: false,
    health: { mode },
    position: celestialHierarchy.omitBodyHistory(position),
    // Publish the price the position and APY were valued at: a live market
    // with no ticker yet falls back to the ledger price, marked stale.
    market: market?.lastPrice ? market : (lastPrice ? { ...(market || {}), lastPrice, stale: true } : market),
    regime: regime || (savedState?.regime ? { ...savedState.regime } : null),
    pendingOrders,
    apy,
    lifecycle: {
      lifecycle: position?.lifecycle || LIFECYCLE.ACTIVE,
      lifecycleChangedAt: position?.lifecycleChangedAt || null,
      lifecycleReason: position?.lifecycleReason || null,
      lifecycleClosedCycle: position?.lifecycleClosedCycle || null,
    },
    celestial,
    config: { maxCycleBuys: config?.maxCycleBuys },
    // Unresolved placement intents must be visible precisely when the engine is
    // NOT running — a crash inside the dispatch window is the case that leaves
    // one behind (#472).
    placementIntents: describePlacementIntents(exchange, pair),
    isDryRun: savedState?.isDryRun || false,
  };

  // The dashboard's "Engine Unreachable" vs "Engine Stopped" banner reads
  // status.engineDown (not just health.mode) — only set it for the genuine
  // IPC-outage case so a clean stop doesn't alarm the operator.
  if (mode === 'ENGINE_DOWN') status.engineDown = true;

  return status;
};

module.exports = { buildStoppedRegimeStatus };
