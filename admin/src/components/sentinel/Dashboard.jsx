import RetryBanner from '../ui/RetryBanner'
import LoadingState from '../ui/LoadingState'
import EmptyState from '../ui/EmptyState'
import { plural } from '../../utils/plural.mjs'
import { formatDateTime } from '../../utils/format.mjs'
import Button from '../ui/Button'
import StatusBadge from '../ui/StatusBadge'
import ToggleSwitch from '../ui/ToggleSwitch'
import { DARK_SURFACE_TOKENS } from '../ui/contrastTokens.mjs'
import StatusAlert from '../ui/StatusAlert'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import PageHeader from '../ui/PageHeader'
import Card from '../ui/Card'
import PanelErrorBoundary from '../ui/PanelErrorBoundary'
import ServiceStatusBar from '../ui/ServiceStatusBar'
import WorkspaceTabs from '../ui/WorkspaceTabs'
import VirtualizedList from '../ui/VirtualizedList'
import useServiceAction from '../../hooks/useServiceAction'
import { useQueryTab } from '../../hooks/useQueryTab'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DurationInput, FormFieldset, FormInput, FormSelect } from '../ui/FormControls'
import StickySaveBar from '../ui/StickySaveBar'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import DestructiveConfirmation from '../ui/DestructiveConfirmation'
import { useRealtimeConnection } from '../../hooks/useRealtimeConnection'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { useNotify } from '../useToast'
import { Link } from '../../lib/router'
import {
  MAX_VISIBLE_FUND_CHIPS,
  fundDashboardPath,
  getFundExchange,
  getFundKey,
  getFundPair,
  isRunningFund,
  matchAlertToFunds,
} from '../../utils/sentinelFundMatcher.mjs'
import { SENTINEL_EVENTS, alertPageUrl, useSentinelContext } from './SentinelContext'
import { fetchAlertPages } from './fetchAlertPages'
import SentinelProvider from './SentinelProvider'
import {
  sentinel as sentinelSection,
  SENTINEL_POLL_INTERVAL_BOUNDS,
  SENTINEL_MAX_ALERTS_BOUNDS,
} from '../../../../shared/settings-sections.mjs'

const SENTINEL_TAB_IDS = Object.freeze(['alerts', 'settings'])
const EMPTY_FUNDS = Object.freeze([])
const EMPTY_FEEDS = Object.freeze([])

function shallowEqualFeed(a, b) {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) {
      return false
    }
  }
  return true
}

const SEVERITY_COLORS = {
  critical: 'bg-red-900/50 border-red-700 border-l-4 border-l-red-500 text-red-200',
  warning: 'bg-yellow-900/50 border-yellow-700 border-l-4 border-l-yellow-500 text-yellow-200',
  info: 'bg-blue-900/50 border-blue-700 border-l-4 border-l-blue-400 text-blue-200',
}

const SEVERITY_TONES = {
  critical: 'closed',
  warning: 'draining',
  info: 'info',
}

const KEYWORD_LEVELS = { critical: 'Critical', warning: 'Warning', info: 'Info' }
const pollBounds = SENTINEL_POLL_INTERVAL_BOUNDS
const alertBounds = SENTINEL_MAX_ALERTS_BOUNDS
const aiRule = sentinelSection.schema.aiClassification.fields.maxPerHour
function settingsDraft(config) {
  if (!config?.aiClassification || !config.keywords) return null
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

function SentinelSettings({
  draft,
  saved,
  dirty,
  saving,
  blocked,
  pollIntervalError,
  onEdit,
  onReset,
  onSubmit,
  aiLastError,
  aiLastErrorAt,
  aiLastSuccessAt,
  aiReadiness,
}) {
  const handleSubmit = event => {
    event.preventDefault()
    if (blocked || !dirty) return
    const interval = draft.pollIntervalMs
    if (interval !== saved.pollIntervalMs && (
      !Number.isInteger(interval) || interval < pollBounds.min || interval > pollBounds.max
    )) {
      onSubmit({ pollIntervalError: 'Poll Interval must be between 1 minute and 24 hours.' })
      return
    }
    return onSubmit()
  }

  return (
    <Card as="section" border={dirty ? 'border-amber-500/60' : 'border-gray-700'}>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <h2 className="text-lg font-semibold text-white">Sentinel Settings</h2>
        {dirty && (
          <StatusBadge tone="warning" appearance="soft" size="pill">
            Modified
          </StatusBadge>
        )}
      </div>
      <form onSubmit={handleSubmit} className="space-y-4">
        <FormFieldset
          legend="Sentinel settings"
          legendClassName="sr-only"
          disabled={blocked || saving}
          className="space-y-4 disabled:opacity-70"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <DurationInput
              label="Poll Interval"
              hint="1 minute to 24 hours"
              error={pollIntervalError}
              errorRole="alert"
              value={draft.pollIntervalMs}
              onChange={value => onEdit('pollIntervalMs', value)}
            />
            <FormInput
              label="Max Alerts Retained"
              type="number" min={alertBounds.min} max={alertBounds.max} step={1} required rawNumber
              value={draft.maxAlerts}
              onChange={value => onEdit('maxAlerts', value)}
            />
            <ToggleSwitch
              label="AI Classification"
              checked={draft.aiEnabled}
              onChange={checked => onEdit('aiEnabled', checked)}
            />
            {draft.aiEnabled && (
              <FormInput
                label="Max AI Classifications / Hour"
                type="number" min={aiRule.min} max={aiRule.max} step={1} required rawNumber
                value={draft.maxPerHour}
                onChange={value => onEdit('maxPerHour', value)}
              />
            )}
            {draft.aiEnabled && aiReadiness && (
              aiReadiness.ready ? (
                <StatusAlert tone="success" variant="inline" className="text-xs sm:col-span-full">
                  AI provider ready: <span className="font-medium text-white">{aiReadiness.providerName}</span>{' '}
                  (<code className="text-gray-200">{aiReadiness.defaultModel}</code>)
                </StatusAlert>
              ) : (
                <StatusAlert tone="warning" variant="banner" size="compact" className="sm:col-span-full">
                  {aiReadiness.providerName
                    ? `${aiReadiness.providerName}: ${formatOperatorErrorText(aiReadiness.reason || 'AI provider is not ready')}.`
                    : `${formatOperatorErrorText(aiReadiness.reason || 'No enabled API provider is configured')}.`}{' '}
                  <Link to="/ai" className="text-blue-300 hover:text-blue-200 underline font-medium">
                    Configure AI Providers
                  </Link>
                </StatusAlert>
              )
            )}
            {!saved.aiEnabled ? null : aiLastError ? (
              <p className="text-xs text-yellow-300 sm:col-span-full">
                Last AI classification failed ({formatOperatorErrorText(aiLastError)}){aiLastErrorAt ? ` at ${new Date(aiLastErrorAt).toLocaleString()}` : ''}. Alerts keep keyword severity.
              </p>
            ) : aiLastSuccessAt ? (
              <p className="text-xs text-gray-400 sm:col-span-full">
                Last AI classification succeeded at {new Date(aiLastSuccessAt).toLocaleString()}.
              </p>
            ) : null}
          </div>
          <fieldset className="min-w-0">
            <legend className="text-sm font-medium text-gray-300">Keywords</legend>
            <p className="mb-2 text-xs text-gray-400">Separate keywords with commas or new lines.</p>
            <div className="grid gap-3 sm:grid-cols-3">
              {Object.entries(KEYWORD_LEVELS).map(([severity, label]) => (
                <FormInput
                  key={severity}
                  label={label}
                  multiline rows={4}
                  value={draft[severity]}
                  onChange={value => onEdit(severity, value)}
                />
              ))}
            </div>
          </fieldset>
        </FormFieldset>
        {/* Outside the fieldset: a disabled fieldset would drop focus from the busy Save button. */}
        <StickySaveBar
          dirty={dirty}
          saving={saving}
          disabled={blocked}
          showDiscard={true}
          saveLabel="Save Settings"
          onDiscard={onReset}
          touchTarget="always"
        />
      </form>
    </Card>
  )
}

function SentinelDashboardContent({ funds = EMPTY_FUNDS }) {
  const {
    status,
    statusError,
    reloadStatus: fetchStatus,
    setStatus,
    invalidateStatus,
    allAlerts,
    alertTotal,
    alertTotalKnown,
    alertSnapshotRevision,
    alertSnapshotEpoch,
    alertsError,
    alertsLoading,
    loadingMore,
    reloadAlerts: fetchAlerts,
    loadMoreAlerts,
    setAlerts,
    registerDashboard,
    subscribeStatusData,
  } = useSentinelContext()
  const connected = useRealtimeConnection()
  const [activeTab, setActiveTab] = useQueryTab(SENTINEL_TAB_IDS, 'alerts')
  const [filter, setFilter] = useState('all')
  const [searchInput, setSearchInput] = useState('')
  const searchInputRef = useRef(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [serverLoadingMore, setServerLoadingMore] = useState(false)
  const [focusedFeedName, setFocusedFeedName] = useState(null)
  const feedRowRefs = useRef(new Map())
  const serverPagesRef = useRef({ key: '', pages: 1 })
  // Set by the Feed settings shortcut until its row has been focused.
  const pendingFeedFocusRef = useRef(false)
  const serverLoadMoreControllerRef = useRef(null)
  const [polling, setPolling] = useState(false)
  const [pollIntervalError, setPollIntervalError] = useState('')
  const notify = useNotify()
  const { isLocked, hasLock, isBusy, hasBusy, runLocked } = useMutationLocks()
  const confirmedConfig = useRef(null)
  const configReadbackRequired = useRef(false)
  const [configUncertain, setConfigUncertain] = useState(false)
  const [configWarning, setConfigWarning] = useState(null)
  const configWriteBlocked = isBusy('config') || configUncertain
  const [togglingFeed, setTogglingFeed] = useState(null)
  const [confirmation, setConfirmation] = useState(null)
  const [confirmationError, setConfirmationError] = useState('')
  const [loadingClearCounts, setLoadingClearCounts] = useState(false)

  // New feed form
  const [newFeedName, setNewFeedName] = useState('')
  const [newFeedUrl, setNewFeedUrl] = useState('')
  const [dismissingAll, setDismissingAll] = useState(false)
  const [showDismissed, setShowDismissed] = useState(false)

  useLayoutEffect(() => registerDashboard(), [registerDashboard])

  useEffect(() => {
    if (status?.config && !configReadbackRequired.current) {
      confirmedConfig.current = status.config
    }
  }, [status])

  useEffect(() => subscribeStatusData(data => {
    confirmedConfig.current = data.config
    if (configReadbackRequired.current) {
      configReadbackRequired.current = false
      setConfigUncertain(false)
    }
  }), [subscribeStatusData])

  useEffect(() => {
    const trimmed = searchInput.trim()
    if (trimmed === searchQuery) return undefined
    const timer = setTimeout(() => setSearchQuery(trimmed), 150)
    return () => clearTimeout(timer)
  }, [searchInput, searchQuery])

  const hasServerFilter = Boolean(searchQuery || sourceFilter || categoryFilter || filter !== 'all')

  const buildFilteredAlertsUrl = useCallback((offset = 0) => {
    const [path, query] = alertPageUrl(offset).split('?')
    const params = new URLSearchParams(query)
    if (filter !== 'all') params.set('severity', filter)
    if (searchQuery) params.set('q', searchQuery)
    if (sourceFilter) params.set('source', sourceFilter)
    if (categoryFilter) params.set('category', categoryFilter)
    return `${path}?${params.toString()}`
  }, [filter, searchQuery, sourceFilter, categoryFilter])

  const serverFilterKey = hasServerFilter ? buildFilteredAlertsUrl(0) : ''

  const cancelServerLoadMore = useCallback(() => {
    serverLoadMoreControllerRef.current?.abort()
    serverLoadMoreControllerRef.current = null
    setServerLoadingMore(false)
  }, [])
  useEffect(() => cancelServerLoadMore, [serverFilterKey, cancelServerLoadMore])

  const {
    data: serverData,
    error: serverError,
    loading: serverLoading,
    reload: reloadFilteredAlerts,
    setData: setServerData,
  } = useOwnedResource(
    options => {
      cancelServerLoadMore()
      if (serverPagesRef.current.key !== serverFilterKey) serverPagesRef.current = { key: serverFilterKey, pages: 1 }
      // A live re-read covers every page already added with Load more.
      return fetchAlertPages(options, serverPagesRef.current.pages, buildFilteredAlertsUrl)
    },
    {
      key: serverFilterKey,
      enabled: hasServerFilter,
      // A dismiss or clear elsewhere reports only `sentinel:status`, so follow
      // it too when it names a revision this list has not read.
      events: SENTINEL_EVENTS,
      rooms: ['sentinel'],
      filter: payload => !Number.isInteger(payload?.alertRevision)
        || payload.alertRevision !== serverData?.snapshotRevision
        || payload.alertEpoch !== serverData?.snapshotEpoch,
      minIntervalMs: 2000,
      refreshOnFocus: false,
      errorMessage: 'Could not load alerts.',
      onData: result => { serverPagesRef.current.pages = result.loadedPages },
    },
  )
  const serverAlerts = serverData?.items ?? null
  const serverTotal = serverData?.total ?? 0
  const serverTotalKnown = serverData?.totalKnown === true

  // A finished mutation updates the filtered list that is now on screen. With
  // nothing loaded yet, read again so the pending read is not left unfinished.
  const updateServerAlertsRef = useRef(null)
  useLayoutEffect(() => {
    updateServerAlertsRef.current = update => {
      if (serverData) setServerData(prev => prev && update(prev))
      else reloadFilteredAlerts()
    }
  })

  useEffect(() => {
    if (activeTab !== 'settings' || !focusedFeedName || !pendingFeedFocusRef.current) return
    const key = focusedFeedName.toLowerCase()
    const row = feedRowRefs.current.get(key)
    if (!row) return
    row.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    const focusTarget = row.querySelector('[role="switch"]') || row
    focusTarget.focus?.()
    pendingFeedFocusRef.current = false
  }, [activeTab, focusedFeedName, status?.config?.feeds])

  // Leaving the settings tab, by any route, drops the highlight and any unmet focus.
  useEffect(() => {
    if (activeTab !== 'settings') return undefined
    return () => {
      pendingFeedFocusRef.current = false
      setFocusedFeedName(null)
    }
  }, [activeTab])

  const totalMismatch = Number.isSafeInteger(status?.totalAlerts) && status.totalAlerts >= 0
    && alertTotalKnown && status.totalAlerts !== alertTotal
  const revisionMismatch = Number.isSafeInteger(status?.alertRevision) && Number.isSafeInteger(alertSnapshotRevision)
    && status.alertRevision !== alertSnapshotRevision
  const epochMismatch = typeof status?.alertEpoch === 'string' && typeof alertSnapshotEpoch === 'string'
    && status.alertEpoch !== alertSnapshotEpoch
  const unknownAlertTotal = !alertTotalKnown || totalMismatch || revisionMismatch || epochMismatch
  const searchPending = searchInput.trim() !== searchQuery
  const filterPending = searchPending || (hasServerFilter && !serverData)
  const effectiveAlerts = filterPending ? null : (hasServerFilter ? serverAlerts : allAlerts)
  const filterMutationBlocked = filterPending || (hasServerFilter && (serverLoadingMore || Boolean(serverError)))
  const effectiveTotal = hasServerFilter ? serverTotal : alertTotal
  const effectiveUnknownTotal = hasServerFilter ? !serverTotalKnown : unknownAlertTotal
  const effectiveError = hasServerFilter ? serverError : alertsError
  const effectiveLoading = hasServerFilter ? serverLoading : alertsLoading
  const effectiveLoadingMore = hasServerFilter ? serverLoadingMore : loadingMore
  const partialAlerts = effectiveAlerts !== null && (effectiveUnknownTotal || effectiveTotal > effectiveAlerts.length)
  // Dismissed alerts drop out of the primary feed; one collapsed toggle brings them back.
  const { activeAlerts, dismissedAlerts } = useMemo(() => {
    if (!effectiveAlerts) {
      return { activeAlerts: null, dismissedAlerts: null }
    }
    const nextActive = []
    const nextDismissed = []
    for (const alert of effectiveAlerts) {
      if (alert.dismissed) nextDismissed.push(alert)
      else nextActive.push(alert)
    }
    return { activeAlerts: nextActive, dismissedAlerts: nextDismissed }
  }, [effectiveAlerts])

  // `throwOnError` lets a confirmation dialog own the failure message instead of a toast.
  const request = useCallback(async (label, send, { throwOnError = false } = {}) => {
    const result = await send()
    if (result.ok) return result.data || true
    const message = `${label}: ${result.error}`
    if (throwOnError) throw new Error(message)
    notify('error', message)
    return false
  }, [notify])

  const refreshFilteredRef = useRef(reloadFilteredAlerts)
  useLayoutEffect(() => { refreshFilteredRef.current = reloadFilteredAlerts }, [reloadFilteredAlerts])

  const handleForcePoll = async () => {
    setPolling(true)
    try {
      const pollData = await request('Could not poll feeds', () => apiPost('/api/sentinel/poll'))
      if (pollData) {
        await fetchAlerts()
        await refreshFilteredRef.current()
        const hasStatusFields = typeof pollData === 'object' && pollData !== null
          && (typeof pollData.running === 'boolean' || typeof pollData.pollCount === 'number' || typeof pollData.totalAlerts === 'number')
        if (status && hasStatusFields) {
          const { success: _success, acquisition: _acquisition, config: _config, ...pollStatus } = pollData
          setStatus(prev => (prev ? { ...prev, ...pollStatus, config: prev.config } : prev))
        } else {
          await fetchStatus()
        }
      }
    } finally {
      setPolling(false)
    }
  }

  const activeAlertsRef = useRef(activeAlerts)
  const filterMutationBlockedRef = useRef(filterMutationBlocked)
  useLayoutEffect(() => {
    activeAlertsRef.current = activeAlerts
    filterMutationBlockedRef.current = filterMutationBlocked
  }, [activeAlerts, filterMutationBlocked])

  const handleDismiss = useCallback((alertId) => {
    if (filterMutationBlockedRef.current || isLocked('dismiss-all') || !activeAlertsRef.current?.some(alert => alert.id === alertId)) return
    return runLocked(`dismiss:${alertId}`, async () => {
    if (await request('Could not dismiss alert', () => apiPost(`/api/sentinel/dismiss/${alertId}`))) {
      setAlerts(prev => prev?.map(a => a.id === alertId ? { ...a, dismissed: true } : a))
      updateServerAlertsRef.current(prev => ({ ...prev, items: prev.items.map(a => a.id === alertId ? { ...a, dismissed: true } : a) }))
      fetchStatus()
    }
  })
  }, [runLocked, request, setAlerts, fetchStatus, isLocked])

  const handleDismissAllActive = () => {
    if (filterMutationBlocked || hasLock(key => key.startsWith('dismiss:'))) return
    return runLocked('dismiss-all', async () => {
    const ids = (activeAlerts || []).map(alert => alert.id)
    if (ids.length === 0) return
    setDismissingAll(true)
    try {
      if (await request('Could not dismiss alerts', () => apiPost('/api/sentinel/dismiss-all', { ids }))) {
        const dismissedSet = new Set(ids)
        setAlerts(prev => prev?.map(a => (dismissedSet.has(a.id) ? { ...a, dismissed: true } : a)))
        updateServerAlertsRef.current(prev => ({ ...prev, items: prev.items.map(a => (dismissedSet.has(a.id) ? { ...a, dismissed: true } : a)) }))
        fetchStatus()
      }
    } finally {
      setDismissingAll(false)
    }
    })
  }

  const handleClearAll = async () => {
    const { count, active, revision, epoch, ids } = confirmation
    await request('Could not clear alerts', () => apiDelete('/api/sentinel/alerts', { body: {
      expectedTotal: count, expectedUndismissed: active,
      ...(revision !== null && epoch && { expectedRevision: revision, expectedEpoch: epoch }),
      ...(ids && { expectedIds: ids }),
    } }), { throwOnError: true })
    cancelServerLoadMore()
    serverPagesRef.current.pages = 1
    setAlerts([])
    updateServerAlertsRef.current(prev => ({ ...prev, items: [], total: 0 }))
    fetchStatus()
  }

  // A successful save answers with the saved config, plus a warning when only
  // the alert-state write failed.
  const saveConfig = async (updates, options) => {
    if (configReadbackRequired.current) return null
    return runLocked('config', async () => {
      const result = await apiPut('/api/sentinel/config', updates).catch(error => ({
        ok: false,
        status: 0,
        error: formatOperatorErrorText(error?.message) || 'Could not update Sentinel configuration',
      }))
      // Revoke reads started before the outcome, including polls during the PUT.
      invalidateStatus()
      if (result.ok && Array.isArray(result.data?.config?.feeds)) {
        if (result.data.warning) setConfigWarning(result.data.warning)
        confirmedConfig.current = result.data.config
        setStatus(prev => ({ ...prev, config: result.data.config }))
        await fetchStatus()
        return confirmedConfig.current
      }
      // A validation/auth rejection did not save. A transport failure or a
      // server error may have persisted the replacement list: a readback must
      // own the next write.
      const rejected = result.status >= 400 && result.status < 500
      if (!rejected) {
        configReadbackRequired.current = true
        setConfigUncertain(true)
        await fetchStatus()
      }
      const message = describeMutationFailure(result, 'Could not update Sentinel configuration')
      if (options?.throwOnError) throw new Error(message)
      notify('error', message)
      return null
    }, { onLocked: () => null })
  }

  const saveSentinelSettings = async (draft, baseline) => {
    const updates = {}
    if (draft.pollIntervalMs !== baseline.pollIntervalMs) updates.pollIntervalMs = draft.pollIntervalMs
    if (draft.maxAlerts !== baseline.maxAlerts) updates.maxAlerts = Number(draft.maxAlerts)
    if (draft.aiEnabled !== baseline.aiEnabled || (draft.aiEnabled && draft.maxPerHour !== baseline.maxPerHour)) {
      updates.aiClassification = {
        ...(draft.aiEnabled !== baseline.aiEnabled && { enabled: draft.aiEnabled }),
        ...(draft.aiEnabled && draft.maxPerHour !== baseline.maxPerHour && { maxPerHour: Number(draft.maxPerHour) }),
      }
    }
    const keywords = Object.keys(KEYWORD_LEVELS)
      .filter(key => draft[key] !== baseline[key])
      .map(key => [key, draft[key].split(/[,\n]/).map(word => word.trim()).filter(Boolean)])
    if (keywords.length) updates.keywords = Object.fromEntries(keywords)
    if (!Object.keys(updates).length) return baseline

    const confirmed = await saveConfig(updates, { throwOnError: true })
    if (!confirmed) throw new Error('Configuration changes are paused. Try again once status is available.')
    return settingsDraft(confirmed)
  }

  const sentinelConfig = status?.config
  const savedSettings = useMemo(() => settingsDraft(sentinelConfig), [sentinelConfig])
  const {
    draft: settingsDraftState,
    setField: setSettingsField,
    dirty: settingsDirty,
    saving: settingsSaving,
    reset: resetSettings,
    submit: submitSettings,
  } = useDraftConfig({ saved: savedSettings, save: saveSentinelSettings })

  const editSettings = (key, value) => {
    if (key === 'pollIntervalMs') setPollIntervalError('')
    setSettingsField(key, value)
  }
  const handleResetSettings = () => {
    resetSettings()
    setPollIntervalError('')
  }
  const handleSubmitSettings = ({ pollIntervalError: errorMessage } = {}) => {
    if (errorMessage) {
      setPollIntervalError(errorMessage)
      return
    }
    setPollIntervalError('')
    return submitSettings()
  }

  const { run: toggleEnabled, busy: toggling } = useServiceAction(
    () => saveConfig({ enabled: !status?.config?.enabled }),
  )
  const serviceBusy = toggling

  const updateFeeds = (feeds, options) => saveConfig({ feeds }, options)

  const handleAddFeed = async () => {
    // Feeds are saved as a whole list; without the loaded list this would
    // replace every configured feed with the new one.
    if (!status?.config || !newFeedName.trim() || !newFeedUrl.trim()) return
    const feed = { name: newFeedName.trim(), url: newFeedUrl.trim(), enabled: true }
    if (await updateFeeds([...(status?.config?.feeds || []), feed])) {
      setNewFeedName('')
      setNewFeedUrl('')
    }
  }

  const handleToggleFeed = async (index) => {
    const feeds = [...(status?.config?.feeds || [])]
    // saveConfig drops a write while another runs; do not mark that switch busy.
    if (!feeds[index] || isLocked('config')) return
    feeds[index] = { ...feeds[index], enabled: !feeds[index].enabled }
    setTogglingFeed(index)
    try {
      await updateFeeds(feeds)
    } finally {
      setTogglingFeed(null)
    }
  }

  const handleRemoveFeed = async () => {
    const feeds = status?.config?.feeds || []
    const index = feeds.findIndex(feed => feed.name === confirmation.feed.name && feed.url === confirmation.feed.url)
    if (index < 0) throw new Error('This feed has changed. Cancel and try again.')
    if (!(await updateFeeds(feeds.filter((_, i) => i !== index), { throwOnError: true }))) throw new Error('Feeds are being saved. Please try again.')
  }

  const toggleFeedByNameRef = useRef(null)
  useLayoutEffect(() => {
    toggleFeedByNameRef.current = async (sourceName) => {
      const configuredFeeds = status?.config?.feeds || []
      const normalized = String(sourceName || '').trim().toLowerCase()
      const index = configuredFeeds.findIndex(feed => String(feed.name || '').trim().toLowerCase() === normalized)
      if (index < 0) return
      await handleToggleFeed(index)
    }
  })

  const handleToggleFeedByName = useCallback(
    (sourceName) => toggleFeedByNameRef.current?.(sourceName),
    [],
  )

  const handleFilterBySource = useCallback((sourceName) => {
    const trimmed = String(sourceName || '').trim()
    if (!trimmed) return
    setSourceFilter(prev => (prev.toLowerCase() === trimmed.toLowerCase() ? '' : trimmed))
  }, [])

  const searchQueryRef = useRef(searchQuery)
  useLayoutEffect(() => {
    searchQueryRef.current = searchQuery
  }, [searchQuery])

  const handleFilterByKeyword = useCallback((keyword) => {
    const trimmed = String(keyword || '').trim()
    if (!trimmed) return
    if (searchQueryRef.current.toLowerCase() === trimmed.toLowerCase()) {
      setSearchInput('')
      setSearchQuery('')
    } else {
      setSearchInput(trimmed)
      setSearchQuery(trimmed)
    }
  }, [])

  const handleOpenFeedSettings = useCallback((sourceName) => {
    const trimmed = String(sourceName || '').trim()
    setFocusedFeedName(trimmed || null)
    pendingFeedFocusRef.current = true
    setActiveTab('settings')
  }, [setActiveTab])

  const handleResetFilters = () => {
    setFilter('all')
    setSearchInput('')
    setSearchQuery('')
    setSourceFilter('')
    setCategoryFilter('')
    // The pressed button goes away with the filters, so move focus to a field that stays.
    searchInputRef.current?.focus()
  }

  const handleLoadMore = async () => {
    if (hasServerFilter) {
      if (serverError) {
        await reloadFilteredAlerts()
        return
      }
      if (filterMutationBlocked || serverLoading || serverLoadMoreControllerRef.current || !serverAlerts) return
      const controller = new AbortController()
      serverLoadMoreControllerRef.current = controller
      setServerLoadingMore(true)
      try {
        const result = await apiGet(buildFilteredAlertsUrl(serverAlerts.length), { signal: controller.signal })
        if (controller.signal.aborted || serverLoadMoreControllerRef.current !== controller) return
        if (!result.ok || !Array.isArray(result.data?.items)) {
          notify('error', `Could not load more alerts: ${result.error || 'Request failed'}`)
          return
        }
        if ((Number.isInteger(serverData.snapshotRevision) || Number.isInteger(result.data.alertRevision))
          && serverData.snapshotRevision !== result.data.alertRevision
          || (typeof serverData.snapshotEpoch === 'string' || typeof result.data.alertEpoch === 'string')
          && serverData.snapshotEpoch !== result.data.alertEpoch) {
          await reloadFilteredAlerts()
          return
        }
        const items = result.data.items
        if (items.length > 0) serverPagesRef.current.pages += 1
        setServerData(prev => {
          const merged = new Map()
          for (const alert of (prev?.items || [])) merged.set(alert.id, alert)
          for (const alert of items) merged.set(alert.id, alert)
          const next = [...merged.values()]
          const validTotal = Number.isSafeInteger(result.data.total) && result.data.total >= next.length
          return {
            ...prev,
            items: next,
            total: validTotal ? result.data.total : Math.max(prev?.total ?? 0, next.length),
            totalKnown: validTotal,
          }
        })
      } catch (error) {
        if (error?.name !== 'AbortError' && !controller.signal.aborted && serverLoadMoreControllerRef.current === controller) {
          notify('error', `Could not load more alerts: ${error?.message || 'Request failed'}`)
        }
      } finally {
        if (serverLoadMoreControllerRef.current === controller) {
          serverLoadMoreControllerRef.current = null
          setServerLoadingMore(false)
        }
      }
      return
    }
    if (alertsError) {
      await fetchAlerts()
      return
    }
    const result = await loadMoreAlerts()
    if (result && !result.ok) {
      notify('error', `Could not load more alerts: ${result.error}`)
    }
  }

  const handleReloadCoverage = async () => {
    if (hasServerFilter) {
      await reloadFilteredAlerts()
      return
    }
    await fetchStatus()
    await fetchAlerts()
  }

  const exactStatusCounts = (value) => Number.isSafeInteger(value?.totalAlerts)
    && value.totalAlerts >= 0
    && Number.isSafeInteger(value?.undismissedAlerts)
    && value.undismissedAlerts >= 0
    && value.undismissedAlerts <= value.totalAlerts

  const exactRevision = (value, epoch) => Number.isSafeInteger(value) && value >= 0 && typeof epoch === 'string' && epoch.length > 0

  const confirmationFromFullPage = (items, revision, epoch) => {
    const ids = items.map(alert => alert.id)
    if (ids.some(id => typeof id !== 'string') || new Set(ids).size !== items.length) return null
    return { kind: 'alerts', count: items.length, active: items.filter(alert => !alert.dismissed).length,
      revision: exactRevision(revision, epoch) ? revision : null, epoch, ids }
  }

  const requestClearAll = async () => {
    if (loadingClearCounts) return
    setConfirmationError('')
    // Clear deletes every severity, so prefer server-provided status totals
    // rather than draining every alert page.
    if (
      !statusError
      && exactStatusCounts(status) && exactRevision(status.alertRevision, status.alertEpoch)
      && (!allAlerts || (status.totalAlerts >= allAlerts.length && (!alertTotalKnown || status.totalAlerts === alertTotal)))
    ) {
      setConfirmation({ kind: 'alerts', count: status.totalAlerts, active: status.undismissedAlerts, revision: status.alertRevision, epoch: status.alertEpoch })
      return
    }
    if ((!status || statusError || !exactStatusCounts(status) || !exactRevision(status.alertRevision, status.alertEpoch))
      && Array.isArray(allAlerts) && !alertsError && alertTotalKnown && !unknownAlertTotal && alertTotal === allAlerts.length) {
      const exact = confirmationFromFullPage(allAlerts, alertSnapshotRevision, alertSnapshotEpoch)
      if (exact) { setConfirmation(exact); return }
    }
    setLoadingClearCounts(true)
    try {
      const refreshedStatus = await fetchStatus()
      const nextStatus = refreshedStatus?.status ?? refreshedStatus
      if (exactStatusCounts(nextStatus) && exactRevision(nextStatus.alertRevision, nextStatus.alertEpoch)) {
        setConfirmation({ kind: 'alerts', count: nextStatus.totalAlerts, active: nextStatus.undismissedAlerts, revision: nextStatus.alertRevision, epoch: nextStatus.alertEpoch })
        return
      }
      const refreshed = await fetchAlerts()
      const refreshedItems = refreshed?.items
      // A successful first page is not evidence of an exact whole-history count.
      if (!Array.isArray(refreshedItems) || !refreshed.totalKnown || !Number.isSafeInteger(refreshed.total)
        || refreshed.total !== refreshedItems.length) throw new Error('Unable to load alerts. Please try again.')
      const exact = confirmationFromFullPage(refreshedItems, refreshed.snapshotRevision, refreshed.snapshotEpoch)
      if (!exact) throw new Error('Unable to load alerts. Please try again.')
      setConfirmation(exact)
    } catch {
      setConfirmationError('Unable to load alerts. Please try again before clearing them.')
    } finally {
      setLoadingClearCounts(false)
    }
  }

  const prevFeedsRef = useRef(EMPTY_FEEDS)
  const rawFeeds = status?.config?.feeds
  const feeds = useMemo(() => {
    if (!Array.isArray(rawFeeds) || rawFeeds.length === 0) {
      return EMPTY_FEEDS
    }
    const prev = prevFeedsRef.current
    let allSame = prev.length === rawFeeds.length
    const next = rawFeeds.map((feed, index) => {
      if (index < prev.length && shallowEqualFeed(prev[index], feed)) {
        return prev[index]
      }
      allSame = false
      return feed
    })
    return allSame ? prev : next
  }, [rawFeeds])
  useLayoutEffect(() => {
    prevFeedsRef.current = feeds
  }, [feeds])
  const feedsByName = useMemo(() => {
    const map = new Map()
    feeds.forEach((feed, index) => {
      const key = String(feed?.name || '').trim().toLowerCase()
      if (key) map.set(key, { feed, index })
    })
    return map
  }, [feeds])
  const sourceOptions = useMemo(() => {
    const values = new Map()
    for (const feed of feeds) {
      const name = String(feed?.name || '').trim()
      if (name) values.set(name.toLowerCase(), name)
    }
    for (const list of [allAlerts, serverAlerts]) {
      for (const alert of (list || [])) {
        const name = String(alert?.source || '').trim()
        if (name && !values.has(name.toLowerCase())) values.set(name.toLowerCase(), name)
      }
    }
    if (sourceFilter && !values.has(sourceFilter.toLowerCase())) {
      values.set(sourceFilter.toLowerCase(), sourceFilter)
    }
    return [
      { value: '', label: 'All sources' },
      ...[...values.values()]
        .sort((a, b) => a.localeCompare(b))
        .map(name => ({ value: name, label: name })),
    ]
  }, [feeds, allAlerts, serverAlerts, sourceFilter])
  const categoryOptions = useMemo(() => {
    const values = new Map()
    for (const list of [allAlerts, serverAlerts]) {
      for (const alert of (list || [])) {
        const cat = String(alert?.category || '').trim()
        if (cat && cat.toLowerCase() !== 'unknown' && !values.has(cat.toLowerCase())) {
          values.set(cat.toLowerCase(), cat)
        }
      }
    }
    if (categoryFilter && !values.has(categoryFilter.toLowerCase())) {
      values.set(categoryFilter.toLowerCase(), categoryFilter)
    }
    return [
      { value: '', label: 'All categories' },
      ...[...values.values()]
        .sort((a, b) => a.localeCompare(b))
        .map(cat => ({ value: cat, label: cat.replace(/_/g, ' ') })),
    ]
  }, [allAlerts, serverAlerts, categoryFilter])
  const serviceEnabled = !!status?.config?.enabled
  const stateLabel = !status
    ? (statusError ? 'Status unavailable' : 'Loading...')
    : !serviceEnabled
    ? 'Disabled'
    : status?.feedState === 'no-feeds'
      ? 'Enabled — no feeds configured'
      : status?.running ? 'Running' : 'Stopped'
  // Feed name -> failure category from the last poll, so each feed row can say which one failed.
  const failedFeeds = new Map((status?.failedFeedDetails || []).map(f => [f.feed, f.category]))
  const activeAlertCount = status?.activeAlerts || 0
  const failedFeedCount = status?.failedFeeds || 0
  const feedsUnavailable = status?.feedState === 'unavailable'
  const sentinelTabs = useMemo(() => [
    {
      id: 'alerts',
      label: 'Alerts',
      badge: activeAlertCount > 0
        ? { count: activeAlertCount, tone: 'info', ariaLabel: `Active (last 48 h): ${activeAlertCount}` }
        : null,
    },
    {
      id: 'settings',
      label: 'Feeds & Settings',
      badge: settingsDirty
        ? { label: 'Modified', tone: 'warning', ariaLabel: 'Unsaved settings changes' }
        : failedFeedCount > 0
          ? {
            count: failedFeedCount,
            tone: feedsUnavailable ? 'error' : 'warning',
            ariaLabel: plural(failedFeedCount, 'failed feed'),
          }
          : null,
    },
  ], [activeAlertCount, settingsDirty, failedFeedCount, feedsUnavailable])

  const renderAlertCard = useCallback((alert) => {
    const feedEntry = alert.source ? feedsByName.get(String(alert.source).trim().toLowerCase()) : null
    const togglingThisFeed = Boolean(feedEntry && togglingFeed === feedEntry.index)
    return (
      <SentinelAlertCard
        key={alert.id}
        alert={alert}
        onDismiss={handleDismiss}
        dismissing={isBusy(`dismiss:${alert.id}`)}
        dismissingAll={dismissingAll || filterMutationBlocked}
        activeSourceFilter={sourceFilter}
        activeSearchQuery={searchQuery}
        onFilterBySource={handleFilterBySource}
        onFilterByKeyword={handleFilterByKeyword}
        matchedFeed={feedEntry?.feed || null}
        onToggleFeed={handleToggleFeedByName}
        togglingFeed={togglingThisFeed}
        configWriteBlocked={configWriteBlocked}
        onOpenFeedSettings={handleOpenFeedSettings}
        funds={funds}
      />
    )
  }, [
    feedsByName,
    togglingFeed,
    handleDismiss,
    isBusy,
    dismissingAll,
    filterMutationBlocked,
    sourceFilter,
    searchQuery,
    handleFilterBySource,
    handleFilterByKeyword,
    handleToggleFeedByName,
    configWriteBlocked,
    handleOpenFeedSettings,
    funds,
  ])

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
      <PageHeader title="News Sentinel" />

      {/* Status + Controls */}
      <PanelErrorBoundary title="Sentinel status" compact onRetry={fetchStatus}>
        <Card>
          <ServiceStatusBar
            serviceState={status?.running ? 'running' : 'stopped'}
            serviceLabel={stateLabel}
            connectionState={connected ? 'live' : 'offline'}
            actionsClassName="ml-auto"
            actions={<>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  onClick={handleForcePoll}
                  disabled={polling || !serviceEnabled}
                  title={serviceEnabled ? undefined : 'Enable the service first'}
                  aria-describedby={!serviceEnabled ? 'sentinel-force-poll-hint' : undefined}
                  variant="primary" size="compact" touchTarget="always" className="shrink-0"
                >
                  {polling ? 'Polling...' : 'Force Poll'}
                </Button>
                {!serviceEnabled && (
                  <span id="sentinel-force-poll-hint" className="text-xs text-gray-400">
                    Enable the service first
                  </span>
                )}
              </div>
              <Button
                onClick={toggleEnabled}
                disabled={!status?.config || configWriteBlocked || serviceBusy}
                variant={status?.config?.enabled ? 'warning' : 'success'} size="compact" touchTarget="always" className="shrink-0"
              >
                {serviceEnabled ? 'Disable service' : 'Enable service'}
              </Button>
            </>}
          >
            {status && (
              <div className="text-sm text-gray-400 flex flex-wrap gap-x-4 gap-y-1">
                <span>Polls: {status.pollCount || 0}</span>
                <span>Alerts: {status.totalAlerts || 0}</span>
                <span>Active (last 48 h): {status.activeAlerts || 0}</span>
                <span>Last poll: {status.lastPollAt ? formatDateTime(status.lastPollAt, 'local') : '-'}</span>
                <span>Last successful fetch: {status.lastSuccessfulFetchAt ? formatDateTime(status.lastSuccessfulFetchAt, 'local') : '-'}</span>
              </div>
            )}

            {(status?.feedState === 'unavailable' || status?.feedState === 'degraded') && (
              <StatusBadge tone={status.feedState === 'unavailable' ? 'closed' : 'degraded'} appearance="soft">
                {status.feedState === 'unavailable' ? 'Feeds unavailable' : 'Feeds degraded'}: {status.failedFeeds}/{status.enabledFeeds} failed
              </StatusBadge>
            )}
          </ServiceStatusBar>
          {statusError && (
            <RetryBanner
              variant="inline"
              className="mt-3 justify-between"
              message={status ? `${statusError} Showing the last loaded status.` : statusError}
              onRetry={fetchStatus}
              touchTarget="always"
              size="compact"
            />
          )}
          <p className="mt-3 text-xs text-gray-400">
            Enabling starts polling and saves that choice; disabling stops it.
          </p>
        </Card>
      </PanelErrorBoundary>

      {configWarning && <StatusAlert tone="warning" variant="inline">{configWarning}</StatusAlert>}
      {configUncertain && (
        <StatusAlert tone="warning" variant="inline">
          Configuration save outcome is unknown. Configuration changes are paused until status can be read back.
        </StatusAlert>
      )}

      <WorkspaceTabs
        label="News Sentinel sections"
        idPrefix="sentinel-tab"
        tabs={sentinelTabs}
        activeTab={activeTab}
        onChange={setActiveTab}
      />

      {activeTab === 'alerts' && (
        <div
          id="sentinel-tab-panel-alerts"
          role="tabpanel"
          aria-labelledby="sentinel-tab-alerts"
          className="space-y-6"
        >
          {loadingClearCounts && <span role="status" className="sr-only">Loading alert counts</span>}
          {confirmationError && <StatusAlert tone="error" variant="inline">{confirmationError}</StatusAlert>}

          {/* Alerts */}
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <h2 className="text-lg font-semibold text-white">Alerts</h2>
              <div className="flex flex-wrap items-center gap-2">
                <FormInput
                  ref={searchInputRef}
                  label="Search alerts"
                  labelClassName="sr-only"
                  type="text"
                  value={searchInput}
                  onChange={setSearchInput}
                  placeholder="Search alerts or keywords..."
                  className="w-full sm:w-52"
                />
                <FormSelect
                  label="Alert filter"
                  labelClassName="sr-only"
                  layout="inline"
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { value: 'all', label: 'All severities' },
                    { value: 'critical', label: 'Critical' },
                    { value: 'warning', label: 'Warning' },
                    { value: 'info', label: 'Info' },
                  ]}
                />
                <FormSelect
                  label="Filter by source"
                  labelClassName="sr-only"
                  layout="inline"
                  value={sourceFilter}
                  onChange={setSourceFilter}
                  options={sourceOptions}
                />
                <FormSelect
                  label="Filter by category"
                  labelClassName="sr-only"
                  layout="inline"
                  value={categoryFilter}
                  onChange={setCategoryFilter}
                  options={categoryOptions}
                />
                {hasServerFilter && (
                  <Button
                    onClick={handleResetFilters}
                    variant="quiet"
                    size="xs"
                    touchTarget="always"
                    className="shrink-0"
                  >
                    Reset filters
                  </Button>
                )}
                {activeAlerts?.length > 0 && (
                  <Button
                    onClick={handleDismissAllActive}
                    loading={dismissingAll}
                    disabled={filterMutationBlocked || hasBusy(key => key.startsWith('dismiss:'))}
                    variant="quiet"
                    size="xs"
                    touchTarget="always"
                    className="shrink-0"
                  >
                    {hasServerFilter
                      ? `Dismiss matching (${activeAlerts.length})`
                      : partialAlerts
                        ? `Dismiss loaded (${activeAlerts.length})`
                        : `Dismiss all in list (${activeAlerts.length})`}
                  </Button>
                )}
                {(status?.totalAlerts > 0 || allAlerts?.length > 0) && (
                  <Button onClick={requestClearAll} disabled={loadingClearCounts} variant="quiet-danger" size="xs" touchTarget="always" className="shrink-0">
                    {loadingClearCounts ? 'Counting alerts…' : 'Clear all alerts'}
                  </Button>
                )}
              </div>
            </div>

            {effectiveError && (
              <RetryBanner
                variant="inline"
                className="justify-between mb-3"
                message={activeAlerts ? `${effectiveError} Showing the last loaded alerts.` : effectiveError}
                onRetry={hasServerFilter ? reloadFilteredAlerts : fetchAlerts}
                touchTarget="always"
                size="compact"
              />
            )}
            {!activeAlerts ? (
              !effectiveError && <LoadingState className="text-center py-8" />
            ) : activeAlerts.length === 0 ? (
              partialAlerts ? (
                <EmptyState
                  title={hasServerFilter
                    ? 'No undismissed matching alerts in loaded results'
                    : 'No undismissed alerts in loaded results'}
                  description={effectiveUnknownTotal
                    ? 'The total is unavailable or changed. Reload alerts to check remaining results.'
                    : 'More alerts are available. Load more to check the remaining results.'}
                />
              ) : hasServerFilter ? (
                <EmptyState
                  title={dismissedAlerts.length > 0 ? 'No undismissed matching alerts.' : 'No matching alerts.'}
                  description="Try adjusting or resetting your search, source, category, or severity filters."
                  actionLabel="Show all alerts"
                  onAction={handleResetFilters}
                />
              ) : allAlerts.length > 0 ? (
                <EmptyState
                  title="No undismissed alerts"
                  description="All alerts have been dismissed."
                />
              ) : feeds.length === 0 ? (
                <EmptyState
                  title="No alerts yet"
                  description="Add at least one RSS feed in Feeds & Settings and enable the service to start monitoring."
                  actionLabel="Go to Feeds & Settings"
                  actionVariant="primary"
                  onAction={() => setActiveTab('settings')}
                />
              ) : !serviceEnabled ? (
                <EmptyState
                  title="No alerts yet — service is disabled"
                  description={`${plural(feeds.length, 'RSS feed')} configured. Enable the service to start polling for alerts.`}
                  actionLabel="Enable service"
                  actionVariant="success"
                  actionDisabled={!status?.config || configWriteBlocked || serviceBusy}
                  onAction={toggleEnabled}
                />
              ) : (
                <EmptyState
                  title="No alerts yet"
                  description="News Sentinel is monitoring your configured feeds. Matching alerts will appear here."
                />
              )
            ) : (
              <PanelErrorBoundary title="Undismissed alerts" resetKeys={[filter, searchQuery, sourceFilter, categoryFilter, activeTab]} onRetry={hasServerFilter ? reloadFilteredAlerts : fetchAlerts}>
                <VirtualizedList items={activeAlerts} renderItem={renderAlertCard} ariaLabel="Undismissed alerts" />
              </PanelErrorBoundary>
            )}

            {dismissedAlerts?.length > 0 && (
              <section className="mt-4 pt-3 border-t border-gray-700/60 space-y-3">
                <Button
                  onClick={() => setShowDismissed(v => !v)}
                  aria-expanded={showDismissed}
                  variant="quiet"
                  size="xs"
                  touchTarget="always"
                >
                  {showDismissed ? 'Hide' : 'Show'} {plural(dismissedAlerts.length, partialAlerts ? 'loaded dismissed alert' : 'dismissed alert')}
                </Button>
                {showDismissed && (
                  <PanelErrorBoundary title="Dismissed alerts" compact resetKeys={[filter, searchQuery, sourceFilter, categoryFilter, activeTab, showDismissed]} onRetry={hasServerFilter ? reloadFilteredAlerts : fetchAlerts}>
                    <VirtualizedList items={dismissedAlerts} renderItem={renderAlertCard} ariaLabel="Dismissed alerts" />
                  </PanelErrorBoundary>
                )}
              </section>
            )}

            {effectiveAlerts && partialAlerts && (
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <span className="text-sm text-gray-400">
                  {effectiveUnknownTotal ? `Showing ${plural(effectiveAlerts.length, 'loaded alert')} — total unavailable or changed` : `Showing ${effectiveAlerts.length} of ${effectiveTotal} alerts`}
                </span>
                <Button
                  variant="quiet"
                  size="xs"
                  touchTarget="always"
                  loading={effectiveLoadingMore || effectiveLoading}
                  onClick={effectiveUnknownTotal ? handleReloadCoverage : handleLoadMore}
                >
                  {effectiveUnknownTotal ? 'Reload alerts' : 'Load more'}
                </Button>
              </div>
            )}
          </Card>
        </div>
      )}

      {activeTab === 'settings' && (
        <div
          id="sentinel-tab-panel-settings"
          role="tabpanel"
          aria-labelledby="sentinel-tab-settings"
          className="space-y-6"
        >
          {/* Feed Configuration */}
          <PanelErrorBoundary title="RSS feeds" resetKeys={[activeTab]} onRetry={fetchStatus}>
            <Card>
              <h2 className="text-lg font-semibold text-white mb-3">RSS Feeds</h2>
              {!status && !statusError ? (
                <LoadingState variant="list" rows={2} message="Loading RSS feeds..." className="mb-4" />
              ) : (
                <div className="space-y-2 mb-4">
                  {(status?.config?.feeds || []).map((feed, i) => {
                    const feedKey = String(feed.name || '').trim().toLowerCase()
                    const isFocused = Boolean(focusedFeedName && focusedFeedName.toLowerCase() === feedKey)
                    return (
                      <div
                        key={i}
                        ref={node => {
                          if (node && feedKey) feedRowRefs.current.set(feedKey, node)
                          else if (feedKey) feedRowRefs.current.delete(feedKey)
                        }}
                        tabIndex={-1}
                        data-feed-name={feed.name}
                        className={`flex flex-wrap items-center gap-x-3 gap-y-1 bg-gray-900/50 rounded-sm p-2 ${isFocused ? 'ring-2 ring-blue-500/70' : ''}`}
                      >
                        <ToggleSwitch
                          label={`Enable ${feed.name} feed`}
                          hideLabel
                          checked={feed.enabled}
                          onChange={() => handleToggleFeed(i)}
                          disabled={togglingFeed !== i && configWriteBlocked}
                          busy={togglingFeed === i}
                        />
                        <span className="text-sm text-white font-medium min-w-0 flex-1 sm:flex-none sm:min-w-[120px] wrap-break-word">{feed.name}</span>
                        {failedFeeds.get(feed.name) && (
                          <span className="text-xs text-yellow-300 shrink-0">Failed last poll: {failedFeeds.get(feed.name)}</span>
                        )}
                        <span className="order-last basis-full sm:order-0 sm:basis-0 text-xs text-gray-400 truncate min-w-0 sm:flex-1">{feed.url}</span>
                        <Button aria-label={`Remove ${feed.name} feed`} onClick={() => setConfirmation({ kind: 'feed', feed: { ...feed } })} disabled={configWriteBlocked} variant="quiet-danger" size="xs" touchTarget="always" className="shrink-0">Remove</Button>
                      </div>
                    )
                  })}
                </div>
              )}
              <form
                className="flex flex-col sm:flex-row sm:items-end gap-2"
                onSubmit={e => { e.preventDefault(); handleAddFeed() }}
              >
                <FormInput
                  label="Feed name"
                  type="text"
                  value={newFeedName}
                  onChange={setNewFeedName}
                  placeholder="Feed name"
                  className="w-full min-w-0 sm:w-40"
                />
                <FormInput
                  label="RSS feed URL"
                  type="text"
                  value={newFeedUrl}
                  onChange={setNewFeedUrl}
                  placeholder="RSS feed URL"
                  className="w-full min-w-0 sm:flex-1"
                />
                <Button
                  type="submit"
                  disabled={configWriteBlocked || !status?.config || !newFeedName.trim() || !newFeedUrl.trim()}
                  variant="success" size="compact" touchTarget="always"
                >
                  Add Feed
                </Button>
              </form>
            </Card>
          </PanelErrorBoundary>

          {settingsDraftState ? (
            <PanelErrorBoundary title="Sentinel settings" resetKeys={[activeTab]} onRetry={fetchStatus}>
              <SentinelSettings
                draft={settingsDraftState}
                saved={savedSettings}
                dirty={settingsDirty}
                saving={settingsSaving}
                blocked={configWriteBlocked}
                pollIntervalError={pollIntervalError}
                onEdit={editSettings}
                onReset={handleResetSettings}
                onSubmit={handleSubmitSettings}
                aiLastError={status.aiLastError}
                aiLastErrorAt={status.aiLastErrorAt}
                aiLastSuccessAt={status.aiLastSuccessAt}
                aiReadiness={status.aiReadiness}
              />
            </PanelErrorBoundary>
          ) : !status && !statusError ? (
            <Card as="section" role="status" aria-label="Loading sentinel settings">
              <span className="sr-only">Loading sentinel settings...</span>
              <div aria-hidden="true" className="space-y-4">
                <div className="h-5 w-40 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
                <div className="grid gap-3 sm:grid-cols-2">
                  {Array.from({ length: 4 }, (_, index) => (
                    <div key={index} className="space-y-2">
                      <div className="h-3 w-28 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
                      <div className="h-9 w-full rounded-sm bg-gray-700/60 border border-gray-700 motion-safe:animate-pulse" />
                    </div>
                  ))}
                </div>
              </div>
            </Card>
          ) : null}
        </div>
      )}
    </div>
  )
}

export const SentinelAlertCard = memo(function SentinelAlertCard({
  alert,
  onDismiss,
  dismissing,
  dismissingAll,
  activeSourceFilter = '',
  activeSearchQuery = '',
  onFilterBySource,
  onFilterByKeyword,
  matchedFeed = null,
  onToggleFeed,
  togglingFeed = false,
  configWriteBlocked = false,
  onOpenFeedSettings,
  funds = EMPTY_FUNDS,
}) {
  const sourceActive = Boolean(
    alert.source && activeSourceFilter && alert.source.trim().toLowerCase() === activeSourceFilter.trim().toLowerCase(),
  )
  const fundMatch = useMemo(() => matchAlertToFunds(alert, funds), [alert, funds])
  const visibleFunds = fundMatch.scope === 'matched'
    ? fundMatch.funds.slice(0, MAX_VISIBLE_FUND_CHIPS)
    : EMPTY_FUNDS
  const overflowFundCount = fundMatch.scope === 'matched'
    ? Math.max(0, fundMatch.funds.length - MAX_VISIBLE_FUND_CHIPS)
    : 0
  return (
    <div
      className={`rounded-lg p-4 border ${alert.dismissed ? DARK_SURFACE_TOKENS.mutedAlertSurface : (SEVERITY_COLORS[alert.severity] || SEVERITY_COLORS.info)}`}
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <StatusBadge tone={SEVERITY_TONES[alert.severity] || 'info'} appearance="solid" className="font-bold">
              {alert.severity?.toUpperCase()}
            </StatusBadge>
            {alert.dismissed && (
              <StatusBadge tone="muted" size="compact">Dismissed</StatusBadge>
            )}
            {alert.category && alert.category !== 'unknown' && (
              <StatusBadge tone="muted" appearance="soft" size="compact">
                {alert.category.replace(/_/g, ' ')}
              </StatusBadge>
            )}
            {alert.source && (
              <Button
                onClick={() => onFilterBySource?.(alert.source)}
                variant="soft-primary"
                size="pill"
                aria-pressed={sourceActive}
                title={sourceActive ? `Clear source filter (${alert.source})` : `Filter by source: ${alert.source}`}
              >
                {alert.source}
              </Button>
            )}
            <span className="text-xs text-gray-400">{alert.publishedAt ? formatDateTime(alert.publishedAt, 'local') : '-'}</span>
          </div>
          <h3 className="font-medium mb-1">
            {/^https?:\/\//i.test(alert.sourceUrl || '') ? (
              <a href={alert.sourceUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">
                {alert.title}
              </a>
            ) : alert.title}
          </h3>
          {alert.summary && <p className="text-sm mb-1">{alert.summary}</p>}
          {alert.suggestedAction && (
            <p className="text-sm font-medium mt-1">Action: {alert.suggestedAction}</p>
          )}
          {fundMatch.scope !== 'none' && (
            <div className="flex flex-wrap items-center gap-2 mt-2 text-xs">
              <span className="text-gray-400 font-medium">Affected funds:</span>
              {fundMatch.scope === 'matched' ? (
                <>
                  {visibleFunds.map((fund) => {
                    const exchange = getFundExchange(fund)
                    const pair = getFundPair(fund)
                    const running = isRunningFund(fund)
                    return (
                      <Link
                        key={getFundKey(fund)}
                        to={fundDashboardPath(fund)}
                        className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center px-2.5 py-1 rounded-sm bg-blue-950/60 hover:bg-blue-900/70 text-blue-200 border border-blue-700/60 font-medium transition-colors`}
                      >
                        {`${exchange} / ${pair} · ${running ? 'Running' : 'Stopped'}`}
                      </Link>
                    )
                  })}
                  {overflowFundCount > 0 && (
                    <Link
                      to={fundMatch.overviewPath}
                      className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center px-2.5 py-1 rounded-sm bg-gray-800/80 hover:bg-gray-700 text-gray-200 border border-gray-600/70 font-medium transition-colors`}
                    >
                      {`+${overflowFundCount} more`}
                    </Link>
                  )}
                </>
              ) : (
                <span className="text-gray-200">
                  {`Market-wide (${plural(fundMatch.funds.length, 'active fund')})`}
                </span>
              )}
              <Link
                to={fundMatch.overviewPath}
                className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center text-gray-300 hover:text-white underline-offset-2 hover:underline ml-1 transition-colors`}
              >
                View in Overview →
              </Link>
            </div>
          )}
          {alert.matchedKeywords?.length > 0 && (
            <div className="flex gap-1.5 mt-1.5 flex-wrap">
              {alert.matchedKeywords.map((kw, i) => {
                const keywordActive = Boolean(
                  activeSearchQuery && String(kw).trim().toLowerCase() === activeSearchQuery.trim().toLowerCase(),
                )
                return (
                  <Button
                    key={`${kw}-${i}`}
                    onClick={() => onFilterByKeyword?.(kw)}
                    variant="secondary"
                    size="pill"
                    aria-pressed={keywordActive}
                    title={keywordActive ? `Clear keyword filter (${kw})` : `Filter by keyword: ${kw}`}
                  >
                    {kw}
                  </Button>
                )
              })}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!alert.dismissed && (
            <Button
              onClick={() => onDismiss(alert.id)}
              loading={dismissing}
              disabled={dismissingAll}
              variant="quiet" size="xs" touchTarget="always" className="shrink-0"
              title="Dismiss"
            >
              Dismiss
            </Button>
          )}
          {matchedFeed && (
            <Button
              onClick={() => onToggleFeed?.(alert.source)}
              loading={togglingFeed}
              disabled={!togglingFeed && configWriteBlocked}
              variant="quiet"
              size="xs"
              touchTarget="always"
              className="shrink-0"
              title={matchedFeed.enabled ? `Pause ${matchedFeed.name} feed` : `Resume ${matchedFeed.name} feed`}
            >
              {matchedFeed.enabled ? 'Pause feed' : 'Resume feed'}
            </Button>
          )}
          {matchedFeed && (
            <Button
              onClick={() => onOpenFeedSettings?.(alert.source)}
              variant="quiet-blue"
              size="xs"
              touchTarget="always"
              className="shrink-0"
              title={`Open Feeds & Settings for ${matchedFeed.name}`}
            >
              Feed settings
            </Button>
          )}
        </div>
      </div>
    </div>
  )
})

export default function SentinelDashboard({ funds = EMPTY_FUNDS } = {}) {
  const context = useSentinelContext()
  if (!context) {
    return (
      <SentinelProvider isSentinelRoute>
        <SentinelDashboardContent funds={funds} />
      </SentinelProvider>
    )
  }
  return <SentinelDashboardContent funds={funds} />
}
