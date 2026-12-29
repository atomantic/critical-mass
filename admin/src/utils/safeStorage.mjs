// @ts-check
/**
 * Guarded localStorage accessors for UI preferences that should fall back to
 * in-memory state when browser storage is blocked, unavailable, or full.
 */

/**
 * Read a string value from localStorage, returning `fallback` if unavailable or throwing.
 * @param {string} key
 * @param {string | null} [fallback=null]
 * @returns {string | null}
 */
export function readStorageItem(key, fallback = null) {
  try {
    const value = globalThis.localStorage?.getItem(key)
    return value === null || value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

/**
 * Write a string value to localStorage, returning false if storage is unavailable or throws.
 * @param {string} key
 * @param {string} value
 * @returns {boolean}
 */
export function writeStorageItem(key, value) {
  try {
    if (!globalThis.localStorage) return false
    globalThis.localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}
