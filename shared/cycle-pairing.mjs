// @ts-check
/**
 * Canonical buy↔sell cycle pairing and per-sell realized P&L (issue #697).
 *
 * The ONE rule set behind both the engine's `realizedPnL`/`realizedAssetPnL`
 * (src/ledger/fill-ledger-realized.js computeRealizedFromCyclePairs, loaded via require(esm))
 * and the dashboard's Filled Orders rows and grand total
 * (admin/src/utils/regimeFillGroups.mjs). Keeping it in one pure module is what
 * guarantees the Position card and the Filled Orders total agree.
 *
 * Rules (see AGENTS.md "P&L model"):
 *   - A sell whose folded `untrackedSell` flag is true (a foreign/manual sell)
 *     is priced once, here: pnl null, holdback 0, reservesSold 0, never counted
 *     as unpaired, whatever bodyPnl/holdback annotations its rows carry. Every
 *     total and row that reads the pairing inherits the rule.
 *   - Buys aggregate per orderId; a buy with NO orderId (legacy/manual row) is
 *     keyed by its own tradeId so distinct rows never collapse together (#108).
 *   - Sells aggregate per orderId.
 *   - A buy whose `consumedBy` carries explicit sell entries links to EVERY
 *     known sell in `consumedBy` using each sell's `consumedQty / buy.size`
 *     share. Legacy buys without explicit `consumedBy` sell entries pair with
 *     the sell their `sellOrderId` names when that sell has fills (or redirect
 *     an orphaned `sellOrderId` through `bodyId` to the latest filled sell of
 *     the same body, learning `bodyId` from any sibling buy sharing that
 *     orphaned `sellOrderId`).
 *   - Per-sell pnl: the bodyPnl/satellitePnl annotation, taken ONCE per
 *     orderId (it is written identically to every partial row). A sale's pnl
 *     charges the whole cost of what it took out of a body — sold quantity
 *     plus booked holdback — so reserves are zero-cost. Rows flagged
 *     `holdbackCostCharged` already do. An older annotation charged only the
 *     sold share, so when its linked buy quantity equals sold + holdback −
 *     reserves sold, the sale is priced here as net proceeds minus the linked
 *     buys' cost; when the links do not add up it is left as booked.
 *     Without an annotation, pnl is net proceeds minus the linked buys' whole
 *     cost. A buy's `consumedBy` record limits its linked share. The known
 *     sale quantity is covered by linked buys and any annotated reserve draw.
 *     Prorate proceeds when only part of the sale is covered, and count the
 *     rest as unpairedSellQty. With no coverage or P&L annotation, pnl is null.
 *   - Per-sell holdback: 0 for the partly covered sale above. Otherwise
 *     use bodyHoldbackAsset/satelliteHoldbackAsset (or the legacy
 *     bodyHoldbackBtc/satelliteHoldbackBtc) whenever non-null, else
 *     max(0, linked size + reserves sold − sold). A negative annotation is clamped to 0.
 *   - Per-sell reserves sold: the bodyReservesSoldAsset annotation (issue
 *     #770), taken once per orderId. A stale TP that sold more than its body
 *     still held drew the excess out of the zero-cost reserves; its proceeds
 *     are included in the sell's pnl, so it is subtracted from
 *     realizedAssetPnL — never booked as a negative holdback.
 *
 * Pure: never mutates its input. Each paired buy's `openQty` is the held-open
 * quantity (consumedBy / legacy closure) the server sums as heldOpenAssetQty.
 */

/** One satoshi of tolerance for fill pairing and manual trade recovery. */
/**
 * Cycle-id ordering: 'current' first, numbered cycles newest first, 'unknown' last.
 * @param {string} a
 * @param {string} b
 */
export const compareCycleIds = (a, b) => {
  if (a === b) return 0;
  if (a === 'current') return -1;
  if (b === 'current') return 1;
  if (a === 'unknown') return 1;
  if (b === 'unknown') return -1;
  return (parseInt(b.replace('cycle-', ''), 10) || 0) - (parseInt(a.replace('cycle-', ''), 10) || 0);
};

export const SIZE_EPSILON = 0.00000001;
// How closely a sell's linked buy quantity must equal sold + holdback for its
// holdback cost to be priced from those buys (rounding across many tranches).
const LINKED_SIZE_TOLERANCE = 0.000001;

/** Key used by sealLegacyClosedBuys for pre-#607 consumption without a sellOrderId. */
export const LEGACY_CONSUMPTION_KEY = '__legacy__';

/**
 * Aggregation key for a buy fill: its orderId, or its tradeId when it has none.
 * @param {{orderId?: string|null, tradeId?: string|null}} fill
 * @returns {string}
 */
export const buyPairKey = (fill) => fill.orderId || `__noorder__:${fill.tradeId}`;

/**
 * Aggregation key for a sell fill; mirrors buyPairKey so legacy sells without
 * an orderId do not collapse under `undefined`.
 * @param {{orderId?: string|null, tradeId?: string|null}} fill
 * @returns {string}
 */
export const sellPairKey = (fill) => fill.orderId || `__noorder__:${fill.tradeId}`;

/**
 * Merge per-sell consumption snapshots. Rows carry cumulative per-order
 * snapshots; keep the greatest quantity recorded for each sell instead of
 * letting row order erase it. Invalid quantities are dropped.
 * @param {Object<string, number>|null|undefined} current
 * @param {Object<string, number>|null|undefined} incoming
 * @returns {Object<string, number>}
 */
export const mergeConsumedBy = (current, incoming) => {
  const merged = { ...(current || {}) };
  for (const [sellOrderId, quantity] of Object.entries(merged)) {
    if (!Number.isFinite(quantity) || quantity < 0) delete merged[sellOrderId];
  }
  for (const [sellOrderId, quantity] of Object.entries(incoming || {})) {
    if (!Number.isFinite(quantity) || quantity < 0) continue;
    merged[sellOrderId] = Math.max(merged[sellOrderId] || 0, quantity);
  }
  return merged;
};

/**
 * Total base quantity recorded in a buy's `consumedBy` map.
 * @param {Object<string, number>|null|undefined} consumedBy
 * @returns {number}
 */
export const sumConsumedBy = (consumedBy) => Object.values(consumedBy || {})
  .reduce((sum, qty) => sum + (Number.isFinite(qty) && qty > 0 ? qty : 0), 0);

/**
 * Quote value of a fill. Ledger fills always carry quoteAmount; UI payloads
 * that don't fall back to size × price.
 * @param {{quoteAmount?: number, size?: number, price?: number}} fill
 * @returns {number}
 */
export const quoteOf = (fill) => fill.quoteAmount || (fill.size || 0) * (fill.price || 0);

/**
 * Fee of a fill: netFee (net of rebates), else the gross fee.
 * @param {{netFee?: number, fee?: number}} fill
 * @returns {number}
 */
const feeOf = (fill) => fill.netFee ?? fill.fee ?? 0;

/**
 * Signed cashflow in the fund's actual base asset (historical Crypto.com fees
 * are negative). Other denominations stay out of asset reserves. A legacy
 * USDC label may be the ledger's default when the denomination was absent.
 * @param {any} fill
 * @param {string} [baseCurrency]
 * @returns {number}
 */
export function baseFeeCashflow(fill, baseCurrency) {
  if (!isBaseAssetFee(fill, baseCurrency)) return 0;
  const fee = Number(fill.netFee);
  return Number.isFinite(fee) ? fee : 0;
}

/**
 * Whether a fill's fee was charged in the fund's base asset (units of that
 * asset, not quote dollars). The single rule behind the reserve cashflow and
 * every quote-denominated fee reader.
 * @param {any} fill
 * @param {string} [baseCurrency]
 * @returns {boolean}
 */
export function isBaseAssetFee(fill, baseCurrency) {
  const asset = String(fill?.feeAsset || '').toUpperCase();
  return Boolean(asset) && asset !== 'USDC' && asset === baseCurrency?.toUpperCase();
}

/**
 * Fee of a fill in quote currency: zero when it was charged in the base asset
 * (that fee reduces reserves instead), else feeOf.
 * @param {any} fill
 * @param {string} [baseCurrency]
 * @returns {number}
 */
export const quoteFeeOf = (fill, baseCurrency) => (isBaseAssetFee(fill, baseCurrency) ? 0 : feeOf(fill));

/** @param {Iterable<any>} fills @param {string} [baseCurrency] @returns {number} */
export function sumBaseFeeCashflow(fills, baseCurrency) {
  let sum = 0;
  for (const fill of fills) sum += baseFeeCashflow(fill, baseCurrency);
  return sum;
}

/**
 * Whether a fill belongs to a celestial body or satellite rather than the
 * legacy core position. The one ownership rule every view shares.
 * @param {any} fill
 * @returns {boolean}
 */
export const isBodyOwnedFill = (fill) => Boolean(fill.isBodyOwned || fill.isSatellite || fill.bodyId);

/**
 * Cost of a buy fill (quote + quote-currency fee).
 * @param {any} fill
 * @param {string} [baseCurrency]
 * @returns {number}
 */
export const buyFillCost = (fill, baseCurrency) => quoteOf(fill) + quoteFeeOf(fill, baseCurrency);

/**
 * Proceeds of a sell fill (quote − fee).
 * @param {any} fill
 * @returns {number}
 */
const sellFillProceeds = (fill, baseCurrency) => quoteOf(fill) - quoteFeeOf(fill, baseCurrency);

/**
 * @typedef {Object} PairedBuy
 * @property {string} key - buyPairKey
 * @property {number} size
 * @property {number} cost
 * @property {string|null} sellOrderId - first non-empty stamp across rows
 * @property {string|null} bodyId
 * @property {boolean} isBodyOwned - true when any row belongs to a celestial body or satellite
 * @property {number} consumedCostFraction - latest non-null legacy partial-consumption fraction
 * @property {Object<string, number>|null} consumedBy - sellOrderId → qty consumed (#607), unioned across rows
 * @property {string|null} pairedSellOrderId - primary filled sell it pairs with, or null
 * @property {string[]} pairedSellOrderIds - all filled sells it pairs with (multi-sell consumedBy)
 * @property {number} openQty - base quantity still unconsumed / open
 *
 * @typedef {Object} PairedSell
 * @property {string} orderId
 * @property {number} size
 * @property {number} proceeds - total net sale proceeds
 * @property {number} pnlProceeds - net proceeds used to derive a priced sell's P&L and cost basis
 * @property {number} pnlSize - sold quantity behind pnlProceeds; below size only when the sale is partly covered
 * @property {number} quote
 * @property {number} fee
 * @property {number|null} costBasis
 * @property {boolean} untrackedSell - foreign/manual sell that closed no cycle
 * @property {string|null} bodyId
 * @property {boolean} isBodyOwned - true when any row belongs to a celestial body or satellite
 * @property {number} timestamp - latest fill timestamp
 * @property {boolean} hasPnlAnnotation
 * @property {boolean} hasHoldbackAnnotation
 * @property {string[]} buyKeys - keys of the buys paired with this sell
 * @property {number} linkedSize
 * @property {number} linkedCost
 * @property {number|null} pnl - null when unannotated and unpaired, or untrackedSell
 * @property {number} holdback - reserves this sale booked (≥ 0; 0 when untrackedSell)
 * @property {number} reservesSold - reserves this sale drew down (≥ 0, #770; 0 when untrackedSell)
 *
 * @typedef {Object} CyclePairing
 * @property {Map<string, PairedBuy>} buys - by buyPairKey, in ledger order
 * @property {Map<string, PairedSell>} sells - by orderId, in ledger order
 * @property {number} realizedPnL - Σ per-sell pnl (unrounded)
 * @property {number} realizedAssetPnL - Σ per-sell (holdback − reservesSold) (unrounded)
 * @property {number} unpairedSellQty - uncovered quantity of wholly or partly unpaired sells (untrackedSell excluded)
 */

/**
 * Fold order-level annotations in the caller's iteration order. Pairing uses
 * ledger order; Transactions supplies chronological rows. Zero is an annotation,
 * while reservesSold takes the first positive coerced value. Never sum annotations.
 * Quote/fee and per-row proceeds retain separate sums: subtracting aggregate fees
 * would change floating-point results in the pairing path.
 * @param {Iterable<any>} fills
 * @param {string} [baseCurrency]
 * @returns {Map<string, {orderId: string, size: number, quote: number, fee: number,
 *   proceeds: number, bodyId: string|null, isBodyOwned: boolean, timestamp: number, pnl: number|null,
 *   holdback: number|null, reservesSold: number, costBasis: number|null, untrackedSell: boolean}>}
 */
export function foldSellAnnotations(fills, baseCurrency) {
  const sells = new Map();
  for (const fill of fills) {
    if (fill.side !== 'sell') continue;
    const next = sellOrderOf(fill, baseCurrency);
    const previous = sells.get(next.orderId);
    if (!previous) {
      sells.set(next.orderId, next);
      continue;
    }
    previous.size += next.size;
    previous.quote += next.quote;
    previous.fee += next.fee;
    previous.proceeds += next.proceeds;
    if (next.timestamp > previous.timestamp) previous.timestamp = next.timestamp;
    if (next.bodyId && !previous.bodyId) previous.bodyId = next.bodyId;
    if (next.isBodyOwned) previous.isBodyOwned = true;
    mergeSellAnnotations(previous, next);
  }
  return sells;
}

function sellOrderOf(fill, baseCurrency) {
  return {
    orderId: sellPairKey(fill),
    size: fill.size || 0,
    quote: quoteOf(fill),
    fee: quoteFeeOf(fill, baseCurrency),
    proceeds: sellFillProceeds(fill, baseCurrency),
    bodyId: fill.bodyId || null,
    isBodyOwned: isBodyOwnedFill(fill),
    timestamp: fill.timestamp || 0,
    pnl: fill.bodyPnl ?? fill.satellitePnl ?? null,
    // The *Btc names are on sells booked 8-14 Feb 2026; the rows are never rewritten.
    holdback: fill.bodyHoldbackAsset ?? fill.satelliteHoldbackAsset ?? fill.bodyHoldbackBtc ?? fill.satelliteHoldbackBtc ?? null,
    reservesSold: Number(fill.bodyReservesSoldAsset) > 0 ? Number(fill.bodyReservesSoldAsset) : 0,
    costBasis: fill.bodyCostBasis ?? fill.satelliteCostBasis ?? null,
    holdbackCostCharged: Boolean(fill.holdbackCostCharged),
    untrackedSell: Boolean(fill.untrackedSell),
  };
}

function mergeSellAnnotations(previous, next) {
  for (const field of ['pnl', 'holdback', 'costBasis']) {
    if (previous[field] == null) previous[field] = next[field];
  }
  previous.untrackedSell = Boolean(previous.untrackedSell || next.untrackedSell);
  previous.holdbackCostCharged = Boolean(previous.holdbackCostCharged || next.holdbackCostCharged);
  if (!(previous.reservesSold > 0) && next.reservesSold > 0) previous.reservesSold = next.reservesSold;
}

function consumedByOf(fill) {
  if (!fill.consumedBy || typeof fill.consumedBy !== 'object') return null;
  const cleaned = mergeConsumedBy(null, fill.consumedBy);
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function mergeBuyMetadata(buy, fill) {
  if (fill.sellOrderId && !buy.sellOrderId) buy.sellOrderId = fill.sellOrderId;
  if (fill.bodyId && !buy.bodyId) buy.bodyId = fill.bodyId;
  if (isBodyOwnedFill(fill)) buy.isBodyOwned = true;
  if (fill.consumedCostFraction != null) buy.consumedCostFraction = fill.consumedCostFraction;
  const consumedBy = consumedByOf(fill);
  if (consumedBy) buy.consumedBy = mergeConsumedBy(buy.consumedBy, consumedBy);
}

/** @param {Iterable<any>} fills @param {string} [baseCurrency] @returns {Map<string, PairedBuy>} */
function aggregateBuys(fills, baseCurrency) {
  const buys = new Map();
  for (const f of fills) {
    if (f.side !== 'buy') continue;
    const key = buyPairKey(f);
    const ex = buys.get(key);
    if (ex) {
      ex.size += f.size || 0;
      ex.cost += buyFillCost(f, baseCurrency);
      mergeBuyMetadata(ex, f);
    } else {
      buys.set(key, {
        key,
        size: f.size || 0,
        cost: buyFillCost(f, baseCurrency),
        sellOrderId: f.sellOrderId || null,
        bodyId: f.bodyId || null,
        isBodyOwned: isBodyOwnedFill(f),
        consumedCostFraction: f.consumedCostFraction ?? 0,
        consumedBy: consumedByOf(f),
        pairedSellOrderId: null,
        pairedSellOrderIds: [],
        openQty: 0,
      });
    }
  }
  return buys;
}

function pairedSellOf(sell) {
  return {
    orderId: sell.orderId,
    size: sell.size,
    proceeds: sell.proceeds,
    pnlProceeds: sell.proceeds,
    pnlSize: sell.size,
    quote: sell.quote,
    fee: sell.fee,
    costBasis: sell.costBasis,
    holdbackCostCharged: sell.holdbackCostCharged,
    untrackedSell: sell.untrackedSell,
    bodyId: sell.bodyId,
    isBodyOwned: sell.isBodyOwned,
    timestamp: sell.timestamp,
    annotatedPnl: sell.pnl ?? 0,
    hasPnlAnnotation: sell.pnl != null,
    annotatedHoldback: sell.holdback ?? 0,
    hasHoldbackAnnotation: sell.holdback != null,
    buyKeys: [],
    linkedSize: 0,
    linkedCost: 0,
    pnl: null,
    holdback: 0,
    reservesSold: sell.reservesSold,
  };
}

function redirectOrphanSellIds(buys, sells) {
  // bodyId → latest filled sell of that body (TP re-placement target).
  /** @type {Map<string, {orderId: string, timestamp: number}>} */
  const latestSellByBodyId = new Map();
  for (const sell of sells.values()) {
    if (!sell.bodyId) continue;
    const cur = latestSellByBodyId.get(sell.bodyId);
    if (!cur || sell.timestamp >= cur.timestamp) latestSellByBodyId.set(sell.bodyId, { orderId: sell.orderId, timestamp: sell.timestamp });
  }
  // Learn a bodyId for each orphaned sellOrderId from any buy that carries one.
  /** @type {Map<string, string>} */
  const bodyIdByOrphanSellId = new Map();
  for (const buy of buys.values()) {
    if (buy.sellOrderId && !sells.has(buy.sellOrderId) && buy.bodyId && !bodyIdByOrphanSellId.has(buy.sellOrderId)) {
      bodyIdByOrphanSellId.set(buy.sellOrderId, buy.bodyId);
    }
  }

  return { latestSellByBodyId, bodyIdByOrphanSellId };
}

function linkBuyToSell(buy, sell, share) {
  buy.pairedSellOrderIds.push(sell.orderId);
  sell.buyKeys.push(buy.key);
  sell.linkedSize += buy.size * share;
  sell.linkedCost += buy.cost * share;
}

function computeBuyOpenQty(buy, sells) {
  if (buy.consumedBy && Object.keys(buy.consumedBy).length > 0) {
    const consumed = Math.min(sumConsumedBy(buy.consumedBy), buy.size);
    if (!(consumed > 0)) return Math.max(0, buy.size);
    const rem = buy.size - consumed;
    return rem > SIZE_EPSILON ? rem : 0;
  }
  if (buy.sellOrderId && sells.has(buy.sellOrderId)) return 0;
  // An unannotated redirect booked 100% of this buy (sold share as cost,
  // remainder as holdback), so holding it open would count it twice.
  // Redirects onto annotated sells never priced this buy (e.g. a buy whose
  // sellOrderId is still resting), so fall through to the consumedCostFraction rule.
  if (buy.pairedSellOrderId && !sells.get(buy.pairedSellOrderId)?.hasPnlAnnotation) return 0;
  const ccf = buy.consumedCostFraction > 0 ? Math.min(buy.consumedCostFraction, 1) : 0;
  if (ccf === 0) return Math.max(0, buy.size);
  const rem = buy.size * (1 - ccf);
  return rem > SIZE_EPSILON ? rem : 0;
}

function linkBuysToSells(buys, sells, redirects) {
  for (const buy of buys.values()) {
    const entries = buy.consumedBy ? Object.entries(buy.consumedBy) : [];
    const hasExplicitSellKey = entries.some(([sellId]) => sellId !== LEGACY_CONSUMPTION_KEY);
    if (hasExplicitSellKey) {
      // Quantity-aware multi-sell linkage (#607/#2840): link the buy to every
      // known sell recorded in consumedBy using that sell's exact share so
      // earlier partial sells retain their linkage after re-stamping sellOrderId.
      if (buy.size > 0) {
        for (const [sellId, consumedQty] of entries) {
          if (sellId === LEGACY_CONSUMPTION_KEY || !sells.has(sellId)) continue;
          if (!(Number.isFinite(consumedQty) && consumedQty > 0)) continue;
          const share = Math.min(consumedQty, buy.size) / buy.size;
          linkBuyToSell(buy, /** @type {any} */ (sells.get(sellId)), share);
        }
      }
      if (buy.pairedSellOrderIds.length > 0) {
        buy.pairedSellOrderId = buy.sellOrderId && buy.pairedSellOrderIds.includes(buy.sellOrderId)
          ? buy.sellOrderId
          : buy.pairedSellOrderIds[buy.pairedSellOrderIds.length - 1];
      }
    } else {
      const legacyQty = buy.consumedBy?.[LEGACY_CONSUMPTION_KEY];
      const legacyZero = legacyQty !== undefined && !(Number.isFinite(legacyQty) && legacyQty > 0);
      const sid = !legacyZero ? buy.sellOrderId : null;
      if (sid) {
        let target = sells.has(sid) ? sid : null;
        if (!target) {
          const bodyId = buy.bodyId || redirects.bodyIdByOrphanSellId.get(sid);
          target = (bodyId && redirects.latestSellByBodyId.get(bodyId)?.orderId) || null;
        }
        if (target) {
          const share = Number.isFinite(legacyQty)
            ? (buy.size > 0 ? Math.min(Math.max(/** @type {number} */ (legacyQty), 0), buy.size) / buy.size : 0)
            : 1;
          linkBuyToSell(buy, /** @type {any} */ (sells.get(target)), share);
          buy.pairedSellOrderId = target;
        }
      }
    }
    buy.openQty = computeBuyOpenQty(buy, sells);
  }
}

/**
 * Whether a sell's buy links add up to exactly what the sale took from its
 * body: sold + holdback, less anything drawn from reserves. Then the linked
 * buys' cost is the cash the sale paid back, and the sale is priced from it.
 * A sale drawn wholly from reserves has no links and zero cost, so it is clean
 * too; a partly-reserves sale with no links is not (its body share is unknown).
 * Links that do not add up belong to older sales whose buys were later
 * re-linked to another sale of the same body; their true cost cannot be read
 * back from the ledger.
 * @param {any} sell - PairedSell with holdback already resolved
 * @returns {boolean}
 */
function hasCleanLinks(sell) {
  if (!(sell.linkedSize > 0 || sell.reservesSold > 0)) return false;
  const takenFromBody = sell.size + sell.holdback - sell.reservesSold;
  return Math.abs(sell.linkedSize - takenFromBody) <= LINKED_SIZE_TOLERANCE;
}

function priceSells(sells) {
  let realizedPnL = 0;
  let realizedAssetPnL = 0;
  let unpairedSellQty = 0;
  for (const sell of sells.values()) {
    // Foreign/manual sell (issues #672/#750/#2518): the order closed no cycle,
    // so it books no bodyPnl, no holdback and no reserves drawdown, whatever
    // annotations its rows carry, and is not "unpaired" either: its quantity is
    // reported through untrackedSellQty. Its linked buys stay closed.
    if (sell.untrackedSell) {
      sell.pnl = null;
      sell.holdback = 0;
      sell.reservesSold = 0;
      continue;
    }
    const paired = sell.buyKeys.length > 0;
    const coveredSize = sell.linkedSize + sell.reservesSold;
    if (sell.hasHoldbackAnnotation) {
      sell.holdback = sell.annotatedHoldback > 0 ? sell.annotatedHoldback : 0;
    } else if (paired) {
      sell.holdback = Math.max(0, coveredSize - sell.size);
    }
    if (sell.hasPnlAnnotation) {
      // A row booked before `holdbackCostCharged` existed charged only the
      // sold share of its body, and its body cost could differ from what the
      // buys cost. With clean links it is priced from the buys it consumed;
      // otherwise it keeps its booked P&L.
      if (!sell.holdbackCostCharged && hasCleanLinks(sell)) {
        sell.pnl = sell.proceeds - sell.linkedCost;
        if (sell.costBasis != null) sell.costBasis = sell.linkedCost;
      } else {
        sell.pnl = sell.annotatedPnl;
      }
    } else if (coveredSize > 0 && sell.size > coveredSize + SIZE_EPSILON) {
      sell.pnlProceeds = sell.proceeds * (coveredSize / sell.size);
      sell.pnlSize = coveredSize;
      sell.pnl = sell.pnlProceeds - sell.linkedCost;
      unpairedSellQty += sell.size - coveredSize;
      sell.holdback = 0;
    } else if (paired || sell.reservesSold > 0) {
      // The linked buys' whole cost: the remainder beyond the sold size was
      // booked above as zero-cost holdback.
      sell.pnl = sell.proceeds - sell.linkedCost;
    } else {
      sell.pnl = null;
      unpairedSellQty += sell.size;
    }
    if (sell.pnl != null) realizedPnL += sell.pnl;
    realizedAssetPnL += sell.holdback - sell.reservesSold;
  }

  return { realizedPnL, realizedAssetPnL, unpairedSellQty };
}

/**
 * Pair buys to sells and price every sell. See the module header for the rules.
 * @param {Iterable<any>} fills - raw ledger fill rows (partials not pre-aggregated)
 * @param {string} [baseCurrency] - Fund base; fees charged in it are not quote dollars
 * @returns {CyclePairing}
 */
export function pairCycleFills(fills, baseCurrency) {
  // Materialize once so single-pass iterables retain their public contract.
  const rows = [...fills];
  const buys = aggregateBuys(rows, baseCurrency);
  const sells = new Map([...foldSellAnnotations(rows, baseCurrency)].map(([id, sell]) => [id, pairedSellOf(sell)]));
  const redirects = redirectOrphanSellIds(buys, sells);
  linkBuysToSells(buys, sells, redirects);
  return { buys, sells, ...priceSells(sells) };
}

/**
 * The buy orders a sell displays as its cycle's buys: the ones cycle pairing
 * linked to it, else (a body TP whose buys carry no usable link) every buy
 * stamped with the same bodyId. One rule for the per-cycle buy counts.
 * @param {CyclePairing} pairing
 * @returns {Map<string, string[]>} sell orderId → buy pair keys
 */
export function displayBuyKeysBySell(pairing) {
  /** @type {Map<string, string[]>} */
  const buyKeysByBody = new Map();
  for (const buy of pairing.buys.values()) {
    if (!buy.bodyId) continue;
    const keys = buyKeysByBody.get(buy.bodyId);
    if (keys) keys.push(buy.key);
    else buyKeysByBody.set(buy.bodyId, [buy.key]);
  }
  return new Map([...pairing.sells.values()].map(sell =>
    [sell.orderId, sell.buyKeys.length ? sell.buyKeys : ((sell.bodyId && buyKeysByBody.get(sell.bodyId)) || [])]));
}

/**
 * @typedef {Object} CycleSellTotals
 * @property {string} cycleId
 * @property {number} sells - paired sell orders closing this cycle
 * @property {number} buys - buy orders displayed against those sells
 * @property {number} size - Σ sold quantity
 * @property {number} pnl - Σ sell.pnl, null skipped (unrounded)
 * @property {number} proceeds - Σ net proceeds behind that pnl, so proceeds − pnl is the cost charged to those sells
 * @property {number} holdbackAsset - Σ (holdback − reservesSold) (unrounded)
 */

/**
 * Per-cycle totals of a pairing's sells: the one place a sell's price is
 * attributed to a cycle, shared by the Filled Orders aggregates and the
 * Recalculate planner so their rows agree with the grand total by
 * construction. A sell order belongs to the cycle of its first fill in `rows`.
 * Every priced sell lands in exactly one cycle, so Σ pnl and Σ holdbackAsset
 * over the result equal pairing.realizedPnL and pairing.realizedAssetPnL.
 * Pure: reads the pairing and rows, never mutates either.
 * @param {CyclePairing} pairing - pairCycleFills(rows)
 * @param {Iterable<any>} rows - the fill rows the pairing was built from, in pairing order
 * @param {(row: any) => string} cycleOf - cycle id of a row
 * @param {Iterable<PairedSell>} [sells] - sells in the order to accumulate (default: pairing order)
 * @param {{firstRowBySell?: Map<string, any>, displayBuyKeys?: Map<string, string[]>}} [precomputed]
 * @returns {Map<string, CycleSellTotals>}
 */
export function sumPairedSellsByCycle(pairing, rows, cycleOf, sells = pairing.sells.values(), precomputed = undefined) {
  let firstRowBySell = precomputed?.firstRowBySell;
  if (!firstRowBySell) {
    /** @type {Map<string, any>} */
    firstRowBySell = new Map();
    for (const row of rows) {
      if (row.side !== 'sell') continue;
      const key = sellPairKey(row);
      if (!firstRowBySell.has(key)) firstRowBySell.set(key, row);
    }
  }
  const buyKeys = precomputed?.displayBuyKeys || displayBuyKeysBySell(pairing);
  /** @type {Map<string, CycleSellTotals>} */
  const totals = new Map();
  /** @type {Map<string, Set<string>>} */
  const seenBuyKeysByCycle = new Map();
  for (const sell of sells) {
    const cycleId = cycleOf(firstRowBySell.get(sell.orderId) || {});
    let cycle = totals.get(cycleId);
    let seenBuyKeys = seenBuyKeysByCycle.get(cycleId);
    if (!cycle || !seenBuyKeys) {
      cycle = { cycleId, sells: 0, buys: 0, size: 0, pnl: 0, proceeds: 0, holdbackAsset: 0 };
      seenBuyKeys = new Set();
      totals.set(cycleId, cycle);
      seenBuyKeysByCycle.set(cycleId, seenBuyKeys);
    }
    cycle.sells++;
    for (const buyKey of buyKeys.get(sell.orderId) || []) seenBuyKeys.add(buyKey);
    cycle.buys = seenBuyKeys.size;
    cycle.size += sell.size;
    cycle.pnl += sell.pnl || 0;
    if (sell.pnl != null) cycle.proceeds += sell.pnlProceeds;
    cycle.holdbackAsset += sell.holdback - sell.reservesSold;
  }
  return totals;
}
