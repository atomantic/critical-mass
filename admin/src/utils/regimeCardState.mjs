import { REGIME_FIELDS } from '../../../shared/regime-fields.mjs'
import { humanizeConfigError } from './configSaveError.mjs'

// Disclosure state for the collapsible advanced cards on the fund Config page.
// Pure helpers (no React) so the badge / auto-open rules are unit-testable.

// Regime keys each collapsible card owns, by card id.
const disclosureCards = ['orderExecution', 'systemHealth', 'safetyTail', 'regimeDetection', 'macro']
export const DISCLOSURE_CARD_FIELDS = Object.fromEntries(disclosureCards.map(card => [
  card, REGIME_FIELDS.filter(field => field.editable && field.card === card).map(field => field.key),
]))
const EDITABLE_REGIME_KEYS = REGIME_FIELDS.filter(field => field.editable).map(field => field.key)
const KEY_PATTERNS = EDITABLE_REGIME_KEYS.map(key => [key, new RegExp(`(^|[^A-Za-z0-9_])${key}([^A-Za-z0-9_]|$)`)])

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Fields the fund has saved a value for that differs from the server default.
// A field with no saved value shows the default (so it is not "changed"), and a
// field with no known default cannot be compared, so it is not counted.
export function countChangedFromDefault(keys, regimeConfig, defaults) {
  return keys.filter(key => regimeConfig?.[key] !== undefined && defaults?.[key] !== undefined && !same(regimeConfig[key], defaults[key])).length
}

// True when the draft differs from the loaded server copy for any of the keys.
export function hasUnsavedEdit(keys, regimeConfig, baseline) {
  return keys.some(key => !same(regimeConfig?.[key], baseline?.[key]))
}

function splitErrorClauses(messages) {
  const list = (Array.isArray(messages) ? messages : [messages]).filter(m => typeof m === 'string')
  const seen = new Set()
  const clauses = []
  for (const message of list) {
    for (const part of message.split(/(?:;\s*|\r?\n)+/)) {
      const trimmed = part.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        clauses.push(trimmed)
      }
    }
  }
  return clauses
}

// Per-field humanized error messages from a rejected save across all editable REGIME_FIELDS.
export function errorFieldMap(messages) {
  const clauses = splitErrorClauses(messages)
  if (!clauses.length) return {}
  const byKey = new Map()
  for (const clause of clauses) {
    const humanized = humanizeConfigError(clause)
    for (const [key, pattern] of KEY_PATTERNS) {
      if (pattern.test(clause)) {
        const list = byKey.get(key) ?? []
        if (!list.includes(humanized)) list.push(humanized)
        byKey.set(key, list)
      }
    }
  }
  const result = {}
  for (const key of EDITABLE_REGIME_KEYS) {
    const list = byKey.get(key)
    if (list?.length) result[key] = list.join('; ')
  }
  return result
}

// Keys named in a rejected save's server messages (`regime.key must be ...`).
export function errorFieldKeys(messages) {
  return Object.keys(errorFieldMap(messages))
}

const storageKey = id => `critical-mass:config-card-open:${id}`

export function readStoredOpen(id) {
  try { return globalThis.localStorage?.getItem(storageKey(id)) === '1' } catch { return false }
}

export function writeStoredOpen(id, open) {
  try { globalThis.localStorage?.setItem(storageKey(id), open ? '1' : '0') } catch { /* storage unavailable: the card just forgets its state */ }
}
