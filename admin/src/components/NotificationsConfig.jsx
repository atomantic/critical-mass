import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import Card from './ui/Card'
import SettingsPageLayout from './ui/SettingsPageLayout'
import StatusBadge from './ui/StatusBadge'
import { formatDateTime } from '../utils/format.mjs'
import { DurationInput, FormCheckbox, FormFieldset, FormInput } from './ui/FormControls'
import StatusAlert from './ui/StatusAlert'
import { equalSettings, useDraftConfig } from '../hooks/useDraftConfig'
import Button from './ui/Button'
import ToggleSwitch from './ui/ToggleSwitch'
import { useState, useMemo } from 'react'
import { apiGet, apiPost, apiPut, describeMutationFailure } from '../utils/apiClient'
import { formatHttpStatusError } from '../utils/formatOperatorError.mjs'
import { useOwnedResource } from '../hooks/useOwnedResource'
import useRealtimeRefresh from '../hooks/useRealtimeRefresh'
import { useNotify } from './useToast'
import { LEGACY_NOTIFICATION_EVENT_KEYS, notificationEventGroups } from '../../../shared/notification-events.mjs'
import { notifications } from '../../../shared/settings-sections.mjs'
import { formatDurationBound, validateFields, validateNumericField } from '../utils/formValidation.mjs'
import { computeNotificationsDiff, resolveNotificationTokenDraft } from '../utils/settingsDiff.mjs'

// Groups, labels and the legacy keys all come from the shared event catalog.
const EVENT_GROUPS = notificationEventGroups()
// Field bounds come from the same declaration the server validates with.
const { dailySummaryHour: SUMMARY_HOUR, rateLimitMs: BATCH_WINDOW, quietHours: { fields: QUIET_HOURS } } = notifications.schema
const BATCH_WINDOW_RULE = { ...BATCH_WINDOW, formatValue: formatDurationBound, noun: 'duration' }
const BATCH_WINDOW_HINT = `Batch rapid events over at least ${BATCH_WINDOW.min / 1000} second`

function validateNotificationsDraft(config) {
  if (!config) return {}
  const rules = {}
  const values = {}
  if (config.rateLimitMs !== undefined) {
    rules.rateLimitMs = BATCH_WINDOW_RULE
    values.rateLimitMs = config.rateLimitMs
  }
  if (config.dailySummaryHour !== undefined) {
    rules.dailySummaryHour = SUMMARY_HOUR
    values.dailySummaryHour = config.dailySummaryHour
  }
  if (config.quietHours?.enabled) {
    if (config.quietHours.start !== undefined) {
      rules.quietHoursStart = QUIET_HOURS.start
      values.quietHoursStart = config.quietHours.start
    }
    if (config.quietHours.end !== undefined) {
      rules.quietHoursEnd = QUIET_HOURS.end
      values.quietHoursEnd = config.quietHours.end
    }
  }
  return validateFields(values, rules)
}

// Fields that exist only in the draft; neither is sent to the server as is.
const DRAFT_ONLY = { rawToken: '', clearToken: false }

const normalizeNotificationsDraft = draft => {
  if (!draft) return draft
  const tokenDraft = resolveNotificationTokenDraft(draft)
  return { ...draft, rawToken: tokenDraft.token ?? '', clearToken: tokenDraft.cleared }
}

const equalNotificationsDraft = (a, b) =>
  equalSettings(normalizeNotificationsDraft(a), normalizeNotificationsDraft(b))

const readConfig = async options => {
  const result = await apiGet('/api/notifications/config', options)
  return result.ok || result.status === 0
    ? result
    : { ...result, error: formatHttpStatusError(result.status, { prefix: 'Failed to load notifications config' }) }
}

function NotificationsConfig() {
  const [testing, setTesting] = useState(false)
  const notify = useNotify()
  const {
    data: stats,
    error: statsError,
    loading: statsLoading,
    reload: fetchStats,
  } = useOwnedResource('/api/notifications/stats', {
    events: ['notifications:stats'],
    minIntervalMs: 5000,
    refreshOnFocus: false,
    errorMessage: 'Failed to load notification statistics',
  })
  // A save adopts the server's answer (setData), which also drops any read
  // started before it.
  const { data, error, loading, reload, setData } = useOwnedResource(readConfig, {
    key: '/api/notifications/config',
    errorMessage: 'Failed to load notifications config',
  })
  // Re-read when the gateway reconnects or the tab is shown again; a failure
  // with settings on screen shows the inline warning instead of the page error.
  useRealtimeRefresh({ onRefresh: reload })
  const savedConfig = useMemo(() => data && { ...data, ...DRAFT_ONLY }, [data])

  const saveConfig = async ({ rawToken, clearToken, ...config }, baseline) => {
    const events = Object.fromEntries(
      Object.entries(config.events || {}).filter(([key]) => !LEGACY_NOTIFICATION_EVENT_KEYS.includes(key)),
    )
    const { botToken: _maskedToken, ...telegram } = config.telegram || {}
    let quietHours = config.quietHours
    if (quietHours && !quietHours.enabled) {
      const fallback = baseline?.quietHours ?? savedConfig?.quietHours
      quietHours = {
        ...quietHours,
        ...(quietHours.start !== undefined && validateNumericField(quietHours.start, QUIET_HOURS.start) && fallback?.start !== undefined
          ? { start: fallback.start } : {}),
        ...(quietHours.end !== undefined && validateNumericField(quietHours.end, QUIET_HOURS.end) && fallback?.end !== undefined
          ? { end: fallback.end } : {}),
      }
    }
    // An omitted botToken keeps the stored one; an empty string erases it.
    // Derive token submission from the same predicate as the diff preview so
    // whitespace-only drafts never overwrite a stored token without preview.
    const tokenDraft = resolveNotificationTokenDraft({ rawToken, clearToken })
    if (tokenDraft.token !== undefined) telegram.botToken = tokenDraft.token
    const payload = { ...config, ...(quietHours ? { quietHours } : {}), events, telegram }
    const result = await apiPut('/api/notifications/config', payload)
    if (!result.ok) throw new Error(describeMutationFailure(result, 'Failed to save settings'))
    if (!result.data?.config) throw new Error('Saved settings could not be confirmed')
    setData(result.data.config)
    fetchStats()
    return { ...result.data.config, ...DRAFT_ONLY }
  }

  const { draft: config, baseline, setField, dirty, saving, reset, submit } = useDraftConfig({
    saved: savedConfig,
    save: saveConfig,
    equals: equalNotificationsDraft,
  })
  const rawToken = config?.rawToken || ''
  const tokenDraft = resolveNotificationTokenDraft(config)
  const { diffItems, dirtySections } = useMemo(
    () => computeNotificationsDiff({ draft: config, baseline, eventGroups: EVENT_GROUPS }),
    [config, baseline],
  )
  const validationErrors = validateNotificationsDraft(config)
  const hasValidationErrors = Object.keys(validationErrors).length > 0
  const handleSave = () => {
    if (!hasValidationErrors) return submit()
  }

  const handleTest = async () => {
    setTesting(true)
    try {
      const result = await apiPost('/api/notifications/test', dirty ? {
        telegram: { chatId: config.telegram.chatId, ...(tokenDraft.mode === 'update' && { botToken: tokenDraft.token }) },
      } : undefined)
      if (result.ok && result.data?.success) {
        notify('success', 'Test message sent to Telegram!')
      } else {
        notify('error', `Test failed: ${result.data?.error || describeMutationFailure(result, 'Request failed')}`)
      }
    } finally {
      setTesting(false)
      fetchStats()
    }
  }

  const setRawToken = value => {
    setField('rawToken', value)
    if (value.trim()) setField('clearToken', false)
  }
  const stageTokenRemoval = () => {
    setField('rawToken', '')
    setField('clearToken', true)
    // The Clear token button unmounts; keep keyboard focus on its field.
    document.getElementById('bot-token')?.focus()
  }

  const updateEvent = (key, value) => {
    setField('events', prev => ({ ...prev, [key]: value }))
  }

  // The full-page screens are only for a page with no settings yet; a refresh
  // never swaps loaded settings out.
  if (!config && error) {
    return (
      <SettingsPageLayout title="Telegram Notifications">
        <RetryBanner variant="page" className="h-32" message={error} onRetry={reload} retrying={loading} size="md" />
      </SettingsPageLayout>
    )
  }

  if (!config) {
    return (
      <SettingsPageLayout title="Telegram Notifications">
        <div className="flex items-center justify-center h-32">
          <LoadingState />
        </div>
      </SettingsPageLayout>
    )
  }

  // The saved token as the draft sees it: gone once removal is staged. Send Test
  // is disabled then, because the server would fall back to the stored token.
  const savedToken = tokenDraft.cleared ? '' : config.telegram.botToken
  const missingCredentials = !config.telegram.chatId || !(tokenDraft.entered || savedToken)

  return (
    <SettingsPageLayout
      title="Telegram Notifications"
      actions={
        <div className="flex flex-col items-end gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {stats && (
              <StatusBadge tone={stats.isRunning ? 'running' : 'stopped'} appearance="soft" size="pill" dot>
                {stats.isRunning ? 'Running' : 'Stopped'}
              </StatusBadge>
            )}
            <Button
              onClick={handleTest}
              loading={testing}
              disabled={saving || missingCredentials}
              aria-describedby={missingCredentials ? 'send-test-hint' : undefined}
              title={dirty ? 'Send a test using the draft Telegram settings' : undefined}
              variant="secondary" size="md" className="font-medium"
            >
              Send Test
            </Button>
          </div>
          {missingCredentials && (
            <p id="send-test-hint" className="text-xs text-gray-400">
              Enter Bot Token and Chat ID to test
            </p>
          )}
        </div>
      }
      alert={error && (
        <StatusAlert
          tone="warning"
          action={
            <Button
              onClick={reload}
              disabled={saving}
              variant="warning" size="sm" className="font-medium"
            >
              Refresh
            </Button>
          }
        >
          Settings may be out of date: {error}
        </StatusAlert>
      )}
      saveBar={{
        dirty,
        saving,
        saveDisabled: hasValidationErrors,
        diffItems,
        onSave: handleSave,
        onDiscard: reset,
      }}
    >

      {/* Stats bar */}
      {stats ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4" role="group" aria-label="Notification statistics">
            <Card className="min-h-[86px]" role="group" aria-label="Messages Sent">
              <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Messages Sent</div>
              <div className="text-2xl font-semibold tabular-nums">{stats.sent}</div>
            </Card>
            <Card className="min-h-[86px]" role="group" aria-label="Errors">
              <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Errors</div>
              <div className={`text-2xl font-semibold tabular-nums ${stats.errors > 0 ? 'text-red-400' : ''}`}>{stats.errors}</div>
            </Card>
            <Card className="min-h-[86px]" role="group" aria-label="Queue Depth">
              <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Queue Depth</div>
              <div className="text-2xl font-semibold tabular-nums">{stats.queueDepth}</div>
            </Card>
            <Card className="min-h-[86px]" role="group" aria-label="Last Sent">
              <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Last Sent</div>
              <div className="text-sm font-medium mt-1">
                {stats.lastSentAt ? formatDateTime(stats.lastSentAt, 'local') : 'Never'}
              </div>
            </Card>
          </div>
          {statsError && (
            <StatusAlert
              tone="error"
              size="compact"
              action={
                <Button onClick={fetchStats} loading={statsLoading} variant="secondary" size="xs">
                  Retry
                </Button>
              }
            >
              Failed to refresh notification statistics: {statsError}
            </StatusAlert>
          )}
        </div>
      ) : statsError ? (
        <StatusAlert
          tone="error"
          action={
            <Button onClick={fetchStats} loading={statsLoading} variant="secondary" size="sm">
              Retry
            </Button>
          }
        >
          Failed to load notification statistics: {statsError}
        </StatusAlert>
      ) : (
        <div
          className="grid grid-cols-2 sm:grid-cols-4 gap-4"
          role="status"
          aria-label="Loading notification statistics"
        >
          <span className="sr-only">Loading notification statistics...</span>
          {Array.from({ length: 4 }, (_, index) => (
            <Card key={index} aria-hidden="true" className="min-h-[86px]">
              <div className="h-3.5 w-24 rounded-sm bg-gray-700/80 motion-safe:animate-pulse mb-2.5" />
              <div className="h-7 w-16 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
            </Card>
          ))}
        </div>
      )}

      {/* Two-column layout */}
      <fieldset disabled={saving} className="min-w-0 grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Left column: Connection setup + Timing */}
        <div className="space-y-6">
          {/* Telegram Setup */}
          <Card padding="p-6" border={dirtySections.connection ? 'border-amber-500/60' : 'border-gray-700'}>
            <div className="flex items-center justify-between mb-4">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold">Connection</h2>
                {dirtySections.connection && (
                  <StatusBadge tone="warning" appearance="soft" size="pill">
                    Modified
                  </StatusBadge>
                )}
              </div>
              <ToggleSwitch
                name="enable-notifications"
                label="Enable notifications"
                checked={config.enabled}
                onChange={next => setField('enabled', next)}
              />
            </div>
            <p className="text-gray-400 text-sm mb-5">
              Create a bot with{' '}
              <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300 underline underline-offset-2">@BotFather</a>
              {' '}and get your chat ID from{' '}
              <a href="https://t.me/userinfobot" target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300 underline underline-offset-2">@userinfobot</a>.
            </p>

            <div className="space-y-4">
              <div className="max-w-md">
                <FormInput
                  label="Bot Token"
                  density="standard"
                  id="bot-token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={rawToken}
                  onChange={setRawToken}
                  placeholder={savedToken || 'Enter bot token from @BotFather'}
                  hint={tokenDraft.cleared
                    ? 'The saved token will be erased when you save. Discard to keep it.'
                    : savedToken && !tokenDraft.entered && 'Token configured (masked). Enter a new value to change.'}
                />
                {savedToken && (
                  <Button onClick={stageTokenRemoval} variant="quiet-danger" size="sm" className="mt-1">
                    Clear token
                  </Button>
                )}
              </div>
              <div className="max-w-md">
                <FormInput
                  id="chat-id"
                  label="Chat ID"
                  density="standard"
                  autoComplete="off"
                  spellCheck={false}
                  value={config.telegram.chatId}
                  onChange={chatId => setField('telegram', prev => ({ ...prev, chatId }))}
                  placeholder="Your Telegram chat ID"
                />
              </div>
            </div>
          </Card>

          {/* Timing */}
          <Card padding="p-6" border={dirtySections.timing ? 'border-amber-500/60' : 'border-gray-700'}>
            <div className="flex flex-wrap items-center gap-2 mb-4">
              <h2 className="text-lg font-semibold">Timing</h2>
              {dirtySections.timing && (
                <StatusBadge tone="warning" appearance="soft" size="pill">
                  Modified
                </StatusBadge>
              )}
            </div>
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <DurationInput
                  label="Batch Window"
                  density="standard"
                  hint={BATCH_WINDOW_HINT}
                  value={config.rateLimitMs}
                  error={validationErrors.rateLimitMs}
                  onChange={value => setField('rateLimitMs', value)}
                />
                <FormInput
                  id="daily-summary-hour"
                  label="Daily Summary Hour"
                  density="standard"
                  type="number"
                  value={config.dailySummaryHour}
                  error={validationErrors.dailySummaryHour}
                  onChange={value => setField('dailySummaryHour', value)}
                  min={SUMMARY_HOUR.min}
                  max={SUMMARY_HOUR.max}
                  hint={`Hour (${SUMMARY_HOUR.min}-${SUMMARY_HOUR.max}) for daily summary (server time, ${config.timezone || 'timezone unavailable'})`}
                />
              </div>

              <ToggleSwitch
                name="daily-summary-enabled"
                label="Daily Summary"
                checked={config.dailySummaryEnabled !== false}
                onChange={next => setField('dailySummaryEnabled', next)}
              />

              {/* Quiet hours */}
              <div>
                <div className="flex items-center gap-3 mb-3">
                  <ToggleSwitch
                    name="quiet-hours-enabled"
                    label="Quiet Hours"
                    checked={config.quietHours.enabled}
                    onChange={next => setField('quietHours', prev => {
                      if (next) return { ...prev, enabled: true }
                      const fallback = savedConfig?.quietHours
                      const nextQuiet = { ...prev, enabled: false }
                      if (prev.start !== undefined && validateNumericField(prev.start, QUIET_HOURS.start) && fallback?.start !== undefined) {
                        nextQuiet.start = fallback.start
                      }
                      if (prev.end !== undefined && validateNumericField(prev.end, QUIET_HOURS.end) && fallback?.end !== undefined) {
                        nextQuiet.end = fallback.end
                      }
                      return nextQuiet
                    })}
                  />
                  <span className="text-xs text-gray-400">(other events arrive in one digest afterwards; enabled critical events are sent at once)</span>
                </div>
                <p className="mb-3 text-xs text-gray-400">Start and end hours use server time ({config.timezone || 'timezone unavailable'}).</p>
                {config.quietHours.enabled && (
                  <div className="grid grid-cols-2 gap-4 ml-14">
                    <FormInput
                      id="quiet-hours-start"
                      label="Start Hour"
                      density="standard"
                      type="number"
                      value={config.quietHours.start}
                      error={validationErrors.quietHoursStart}
                      onChange={value => setField('quietHours', prev => ({ ...prev, start: value }))}
                      min={QUIET_HOURS.start.min}
                      max={QUIET_HOURS.start.max}
                    />
                    <FormInput
                      id="quiet-hours-end"
                      label="End Hour"
                      density="standard"
                      type="number"
                      value={config.quietHours.end}
                      error={validationErrors.quietHoursEnd}
                      onChange={value => setField('quietHours', prev => ({ ...prev, end: value }))}
                      min={QUIET_HOURS.end.min}
                      max={QUIET_HOURS.end.max}
                    />
                  </div>
                )}
              </div>
            </div>
          </Card>
        </div>

        {/* Right column: Event Filters */}
        <Card padding="p-6" border={dirtySections.events ? 'border-amber-500/60' : 'border-gray-700'}>
          <div className="flex flex-wrap items-center gap-2 mb-4">
            <h2 className="text-lg font-semibold">Event Filters</h2>
            {dirtySections.events && (
              <StatusBadge tone="warning" appearance="soft" size="pill">
                Modified
              </StatusBadge>
            )}
          </div>
          <div className="space-y-5">
            {EVENT_GROUPS.map(({ group, events }) => (
              <FormFieldset
                key={group}
                legend={group === 'Critical' ? 'Critical events' : group}
                legendClassName="uppercase tracking-wider mb-2"
              >
                {group === 'Critical' && (
                  <p className="mb-3 text-xs text-gray-400">Always sent, even during quiet hours, when enabled. Critical News Alerts under News Sentinel also bypass quiet hours. Notification delivery must be enabled and configured; event filters still apply.</p>
                )}
                {group === 'News Sentinel' && (
                  <p className="mb-3 text-xs text-gray-400">Critical News Alerts bypass quiet hours when enabled.</p>
                )}
                <div className="grid grid-cols-2 gap-2">
                  {events.map(evt => (
                    <FormCheckbox
                      key={evt.key}
                      label={evt.label}
                      checked={config.events[evt.key] !== false}
                      onChange={checked => updateEvent(evt.key, checked)}
                    />
                  ))}
                </div>
              </FormFieldset>
            ))}
          </div>
        </Card>
      </fieldset>
    </SettingsPageLayout>
  )
}

export default NotificationsConfig
