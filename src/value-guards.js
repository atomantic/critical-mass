/**
 * Value Guards
 *
 * Dependency-free type-guard and rounding helpers. Kept out of shared-utils
 * because that module pulls in the state stores/logger, which transitively
 * require config modules that would then form a require cycle.
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
const isPlainObject = (value) => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * True only for number-typed finite values (no string coercion).
 * @param {unknown} value
 * @returns {value is number}
 */
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Round to 2 decimal places.
 * @param {number} n
 */
const round2 = (n) => Math.round(n * 100) / 100;

module.exports = { isPlainObject, isFiniteNumber, round2 };
