import { useState, useEffect, useEffectEvent, useLayoutEffect, useRef, useCallback, useSyncExternalStore } from 'react'
import { useRealtimeConnection } from './useRealtimeConnection'
import useRegimeStateEvents from './useRegimeStateEvents'
import findFund from '../utils/findFund'
import { pairQuery as buildPairQuery } from '../utils/api'
import { apiDelete, apiGet, apiPost, describeMutationFailure } from '../utils/apiClient'
import { updateFundStatus, applyStatusPatch } from './useFundStatus'
import { createFundStatusOwner } from '../utils/regimeStatusSnapshot.mjs'

// Every fund shows the same tabs (charts live on the Dashboard).
const FUND_TABS = Object.freeze([
  { name: 'Dashboard', path: '' },
  { name: 'Cost Basis', path: '/cost-basis' },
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
  // 'close' | 'reopen' | 'remove' | 'reset'. Mirrors pendingActionRef for rendering.
  const [pendingAction, setPendingAction] = useState(null)
  // The open lifecycle confirmation: null | 'close' | 'reopen' | 'remove' | 'reset'.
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
  const { header, reload: fetchRegimeStatus, apply: applyHeaderPatch } = useFundHeader(
    pollRegime ? currentExchange : null, currentPair,
  )
  const unreachable = header.engineDown || Boolean(header.error)
  const knownStatus = !unreachable && typeof header.isRunning === 'boolean'
  const regimeRunning = knownStatus ? header.isRunning : null
  const regimeDryRun = knownStatus ? header.isDryRun : null
  const regimeLifecycle = knownStatus ? header.lifecycle : null
  const statusError = header.error || (header.hasStatus && !knownStatus && !unreachable)
    ? 'Failed to fetch engine status'
    : unreachable ? 'Engine unreachable' : null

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

  const start = () => runFundAction('start', {
    path: 'start',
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
    failureTitle: 'Failed to stop regime engine',
    onSuccess: () => updateRegimeControls({ regimeRunning: false }),
  })

  // Close drains the current cycle, then auto-stops.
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
        message: 'New entries blocked. Fund will close after the current cycle\'s TP fills.',
      })
    },
  })

  // Reopen moves lifecycle 'closed' → 'active'. It does NOT restart the engine.
  const submitReopen = () => runFundAction('reopen', {
    path: 'reopen',
    failureTitle: 'Failed to reopen fund',
    onSuccess: () => {
      updateRegimeControls({ lifecycle: 'active' })
      setOpenDialog(null)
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
  const submitDialog = { close: submitClose, reopen: submitReopen, remove: submitRemove, reset: submitReset }

  const fundActions = {
    pendingAction, openDialog, dialogError, closeFundReason, setCloseFundReason,
    start, stop,
    requestClose: () => {
      setCloseFundReason('')
      requestDialog('close')
    },
    requestReopen: () => requestDialog('reopen'),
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
    urlExchange, urlPair, isFundRoute, currentExchange, currentPair, productId: urlFund?.productId,
    exchanges, exchangesLoaded, fundsUnavailable, exchangesError, awaitingFundList, fundMissing,
    // Engine status
    pollRegime,
    regimeRunning, regimeDryRun, regimeLifecycle, statusError, wsConnected,
    // Tabs
    tabs, isActiveTab, buildPath,
    // Reads
    fetchExchanges, retryExchanges, fetchRegimeStatus, handleExchangeChange,
    // Lifecycle actions and their dialog state
    fundActions,
  }
}
