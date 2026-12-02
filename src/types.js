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

/**
 * @typedef {Object} IntervalDefinition
 * @property {number} ms - Interval duration in milliseconds
 * @property {string} label - Human-readable label
 * @property {number} granularity - Candle granularity in seconds
 * @property {number} aggregateFactor - Factor for aggregating smaller candles
 */

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * @typedef {'never' | 'daily' | 'weekly'} ConsolidateIntervalType
 */

/**
 * @typedef {'bullish' | 'bearish' | 'neutral'} TrendBias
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
 * @typedef {Object} GlobalConfig
 * @property {number} schedulerInterval - Scheduler interval in milliseconds
 * @property {boolean} [simpleDcaEnabled] - Whether simple DCA strategies (fixed/fibonacci) are enabled (default: false)
 */

/**
 * @typedef {Object} MultiExchangeConfig
 * @property {Object<string, ExchangeConfig>} exchanges - Exchange configurations by name
 * @property {GlobalConfig} global - Global configuration settings
 */

/**
 * @typedef {Object} ValidationResult
 * @property {boolean} valid - Whether the configuration is valid
 * @property {string[]} errors - List of validation errors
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

/** @typedef {{buyOrderIds: string[]} | {fibonacciCycle: true}} DcaSellCoverage */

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

/**
 * @typedef {Object} AllocationInfo
 * @property {number} remaining - Remaining allocation
 * @property {number} intervalAmount - Amount per interval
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
 * @typedef {Object} ProductDetails
 * @property {string} baseIncrement - Minimum base currency increment
 * @property {string} quoteIncrement - Minimum quote currency increment
 * @property {string} baseMinSize - Minimum order size in base currency
 * @property {string} quoteMinSize - Minimum order size in quote currency
 * @property {number} price - Current price
 */

// ============================================================================
// Order Types
// ============================================================================

/** @typedef {import('./order-status').ExchangeOrderStatus} ExchangeOrderStatus */

/**
 * @typedef {Object} MarketBuyResult
 * @property {ExchangeOrderStatus} status - Status reported at placement
 * @property {string} orderId - Order ID from exchange
 * @property {string} clientOrderId - Client-generated order ID
 * @property {boolean} success - Whether order was placed successfully
 * @property {string} [errorMessage] - Error message if order failed
 * @property {number} [filledSize] - Base-currency amount actually executed (e.g. a partially-filled IOC)
 * @property {number} [filledPrice] - Average execution price of the fill
 */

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
 * @property {number} totalFees - Total fees for order
 * @property {string} createdTime - ISO timestamp when order was created
 * @property {string|null} [clientOrderId] - Client order id the order was placed with
 *   (Coinbase/Gemini `client_order_id`, Crypto.com `client_oid`); null when absent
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
 * @property {number} filledSize - Amount filled
 * @property {string} createdTime - ISO timestamp
 * @property {string|null} [clientOrderId] - Client order id the order was placed with
 *   (Coinbase/Gemini `client_order_id`, Crypto.com `client_oid`); null when absent.
 *   Regime-engine orders carry a fund-scoped id (src/engine-client-order-id.js).
 */

/**
 * @typedef {Object} CancelResult
 * @property {boolean} success - Whether cancellation was successful
 * @property {string} [errorMessage]
 */

// ============================================================================
// Fill Types
// ============================================================================

/**
 * @typedef {Object} OrderFill
 * @property {string} tradeId - Trade ID
 * @property {string} orderId - Order ID
 * @property {string} productId - Product ID
 * @property {string} side - Trade side
 * @property {number} price - Fill price
 * @property {number} size - Fill size in base currency
 * @property {number} sizeInQuote - Fill size in quote currency
 * @property {number} commission - Commission charged
 * @property {number} totalCommission - Total commission
 * @property {number} rebate - Rebate received
 * @property {number} netFee - Net fee (commission - rebate)
 * @property {string} tradeTime - ISO timestamp of trade
 * @property {string} liquidityIndicator - MAKER or TAKER
 */

/**
 * @typedef {Object} FillSummary
 * @property {number} totalSize - Total size filled
 * @property {number} totalValue - Total value filled
 * @property {number} totalFees - Total fees paid
 * @property {number} totalRebates - Total rebates received
 * @property {number} netFees - Net fees (totalFees - totalRebates)
 * @property {number} fillCount - Number of fills
 * @property {number} averagePrice - Average fill price
 * @property {OrderFill[]} fills - Individual fills
 */

// ============================================================================
// Buy/Sell Result Types
// ============================================================================

/**
 * @typedef {Object} BuyResult
 * @property {string} orderId - Order ID
 * @property {number} price - Average fill price
 * @property {number} assetAmount - Amount of BTC purchased
 * @property {number} usdcAmount - Amount of USDC spent
 * @property {number} fees - Fees paid
 * @property {number} rebates - Rebates received
 * @property {number} netFees - Net fees
 * @property {number} actualCost - Actual cost including fees
 * @property {string} status - Order status
 * @property {OrderFill[]} fills - Individual fills
 */

/**
 * @typedef {Object} SellOrder
 * @property {string} orderId - Order ID
 * @property {string} clientOrderId - Client order ID
 * @property {boolean} success - Whether order was placed successfully
 * @property {string} [errorMessage] - Error message if failed
 * @property {number} baseSize - Amount of BTC to sell
 * @property {number} limitPrice - Limit price for sell
 */

/**
 * @typedef {Object} FilledSellOrder
 * @property {string} orderId - Order ID
 * @property {boolean} [cancelled] - The sell left the book CANCELLED/EXPIRED/FAILED; filledSize is only what it executed (issue #1887)
 * @property {string} [status] - Exchange status of a cancelled sell
 * @property {number} filledSize - Amount filled
 * @property {number} fillValue - Value of fill
 * @property {number} averageFilledPrice - Average price
 * @property {number} fees - Fees paid
 * @property {number} rebates - Rebates received
 * @property {number} netFees - Net fees
 * @property {number} netProceeds - Net proceeds after fees
 * @property {TrackedOrder} originalOrder - Original tracked order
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
// Cycle Result Types
// ============================================================================

/**
 * @typedef {Object} CycleResult
 * @property {string} status - Result status
 * @property {string} exchange - Exchange name
 * @property {boolean} [dryRun] - Whether this was a dry run
 * @property {IntervalType} [intervalType] - Interval type
 * @property {BuyResult} [buyResult] - Buy result if successful
 * @property {SellOrder} [sellOrder] - Sell order if successful
 * @property {number} [holdbackAsset] - BTC held back
 * @property {Object} [state] - State summary
 * @property {number} [currentPrice] - Current price if price check
 * @property {number} [maxBuyPrice] - Max buy price if price too high
 * @property {string} [lastRunId] - Last run ID if already ran
 * @property {string} [error] - Error message (e.g. sell placement failure)
 */

/**
 * @typedef {Object} StatusResult
 * @property {string} exchange - Exchange name
 * @property {number} currentPrice - Current price
 * @property {Object} config - Config summary
 * @property {Object} state - State summary
 * @property {number} recentFills - Number of recent fills
 */

// ============================================================================
// Fibonacci Strategy Types
// ============================================================================

/**
 * @typedef {Object} FibonacciFillDetails
 * @property {string} orderId - Order ID
 * @property {number} filledSize - Amount of BTC filled
 * @property {number} fillValue - Value of fill in quote currency
 * @property {number} averageFilledPrice - Average fill price
 * @property {number} fees - Fees paid
 * @property {number} rebates - Rebates received
 * @property {number} netFees - Net fees
 * @property {number} netProceeds - Net proceeds after fees
 * @property {number} realizedProfit - Profit from cycle
 * @property {number} cyclePosition - Final Fibonacci position of cycle
 * @property {number} cycleBuys - Number of buys in cycle
 */

/**
 * @typedef {Object} FibonacciCycleInfo
 * @property {number} position - Current Fibonacci sequence position
 * @property {number} cumulativeCost - Total cost basis
 * @property {number} cumulativeAsset - Total BTC accumulated
 * @property {number} avgCostBasis - Weighted average cost basis per BTC
 * @property {string|null} activeSellOrderId - Active sell order ID
 * @property {number|null} cycleStartTime - When cycle started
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
 * @typedef {'ACTIVE' | 'SAFE' | 'PAUSED' | 'AUTH_DENIED'} HealthMode
 * System health states:
 * - ACTIVE: Normal operation, entries allowed
 * - SAFE: Degraded conditions, entries blocked, TP orders maintained
 * - PAUSED: Manually paused by operator
 * - AUTH_DENIED: Exchange rejected the API key (e.g. IP not allowlisted);
 *   entries blocked, no auto-recovery timer — clears when an authenticated
 *   call succeeds again or the operator resumes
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
 * @property {number} volBaseline - EMA baseline of realized volatility
 * @property {number} vwap - Volume-weighted average price
 * @property {number} vwapDistance - Distance from VWAP in ATR units
 * @property {number} recentSwing - Recent price swing range
 * @property {number} tradeImbalance - Buy/sell imbalance (-1 to +1)
 * @property {{magnitude: number, direction: 'up' | 'down' | 'neutral'}} momentum - Price momentum indicator
 * @property {Array<{price: number, size: number, side: string, timestamp: number}>} trades - Internal recent trades; non-enumerable and omitted from status snapshots
 * @property {number} lastUpdate - Timestamp of last market data update
 * @property {number} [ath] - All-time high price (for ladder mode)
 * @property {number} [athDistance] - Current distance from ATH (negative when below)
 * @property {number} [athLastUpdate] - Timestamp of last ATH fetch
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
 * @property {string|null} [activeCycleId] - Durable operator-selected cycle boundary
 * @property {number|null} [activeCycleStartedAt] - When activeCycleId began (ms); live-cycle fill-attribution boundary (#705)
 * @property {string|null} [pendingCycleResetFor] - Body TP sell whose cycle-closing reset has not completed yet (#766)
 * @property {number} lastEntryPrice - Price of last entry
 * @property {number} lastEntryTime - Timestamp of last entry
 * @property {number} anchorPrice - Price anchor for volatility clock
 * @property {string|null} activeTpOrderId - Active take-profit order ID
 * @property {number} lastTpPrice - Last take-profit price placed
 * @property {number} cyclesCompleted - Number of completed inventory cycles
 * @property {number} unrealizedPnL - Current unrealized P&L
 * @property {number} realizedPnL - Cumulative realized P&L in USD
 * @property {number} realizedAssetPnL - Cumulative realized P&L in BTC (holdback reserves)
 * @property {number} assetOnOrder - BTC currently in open sell orders
 * @property {number} maxDrawdownSeen - Maximum drawdown observed
 * @property {{peakEquity: number|null, maxDrawdownSeen: number, isDrawdownPaused: boolean, drawdownPausedAt: number|null, capitalBase: number|null, equityDepleted: boolean}|null} [drawdownGuard] - Persisted drawdown-guard tracker (risk-manager getPersistedState; fund-equity unit)
 * @property {boolean} scalingDisabled - Whether scaling is temporarily disabled
 * @property {string|null} scalingDisabledReason - Reason scaling is disabled
 * @property {MacroRegimeState|null} [macroRegime] - Macro regime state for persistence
 * @property {Array<{orderId: string, price: number, assetQty: number, sizeUsdc: number, placedAt: number, staleMs?: number, knownFilledSize?: number}>} [pendingEntryOrders] - Pending entry orders persisted for recovery
 * @property {CelestialBody[]} [celestialBodies_legacy] - (removed, use celestialBodies)
 * @property {CelestialBody[]} [celestialBodies] - Active celestial bodies (replaces core+satellites)
 * @property {CelestialState} [celestialState] - Aggregate celestial tracking
 * @property {boolean} [ladderActive] - Whether ladder mode is active
 * @property {number|null} [ladderPlacedAt] - Timestamp when ladder was placed
 * @property {number|null} [engineStartTime] - Timestamp of the first engine start with capital
 * @property {number} [initialCapital]
 * @property {number} [originalCapital] - Legacy capital before explicit deposits were tracked
 * @property {number} [depositedCapital] - Operator deposits, excluding profits
 * @property {number} [heldAssetCostBasis] - Cost basis of held open buys
 * @property {string[]} [announcedCaps]
 * @property {number} [lastHourlySummaryEventAt]
 * @property {string[]} [appliedSellCorrections]
 * @property {{orders: Record<string, import('./orphan-gate').GateEntry>}} [orphanGate] - Persisted orphan orders held for reconciliation
 * @property {string[]} [_cancelOnStartup] - Stale exchange order IDs awaiting cancellation on startup
 * @property {number} [_saveVersion] - Version acknowledged after a committed state write
 * @property {'active'|'draining'|'closed'} [lifecycle]
 * @property {number|null} [lifecycleChangedAt]
 * @property {string|null} [lifecycleReason]
 * @property {number|null} [lifecycleClosedCycle]
 * @property {number} [ladderLowerBound] - Current ladder lower bound price
 * @property {Array<{orderId: string, price: number, sizeUsdc: number, ladderIndex: number, assetQty?: number, placedAt?: number, knownFilledSize?: number}>} [pendingLadderOrders] - Pending ladder orders
 */

/**
 * @typedef {Object} HealthState
 * @property {HealthMode} mode - Current health mode
 * @property {number} since - Timestamp when current mode started
 * @property {string|null} reason - Reason for current mode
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
 * @property {boolean} depthPaused - Paused due to thin depth
 * @property {number} depthPausedUntil - Resume timestamp for depth pause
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
 * @property {number} [bodyCostBasis] - Sell only: prorated body cost basis attributed to this sell
 * @property {number} [bodyAvgPrice] - Sell only: bodyCostBasis / bodyBtcQty
 * @property {number} [bodyBtcQty] - Sell only: body asset quantity the cost basis covers
 * @property {number} [bodyHoldbackAsset] - Sell only: zero-cost asset reserve retained from the body (Σ per sell = realizedAssetPnL)
 * @property {number} [bodyReservesSoldAsset] - Sell only: excess a stale TP sold out of reserves, subtracted from realizedAssetPnL (#770)
 * @property {number} [bodyPnl] - Sell only: sell proceeds minus prorated cost; summed once per orderId into realizedPnL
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
 * @property {'entry' | 'ladder_entry' | 'take_profit' | 'body_tp'} type - Order type
 * @property {number} price - Order price
 * @property {number} size - Order size
 * @property {number} sizeUsdc - Order size in USDC (for entries)
 * @property {number} placedAt - Timestamp when placed
 * @property {number|null} [staleMs] - Per-order adaptive stale timeout for entries (null = regime-adjusted global timeout)
 * @property {boolean} [recoveredFromExchange] - Whether recovered on startup
 */

// SatelliteTpOrder typedef removed — use CelestialBody instead

/**
 * @typedef {Object} CelestialTier
 * @property {string} name - Tier name (satellite, asteroid, moon, planet, sun, hypergiant, nebula, galaxy, black_hole)
 * @property {string} emoji - Display emoji
 * @property {number} minMass - Minimum mass multiplier (× baseSizeUsdc)
 * @property {number} maxMass - Maximum mass multiplier
 * @property {number} tpMult - TP percentage multiplier
 * @property {number} tpMaxScale - Multiplied against tpMaxPercent for wider ceiling
 * @property {number} proximity - TP price proximity % for within-tier consolidation
 * @property {number} holdbackScale - Multiplied against holdbackRatio
 */

/**
 * @typedef {Object} CelestialBody
 * @property {string} id - Unique body ID (persists through promotions)
 * @property {string} tier - Tier name (satellite|asteroid|moon|planet|sun|hypergiant|nebula|galaxy|black_hole)
 * @property {number} assetQty - Total BTC
 * @property {number} costBasis - Total cost basis including fees ($)
 * @property {number} avgPrice - costBasis / assetQty
 * @property {string|null} tpOrderId - Exchange sell order ID
 * @property {number} tpPrice - Current TP price
 * @property {number} assetOnOrder - BTC in sell order (after holdback)
 * @property {number} createdAt - First creation timestamp
 * @property {number} lastMergedAt - Last merge/promotion timestamp
 * @property {string[]} sourceOrderIds - All constituent buy order IDs
 * @property {number} mergeCount - Number of merges undergone
 * @property {import('./celestial-hierarchy').CelestialBody['buyOrders']} [buyOrders]
 * @property {number} [manualTpPct]
 * @property {number} [_overrideTpPct]
 * @property {number} [_maxTpPct]
 * @property {boolean} [needsTpReprice]
 * @property {number} [consumedCostFraction]
 * @property {import('./regime-engine-context').TpCancelExecution & {orderId: string}} [pendingTpCancelExecution]
 */

/**
 * @typedef {Object} CelestialState
 * @property {number} bodiesCompleted - Total body TP fills (all time)
 * @property {number} bodiesRealizedPnL - Cumulative USD P&L
 * @property {number} bodiesRealizedAssetPnL - Cumulative BTC holdback reserves
 * @property {number} stateVersion - Schema version
 */

/**
 * @typedef {{valid: true, value: Partial<RegimeStrategyConfig>, errors: string[]} | {valid: false, value?: never, errors: string[]}} RegimeValidationResult
 */

/**
 * @typedef {import('../shared/regime-fields.mjs').RegimeStrategyConfig & {feeRate?: number, insufficientFundsCooldownMs?: number}} RegimeStrategyConfig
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
 * @typedef {Object} EntryCheckResult
 * @property {boolean} allowed - Whether entry is allowed
 * @property {string|null} reason - Reason if not allowed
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
 * @typedef {'BUY' | 'SELL_ORDER' | 'SELL_FILLED' | 'CONSOLIDATE' | 'FIB_BUY' | 'FIB_SELL_ORDER' | 'FIB_SELL_FILLED'} TransactionType
 */

/**
 * @typedef {Object} TransactionDetails
 * @property {number} price - Transaction price
 * @property {number} assetAmount - BTC amount (negative for sells)
 * @property {number} usdcAmount - USDC amount (negative for buys)
 * @property {number} [fees] - Transaction fees
 * @property {number} [rebates] - Transaction rebates
 * @property {number} [netFees] - Net fees
 * @property {string} [orderId] - Order ID
 */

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
 * @typedef {Object} ExchangeAdapter
 * @property {string} [name] - Exchange name
 * @property {() => boolean} [hasValidKeys] - Check if keys are valid
 * @property {() => ApiCredentials} loadCredentials - Load API credentials
 * @property {(currency: string) => Promise<AccountBalance>} getAccountBalance - Get account balance
 * @property {(productId: string) => Promise<number>} getCurrentPrice - Get current price
 * @property {(productId: string) => Promise<{bid: number, ask: number}>} [getBidAsk] - Get current bid/ask
 * @property {(productId: string) => Promise<ProductDetails>} getProductDetails - Get product details
 * @property {(productId: string, quoteAmount: number, options?: {clientOrderId?: string}) => Promise<MarketBuyResult>} placeMarketBuy - Place market buy
 * @property {(productId: string, baseAmount: number, price: number, options?: {postOnly?: boolean, clientOrderId?: string}) => Promise<LimitBuyResult>} [placeLimitBuy] - Place limit buy
 * @property {(productId: string, baseAmount: number, price: number, options?: {postOnly?: boolean, clientOrderId?: string}) => Promise<LimitSellResult>} placeLimitSell - Place limit sell
 * @property {(orderId: string) => Promise<OrderDetails>} getOrder - Get order details
 * @property {(clientOrderId: string, productId?: string|null, options?: {placedAt?: number}) => Promise<OrderDetails|null>} [findOrderByClientOrderId] - Resolve an ambiguous placement by the client order id we sent (placedAt: dispatch time in ms, lets history-scanning adapters bound the search); null only when the exchange positively has no such order
 * @property {(productId: string) => Promise<OpenOrder[] & {incomplete?: boolean}>} getOpenOrders - Get open orders
 * @property {(orderId: string) => Promise<CancelResult>} cancelOrder - Cancel an order
 * @property {(orderId: string) => Promise<OrderFill[]>} getOrderFills - Get order fills
 * @property {{fillReconciliation: boolean}} [capabilities] - Optional exchange feature metadata
 * @property {(productId: string|undefined, startTimestampMs: number, options?: ReconciliationScanOptions) => Promise<ReconciliationFill[]>} getReconciliationFills - Get normalized historical fills for ledger reconciliation; resolves only with the complete requested range. The array may carry non-enumerable `incomplete` (the history may be truncated) and `coveredThrough` (optional ms upper bound of the requested scan range, independent of fill indexing)
 * @property {(orderId: string) => Promise<FillSummary>} [getOrderFillSummary] - Get fill summary
 * @property {(productId: string, start: number, end: number, granularity: string) => Promise<Candle[]>} getCandles - Get candles
 */

/**
 * @typedef {Object} OrderExecutor
 * @property {{liveReconciliation: boolean}} [capabilities] - Executor feature metadata
 * @property {(sizeUsdc: number, currentBid: number, currentAsk: number, retryCount?: number, effectiveOffsetBps?: number|null, staleMs?: number|null, admission?: {isAdmitted?: () => boolean}) => Promise<{success: boolean, notAdmitted?: boolean, pending?: boolean, intentId?: string|null, orderId?: string, price?: number, assetQty?: number, errorMessage?: string}>} placeEntryBid
 * @property {(assetQty: number, tpPrice: number, options?: {forceUpdate?: boolean}) => Promise<{success: boolean, orderId?: string, price?: number, updated?: boolean, filledDuringCancel?: boolean, filledOrderId?: string, filledSize?: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number, errorMessage?: string}>} placeTakeProfitOrder
 * @property {(orderId: string) => Promise<{cancelled: boolean, filled: boolean, filledSize: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}>} [safeCancelOrder]
 * @property {() => Promise<boolean | ({cancelled: boolean, filled: boolean, filledOrderId?: string} & import('./regime-engine-context').TpCancelExecution)>} cancelTpOrder
 * @property {() => Promise<number>} cancelAllEntries
 * @property {(orderId: string, size?: number) => void} handleOrderFill
 * @property {(orderId: string) => void} handleOrderCancel
 * @property {() => {entries: number, ladderEntries: number, takeProfits: number, bodies: number, total: number}} getPendingCounts
 * @property {() => Map<string, any>} getPendingEntries
 * @property {(orderId: string, orderData: any) => void} restorePendingOrder
 * @property {(orderId: string, type?: string) => void} markSettled
 * @property {(orderId: string) => boolean} isTrackedTpOrder - true when orderId is/was this executor's legacy core take_profit (issue #672)
 * @property {(orderId: string) => number|null} getOrderPlacedAt
 * @property {(assetQty: number, tpPrice: number, bodyId: string, avgBuyPrice?: number, options?: {onAccepted?: ((placement: {orderId: string, clientOrderId?: string|null}) => void|Promise<void>)|null}) => Promise<{success: boolean, orderId?: string, errorMessage?: string}>} placeBodyTpOrder
 * @property {(bodyId: string, tpOrderId: string) => Promise<{cancelled: boolean, filled: boolean} & import('./regime-engine-context').TpCancelExecution>} cancelBodyTpOrder
 * @property {(bodyId: string, tpOrderId: string, assetQty: number, tpPrice: number, placedAt?: number) => void} restoreBodyTpOrder
 * @property {(tpOrderId: string) => void} removeBodyTracking
 * @property {(levels: Array<{index: number, price: number, assetQty: number, sizeUsdc: number}>, admission?: {isAdmitted?: () => boolean}) => Promise<{orders: Array<any>, failedCount: number, notAdmitted?: boolean, pending?: boolean, errorMessage?: string}>} placeLadderOrders
 * @property {() => Promise<{cancelled: number, remainingTracked: number, partialFills?: number, partialFillOrderIds?: string[], partialFillsCost?: number, partialFillReservations?: Array<{orderId: string, filledSize: number, unitCost: number}>, unbookedFills?: Array<{orderId: string, filledSize: number, unitCost: number, cost: number}>}>} cancelAllLadderOrders
 * @property {() => Array<{orderId: string, price: number, size: number, sizeUsdc: number, ladderIndex: number, placedAt: number}>} getPendingLadderOrders
 * @property {(orderId: string) => boolean} isLadderOrder
 * @property {(increment: number) => void} setPriceIncrement
 * @property {() => void} clearTimers
 * @property {() => Promise<{filled: number, cancelled: number, polled: number}>} [checkPendingOrderFills]
 * @property {(multiplier: number) => void} [setStaleTimeoutMultiplier]
 * @property {() => Array<any>} [getPendingOrdersList]
 * @property {() => number} [getEffectiveStaleMs]
 * @property {(found: {orderId: string, price?: number, size?: number}, intent: {action?: string, price?: number, size?: number, sizeUsdc?: number, staleMs?: number, bodyId?: string, ladderIndex?: number, createdAt?: number}) => {tracked: boolean, message: string}} [adoptPlacement]
 * @property {true} [isDryRun] - Dry-run executor only
 * @property {(currentPrice: number) => void} [checkTpFills] - Dry-run executor only
 * @property {(currentPrice: number) => void} [checkEntryFills] - Dry-run executor only
 * @property {(reason: string, regime: string, price: number, details: Object) => void} [logEntryBlocked] - Dry-run executor only
 * @property {(limit?: number) => import('./dry-run-executor').DecisionLogEntry[]} [getDecisionLog] - Dry-run executor only
 * @property {() => import('./dry-run-executor').SimulatedOrder[]} [getFilledOrders] - Dry-run executor only
 * @property {() => Object} [getSimulatedPnL] - Dry-run executor only
 * @property {() => number} [getBtcOnOrder] - Dry-run executor only
 * @property {() => Object} [getDryRunState] - Dry-run executor only
 * @property {() => void} [resetDryRunState] - Dry-run executor only
 * @property {OrderExecutor['placeBodyTpOrder']} [placeSatelliteTpOrder] - Legacy dry-run alias
 * @property {OrderExecutor['cancelBodyTpOrder']} [cancelSatelliteTpOrder] - Legacy dry-run alias
 * @property {OrderExecutor['isBodyTpOrder']} [isSatelliteTpOrder] - Legacy dry-run alias
 * @property {OrderExecutor['restoreBodyTpOrder']} [restoreSatelliteTpOrder] - Legacy dry-run alias
 * @property {OrderExecutor['removeBodyTracking']} [removeSatelliteTracking] - Legacy dry-run alias
 * @property {() => import('./dry-run-state').DryRunExecutorState} [exportState] - Dry-run executor only
 * @property {(state: import('./dry-run-state').DryRunExecutorState) => void} [importState] - Dry-run executor only
 * @property {() => {cycles: {optimalTpPct: number}[]}} [getOptimalTpAnalytics] - Dry-run executor only
 * @property {(orderId: string) => boolean} [isBodyTpOrder] - Not contract-required: called by regime-placement-reconciler, not regime-engine
 * @property {{getActiveTpOrderId: () => string|null, getBodyByTpOrderId: (tpOrderId: string) => Object|null}} [_test] - Test-only observability (issue #1611); no production caller
 */

/**
 * @typedef {Object} ReconciliationFill
 * @property {string} tradeId
 * @property {string} orderId
 * @property {'buy'|'sell'} side
 * @property {number} price
 * @property {number} size - Base-asset quantity
 * @property {number} quoteAmount
 * @property {number} fee
 * @property {string} feeCurrency
 * @property {number} timestamp - Milliseconds since epoch
 * @property {'MAKER'|'TAKER'|string} liquidityIndicator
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
 * @property {boolean} success - False for a failed, cancelled or unknown job
 * @property {string} [jobId]
 * @property {'running'|'complete'|'failed'|'cancelled'} [status]
 * @property {boolean} [pending] - True while the scan is still running
 * @property {ReconciliationScanProgress|null} [progress]
 * @property {string} [error]
 */

// ============================================================================
// Consolidation Types
// ============================================================================

/**
 * @typedef {Object} ConsolidationResult
 * @property {boolean} success - Whether consolidation was successful
 * @property {string} [newOrderId] - New consolidated order ID
 * @property {number} [consolidatedPrice] - Weighted average sell price
 * @property {number} [consolidatedAsset] - Total BTC in consolidated order
 * @property {number} [consolidatedCount] - Number of orders consolidated
 * @property {string[]} [skippedOrderIds] - Order IDs skipped due to partial fills
 * @property {string[]} [cancelledOrderIds] - Order IDs confirmed cancelled (0% filled) and folded into the consolidated order
 * @property {string[]} [filledDuringCancelOrderIds] - Order IDs that filled in the gap between the eligibility check and the cancel; excluded from the consolidated total to avoid a double-sell (issue #150)
 * @property {{oldOrderId: string, newOrderId: string}[]} [restoredOrders] - Sells re-placed after a consolidated-place failure (naked-position recovery), mapping cancelled ID to new ID
 * @property {string[]} [failedRestoreOrderIds] - Cancelled order IDs that were DEFINITIVELY rejected during recovery — safe to manually re-place
 * @property {string[]} [unresolvedRestoreOrderIds] - Cancelled order IDs whose restore (or the consolidated placement itself) had an ambiguous, unreconcilable outcome — may already be resting live; do NOT manually re-place until an operator reconciles the fund's placement intent (issue #676)
 * @property {boolean} [pending] - True when the consolidated placement's own outcome is unknown and unresolved (operator reconciliation required); distinct from a definitive `success:false` failure
 * @property {UnresolvedRestore[]} [unresolvedRestores] - Placement identity for each entry of `unresolvedRestoreOrderIds` (issue #2098)
 * @property {string} [error] - Error message if consolidation failed
 */

/**
 * @typedef {Object} UnresolvedRestore
 * @property {string} orderId - Cancelled order whose replacement is pending
 * @property {string|null} [intentId] - Intent of the sell dispatched for this order
 * @property {string|null} [clientOrderId] - Client order id that sell carried, if known
 * @property {string} [acceptedOrderId] - Exchange id of an accepted sell whose ownership could not be saved
 * @property {string} [blockedByIntentId] - Set instead when nothing was dispatched: another unresolved intent blocked the placement
 */

/**
 * @callback ConsolidatedHandoff
 * @param {{newOrderId: string, consolidatedPrice: number, consolidatedAsset: number, cancelledOrderIds: string[]}} accepted - Accepted consolidated sell
 * @returns {void|Promise<void>}
 */

/**
 * @callback RestoreHandoff
 * @param {{oldOrderId: string, newOrderId: string}} restored - Accepted replacement of one cancelled sell
 * @returns {void|Promise<void>}
 */

/**
 * @callback FibonacciSellHandoff
 * @param {{sellOrder: any, sellQuantity: number, holdbackAsset: number, prevFill: any}} accepted - Accepted cycle sell and the previous sell's executed portion to credit with it
 * @returns {void|Promise<void>}
 */

// Export empty object to make this a module
module.exports = {};
