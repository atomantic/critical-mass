import { REGIME_FIELDS } from '../../../shared/regime-fields.mjs'
import { formatPresetValue } from './presetMatrix.mjs'
import { fieldValue } from './regimeFieldValue.mjs'

const CARD_GROUPS = {
  aggressiveness: 'Preset',
  volatilityClock: 'Volatility Clock',
  regimeScaling: 'Regime Scaling',
  entryModeLadder: 'Entry Mode & Ladder',
  takeProfit: 'Take-Profit',
  tpAutoManagement: 'TP Auto-Management',
  sizeAutoManagement: 'Size Auto-Management',
  macro: 'Macro Regime',
  riskCaps: 'Risk Caps',
  safetyTail: 'Safety & Tail Events',
  regimeDetection: 'Regime Detection',
  celestialHierarchy: 'Celestial Hierarchy',
  orderExecution: 'Order Execution',
  systemHealth: 'System Health',
}

const AGGRESSIVENESS_LABELS = {
  conservative: 'Conservative',
  moderate: 'Moderate',
  aggressive: 'Aggressive',
  maximum: 'Maximum',
  custom: 'Custom',
}

const EDITABLE_REGIME_FIELDS = REGIME_FIELDS.filter(field => field.editable !== false)

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Format a secret credential transition without ever exposing raw secret text.
 * @param {{ hasSaved?: boolean, entered?: boolean, cleared?: boolean }} params
 * @returns {{ before: string, after: string } | null}
 */
export function formatSecretTransition({ hasSaved = false, entered = false, cleared = false } = {}) {
  if (cleared) {
    return hasSaved ? { before: 'Configured', after: 'Cleared' } : null
  }
  if (!entered) return null
  return hasSaved
    ? { before: 'Configured', after: 'Updated' }
    : { before: 'Not set', after: 'Entered' }
}

/**
 * Format a non-secret setting value concisely for SaveBar diff rows.
 * @param {unknown} value
 * @param {{ input?: string, type?: string, options?: Array<{ value: unknown, label: string }>, emptyLabel?: string }} [meta]
 * @returns {string}
 */
export function formatSettingDiffValue(value, meta = {}) {
  const emptyLabel = meta.emptyLabel ?? 'Not set'
  if (value === null || value === undefined || value === '') return emptyLabel
  if (typeof value === 'boolean' || meta.type === 'boolean') return value ? 'On' : 'Off'
  if (Array.isArray(meta.options)) {
    const matched = meta.options.find(opt => Object.is(opt.value, value) || String(opt.value) === String(value))
    if (matched) return matched.label
  }
  if (meta.input === 'duration') return formatPresetValue({ input: 'duration' }, value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : emptyLabel
  return String(value)
}

/**
 * Compute redacted SaveBar diffItems for Exchange KeysConfig.
 * Raw API keys, private keys, passphrases, and secrets are never included.
 */
export function computeKeysDiffItems({ exchange, exchangeName, fields = [], storedFields = {}, draftKeys = {} }) {
  const items = []
  for (const field of fields) {
    const entered = Boolean(draftKeys[field.key]?.trim())
    const transition = formatSecretTransition({
      hasSaved: Boolean(storedFields[field.key]),
      entered,
    })
    if (!transition) continue
    items.push({
      id: `${exchange}.${field.key}`,
      group: exchangeName,
      label: field.label,
      before: transition.before,
      after: transition.after,
    })
  }
  return items
}

/**
 * Resolve the effective Telegram bot token update from draft state.
 * Whitespace-only token drafts normalize to no change so dirty detection,
 * diff preview, test-send, and PUT submission all share one predicate.
 *
 * @param {{ rawToken?: string, clearToken?: boolean }} [draft]
 * @returns {{ mode: 'unchanged' | 'update' | 'clear', token: string | undefined, entered: boolean, cleared: boolean }}
 */
export function resolveNotificationTokenDraft(draft) {
  const normalizedToken = typeof draft?.rawToken === 'string' ? draft.rawToken.trim() : ''
  if (normalizedToken) {
    return { mode: 'update', token: normalizedToken, entered: true, cleared: false }
  }
  if (draft?.clearToken) {
    return { mode: 'clear', token: '', entered: false, cleared: true }
  }
  return { mode: 'unchanged', token: undefined, entered: false, cleared: false }
}

/**
 * Compute SaveBar diffItems and per-card dirty flags for NotificationsConfig.
 * Bot tokens are always redacted.
 */
export function computeNotificationsDiff({ draft, baseline, eventGroups = [] }) {
  const diffItems = []
  const dirtySections = { connection: false, timing: false, events: false }
  if (!draft || !baseline) return { diffItems, dirtySections }

  // Connection section
  if (Boolean(draft.enabled) !== Boolean(baseline.enabled)) {
    dirtySections.connection = true
    diffItems.push({
      id: 'notifications.enabled',
      group: 'Connection',
      label: 'Enable notifications',
      before: formatSettingDiffValue(Boolean(baseline.enabled)),
      after: formatSettingDiffValue(Boolean(draft.enabled)),
    })
  }

  const tokenDraft = resolveNotificationTokenDraft(draft)
  const tokenTransition = formatSecretTransition({
    hasSaved: Boolean(baseline.telegram?.botToken),
    entered: tokenDraft.entered,
    cleared: tokenDraft.cleared,
  })
  if (tokenTransition) {
    dirtySections.connection = true
    diffItems.push({
      id: 'notifications.botToken',
      group: 'Connection',
      label: 'Bot Token',
      before: tokenTransition.before,
      after: tokenTransition.after,
    })
  }

  const baselineChatId = baseline.telegram?.chatId || ''
  const draftChatId = draft.telegram?.chatId || ''
  if (draftChatId !== baselineChatId) {
    dirtySections.connection = true
    diffItems.push({
      id: 'notifications.chatId',
      group: 'Connection',
      label: 'Chat ID',
      before: formatSettingDiffValue(baselineChatId),
      after: formatSettingDiffValue(draftChatId),
    })
  }

  // Timing section
  if (!same(draft.rateLimitMs, baseline.rateLimitMs)) {
    dirtySections.timing = true
    diffItems.push({
      id: 'notifications.rateLimitMs',
      group: 'Timing',
      label: 'Batch Window',
      before: formatSettingDiffValue(baseline.rateLimitMs, { input: 'duration' }),
      after: formatSettingDiffValue(draft.rateLimitMs, { input: 'duration' }),
    })
  }

  if (!same(draft.dailySummaryHour, baseline.dailySummaryHour)) {
    dirtySections.timing = true
    diffItems.push({
      id: 'notifications.dailySummaryHour',
      group: 'Timing',
      label: 'Daily Summary Hour',
      before: formatSettingDiffValue(baseline.dailySummaryHour),
      after: formatSettingDiffValue(draft.dailySummaryHour),
    })
  }

  const baselineSummaryOn = baseline.dailySummaryEnabled !== false
  const draftSummaryOn = draft.dailySummaryEnabled !== false
  if (draftSummaryOn !== baselineSummaryOn) {
    dirtySections.timing = true
    diffItems.push({
      id: 'notifications.dailySummaryEnabled',
      group: 'Timing',
      label: 'Daily Summary',
      before: formatSettingDiffValue(baselineSummaryOn),
      after: formatSettingDiffValue(draftSummaryOn),
    })
  }

  const baselineQuietOn = Boolean(baseline.quietHours?.enabled)
  const draftQuietOn = Boolean(draft.quietHours?.enabled)
  if (draftQuietOn !== baselineQuietOn) {
    dirtySections.timing = true
    diffItems.push({
      id: 'notifications.quietHours.enabled',
      group: 'Timing',
      label: 'Quiet Hours',
      before: formatSettingDiffValue(baselineQuietOn),
      after: formatSettingDiffValue(draftQuietOn),
    })
  }

  if (!same(draft.quietHours?.start, baseline.quietHours?.start)) {
    dirtySections.timing = true
    diffItems.push({
      id: 'notifications.quietHours.start',
      group: 'Timing',
      label: 'Quiet Hours Start',
      before: formatSettingDiffValue(baseline.quietHours?.start),
      after: formatSettingDiffValue(draft.quietHours?.start),
    })
  }

  if (!same(draft.quietHours?.end, baseline.quietHours?.end)) {
    dirtySections.timing = true
    diffItems.push({
      id: 'notifications.quietHours.end',
      group: 'Timing',
      label: 'Quiet Hours End',
      before: formatSettingDiffValue(baseline.quietHours?.end),
      after: formatSettingDiffValue(draft.quietHours?.end),
    })
  }

  // Event Filters section
  for (const { events } of eventGroups) {
    for (const evt of events) {
      const before = baseline.events?.[evt.key] !== false
      const after = draft.events?.[evt.key] !== false
      if (before !== after) {
        dirtySections.events = true
        diffItems.push({
          id: `notifications.events.${evt.key}`,
          group: 'Event Filters',
          label: evt.label,
          before: formatSettingDiffValue(before),
          after: formatSettingDiffValue(after),
        })
      }
    }
  }

  return { diffItems, dirtySections }
}

/**
 * Compute SaveBar diffItems for BackupRestore settings.
 */
export function computeBackupDiffItems({
  draft,
  baseline,
  intervalOptions = [],
  fundStateIntervalOptions = [],
}) {
  if (!draft || !baseline) return []
  const items = []

  if (Boolean(draft.enabled) !== Boolean(baseline.enabled)) {
    items.push({
      id: 'backup.enabled',
      group: 'Backup Settings',
      label: 'Scheduled Backups',
      before: formatSettingDiffValue(Boolean(baseline.enabled)),
      after: formatSettingDiffValue(Boolean(draft.enabled)),
    })
  }

  if (!same(draft.intervalMs, baseline.intervalMs)) {
    items.push({
      id: 'backup.intervalMs',
      group: 'Backup Settings',
      label: 'Backup Interval',
      before: formatSettingDiffValue(baseline.intervalMs, { options: intervalOptions, input: 'duration' }),
      after: formatSettingDiffValue(draft.intervalMs, { options: intervalOptions, input: 'duration' }),
    })
  }

  if (!same(draft.fundStateIntervalMs, baseline.fundStateIntervalMs)) {
    items.push({
      id: 'backup.fundStateIntervalMs',
      group: 'Backup Settings',
      label: 'Fund-State Snapshot Interval',
      before: formatSettingDiffValue(baseline.fundStateIntervalMs, { options: fundStateIntervalOptions, input: 'duration' }),
      after: formatSettingDiffValue(draft.fundStateIntervalMs, { options: fundStateIntervalOptions, input: 'duration' }),
    })
  }

  if (!same(draft.maxBackups, baseline.maxBackups)) {
    items.push({
      id: 'backup.maxBackups',
      group: 'Backup Settings',
      label: 'Max Backups',
      before: formatSettingDiffValue(baseline.maxBackups),
      after: formatSettingDiffValue(draft.maxBackups),
    })
  }

  if (!same(draft.fundStateMaxBackups, baseline.fundStateMaxBackups)) {
    items.push({
      id: 'backup.fundStateMaxBackups',
      group: 'Backup Settings',
      label: 'Fund-State Snapshots',
      before: formatSettingDiffValue(baseline.fundStateMaxBackups),
      after: formatSettingDiffValue(draft.fundStateMaxBackups),
    })
  }

  if (Boolean(draft.includePriceCache) !== Boolean(baseline.includePriceCache)) {
    items.push({
      id: 'backup.includePriceCache',
      group: 'Backup Settings',
      label: 'Include Price Cache',
      before: formatSettingDiffValue(Boolean(baseline.includePriceCache)),
      after: formatSettingDiffValue(Boolean(draft.includePriceCache)),
    })
  }

  return items
}

function interpolateLabel(label, tokens) {
  return String(label ?? '').replace(/\{(\w+)\}/g, (_, key) => (key in tokens ? String(tokens[key]) : `{${key}}`))
}

function formatRegimeFieldValue(field, value) {
  if (field.key === 'aggressiveness') {
    return AGGRESSIVENESS_LABELS[value] ?? formatSettingDiffValue(value)
  }
  return formatSettingDiffValue(value, field)
}

/**
 * Compute SaveBar diffItems and dirty card IDs for ConfigEditor.
 */
export function computeConfigEditorDiff({
  draft,
  baseline,
  baseCurrency = 'BTC',
  quoteCurrency = 'USD',
}) {
  const diffItems = []
  const dirtyCards = new Set()
  if (!draft || !baseline) return { diffItems, dirtyCards }

  const tokens = { baseCurrency, quoteCurrency }

  if (!same(draft.productId, baseline.productId)) {
    dirtyCards.add('volatilityClock')
    diffItems.push({
      id: 'config.productId',
      group: CARD_GROUPS.volatilityClock,
      label: 'Product ID',
      before: formatSettingDiffValue(baseline.productId),
      after: formatSettingDiffValue(draft.productId),
    })
  }

  const draftRegime = draft.regime || {}
  const baselineRegime = baseline.regime || {}

  for (const field of EDITABLE_REGIME_FIELDS) {
    if (same(draftRegime[field.key], baselineRegime[field.key])) continue
    if (field.card) dirtyCards.add(field.card)
    const beforeVal = fieldValue(baselineRegime, field.key)
    const afterVal = fieldValue(draftRegime, field.key)
    const rawLabel = field.card === 'macro' && field.errorLabel ? field.errorLabel : field.label
    diffItems.push({
      id: `config.regime.${field.key}`,
      group: CARD_GROUPS[field.card] || 'Regime',
      label: interpolateLabel(rawLabel, tokens),
      before: formatRegimeFieldValue(field, beforeVal),
      after: formatRegimeFieldValue(field, afterVal),
    })
  }

  return { diffItems, dirtyCards }
}
