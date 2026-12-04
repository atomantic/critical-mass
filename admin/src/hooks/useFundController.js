import { createRequestOwner } from '../utils/requestOwner.mjs'
import { useState, useEffect, useEffectEvent, useLayoutEffect, useRef, useCallback, useSyncExternalStore } from 'react'
import { useRealtimeConnection } from './useTradeEvents'
import useRegimeStateEvents from './useRegimeStateEvents'
import useRealtimeRefresh from './useRealtimeRefresh'
import findFund from '../utils/findFund'
import { pairQuery as buildPairQuery } from '../utils/api'
import { apiGet, apiPost, describeMutationFailure } from '../utils/apiClient'
import { updateFundStatus, applyStatusPatch } from './useFundStatus'
import { createFundStatusOwner } from '../utils/regimeStatusSnapshot.mjs'

// Strategy-aware tab configuration
const getTabsForStrategy = (strategy) => {
  const commonTabs = [
    { name: 'Dashboard', path: '' },
    { name: 'Cost Basis', path: '/cost-basis' },
    { name: 'Transactions', path: '/transactions' },
    { name: 'Charts', path: '/charts' },
    { name: 'Config', path: '/config' },
    { name: 'API Keys', path: '/keys' },
    { name: 'Logs', path: '/logs' },
  ]

  if (strategy === 'regime') {
    // Regime strategy: no backtest/optimizer
    return commonTabs
  }

  // DCA strategies get backtest and optimizer
  return [
    ...commonTabs.slice(0, 4), // Dashboard, Cost Basis, Transactions, Charts
    { name: 'Backtest', path: '/backtest' },
    { name: 'Optimizer', path: '/optimizer' },
    ...commonTabs.slice(4), // Config, API Keys
  ]
}

// Valid exchange names
const VALID_EXCHANGES = ['coinbase', 'gemini', 'cryptocom']

function applyFundState(funds, exchange, pair, patch) {
  if (!exchange || !pair) return funds
  const fund = findFund(funds, exchange, pair)
  if (!fund || Object.entries(patch).every(([key, value]) => {
    const current = key === 'engineDown' ? Boolean(fund[key]) : fund[key]
    return current === value
  })) return funds
  return funds.map(entry => entry === fund ? { ...entry, ...patch } : entry)
}

const NO_HEADER = Object.freeze({ fund: null, hasStatus: false, isRunning: null, isDryRun: false, lifecycle: null, engineDown: false, error: null })

// Header fields of the selected fund. A private owner reads /regime/status once
// and then follows compact `regime:state` events and confirmed actions, so the
// shell never subscribes to the full `regime:status` stream (#1863, #2490).
// State only changes when a header field does.
function useFundHeader(exchange, pair) {
  const fund = exchange ? `${exchange}::${pair}` : null
  // An external store, so a header change renders in the same sync lane as the
  // old shared-status store and the effects that follow it flush immediately.
  const [store] = useState(() => ({ header: NO_HEADER, listeners: new Set(), owner: null }))
  const subscribe = useCallback(listener => {
    store.listeners.add(listener)
    return () => store.listeners.delete(listener)
  }, [store])
  const getSnapshot = useCallback(() => store.header.fund === fund ? store.header : NO_HEADER, [store, fund])
  const header = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    if (!fund) return
    const owner = createFundStatusOwner({
      exchange,
      pair,
      onUpdate: ({ status, probeError }) => {
        const next = {
          fund,
          hasStatus: Boolean(status),
          isRunning: status?.isRunning ?? null,
          isDryRun: Boolean(status?.isDryRun),
          lifecycle: status?.lifecycle?.lifecycle || 'active',
          engineDown: Boolean(status?.engineDown),
          error: probeError,
        }
        if (Object.keys(next).every(key => store.header[key] === next[key])) return
        store.header = next
        for (const listener of store.listeners) listener()
      },
    })
    store.owner = owner
    owner.probe()
    return () => {
      if (store.owner === owner) store.owner = null
      store.header = NO_HEADER
      owner.dispose()
    }
  }, [store, fund, exchange, pair])

  const reload = useCallback(options => store.owner?.retry(options), [store])
  const apply = useCallback(patch => store.owner?.updateStatus(previous => applyStatusPatch(previous, patch)), [store])
  return { header, reload, apply }
}

// Fund list, summary, regime status, action fencing and lifecycle actions for the
// fund shown by the current route. Everything is derived from `location`.
export default function useFundController({ location, navigate, addToast, isGlobalRoute }) {
  // Extract exchange and pair from URL path (e.g., /coinbase/BTC-USDC/config -> coinbase, BTC-USDC)
  const pathParts = location.pathname.split('/').filter(Boolean)
  const exchangePath = pathParts[0]?.toLowerCase()
  const urlExchange = !isGlobalRoute && VALID_EXCHANGES.includes(exchangePath) ? exchangePath : null
  const urlPair = urlExchange ? pathParts[1] : undefined

  const [exchanges, setExchanges] = useState([])
  const [summarySnapshot, setSummarySnapshot] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [stopping, setStopping] = useState(false)
  const [starting, setStarting] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetDryRunConfirm, setResetDryRunConfirm] = useState(false)
  const [closing, setClosing] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [closeFundDialogOpen, setCloseFundDialogOpen] = useState(false)
  const [closeFundReason, setCloseFundReason] = useState('')
  const [reopenFundDialogOpen, setReopenFundDialogOpen] = useState(false)
  // Inline failure text for the open lifecycle dialogs: toasts render behind the
  // native <dialog> backdrop, so a failed request must be shown inside the modal.
  const [closeFundError, setCloseFundError] = useState('')
  const [reopenFundError, setReopenFundError] = useState('')
  const [simpleDcaEnabled, setSimpleDcaEnabled] = useState(false)
  // Fund list load state. Until the list has loaded once, strategy/badge
  // defaults are guesses, so a failed load must not render default-derived
  // fund controls (see fundsUnavailable below).
  const [exchangesLoaded, setExchangesLoaded] = useState(false)
  const [exchangesError, setExchangesError] = useState(null)

  // Resolve the URL against the loaded list so each pair gets its own strategy.
  const urlFund = findFund(exchanges, urlExchange, urlPair)
  const currentExchange = urlFund?.name ?? urlExchange
  const currentPair = urlFund?.pair ?? urlFund?.productId ?? urlPair
  const resolveStrategy = (config) =>
    !simpleDcaEnabled || config?.strategy === 'regime' ? 'regime' : 'dca'
  const currentStrategy = resolveStrategy(urlFund)
  const isFundRoute = Boolean(urlExchange && urlPair)
  // Fund data is read only once the fund list has loaded and names this fund,
  // so a mistyped or removed fund never costs a request (the gateway answers
  // an unknown fund with 400) and strategy is known before any status read.
  const fundReady = isFundRoute && exchangesLoaded && Boolean(urlFund)
  const fundMissing = isFundRoute && exchangesLoaded && !urlFund
  const awaitingFundList = isFundRoute && !exchangesLoaded && !exchangesError

  // Get the current sub-path (tab) without the exchange/pair prefix
  const getSubPath = () => {
    if (!isFundRoute) return location.pathname
    return pathParts.length > 2 ? `/${pathParts.slice(2).join('/')}` : ''
  }

  const isActiveTab = (tabPath) => {
    const subPath = getSubPath()
    if (tabPath === '') return subPath === '' || subPath === '/'
    return subPath.startsWith(tabPath)
  }

  // The summary feeds DCA dashboards and, for regime funds, only the Config
  // tab (regime dashboards read their own endpoints). buildFundSummary walks
  // the whole fill ledger, so a regime fund skips it everywhere else.
  const summaryWanted = fundReady && (currentStrategy !== 'regime' || isActiveTab('/config'))
  const pollRegime = fundReady && currentStrategy === 'regime'
  const { header, reload: fetchRegimeStatus, apply: applyHeaderPatch } = useFundHeader(
    pollRegime ? currentExchange : null, currentPair,
  )
  const unreachable = header.engineDown || Boolean(header.error)
  const knownStatus = !unreachable && typeof header.isRunning === 'boolean'
  const regimeRunning = currentStrategy !== 'regime' ? false : (knownStatus ? header.isRunning : null)
  const regimeDryRun = knownStatus ? header.isDryRun : null
  const regimeLifecycle = knownStatus ? header.lifecycle : null
  const statusError = header.error || (header.hasStatus && !knownStatus && !unreachable)
    ? 'Failed to fetch engine status'
    : unreachable ? 'Engine unreachable' : null

  // Committed navigation and request generations. These refs are only advanced
  // in event handlers or layout effects: an abandoned concurrent render must
  // never invalidate requests belonging to the still-committed screen.
  const selectedFund = `${currentExchange}::${currentPair}`
  // A new route must never render (or seed an editor with) another fund's data,
  // even on the first render before the navigation layout effect runs.
  const summary = summarySnapshot?.fund === selectedFund ? summarySnapshot.data : null
  const committedFundRef = useRef(selectedFund)
  const actionFenceRef = useRef({ navigationGeneration: 0, actionGeneration: 0 })
  const pendingActionRef = useRef(null)
  const [summaryRequest] = useState(createRequestOwner)
  useLayoutEffect(() => {
    if (committedFundRef.current !== selectedFund) {
      committedFundRef.current = selectedFund
      actionFenceRef.current.navigationGeneration += 1
      actionFenceRef.current.actionGeneration += 1
      pendingActionRef.current = null

      setSummarySnapshot(null)
      setLoading(true)
      setError(null)
      setCloseFundDialogOpen(false)
      setReopenFundDialogOpen(false)
      setResetDryRunConfirm(false)

      setStarting(false)
      setStopping(false)
      setClosing(false)
      setReopening(false)
      setResetting(false)
    }

    return () => summaryRequest.invalidate()
  }, [selectedFund, summaryRequest])

  const beginFundAction = (action, setPending) => {
    if (pendingActionRef.current === action) return null
    pendingActionRef.current = action

    const token = {
      navigationGeneration: actionFenceRef.current.navigationGeneration,
      actionGeneration: ++actionFenceRef.current.actionGeneration,
    }
    // A newer action owns the controls now. Clear flags left by any superseded
    // request before marking this action pending.
    setStarting(false)
    setStopping(false)
    setClosing(false)
    setReopening(false)
    setResetting(false)
    setPending(true)
    return token
  }
  const isCurrentFundAction = (token) =>
    actionFenceRef.current.navigationGeneration === token.navigationGeneration &&
    actionFenceRef.current.actionGeneration === token.actionGeneration

  // WebSocket connection for regime strategy
  const wsConnected = useRealtimeConnection()

  // Get tabs based on current strategy
  const tabs = getTabsForStrategy(currentStrategy)

  const exchangeRead = useRef(null)

  const patchFundState = (exchange, pair, patch) => {
    // A list response already in flight may predate this update. Apply it to
    // that response too, including events received during the initial load.
    exchangeRead.current?.patches.push({ exchange, pair, patch })
    setExchanges(funds => applyFundState(funds, exchange, pair, patch))
  }

  // Only the latest request may replace the list. An older initial load can
  // still be in flight when Add Fund refreshes it after creation.
  const fetchExchanges = async () => {
    const read = { patches: [] }
    exchangeRead.current = read
    const result = await apiGet('/api/exchanges')
    if (read !== exchangeRead.current) return null
    exchangeRead.current = null
    if (!result.ok) {
      setExchangesError(result.status >= 400 ? `Gateway returned ${result.status}` : result.error)
      return null
    }
    const { exchanges: funds = [], simpleDcaEnabled = false } = result.data
    setExchangesError(null)
    setExchangesLoaded(true)
    const updatedFunds = read.patches.reduce((entries, { exchange, pair, patch }) =>
      applyFundState(entries, exchange, pair, patch), funds ?? [])
    setExchanges(updatedFunds)
    setSimpleDcaEnabled(simpleDcaEnabled)
    return updatedFunds
  }

  // Manual refresh/retry: surface a failure instead of staying silent.
  const retryExchanges = async () => {
    const loaded = await fetchExchanges()
    if (!loaded) {
      addToast({ type: 'error', title: 'Could not load funds', message: 'The fund list is still unavailable. Try again shortly.' })
    }
  }
  const fundsUnavailable = !!exchangesError && !exchangesLoaded

  // Handle exchange change from selector - update URL with pair
  const handleExchangeChange = (newExchange, newPair) => {
    const newStrategy = resolveStrategy(findFund(exchanges, newExchange, newPair))
    // Preserve the current tab subpath only if it exists in the new strategy's tab list
    const currentTab = pathParts[2] || ''
    const newTabs = getTabsForStrategy(newStrategy)
    const tabValid = currentTab === '' || newTabs.some(t => t.path === `/${currentTab}`)
    navigate(`/${newExchange}/${newPair}${tabValid && currentTab ? `/${currentTab}` : ''}`)
  }

  const pairQuery = () => buildPairQuery(currentPair)

  const fetchData = async () => {
    // Capture the fund identity at request time. If the user switches funds
    // while this request is in flight, a slow response must not overwrite the
    // newer fund's summary (stale data shown for up to 30s, and ConfigEditor
    // would adopt the wrong baseline) (#111).
    const reqFund = `${currentExchange}::${currentPair}`
    const navigationGeneration = actionFenceRef.current.navigationGeneration
    const requestGeneration = summaryRequest.claim()
    const signal = summaryRequest.getSignal()
    setLoading(true)
    setError(null)
    const isCurrent = () =>
      committedFundRef.current === reqFund &&
      actionFenceRef.current.navigationGeneration === navigationGeneration &&
      summaryRequest.owns(requestGeneration)
    try {
      const result = await apiGet(`/api/${currentExchange}/summary${pairQuery()}`, { signal })
      if (!isCurrent()) return false
      if (!result.ok) {
        // No reply read (network failure or a non-JSON 2xx page): the gateway is unreachable.
        const unreadable = result.status === 0 || (result.status < 400 && result.data === null)
        setError(unreadable
          ? `Could not reach the gateway to load ${currentExchange}/${currentPair}.`
          : `Could not load ${currentExchange}/${currentPair}: ${result.data?.error || `HTTP ${result.status}`}`)
        setLoading(false)
        return false
      }
      const data = result.data
      setSummarySnapshot({ fund: reqFund, data })
      setLoading(false)
      return true
    } catch (err) {
      if (err?.name !== 'AbortError') throw err
      return false
    }
  }

  // After an operator-driven change (config save, DCA action) the fund's badges
  // (enabled/dry-run) may have moved too, so re-read the fund list. Background
  // refreshes do not: they would cost a second request per summary read.
  const refreshFund = async () => {
    if (await fetchData()) fetchExchanges()
  }

  // Also feeds any open dashboard's store entry for the same fund.
  const updateRegimeControls = (patch) => {
    applyHeaderPatch(patch)
    updateFundStatus(currentExchange, currentPair, patch)
  }
  const patchSelectedFund = useEffectEvent(() => {
    if (!knownStatus && !unreachable) return
    patchFundState(currentExchange, currentPair, unreachable
      ? { engineDown: true, regimeRunning: false }
      : { engineDown: false, regimeRunning, dryRun: regimeDryRun, lifecycle: regimeLifecycle })
  })

  useEffect(() => {
    patchSelectedFund()
  }, [currentExchange, currentPair, knownStatus, unreachable, regimeRunning, regimeDryRun, regimeLifecycle])

  // Start regime engine
  const handleStartRegime = async () => {
    const token = beginFundAction('start', setStarting)
    if (!token) return
    try {
      const result = await apiPost(`/api/${currentExchange}/regime/start${pairQuery()}`, undefined, { allowEmpty: true })
      if (!isCurrentFundAction(token)) return
      if (result.ok) {
        if (result.data?.autoClosed) {
          const patch = { regimeRunning: false, lifecycle: 'closed', engineDown: false }
          updateRegimeControls(patch)
          addToast({
            type: 'info',
            title: 'Fund closed automatically',
            message: `${currentExchange}/${currentPair} had already drained when the engine started.`,
          })
          return
        }
        const status = result.data?.status
        const patch = {
          regimeRunning: true,
          dryRun: status?.isDryRun ?? regimeDryRun ?? Boolean(urlFund?.dryRun),
          lifecycle: status?.lifecycle?.lifecycle ?? regimeLifecycle ?? urlFund?.lifecycle ?? 'active',
          engineDown: false,
        }
        updateRegimeControls(patch)
        fetchRegimeStatus()
      } else {
        addToast({ type: 'error', title: 'Failed to start regime engine', message: describeMutationFailure(result) })
      }
    } finally {
      if (isCurrentFundAction(token)) {
        pendingActionRef.current = null
        setStarting(false)
      }
    }
  }

  // Stop regime engine
  const handleStopRegime = async () => {
    const token = beginFundAction('stop', setStopping)
    if (!token) return
    try {
      const result = await apiPost(`/api/${currentExchange}/regime/stop${pairQuery()}`, undefined, { allowEmpty: true })
      if (!isCurrentFundAction(token)) return
      if (result.ok) {
        updateRegimeControls({ regimeRunning: false })
      } else {
        addToast({ type: 'error', title: 'Failed to stop regime engine', message: describeMutationFailure(result) })
      }
    } finally {
      if (isCurrentFundAction(token)) {
        pendingActionRef.current = null
        setStopping(false)
      }
    }
  }

  // Open the Close Fund confirmation dialog
  const openCloseFundDialog = () => {
    setCloseFundReason('')
    setCloseFundError('')
    setCloseFundDialogOpen(true)
  }

  // Submit close — drain current cycle, then auto-stop
  const submitCloseFund = async () => {
    const token = beginFundAction('close', setClosing)
    if (!token) return
    setCloseFundError('')
    try {
      const result = await apiPost(`/api/${currentExchange}/regime/close${pairQuery()}`, { reason: closeFundReason || undefined }, { allowEmpty: true })
      if (!isCurrentFundAction(token)) return
      if (result.ok) {
        updateRegimeControls({ lifecycle: 'draining' })
        setCloseFundDialogOpen(false)
        fetchRegimeStatus()
        fetchExchanges()
        addToast({
          type: 'success',
          title: `Draining ${currentExchange}/${currentPair}`,
          message: 'New entries blocked. Fund will close after the current cycle\'s TP fills.',
        })
      } else {
        setCloseFundError(describeMutationFailure(result))
        addToast({ type: 'error', title: 'Failed to close fund', message: describeMutationFailure(result) })
      }
    } finally {
      if (isCurrentFundAction(token)) {
        pendingActionRef.current = null
        setClosing(false)
      }
    }
  }

  // Open the Reopen confirmation dialog
  const openReopenFundDialog = () => {
    setReopenFundError('')
    setReopenFundDialogOpen(true)
  }

  // Submit reopen — lifecycle 'closed' → 'active'. Does NOT restart the engine.
  const submitReopenFund = async () => {
    const token = beginFundAction('reopen', setReopening)
    if (!token) return
    setReopenFundError('')
    try {
      const result = await apiPost(`/api/${currentExchange}/regime/reopen${pairQuery()}`, undefined, { allowEmpty: true })
      if (!isCurrentFundAction(token)) return
      if (result.ok) {
        updateRegimeControls({ lifecycle: 'active' })
        setReopenFundDialogOpen(false)
        fetchRegimeStatus()
        fetchExchanges()
        addToast({
          type: 'success',
          title: `Reopened ${currentExchange}/${currentPair}`,
          message: 'Fund lifecycle restored to active. Click Start to resume trading.',
        })
      } else {
        setReopenFundError(describeMutationFailure(result))
        addToast({ type: 'error', title: 'Failed to reopen fund', message: describeMutationFailure(result) })
      }
    } finally {
      if (isCurrentFundAction(token)) {
        pendingActionRef.current = null
        setReopening(false)
      }
    }
  }

  // Reset dry-run state
  const handleResetDryRun = () => {
    setResetDryRunConfirm(true)
  }

  const handleExecuteResetDryRun = async () => {
    const token = beginFundAction('reset', setResetting)
    if (!token) return
    try {
      const result = await apiPost(`/api/${currentExchange}/regime/dry-run/reset${pairQuery()}`, undefined, { allowEmpty: true })
      if (!isCurrentFundAction(token)) return
      if (result.ok) {
        fetchRegimeStatus({ replace: true })
      } else {
        addToast({ type: 'error', title: 'Failed to reset dry-run state', message: describeMutationFailure(result) })
      }
    } finally {
      if (isCurrentFundAction(token)) {
        pendingActionRef.current = null
        setResetting(false)
        setResetDryRunConfirm(false)
      }
    }
  }

  // Initial load of exchanges
  const loadInitialExchanges = useEffectEvent(() => fetchExchanges())
  useEffect(() => {
    loadInitialExchanges()
  }, [])

  // Summary: one read per fund, then re-read when the gateway reports order,
  // cycle, engine-state or trade activity for it (#1880).
  useEffect(() => {
    if (summaryWanted) fetchData()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summaryWanted, currentExchange, currentPair])
  useRealtimeRefresh({
    events: ['regime:changed', 'regime:state', 'trade:event'],
    filter: (event) => event?.exchange === currentExchange && (!event.pair || !currentPair || event.pair === currentPair),
    enabled: summaryWanted,
    minIntervalMs: 5000,
    onRefresh: fetchData,
  })

  useRegimeStateEvents({
    onState: (state) => {
      if (typeof state?.exchange !== 'string' || typeof state.isRunning !== 'boolean') return
      if (state.pair != null && typeof state.pair !== 'string') return
      const engineDown = state.engineDown === true
      const patch = {
        engineDown,
        regimeRunning: !engineDown && state.isRunning,
        dryRun: Boolean(state.isDryRun),
        lifecycle: state.lifecycle || 'active',
      }
      patchFundState(state.exchange, state.pair, patch)
      if (!pollRegime || committedFundRef.current !== selectedFund) return
      if (state.exchange.toLowerCase() !== currentExchange.toLowerCase()) return
      if (state.pair && state.pair.toUpperCase() !== currentPair.toUpperCase()) return
      updateRegimeControls(patch)
    },
    onReconcile: () => {
      if (pollRegime) fetchRegimeStatus()
    },
  })

  // Build full path with exchange and pair prefix
  const buildPath = (tabPath) => `/${currentExchange}/${currentPair}${tabPath}`

  return {
    // Route / fund identity
    urlExchange, urlPair, isFundRoute, currentExchange, currentPair, currentStrategy,
    exchanges, exchangesLoaded, simpleDcaEnabled, fundsUnavailable, exchangesError, awaitingFundList, fundMissing,
    // Summary and status
    summary, loading, error, summaryWanted, pollRegime,
    regimeRunning, regimeDryRun, regimeLifecycle, statusError, wsConnected,
    // Tabs
    tabs, isActiveTab, buildPath,
    // Reads
    fetchExchanges, retryExchanges, fetchData, refreshFund, fetchRegimeStatus, handleExchangeChange,
    // Lifecycle actions and their dialog state
    starting, stopping, resetting, closing, reopening,
    closeFundDialogOpen, setCloseFundDialogOpen, closeFundReason, setCloseFundReason, closeFundError, reopenFundError,
    reopenFundDialogOpen, setReopenFundDialogOpen, resetDryRunConfirm, setResetDryRunConfirm,
    handleStartRegime, handleStopRegime, openCloseFundDialog, submitCloseFund,
    openReopenFundDialog, submitReopenFund, handleResetDryRun, handleExecuteResetDryRun,
  }
}
