// @ts-check
/**
 * Dashboard projection for an existing regime engine. The engine refreshes
 * accounting first and supplies current runtime references on every read.
 * Stopped-process synthesis remains in regime-status.js.
 */
const { LIFECYCLE } = require('./regime-state-store');
const { describePlacementIntents } = require('../storage/placement-intent-storage');
const celestialHierarchy = require('./celestial-hierarchy');
const { DEFAULT_FEE_RATE_PER_SIDE } = require('../../shared/fee-defaults.mjs');
const { TIER_HOLDBACK_SCALE } = require('../../shared/celestial-tiers.mjs');
const { getLadderAutoSwitch, resolveEffectiveEntryMode } = require('./regime-pure-helpers');
const { classifyTpFill } = require('./regime-sell-booking');
const { fundDataSignature } = require('../ipc/status-demand');

/**
 * Build the dashboard pendingOrders payload: enrich the executor's tracked
 * orders with body/cost-basis metadata, then union any body TPs the executor
 * doesn't track in-memory (after engine stop, or pre-reconcile after start).
 */
const buildPendingOrders = (executorOrders, positionState) => {
  const bodies = positionState.celestialBodies || [];
  const enriched = executorOrders.map(order => {
    if (order.type === 'take_profit') {
      const body = bodies.find(b => b.tpOrderId === order.orderId);
      if (body) {
        const tierCfg = celestialHierarchy.getTierConfig(body.tier);
        return {
          ...order,
          type: 'body_tp',
          tpPercent: body.avgPrice > 0 ? ((order.price - body.avgPrice) / body.avgPrice * 100).toFixed(2) : null,
          bodyId: body.id,
          bodyTier: body.tier,
          tierEmoji: tierCfg?.emoji || '🛰️',
          bodyAvgCost: body.avgPrice,
          bodyBtcQty: body.assetQty,
          bodyCostBasis: body.costBasis,
        };
      }
      if (positionState.avgCostBasis > 0) {
        return {
          ...order,
          tpPercent: ((order.price - positionState.avgCostBasis) / positionState.avgCostBasis * 100).toFixed(2),
        };
      }
      return order;
    }
    if (order.type === 'body_tp' || order.type === 'satellite_tp') {
      const body = bodies.find(b => b.tpOrderId === order.orderId);
      const avgPrice = body ? body.avgPrice : 0;
      const tierCfg = body ? celestialHierarchy.getTierConfig(body.tier) : null;
      return {
        ...order,
        tpPercent: avgPrice > 0 ? ((order.price - avgPrice) / avgPrice * 100).toFixed(2) : null,
        bodyId: body?.id || null,
        bodyTier: body?.tier || null,
        tierEmoji: tierCfg?.emoji || '🛰️',
        bodyAvgCost: avgPrice,
        bodyBtcQty: body?.assetQty ?? order.size,
        bodyCostBasis: body?.costBasis || 0,
      };
    }
    return order;
  });

  const known = new Set(enriched.map(o => o.orderId));
  for (const body of bodies) {
    if (!body.tpOrderId || known.has(body.tpOrderId)) continue;
    enriched.push(celestialHierarchy.buildBodyTpOrder(body));
  }
  return enriched;
};

/**
 * Estimate a resting TP from its order and body. Keep the sold share of
 * cost for the displayed average. Quote P&L follows the booking rule and
 * charges the whole body when the order would close it.
 * @param {Object} order
 * @param {Object|null|undefined} body
 * @param {Object} position
 * @param {Object} config
 */
const estimateTakeProfit = (order, body, position, config) => {
  const avgCost = order.bodyAvgCost || body?.avgPrice || position?.avgCostBasis || 0;
  const sellValue = order.size * order.price;
  const estSellFee = sellValue * (config.feeRate ?? DEFAULT_FEE_RATE_PER_SIDE);
  const bodyCost = order.bodyCostBasis || body?.costBasis;
  const bodyQty = order.bodyBtcQty || body?.assetQty;
  const proratedCost = bodyCost && bodyQty ? (bodyCost / bodyQty) * order.size : null;
  const estCostBasis = proratedCost || (avgCost > 0 ? avgCost * order.size : null);
  const fill = body && Number.isFinite(bodyCost) && bodyQty > 0
    ? classifyTpFill({
      body: { assetQty: bodyQty, costBasis: bodyCost, assetOnOrder: body.assetOnOrder || order.size },
      summary: { totalSize: order.size, totalValue: sellValue, totalFees: estSellFee },
    })
    : null;
  const estPnl = fill?.pnl ?? (estCostBasis === null ? null : sellValue - estSellFee - estCostBasis);

  let estHoldback = null;
  if (fill?.isPartial) {
    estHoldback = 0;
  } else if (typeof body?.assetQty === 'number' && body.assetQty >= order.size) {
    // Equality is intentional when the exchange minimum requires selling the full body.
    estHoldback = body.assetQty - order.size;
  } else if (order.price > avgCost) {
    // Legacy and stale quantities lack exact holdback. Invert the sizing
    // formula using the same tier scale and cap as position-sizer.js.
    const tierScale = TIER_HOLDBACK_SCALE[body?.tier] || 1;
    const ratio = Math.min((config.holdbackRatio ?? 0.5) * tierScale, 0.95);
    const denominator = order.price * (1 - ratio) + avgCost * ratio;
    if (denominator > 0) estHoldback = order.size * (order.price - avgCost) * ratio / denominator;
  }
  const showTpPercent = body || order.type === 'body_tp' || order.type === 'satellite_tp';
  const tpPercent = order.tpPercent || (showTpPercent && avgCost > 0
    ? ((order.price - avgCost) / avgCost * 100).toFixed(2)
    : null);
  return { estSellFee, estCostBasis, estPnl, estHoldback, tpPercent };
};

/** @param {Object[]} orders @param {Object|null} position @param {Object} config */
const buildPendingOrderFinancials = (orders, position, config) => {
  const bodiesByOrderId = new Map((position?.celestialBodies || [])
    .filter(body => body.tpOrderId)
    .map(body => [body.tpOrderId, body]));
  let expectedGainAtTarget = 0;
  const pendingOrders = orders.map(order => {
    if (order.type !== 'take_profit' && order.type !== 'body_tp' && order.type !== 'satellite_tp') return order;
    const body = bodiesByOrderId.get(order.orderId);
    const estimate = estimateTakeProfit(order, body, position, config);
    if (body && order.status === 'open' && Number.isFinite(estimate.estPnl)) {
      expectedGainAtTarget += estimate.estPnl;
    }
    return { ...order, ...estimate };
  });
  return { pendingOrders, expectedGainAtTarget };
};

/**
 * Signature of what `regime:state` and `regime:changed` report about a running
 * fund, read without building its status. It changes when that status would.
 * @param {{orderExecutor: any, positionState: any}} dependencies
 * @returns {string}
 */
const runningFundSignature = ({ orderExecutor, positionState }) => {
  const pendingOrders = orderExecutor.capabilities?.liveReconciliation
    ? [...orderExecutor.getPendingOrdersList(), ...(positionState.celestialBodies || []).map(body => ({ orderId: body.tpOrderId }))]
    : [];
  return `${positionState.lifecycle}|${fundDataSignature({ orders: orderExecutor.getPendingCounts(), pendingOrders, position: positionState })}`;
};

/**
 * Assemble the existing engine status payload without capturing runtime state.
 * @param {Object} dependencies - Current engine services, state and flags.
 * @returns {Object}
 */
const buildRegimeEngineStatus = ({
  exchange, pair, isRunning, isDryRun, config, marketState, positionState,
  regimeDetector, macroRegime, healthMonitor, tailEvents, riskManager,
  orderExecutor, aggressivenessController, fillDrift, positionCoverage, entryGate, calculateApyMetrics,
  tpOptimizer, sizeOptimizer, fillLedger,
  feeRate = config.feeRate ?? DEFAULT_FEE_RATE_PER_SIDE,
}) => {
  const executorOrders = orderExecutor.capabilities?.liveReconciliation
    ? orderExecutor.getPendingOrdersList()
    : [];
  const dryRunState = isDryRun ? orderExecutor.getDryRunState() : null;
  const pendingEntry = isDryRun
    ? dryRunState.pendingOrders.find(order => order.type === 'entry')
    : executorOrders.find(order => order.type === 'entry');
  const orders = dryRunState?.pendingOrders ?? (orderExecutor.capabilities?.liveReconciliation
    ? buildPendingOrders(executorOrders, positionState)
    : []);
  const { pendingOrders, expectedGainAtTarget } = buildPendingOrderFinancials(orders, positionState, { ...config, feeRate });
  const autoSwitch = getLadderAutoSwitch(config, marketState);
  const effectiveStaleMs = orderExecutor.capabilities?.liveReconciliation
    ? orderExecutor.getEffectiveStaleMs()
    : config.orderStaleMs;
  // Same timeout the Fill Time Stats card shows, so "Stale" matches "Timeout".
  const fillStaleMs = pendingEntry?.staleMs ?? effectiveStaleMs;
  return {
    isRunning,
    isDryRun,
    market: marketState,
    position: celestialHierarchy.omitBodyHistory(positionState),
    activeCycleId: fillLedger.getCurrentCycleId?.() ?? positionState.activeCycleId ?? null,
    regime: regimeDetector.getState(),
    macro: macroRegime ? {
      ...macroRegime.getState(),
      recoveryLevels: macroRegime.getRecoveryLevels?.() ?? null,
    } : null,
    // Recommended level, Auto-follow and Cash Pacing; null while Macro Regime is off.
    aggressiveness: macroRegime ? aggressivenessController.getStatus() : null,
    health: healthMonitor.getState(),
    pause: tailEvents.getPauseState(),
    risk: riskManager.getState(),
    orders: orderExecutor.getPendingCounts(),
    pendingOrders: isDryRun ? [] : pendingOrders,
    fillDrift,
    positionCoverage,
    entryGate,
    apy: calculateApyMetrics(),
    dryRun: dryRunState ? { ...dryRunState, pendingOrders } : null,
    tpOptimizer: tpOptimizer.getStatus(),
    sizeOptimizer: sizeOptimizer.getStatus(),
    fillTimeStats: fillLedger.getFillTimeStats ? fillLedger.getFillTimeStats(7, fillStaleMs) : null,
    effectiveStaleMs,
    pendingEntryStaleMs: pendingEntry?.staleMs ?? null,
    // Include current config for real-time dashboard updates
    config: {
      maxUsdcDeployed: config.maxUsdcDeployed,
      baseSizeUsdc: config.baseSizeUsdc,
      maxCycleBuys: config.maxCycleBuys,
      trendScale: config.trendScale,
      tpMinPercent: config.tpMinPercent,
      tpMaxPercent: config.tpMaxPercent,
      holdbackRatio: config.holdbackRatio,
      feeRatePerSide: feeRate,
      entryMode: config.entryMode || 'reactive',
      ladderAutoSwitch: config.ladderAutoSwitch || false,
      ladderMaxAthDropPct: config.ladderMaxAthDropPct || 80,
      ladderSpacingMode: config.ladderSpacingMode || 'sqrt',
      ladderSizeMode: config.ladderSizeMode || 'fibonacci',
      ladderMinSpacingPct: config.ladderMinSpacingPct || 0.5,
      maxCelestialBodies: config.maxCelestialBodies || 10,
      mergeProximityScale: config.mergeProximityScale ?? 1.0,
      macroEnabled: config.macroEnabled || false,
    },
    entryMode: resolveEffectiveEntryMode(config, marketState, positionState),
    entryModeOverride: positionState.entryModeOverride || null,
    autoSwitch: autoSwitch ? {
      ...autoSwitch,
      volExpansion: parseFloat(autoSwitch.volExpansion.toFixed(2)),
    } : null,
    ladder: positionState.ladderActive ? {
      active: true,
      placedAt: positionState.ladderPlacedAt,
      lowerBound: positionState.ladderLowerBound,
      pendingOrders: positionState.pendingLadderOrders?.length || 0,
      committedUsdc: (positionState.pendingLadderOrders || []).reduce((sum, o) => sum + (o.sizeUsdc || 0), 0),
    } : null,
    celestial: { ...celestialHierarchy.buildCelestialPayload(positionState), expectedGainAtTarget },
    lifecycle: {
      lifecycle: positionState.lifecycle || LIFECYCLE.ACTIVE,
      lifecycleChangedAt: positionState.lifecycleChangedAt || null,
      lifecycleReason: positionState.lifecycleReason || null,
      lifecycleClosedCycle: positionState.lifecycleClosedCycle || null,
    },
    placementIntents: isDryRun ? [] : describePlacementIntents(exchange, pair),
  };
};

module.exports = { buildRegimeEngineStatus, runningFundSignature, buildPendingOrderFinancials };
