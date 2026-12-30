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

/**
 * Recursively freeze objects and arrays in place so shared read-only caches
 * cannot be mutated accidentally by callers.
 * @template T
 * @param {T} value
 * @returns {T}
 */
const deepFreeze = (value) => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') deepFreeze(child);
  }
  return value;
};

module.exports = { isPlainObject, isFiniteNumber, round2, deepFreeze };
