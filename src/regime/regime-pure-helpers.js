/**
 * Pure helpers for the regime engine.
 *
 * Extracted verbatim from regime-engine.js (issue #1596). None of these touch
 * I/O or engine closure state: they take their inputs as arguments and return
 * a value (a few mutate only the body/marker arrays they are handed, as
 * documented on each). No accounting changes — code move only.
 */

const { roundAsset, roundUSDC } = require('./volatility-utils');
const { floorToIncrement, isFilledStatus } = require('../shared-utils');

/** @typedef {{entryMode?: string, ladderAutoSwitch?: boolean, ladderAutoSwitchVolMult?: number}} EntryModeConfig */
/** @typedef {Pick<import('../types').MarketState, 'realizedVol'|'volBaseline'>} EntryVolatility */

/**
 * @param {EntryModeConfig} config
 * @param {EntryVolatility} marketState
 */
const getLadderAutoSwitch = (config, marketState) => {
  if (!config.ladderAutoSwitch) return null;
  const hasBaseline = marketState.volBaseline > 0;
  const volExpansion = hasBaseline ? marketState.realizedVol / marketState.volBaseline : 0;
  const threshold = config.ladderAutoSwitchVolMult || 2.0;
  return { volExpansion, threshold, wouldTrigger: hasBaseline && volExpansion >= threshold };
};

/**
 * A one-off mode from the fund page wins; otherwise a held position keeps its
 * cycle's mode, regardless of configuration or volatility. A position a Cash
 * Pacing single order opened in place of a ladder is a ladder cycle.
 * @param {EntryModeConfig} config
 * @param {EntryVolatility} marketState
 * @param {Pick<import('../types').RegimePositionState, 'totalAsset'|'ladderActive'|'entryModeOverride'|'ladderFallbackOpened'>} positionState
 * @returns {'ladder'|'reactive'}
 */
const resolveEffectiveEntryMode = (config, marketState, positionState) => {
  if (positionState.entryModeOverride) return positionState.entryModeOverride;
  if (positionState.totalAsset > 0) {
    return positionState.ladderActive || positionState.ladderFallbackOpened === true ? 'ladder' : 'reactive';
  }
  return config.entryMode === 'ladder' || getLadderAutoSwitch(config, marketState)?.wouldTrigger
    ? 'ladder'
    : 'reactive';
};

/**
 * Shape an adapter `getOrder` / WebSocket / cancel status into the canonical
 * `fillData` payload that `handleOrderFill` consumes. Centralizes numeric
 * coercion and fee/quote preservation so every fill-ingestion path treats
 * missing, zero, or string values identically.
 *
 * - `filledValue` and `totalFees` preserve absence (`undefined`) rather than
 *   coercing to `0`, so terminal-gap pricing can fall back to
 *   `filledSize * averageFilledPrice` and Crypto.com's fee guard fails closed
 *   when fee metadata is missing.
 * - `status` normalizes to `'FILLED'` and `isPartialFill` defaults to `false`
 *   when `isFilledStatus(orderStatus)` is true (including Coinbase
 *   `completionPercentage >= 100` before status flips, #155); otherwise
 *   `isPartialFill` defaults to `true`. Pass `overrides` to override any field
 *   (e.g. `placedAt`, `source`, `filledSize`, `confirmedFills`).
 * @param {string} orderId
 * @param {string} side
 * @param {{status?: string, completionPercentage?: number, filledSize?: number|string, filledValue?: number|string, averageFilledPrice?: number|string, totalFees?: number|string}} orderStatus
 * @param {Object} [overrides] Field overrides merged onto the result
 * @returns {import('./regime-engine-context').RegimeFillData} fillData for handleOrderFill
 */
const normalizeOrderStatusToFillData = (orderId, side, orderStatus, overrides = {}) => {
  const filled = isFilledStatus(orderStatus);
  return {
    orderId,
    side,
    status: filled ? 'FILLED' : orderStatus.status,
    filledSize: parseFloat(String(orderStatus.filledSize || 0)),
    // Preserve absence so terminal fallback can derive cumulative quote from
    // the average and the resolved quantity (including a saved high-water mark).
    // Explicit zero or malformed quote remains present and fails validation.
    filledValue: orderStatus.filledValue == null ? undefined : parseFloat(String(orderStatus.filledValue)),
    averageFilledPrice: parseFloat(String(orderStatus.averageFilledPrice || 0)),
    // Preserve absence so Crypto.com fails closed on unknown fees and Coinbase
    // terminal fallback books the order's actual cumulative fee delta.
    totalFees: orderStatus.totalFees == null ? undefined : parseFloat(String(orderStatus.totalFees)),
    isPartialFill: !filled,
    ...overrides,
  };
};

/**
 * Build the shared in-memory dedup key used by WS and polling fill callbacks.
 * Partial fills are keyed by cumulative size so each advance is processed once;
 * terminal fills remain keyed by order ID.
 * @param {string} orderId
 * @param {boolean} isPartialFill
 * @param {number} [filledSize]
 * @returns {string}
 */
const makeFillDedupKey = (orderId, isPartialFill, filledSize = 0) =>
  isPartialFill ? `${orderId}:${(filledSize || 0).toFixed(8)}` : orderId;

/**
 * Share of a buy's notional left free in the wallet for the exchange's fee hold.
 * A constant, not `config.feeRate`: the hold can use a higher fee tier than the
 * rate the fund books its fills at.
 */
const WALLET_FEE_HEADROOM = 0.01;

/**
 * Round a spending limit down to the cent, so an order sized to it never exceeds it.
 * The epsilon keeps float error from dropping a cent off an exact fit (73.0432 / 1.01 → 72.32).
 * @param {number} amount
 * @returns {number}
 */
const floorToCent = (amount) => Math.floor(amount * 100 + 1e-6) / 100;

/**
 * Largest buy notional a wallet balance can carry with its fee hold, floored to
 * the cent so it can never round back above what the wallet covers.
 * @param {number} availableQuote
 * @returns {number}
 */
const spendableQuote = (availableQuote) => floorToCent(availableQuote / (1 + WALLET_FEE_HEADROOM));

/**
 * Decide how much USDC an entry can actually spend, given the requested size,
 * the real available wallet balance, and the minimum order size.
 *
 * The risk-manager usdc-cap check only compares deployed cost basis against
 * maxUsdcDeployed — it does NOT know the real wallet balance. Without this,
 * a cap set far above funded capital makes the engine keep firing entries the
 * exchange rejects with "Insufficient balance in source account" every cycle.
 *
 * Pure function (no I/O) so the trim/skip/cooldown branches are unit-testable.
 *
 * @param {number} requestedUsdc - Desired order size in USDC
 * @param {number|null} availableQuote - Real available quote balance, or null if it couldn't be fetched
 * @param {number} minSize - Minimum order size in USDC
 * @returns {{action: 'place'|'skip'|'cooldown', sizeUsdc?: number}}
 *   - 'place': proceed with sizeUsdc (possibly trimmed to the wallet balance less fee headroom)
 *   - 'skip': balance unverifiable — skip this entry without arming the cooldown
 *   - 'cooldown': wallet can't fund even the minimum — arm the insufficient-funds cooldown
 */
const resolveEntryBudget = (requestedUsdc, availableQuote, minSize) => {
  if (availableQuote == null) return { action: 'skip' };
  const spendable = spendableQuote(availableQuote);
  if (spendable >= requestedUsdc) return { action: 'place', sizeUsdc: requestedUsdc };
  if (spendable >= minSize) return { action: 'place', sizeUsdc: spendable };
  return { action: 'cooldown' };
};

/**
 * Quote balance an entry is sized against. A live fund asks the exchange. A
 * paper fund never does: its wallet is the fund cap less the capital its
 * simulated position holds and the simulated buys still resting.
 *
 * @param {Object} deps
 * @param {boolean} deps.isDryRun
 * @param {{maxUsdcDeployed?: number}} deps.config
 * @param {() => number} deps.getAllocatedCapital
 * @param {() => any} deps.getOrderExecutor
 * @param {() => any} deps.getAdapter
 * @param {(label: string, subject: string, lookup: Promise<any>) => Promise<any>} deps.lookupOrNull
 * @returns {(currency: string) => Promise<any>} resolves to null when a live lookup fails
 */
const createQuoteBalanceReader = ({ isDryRun, config, getAllocatedCapital, getOrderExecutor, getAdapter, lookupOrNull }) => async (currency) => {
  if (!isDryRun) return lookupOrNull('getAccountBalance', currency, getAdapter().getAccountBalance(currency));
  const resting = sumRestingBuyHolds(getOrderExecutor());
  return { available: Math.max(0, roundUSDC((config.maxUsdcDeployed || 0) - getAllocatedCapital() - resting)) };
};

/**
 * Quote held by one fund's own resting buys (reactive entries and ladder
 * rungs). Never another fund's: several funds may share one wallet.
 * @param {{getPendingEntries: () => Map<string, {sizeUsdc?: number}>, getPendingLadderOrders: () => {sizeUsdc?: number}[]}} executor
 * @returns {number}
 */
const sumRestingBuyHolds = (executor) => [...executor.getPendingEntries().values(), ...executor.getPendingLadderOrders()]
  .reduce((sum, order) => sum + (order.sizeUsdc || 0), 0);

/**
 * True when an exchange error/result message reports insufficient funds.
 * @param {unknown} msg
 * @returns {boolean}
 */
const isInsufficientFundsMessage = (msg) => {
  if (typeof msg !== 'string') return false;
  const m = msg.toLowerCase();
  return (
    m.includes('insufficientfunds') ||
    m.includes('insufficient_available_balance') ||
    m.includes('insufficient_fund') || // Coinbase enum: INSUFFICIENT_FUND / PREVIEW_INSUFFICIENT_FUND
    m.includes('insufficient balance') || // Coinbase human msg: "Insufficient balance in source account"
    m.includes('insufficient fund')
  );
};

/** Largest share of the still-available budget one entry may take. */
const REMAINING_BUDGET_ORDER_SHARE = 1 / 3;

/**
 * Final entry size after the macro multiplier, never above the remaining budget
 * (a macro boost or the minimum-size floor must not push a buy past
 * maxUsdcDeployed). A single entry is also limited to one third of the cash
 * still available, so a discount or macro boost cannot spend a fresh balance
 * in one or two orders. An order already smaller than that share is unchanged.
 * A budget below the minimum order size is exhausted: 0. If the remainder
 * cannot fit two minimum orders, spend it all in one last order so the budget
 * can still reach zero. Otherwise floor at the minimum. Zero-size regimes stay zero.
 * @param {{ sizing: { sizeUsdc: number }, macroMult: { sizeMult: number }, minSize: number, remainingBudget: number }} args
 * @returns {number}
 */
const sizeEntry = ({ sizing, macroMult, minSize, remainingBudget }) => {
  const sizeUsdc = roundUSDC(sizing.sizeUsdc * macroMult.sizeMult);
  if (sizeUsdc <= 0 || remainingBudget < minSize) return 0;
  if (remainingBudget < minSize * 2) return remainingBudget;
  const pacedCap = Math.max(minSize, roundUSDC(remainingBudget * REMAINING_BUDGET_ORDER_SHARE));
  return Math.min(Math.max(sizeUsdc, minSize), remainingBudget, pacedCap);
};

const ENTRY_OFFSET_KEY_BY_MOMENTUM = { up: 'entryOffsetUpBps', down: 'entryOffsetDownBps' };

/**
 * Entry offset in bps for the current momentum, scaled by the macro offset multiplier.
 * UP momentum: smaller offset to get fills before price rises further.
 * DOWN momentum: larger offset to catch the falling price.
 * NEUTRAL: the default config offset.
 * @param {string} momentumDirection
 * @param {Pick<import('../types').RegimeStrategyConfig, 'entryOffsetBps' | 'entryOffsetUpBps' | 'entryOffsetDownBps'>} config
 * @param {{ offsetMult: number }} macroMult
 * @returns {number}
 */
const entryOffsetBps = (momentumDirection, config, macroMult) =>
  Math.round(config[ENTRY_OFFSET_KEY_BY_MOMENTUM[momentumDirection] || 'entryOffsetBps'] * macroMult.offsetMult);

/** Open positions near a bid hold it once they cost this share of the base buy size together. */
const GAP_MIN_BASE_SHARE = 0.25;

/**
 * Why the fund's spacing settings hold the next single buy, or null.
 * `entryMinGapPct`: the bid would sit within that % of an open body's average
 * cost, the price its take-profit is set from. Small leftovers hold it only
 * once those within the gap add up to GAP_MIN_BASE_SHARE of `baseSizeUsdc`,
 * so one tiny buy cannot stop full-size ones. `entryUnsoldWaitMs`: the newest
 * filled buy is still held by an open body and the wait since it filled is not
 * over. Both are off at 0.
 * @param {{
 *   config: {baseSizeUsdc: number, entryMinGapPct?: number, entryUnsoldWaitMs?: number},
 *   bodies: Array<{avgPrice: number, costBasis: number, sourceOrderIds?: string[]}>|undefined,
 *   lastFilledBuy: {orderId: string, at: number}|null|undefined,
 *   bidPrice: number, now: number,
 * }} input
 * @returns {{reason: 'gap', nearPrice: number}|{reason: 'unsold_wait', until: number}|null}
 */
const entrySpacingHold = ({ config, bodies, lastFilledBuy, bidPrice, now }) => {
  const waitMs = config.entryUnsoldWaitMs || 0;
  if (waitMs > 0 && lastFilledBuy && now < lastFilledBuy.at + waitMs
    && isBuyAlreadyCommitted(bodies || [], lastFilledBuy.orderId)) {
    return { reason: 'unsold_wait', until: lastFilledBuy.at + waitMs };
  }
  const gap = (config.entryMinGapPct || 0) / 100;
  if (gap > 0 && bidPrice > 0) {
    const near = (bodies || []).filter(b => b.avgPrice > 0 && Math.abs(b.avgPrice / bidPrice - 1) < gap);
    const nearCost = near.reduce((sum, b) => sum + b.costBasis, 0);
    if (near.length > 0 && nearCost >= config.baseSizeUsdc * GAP_MIN_BASE_SHARE) {
      const largest = near.reduce((a, b) => (b.costBasis > a.costBasis ? b : a));
      return { reason: 'gap', nearPrice: largest.avgPrice };
    }
  }
  return null;
};

/**
 * True when some celestial body already lists `orderId` among its constituent
 * buy orders — i.e. a prior handleOrderFill attempt already committed this buy
 * (issue #131). Used to make the buy-fill branch idempotent against a retry
 * that re-enters after the dedup key was cleared on a post-commit throw.
 * @param {Array<{sourceOrderIds?: string[], buyOrders?: Array<{orderId?: string}>}>} bodies
 * @param {string} orderId
 * @returns {boolean}
 */
const isBuyAlreadyCommitted = (bodies, orderId) =>
  (bodies || []).some(b =>
    (b.sourceOrderIds || []).includes(orderId) ||
    (b.buyOrders || []).some(bo => bo.orderId === orderId)
  );

/**
 * A buy fill row that no body ever booked: it carries none of the order-level
 * annotations a body writes. Only meaningful for an order no live body owns —
 * annotation repair and TP placement stamp EVERY row of an owned order, so a
 * booked-looking row of an owned order can still be unbooked (issue #756).
 * @param {Object} f - Fill ledger row
 * @returns {boolean}
 */
const isUnsettledBuyRow = (f) => f.side === 'buy' && !(f.bodyId || f.isBodyOwned || f.isSatellite || f.sellOrderId);

/**
 * The rows one buy-booking pass commits to a body (issue #1021): every
 * still-unbooked ledger row of the order — including a row an earlier,
 * failed attempt ingested but never booked — plus this pass's bookable rows
 * (new executions, and synthetic-coverage allocations), each identity once.
 * An allocation shares its covered row's tradeId; when the ledger still
 * reports that row unbooked, the whole row is the outstanding quantity.
 * Rows a body already booked are excluded, so a replay stays idempotent.
 * @param {Array<Object>} ledgerRows - fillLedger.getFillsForOrder(orderId)
 * @param {Array<Object>} ingestedRows - This pass's bookable rows
 * @returns {Array<Object>}
 */
const collectBuyBookingBatch = (ledgerRows, ingestedRows) => {
  const batch = (ledgerRows || []).filter(isUnsettledBuyRow);
  const seen = new Set(batch.map(f => f.tradeId));
  for (const f of (ingestedRows || [])) {
    if (seen.has(f.tradeId)) continue;
    seen.add(f.tradeId);
    batch.push(f);
  }
  return batch;
};

/**
 * How much of a buy order the live bodies' tranches fail to account for
 * (issue #756). A body records every tranche it books from an order as a
 * `buyOrders` entry, and a sale never shrinks that entry (it advances its
 * `consumedQty`), so the order's ledger size should equal what live tranches
 * hold plus what bodies that are gone consumed. The latter is only known
 * from #607 consumption records: the part of `ledger.consumedQty` live
 * tranches do not explain. Anything left over is ledger quantity no body
 * represents.
 *
 * Before #607 a sold-and-closed body left no such record, so for an order
 * split across a closed body and a live one this over-reads the shortfall —
 * callers must bound it with independent evidence before booking anything.
 * @param {Array<Object>} bodies - positionState.celestialBodies
 * @param {string} orderId - Buy order id
 * @param {{size: number, consumedQty?: number, consumedCostFraction?: number}} ledger - fillLedger.getBuyOrderConsumption(orderId)
 * @returns {{owned: boolean, measurable: boolean, trancheQty: number, trancheCost: number, shortfall: number}}
 *   `measurable` is false when a body references the order through something
 *   without a quantity (a tranche with no assetQty, or a sourceOrderId with
 *   no tranche) — its share is then unknown.
 */
const measureUnbookedOrderQty = (bodies, orderId, ledger) => {
  const legacyFraction = Math.min(Math.max(Number(ledger?.consumedCostFraction) || 0, 0), 1);
  let owned = false;
  let measurable = true;
  let trancheQty = 0;
  let trancheCost = 0;
  let trancheConsumed = 0;
  const seen = new Set();
  for (const body of (bodies || [])) {
    let measured = false;
    for (const entry of (body.buyOrders || [])) {
      if (!entry || entry.orderId !== orderId || seen.has(entry)) continue;
      seen.add(entry);
      owned = true;
      const size = Number(entry.assetQty) || 0;
      if (!(size > 0)) { measurable = false; continue; }
      measured = true;
      trancheQty += size;
      trancheCost += Number(entry.sizeUsdc) || 0;
      trancheConsumed += Number.isFinite(entry.consumedQty)
        ? Math.min(Math.max(entry.consumedQty, 0), size)
        : size * legacyFraction;
    }
    if ((body.sourceOrderIds || []).includes(orderId)) {
      owned = true;
      if (!measured) measurable = false;
    }
  }
  const consumedElsewhere = Math.max(0, (Number(ledger?.consumedQty) || 0) - trancheConsumed);
  const shortfall = (Number(ledger?.size) || 0) - trancheQty - consumedElsewhere;
  return { owned, measurable, trancheQty, trancheCost, shortfall };
};

/**
 * Bound the earlier, still-unbooked rows a buy pass recovers
 * alongside its new executions (issue #1021) by the bodies' own accounting.
 * For an order a live body already owns, an unannotated row is only proof
 * of a missing tranche when the order's ledger size minus what live
 * tranches hold and what gone bodies consumed (measureUnbookedOrderQty)
 * covers the whole batch. Otherwise — or when the owner's share cannot be
 * measured — the pass books only this pass's own rows, as before, and the
 * withheld rows are left for an operator or the startup recovery (#756).
 * A pass that ingested nothing is bounded the same way: after a kill between
 * the body save and the row annotation, the rows look unbooked although a
 * saved body holds them, and the replay must book nothing (#3165).
 * An order no live body owns has no tranche to double-count against.
 * @param {Array<Object>} batch - collectBuyBookingBatch result
 * @param {Array<Object>} ingestedRows - This pass's bookable rows
 * @param {Array<Object>} bodies - positionState.celestialBodies
 * @param {string} orderId - Buy order id
 * @param {Object|null} consumption - fillLedger.getBuyOrderConsumption(orderId)
 * @returns {{batch: Array<Object>, withheldQty: number, shortfall?: number}}
 */
const boundRecoveredBuyRows = (batch, ingestedRows, bodies, orderId, consumption) => {
  const ingestedIds = new Set((ingestedRows || []).map(f => f.tradeId));
  const recovered = batch.filter(f => !ingestedIds.has(f.tradeId));
  if (recovered.length === 0) return { batch, withheldQty: 0 };
  const measure = measureUnbookedOrderQty(bodies, orderId, consumption);
  if (!measure.owned) return { batch, withheldQty: 0 };
  const qty = rows => rows.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  if (measure.measurable && qty(batch) <= measure.shortfall + 1e-8) return { batch, withheldQty: 0 };
  return {
    batch: batch.filter(f => ingestedIds.has(f.tradeId)),
    withheldQty: roundAsset(qty(recovered)),
    shortfall: measure.measurable ? roundAsset(measure.shortfall) : undefined,
  };
};

/**
 * Pure predicate: did a body TP execute its whole PLANNED size? A TP is placed
 * for `body.assetOnOrder` (body.assetQty minus the designed holdback), so a
 * fill that covers ≥99% of it is a completed TP — its body closes and the
 * holdback is booked as reserves — even when the order was later reported
 * CANCELLED (the cancel-after-full-fill race). Mirrors the sell handler's own
 * isPartial check, including its legacy fallback for bodies with no recorded
 * assetOnOrder (issues #670, #744).
 * @param {{assetOnOrder?: number, assetQty?: number}|null|undefined} body
 * @param {number} filledSize - Cumulative size the TP executed
 * @returns {boolean}
 */
const isFullTpExecution = (body, filledSize) => {
  if (!body || !(filledSize > 0)) return false;
  const onOrder = body.assetOnOrder || 0;
  const assetQty = body.assetQty ?? 0;
  return onOrder > 0
    ? filledSize >= onOrder * 0.99
    : assetQty > 0 && filledSize / assetQty >= 0.95;
};

/**
 * Split a body TP's net holdback (`body.assetQty − sold`) into what the sale
 * adds to reserves and what it draws out of them (issue #770).
 *
 * A healthy TP sells `assetOnOrder < assetQty`, and the rest is booked as
 * zero-cost reserves. A stale TP sized for a larger, pre-deduction body can
 * sell MORE than the body still holds (the #744 merge-snapshot oversell). The
 * extra asset came out of the account's reserves: bodyPnl already charges the
 * whole remaining body cost against the full proceeds, so that asset's
 * proceeds are in realized USD at zero cost, and reserves must shrink by the
 * same quantity or it counts twice (as USD and as reserves still held).
 *
 * The drawdown is recorded as its own non-negative quantity rather than as a
 * negative holdback: the cycle pairing clamps negative holdback annotations
 * (legacy corrupt rows), and the startup annotation repair re-pairs any sell
 * carrying one. `bodyReservesSoldAsset` is subtracted from realizedAssetPnL
 * by shared/cycle-pairing.mjs.
 * @param {number} netHoldback - body.assetQty − sold qty, already rounded
 * @returns {{holdbackAsset: number, reservesSoldAsset: number}} both ≥ 0
 */
const splitTpHoldback = (netHoldback) => ({
  holdbackAsset: netHoldback > 0 ? netHoldback : 0,
  reservesSoldAsset: netHoldback < 0 ? -netHoldback : 0,
});

/**
 * Reconcile saw trades for the body's current TP that are not booked yet
 * (`knownTpFilled`). The exchange's order status may still report 0 filled.
 * @param {{tpOrderId?: string|null, knownTpFilled?: {orderId: string, filledSize: number}}|null|undefined} body
 */
const hasKnownTpFilled = (body) => Boolean(body?.tpOrderId
  && body.knownTpFilled?.orderId === body.tpOrderId
  && Number(body.knownTpFilled.filledSize) > 0);

/**
 * The body's current TP carries a sale that still waits to be booked: a known
 * fill, or an execution a cancel reported (`pendingTpCancelExecution`). Until
 * reconcile books it, the TP must not be cancelled, cleared or re-placed, and
 * the body must not be merged, split or grown — any of those can list the sold
 * inventory a second time.
 * @param {{tpOrderId?: string|null, knownTpFilled?: {orderId: string, filledSize: number}, pendingTpCancelExecution?: {orderId: string}}|null|undefined} body
 */
const hasPendingTpExecution = (body) => Boolean(body?.tpOrderId
  && (body.pendingTpCancelExecution?.orderId === body.tpOrderId || hasKnownTpFilled(body)));

/**
 * The most of `orderId` the body's markers say was sold, booked or not. A
 * booking smaller than this does not cover the order yet.
 * @param {{knownTpFilled?: {orderId: string, filledSize: number}, pendingTpCancelExecution?: {orderId: string, filledSize?: number}}} body
 * @param {string} orderId
 */
const markedTpSoldSize = (body, orderId) => Math.max(0, ...[body.knownTpFilled, body.pendingTpCancelExecution]
  .map(marker => (marker?.orderId === orderId && Number(marker.filledSize)) || 0));

/**
 * Drop a persisted `pendingTpCancelExecution` marker once the body's TP has
 * moved off the order it was recorded for (issue #744). The marker is only
 * ever honoured while `body.tpOrderId === marker.orderId` (see
 * knownTpCancelExecution), and order ids are never reused, so after the TP
 * moves (booked through a plain status branch, re-placed, cleared) it is dead
 * state that would otherwise ride along in every save forever.
 * @param {Array<Object>|null|undefined} bodies
 * @returns {number} How many markers were dropped
 */
const pruneStaleTpCancelMarkers = (bodies) => {
  let pruned = 0;
  for (const body of bodies || []) {
    const marker = body && body.pendingTpCancelExecution;
    if (marker && marker.orderId !== body.tpOrderId) {
      delete body.pendingTpCancelExecution;
      pruned += 1;
    }
    const knownFill = body && body.knownTpFilled;
    if (knownFill && knownFill.orderId !== body.tpOrderId) {
      delete body.knownTpFilled;
      pruned += 1;
    }
  }
  return pruned;
};

/**
 * Pure predicate: is this body stranded sub-min "dust"? — it has a positive qty,
 * no resting TP order, AND its entire qty rounds below the exchange minimum order
 * size, so a TP can never be placed for it on its own. Such a body must be
 * consolidated into another body to recover its value (issue #189).
 *
 * The `assetQty > 0` guard excludes empty/zero bodies (a zero body isn't value to
 * recover and must not trigger a merge that churns a healthy neighbour's TP); a
 * tiny-but-positive qty that rounds to 0 IS dust and should be consolidated.
 * @param {Object} body - Celestial body
 * @param {number} baseMinSize - Exchange minimum order size (base asset)
 * @param {number} baseIncrement - Exchange base-size increment for rounding
 * @param {{effectiveMaxTpPct: number, feeRate: number}|null} [economics] - When given, also flags bodies that can never clear the $0.01 profit floor
 * @returns {boolean}
 */
const isStrandedDustBody = (body, baseMinSize, baseIncrement, economics = null) => {
  if (!body || body.tpOrderId || !(body.assetQty > 0)) return false;
  // Economic dust: sellable by size, but even selling everything at the maximum
  // TP cannot net the $0.01 floor placeBodyTp enforces, so no TP is ever placed.
  // Best case ignores holdback (strictly more proceeds), so this only fires when
  // no TP could ever be placed; a body that could still clear the floor is left
  // alone. Needs a real cost basis — a missing/zero one can't be judged.
  if (economics && body.costBasis > 0) {
    const { effectiveMaxTpPct, feeRate } = economics;
    const bestCasePnl = body.costBasis * ((1 + effectiveMaxTpPct / 100) * (1 - feeRate) - 1);
    if (bestCasePnl < 0.01) return true;
  }
  const inc = baseIncrement || 0.00000001;
  // floorToIncrement (epsilon-safe), NOT a naive Math.floor(qty/inc)*inc: for a
  // decimal increment like 0.01, float error under-floors exact multiples (0.29
  // → 0.28), which would misclassify a body sitting exactly at baseMinSize as
  // dust and wrongly merge a sellable body (issue #195).
  const roundedFullQty = floorToIncrement(roundAsset(body.assetQty), inc);
  return roundedFullQty < baseMinSize;
};

/**
 * Freeze a body for the Race-3 merge-snapshot maps. Scalars are copied by the
 * spread; `buyOrders` gets its own array so a buy folded onto the live body
 * after the snapshot is not counted among the tranches the snapshot's TP
 * covered (issue #607). The tranche objects stay shared with the live body.
 * @param {Object} body
 * @returns {Object}
 */
const snapshotBody = (body) => ({ ...body, buyOrders: [...(body.buyOrders || [])] });

/**
 * Skip a buy re-commit only when a body already owns the order and its bounded
 * booking batch has no unfinished rows. Bookable rows can include recovered,
 * persisted unsettled rows even when ingestion deduplicates every fetched fill.
 * Advancing or recovered tranches must still book into the owning body.
 * @param {Object} options
 * @param {boolean} options.hasBookableRows - bounded batch has rows left to book
 * @param {Array} options.bodies - positionState.celestialBodies
 * @param {string} options.orderId
 * @returns {boolean} true → skip redundant body commit after a prior attempt
 */
const shouldSkipOwnedBuyRecommit = ({ hasBookableRows, bodies, orderId }) =>
  !hasBookableRows && isBuyAlreadyCommitted(bodies, orderId);

/**
 * End a one-off ladder once none of its rungs is left: the fund goes back to
 * single orders. A configured ladder stays active so the engine places the next one.
 * @param {Pick<import('../types').RegimePositionState, 'entryModeOverride'|'ladderActive'|'ladderPlacedAt'|'ladderLowerBound'|'pendingLadderOrders'>} positionState
 * @returns {boolean} whether the one-off ladder ended
 */
const endOneOffLadderIfDone = (positionState) => {
  if (positionState.entryModeOverride !== 'ladder' || (positionState.pendingLadderOrders?.length || 0) > 0) return false;
  positionState.entryModeOverride = null;
  positionState.ladderActive = false;
  positionState.ladderPlacedAt = null;
  positionState.ladderLowerBound = 0;
  return true;
};

module.exports = {
  getLadderAutoSwitch,
  endOneOffLadderIfDone,
  resolveEffectiveEntryMode,
  normalizeOrderStatusToFillData,
  makeFillDedupKey,
  floorToCent,
  spendableQuote,
  createQuoteBalanceReader,
  sumRestingBuyHolds,
  resolveEntryBudget,
  isInsufficientFundsMessage,
  sizeEntry,
  entryOffsetBps,
  entrySpacingHold,
  isBuyAlreadyCommitted,
  isUnsettledBuyRow,
  collectBuyBookingBatch,
  measureUnbookedOrderQty,
  boundRecoveredBuyRows,
  isFullTpExecution,
  splitTpHoldback,
  hasKnownTpFilled,
  hasPendingTpExecution,
  markedTpSoldSize,
  pruneStaleTpCancelMarkers,
  isStrandedDustBody,
  snapshotBody,
  shouldSkipOwnedBuyRecommit,
};
