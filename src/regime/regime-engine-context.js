// @ts-check

/** @typedef {import('./celestial-hierarchy').CelestialBody} CelestialBody */
/** @typedef {ReturnType<typeof import('./regime-pure-helpers').snapshotBody>} MergeSnapshot */

/**
 * @typedef {object} RegimeFillData
 * @property {string} orderId
 * @property {string} side
 * @property {string} status
 * @property {number|string} [filledSize]
 * @property {number|string} [filledValue]
 * @property {number|string} [averageFilledPrice]
 * @property {number|string} [totalFees]
 * @property {number} [completionPercentage]
 * @property {boolean} [isPartialFill]
 * @property {number} [placedAt]
 * @property {string} [source]
 * @property {string} [clientOrderId] - Exchange-reported client order id, when the source carries one
 */

/** @typedef {(fill: RegimeFillData) => Promise<boolean|void>} HandleOrderFill */

/**
 * @typedef {{filledSize?: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}} TpCancelExecution
 */

/**
 * @callback BookTpCancelExecution
 * @param {CelestialBody} body
 * @param {string} orderId
 * @param {TpCancelExecution} execution
 * @param {string} context
 * @param {{nested?: boolean, merge?: boolean}} [opts]
 * @returns {Promise<'booked' | 'booking_failed'>}
 */

/**
 * @callback BookMergeTpCancelExecution
 * @param {CelestialBody} body
 * @param {MergeSnapshot} snapshot
 * @param {TpCancelExecution} execution
 * @param {string} context
 * @returns {Promise<'booked' | 'booking_failed'>}
 */

/**
 * Cohesive per-fund context shared across the regime engine and its satellites.
 * Holds fund identity, config, durable/runtime state, shared caches/dedup
 * stores, locks, and live runtime views so satellites do not take dozens of
 * per-field closure thunks. Live mutable fields (`isRunning`, `macroRegime`,
 * `productDetails`, `cycleResetGeneration`, `flashCancelSweep`,
 * `lastMetricsFetchFailed`) are read through `ctx.<field>` on demand rather
 * than destructured at factory creation time.
 * @typedef {object} FundContext
 * @property {string} exchange
 * @property {string} pair
 * @property {string} productId
 * @property {string} baseCurrency
 * @property {string} fundLabel
 * @property {boolean} isDryRun
 * @property {import('../types').RegimeStrategyConfig} config
 * @property {ReturnType<typeof import('../logger').createContextLogger>} logger
 * @property {import('../types').RegimePositionState} positionState
 * @property {import('../types').MarketState} marketState
 * @property {ReturnType<typeof import('../ledger/fill-ledger').createFillLedger>} fillLedger
 * @property {ReturnType<typeof import('./position-sizer').createPositionSizer>} positionSizer
 * @property {ReturnType<typeof import('../engine/engine-locks').createEngineLocks>} engineLocks
 * @property {ReturnType<typeof import('../storage/orphan-gate').createOrphanGate>} orphanGate
 * @property {Set<string>} tpPlacementInFlight
 * @property {Map<string, MergeSnapshot>} pendingMergeTpOrders
 * @property {Map<string, import('./regime-merge-tp-snapshots').CompletedMergeTp>} completedMergeTpOrders
 * @property {ReturnType<typeof import('../storage/ttl-store').createTtlStore>} recentlyProcessedFills
 * @property {ReturnType<typeof import('../storage/ttl-store').createTtlStore>} recentlyProcessedBuyFills
 * @property {ReturnType<typeof import('../storage/ttl-store').createTtlStore>} recentlyProcessedSellFills
 * @property {Map<string, number>} incompleteFillRetries
 * @property {boolean} isRunning
 * @property {ReturnType<typeof import('./macro-regime').createMacroRegime>|null} macroRegime
 * @property {import('../types').ProductIncrements|null} productDetails
 * @property {number} cycleResetGeneration
 * @property {Promise<void>|null} flashCancelSweep
 * @property {boolean} lastMetricsFetchFailed
 * @property {() => import('../types').ExchangeAdapter} getAdapter
 * @property {() => import('../types').OrderExecutor} getOrderExecutor
 * @property {() => number} getPriceIncrement
 * @property {() => number} getTakerFeeRate - Per-side fee rate a sell that crosses the book pays: configured, else the account's taker rate, else 10 bps
 * @property {() => number} getFeeRate - Per-side fee rate the fund prices with: configured, else the account's fee tier, else 10 bps
 * @property {<T>(label: string, subject: string, lookup: Promise<T>) => Promise<T|null>} lookupOrNull
 * @property {(source: string) => boolean} [saveLiveStateGuarded]
 * @property {() => void} saveLiveState
 * @property {(body: CelestialBody) => Promise<boolean>} placeBodyTp
 * @property {(body: CelestialBody, context: string) => Promise<'cancelled'|'filled'|'unresolved'|'booked'|'booking_failed'>} cancelBodyTpForReplace
 * @property {(bodyId: string) => void} clearDustWaitLog
 */

/** @typedef {FundContext} RegimeEngineCore */

module.exports = {};
