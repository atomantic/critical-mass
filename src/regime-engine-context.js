// @ts-check

/** @typedef {import('./types').CelestialBody} CelestialBody */
/** @typedef {ReturnType<typeof import('./regime-pure-helpers').snapshotBody>} MergeSnapshot */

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
