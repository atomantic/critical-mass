import { REGIME_FIELDS } from '../../../shared/regime-fields.mjs'
import { humanizeConfigError } from './configSaveError.mjs'

// Disclosure state for the collapsible advanced cards on the fund Config page.
// Pure helpers (no React) so the badge / auto-open rules are unit-testable.

// Regime keys each collapsible card owns, by card id.
const disclosureCards = ['orderExecution', 'systemHealth', 'safetyTail', 'regimeDetection', 'macro']
export const DISCLOSURE_CARD_FIELDS = Object.fromEntries(disclosureCards.map(card => [
  card, REGIME_FIELDS.filter(field => field.editable && field.card === card).map(field => field.key),
]))

export const CONFIG_TABS = [
  { id: 'core', label: 'Core Strategy', cards: ['volatilityClock', 'regimeScaling', 'entryModeLadder', 'takeProfit'] },
  { id: 'automation', label: 'Automation', cards: ['tpAutoManagement', 'sizeAutoManagement', 'macro'] },
  { id: 'risk', label: 'Risk & Safety', cards: ['riskCaps', 'safetyTail'] },
  { id: 'engine', label: 'Engine & Health', cards: ['regimeDetection', 'celestialHierarchy', 'orderExecution', 'systemHealth'] },
]

export const CONFIG_TAB_IDS = CONFIG_TABS.map(tab => tab.id)

export const CARD_TITLES = {
  volatilityClock: 'Volatility Clock',
  regimeScaling: 'Regime Scaling',
  entryModeLadder: 'Entry Mode & Ladder',
  takeProfit: 'Take-Profit',
  tpAutoManagement: 'TP Auto-Management',
  sizeAutoManagement: 'Size Auto-Management',
  macro: 'Macro Regime (Multi-Timeframe)',
  riskCaps: 'Risk Caps',
  safetyTail: 'Safety & Tail Events',
  regimeDetection: 'Regime Detection',
  celestialHierarchy: 'Celestial Hierarchy',
  orderExecution: 'Order Execution',
  systemHealth: 'System Health',
}

export const CONFIG_TAB_FIELDS = Object.fromEntries(CONFIG_TABS.map(tab => {
  const cardSet = new Set(tab.cards)
  return [tab.id, REGIME_FIELDS.filter(field => field.editable && cardSet.has(field.card)).map(field => field.key)]
}))

const EDITABLE_REGIME_FIELDS = REGIME_FIELDS.filter(field => field.editable)
const EDITABLE_REGIME_KEYS = EDITABLE_REGIME_FIELDS.map(field => field.key)
const KEY_PATTERNS = EDITABLE_REGIME_KEYS.map(key => [key, new RegExp(`(^|[^A-Za-z0-9_])${key}([^A-Za-z0-9_]|$)`)])

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Count unsaved edits and validation errors for a configuration workspace tab.
export function getConfigTabState(tabId, config, baseline, errorKeys = []) {
  const keys = CONFIG_TAB_FIELDS[tabId] ?? []
  const regimeConfig = config?.regime
  const baselineRegime = baseline?.regime
  let unsavedCount = keys.filter(key => !same(regimeConfig?.[key], baselineRegime?.[key])).length
  if (tabId === 'core' && !same(config?.productId, baseline?.productId)) {
    unsavedCount += 1
  }
  const errorSet = new Set(errorKeys)
  const errorCount = keys.filter(key => errorSet.has(key)).length
  return { unsavedCount, hasUnsaved: unsavedCount > 0, errorCount }
}

// First tab in display order that owns at least one field in errorKeys.
export function firstTabWithError(errorKeys = []) {
  if (!errorKeys.length) return null
  const errorSet = new Set(errorKeys)
  for (const tab of CONFIG_TABS) {
    const keys = CONFIG_TAB_FIELDS[tab.id] ?? []
    if (keys.some(key => errorSet.has(key))) return tab.id
  }
  return null
}

// Search all editable REGIME_FIELDS across tabs by key, formatted label, or card title.
export function searchRegimeFields(query, { baseCurrency = 'BTC', quoteCurrency = 'USD' } = {}) {
  const normalized = query?.trim().toLowerCase()
  if (!normalized) return []
  const tokens = { baseCurrency, quoteCurrency }
  const format = text => text?.replace(/\{(\w+)\}/g, (_, key) => (key in tokens ? String(tokens[key]) : `{${key}}`)) ?? ''
  const groups = []
  for (const tab of CONFIG_TABS) {
    for (const cardId of tab.cards) {
      const cardTitle = CARD_TITLES[cardId] ?? cardId
      const fields = EDITABLE_REGIME_FIELDS.filter(field => {
        if (field.card !== cardId) return false
        const label = `${format(field.label)}${field.labelDetail ? ` (${field.labelDetail})` : ''}`.toLowerCase()
        const errorLabel = (field.errorLabel || '').toLowerCase()
        return field.key.toLowerCase().includes(normalized)
          || label.includes(normalized)
          || errorLabel.includes(normalized)
          || cardTitle.toLowerCase().includes(normalized)
      })
      if (fields.length) {
        groups.push({ tabId: tab.id, tabLabel: tab.label, cardId, cardTitle, fields })
      }
    }
  }
  return groups
}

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
