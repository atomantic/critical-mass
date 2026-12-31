/**
 * Type definitions for Critical Mass
 *
 * This file contains JSDoc type definitions for the core data structures
 * used throughout Critical Mass. Enable @ts-check in your files to benefit
 * from type checking.
 */

// ============================================================================
// Interval Types
// ============================================================================

/**
 * @typedef {'5min' | '10min' | '30min' | '1hour' | '4hour' | 'daily'} IntervalType
 */

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * @typedef {'never' | 'daily' | 'weekly'} ConsolidateIntervalType
 */

/**
 * @typedef {Object} ExchangeConfig
 * @property {string} productId - Trading pair (e.g., 'BTC-USDC', 'BTCUSD')
 * @property {number} totalAllocation - Total amount to allocate in quote currency
 * @property {number} intervalsToSpread - Number of intervals to spread purchases over
 * @property {IntervalType} intervalType - Type of interval for DCA
 * @property {number} sellMarkupPercent - Markup percentage for sell orders
 * @property {number} holdbackPercent - Percentage of BTC to hold in reserves
 * @property {number} minOrderSize - Minimum order size in quote currency
 * @property {number} maxBuyPrice - Maximum price to buy at
 * @property {boolean} enabled - Whether this exchange is enabled
 * @property {boolean} dryRun - Whether to simulate trades
 * @property {number} [consolidateAfterOrders] - Auto-consolidate when pending orders exceed this count (0 = disabled)
 * @property {ConsolidateIntervalType} [consolidateInterval] - How often to run interval-based consolidation ('never', 'daily', 'weekly')
 * @property {'fixed' | 'fibonacci' | 'regime'} [dcaStrategy] - DCA strategy (default: 'fixed')
 * @property {number} [fibBaseAmount] - Base amount for Fibonacci multiplier (default: 10)
 * @property {Partial<RegimeStrategyConfig>} [regime] - Stored strategy overrides
 * @property {Record<string, Partial<ExchangeConfig>>} [pairs] - Fund blocks in the nested exchange layout
 */

/**
 * Global settings preserve additional sections and fields from stored configs.
 * @typedef {{schedulerInterval: number, simpleDcaEnabled?: boolean} & Record<string, unknown>} GlobalConfig
 */

/**
 * @typedef {Object} MultiExchangeConfig
 * @property {Object<string, ExchangeConfig>} exchanges - Exchange configurations by name
 * @property {GlobalConfig} global - Global configuration settings
 */

// ============================================================================
// State Types
// ============================================================================

/**
 * @typedef {'pending' | 'filled' | 'consolidated' | 'awaiting_sell' | 'sell_failed'} OrderStatus
 */

/**
 * @typedef {Object} TrackedOrder
 * @property {string|null} orderId - Sell order ID (null until a sell is attached)
 * @property {string} buyOrderId - Original buy order ID
 * @property {number} buyPrice - Price paid for BTC
 * @property {number} buyQuantity - Amount of BTC bought
 * @property {number} buyUSDC - Amount of USDC spent
 * @property {number} buyFees - Fees paid on buy
 * @property {number} buyRebates - Rebates received on buy
 * @property {number} buyNetFees - Net fees on buy (fees - rebates)
 * @property {number} buyCostBasis - Total cost basis including fees
 * @property {number|null} sellPrice - Limit price for sell order (null until a sell is attached)
 * @property {number} sellQuantity - Amount of BTC to sell
 * @property {number} holdbackAsset - Amount of BTC held in reserves
 * @property {OrderStatus} status - Order status
 * @property {string} createdAt - ISO timestamp when order was created
 * @property {string} [filledAt] - ISO timestamp when order was filled
 * @property {number} [actualFillValue] - Actual value received when filled
 * @property {number} [sellFees] - Fees paid on sell
 * @property {number} [sellRebates] - Rebates received on sell
 * @property {number} [sellNetFees] - Net fees on sell
 * @property {number} [netProceeds] - Net proceeds after fees
 * @property {string} [sellFailedReason] - Why sell placement failed (status 'sell_failed')
 * @property {number} [executedSellQuantity] - Asset already sold by sells that ended cancelled/expired after executing part of their size (issue #1887)
 * @property {number} [executedSellValue] - Gross value of that executed portion
 * @property {number} [executedSellNetProceeds] - Net proceeds of that executed portion, already credited to the fund
 * @property {number} [executedSellFees] - Fees on that executed portion
 * @property {number} [executedSellRebates] - Rebates on that executed portion
 * @property {number} [executedSellNetFees] - Net fees on that executed portion
 * @property {string[]} [partialSellOrderIds] - Sells whose executed portion was booked before they left the book
 * @property {string} [sellFailedAt] - ISO timestamp when sell placement failed
 * @property {UnresolvedDcaSell} [sellPlacementUnresolved] - Earlier sell whose outcome must be checked before re-covering this buy
 * @property {number} [sellRetryCount] - Operator retries of a failed sell placement
 * @property {string|null} [lastSellFailedReason] - Failure reason before the latest retry
 * @property {string} [consolidatedInto] - Order ID of the consolidated order (for original orders)
 * @property {string} [consolidatedAt] - ISO timestamp when order was consolidated
 * @property {boolean} [isConsolidated] - Whether this order is a consolidated order
 * @property {string[]} [sourceOrderIds] - Original order IDs that were consolidated (for consolidated orders)
 */

/** @typedef {{intentId: string, clientOrderId: string|null, orderId?: string, placedAt?: number}} UnresolvedDcaSell */

/**
 * @typedef {Object} BotState
 * @property {number} initialAllocation - Initial allocation amount
 * @property {number} totalAllocated - Total amount allocated so far
 * @property {number} totalIntervalsRun - Number of intervals completed
 * @property {number} usdcFundSize - Current fund size in quote currency
 * @property {number} assetReserves - BTC held in reserves
 * @property {number} outstandingOrdersUSDC - Expected USDC from pending sells
 * @property {number} outstandingOrdersAsset - BTC in pending sell orders
 * @property {number} totalFees - Cumulative fees paid
 * @property {number} totalRebates - Cumulative rebates received
 * @property {number} netFees - Cumulative net fees
 * @property {string|null} lastRunId - Identifier for last run
 * @property {number|null} lastRunTimestamp - Timestamp of last run
 * @property {TrackedOrder[]} orders - List of tracked orders
 * @property {string|null} [lastConsolidationId] - Identifier for last consolidation run
 * @property {number|null} [lastConsolidationTimestamp] - Timestamp of last consolidation
 * @property {number} [fibPosition] - Current Fibonacci sequence position (0-indexed)
 * @property {number} [fibCycleStartTime] - Timestamp when Fibonacci cycle started
 * @property {number} [fibCumulativeCost] - Total cost basis for current Fibonacci cycle
 * @property {number} [fibCumulativeAsset] - Total BTC accumulated in current Fibonacci cycle
 * @property {string|null} [fibActiveSellOrderId] - Active consolidated sell order ID for Fibonacci cycle
 * @property {UnresolvedDcaSell} [fibSellPlacementUnresolved] - Earlier placement for the fund's single active Fibonacci cycle
 * @property {number} [fibCycleSoldAsset] - Asset the current Fibonacci cycle already sold through partially-executed sells (issue #1887)
 * @property {string[]} [fibCreditedSellOrderIds] - Partially-executed sells already credited to the current Fibonacci cycle (issue #1887)
 * @property {number} [fibSellOrderCoveredPosition] - Fibonacci position the active sell covers, snapshotted when it was placed (issue #200)
 * @property {Object} [pendingDcaBuy] - Accepted market buy awaiting fill recovery (issue #963): orderId, clientOrderId, requestedUsdc, runId, acceptedAt, statusChecks, lastError
 * @property {string[]} [bookedDcaBuyOrderIds] - Recently booked buy order ids, for exactly-once booking (issue #963)
 */

// ============================================================================
// Account Balance Types
// ============================================================================

/**
 * @typedef {Object} AccountBalance
 * @property {number} available - Available balance
 * @property {number} hold - Balance on hold
 * @property {number} total - Total balance
 */

// ============================================================================
// Product Types
// ============================================================================

/**
 * @typedef {Object} ProductIncrements
 * @property {string} baseIncrement - Minimum base currency increment
 * @property {string} quoteIncrement - Minimum quote currency increment
 * @property {string} [baseMinSize] - Minimum order size in base currency
 */

// ============================================================================
// Order Types
// ============================================================================

/** @typedef {import('./engine/order-status').ExchangeOrderStatus} ExchangeOrderStatus */

/**
 * @typedef {Object} LimitSellResult
 * @property {ExchangeOrderStatus} status - Status reported at placement
 * @property {number} [filledSize] - Base-currency amount executed at placement
 * @property {number} [filledPrice] - Average execution price at placement
 * @property {string} orderId - Order ID from exchange
 * @property {string} clientOrderId - Client-generated order ID
 * @property {boolean} success - Whether order was placed successfully
 * @property {string} [errorMessage] - Error message if order failed
 * @property {number} baseSize - Amount of base currency in order
 * @property {number} limitPrice - Limit price for the order
 */

/**
 * @typedef {Object} OrderDetails
 * @property {string} orderId - Order ID
 * @property {string} productId - Product ID
 * @property {string} side - Order side (BUY or SELL)
 * @property {ExchangeOrderStatus} status - Exchange order status
 * @property {number} filledSize - Amount filled
 * @property {number} filledValue - Value of filled amount
 * @property {number} averageFilledPrice - Average fill price
 * @property {number} completionPercentage - Percentage completed
 * @property {number} [totalFees] - Total fees for order (undefined when exchange status omits it)
 * @property {string} createdTime - ISO timestamp when order was created
 * @property {string|null} [clientOrderId] - Client order id the order was placed with
 *   (Coinbase/Gemini `client_order_id`, Crypto.com `client_oid`); null when absent
 * @property {number} [originalSize] - Original base quantity placed on the exchange, when reported
 */

/**
 * @typedef {Object} OpenOrder
 * @property {string} orderId - Order ID
 * @property {string} productId - Product ID
 * @property {string} side - Order side
 * @property {ExchangeOrderStatus} status - Exchange order status
 * @property {number} size - Remaining unfilled base quantity (exchange-reported when
 *   available, otherwise originalSize - filledSize). NOT the size the order was
 *   originally placed for — see originalSize.
 * @property {number} originalSize - Base quantity the order was originally placed for
 * @property {number} price - Limit price the order was placed at
 * @property {number} filledSize - Amount filled (0 fallback when the open-orders summary omits or cannot parse the raw executed amount)
 * @property {boolean} [filledSizeKnown] - True when the adapter parsed a valid non-negative executed amount from the raw open-orders summary; false when absent or malformed
 * @property {string} createdTime - ISO timestamp
 * @property {string|null} [clientOrderId] - Client order id the order was placed with
 *   (Coinbase/Gemini `client_order_id`, Crypto.com `client_oid`); null when absent.
 *   Regime-engine orders carry a fund-scoped id (src/engine/engine-client-order-id.js).
 */

/**
 * @typedef {Object} CancelResult
 * @property {boolean} success - Whether cancellation was successful
 * @property {string} [errorMessage]
 * @property {OrderDetails} [order] - Authoritative terminal order details when returned directly by the cancel endpoint (e.g., Gemini)
 */

/**
 * @typedef {Object} BatchCancelItemResult
 * @property {string} orderId - Order ID submitted for cancellation
 * @property {boolean} success - Whether cancellation was acknowledged for this order
 * @property {string} [errorMessage] - Failure reason reported by the exchange
 * @property {OrderDetails} [order] - Authoritative terminal order details when returned directly by the cancel endpoint
 */

// ============================================================================
// Fill Types
// ============================================================================

/**
 * @typedef {Object} OrderFill
 * @property {string|undefined} tradeId - Trade ID
 * @property {string|undefined} orderId - Order ID
 * @property {string|undefined} productId - Product ID
 * @property {string|undefined} side - Trade side
 * @property {number} price - Fill price
 * @property {number} size - Fill size in base currency
 * @property {number} sizeInQuote - Fill size in quote currency
 * @property {number} commission - Commission charged (quote units; when
 *   `commissionAsset` is the base asset, a signed base-asset cashflow where a
 *   charge is negative — the ledger's base-fee convention)
 * @property {number} totalCommission - Total commission
 * @property {number} rebate - Rebate received
 * @property {number} netFee - Net fee (commission - rebate)
 * @property {string} [commissionAsset] - Fee denomination when the venue reports it
 * @property {string} tradeTime - ISO timestamp of trade
 * @property {string|undefined} liquidityIndicator - MAKER or TAKER
 */

// ============================================================================
// Candle Types
// ============================================================================

/**
 * @typedef {Object} Candle
 * @property {number} timestamp - Timestamp in milliseconds
 * @property {number} open - Open price
 * @property {number} high - High price
 * @property {number} low - Low price
 * @property {number} close - Close price
 * @property {number} volume - Volume
 */

// ============================================================================
// Regime Strategy Types
// ============================================================================

/**
 * @typedef {'HARVEST' | 'CAUTION' | 'TREND'} RegimeMode
 * Three trading modes based on market conditions:
 * - HARVEST: Mean-reverting, full inventory cycling
 * - CAUTION: Volatility rising, reduced scaling, wider TP
 * - TREND: Strong momentum, exit/manage only, no averaging down
 */

/**
 * @typedef {'ACTIVE' | 'SAFE' | 'AUTH_DENIED'} HealthMode
 * System health states:
 * - ACTIVE: Normal operation, entries allowed
 * - SAFE: Degraded conditions, entries blocked, TP orders maintained
 * - AUTH_DENIED: Exchange rejected the API key (e.g. IP not allowlisted) or is
 *   refusing new orders; entries blocked. See DenialScope for how it clears
 */

/**
 * @typedef {'account' | 'orders'} DenialScope
 * What the exchange refused in AUTH_DENIED:
 * - account: API access; clears when an authenticated call succeeds again or
 *   the operator resumes
 * - orders: a placement; clears when a placement succeeds or the operator
 *   resumes, and entries are retried every 10 minutes
 */

/**
 * @typedef {Object} MarketState
 * @property {number} lastPrice - Most recent trade price
 * @property {number} bid - Current best bid price
 * @property {number} ask - Current best ask price
 * @property {number} spread - Current spread (ask - bid)
 * @property {number} atr1m - 1-minute ATR value
 * @property {number} atr5m - 5-minute ATR value
 * @property {number} realizedVol - Rolling realized volatility
 * @property {number} volBaseline - Realized volatility over the last 4 h of 1-minute returns
 * @property {number} vwap - Volume-weighted average price
 * @property {number} vwapDistance - Distance from VWAP in ATR units
 * @property {number} recentSwing - Recent price swing range
 * @property {number} tradeImbalance - Buy/sell imbalance (-1 to +1)
 * @property {number} volume24h - 24h rolling volume from the ticker feed (0 until a feed reports it)
 * @property {{magnitude: number, direction: 'up' | 'down' | 'neutral'}} momentum - Price momentum indicator
 * @property {Array<{price: number, size: number, side: string, timestamp: number}>} trades - Internal recent trades; non-enumerable and omitted from status snapshots
 * @property {number} lastUpdate - Timestamp of last market data update
 * @property {number} [ath] - All-time high price (for ladder mode)
 * @property {number} [athDistance] - Current distance from ATH (negative when below)
 * @property {number} [athLastUpdate] - Timestamp of the last ATH fetch that read the full history; 0 until one has
 */

/**
 * @typedef {Object} RegimeState
 * @property {RegimeMode} mode - Current regime mode
 * @property {number} since - Timestamp when current regime started
 * @property {number} transitionCount - Number of regime transitions
 * @property {'up' | 'down' | null} trendDirection - Trend direction if in TREND mode
 * @property {number} lastVolExpansion - Last computed volatility expansion ratio
 * @property {number} lastMomentumMag - Last computed momentum magnitude, in basis points of lastPrice
 * @property {number} trendConfirmationCount - Consecutive trend confirmations
 */

/**
 * @typedef {Object} RegimePositionState
 * @property {number} totalAsset - Total BTC in current cycle
 * @property {number} totalCostBasis - Total cost including fees
 * @property {number} avgCostBasis - Average cost per BTC
 * @property {number} cycleBuys - Number of buy orders filled in current cycle
 * @property {{cycleId: string|null, count: number}|null} [cycleBuysBaseline] - Ledger buy count at the last time-based cycle-buys auto-reset; ignored once the ledger's cycle differs (#2487)
 * @property {string|null} [activeCycleId] - Durable operator-selected cycle boundary
 * @property {number|null} [activeCycleStartedAt] - When activeCycleId began (ms); live-cycle fill-attribution boundary (#705)
 * @property {string|null} [pendingCycleResetFor] - Body TP sell whose cycle-closing reset has not completed yet (#766)
 * @property {number} lastEntryPrice - Price of last entry
 * @property {number} lastEntryTime - Timestamp of last entry
 * @property {{orderId: string, at: number}|null} [lastFilledBuy] - Newest buy order that filled and when it was first booked (entryUnsoldWaitMs)
 * @property {import('./regime/minimum-buy-rules').MinimumBuyWindow|null} [minimumBuy] - Buys filled since the Minimum Buy window last started; null while the setting is off
 * @property {number} anchorPrice - Price anchor for volatility clock
 * @property {number} cyclesCompleted - Number of completed inventory cycles
 * @property {number} unrealizedPnL - Current unrealized P&L
 * @property {number} realizedPnL - Cumulative realized P&L in USD
 * @property {number} realizedAssetPnL - Cumulative realized P&L in BTC (holdback reserves)
 * @property {LedgerCash} [ledgerCash] - Ledger sums behind the cash-basis realized figure (cashRealizedPnL)
 * @property {number} assetOnOrder - BTC currently in open sell orders
 * @property {number} maxDrawdownSeen - Maximum drawdown observed
 * @property {{peakEquity: number|null, maxDrawdownSeen: number, isDrawdownPaused: boolean, drawdownPausedAt: number|null, capitalBase: number|null, equityDepleted: boolean}|null} [drawdownGuard] - Persisted drawdown-guard tracker (risk-manager getPersistedState; fund-equity unit)
 * @property {boolean} scalingDisabled - Whether scaling is temporarily disabled
 * @property {string|null} scalingDisabledReason - Reason scaling is disabled
 * @property {MacroRegimeState|null} [macroRegime] - Macro regime state for persistence
 * @property {{ath: number, athLastUpdate: number, productId: string}|null} [athCache] - Last complete all-time high read, restored on restart; not published in status
 * @property {Array<{orderId: string, price: number, assetQty: number, sizeUsdc: number, placedAt: number, staleMs?: number, knownFilledSize?: number}>} [pendingEntryOrders] - Pending entry orders persisted for recovery
 * @property {import('./regime/celestial-hierarchy').CelestialBody[]} [celestialBodies_legacy] - (removed, use celestialBodies)
 * @property {import('./regime/celestial-hierarchy').CelestialBody[]} [celestialBodies] - Active celestial bodies (replaces core+satellites)
 * @property {import('./regime/regime-merge-tp-snapshots').SavedMergeTp[]} [completedMergeTps] - Retired sell orders and tranche references for startup recovery
 * @property {import('./regime/celestial-hierarchy').CelestialState} [celestialState] - Aggregate celestial tracking
 * @property {boolean} [ladderActive] - Whether ladder mode is active
 * @property {number|null} [ladderPlacedAt] - Timestamp when ladder was placed
 * @property {number|null} [engineStartTime] - Timestamp of the first engine start with capital
 * @property {number} [initialCapital]
 * @property {number} [originalCapital] - Legacy capital before explicit deposits were tracked
 * @property {number} [depositedCapital] - Operator deposits, excluding profits
 * @property {Array<{at: number, depositedCapital: number}>} [capitalHistory] - Principal changes since #2920 (absent until the first change), capped; weights APY and return percentages
 * @property {number} [dcaImportedAllocation] - DCA allocation already attributed to depositedCapital by a DCA import (#860 watermark)
 * @property {string[]} [announcedCaps]
 * @property {number} [lastHourlySummaryEventAt]
 * @property {string[]} [appliedSellCorrections]
 * @property {{orders: Record<string, import('./storage/orphan-gate').GateEntry>}} [orphanGate] - Persisted orphan orders held for reconciliation
 * @property {'active'|'draining'|'closed'} [lifecycle]
 * @property {number|null} [lifecycleChangedAt]
 * @property {string|null} [lifecycleReason]
 * @property {number|null} [lifecycleClosedCycle]
 * @property {boolean} [ledgerDriftAlerted] - A `ledger_drift` alert was sent and the drift has not cleared
 * @property {FillDriftSweepState|null} [fillDriftSweep] - Persisted incremental ledger-drift sweep cursor; null until first complete sweep
 * @property {number} [ladderLowerBound] - Current ladder lower bound price
 * @property {'ladder'|'reactive'|null} [entryModeOverride] - One-off mode set from the fund page, never saved to config: 'ladder' ends when that ladder's last rung fills or it is cancelled, 'reactive' lasts until the cycle resets
 * @property {boolean} [ladderFallbackOpened] - The cycle's position was opened by a Cash Pacing single order placed instead of a ladder, so the cycle stays in ladder mode; cleared on cycle reset
 * @property {Array<{orderId: string, price: number, sizeUsdc: number, ladderIndex: number, assetQty?: number, placedAt?: number, knownFilledSize?: number}>} [pendingLadderOrders] - Pending ladder orders
 */

/**
 * @typedef {Object} HealthState
 * @property {HealthMode} mode - Current health mode
 * @property {number} since - Timestamp when current mode started
 * @property {string|null} reason - Reason for current mode
 * @property {DenialScope|null} denialScope - What AUTH_DENIED refused; null otherwise
 * @property {Object} healthChecks - Health check statuses
 * @property {boolean} healthChecks.wsConnected - WebSocket connection status
 * @property {number} healthChecks.lastTickerMs - Age of last ticker in ms
 * @property {number} healthChecks.lastOrderUpdateMs - Age of last order update in ms
 * @property {number} healthChecks.restErrorCount - REST errors in window
 * @property {number} healthChecks.rateLimitCount - Rate limits in window
 * @property {number} healthChecks.avgLatencyMs - Average REST latency
 * @property {number} healthChecks.persistenceFailureCount - Consecutive failed state persists (issue #532)
 */

/**
 * @typedef {Object} PauseState
 * @property {boolean} spreadPaused - Paused due to wide spread
 * @property {number} spreadPausedUntil - Resume timestamp for spread pause
 * @property {number} lastSpreadBps - Last observed spread in bps
 */

/**
 * @typedef {Object} Fill
 * @property {string} tradeId - Exchange trade ID (primary key)
 * @property {string} orderId - Order ID
 * @property {'buy' | 'sell'} side - Trade side
 * @property {number} price - Fill price
 * @property {number} size - Fill size in BTC
 * @property {number} quoteAmount - Fill amount in USDC
 * @property {number} fee - Fee charged
 * @property {string} feeAsset - Fee asset ('USDC' or 'BTC')
 * @property {number} rebate - Maker rebate if any
 * @property {number} netFee - Net fee (fee - rebate)
 * @property {'MAKER' | 'TAKER'} liquidityIndicator - Maker or taker
 * @property {number} timestamp - Exchange timestamp
 * @property {number} ingestedAt - When fill was ingested
 * @property {string|null} cycleId - Trading cycle ID
 * @property {number} [formatVersion] - Ledger row format version stamped on persist (LEDGER_FORMAT_VERSION)
 * @property {number|null} [orderPlacedAt] - When the fill's order was placed, if known
 * @property {number|null} [fillTimeMs] - Placement-to-fill latency (ms), null when placement time is unknown
 * @property {'order'|'link'|'timeframe'} [cycleAttribution] - How recalculateCycles placed a null-cycle fill into an existing cycle (#705)
 *
 * Order-level annotations (ORDER_LEVEL_FIELDS in fill-ledger.js; docs/pnl-architecture.md).
 * They are written by annotateFillsByOrderId to EVERY partial-fill row of one orderId, so
 * readers must take each value ONCE per orderId, never sum across rows (summing multiplies
 * P&L by the partial count). All are optional; legacy rows may lack them.
 * @property {boolean} [isBodyOwned] - Fill belongs to a celestial body (not the core position)
 * @property {string} [bodyId] - Owning body id
 * @property {string} [bodyTier] - Owning body tier
 * @property {boolean} [isSatellite] - Fill belongs to a satellite body
 * @property {string} [sellOrderId] - Buy only: TP sell order stamped when the TP is placed; the buy counts as closed only once that sell has fills
 * @property {Object<string, number>} [consumedBy] - Buy only: per-sell-order size consumed (sold + booked holdback), keyed by sell orderId; unconsumed remainder stays held open (#607)
 * @property {number} [consumedCostFraction] - Buy only, legacy: fraction of cost already consumed, used when no consumedBy record exists
 * @property {number} [bodyCostBasis] - Sell only: body cost charged to this sell (the whole body cost on a closing sale, the sold share on a partial)
 * @property {number} [bodyAvgPrice] - Sell only: bodyCostBasis / bodyBtcQty
 * @property {number} [bodyBtcQty] - Sell only: body asset quantity the cost basis covers
 * @property {number} [bodyHoldbackAsset] - Sell only: zero-cost asset reserve retained from the body (Σ per sell = realizedAssetPnL)
 * @property {number} [bodyReservesSoldAsset] - Sell only: excess a stale TP sold out of reserves, subtracted from realizedAssetPnL (#770)
 * @property {number} [bodyPnl] - Sell only: sell proceeds minus bodyCostBasis; summed once per orderId into realizedPnL
 * @property {boolean} [holdbackCostCharged] - Sell only: bodyPnl already charges the held-back quantity's cost, so cycle pairing must not charge it again (#3052)
 * @property {number} [bodyBookedSize] - Sell only: cumulative size booked so far, the marker for additive partial-fill bookings
 * @property {number} [satellitePnl] - Sell only: satellite equivalent of bodyPnl
 * @property {number} [satelliteHoldbackAsset] - Sell only: satellite equivalent of bodyHoldbackAsset
 * @property {number} [sellCorrectionPnlRemainder] - Sell only: sub-rounding P&L remainder carried when exchange-truth reconciliation corrects economics
 * @property {boolean} [partialFill] - Sell only: latest booking filled less than the TP's planned size
 * @property {boolean} [mergeSnapshot] - Sell only: booked from a pre-merge body snapshot (stale TP fired after a merge/cancel)
 * @property {boolean} [untrackedSell] - Sell only: foreign (manual/tooling) sell that closed no cycle (#672/#750)
 *
 * Row-level markers (not copied across rows of an order):
 * @property {boolean} [bodyBooked] - Row was covered by a committed sell booking
 * @property {{reconciledTrades?: Array<{tradeId: string, size: number, quoteAmount: number, fee: number, netFee: number}>, originalEconomics?: {quoteAmount: number, fee: number, netFee: number, rebate: number}}} [syntheticCoverage] - Present on a synthetic row later covered by real exchange trades; records the allocations and the pre-correction economics
 */

/**
 * @typedef {Object} PendingOrder
 * @property {'entry' | 'ladder_entry' | 'take_profit' | 'body_tp' | 'satellite_tp'} type - Order type
 * @property {number} price - Order price
 * @property {number} size - Order size
 * @property {number} sizeUsdc - Order size in USDC (for entries)
 * @property {number} placedAt - Timestamp when placed
 * @property {number|null} [staleMs] - Per-order adaptive stale timeout for entries (null = regime-adjusted global timeout)
 * @property {boolean} [recoveredFromExchange] - Whether recovered on startup
 * @property {number} [estSellFee] - Estimated fee on a TP sell
 * @property {number|null} [estCostBasis] - Prorated cost of the asset on order for this TP
 * @property {number|null} [estPnl] - Estimated TP profit after the sell fee and cost
 * @property {number|null} [estHoldback] - Asset expected to remain after executing the TP
 */

/**
 * Ledger sums behind the cash-basis total. Manual trades count only for their matched quantity.
 * @typedef {Object} LedgerCash
 * @property {number} netCash - Net proceeds of tracked, priced sells − cost of booked buys
 * @property {number} trackedAsset - Booked buy size − priced sell size + base-asset fees
 * @property {number} boughtAsset - Booked buy size
 */

/**
 * @typedef {Object} StatusReturns
 * @property {number} realizedReturn - Quote-currency profit already realized
 * @property {number} [unattributedReturn] - Part of realizedReturn no single sale accounts for (older buy links lost)
 * @property {number} unrealizedReturn - Held position P&L plus marked reserves
 * @property {number} totalReturn - Realized and unrealized returns combined
 * @property {number} reservesValue - Marked value of reserve inventory
 * @property {boolean} priceUnknown - A market mark is required to display market-valued returns
 * @property {number} capitalBasis - Deposited capital, with legacy starting capital as fallback
 * @property {number} [averageCapital] - Time-weighted principal return percentages are measured against; present only when capital changes were recorded
 */

/**
 * @typedef {{valid: true, value: Partial<RegimeStrategyConfig>, errors: string[]} | {valid: false, value?: never, errors: string[]}} RegimeValidationResult
 */

/**
 * Stored fund config also carries fill-correction bookkeeping written by
 * buy-/sell-fill-correction.js: the ids already credited to capital and the
 * sub-cent remainder carried between capital corrections.
 * @typedef {import('../shared/regime-fields.mjs').RegimeStrategyConfig & {feeRate?: number, insufficientFundsCooldownMs?: number,
 *   appliedBuyCorrections?: string[], buyCorrectionCapitalRemainder?: number,
 *   appliedSellCorrections?: string[], sellCorrectionCapitalRemainder?: number}} RegimeStrategyConfig
 */

/**
 * @typedef {Object} LimitBuyResult
 * @property {ExchangeOrderStatus} status - Status reported at placement
 * @property {number} [filledSize] - Base-currency amount executed at placement
 * @property {number} [filledPrice] - Average execution price at placement
 * @property {string} orderId - Order ID from exchange
 * @property {string} clientOrderId - Client-generated order ID
 * @property {boolean} success - Whether order was placed successfully
 * @property {string} [errorMessage] - Error message if order failed
 * @property {number} baseSize - Amount of base currency in order
 * @property {number} limitPrice - Limit price for the order
 * @property {boolean} [postOnly] - Whether order was post-only
 */

/**
 * @typedef {Object} VolatilityMetrics
 * @property {number} atr - Average True Range
 * @property {number} realizedVol - Realized volatility
 * @property {number} volExpansion - Volatility expansion ratio
 * @property {number} vwap - Volume-weighted average price
 * @property {number} recentSwing - Recent swing range
 */

// ============================================================================
// Macro Regime Types
// ============================================================================

/**
 * @typedef {'ACCUMULATION' | 'RANGING' | 'MARKUP' | 'DECLINE'} MacroRegimeMode
 * Four macro market states based on multi-timeframe EMA analysis:
 * - ACCUMULATION: Price below key EMAs, in a dip zone — increase sizing
 * - RANGING: No clear trend, consolidation — normal behavior (passthrough)
 * - MARKUP: Sustained uptrend above EMAs — reduce sizing, wider TP
 * - DECLINE: Steep multi-day drop, capitulation risk — conservative sizing
 */

/**
 * @typedef {Object} MacroRegimeState
 * @property {MacroRegimeMode} mode - Current macro mode
 * @property {number} score - Current composite score (-100 to +100)
 * @property {{h21: number, h50: number, h200: number, d20: number}} emas - EMA values
 * @property {number} lastUpdate - Timestamp of last macro update
 * @property {boolean} [stale] - True when the mode is too old to size on (multipliers neutral)
 * @property {{hourly: number, daily: number}} candles - Number of candles used
 */

/**
 * @typedef {Object} MacroMultipliers
 * @property {number} sizeMult - Position size multiplier
 * @property {number} tpMult - Take-profit multiplier
 * @property {number} offsetMult - Entry offset multiplier
 */

// ============================================================================
// API Credentials Types
// ============================================================================

/**
 * @typedef {Object} ApiCredentials
 * @property {string} apiKey - API key
 * @property {string} apiSecret - API secret
 */

// ============================================================================
// Transaction Log Types
// ============================================================================

/**
 * @typedef {{
 *   Date: string,
 *   Type: string,
 *   Price: string,
 *   'BTC Amount': string,
 *   'USDC Amount': string,
 *   Fees: string,
 *   Rebates: string,
 *   'Net Fees': string,
 *   'Order ID': string,
 *   'Fund Size': string,
 *   'BTC Reserves': string,
 *   'Outstanding USDC': string,
 *   'Outstanding BTC': string,
 *   'Total Fees': string,
 *   'Total Rebates': string,
 * }} TransactionRecord
 */

// ============================================================================
// Adapter Interface Type
// ============================================================================

/**
 * @typedef {Object} AccountFeeRates
 * @property {number} makerRate - Spot maker fee as a fraction per side (0.001 = 10 bps), never negative
 * @property {number} takerRate - Spot taker fee as a fraction per side, never negative
 * @property {string|null} tier - The exchange's name for the fee tier, when it gives one
 */

/**
 * @typedef {Object} ExchangeAdapter
 * @property {string} [name] - Exchange name
 * @property {() => boolean} hasValidKeys - Check if keys are valid
 * @property {() => ApiCredentials} loadCredentials - Load API credentials
 * @property {(currency: string) => Promise<AccountBalance>} getAccountBalance - Get account balance
 * @property {(productId: string) => Promise<number>} getCurrentPrice - Get current price
 * @property {(productId: string) => Promise<{bid: number, ask: number}>} getBidAsk - Get current bid/ask
 * @property {(productId: string) => Promise<Readonly<ProductIncrements>>} getProductIncrements - Get the product's cached order increments and minimum size
 * @property {(productId: string, baseAmount: number, price: number, options?: {postOnly?: boolean, clientOrderId?: string}) => Promise<LimitBuyResult>} placeLimitBuy - Place limit buy
 * @property {(productId: string, baseAmount: number, price: number, options?: {postOnly?: boolean, clientOrderId?: string}) => Promise<LimitSellResult>} placeLimitSell - Place limit sell
 * @property {(orderId: string) => Promise<OrderDetails>} getOrder - Get order details
 * @property {(orderIds: string[]) => Promise<OrderDetails[] & {incomplete?: boolean}>} [getOrders] - Optional batch order lookup by ID (Coinbase)
 * @property {(clientOrderId: string, productId?: string|null, options?: {placedAt?: number}) => Promise<OrderDetails|null>} findOrderByClientOrderId - Resolve an ambiguous placement by the client order id we sent (placedAt: dispatch time in ms, lets history-scanning adapters bound the search); null only when the exchange positively has no such order
 * @property {(productId: string) => Promise<OpenOrder[] & {incomplete?: boolean}>} getOpenOrders - Get open orders
 * @property {(orderId: string) => Promise<CancelResult>} cancelOrder - Cancel an order
 * @property {(orderIds: string[]) => Promise<BatchCancelItemResult[]>} [cancelOrders] - Optional batch cancel (Coinbase)
 * @property {(orderId: string) => Promise<OrderFill[]>} getOrderFills - Get order fills
 * @property {(productId: string|undefined, startTimestampMs: number, options?: ReconciliationScanOptions) => Promise<ReconciliationFill[] & {incomplete?: boolean, coveredThrough?: number}>} getReconciliationFills - Get normalized historical fills for ledger reconciliation; resolves only with the complete requested range. The array may carry non-enumerable `incomplete` (the history may be truncated) and `coveredThrough` (optional ms upper bound of the requested scan range, independent of fill indexing)
 * @property {(productId: string, start: number, end: number, granularity: string) => Promise<Candle[]>} getCandles - Get candles
 * @property {boolean} [closedCandlesOnly] - getCandles never includes the still-forming bar (Gemini)
 * @property {boolean} [ignoresCandleRange] - getCandles returns its whole history whatever start and end say (Gemini)
 * @property {(productId: string) => Promise<AccountFeeRates>} [getFeeRates] - The account's current maker and taker fee rates on a pair (Coinbase and Gemini report one spot rate for every pair); rejects when the exchange gives no usable rate
 * @property {(...args: any[]) => any} [startHeartbeat] - Gemini-only: start the order-heartbeat for an owner; callers guard this member
 * @property {(...args: any[]) => any} [stopHeartbeat] - Gemini-only: release the order-heartbeat for an owner; callers guard this member
 * @property {() => void} [clearCredentialCaches] - Coinbase-only: drop credential-derived memory (signing key, account lookups) after the keys file is deleted; callers guard this member
 */

/** @typedef {Map<string, OrderDetails | OpenOrder | {lookupError: Error} | null>} PolledOrderStatuses */

/**
 * Options of an executor's `placeTakerBuy`.
 * @typedef {Object} TakerBuyOptions
 * @property {() => boolean} [isAdmitted] - Entry admission, checked before the order is sent
 * @property {((accepted: {orderId: string, price: number, assetQty: number, staleMs: number}) => void|Promise<void>)|null} [onAccepted] - Live only: records who owns the accepted order, before its placement intent is cleared
 */

/** @typedef {{orderId: string, price: number, assetQty: number, sizeUsdc: number, ladderIndex: number, placedAt: number}} AcceptedLadderRung */

/**
 * @template Accepted
 * @typedef {Object} PostOnlyBuyOptions
 * @property {() => boolean} [isAdmitted] - Checked before each dispatch
 * @property {(accepted: Accepted) => void|Promise<void>} [onAccepted] - Persist the owner before the placement intent clears
 * @property {(orderId: string) => void|Promise<void>} [onEmptyCancel] - Remove the owner after a confirmed empty cancellation
 */

/** @typedef {PostOnlyBuyOptions<{orderId: string, price: number, assetQty: number}>} EntryBidOptions */
/** @typedef {PostOnlyBuyOptions<AcceptedLadderRung> & {concurrency?: number, onBatchCommit?: () => void|Promise<void>}} LadderBuyOptions */

/**
 * @typedef {Object} OrderExecutor
 * @property {{liveReconciliation: boolean}} [capabilities] - Executor feature metadata
 * @property {(sizeUsdc: number, currentBid: number, currentAsk: number, retryCount?: number, effectiveOffsetBps?: number|null, staleMs?: number|null, options?: EntryBidOptions) => Promise<{success: boolean, notAdmitted?: boolean, pending?: boolean, intentId?: string|null, orderId?: string, price?: number, assetQty?: number, errorMessage?: string}>} placeEntryBid
 * @property {(sizeUsdc: number, bestAsk: number, options?: TakerBuyOptions) => Promise<{success: boolean, filled?: boolean, ownSell?: boolean, notAdmitted?: boolean, pending?: boolean, intentId?: string|null, orderId?: string, price?: number, assetQty?: number, errorMessage?: string}>} placeTakerBuy - `price` is the limit, the most the buy can pay. An exchange's definite rejection is returned or thrown, depending on the exchange: handle both
 * @property {(orderId: string) => Promise<{cancelled: boolean, filled: boolean, filledSize: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}>} [safeCancelOrder]
 * @property {(options?: {confirmWhile?: () => boolean}) => Promise<number>} cancelAllEntries - `confirmWhile`: while it returns true, keep checking for a few seconds a cancel the exchange does not report yet. Without it each status is read once
 * @property {(orderId: string, size?: number) => void} handleOrderFill
 * @property {(orderId: string) => void} handleOrderCancel
 * @property {() => {entries: number, ladderEntries: number, bodies: number, total: number}} getPendingCounts
 * @property {() => Map<string, any>} getPendingEntries
 * @property {(orderId: string, orderData: any) => void} restorePendingOrder
 * @property {(orderId: string) => void} markSettled
 * @property {(orderId: string) => number|null} getOrderPlacedAt
 * @property {(assetQty: number, tpPrice: number, bodyId: string, avgBuyPrice?: number, options?: {onAccepted?: ((placement: {orderId: string, clientOrderId?: string|null, baseSize?: number, limitPrice?: number}) => void|Promise<void>)|null, bodyAssetQty?: number, bodyCostBasis?: number, postOnly?: boolean}) => Promise<{success: boolean, orderId?: string, baseSize?: number, limitPrice?: number, errorMessage?: string, postOnlyRejected?: boolean}>} placeBodyTpOrder
 * @property {(bodyId: string, tpOrderId?: string) => Promise<{cancelled: boolean, filled: boolean} & import('./regime/regime-engine-context').TpCancelExecution>} cancelBodyTpOrder
 * @property {() => number|null} getLowestBodyTpPrice
 * @property {(bodyId: string, tpOrderId: string, assetQty: number, tpPrice: number, placedAt?: number) => void} restoreBodyTpOrder
 * @property {(tpOrderId: string) => void} removeBodyTracking
 * @property {(levels: Array<{index: number, price: number, assetQty: number, sizeUsdc: number}>, options?: LadderBuyOptions) => Promise<{orders: Array<any>, failedCount: number, notAdmitted?: boolean, pending?: boolean, errorMessage?: string}>} placeLadderOrders
 * @property {() => Promise<{cancelled: number, remainingTracked: number, partialFills?: number, partialFillOrderIds?: string[], partialFillsCost?: number, partialFillReservations?: Array<{orderId: string, filledSize: number, unitCost: number}>, unbookedFills?: Array<{orderId: string, filledSize: number, unitCost: number, cost: number}>}>} cancelAllLadderOrders
 * @property {() => Array<{orderId: string, price: number, size: number, sizeUsdc: number, ladderIndex: number, placedAt: number}>} getPendingLadderOrders
 * @property {(orderId: string) => boolean} isLadderOrder
 * @property {(increment: number) => void} setPriceIncrement
 * @property {() => void} clearTimers
 * @property {() => Promise<{filled: number, cancelled: number, polled: number, statuses: PolledOrderStatuses}>} [checkPendingOrderFills]
 * @property {(multiplier: number) => void} [setStaleTimeoutMultiplier]
 * @property {() => Array<any>} [getPendingOrdersList]
 * @property {() => number} [getEffectiveStaleMs]
 * @property {(found: {orderId: string, price?: number, size?: number, originalSize?: number}, intent: {action?: string, price?: number, size?: number, baseSize?: number, sizeUsdc?: number, staleMs?: number, bodyId?: string, ladderIndex?: number, createdAt?: number}) => {tracked: boolean, message: string}} [adoptPlacement]
 * @property {true} [isDryRun] - Dry-run executor only
 * @property {(currentPrice: number) => void} [checkTpFills] - Dry-run executor only
 * @property {(currentPrice: number) => void} [checkEntryFills] - Dry-run executor only
 * @property {() => import('./engine/dry-run-executor').SimulatedOrder[]} [getFilledOrders] - Dry-run executor only
 * @property {() => Object} [getSimulatedPnL] - Dry-run executor only
 * @property {() => Object} [getDryRunState] - Dry-run executor only
 * @property {() => void} [resetDryRunState] - Dry-run executor only
 * @property {() => import('./engine/dry-run-state').DryRunExecutorState} [exportState] - Dry-run executor only
 * @property {(state: Partial<import('./engine/dry-run-state').DryRunExecutorState>) => void} [importState] - Dry-run executor only
 * @property {(orderId: string) => boolean} [isBodyTpOrder] - Not contract-required: called by regime-placement-reconciler, not regime-engine
 * @property {{getBodyByTpOrderId: (tpOrderId: string) => Object|null}} [_test] - Test-only observability (issue #1611); no production caller
 */

/**
 * @typedef {Object} ReconciliationFill
 * @property {string} tradeId
 * @property {string} orderId
 * @property {'buy'|'sell'} side
 * @property {number} price
 * @property {number} size - Base-asset quantity
 * @property {number} quoteAmount
 * @property {number} fee - Quote units, or a signed base-asset cashflow
 *   (charge negative) when `feeCurrency` is the base asset
 * @property {number} [rebate]
 * @property {string} feeCurrency
 * @property {number} timestamp - Milliseconds since epoch
 * @property {'MAKER'|'TAKER'|string} liquidityIndicator
 */

/**
 * Exchange fills the ledger never recorded, from the periodic ledger drift
 * sweep (engine status `fillDrift`). The top-level totals cover every
 * unaccounted order on the account's history for this product (Manual Trades
 * dismissals excluded); `own` is the subset the sweep proved this fund placed.
 * @typedef {Object} FillDriftOwn
 * @property {number} fills - Unrecorded fills across the fund's own orders
 * @property {number} orders - The fund's own orders with unrecorded fills
 * @property {number} netAsset - Net base asset (buys minus sells)
 * @property {number} usd - Net quote amount (buys minus sells)
 * @property {string[]} orderIds - Up to 20 order ids
 *
 * @typedef {Object} FillDrift
 * @property {number} checkedAt - Milliseconds since epoch
 * @property {string} since - ISO start of the history the sweep read
 * @property {number} fills
 * @property {number} orders
 * @property {number} netAsset
 * @property {number} usd
 * @property {string[]} orderIds - Up to 20 order ids
 * @property {FillDriftOwn} own
 * @property {number} unknownOrders - Orders whose ownership could not be determined this sweep (retried next sweep)
 */

/**
 * Persisted incremental ledger-drift sweep cursor (stored on positionState in
 * regime-state.json so restarts resume incrementally instead of rescanning full
 * history).
 * @typedef {Object} FillDriftSweepState
 * @property {number|null} engineStartMs - Anchor engineStartTime (ms) covered by this cursor; missing or changed forces a full sweep
 * @property {number|null} watermarkMs - Covered-through ms timestamp of the last complete sweep
 * @property {number|null} lastFullSweepAt - Ms timestamp of the last full-history backstop sweep from engineStartTime
 * @property {number|null} oldestUnresolvedOwnMs - Earliest fill timestamp (ms) among active own/unknown unaccounted orders; null when none
 */

/**
 * Progress of a long reconciliation scan (issue #966). Informational only —
 * a progress report never carries fills and never implies completeness.
 * @typedef {Object} ReconciliationScanProgress
 * @property {number} pages - Exchange requests made so far
 * @property {number} fills - Distinct trades accumulated so far
 * @property {number} fraction - Share of the fixed [startMs, endMs] range walked, 0..1
 * @property {number} cursorMs - Lower edge of the walked range (the walk goes newest → oldest)
 * @property {number} startMs - Fixed lower bound of the scan
 * @property {number} endMs - Fixed upper bound of the scan
 * @property {boolean} done - True once the whole range has been walked
 */

/**
 * Optional controls for `getReconciliationFills`. Adapters whose history read
 * is short may ignore them.
 * @typedef {Object} ReconciliationScanOptions
 * @property {AbortSignal} [signal] - Cancels the scan between requests (rejects; never returns a partial result)
 * @property {(progress: ReconciliationScanProgress) => void} [onProgress] - Progress callback
 * @property {number} [maxPages] - Page budget before the scan is reported incomplete (Coinbase; default 10000)
 * @property {number} [stepPages] - Page budget per bounded scan step (Crypto.com)
 * @property {number} [maxConsecutiveFailures] - Transient page failures retried in place before rejecting (Crypto.com)
 */

/**
 * Resumable Crypto.com `private/get-trades` traversal state over a fixed
 * nanosecond range. The cursor only advances past a window once that
 * window's below-cap response has been accepted.
 * @typedef {Object} CryptocomTradeScan
 * @property {string} [instrument] - instrument_name filter
 * @property {bigint} startNs - Fixed lower bound
 * @property {bigint} endNs - Fixed upper bound
 * @property {bigint} cursor - Upper edge of the next window to request
 * @property {bigint|null} span - Current (possibly halved) window span; null starts a fresh daily window
 * @property {Set<string>} seen - trade_ids already accumulated
 * @property {any[]} rawFills - Accumulated raw trade rows
 * @property {number} pages - Requests completed
 * @property {boolean} done - Whole range walked
 */

/**
 * Status of an engine-owned Manual Trades unaccounted-fills scan job.
 * @typedef {Object} UnaccountedFillsJobStatus
 * @property {Object[]} [unaccountedOrders] - Unaccounted exchange orders in a completed scan
 * @property {boolean} success - False for a failed, cancelled or unknown job
 * @property {string} [jobId]
 * @property {'running'|'complete'|'failed'|'cancelled'} [status]
 * @property {boolean} [pending] - True while the scan is still running
 * @property {ReconciliationScanProgress|null} [progress]
 * @property {string} [error]
 */

// Export empty object to make this a module
module.exports = {};
