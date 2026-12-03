import { formatDateTime } from '../utils/format.mjs'
import { DurationInput, FormInput } from './ui/FormControls'
import SaveBar from './ui/SaveBar'
import { useDraftConfig } from '../hooks/useDraftConfig'
import Button from './ui/Button'
import { useState, useEffect, useRef } from 'react'
import { apiGet, apiPost, apiPut, describeMutationFailure } from '../utils/apiClient'
import useRealtimeRefresh from '../hooks/useRealtimeRefresh'
import { useNotify } from './useToast'

const EVENT_GROUPS = {
  'Critical': [
    { key: 'safe_mode', label: 'SAFE Mode Activated' },
    { key: 'error', label: 'Errors' },
    { key: 'flash_move', label: 'Flash Moves' },
    { key: 'cap_reached', label: 'Cap Reached' },
  ],
  'Trading': [
    { key: 'buy_filled', label: 'Buy Filled' },
    { key: 'tp_filled', label: 'TP Filled' },
    { key: 'sell_placed', label: 'Sell Placed' },
    { key: 'tp_placed', label: 'TP Placed' },
    { key: 'cycle_reset', label: 'Cycle Reset' },
  ],
  'Informational': [
    { key: 'regime_change', label: 'Regime Change' },
    { key: 'active_mode', label: 'Active Mode Restored' },
    { key: 'spread_pause', label: 'Spread Pause' },
    { key: 'regime_hourly', label: 'Hourly Summary' },
    { key: 'aggressiveness_suggestion', label: 'Aggressiveness Suggestions (advisory)' },
    { key: 'orders_consolidated', label: 'Orders Consolidated' },
  ],
  'Arbitrage monitor': [
    { key: 'arbitrage_opportunity', label: 'Executable Opportunity Opened' },
    { key: 'arbitrage_dislocation', label: 'Non-executable Price Dislocation' },
    { key: 'arbitrage_closed', label: 'Opportunity Closed' },
  ],
}

function NotificationsConfig() {
  const [savedConfig, setSavedConfig] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [testing, setTesting] = useState(false)
  const notify = useNotify()
  const [stats, setStats] = useState(null)
  const [refreshError, setRefreshError] = useState(null)

  const configRequest = useRef(0)
  const statsRequest = useRef(0)

  // A silent refresh leaves the controls on screen. A write invalidates any
  // config read started before it, and supplies its own readback on success.
  const fetchConfig = async ({ silent = false } = {}) => {
    const request = ++configRequest.current
    const current = () => request === configRequest.current
    if (!silent) {
      setLoading(true)
      setError(null)
    }
    const result = await apiGet('/api/notifications/config')
    if (!current()) return null
    if (!silent) setLoading(false)
    if (result.ok) {
      const config = { ...result.data, rawToken: '' }
      setSavedConfig(config)
      setRefreshError(null)
      return config
    }
    const fail = silent ? setRefreshError : setError
    fail(result.status === 0 ? result.error : `Failed to load notifications config (HTTP ${result.status})`)
    return null
  }

  const fetchStats = async () => {
    // A failed stats fetch is ignored so it never blocks the page.
    const request = ++statsRequest.current
    const result = await apiGet('/api/notifications/stats')
    if (request === statsRequest.current && result.ok) setStats(result.data)
  }

  useEffect(() => {
    fetchConfig()
  }, [])
  // Delivery and queue changes can occur long after the originating trade event.
  useEffect(() => {
    fetchStats()
    return () => { statsRequest.current += 1 }
  }, [])
  useRealtimeRefresh({
    events: ['notifications:stats'],
    minIntervalMs: 5000,
    onRefresh: fetchStats,
  })

  const saveConfig = async ({ rawToken, ...config }) => {
    configRequest.current += 1
    const { depth_pause, entry_filled, ...events } = config.events || {}
    const { botToken: _maskedToken, ...telegram } = config.telegram || {}
    const payload = { ...config, events, telegram: rawToken ? { ...telegram, botToken: rawToken } : telegram }
    const result = await apiPut('/api/notifications/config', payload, { allowEmpty: true })
    if (!result.ok) throw new Error(describeMutationFailure(result, 'Failed to save settings'))

    const readback = await fetchConfig({ silent: true })
    fetchStats()
    if (readback) return readback
    // The write succeeded. Clear the secret and keep the configured hint
    // visible even if the masked readback is temporarily unavailable.
    const confirmed = {
      ...config,
      rawToken: '',
      telegram: rawToken ? { ...config.telegram, botToken: '••••••••' } : config.telegram,
    }
    setSavedConfig(confirmed)
    return confirmed
  }

  const { draft: config, setField, dirty, saving, reset, submit } = useDraftConfig({ saved: savedConfig, save: saveConfig })
  const rawToken = config?.rawToken || ''

  const handleTest = async () => {
    setTesting(true)
    try {
      const result = await apiPost('/api/notifications/test')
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

  const updateEvent = (key, value) => {
    setField('events', prev => ({ ...prev, [key]: value }))
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-32">
        <div className="max-w-sm text-center">
          <div className="bg-red-900/50 border border-red-700 text-red-200 p-4 rounded-lg mb-4">
            {error}
          </div>
          <Button
            onClick={() => fetchConfig()}
            disabled={loading}
            variant="primary" size="md" className="font-medium"
          >
            {loading ? 'Retrying...' : 'Retry'}
          </Button>
        </div>
      </div>
    )
  }

  if (loading || !config) {
    return (
      <div className="flex items-center justify-center h-32">
        <div className="text-gray-400">Loading...</div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Status banner + actions */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <h1 className="text-2xl font-semibold">Telegram Notifications</h1>
          {stats && (
            <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium ${
              stats.isRunning ? 'bg-green-900/50 text-green-300 border border-green-700/50' : 'bg-gray-700 text-gray-400 border border-gray-600/50'
            }`}>
              <span className={`w-1.5 h-1.5 rounded-full ${stats.isRunning ? 'bg-green-400' : 'bg-gray-500'}`} />
              {stats.isRunning ? 'Running' : 'Stopped'}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={handleTest}
            disabled={testing || dirty || saving || !config.telegram.chatId}
            title={dirty ? 'Save your changes first — the test uses the saved settings' : undefined}
            variant="secondary" size="md" className="font-medium"
          >
            {testing ? 'Sending...' : 'Send Test'}
          </Button>
          <SaveBar dirty={dirty} saving={saving} onSave={submit} onDiscard={reset} saveWhenClean />
        </div>
      </div>

      {refreshError && (
        <div className="p-3 rounded-lg bg-yellow-900/50 border border-yellow-700 text-yellow-200 flex items-center justify-between gap-3">
          <span>Settings may be out of date: {refreshError}</span>
          <Button
            onClick={() => fetchConfig({ silent: true })}
            disabled={saving}
            variant="warning" size="sm" className="font-medium"
          >
            Refresh
          </Button>
        </div>
      )}

      {/* Stats bar */}
      {stats && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4" role="group" aria-label="Notification statistics">
          <div className="bg-gray-800 rounded-lg p-4" role="group" aria-label="Messages Sent">
            <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Messages Sent</div>
            <div className="text-2xl font-semibold tabular-nums">{stats.sent}</div>
          </div>
          <div className="bg-gray-800 rounded-lg p-4" role="group" aria-label="Errors">
            <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Errors</div>
            <div className={`text-2xl font-semibold tabular-nums ${stats.errors > 0 ? 'text-red-400' : ''}`}>{stats.errors}</div>
          </div>
          <div className="bg-gray-800 rounded-lg p-4" role="group" aria-label="Queue Depth">
            <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Queue Depth</div>
            <div className="text-2xl font-semibold tabular-nums">{stats.queueDepth}</div>
          </div>
          <div className="bg-gray-800 rounded-lg p-4" role="group" aria-label="Last Sent">
            <div className="text-xs text-gray-400 uppercase tracking-wider mb-1">Last Sent</div>
            <div className="text-sm font-medium mt-1">
              {stats.lastSentAt ? formatDateTime(stats.lastSentAt, 'local') : 'Never'}
            </div>
          </div>
        </div>
      )}

      {/* Two-column layout */}
      <fieldset disabled={saving} className="min-w-0 grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Left column: Connection setup + Timing */}
        <div className="space-y-6">
          {/* Telegram Setup */}
          <div className="bg-gray-800 rounded-lg p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold">Connection</h2>
              <label htmlFor="enable-notifications" className="relative inline-flex items-center cursor-pointer">
                <input
                  id="enable-notifications"
                  type="checkbox"
                  checked={config.enabled}
                  onChange={e => setField('enabled', e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-600 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-blue-400 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-600" />
                <span className="ml-3 text-sm font-medium">Enable notifications</span>
              </label>
            </div>
            <p className="text-gray-400 text-sm mb-5">
              Create a bot with{' '}
              <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300">@BotFather</a>
              {' '}and get your chat ID from{' '}
              <a href="https://t.me/userinfobot" target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300">@userinfobot</a>.
            </p>

            <div className="space-y-4">
              <div>
                <FormInput
                  label="Bot Token"
                  density="standard"
                  id="bot-token"
                  type="password"
                  value={rawToken}
                  onChange={value => setField('rawToken', value)}
                  placeholder={config.telegram.botToken || 'Enter bot token from @BotFather'}
                  hint={config.telegram.botToken && !rawToken && 'Token configured (masked). Enter a new value to change.'}
                />
              </div>
              <FormInput
                id="chat-id"
                label="Chat ID"
                density="standard"
                value={config.telegram.chatId}
                onChange={chatId => setField('telegram', prev => ({ ...prev, chatId }))}
                placeholder="Your Telegram chat ID"
              />
            </div>
          </div>

          {/* Timing */}
          <div className="bg-gray-800 rounded-lg p-6">
            <h2 className="text-lg font-semibold mb-4">Timing</h2>
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <DurationInput
                  label="Batch Window"
                  hint="Batch rapid events over 1 second to 5 minutes"
                  value={config.rateLimitMs}
                  onChange={value => setField('rateLimitMs', value)}
                />
                <FormInput
                  id="daily-summary-hour"
                  label="Daily Summary Hour"
                  density="standard"
                  type="number"
                  value={config.dailySummaryHour}
                  onChange={value => setField('dailySummaryHour', Math.trunc(value))}
                  min={0}
                  max={23}
                  hint={`Hour (0-23) for daily summary (server time, ${config.timezone || 'timezone unavailable'})`}
                />
              </div>

              {/* Quiet hours */}
              <div>
                <div className="flex items-center gap-3 mb-3">
                  <label htmlFor="quiet-hours-enabled" className="relative inline-flex items-center cursor-pointer">
                    <input
                      id="quiet-hours-enabled"
                      type="checkbox"
                      checked={config.quietHours.enabled}
                      onChange={e => setField('quietHours', prev => ({ ...prev, enabled: e.target.checked }))}
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-gray-600 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-blue-400 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-600" />
                    <span className="ml-3 text-sm font-medium">Quiet Hours</span>
                  </label>
                  <span className="text-xs text-gray-400">(enabled critical events still sent)</span>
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
                      onChange={value => setField('quietHours', prev => ({ ...prev, start: Math.trunc(value) }))}
                      min={0}
                      max={23}
                    />
                    <FormInput
                      id="quiet-hours-end"
                      label="End Hour"
                      density="standard"
                      type="number"
                      value={config.quietHours.end}
                      onChange={value => setField('quietHours', prev => ({ ...prev, end: Math.trunc(value) }))}
                      min={0}
                      max={23}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Right column: Event Filters */}
        <div className="bg-gray-800 rounded-lg p-6">
          <h2 className="text-lg font-semibold mb-4">Event Filters</h2>
          <div className="space-y-5">
            {Object.entries(EVENT_GROUPS).map(([group, events]) => (
              <div key={group}>
                <h4 className="text-sm font-medium text-gray-400 uppercase tracking-wider mb-2">{group === 'Critical' ? 'Critical events (always sent, even during quiet hours, when enabled)' : group}</h4>
                {group === 'Critical' && (
                  <p className="mb-2 text-xs text-gray-400">Sentinel critical alerts and fatal errors also bypass quiet hours. Notification delivery must be enabled and configured; event filters still apply.</p>
                )}
                <div className="grid grid-cols-2 gap-2">
                  {events.map(evt => (
                    <label key={evt.key} className="flex items-center gap-2 text-sm cursor-pointer hover:text-white text-gray-300">
                      <input
                        type="checkbox"
                        checked={config.events[evt.key] !== false}
                        onChange={e => updateEvent(evt.key, e.target.checked)}
                        className="w-4 h-4 rounded-sm bg-gray-700 border-gray-600 text-blue-600 focus:ring-blue-500 focus:ring-offset-0"
                      />
                      {evt.label}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </fieldset>
    </div>
  )
}

export default NotificationsConfig
