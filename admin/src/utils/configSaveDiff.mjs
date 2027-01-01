import { REGIME_FIELDS, willSaveDisableAutoFollow } from '../../../shared/regime-fields.mjs'
import { AGGRESSIVENESS_LEVEL_META } from '../components/regime/aggressiveness'
import { buildSavePayload } from './configSavePayload.mjs'
import { formatPresetValue } from './presetMatrix.mjs'
import { CONFIG_TABS } from './regimeCardState.mjs'
import { fieldValue } from './regimeFieldValue.mjs'

const EDITABLE_REGIME_FIELDS = REGIME_FIELDS.filter(field => field.editable !== false)
const TAB_BY_CARD = new Map()
for (const tab of CONFIG_TABS) {
  for (const card of tab.cards) {
    TAB_BY_CARD.set(card, tab)
  }
}

const ORDERED_REGIME_FIELDS = [
  ...EDITABLE_REGIME_FIELDS.filter(field => !TAB_BY_CARD.has(field.card)),
  ...CONFIG_TABS.flatMap(tab => {
    const cardSet = new Set(tab.cards)
    return EDITABLE_REGIME_FIELDS.filter(field => cardSet.has(field.card))
  }),
]

const LIVE_APPLY_NOTE = 'Saved settings apply immediately to the running engine.'
const AUTO_FOLLOW_OFF_NOTE = 'Saving these preset-level changes will turn Auto-follow off.'

function formatFieldLabel(field, tokens) {
  const rawLabel = field.card === 'macro' && field.errorLabel && field.errorLabel !== field.label
    ? field.errorLabel
    : field.label
  return rawLabel.replace(/\{(\w+)\}/g, (_, key) => (key in tokens ? String(tokens[key]) : `{${key}}`))
}

export function formatConfigDiffValue(field, value) {
  if (value === null || value === undefined || value === '') return '—'
  if (field?.type === 'boolean') return value ? 'On' : 'Off'
  if (field?.key === 'aggressiveness') {
    if (value === 'custom') return 'Custom'
    return AGGRESSIVENESS_LEVEL_META[value]?.label ?? String(value)
  }
  if (field?.optionLabels && Object.hasOwn(field.optionLabels, value)) {
    return field.optionLabels[value]
  }
  if (field?.type === 'number') {
    return formatPresetValue(field, value)
  }
  return String(value)
}

/**
 * Build structured StickySaveBar summary (`statusMessage`, `diffItems`, `dirtyCards`, `diffNote`)
 * for ConfigEditor from the pending save payload, REGIME_FIELDS, and CONFIG_TABS.
 */
export function buildConfigSaveSummary({
  draft,
  baseline,
  unappliedPayload = null,
  baseCurrency = 'BTC',
  quoteCurrency = 'USD',
}) {
  if (!draft || !baseline) {
    return { diffItems: [], dirtyCards: new Set(), statusMessage: '', diffNote: '' }
  }

  const pendingPayload = buildSavePayload(draft, baseline, unappliedPayload)
  const pendingRegime = pendingPayload.regime ?? {}
  const tokens = { baseCurrency, quoteCurrency }
  const diffItems = []
  const dirtyCards = new Set()
  const affectedTabIds = new Set()

  if (Object.hasOwn(pendingPayload, 'productId')) {
    dirtyCards.add('volatilityClock')
    affectedTabIds.add('core')
    diffItems.push({
      id: 'productId',
      group: 'Core Strategy',
      label: 'Product ID',
      before: formatConfigDiffValue(null, baseline.productId),
      after: formatConfigDiffValue(null, draft.productId),
    })
  }

  for (const field of ORDERED_REGIME_FIELDS) {
    if (!Object.hasOwn(pendingRegime, field.key)) continue
    if (field.card) dirtyCards.add(field.card)
    const tab = TAB_BY_CARD.get(field.card)
    if (tab) affectedTabIds.add(tab.id)
    const beforeRaw = fieldValue(baseline.regime, field.key)
    const afterRaw = fieldValue(draft.regime, field.key)
    diffItems.push({
      id: `regime.${field.key}`,
      group: tab ? tab.label : 'Preset',
      label: formatFieldLabel(field, tokens),
      before: formatConfigDiffValue(field, beforeRaw),
      after: formatConfigDiffValue(field, afterRaw),
    })
  }

  const fieldCount = diffItems.length
  const affectedTabs = CONFIG_TABS.filter(tab => affectedTabIds.has(tab.id))
  let statusMessage = ''
  if (fieldCount > 0) {
    const fieldPhrase = `${fieldCount} ${fieldCount === 1 ? 'field' : 'fields'} changed`
    if (affectedTabs.length === 1) {
      statusMessage = `${fieldPhrase} in ${affectedTabs[0].label}`
    } else if (affectedTabs.length > 1) {
      statusMessage = `${fieldPhrase} across ${affectedTabs.length} tabs`
    } else {
      statusMessage = fieldPhrase
    }
  }

  const willTurnAutoFollowOff = willSaveDisableAutoFollow(baseline.regime, pendingRegime)

  const diffNote = fieldCount > 0
    ? (willTurnAutoFollowOff ? `${LIVE_APPLY_NOTE} ${AUTO_FOLLOW_OFF_NOTE}` : LIVE_APPLY_NOTE)
    : ''

  return { diffItems, dirtyCards, statusMessage, diffNote }
}
