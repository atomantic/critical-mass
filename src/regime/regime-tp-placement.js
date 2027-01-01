'use strict';

/**
 * Take-profit placement for one fund: the base dynamic TP percent, the
 * per-body TP (`placeBodyTp`) with its single retry, and
 * `placeTakeProfitOrder`, which places every body's missing TP. Extracted
 * verbatim from regime-engine (issue #1980); the engine wires
 * `createTpPlacement({...})` and hands these functions to the fill handlers,
 * the reconcile loop, startup recovery, the operator actions and the dry-run
 * fill handlers exactly as before.
 *
 * Holdback is the design, not a partial fill: a body's TP is placed for
 * `body.assetOnOrder = body.assetQty − planned holdback`, sized by the
 * position sizer with the tier's holdback scale, and the remainder is kept as
 * asset-side profit. The percent floors (round-trip fees, one-satoshi
 * holdback), the override / manual / merge-cap precedence, the price rounding
 * and the minimum-order fallback are unchanged. Nothing here books P&L:
 * realized P&L comes only from the fill ledger's cycle-pair annotations
 * (refreshRealizedFromCyclePairs).
 *
 * `ctx` (FundContext) holds fund state, shared placement guard
 * (`ctx.tpPlacementInFlight`), and live views (`ctx.marketState`,
 * `ctx.macroRegime`, `ctx.productDetails`). The dust-wait log map
 * (`dustWaitLoggedQty`) and negative-P&L log throttles live here in their
 * owning module; sell/merge paths clear stale dust entries via
 * `clearDustWaitLog(bodyId)`.
 */

const { classifyBodyTpCancellation } = require('../engine/cancellation-result');
const celestialHierarchy = require('./celestial-hierarchy');
const { REGIME_DEFAULTS } = require('../../shared/regime-fields.mjs');
const { expectedRecoveryLevels, planRecoveryTp, handBackRecoveryBodies } = require('./recovery-targets');
const { tradeEvents } = require('../trade-events');
const { DEFAULT_FEE_RATE_PER_SIDE } = require('../../shared/fee-defaults.mjs');
const { isBaseAssetFee, baseFeeCashflow } = require('../../shared/cycle-pairing.mjs');
const { fmtCurrency: fmtPrice, floorToIncrement, sleep } = require('../shared-utils');
const { clamp, roundAsset, roundPrice } = require('./volatility-utils');
const { PLACEMENT_RETRY_DELAY_MS } = require('../timing-constants');
const { mapWithConcurrencySettled } = require('../concurrency');

/** Bounded concurrency cap for per-body take-profit exchange operations. */
const BODY_TP_CONCURRENCY = 5;

/**
 * @typedef {{tpPrice: number} & (
 *   {skip?: never, sellQty: number, holdbackQty: number, finalTpPct: number,
 *     tierCfg: ReturnType<typeof celestialHierarchy.getTierConfig>,
 *     fullQtyFallback: {sellQty: number, fullQty: number, baseMinSize: number}|null,
 *     recovery?: import('./recovery-targets').RecoveryState} |
 *   {skip: 'at_or_below_avg'} | {skip: 'zero_sell_qty'} |
 *   {skip: 'negative_pnl', finalTpPct: number, finalEstPnl: number} |
 *   {skip: 'full_qty_negative_pnl', fullQty: number, fullPnl: number} |
 *   {skip: 'dust', dust: true, fullQty: number, roundedFullQty: number, baseMinSize: number}
 * )} BodyTpPlan
 */

/** @typedef {import('./regime-engine-context').FundContext} FundContext */
/** @typedef {Pick<import('../types').OrderExecutor, 'placeBodyTpOrder'|'cancelBodyTpOrder'>} TpPlacementExecutor */
/** @typedef {Pick<import('../types').RegimeStrategyConfig, 'tpMinPercent'|'tpMaxPercent'|'tpMult'|'cautionTpMult'|'staleDataMs'|
 *   'feeRate'|'holdbackRatio'|'recoveryTargetsEnabled'|'recoveryStrandedPct'|'longTermBiasEnabled'>} TpPlacementConfig */
/** @typedef {Pick<FundContext, 'exchange'|'baseCurrency'|'isDryRun'|'logger'|
 *   'positionState'|'fillLedger'|'tpPlacementInFlight'|'getPriceIncrement'> & Partial<Pick<FundContext, 'getFeeRate'|'getTakerFeeRate'|'getAdapter'|'productId'>> & {
 *   config: TpPlacementConfig,
 *   positionSizer: Pick<FundContext['positionSizer'], 'calculateTakeProfitSize'>,
 *   getOrderExecutor: () => TpPlacementExecutor,
 *   marketState: Pick<import('../types').MarketState, 'recentSwing'|'lastPrice'> & Partial<Pick<import('../types').MarketState, 'bid'|'ask'|'lastUpdate'>>,
 *   macroRegime: {getMultipliers: () => {tpMult: number}, getRecoveryLevels: () => import('./recovery-targets').RecoveryLevels}|null,
 *   productDetails: Pick<import('../types').ProductIncrements, 'baseIncrement'|'baseMinSize'>|null,
 *   orphanGate?: Pick<FundContext['orphanGate'], 'blocks'|'describeFor'|'add'>
 * }} TpPlacementContext */
/**
 * @typedef {object} TpPlacementDeps
 * @property {TpPlacementContext} ctx
 * @property {Pick<ReturnType<typeof import('./regime-detector').createRegimeDetector>, 'getMode'>} regimeDetector
 * @property {ReturnType<typeof import('./regime-state-persistence').createEngineStatePersistence>['saveLiveStateGuarded']} saveLiveStateGuarded
 */

const POST_ONLY_REJECTED = 'post_only_rejected';
const POST_ONLY_MAX_RETRIES = 3;

/**
 * @param {TpPlacementDeps} deps
 */
const createTpPlacement = ({
  ctx,
  regimeDetector,
  // State persistence (regime-state-persistence)
  saveLiveStateGuarded,
}) => {
  const {
    exchange, baseCurrency, isDryRun, config, logger, positionState, fillLedger, positionSizer,
    tpPlacementInFlight, getOrderExecutor, getPriceIncrement,
    orphanGate = { blocks: () => false, describeFor: () => '', add: () => {} },
  } = ctx;
  const dustWaitLoggedQty = new Map(); // bodyId -> last-logged sub-min rounded qty
  const negativePnlLoggedPrice = new WeakMap(); // body -> last rejected TP price; no persisted state
  const flooredNegativePnlKey = new WeakMap(); // body -> last (tpPrice:assetQty:costBasis) cancelled after adapter flooring broke the $0.01 floor while baseIncrement was unloaded
  const gateLoggedFor = new Map(); // bodyId -> gate description last logged by placeBodyTp

  /**
   * Calculate base dynamic TP percentage (without tier adjustments)
   * Used for candidate TP calculations and merge proximity checks.
   * The swing term is clamped to [tpMinPercent, tpMaxPercent] before the
   * regime and macro multipliers apply: the optimizer's minimum is usually
   * above the swing term, and multiplying first left them with no effect. The
   * result is clamped again, so a multiplier below 1 never goes under the
   * minimum (#3058).
   * @returns {number} TP percentage
   */
  const calculateDynamicTpPercent = () => {
    const { recentSwing, lastPrice } = ctx.marketState;
    const swingPercent = recentSwing > 0 && lastPrice > 0
      ? (config.tpMult * recentSwing / lastPrice) * 100
      : config.tpMinPercent;
    let tpPercent = clamp(swingPercent, config.tpMinPercent, config.tpMaxPercent);

    const regime = regimeDetector.getMode();
    if (regime === 'CAUTION') {
      tpPercent *= Number.isFinite(config.cautionTpMult) && config.cautionTpMult > 0
        ? config.cautionTpMult
        : REGIME_DEFAULTS.cautionTpMult;
    }
    else if (regime === 'TREND') tpPercent *= 0.8;

    const macroTpMult = ctx.macroRegime?.getMultipliers().tpMult ?? 1.0;
    tpPercent *= macroTpMult;

    return clamp(tpPercent, config.tpMinPercent, config.tpMaxPercent);
  };

  /**
   * Base asset the body's buys paid as fees (#2989). The exchange delivered
   * each such buy net of its fee, while `body.assetQty` stays the gross
   * matched quantity (the fee is charged to reserves in the ledger), so the
   * wallet holds this much less than the body for its own buys. Each tranche
   * in `body.buyOrders` carries its order's fee in proportion to the
   * tranche's share of that order. Merged bodies list every tranche they
   * absorbed, and split bodies list only their own share, so bodies that
   * share a source order never reserve its fee twice. A source order with no
   * sized tranche (legacy record) reserves its whole fee. Rebates never raise
   * the sellable quantity.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @returns {number}
   */
  const baseBuyFeeQtyFor = (body) => {
    if (typeof fillLedger?.getFillsForOrder !== 'function') return 0;
    /** @type {Map<string, number|null>} orderId -> body's share of the order (null = whole order) */
    const shares = new Map();
    for (const tranche of body.buyOrders || []) {
      if (!tranche?.orderId) continue;
      const qty = Number(tranche.assetQty);
      const prior = shares.get(tranche.orderId);
      if (qty > 0) shares.set(tranche.orderId, (prior ?? 0) + qty);
      else if (prior === undefined) shares.set(tranche.orderId, null);
    }
    for (const orderId of body.sourceOrderIds || []) {
      if (orderId && !shares.has(orderId)) shares.set(orderId, null);
    }
    let feeQty = 0;
    for (const [orderId, share] of shares) {
      let size = 0;
      let charged = 0;
      for (const fill of fillLedger.getFillsForOrder(orderId)) {
        if (fill.side !== 'buy') continue;
        size += Number(fill.size) || 0;
        charged -= baseFeeCashflow(fill, baseCurrency);
      }
      if (!(charged > 0) || !(size > 0)) continue;
      feeQty += share === null ? charged : charged * Math.min(share / size, 1);
    }
    return feeQty;
  };

  /**
   * The sell quantity a body's TP carries at a given price: the position
   * sizer's holdback split for the body's tier floored to `baseIncrement` when
   * product details are loaded, or the floored full body when the holdback
   * would push the sell below the exchange minimum. Returns `{ dust: true, ... }`
   * when even the floored full body is below the minimum. The sell never
   * exceeds what the wallet holds for the body: `assetQty` less the base
   * asset its buys paid as fees (#2989). The capped remainder books as
   * holdback, which the ledger's base-fee cashflow offsets, so reserves and
   * the ledger net count the fee once.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @param {number} tpPrice - TP price
   * @param {number} [baseFeeQty] - Precomputed baseBuyFeeQtyFor(body)
   * @returns {{sellQty: number, holdbackQty: number, incrementApplied: boolean} & ({fullQtyFallback: true, belowMinSellQty: number, baseMinSize: number}|{fullQtyFallback: false})|{dust: true, fullQty: number, roundedFullQty: number, baseMinSize: number}}
   */
  const sizeBodyTpAt = (body, tpPrice, baseFeeQty = baseBuyFeeQtyFor(body)) => {
    const tierCfg = celestialHierarchy.getTierConfig(body.tier);
    const sized = positionSizer.calculateTakeProfitSize(
      body.assetQty, body.avgPrice, tpPrice, tierCfg.holdbackScale
    );
    // Floored, never rounded: a prorated sub-satoshi fee must still cost the
    // sell a satoshi rather than round up past what the wallet holds.
    const heldQty = baseFeeQty > 0
      ? Math.max(0, roundAsset(floorToIncrement(body.assetQty - baseFeeQty, 0.00000001)))
      : body.assetQty;
    const raw = sized.sellQty > heldQty
      ? { sellQty: heldQty, holdbackQty: roundAsset(body.assetQty - heldQty) }
      : sized;
    const productDetails = ctx.productDetails;
    const parsedIncrement = parseFloat(productDetails?.baseIncrement ?? '');
    const hasBaseIncrement = Number.isFinite(parsedIncrement) && parsedIncrement > 0;
    const baseIncrement = hasBaseIncrement ? parsedIncrement : 0.00000001;
    const parsedMinSize = parseFloat(productDetails?.baseMinSize ?? '');
    const hasBaseMinSize = Number.isFinite(parsedMinSize) && parsedMinSize > 0;
    const effectiveMinSize = hasBaseMinSize ? parsedMinSize : (hasBaseIncrement ? parsedIncrement : 0);

    const flooredSellQty = hasBaseIncrement
      ? Math.max(0, roundAsset(floorToIncrement(raw.sellQty, parsedIncrement)))
      : raw.sellQty;

    if (effectiveMinSize > 0) {
      const checkQty = hasBaseIncrement
        ? flooredSellQty
        : Math.max(0, roundAsset(floorToIncrement(raw.sellQty, baseIncrement)));
      if (checkQty < effectiveMinSize) {
        const fullQty = roundAsset(heldQty);
        const roundedFullQty = Math.max(0, roundAsset(floorToIncrement(fullQty, baseIncrement)));
        if (roundedFullQty < effectiveMinSize) {
          return { dust: true, fullQty, roundedFullQty, baseMinSize: effectiveMinSize };
        }
        const fallbackSellQty = hasBaseIncrement ? roundedFullQty : fullQty;
        return {
          sellQty: fallbackSellQty,
          holdbackQty: roundAsset(body.assetQty - fallbackSellQty),
          fullQtyFallback: true,
          incrementApplied: hasBaseIncrement,
          belowMinSellQty: checkQty,
          baseMinSize: effectiveMinSize,
        };
      }
    }

    if (hasBaseIncrement) {
      return {
        sellQty: flooredSellQty,
        holdbackQty: roundAsset(body.assetQty - flooredSellQty),
        fullQtyFallback: false,
        incrementApplied: true,
      };
    }

    return { sellQty: raw.sellQty, holdbackQty: raw.holdbackQty, fullQtyFallback: false, incrementApplied: false };
  };

  /**
   * The per-side sell fee rate a body's TP is priced with: the fund's rate
   * (configured, else the account's fee tier, else 10 bps), raised to the net fee rate the body's own buy
   * fills paid when that is higher (#2915). The buy and the TP sell share the
   * account's fee tier, so a body that paid 0.6% to buy will pay about that
   * to sell. Read from the raw ledger fills, not from costBasis: a merged
   * body bakes its fees into avgPrice, and costBasis is rounded to cents,
   * which would overstate a small body's rate. A rebate (negative net fee)
   * or a fee charged in the base asset never lowers the configured rate.
   * An operator's "sell now" TP may cross the book, so it is never priced
   * below the account's taker rate.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @param {boolean} [sellNow]
   * @returns {number}
   */
  const sellFeeRateFor = (body, sellNow = false) => {
    const resting = ctx.getFeeRate?.() ?? config.feeRate ?? DEFAULT_FEE_RATE_PER_SIDE; // ?? so an explicit 0 (zero-fee) is honored, matching dry-run-executor
    const assumed = sellNow ? Math.max(resting, ctx.getTakerFeeRate?.() ?? resting) : resting;
    if (typeof fillLedger?.getFillsForOrder !== 'function') return assumed;
    const orderIds = new Set(body.sourceOrderIds || []);
    for (const buyOrder of (body.buyOrders || [])) {
      if (buyOrder.orderId) orderIds.add(buyOrder.orderId);
    }
    let fees = 0;
    let value = 0;
    for (const orderId of orderIds) {
      for (const fill of fillLedger.getFillsForOrder(orderId)) {
        if (fill.side !== 'buy' || isBaseAssetFee(fill, baseCurrency)) continue;
        if (!Number.isFinite(fill.netFee) || !(fill.quoteAmount > 0)) continue;
        fees += fill.netFee;
        value += fill.quoteAmount;
      }
    }
    const observed = value > 0 ? fees / value : 0;
    return observed > assumed ? observed : assumed;
  };

  /**
   * The lowest price a sell can rest at without crossing the book: the best
   * ask (joining it), or one tick over the best bid or last trade when no ask
   * is known. Rounded up to the price tick. 0 when no market price is known,
   * or when the market state is stale: an old quote from before a drop would
   * lift the sell far above its target, so the post-only rejection and its
   * fresh-quote retry price it instead.
   * @param {{bid?: number, ask?: number, lastPrice?: number, lastUpdate?: number}} [quote] - Defaults to the live market state
   * @param {number} [cushion] - Fraction added on top, for a retry in a rising market
   * @returns {number}
   */
  const restingSellFloor = (quote = ctx.marketState, cushion = 0) => {
    const updatedAt = quote.lastUpdate;
    if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && Date.now() - updatedAt > (config.staleDataMs ?? 30_000)) return 0;
    const tick = getPriceIncrement() || 0.01;
    const positive = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const below = positive(quote.bid) || positive(quote.lastPrice);
    const floor = Math.max(positive(quote.ask), below ? below + tick : 0) * (1 + cushion);
    // toFixed drops the float noise a tick multiple picks up (103.21000000000001).
    return floor > 0 ? Number((Math.ceil(floor / tick - 1e-9) * tick).toFixed(10)) : 0;
  };

  /**
   * The recovery precedence level (setting on, live only): a stranded body's
   * recovery target and the state to save with its TP, never below the
   * body's floor. The floor is the body's own plan at override 0; the
   * override path never reaches this branch. Null when the branch does not
   * price the TP: setting off, dry-run, a skipped floor plan, or a body
   * planRecoveryTp does not strand.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @returns {{targetPrice: number, recovery: import('./recovery-targets').RecoveryState}|null}
   */
  const planRecoveryTarget = (body) => {
    if (config.recoveryTargetsEnabled !== true || isDryRun) return null;
    const floorPlan = planBodyTp(body, { overrideTpPct: 0, mayCross: true });
    if (floorPlan.skip) return null;
    return planRecoveryTp({
      recovery: body.recovery,
      avgPrice: body.avgPrice,
      lastPrice: ctx.marketState.lastPrice,
      levels: ctx.macroRegime?.getRecoveryLevels() ?? null,
      expected: expectedRecoveryLevels(config),
      floor: floorPlan.tpPrice,
      strandedPct: config.recoveryStrandedPct ?? 10,
      now: Date.now(),
    });
  };

  /**
   * Plan a body's TP without placing it: tier TP%, fee and holdback floors,
   * override / manual / recovery / merge-cap precedence, price rounding, the P&L bump
   * loop and the minimum-order fallback — exactly what placeBodyTp places.
   * Returns `skip` (with the values its log line needs) when no TP would be
   * placed. Pure apart from reading market state, product details, the
   * recovery levels and the clock: a recovery-priced plan returns the
   * `recovery` state for placeBodyTp to save.
   *
   * The price is never below the resting floor (the best ask), whatever
   * target the precedence picked: a TP is a post-only sell, so one priced
   * into the bids would be rejected, and one that crossed would pay the taker
   * fee. `mayCross` skips that floor: the pure target, for the recovery floor.
   * `sellNow` is an operator's "sell now" edit: it skips the floor too, and
   * because it may fill as taker its fee floor uses the taker rate.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @param {{mergeMaxTpPct?: number|null, overrideTpPct?: number|null, mayCross?: boolean, sellNow?: boolean, restingFloor?: number|null}} [hints] - One-shot TP% hints (placeBodyTp consumes them from the body); `restingFloor` replaces the market-state floor with a fresh quote
   * @returns {BodyTpPlan}
   */
  const planBodyTp = (body, { mergeMaxTpPct = null, overrideTpPct = null, mayCross = false, sellNow = false, restingFloor = null } = {}) => {
    // Get tier-specific TP percentage
    const baseTpPct = calculateDynamicTpPercent();
    const { tpPercent: tierTpPct } = celestialHierarchy.calculateBodyTpPercent(baseTpPct, body.tier, config.tpMaxPercent);

    // Get tier holdback scale
    const tierCfg = celestialHierarchy.getTierConfig(body.tier);

    // Holdback ratio (needed for fee floor calculation below)
    const holdbackRatio = Math.min((config.holdbackRatio ?? 0.5) * (tierCfg.holdbackScale || 1), 0.95);

    // Minimum profit floor: TP% must clear unbaked buy fees + sell fee + $0.01 net USDC profit.
    // Merged bodies already bake buy fees into avgPrice (costBasis === assetQty * avgPrice,
    // so buyFeeGap === 0), whereas unmerged bodies keep pre-fee avgPrice (buyFeeGap > 0).
    // Because holdback retains asset, only (1 - h) of gross profit becomes USDC proceeds,
    // and the sell fee applies to the full sell proceeds:
    //   assetQty * avgPrice * (1 + tp * (1 - h)) * (1 - f) >= costBasis + 0.01
    //   => tp >= (buyFeeGap + f + 0.01 / (assetQty * avgPrice)) / ((1 - f) * (1 - h))
    // f is the configured rate, or the body's observed buy fee rate when higher.
    const feeRatePerSide = sellFeeRateFor(body, sellNow);
    const notional = body.assetQty * body.avgPrice;
    const hasNotional = Number.isFinite(notional) && notional > 0;
    const buyFeeGap = hasNotional && Number.isFinite(body.costBasis)
      ? Math.max(0, body.costBasis / notional - 1)
      : feeRatePerSide;
    const minProfitFrac = hasNotional
      ? 0.01 / notional
      : (body.costBasis > 0 ? 0.01 / body.costBasis : 0);
    const netSellFactor = 1 - feeRatePerSide;
    const feeFloorPct = netSellFactor > 0
      ? (buyFeeGap + feeRatePerSide + minProfitFrac) / (netSellFactor * (1 - holdbackRatio)) * 100
      : Infinity;

    // Holdback floor: approximate the markup needed to retain 1 satoshi from the body quantity.
    // Only applied when achievable within the tier's effective max TP —
    // tiny bodies that can't produce 1 sat holdback at a reasonable price just get normal TP
    const holdbackFloorPct = 0.00000001 / (body.assetQty * holdbackRatio) * 100;
    const effectiveMax = config.tpMaxPercent * (tierCfg.tpMaxScale || 1);

    const minTpPct = holdbackFloorPct <= effectiveMax
      ? Math.max(feeFloorPct, holdbackFloorPct)
      : feeFloorPct;
    let finalTpPct = Math.min(Math.max(tierTpPct, minTpPct), effectiveMax);

    /** @type {ReturnType<typeof planRecoveryTarget>} */
    let recoveryTarget = null;
    if (overrideTpPct != null) {
      // User-specified override: use exactly this TP%, subject to the minimum TP floor
      finalTpPct = Math.max(overrideTpPct, minTpPct);
    } else if (body.manualTpPct != null) {
      // Persisted manual override: re-use the user's last manual TP% on re-placement
      finalTpPct = Math.max(body.manualTpPct, minTpPct);
    } else {
      recoveryTarget = planRecoveryTarget(body);
      if (recoveryTarget) {
        // Recovery target of a stranded body: like the override, it ignores the
        // tier max and keeps the fee and holdback floors.
        finalTpPct = Math.max((recoveryTarget.targetPrice / body.avgPrice - 1) * 100, minTpPct);
      } else if (mergeMaxTpPct != null) {
        // Merge cap: after a manual merge, TP% must not exceed the pre-merge target's TP%.
        // This guarantees the combined sell price is lower (lower avgPrice × capped TP%).
        finalTpPct = Math.max(Math.min(finalTpPct, mergeMaxTpPct), minTpPct);
      }
    }

    let tpPrice = roundPrice(body.avgPrice * (1 + finalTpPct / 100), getPriceIncrement());

    // Rest on the book: a target the market has already passed sells at the ask instead.
    const floorPrice = mayCross || sellNow ? 0 : (restingFloor ?? restingSellFloor());
    if (tpPrice < floorPrice && body.avgPrice > 0) {
      tpPrice = floorPrice;
      finalTpPct = (tpPrice / body.avgPrice - 1) * 100;
    }

    // Guard: never place a TP at or below the body's avg price (would realize a loss)
    if (tpPrice <= body.avgPrice) return { skip: 'at_or_below_avg', tpPrice };

    // Calculate sell qty with tier-specific holdback, floored to baseIncrement
    // (and checked against exchange minimum order size) so P&L validation runs
    // on the actual quantity the exchange will accept.
    const baseFeeQty = baseBuyFeeQtyFor(body);
    let sized = sizeBodyTpAt(body, tpPrice, baseFeeQty);
    if ('dust' in sized) return { skip: 'dust', tpPrice, ...sized };

    // Post-hoc P&L validation: simulate the fill and bump TP% if rounding
    // still causes negative USDC P&L or insufficient holdback
    for (let bump = 0; bump < 10; bump++) {
      const estSellProceeds = sized.sellQty * tpPrice * (1 - feeRatePerSide);
      const estPnl = estSellProceeds - body.costBasis;
      if (estPnl >= 0.01 && (holdbackRatio <= 0 || sized.fullQtyFallback || sized.holdbackQty >= 0.00000001)) break;
      finalTpPct += 0.01;
      tpPrice = roundPrice(body.avgPrice * (1 + finalTpPct / 100), getPriceIncrement());
      sized = sizeBodyTpAt(body, tpPrice, baseFeeQty);
      if ('dust' in sized) return { skip: 'dust', tpPrice, ...sized };
    }

    const { sellQty, holdbackQty } = sized;
    if (sellQty <= 0) return { skip: 'zero_sell_qty', tpPrice };

    // Final guard: skip if estimated P&L is still negative (e.g. effectiveMax too low)
    const finalEstProceeds = sellQty * tpPrice * (1 - feeRatePerSide);
    const finalEstPnl = finalEstProceeds - body.costBasis;
    if (finalEstPnl < 0.01) {
      if (sized.fullQtyFallback) {
        return { skip: 'full_qty_negative_pnl', tpPrice, fullQty: sellQty, fullPnl: finalEstPnl };
      }
      return { skip: 'negative_pnl', tpPrice, finalTpPct, finalEstPnl };
    }

    // Only a recovery-priced plan has the key, so every other plan is unchanged.
    const recoveryField = recoveryTarget ? { recovery: recoveryTarget.recovery } : {};
    if (sized.fullQtyFallback) {
      return {
        tpPrice,
        sellQty,
        holdbackQty,
        finalTpPct,
        tierCfg,
        fullQtyFallback: {
          sellQty: sized.belowMinSellQty ?? sellQty,
          fullQty: sellQty,
          baseMinSize: sized.baseMinSize,
        },
        ...recoveryField,
      };
    }

    return { tpPrice, sellQty, holdbackQty, finalTpPct, tierCfg, fullQtyFallback: null, ...recoveryField };
  };

  /**
   * Link every source buy of a body to its TP sell order in one ledger write.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @param {string} orderId - The body's TP order id
   */
  const linkBodyBuysToTp = (body, orderId) => {
    // Link all source buy fills to this sell order (use both sourceOrderIds and buyOrders for coverage)
    // A large merged body can own hundreds of buys. Persist all links in one
    // ledger write before reporting success, rather than blocking the engine
    // with a full-ledger rewrite for every buy (and timing out the gateway).
    const sourceIds = new Set(body.sourceOrderIds || []);
    for (const buyOrder of (body.buyOrders || [])) {
      if (buyOrder.orderId && buyOrder.orderId !== 'core-migration') sourceIds.add(buyOrder.orderId);
    }
    fillLedger.annotateFillsByOrderIds(sourceIds, {
      sellOrderId: orderId, bodyId: body.id, bodyTier: body.tier,
    });
  };

  /**
   * Drop the one-shot merge hints once a TP is adopted or the body is consumed.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   */
  const clearPlacementHints = (body) => {
    delete body._maxTpPct;
    delete body._overrideTpPct;
    delete body._tpMayCross;
  };

  /**
   * A fresh resting floor from the exchange's bid/ask, for a retry after a
   * post-only rejection; the live market state when the quote cannot be read.
   * @param {number} retry - 1-based retry number; each adds 1 bp over the ask
   * @returns {Promise<number>}
   */
  const freshRestingFloor = async (retry) => {
    const cushion = retry * 1e-4;
    const adapter = ctx.getAdapter?.();
    if (adapter && ctx.productId) {
      const quote = await adapter.getBidAsk(ctx.productId).catch(() => null);
      if (quote) return restingSellFloor(quote, cushion);
    }
    return restingSellFloor(ctx.marketState, cushion);
  };

  /**
   * Place or update TP order for a celestial body
   * Calculates tier-specific TP, applies holdback, places via executor.
   * The sell is post-only; when the exchange rejects it because the market
   * moved up through the price, it is re-priced just above a fresh quote and
   * retried.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @returns {Promise<boolean>} Whether TP was successfully placed
   */
  const placeBodyTp = async (body) => {
    let outcome = await attemptBodyTp(body, null);
    for (let retry = 1; outcome === POST_ONLY_REJECTED && retry <= POST_ONLY_MAX_RETRIES; retry++) {
      const floor = await freshRestingFloor(retry);
      logger.info(`🔄 [${exchange}] Body ${body.id.slice(-8)} TP would have crossed the book (market moved up); re-pricing at or above ${fmtPrice(floor)} (retry ${retry}/${POST_ONLY_MAX_RETRIES})`, { bodyId: body.id, orderType: 'body_tp', retry });
      outcome = await attemptBodyTp(body, floor);
    }
    return outcome === true;
  };

  /**
   * One placement attempt.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @param {number|null} restingFloor - Fresh floor for a retry; null reads the market state
   * @returns {Promise<boolean|typeof POST_ONLY_REJECTED>}
   */
  const attemptBodyTp = async (body, restingFloor) => {
    // Read the hints without consuming them: an early return (in-flight guard,
    // orphan gate, failed POST) must leave them for the retry or the reconcile
    // tick. They are cleared once a TP is actually adopted or the body is gone.
    const mergeMaxTpPct = body._maxTpPct ?? null;
    const overrideTpPct = body._overrideTpPct ?? null;
    const sellNow = body._tpMayCross === true;

    if (body.tpOrderId) {
      clearPlacementHints(body);
      logger.warn(`⚠️ [${exchange}] Body ${body.id.slice(-8)} already has TP ${body.tpOrderId.slice(0, 8)}, skipping duplicate placement`);
      return false;
    }

    if (orphanGate.blocks(body.id)) {
      const gate = orphanGate.describeFor(body.id);
      if (gateLoggedFor.get(body.id) !== gate) {
        gateLoggedFor.set(body.id, gate);
        logger.warn(`🚧 [${exchange}] Orphan gate — not placing a TP for body ${body.id.slice(-8)}: a gated orphan may be selling it (${gate})`, { bodyId: body.id });
      }
      return false;
    }
    gateLoggedFor.delete(body.id);

    // Prevent concurrent TP placement for the same body (race between fill handler and safety-net loop)
    if (tpPlacementInFlight.has(body.id)) {
      logger.warn(`⚠️ [${exchange}] Body ${body.id.slice(-8)} TP placement already in-flight, skipping`);
      return false;
    }

    tpPlacementInFlight.add(body.id);
    try {

    const plan = planBodyTp(body, { mergeMaxTpPct, overrideTpPct, sellNow, restingFloor });
    if (!('sellQty' in plan)) {
      if (plan.skip === 'at_or_below_avg') {
        logger.info(`🚫 [${exchange}] Body ${body.id.slice(-8)} TP price ${fmtPrice(plan.tpPrice)} <= avgPrice ${fmtPrice(body.avgPrice)}, skipping placement to prevent negative P&L`);
        return false;
      }
      if (plan.skip === 'negative_pnl') {
        if (negativePnlLoggedPrice.get(body) !== plan.tpPrice) {
          logger.info(`🚫 [${exchange}] Body ${body.id.slice(-8)} estimated PnL $${plan.finalEstPnl.toFixed(4)} < $0.01 at TP ${fmtPrice(plan.tpPrice)} (${plan.finalTpPct.toFixed(3)}%), skipping to prevent negative P&L`);
          negativePnlLoggedPrice.set(body, plan.tpPrice);
        }
        return false;
      }
      if (plan.skip === 'zero_sell_qty') {
        logger.warn(`⚠️ [${exchange}] Body ${body.id.slice(-8)} sell qty is 0 after holdback`);
        return false;
      }
      if (plan.skip === 'full_qty_negative_pnl') {
        logger.info(`🚫 [${exchange}] Body ${body.id.slice(-8)} full qty ${plan.fullQty} PnL $${plan.fullPnl.toFixed(4)} < $0.01 even without holdback, skipping`);
        return false;
      }
      if (plan.skip === 'dust') {
        // Re-log only when this body's rounded qty changes (consolidation
        // progress); otherwise a permanently-stranded dust body floods the
        // log every cycle (#187).
        if (dustWaitLoggedQty.get(body.id) !== plan.roundedFullQty) {
          logger.info(`📏 [${exchange}] Body ${body.id.slice(-8)} assetQty ${plan.fullQty} (rounded ${plan.roundedFullQty}) below exchange min ${plan.baseMinSize}, waiting for consolidation`);
          dustWaitLoggedQty.set(body.id, plan.roundedFullQty);
        }
        return false;
      }
      return false;
    }
    const { tpPrice, sellQty, holdbackQty, tierCfg } = plan;
    const parsedBaseIncrement = parseFloat(ctx.productDetails?.baseIncrement ?? '');
    const hasLoadedBaseIncrement = Number.isFinite(parsedBaseIncrement) && parsedBaseIncrement > 0;
    const flooredCacheKey = `${tpPrice}:${body.assetQty}:${body.costBasis}`;
    if (!hasLoadedBaseIncrement && flooredNegativePnlKey.get(body) === flooredCacheKey) {
      return false;
    }
    if (hasLoadedBaseIncrement) flooredNegativePnlKey.delete(body);

    if (plan.fullQtyFallback) {
      logger.info(`📏 [${exchange}] Body ${body.id.slice(-8)} sellQty ${plan.fullQtyFallback.sellQty} below exchange min ${plan.fullQtyFallback.baseMinSize}, selling full qty ${plan.fullQtyFallback.fullQty} (${holdbackQty > 0 ? `holdback=${holdbackQty}` : 'no holdback'})`);
    }

    // The body owns its TP from the moment the exchange accepts it. Live mode
    // persists that ownership inside the placement handoff, before the dispatch
    // intent is released: otherwise the order id lived only in memory until the
    // 5-minute save, and a crash in that window restarted the body with no TP,
    // so startup placed a second sell beside the untracked original.
    // A body merged away or closed while the POST was in flight must never
    // take the order: it would be a TP for asset another body (or nobody) owns.
    const feeRatePerSide = sellFeeRateFor(body, sellNow);
    const resolvePlacedSize = (baseSize) => (
      Number.isFinite(baseSize) && baseSize > 0 ? roundAsset(baseSize) : sellQty
    );
    const resolvePlacedPrice = (limitPrice) => (
      Number.isFinite(limitPrice) && limitPrice > 0 ? limitPrice : tpPrice
    );
    const isUnderwaterPlacement = (placedQty, placedPrice) => (
      (placedQty < sellQty || placedPrice + 1e-12 < tpPrice)
      && placedQty * placedPrice * (1 - feeRatePerSide) - body.costBasis < 0.01
    );
    const hadRecovery = 'recovery' in body;
    const prevRecovery = body.recovery;
    const hadManualTpPct = 'manualTpPct' in body;
    const prevManualTpPct = body.manualTpPct;
    const hadNeedsTpReprice = 'needsTpReprice' in body;
    const prevNeedsTpReprice = body.needsTpReprice;
    const isAttached = () => (positionState.celestialBodies || []).includes(body);
    const adoptTpOrder = (orderId, placedSize = sellQty, placedPrice = tpPrice) => {
      clearPlacementHints(body);
      body.tpOrderId = orderId;
      body.tpPrice = placedPrice;
      body.assetOnOrder = placedSize;
      // A recovery-priced TP saves its target with the order the exchange accepted.
      // A manual target set while this placement was in flight wins. If the
      // setting was turned off meanwhile, its hand-back has already run, so
      // hand this body back the same way: a manual target at the price just placed.
      if (plan.recovery && body.manualTpPct == null) {
        body.recovery = plan.recovery;
        if (config.recoveryTargetsEnabled !== true && handBackRecoveryBodies([body]) > 0) {
          logger.info(`🔧 [${exchange}] Recovery Targets off: body ${body.id.slice(-8)} keeps its sell at ${fmtPrice(placedPrice)} as a manual target`, { bodyId: body.id });
        }
      }

      // Re-aggregate position-level fields so positionState.assetOnOrder reflects
      // ALL bodies' TP orders, not just the most-recently-placed one. Without this,
      // satellite bodies created after the main body's TP leave assetOnOrder stale,
      // making the dashboard's "On Order" panel under-report by the satellite size.
      celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies ?? []);
    };

    let result;
    try {
      // body.avgPrice is the body's real, already-tracked average buy price —
      // pass it through so the dry-run executor can seed this body's own
      // cost basis from it instead of falling back to a global cross-body
      // running average that drifts in a trending market (issue #213E
      // follow-up: that fallback is the PRIMARY path in a celestial-hierarchy
      // engine, since it never trades through the legacy single-cycle path
      // that resets it). No-op for the live executor, which already tracks
      // cost basis on `body.costBasis` independently of order placement.
      result = await getOrderExecutor().placeBodyTpOrder(sellQty, tpPrice, body.id, body.avgPrice, {
        // Dry-run executor derives cost basis (fees once) and holdback from these.
        bodyAssetQty: body.assetQty,
        bodyCostBasis: body.costBasis,
        postOnly: !sellNow,
        // Guarded: the order is already resting, so a failed save must not
        // turn it into a pending placement the executor stops tracking; the
        // failure counts toward the health monitor's persistence limit instead.
        onAccepted: isDryRun ? null : ({ orderId, baseSize, limitPrice }) => {
          if (!isAttached()) return;
          const acceptedQty = resolvePlacedSize(baseSize);
          const acceptedPrice = resolvePlacedPrice(limitPrice);
          adoptTpOrder(orderId, acceptedQty, acceptedPrice);
          if (isUnderwaterPlacement(acceptedQty, acceptedPrice)) {
            body.needsTpReprice = true;
          }
          saveLiveStateGuarded('body-tp-placed');
        },
      });
    } catch (err) {
      logger.warn(
        `⚠️ [${exchange}] Body TP placement error for ${body.id.slice(-8)}: ${err.message}`,
        { bodyId: body.id, orderType: 'body_tp', error: err.message }
      );
      return false;
    }

    if (result.success && !isAttached()) {
      clearPlacementHints(body);
      await cancelDetachedBodyTp(body, result.orderId);
      return false;
    }

    if (result.success) {
      const placedQty = resolvePlacedSize(result.baseSize);
      const placedPrice = resolvePlacedPrice(result.limitPrice);
      const estAcceptedPnl = placedQty * placedPrice * (1 - feeRatePerSide) - body.costBasis;
      // When productDetails increments were unloaded during planning, the adapter
      // may floor sellQty or tpPrice far enough to break the $0.01 cash-recovery
      // floor. onAccepted already persisted ownership (with needsTpReprice=true
      // for crash safety); cancel cleanly if unexecuted, otherwise retain
      // ownership so reconcile/polling books any fill or retries the cancel.
      if (isUnderwaterPlacement(placedQty, placedPrice)) {
        logger.warn(
          `🚫 [${exchange}] Body ${body.id.slice(-8)} accepted TP ${result.orderId.slice(0, 8)} floored to ${placedQty} ${baseCurrency} @ ${fmtPrice(placedPrice)} yields $${estAcceptedPnl.toFixed(4)} < $0.01 — cancelling to prevent negative P&L`,
          { bodyId: body.id, orderId: result.orderId, plannedQty: sellQty, placedQty, plannedPrice: tpPrice, placedPrice, estAcceptedPnl }
        );
        /** @type {Awaited<ReturnType<import('../types').OrderExecutor['cancelBodyTpOrder']>> & {error?: string}} */
        const cancelResult = await getOrderExecutor().cancelBodyTpOrder(body.id, result.orderId)
          .catch(err => ({ cancelled: false, filled: false, filledSize: 0, error: err.message }));
        const outcome = classifyBodyTpCancellation(cancelResult);
        if (!isAttached()) {
          handleDetachedCancelResult(body, result.orderId, cancelResult);
          return false;
        }
        if (outcome === 'cancelled') {
          if (body.tpOrderId === result.orderId) {
            body.tpOrderId = null;
            body.tpPrice = 0;
            body.assetOnOrder = 0;
            if (hadRecovery) body.recovery = prevRecovery;
            else delete body.recovery;
            if (plan.recovery) {
              if (hadManualTpPct) body.manualTpPct = prevManualTpPct;
              else delete body.manualTpPct;
            }
            if (hadNeedsTpReprice) body.needsTpReprice = prevNeedsTpReprice;
            else delete body.needsTpReprice;
            celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies ?? []);
            if (!isDryRun) saveLiveStateGuarded('body-tp-floored-negative-pnl');
          }
          if (!hasLoadedBaseIncrement) flooredNegativePnlKey.set(body, flooredCacheKey);
          return false;
        }
        adoptTpOrder(result.orderId, placedQty, placedPrice);
        linkBodyBuysToTp(body, result.orderId);
        if (outcome === 'unresolved') {
          body.needsTpReprice = true;
        } else {
          if (hadNeedsTpReprice) body.needsTpReprice = prevNeedsTpReprice;
          else delete body.needsTpReprice;
        }
        if (outcome === 'cancelled_with_execution') {
          body.pendingTpCancelExecution = {
            orderId: result.orderId,
            filledSize: cancelResult.filledSize,
            ...(Number(cancelResult.filledValue) > 0 && { filledValue: cancelResult.filledValue }),
            ...(Number(cancelResult.averageFilledPrice) > 0 && { averageFilledPrice: cancelResult.averageFilledPrice }),
            ...(cancelResult.totalFees != null && { totalFees: cancelResult.totalFees }),
          };
        }
        if (!isDryRun) saveLiveStateGuarded(`body-tp-floored-cancel-${outcome}`);
        logger.warn(
          `⚠️ [${exchange}] Body ${body.id.slice(-8)} underwater TP ${result.orderId.slice(0, 8)} cancel outcome=${outcome} (filledSize=${cancelResult.filledSize || 0}) — retaining ownership for fill booking/reconcile`,
          { bodyId: body.id, orderId: result.orderId, outcome, placedQty, placedPrice, filledSize: cancelResult.filledSize || 0 }
        );
        return false;
      }

      const actualHoldbackQty = Math.max(0, roundAsset(body.assetQty - placedQty));
      adoptTpOrder(result.orderId, placedQty, placedPrice);
      linkBodyBuysToTp(body, result.orderId);

      logger.info(`${tierCfg.emoji} [${exchange}] Body TP placed (${body.tier}): ${placedQty} ${baseCurrency} @ ${fmtPrice(placedPrice)} (holdback=${actualHoldbackQty.toFixed(6)} ${baseCurrency}, body=${body.id.slice(-8)})`);

      tradeEvents.emitTradeEvent('body_tp_placed', exchange, `${tierCfg.emoji} ${placedQty} ${baseCurrency} @ ${fmtPrice(placedPrice)}`, {
        bodyId: body.id,
        bodyTier: body.tier,
        assetQty: body.assetQty,
        costBasis: body.costBasis,
        avgPrice: body.avgPrice,
        tpPrice: placedPrice,
        sellQty: placedQty,
        holdbackQty: actualHoldbackQty,
      });

      return true;
    }

    if (result.postOnlyRejected) return POST_ONLY_REJECTED;

    logger.warn(
      `⚠️ [${exchange}] Failed to place body TP for ${body.id.slice(-8)}: ${result.errorMessage}`,
      { bodyId: body.id, orderType: 'body_tp', error: result.errorMessage }
    );
    return false;

    } finally {
      tpPlacementInFlight.delete(body.id);
    }
  };

  const handleDetachedCancelResult = (body, orderId, result) => {
    const id8 = orderId.slice(0, 8);
    if (result.cancelled && !(result.filledSize > 0)) {
      logger.info(`🧹 [${exchange}] Body ${body.id.slice(-8)} left the position while its TP ${id8} was being placed — cancelled the orphaned order`, { bodyId: body.id, orderId });
      return;
    }
    const unresolved = !result.cancelled && !result.filled;
    if (unresolved && !isDryRun) {
      orphanGate.add(orderId, { matchedBodyIds: [], executed: result.filledSize || 0, reason: `placed for body ${body.id.slice(-8)}, which left mid-placement; cancel unresolved` });
      saveLiveStateGuarded('detached-body-tp-gated');
    }
    logger.warn(
      `⚠️ [${exchange}] Body ${body.id.slice(-8)} left the position while its TP ${id8} was being placed — orphan cancel ${unresolved ? 'unresolved; gated so the reconcile tick retries it' : `found ${result.filledSize} ${baseCurrency} executed (owned by no body, not booked)`}`,
      { bodyId: body.id, orderId, cancelled: !!result.cancelled, filled: !!result.filled, filledSize: result.filledSize || 0, error: result.error }
    );
  };

  /**
   * Cancel a TP the exchange accepted for a body that left celestialBodies
   * while the placement was in flight. It belongs to no body, so nothing is
   * booked. An unresolved cancel gates the order with no candidate body: it
   * blocks nothing, and the reconcile tick retries the cancel and releases
   * the entry once the order is confirmed closed.
   * @param {Object} body - The detached body
   * @param {string} orderId - The accepted order
   */
  const cancelDetachedBodyTp = async (body, orderId) => {
    /** @type {Awaited<ReturnType<import('../types').OrderExecutor['cancelBodyTpOrder']>> & {error?: string}} */
    const result = await getOrderExecutor().cancelBodyTpOrder(body.id, orderId)
      .catch(err => ({ cancelled: false, filled: false, filledSize: 0, error: err.message }));
    handleDetachedCancelResult(body, orderId, result);
  };

  /**
   * Place body TP with a single retry on failure to avoid leaving body without sell.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @param {string} context
   */
  const placeBodyTpWithRetry = async (body, context) => {
    let placed = await placeBodyTp(body);
    if (!placed && !body.tpOrderId) {
      logger.warn(`⚠️ [${exchange}] ${context} TP placement failed for body ${body.id.slice(-8)}, retrying after 1s...`);
      await sleep(PLACEMENT_RETRY_DELAY_MS);
      placed = await placeBodyTp(body);
      if (!placed && !body.tpOrderId) {
        logger.error(
          `🚨 [${exchange}] ${context} TP retry failed for body ${body.id.slice(-8)} — body has no sell order, will re-place on next reconcile`,
          { bodyId: body.id, orderType: 'body_tp', operation: context }
        );
      }
    }
    return placed;
  };

  /**
   * Place a TP for every body that has none. A position without bodies has
   * nothing to sell: the legacy single take-profit is retired (#2576), and
   * asset no body owns is never sold automatically.
   * @param {Object} [options] - Options
   * @param {() => boolean} [options.yieldWhile] - Stop placing body TPs once this returns true (checked before each body)
   */
  const placeTakeProfitOrder = async (options = {}) => {
    // Snapshot the array to avoid visiting bodies added concurrently by fill handlers
    const bodiesToCheck = [...(positionState.celestialBodies || [])];
    const { yieldWhile } = options;
    const shouldContinue = yieldWhile ? () => !yieldWhile() : undefined;
    const settled = await mapWithConcurrencySettled(
      bodiesToCheck,
      BODY_TP_CONCURRENCY,
      async (body) => {
        // Each placement awaits the exchange; re-check before every body.
        // A body removed meanwhile (merged away, closed) is never given a TP.
        if (!(positionState.celestialBodies || []).includes(body)) return;
        if (!body.tpOrderId) {
          await placeBodyTp(body);
        }
      },
      shouldContinue
    );
    if (settled.hasError) throw settled.firstError;
  };

  const clearDustWaitLog = (bodyId) => { dustWaitLoggedQty.delete(bodyId); };
  const getDustWaitLoggedQty = () => new Map(dustWaitLoggedQty);
  const setDustWaitLoggedQty = (bodyId, qty) => { dustWaitLoggedQty.set(bodyId, qty); };

  return {
    calculateDynamicTpPercent, placeBodyTp, placeBodyTpWithRetry, placeTakeProfitOrder,
    planBodyTp, sizeBodyTpAt, sellFeeRateFor, linkBodyBuysToTp,
    clearDustWaitLog, getDustWaitLoggedQty, setDustWaitLoggedQty,
  };
};

module.exports = { createTpPlacement };
