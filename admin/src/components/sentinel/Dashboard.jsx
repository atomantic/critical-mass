import { plural } from '../../utils/plural.mjs'
import { formatDateTime } from '../../utils/format.mjs'
import Button from '../ui/Button'
import { useState, useEffect, useCallback, useRef } from 'react'
import { DurationInput, FormInput } from '../ui/FormControls'
import SaveBar from '../ui/SaveBar'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import DestructiveConfirmation from '../ui/DestructiveConfirmation'
import useSentinelSocket from '../../hooks/useSentinelSocket'
import useRealtimeRefresh from '../../hooks/useRealtimeRefresh'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { completePagedItems } from '../../utils/pagedList.mjs'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { useNotify } from '../useToast'

const TOUCH_BTN = 'min-h-11 min-w-11 shrink-0 inline-flex items-center justify-center'

const SEVERITY_COLORS = {
  critical: 'bg-red-900/50 border-red-700 text-red-200',
  warning: 'bg-yellow-900/50 border-yellow-700 text-yellow-200',
  info: 'bg-blue-900/50 border-blue-700 text-blue-200',
}

const SEVERITY_BADGES = {
  critical: 'bg-red-600 text-white',
  warning: 'bg-yellow-600 text-black',
  info: 'bg-blue-600 text-white',
}

const KEYWORD_LEVELS = { critical: 'Critical', warning: 'Warning', info: 'Info' }
function settingsDraft(config) {
  return {
    pollIntervalMs: config.pollIntervalMs,
    maxAlerts: String(config.maxAlerts),
    aiEnabled: config.aiClassification.enabled,
    maxPerHour: String(config.aiClassification.maxPerHour),
    ...Object.fromEntries(Object.keys(KEYWORD_LEVELS).map(key => {
      const words = config.keywords[key]
      return [key, Array.isArray(words) ? words.join('\n') : '']
    })),
  }
}

function SentinelSettings({ config, blocked, saveConfig }) {
  const [error, setError] = useState('')
  const saved = settingsDraft(config)

  const save = async (draft, baseline) => {
    const updates = {}
    if (draft.pollIntervalMs !== baseline.pollIntervalMs) updates.pollIntervalMs = draft.pollIntervalMs
    if (draft.maxAlerts !== baseline.maxAlerts) updates.maxAlerts = Number(draft.maxAlerts)
    if (draft.aiEnabled !== baseline.aiEnabled || draft.maxPerHour !== baseline.maxPerHour) {
      updates.aiClassification = {
        ...(draft.aiEnabled !== baseline.aiEnabled && { enabled: draft.aiEnabled }),
        ...(draft.maxPerHour !== baseline.maxPerHour && { maxPerHour: Number(draft.maxPerHour) }),
      }
    }
    const keywords = Object.keys(KEYWORD_LEVELS)
      .filter(key => draft[key] !== baseline[key])
      .map(key => [key, draft[key].split(/[,\n]/).map(word => word.trim()).filter(Boolean)])
    if (keywords.length) updates.keywords = Object.fromEntries(keywords)

    const confirmed = await saveConfig(updates, { throwOnError: true })
    if (!confirmed) throw new Error('Configuration changes are paused. Try again once status is available.')
    return settingsDraft(confirmed)
  }

  const { draft, setField, dirty, saving, reset, submit } = useDraftConfig({ saved, save })
  const edit = (key, value) => {
    setError('')
    setField(key, value)
  }

  const handleSubmit = event => {
    event.preventDefault()
    if (blocked || !dirty) return
    const interval = draft.pollIntervalMs
    if (interval !== saved.pollIntervalMs && (
      !Number.isInteger(interval) || interval < 60_000 || interval > 86_400_000
    )) {
      setError('Poll Interval must be between 1 minute and 24 hours.')
      return
    }
    setError('')
    return submit()
  }

  return (
    <details className="bg-gray-800 rounded-lg p-4 border border-gray-700">
      <summary className="cursor-pointer text-lg font-semibold text-white">Sentinel Settings</summary>
      <form onSubmit={handleSubmit} className="mt-3">
        <fieldset disabled={blocked || saving} className="min-w-0 space-y-4 disabled:opacity-70">
          <div className="grid gap-3 sm:grid-cols-2">
            <DurationInput
              label="Poll Interval"
              hint="1 minute to 24 hours"
              value={draft.pollIntervalMs}
              onChange={value => edit('pollIntervalMs', value)}
            />
            <FormInput
              label="Max Alerts Retained"
              type="number" min={1} max={5000} step={1} required rawNumber
              value={draft.maxAlerts}
              onChange={value => edit('maxAlerts', value)}
            />
            <label className="flex items-center gap-2 text-sm text-gray-300">
              <input
                type="checkbox"
                checked={draft.aiEnabled}
                onChange={event => edit('aiEnabled', event.target.checked)}
              />
              AI Classification
            </label>
            <FormInput
              label="Max AI Classifications / Hour"
              type="number" min={0} max={1000} step={1} required rawNumber
              value={draft.maxPerHour}
              onChange={value => edit('maxPerHour', value)}
            />
          </div>
          <fieldset className="min-w-0">
            <legend className="text-sm font-medium text-gray-300">Keywords</legend>
            <p className="mb-2 text-xs text-gray-400">Separate keywords with commas or new lines.</p>
            <div className="grid gap-3 sm:grid-cols-3">
              {Object.entries(KEYWORD_LEVELS).map(([severity, label]) => (
                <FormInput
                  key={severity}
                  label={label}
                  multiline rows={3}
                  value={draft[severity]}
                  onChange={value => edit(severity, value)}
                />
              ))}
            </div>
          </fieldset>
          <SaveBar
            dirty={dirty}
            saving={saving}
            disabled={blocked}
            saveLabel="Save Settings"
            onDiscard={() => { reset(); setError('') }}
            size="compact"
            touchTarget="always"
          />
        </fieldset>
        {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
      </form>
    </details>
  )
}

export default function SentinelDashboard() {
  const { connected } = useSentinelSocket()
  const [status, setStatus] = useState(null)
  const [statusError, setStatusError] = useState(null)
  // The alert list remembers which filter it answers, so a filter switch never
  // shows the previous filter's alerts (or a failed read) as the new selection.
  const [alertsView, setAlertsView] = useState(null)
  const [alertsError, setAlertsError] = useState(null)
  const [filter, setFilter] = useState('all')
  const [polling, setPolling] = useState(false)
  const notify = useNotify()
  const [configWritePending, setConfigWritePending] = useState(false)
  const configWriteActive = useRef(false)
  const confirmedConfig = useRef(null)
  const configReadbackRequired = useRef(false)
  const [configUncertain, setConfigUncertain] = useState(false)
  const [configWarning, setConfigWarning] = useState(null)
  const configWriteBlocked = configWritePending || configUncertain
  // The poll, socket alerts, filter switches and post-action refreshes overlap;
  // only the newest read of each snapshot may commit.
  const [statusOwner] = useState(createRequestOwner)
  const [alertsOwner] = useState(createRequestOwner)
  const alerts = alertsView?.filter === filter ? alertsView.alerts : null

  const [confirmation, setConfirmation] = useState(null)
  const [confirmationError, setConfirmationError] = useState('')

  // New feed form
  const [newFeedName, setNewFeedName] = useState('')
  const [newFeedUrl, setNewFeedUrl] = useState('')

  const fetchStatus = useCallback(async () => {
    const { token, data, error } = await statusOwner.read('/api/sentinel/status')
    if (!statusOwner.owns(token)) return null
    if (data?.success === false || !Array.isArray(data?.config?.feeds)) {
      setStatusError(error || 'Could not load Sentinel status.')
      return null
    }
    confirmedConfig.current = data.config
    setStatusError(null)
    setStatus(data)
    if (configReadbackRequired.current) {
      configReadbackRequired.current = false
      setConfigUncertain(false)
    }
    return data.config
  }, [statusOwner])

  const fetchAlerts = useCallback(async () => {
    const url = filter !== 'all' ? `/api/sentinel/alerts?severity=${filter}` : '/api/sentinel/alerts'
    const { token, signal, data, error } = await alertsOwner.read(url)
    if (!alertsOwner.owns(token)) return
    if (!Array.isArray(data?.items)) {
      setAlertsError(error || 'Could not load alerts.')
      return
    }
    let items
    try {
      items = await completePagedItems(url, data, { signal })
    } catch {
      if (alertsOwner.owns(token)) setAlertsError('Could not load alerts.')
      return
    }
    if (!alertsOwner.owns(token)) return
    setAlertsError(null)
    setAlertsView({ filter, alerts: items })
  }, [filter, alertsOwner])

  // `throwOnError` lets a confirmation dialog own the failure message instead of a toast.
  const request = async (label, send, { throwOnError = false } = {}) => {
    const result = await send()
    if (result.ok) return result.data || true
    const message = `${label}: ${result.error}`
    if (throwOnError) throw new Error(message)
    notify('error', message)
    return false
  }

  useEffect(() => {
    setAlertsError(null)
  }, [fetchStatus, fetchAlerts, statusOwner, alertsOwner])
  // One read per filter/owner, then re-read when the gateway reports a new
  // alert or a status change (poll finished, dismiss, clear) (#1880).
  useEffect(() => {
    fetchStatus()
    fetchAlerts()
    return () => {
      statusOwner.invalidate()
      alertsOwner.invalidate()
    }
  }, [fetchStatus, fetchAlerts, statusOwner, alertsOwner])
  useRealtimeRefresh({
    events: ['sentinel:alert', 'sentinel:status'],
    rooms: ['sentinel'],
    onRefresh: () => { fetchStatus(); fetchAlerts() },
  })

  const handleForcePoll = async () => {
    setPolling(true)
    try {
      if (await request('Could not poll feeds', () => apiPost('/api/sentinel/poll'))) {
        await fetchAlerts()
        await fetchStatus()
      }
    } finally {
      setPolling(false)
    }
  }

  const handleDismiss = async (alertId) => {
    if (await request('Could not dismiss alert', () => apiPost(`/api/sentinel/dismiss/${alertId}`))) {
      setAlertsView(prev => prev && { ...prev, alerts: prev.alerts.map(a => a.id === alertId ? { ...a, dismissed: true } : a) })
      fetchStatus()
    }
  }

  const handleClearAll = async () => {
    await request('Could not clear alerts', () => apiDelete('/api/sentinel/alerts'), { throwOnError: true })
    alertsOwner.invalidate()
    setAlertsView({ filter, alerts: [] })
    fetchStatus()
  }

  // Config writes can save successfully even when the subsequent alert-state
  // save fails. Keep that warning separate from whether the config was saved.
  const saveConfig = async (updates, options) => {
    if (configWriteActive.current || configReadbackRequired.current) return null
    configWriteActive.current = true
    setConfigWritePending(true)
    try {
      const result = await apiPut('/api/sentinel/config', updates).catch(error => ({ ok: false, status: 0, error: error.message }))
      const saved = result.ok || (result.data?.persistence?.configSaved === true && Array.isArray(result.data?.config?.feeds))
      // Revoke reads started before the outcome, including polls during the PUT.
      statusOwner.invalidate()
      if (result.data?.persistence?.alertStateSaved === false || (!result.ok && result.data?.persistence?.configSaved === true)) {
        setConfigWarning(result.data?.error || 'Configuration saved, but Sentinel alert state could not be written.')
      }
      if (saved) {
        const previous = confirmedConfig.current
        const confirmed = result.data?.config || {
          ...previous,
          ...updates,
          ...(updates.keywords && { keywords: { ...previous?.keywords, ...updates.keywords } }),
          ...(updates.aiClassification && { aiClassification: { ...previous?.aiClassification, ...updates.aiClassification } }),
        }
        confirmedConfig.current = confirmed
        setStatus(prev => ({ ...prev, config: confirmed }))
        await fetchStatus()
        return confirmedConfig.current
      }
      // A validation/auth rejection did not save. Transport/server failures may
      // have persisted the replacement list: a readback must own the next write.
      const rejected = result.data?.persistence?.configSaved === false || (result.data?.persistence?.configSaved !== true && result.status >= 400 && result.status < 500)
      if (!rejected) {
        configReadbackRequired.current = true
        setConfigUncertain(true)
        await fetchStatus()
      }
      const message = describeMutationFailure(result, 'Could not update Sentinel configuration')
      if (options?.throwOnError) throw new Error(message)
      notify('error', message)
      return null
    } finally {
      configWriteActive.current = false
      setConfigWritePending(false)
    }
  }

  const handleToggleEnabled = async () => {
    await saveConfig({ enabled: !status?.config?.enabled })
  }

  const handleStart = async () => {
    if (await request('Could not start Sentinel', () => apiPost('/api/sentinel/start'))) await fetchStatus()
  }

  const handleStop = async () => {
    if (await request('Could not stop Sentinel', () => apiPost('/api/sentinel/stop'))) await fetchStatus()
  }

  const updateFeeds = (feeds, options) => saveConfig({ feeds }, options)

  const handleAddFeed = async () => {
    // Feeds are saved as a whole list; without the loaded list this would
    // replace every configured feed with the new one.
    if (!status?.config || !newFeedName.trim() || !newFeedUrl.trim()) return
    if (await updateFeeds([...(status?.config?.feeds || []), { name: newFeedName.trim(), url: newFeedUrl.trim(), enabled: true }])) {
      setNewFeedName('')
      setNewFeedUrl('')
    }
  }

  const handleToggleFeed = async (index) => {
    const feeds = [...(status?.config?.feeds || [])]
    if (!feeds[index]) return
    feeds[index] = { ...feeds[index], enabled: !feeds[index].enabled }
    await updateFeeds(feeds)
  }

  const handleRemoveFeed = async () => {
    const feeds = status?.config?.feeds || []
    const index = feeds.findIndex(feed => feed.name === confirmation.feed.name && feed.url === confirmation.feed.url)
    if (index < 0) throw new Error('This feed has changed. Cancel and try again.')
    if (!(await updateFeeds(feeds.filter((_, i) => i !== index), { throwOnError: true }))) throw new Error('Feeds are being saved. Please try again.')
  }

  const requestClearAll = async () => {
    setConfirmationError('')
    // Clear deletes every severity, so count the unfiltered collection.
    try {
      const { ok, data } = await apiGet('/api/sentinel/alerts')
      if (!ok) throw new Error('Unable to load alerts. Please try again.')
      const all = await completePagedItems('/api/sentinel/alerts', data)
      setConfirmation({ kind: 'alerts', count: all.length, active: all.filter(alert => !alert.dismissed).length })
    } catch {
      setConfirmationError('Unable to load alerts. Please try again before clearing them.')
    }
  }

  const serviceEnabled = !!status?.config?.enabled
  const stateLabel = !status
    ? (statusError ? 'Status unavailable' : 'Loading...')
    : !serviceEnabled
    ? 'Disabled'
    : status?.feedState === 'no-feeds'
      ? 'Enabled — no feeds configured'
      : status?.running ? 'Running' : 'Stopped'

  return (
    <div className="space-y-6">
      {confirmation && (
        <DestructiveConfirmation
          title={confirmation.kind === 'feed' ? `Remove feed "${confirmation.feed.name}"?` : `Clear all ${plural(confirmation.count, 'alert')}?`}
          confirmLabel={confirmation.kind === 'feed' ? 'Remove feed' : 'Clear alerts'}
          onClose={() => setConfirmation(null)}
          onConfirm={confirmation.kind === 'feed' ? handleRemoveFeed : handleClearAll}
        >
          {confirmation.kind === 'feed' ? `The saved feed ${confirmation.feed.name} (${confirmation.feed.url}) will be removed. This cannot be undone.` : `${plural(confirmation.count, 'alert')} will be permanently deleted, including ${confirmation.active} undismissed. This cannot be undone.`}
        </DestructiveConfirmation>
      )}
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">News Sentinel</h1>
        <div className="flex items-center gap-2">
          <span className={`w-2 h-2 rounded-full ${connected ? 'bg-green-500' : 'bg-red-500'}`} />
          <span className={`text-xs ${connected ? 'text-green-400' : 'text-red-400'}`}>
            {connected ? 'Live' : 'Offline'}
          </span>
        </div>
      </div>

      {/* Status + Controls */}
      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full ${status?.running ? 'bg-green-500 animate-pulse' : 'bg-gray-500'}`} />
            <span className={status?.running ? 'text-green-400' : 'text-gray-400'}>
              {stateLabel}
            </span>
          </div>

          {status && (
            <div className="text-sm text-gray-400 space-x-4">
              <span>Polls: {status.pollCount || 0}</span>
              <span>Alerts: {status.totalAlerts || 0}</span>
              <span>Active: {status.activeAlerts || 0}</span>
              <span>Last poll: {status.lastPollAt ? formatDateTime(status.lastPollAt, 'local') : '-'}</span>
              <span>Last successful fetch: {status.lastSuccessfulFetchAt ? formatDateTime(status.lastSuccessfulFetchAt, 'local') : '-'}</span>
            </div>
          )}

          {(status?.feedState === 'unavailable' || status?.feedState === 'degraded') && (
            <span className={`text-sm px-2 py-0.5 rounded-sm ${status.feedState === 'unavailable' ? 'bg-red-900 text-red-200' : 'bg-yellow-900 text-yellow-200'}`}>
              {status.feedState === 'unavailable' ? 'Feeds unavailable' : 'Feeds degraded'}: {status.failedFeeds}/{status.enabledFeeds} failed
            </span>
          )}

          <div className="ml-auto flex flex-wrap gap-2">
            {status?.running ? (
              <Button onClick={handleStop} variant="destructive" size="compact" touchTarget="always" className="shrink-0">
                Stop
              </Button>
            ) : (
              <Button
                onClick={handleStart}
                disabled={!serviceEnabled}
                title={serviceEnabled ? undefined : 'Enable the service first'}
                variant="success" size="compact" touchTarget="always" className="shrink-0"
              >
                Start
              </Button>
            )}
            <Button
              onClick={handleForcePoll}
              disabled={polling}
              variant="primary" size="compact" touchTarget="always" className="shrink-0"
            >
              {polling ? 'Polling...' : 'Force Poll'}
            </Button>
            <Button
              onClick={handleToggleEnabled}
              disabled={!status?.config || configWriteBlocked}
              variant={status?.config?.enabled ? 'warning' : 'secondary'} size="compact" touchTarget="always" className="shrink-0"
            >
              {serviceEnabled ? 'Disable service' : 'Enable service'}
            </Button>
          </div>
        </div>
        {statusError && (
          <div role="alert" className="mt-3 flex items-center justify-between gap-2 text-sm text-red-400">
            <span>{status ? `${statusError} Showing the last loaded status.` : statusError}</span>
            <Button onClick={fetchStatus} variant="secondary" size="compact" touchTarget="always" className="shrink-0">
              Retry
            </Button>
          </div>
        )}
        <p className="mt-3 text-xs text-gray-400">
          Enable turns the service on and saves that choice; Start/Stop runs or pauses polling now.
        </p>
      </div>

      {configWarning && <p role="alert" className="text-yellow-300">{configWarning}</p>}
      {configUncertain && (
        <p role="alert" className="text-yellow-300">
          Configuration save outcome is unknown. Configuration changes are paused until status can be read back.
        </p>
      )}

      {status?.config?.aiClassification && status.config.keywords && (
        <SentinelSettings config={status.config} blocked={configWriteBlocked} saveConfig={saveConfig} />
      )}

      {/* Feed Configuration */}
      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <h2 className="text-lg font-semibold text-white mb-3">RSS Feeds</h2>
        <div className="space-y-2 mb-4">
          {(status?.config?.feeds || []).map((feed, i) => (
            <div key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-gray-900/50 rounded-sm p-2">
              <button
                role="switch"
                aria-checked={feed.enabled}
                aria-label={`Enable ${feed.name} feed`}
                onClick={() => handleToggleFeed(i)}
                disabled={configWriteBlocked}
                className={`${TOUCH_BTN}`}
              >
                <span className={`block w-8 h-5 rounded-full relative transition-colors ${feed.enabled ? 'bg-green-600' : 'bg-gray-600'}`}>
                  <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-transform ${feed.enabled ? 'left-3.5' : 'left-0.5'}`} />
                </span>
              </button>
              <span className="text-sm text-white font-medium min-w-0 flex-1 sm:flex-none sm:min-w-[120px] wrap-break-word">{feed.name}</span>
              <span className="order-last basis-full sm:order-0 sm:basis-0 text-xs text-gray-400 truncate min-w-0 sm:flex-1">{feed.url}</span>
              <Button aria-label={`Remove ${feed.name} feed`} onClick={() => setConfirmation({ kind: 'feed', feed: { ...feed } })} disabled={configWriteBlocked} variant="quiet-danger" size="xs" touchTarget="always" className="shrink-0">Remove</Button>
            </div>
          ))}
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            aria-label="Feed name"
            type="text"
            value={newFeedName}
            onChange={e => setNewFeedName(e.target.value)}
            placeholder="Feed name"
            className="px-3 py-1.5 bg-gray-900 border border-gray-600 rounded-sm text-sm text-white w-full min-w-0 sm:w-40"
          />
          <input
            aria-label="RSS feed URL"
            type="text"
            value={newFeedUrl}
            onChange={e => setNewFeedUrl(e.target.value)}
            placeholder="RSS feed URL"
            className="px-3 py-1.5 bg-gray-900 border border-gray-600 rounded-sm text-sm text-white w-full min-w-0 sm:flex-1"
          />
          <Button
            onClick={handleAddFeed}
            disabled={configWriteBlocked || !status?.config || !newFeedName.trim() || !newFeedUrl.trim()}
            variant="success" size="compact" touchTarget="always"
          >
            Add Feed
          </Button>
        </div>
      </div>

      {confirmationError && <p role="alert" className="text-red-300">{confirmationError}</p>}

      {/* Alerts */}
      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold text-white">Alerts</h2>
          <div className="flex items-center gap-2">
            <select
              aria-label="Alert filter"
              value={filter}
              onChange={e => setFilter(e.target.value)}
              className="bg-gray-900 border border-gray-600 rounded-sm text-sm text-white px-2 py-1"
            >
              <option value="all">All</option>
              <option value="critical">Critical</option>
              <option value="warning">Warning</option>
              <option value="info">Info</option>
            </select>
            {alerts?.length > 0 && (
              <Button onClick={requestClearAll} variant="quiet-danger" size="xs" touchTarget="always" className="shrink-0">
                Clear all alerts
              </Button>
            )}
          </div>
        </div>

        {alertsError && (
          <div role="alert" className="flex items-center justify-between gap-2 mb-3 text-sm text-red-400">
            <span>{alerts ? `${alertsError} Showing the last loaded alerts.` : alertsError}</span>
            <Button onClick={fetchAlerts} variant="secondary" size="compact" touchTarget="always" className="shrink-0">
              Retry
            </Button>
          </div>
        )}
        {!alerts ? (
          !alertsError && <div className="text-gray-400 text-center py-8">Loading...</div>
        ) : alerts.length === 0 ? (
          <div className="text-gray-400 text-center py-8">No alerts yet. Enable the service, add at least one RSS feed, then Start.</div>
        ) : (
          <div className="space-y-3">
            {alerts.map(alert => (
              <div
                key={alert.id}
                className={`rounded-lg p-4 border ${SEVERITY_COLORS[alert.severity] || SEVERITY_COLORS.info} ${alert.dismissed ? 'opacity-50' : ''}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <span className={`px-2 py-0.5 rounded-sm text-xs font-bold ${SEVERITY_BADGES[alert.severity] || SEVERITY_BADGES.info}`}>
                        {alert.severity?.toUpperCase()}
                      </span>
                      {alert.category && alert.category !== 'unknown' && (
                        <span className="px-2 py-0.5 rounded-sm text-xs bg-gray-700 text-gray-300">
                          {alert.category.replace(/_/g, ' ')}
                        </span>
                      )}
                      <span className="text-xs text-gray-400">{alert.source}</span>
                      <span className="text-xs text-gray-400">{alert.publishedAt ? formatDateTime(alert.publishedAt, 'local') : '-'}</span>
                    </div>
                    <h3 className="font-medium mb-1">
                      {/^https?:\/\//i.test(alert.sourceUrl || '') ? (
                        <a href={alert.sourceUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">
                          {alert.title}
                        </a>
                      ) : alert.title}
                    </h3>
                    {alert.summary && <p className="text-sm opacity-80 mb-1">{alert.summary}</p>}
                    {alert.suggestedAction && (
                      <p className="text-sm font-medium mt-1">Action: {alert.suggestedAction}</p>
                    )}
                    {alert.matchedKeywords?.length > 0 && (
                      <div className="flex gap-1 mt-1 flex-wrap">
                        {alert.matchedKeywords.map((kw, i) => (
                          <span key={i} className="px-1.5 py-0.5 bg-gray-700/50 rounded-sm text-xs text-gray-400">{kw}</span>
                        ))}
                      </div>
                    )}
                  </div>
                  {!alert.dismissed && (
                    <Button
                      onClick={() => handleDismiss(alert.id)}
                      variant="quiet" size="xs" touchTarget="always" className="shrink-0"
                      title="Dismiss"
                    >
                      Dismiss
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
