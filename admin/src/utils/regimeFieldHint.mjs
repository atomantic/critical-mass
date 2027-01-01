import { MAX_TIMER_DELAY_MS } from '../../../shared/regime-fields.mjs'
import { formatDurationBound } from './formValidation.mjs'

/**
 * Interpolate `{token}` placeholders in a regime field label or hint.
 * @param {string | undefined} text
 * @param {{ default?: unknown, min?: number, max?: number }} field
 * @param {{ baseCurrency?: string, quoteCurrency?: string }} [context]
 * @returns {string | undefined}
 */
export function interpolateRegimeFieldText(text, field, { baseCurrency, quoteCurrency } = {}) {
  if (typeof text !== 'string') return text
  /** @type {Record<string, unknown>} */
  const tokens = {
    baseCurrency,
    quoteCurrency,
    default: field.default,
    min: field.min,
    max: field.max,
    minMinutes: field.min / 60000,
    maxMinutes: field.max / 60000,
    minSeconds: field.min / 1000,
  }
  return text.replace(/\{(\w+)\}/g, (_, key) => String(tokens[key]))
}

// Existing hints can explain a bound in context. Other numeric fields get a
// range generated from the same rules the server applies on save.
/**
 * @param {{ type?: string, hint?: string, input?: string, min?: number, max?: number, exclusiveMin?: boolean, allowZero?: boolean }} field
 * @returns {string}
 */
export function boundsHint(field) {
  if (field.type !== 'number') return ''
  if (field.hint?.includes('{min') && field.hint.includes('{max')) return ''
  // Duration boxes take seconds or minutes, so their bounds carry units. The
  // longest timer delay is a runtime ceiling, not a limit worth showing.
  const isDuration = field.input === 'duration'
  const show = isDuration ? formatDurationBound : String
  const unbounded = field.max === Number.MAX_VALUE || (isDuration && field.max === MAX_TIMER_DELAY_MS)
  if (field.exclusiveMin) {
    const ceiling = unbounded ? '' : ` and at most ${show(field.max)}`
    return `Use more than ${show(field.min)}${ceiling}.`
  }
  const range = unbounded ? `${show(field.min)} or more` : `${show(field.min)} to ${show(field.max)}`
  return `Use ${field.allowZero ? '0 or ' : ''}${range}.`
}

/**
 * @param {string | undefined} text
 * @returns {string}
 */
function punctuateHint(text) {
  const trimmed = text?.trim()
  if (!trimmed) return ''
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

/**
 * Format a regime field's operator hint with interpolated tokens and appended
 * numeric bounds.
 * @param {{ type?: string, hint?: string, input?: string, default?: unknown, min?: number, max?: number, exclusiveMin?: boolean, allowZero?: boolean }} field
 * @param {{ baseCurrency?: string, quoteCurrency?: string }} [context]
 * @returns {string}
 */
export function formatRegimeFieldHint(field, context = {}) {
  return [
    punctuateHint(interpolateRegimeFieldText(field.hint, field, context)),
    boundsHint(field),
  ].filter(Boolean).join(' ')
}
