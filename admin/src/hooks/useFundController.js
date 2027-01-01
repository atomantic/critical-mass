import { useState, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'
import { useRealtimeConnection } from './useRealtimeConnection'
import useRegimeStateEvents from './useRegimeStateEvents'
import findFund from '../utils/findFund'
import { pairQuery as buildPairQuery } from '../utils/api'
import { apiDelete, apiGet, apiPost, describeMutationFailure } from '../utils/apiClient'
import { updateFundStatus, useFundHeaderStatus } from './useFundStatus'

// Every fund shows the same tabs (charts and cost basis live on the Dashboard).
const FUND_TABS = Object.freeze([
  { name: 'Dashboard', path: '' },
  { name: 'Transactions', path: '/transactions' },
  { name: 'Config', path: '/config' },
  { name: 'API Keys', path: '/keys' },
  { name: 'Logs', path: '/logs' },
])

// Valid exchange names
const VALID_EXCHANGES = ['coinbase', 'gemini', 'cryptocom']

function applyFundState(funds, exchange, pair, patch) {
  if (!exchange || !pair) return funds
  const fund = findFund(funds, exchange, pair)
  if (!fund || Object.entries(patch).every(([key, value]) => {
    if (key === 'startup') return (fund.startup?.state ?? null) === (value?.state ?? null)
    const current = key === 'engineDown' ? Boolean(fund[key]) : fund[key]
    return current === value
  })) return funds
  return funds.map(entry => entry === fund ? { ...entry, ...patch } : entry)
}

// Fund list, regime status, action fencing and lifecycle actions for the
// fund shown by the current route. Everything is derived from `location`.
export default function useFundController({ location, navigate, addToast, isGlobalRoute }) {
  // Extract exchange and pair from URL path (e.g., /coinbase/BTC-USDC/config -> coinbase, BTC-USDC)
  const pathParts = location.pathname.split('/').filter(Boolean)
  const exchangePath = pathParts[0]?.toLowerCase()
  const urlExchange = !isGlobalRoute && VALID_EXCHANGES.includes(exchangePath) ? exchangePath : null
  const urlPair = urlExchange ? pathParts[1] : undefined

  const [exchanges, setExchanges] = useState([])
  // The lifecycle action awaiting its response: null | 'start' | 'stop' |
  // 'close' | 'reopen' | 'reactivate' | 'remove' | 'reset'. Mirrors pendingActionRef for rendering.
  const [pendingAction, setPendingAction] = useState(null)
  // The open lifecycle confirmation: null | 'close' | 'remove' | 'reset'.
  const [openDialog, setOpenDialog] = useState(null)
  // Inline failure text for the open dialog: toasts render behind the native
  // <dialog> backdrop, so a failed request must be shown inside the modal.
  const [dialogError, setDialogError] = useState('')
  const [closeFundReason, setCloseFundReason] = useState('')
  // Fund list load state. Until the list has loaded once, badge defaults are
  // guesses, so a failed load must not render default-derived fund controls
  // (see fundsUnavailable below).
  const [exchangesLoaded, setExchangesLoaded] = useState(false)
  const [exchangesError, setExchangesError] = useState(null)

  // Resolve the URL against the loaded list so each pair keeps its own casing.
  const urlFund = findFund(exchanges, urlExchange, urlPair)
  const currentExchange = urlFund?.name ?? urlExchange
  const currentPair = urlFund?.pair ?? urlFund?.productId ?? urlPair
  const isFundRoute = Boolean(urlExchange && urlPair)
  // Fund data is read only once the fund list has loaded and names this fund,
  // so a mistyped or removed fund never costs a request (the gateway answers
  // an unknown fund with 400).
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

  const pollRegime = fundReady
  const { header, reload: fetchRegimeStatus } = useFundHeaderStatus(
    pollRegime ? currentExchange : null, currentPair,
  )
  // The engine answered and said why the fund is down: it is not unreachable,
  // and the dashboard shows the reason.
  const startExplains = !header.hasStatus && Boolean(header.startState)
  const unreachable = header.engineDown || (!header.hasStatus && Boolean(header.error) && !startExplains)
  const knownStatus = !unreachable && typeof header.isRunning === 'boolean'
  const regimeRunning = knownStatus ? header.isRunning : null
  const regimeDryRun = knownStatus ? header.isDryRun : null
  const regimeLifecycle = knownStatus ? header.lifecycle : null
  const statusError = startExplains ? null : header.error ?? (unreachable
    ? 'Engine unreachable'
    : header.hasStatus && !knownStatus ? 'Failed to fetch engine status' : null)
  const startup = header.startState ? { state: header.startState } : null

  const urlFundKey = `${urlExchange}::${urlPair}`
  const removedSelection = useRef(null)
  useLayoutEffect(() => {
    if (removedSelection.current === null) return
    const removed = removedSelection.current
    removedSelection.current = null
    // The removed fund's view has unmounted, releasing any unsaved draft blocker.
    if (fundMissing && removed === urlFundKey) navigate('/', { replace: true })
  }, [fundMissing, navigate, urlFundKey])

  // Committed navigation and request generations. These refs are only advanced
  // in event handlers or layout effects: an abandoned concurrent render must
  // never invalidate requests belonging to the still-committed screen.
  const selectedFund = `${currentExchange}::${currentPair}`
  const committedFundRef = useRef(selectedFund)
  const actionFenceRef = useRef({ navigationGeneration: 0, actionGeneration: 0 })
  const pendingActionRef = useRef(null)
  useLayoutEffect(() => {
    if (committedFundRef.current !== selectedFund) {
      committedFundRef.current = selectedFund
      actionFenceRef.current.navigationGeneration += 1
      actionFenceRef.current.actionGeneration += 1
      pendingActionRef.current = null

      setPendingAction(null)
      setOpenDialog(null)
      setDialogError('')
    }
  }, [selectedFund])

  // A newer action owns the controls, so it replaces any superseded one.
  const beginFundAction = (action) => {
    if (pendingActionRef.current === action) return null
    pendingActionRef.current = action

    const token = {
      navigationGeneration: actionFenceRef.current.navigationGeneration,
      actionGeneration: ++actionFenceRef.current.actionGeneration,
    }
    setPendingAction(action)
    return token
  }
  const isCurrentFundAction = (token) =>
    actionFenceRef.current.navigationGeneration === token.navigationGeneration &&
    actionFenceRef.current.actionGeneration === token.actionGeneration

  // WebSocket connection for the engine controls
  const wsConnected = useRealtimeConnection()

  const tabs = FUND_TABS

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
    const { exchanges: funds = [] } = result.data
    setExchangesError(null)
    setExchangesLoaded(true)
    const updatedFunds = read.patches.reduce((entries, { exchange, pair, patch }) =>
      applyFundState(entries, exchange, pair, patch), funds ?? [])
    setExchanges(updatedFunds)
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
    // Preserve the current tab subpath only if it is one of the fund tabs
    const currentTab = pathParts[2] || ''
    const tabValid = currentTab === '' || FUND_TABS.some(t => t.path === `/${currentTab}`)
    navigate(`/${newExchange}/${newPair}${tabValid && currentTab ? `/${currentTab}` : ''}`)
  }

  const pairQuery = () => buildPairQuery(currentPair)

  const updateRegimeControls = patch => updateFundStatus(currentExchange, currentPair, patch)
  const patchSelectedFund = () => {
    if (startExplains) return patchFundState(currentExchange, currentPair, { engineDown: false, regimeRunning: false, startup })
    if (!knownStatus && !unreachable) return
    patchFundState(currentExchange, currentPair, unreachable
      ? { engineDown: true, regimeRunning: false }
      : { engineDown: false, regimeRunning, ...(regimeDryRun != null ? { dryRun: regimeDryRun } : {}), lifecycle: regimeLifecycle, startup })
  }
  const syncSelectedFund = useEffectEvent(patchSelectedFund)

  useEffect(() => {
    syncSelectedFund()
  }, [currentExchange, currentPair, knownStatus, unreachable, regimeRunning, regimeDryRun, regimeLifecycle, header.startState])

  // Claim the action fence before sending a lifecycle request. Only the
  // current action can change the selected fund's controls. A failure
  // from the open dialog shows inside it (a toast would render beneath the
  // <dialog>); Start and Stop toast theirs.
  const runFundAction = async (action, { path, body, request, onApplied, onSuccess, failureTitle }) => {
    const token = beginFundAction(action)
    if (!token) return
    const inDialog = openDialog === action
    if (inDialog) setDialogError('')
    try {
      const result = request
        ? await request()
        : await apiPost(`/api/${currentExchange}/regime/${path}${pairQuery()}`, body, { allowEmpty: true })
      if (result.ok) onApplied?.()
      if (!isCurrentFundAction(token)) return
      // A refused precondition means the header controls are out of date. A
      // dialog action's 409 (such as removing the last fund) is not one.
      if (result.status === 409 && !inDialog) {
        fetchRegimeStatus({ replace: true })
        fetchExchanges()
      }
      if (result.ok) {
        onSuccess(result)
      } else if (inDialog) {
        setDialogError(describeMutationFailure(result))
      } else {
        addToast({ type: 'error', title: failureTitle, message: describeMutationFailure(result) })
      }
    } finally {
      if (isCurrentFundAction(token)) {
        pendingActionRef.current = null
        setPendingAction(null)
      }
    }
  }

  // The engine refuses (409) a lifecycle request whose mode or lifecycle no
  // longer matches what is on screen. An unknown mode is left out.
  const expectedMode = typeof regimeDryRun === 'boolean' ? { expectedDryRun: regimeDryRun } : {}

  const start = () => runFundAction('start', {
    path: 'start',
    body: expectedMode,
    failureTitle: 'Failed to start regime engine',
    onSuccess: (result) => {
      if (result.data?.autoClosed) {
        updateRegimeControls({ regimeRunning: false, lifecycle: 'closed', engineDown: false })
        addToast({
          type: 'info',
          title: 'Fund closed automatically',
          message: `${currentExchange}/${currentPair} had already drained when the engine started.`,
        })
        return
      }
      const status = result.data?.status
      updateRegimeControls({
        regimeRunning: true,
        dryRun: status?.isDryRun ?? regimeDryRun ?? Boolean(urlFund?.dryRun),
        lifecycle: status?.lifecycle?.lifecycle ?? regimeLifecycle ?? urlFund?.lifecycle ?? 'active',
        engineDown: false,
      })
      fetchRegimeStatus()
    },
  })

  const stop = () => runFundAction('stop', {
    path: 'stop',
    body: expectedMode,
    failureTitle: 'Failed to stop regime engine',
    onSuccess: () => updateRegimeControls({ regimeRunning: false, startup: null }),
  })

  // Close drains all open positions, then auto-stops.
  const submitClose = () => runFundAction('close', {
    path: 'close',
    body: { reason: closeFundReason || undefined },
    failureTitle: 'Failed to close fund',
    onSuccess: () => {
      updateRegimeControls({ lifecycle: 'draining' })
      setOpenDialog(null)
      fetchRegimeStatus()
      fetchExchanges()
      addToast({
        type: 'success',
        title: `Draining ${currentExchange}/${currentPair}`,
        message: 'New buys blocked. The fund closes once every open position has sold.',
      })
    },
  })

  // Reactivate moves a draining fund back to active. It changes no orders and
  // is reversible, so it runs directly with no confirmation. The same route
  // reopens a stopped closed fund. A running engine stays running; a stopped one does not start.
  const reactivate = () => runFundAction('reactivate', {
    path: 'reopen',
    body: { expectedLifecycle: 'draining', ...expectedMode },
    failureTitle: 'Failed to reactivate fund',
    onSuccess: () => {
      updateRegimeControls({ lifecycle: 'active' })
      fetchRegimeStatus()
      fetchExchanges()
      addToast({
        type: 'success',
        title: `Reactivated ${currentExchange}/${currentPair}`,
        message: regimeRunning
          ? 'New entries are allowed again. Open take-profit orders stay in place.'
          : 'Fund is active again. Click Start to resume trading.',
      })
    },
  })

  // Reopen moves lifecycle 'closed' → 'active'. It does NOT restart the engine.
  const reopen = () => runFundAction('reopen', {
    path: 'reopen',
    body: { expectedLifecycle: 'closed', ...expectedMode },
    failureTitle: 'Failed to reopen fund',
    onSuccess: () => {
      updateRegimeControls({ lifecycle: 'active' })
      fetchRegimeStatus()
      fetchExchanges()
      addToast({
        type: 'success',
        title: `Reopened ${currentExchange}/${currentPair}`,
        message: 'Fund lifecycle restored to active. Click Start to resume trading.',
      })
    },
  })

  const submitRemove = () => runFundAction('remove', {
    request: () => apiDelete(`/api/${currentExchange}/funds/${encodeURIComponent(currentPair)}`),
    failureTitle: 'Failed to remove fund',
    // The fund list is shared across routes, so reconcile a confirmed removal
    // even when the operator has navigated away while the request was pending.
    onApplied: () => {
      setExchanges(funds => {
        const removed = findFund(funds, currentExchange, currentPair)
        return funds.filter(fund => fund !== removed)
      })
      fetchExchanges()
    },
    onSuccess: ({ data }) => {
      removedSelection.current = urlFundKey
      setOpenDialog(null)
      addToast({
        type: 'success',
        title: `Removed ${currentExchange}/${currentPair}`,
        message: data?.note,
      })
    },
  })

  const submitReset = () => runFundAction('reset', {
    path: 'dry-run/reset',
    failureTitle: 'Failed to reset dry-run state',
    onSuccess: () => {
      setOpenDialog(null)
      fetchRegimeStatus({ replace: true })
    },
  })

  const requestDialog = (dialog) => {
    setDialogError('')
    setOpenDialog(dialog)
  }
  const submitDialog = { close: submitClose, remove: submitRemove, reset: submitReset }

  const fundActions = {
    pendingAction, openDialog, dialogError, closeFundReason, setCloseFundReason,
    start, stop,
    requestClose: () => {
      setCloseFundReason('')
      requestDialog('close')
    },
    reopen,
    reactivate,
    requestRemove: () => requestDialog('remove'),
    requestReset: () => requestDialog('reset'),
    confirm: () => submitDialog[openDialog]?.(),
    cancel: () => setOpenDialog(null),
  }

  // Initial load of exchanges
  const loadInitialExchanges = useEffectEvent(() => fetchExchanges())
  useEffect(() => {
    loadInitialExchanges()
  }, [])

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
        startup: state.startup ?? null,
      }
      patchFundState(state.exchange, state.pair, patch)
      if (!pollRegime || committedFundRef.current !== selectedFund) return
      if (state.exchange.toLowerCase() !== currentExchange.toLowerCase()) return
      if (state.pair && state.pair.toUpperCase() !== currentPair.toUpperCase()) return
      updateRegimeControls(patch)
    },
    onReconcile: () => {
      // State events missed while disconnected may belong to any fund.
      fetchExchanges()
      if (!pollRegime) return
      // The selected fund's badge follows its own status read, not the list.
      patchSelectedFund()
      fetchRegimeStatus()
    },
  })

  // Build full path with exchange and pair prefix
  const buildPath = (tabPath) => `/${currentExchange}/${currentPair}${tabPath}`

  return {
    // Route / fund identity
    urlExchange, urlPair, isFundRoute, currentExchange, currentPair, productId: urlFund?.productId,
    exchanges, exchangesLoaded, fundsUnavailable, exchangesError, awaitingFundList, fundMissing,
    // Engine status
    pollRegime,
    regimeRunning, regimeDryRun, regimeLifecycle, statusError, wsConnected,
    unreachable,
    statusSilent: header.statusSilent,
    startState: header.startState,
    hasStatus: header.hasStatus,
    marketStale: header.marketStale,
    positionCoverage: header.positionCoverage,
    fillDrift: header.fillDrift,
    // Tabs
    tabs, isActiveTab, buildPath,
    // Reads
    fetchExchanges, retryExchanges, fetchRegimeStatus, handleExchangeChange,
    // Lifecycle actions and their dialog state
    fundActions,
  }
}
