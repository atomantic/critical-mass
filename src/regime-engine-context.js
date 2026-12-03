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
 * Collaborators shared across the regime engine's satellites. Accessors read
 * the current instance so startup and test swaps are visible to every caller.
 * @typedef {object} RegimeEngineCore
 * @property {string} exchange
 * @property {string} pair
 * @property {string} productId
 * @property {string} baseCurrency
 * @property {string} fundLabel
 * @property {boolean} isDryRun
 * @property {import('./types').RegimeStrategyConfig} config
 * @property {ReturnType<typeof import('./logger').createContextLogger>} logger
 * @property {import('./types').RegimePositionState} positionState
 * @property {ReturnType<typeof import('./fill-ledger').createFillLedger>} fillLedger
 * @property {ReturnType<typeof import('./position-sizer').createPositionSizer>} positionSizer
 * @property {ReturnType<typeof import('./engine-locks').createEngineLocks>} engineLocks
 * @property {ReturnType<typeof import('./orphan-gate').createOrphanGate>} orphanGate
 * @property {Map<string, MergeSnapshot>} pendingMergeTpOrders
 * @property {() => import('./types').ExchangeAdapter} getAdapter
 * @property {() => import('./types').OrderExecutor} getOrderExecutor
 * @property {() => number} getPriceIncrement
 * @property {<T>(label: string, subject: string, lookup: Promise<T>) => Promise<T|null>} lookupOrNull
 * @property {() => void} saveLiveState
 * @property {(body: CelestialBody) => Promise<boolean>} placeBodyTp
 * @property {(body: CelestialBody, context: string) => Promise<'cancelled'|'filled'|'unresolved'|'booked'|'booking_failed'>} cancelBodyTpForReplace
 */

module.exports = {};
