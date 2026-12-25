// @ts-check
/**
 * Shared client-side form validation helpers aligned with `shared/settings-sections.mjs`
 * and `shared/regime-fields.mjs` schema rules.
 */

const STRICT_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

/**
 * Parse a string or number strictly into a finite number, or null if empty/invalid.
 * Rejects empty strings, whitespace, NaN, Infinity, and trailing non-numeric text.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseStrictNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || !STRICT_NUMBER.test(trimmed)) return null
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : null
}

/**
 * Format a numeric bound for operator-facing inline error messages.
 * @param {number} value
 * @returns {string}
 */
export function formatNumberBound(value) {
  if (!Number.isFinite(value)) return String(value)
  return value.toLocaleString('en-US', { maximumFractionDigits: 10 })
}

/**
 * Format a millisecond bound into a concise human-readable duration (s / min / h).
 * @param {number} ms
 * @returns {string}
 */
export function formatDurationBound(ms) {
  if (!Number.isFinite(ms)) return String(ms)
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${formatNumberBound(ms / 3_600_000)} h`
  if (ms >= 60_000 && ms % 60_000 === 0) return `${formatNumberBound(ms / 60_000)} min`
  if (ms >= 1000 && ms % 1000 === 0) return `${formatNumberBound(ms / 1000)} s`
  return `${formatNumberBound(ms)} ms`
}

/**
 * @typedef {{
 *   type?: string,
 *   min?: number,
 *   max?: number,
 *   integer?: boolean,
 *   exclusiveMin?: boolean,
 *   allowZero?: boolean,
 *   required?: boolean,
 *   formatValue?: (value: number) => string,
 *   noun?: string,
 * }} NumericValidationRule
 */

/**
 * Build a clear, concise inline validation message describing a numeric rule.
 * @param {NumericValidationRule} rule
 * @returns {string}
 */
export function describeNumberRule(rule = {}) {
  const format = rule.formatValue ?? formatNumberBound
  const noun = rule.noun ?? (rule.integer ? 'whole number' : 'number')
  const hasMin = rule.min !== undefined && Number.isFinite(rule.min)
  const hasMax = rule.max !== undefined && Number.isFinite(rule.max) && rule.max < Number.MAX_VALUE
  const zeroPrefix = rule.allowZero && hasMin && (rule.exclusiveMin || rule.min > 0) ? '0 or ' : ''

  if (hasMin && hasMax) {
    if (rule.exclusiveMin) {
      return `Enter ${zeroPrefix}a ${noun} greater than ${format(rule.min)} and at most ${format(rule.max)}.`
    }
    return `Enter ${zeroPrefix}a ${noun} from ${format(rule.min)} to ${format(rule.max)}.`
  }
  if (hasMin) {
    if (rule.exclusiveMin) {
      return `Enter ${zeroPrefix}a ${noun} greater than ${format(rule.min)}.`
    }
    return `Enter ${zeroPrefix}a ${noun} of at least ${format(rule.min)}.`
  }
  if (hasMax) {
    return `Enter a ${noun} of at most ${format(rule.max)}.`
  }
  return `Enter a valid ${noun}.`
}

/**
 * Validate a numeric input value against a schema rule.
 * Returns an inline error message string, or null when valid.
 * @param {unknown} value
 * @param {NumericValidationRule} [rule]
 * @returns {string | null}
 */
export function validateNumericField(value, rule = {}) {
  const required = rule.required !== false
  const empty = value === '' || value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
  if (empty) {
    return required ? describeNumberRule(rule) : null
  }
  const num = parseStrictNumber(value)
  if (num === null) return describeNumberRule(rule)
  if (rule.integer && !Number.isInteger(num)) return describeNumberRule(rule)

  const hasMin = rule.min !== undefined && Number.isFinite(rule.min)
  const hasMax = rule.max !== undefined && Number.isFinite(rule.max) && rule.max < Number.MAX_VALUE
  const belowMin = hasMin && (rule.exclusiveMin ? num <= rule.min : num < rule.min)
  if (belowMin && !(rule.allowZero && num === 0)) return describeNumberRule(rule)
  if (hasMax && num > rule.max) return describeNumberRule(rule)
  return null
}

/**
 * Validate a date-time input value (ISO 8601 or datetime-local string).
 * Returns an inline error message string, or null when valid.
 * @param {unknown} value
 * @param {{ required?: boolean }} [options]
 * @returns {string | null}
 */
export function validateDateTimeField(value, { required = false } = {}) {
  const empty = value === '' || value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
  if (empty) {
    return required ? 'Enter a valid date and time.' : null
  }
  const ms = typeof value === 'number' ? value : new Date(String(value)).getTime()
  return Number.isFinite(ms) ? null : 'Enter a valid date and time.'
}

/**
 * Validate a map of field values against a map of validation rules.
 * Each rule may be a NumericValidationRule, a `{ type: 'datetime', required?: boolean }` rule,
 * or a custom validator function `(value, values) => string | null`.
 * Returns a per-field error map containing only keys with errors.
 * @param {Record<string, unknown>} values
 * @param {Record<string, NumericValidationRule | { type: 'datetime', required?: boolean } | ((value: unknown, values: Record<string, unknown>) => string | null)>} rules
 * @returns {Record<string, string>}
 */
export function validateFields(values, rules) {
  /** @type {Record<string, string>} */
  const errors = {}
  for (const [key, rule] of Object.entries(rules)) {
    const value = values?.[key]
    let error
    if (typeof rule === 'function') {
      error = rule(value, values)
    } else if (rule?.type === 'datetime') {
      error = validateDateTimeField(value, rule)
    } else {
      error = validateNumericField(value, rule)
    }
    if (error) errors[key] = error
  }
  return errors
}
