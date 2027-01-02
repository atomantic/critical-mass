import { createRequestOwner } from '../../utils/requestOwner.mjs'
import Card from '../ui/Card'
import { quoteFormatters, formatDateTime, formatAsset } from '../../utils/format.mjs'
import Button from '../ui/Button'
import { FormInput } from '../ui/FormControls'
import StatusAlert from '../ui/StatusAlert'
import IconButton from '../ui/IconButton'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { Chevron } from '../ui/CollapsibleSection'
import { useState, useCallback, useRef, useEffect, useId } from 'react'
import { pairQuery as buildPairQuery } from '../../utils/api'
import { plural } from '../../utils/plural.mjs'
import { apiGet, apiPost, describeMutationFailure as mutationError } from '../../utils/apiClient'
import { getBaseCurrency, getQuoteCurrency } from '../../utils/productId.mjs'
import { runUnaccountedFillsScan, describeScanProgress } from '../../utils/unaccountedFillsScan.mjs'
import { focusIsWithin } from '../../utils/focus.mjs'
import { formatFundLabel } from '../exchangeStyles'
import { useScopedToast } from '../useToast'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { useOperationLock } from '../../hooks/useOperationLock'
import ImportPanel from './ImportPanel'
import TrackedTradesTable from './TrackedTradesTable'
import { useImportPanel } from './useImportPanel'
import { useTradeActions } from './useTradeActions'
import { needsAttention, truncId } from './tradeRules'
import { useFundConnectivity, useRegisterFundRetry } from '../shell/FundConnectivityContext'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'

function ManualTrades({
  exchange = 'coinbase',
  pair,
  defaultExpanded = false,
  embedded = false,
  disabled = false,
  operationLock,
  onBusyChange,
  onDataChange,
  onReconciled,
}) {
  const unaccountedHeadingId = useId()
  const [expanded, setExpanded] = useState(defaultExpanded || embedded)
  // The operator's edit, tied to the fund it was typed for; otherwise the last
  // sweep's start applies.
  const [typedDate, setTypedDate] = useState(null)
  const [showDismissed, setShowDismissed] = useState(false)
  const [restoring, setRestoring] = useState(null)
  // The Restore the operator used, set when its restore succeeds; cleared once
  // the re-read settles, whether or not the order left the list.
  const pendingRestoreRef = useRef(null)
  const [unaccountedOrders, setUnaccountedOrders] = useState([])
  const [lastScan, setLastScan] = useState(null)
  const [loading, setLoading] = useState(false)
  const [scanProgress, setScanProgress] = useState(null)
  // Scan failures stay inline in the panel; import/dismiss results are toasts.
  const [error, setError] = useState(null)
  const actionToast = useScopedToast()
  const { shellBannerActive } = useFundConnectivity()

  // Keyboard focus after the operator's own action: to the import form, to one
  // order's Import button, or to whichever row now sits at `index`.
  const contentRef = useRef(null)
  const unaccountedHeadingRef = useRef(null)
  const fetchButtonRef = useRef(null)
  const [focusRequest, setFocusRequest] = useState(null)
  const importButtons = () => [...(contentRef.current?.querySelectorAll('button[data-import-order]') ?? [])]
  const importForm = () => contentRef.current?.querySelector('form[data-import-order-form]')

  useEffect(() => {
    if (!focusRequest) return
    if (focusRequest.form) {
      importForm()?.querySelector('h3').focus()
      return
    }
    const buttons = importButtons()
    const target = focusRequest.orderId
      ? buttons.find(button => button.dataset.importOrder === focusRequest.orderId)
      : buttons[Math.min(focusRequest.index, buttons.length - 1)]
    ;(target && !target.disabled ? target : unaccountedHeadingRef.current)?.focus()
  }, [focusRequest])

  // Call before the rows for `orderIds` (and an open form for one of them) are
  // removed. Does nothing if the operator has moved focus elsewhere.
  const moveFocusPastRemoved = (orderIds) => {
    const buttons = importButtons()
    const openForm = importForm()
    const closingForm = orderIds.includes(openForm?.dataset.importOrderForm) ? openForm : null
    const actedOn = closingForm?.dataset.importOrderForm ?? orderIds[0]
    const at = buttons.findIndex(button => button.dataset.importOrder === actedOn)
    const isRemoved = button => orderIds.includes(button.dataset.importOrder)
    if (at < 0 || !focusIsWithin(closingForm, ...buttons.filter(isRemoved).map(button => button.closest('tr')))) return
    setFocusRequest({ index: buttons.slice(0, at).filter(button => !isRemoved(button)).length })
  }

  const [dismissing, setDismissing] = useState({})
  const dismissingRef = useRef(new Set())
  // Set while a resume import runs; no tracked-trades read starts until it settles.
  const resumeImportRef = useRef(null)

  const pairQuery = buildPairQuery(pair)
  const fundKey = `${exchange}:${pairQuery}`
  const fundLabel = formatFundLabel(exchange, pair)
  const toastTitle = fundLabel ? { title: fundLabel } : {}
  // Orders are labelled with this fund's own asset and quote currency, not a fixed BTC/USD.
  const baseCurrency = getBaseCurrency(pair)
  const quoteCurrency = getQuoteCurrency(pair)
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)

  // Each fetch takes a generation; a newer fetch, a fund switch or unmount
  // supersedes it so a stale scan never commits its result (issue #966).
  const [scanRequest] = useState(createRequestOwner)
  useEffect(() => () => {
    scanRequest.invalidate()
    setLoading(false)
    setScanProgress(null)
    setUnaccountedOrders([])
    setLastScan(null)
    setError(null)
  }, [exchange, pairQuery, scanRequest])

  // Load tracked trades with the page, not on first expand, so an outstanding
  // recovery is visible (and expanded) after a cold reload (issue #1034). A
  // failed refresh keeps the last good list on screen.
  const tradesUrl = `/api/${exchange}/regime/manual-trades${pairQuery}`
  const tracked = useOwnedResource(async (options) => {
    const result = await apiGet(tradesUrl, options)
    return result.ok && Array.isArray(result.data.trades)
      ? { ok: true, data: result.data }
      : { ok: false, error: result.error }
  }, { key: tradesUrl, errorMessage: 'Failed to load manual trades' })
  const manualTrades = tracked.data?.trades ?? []
  const dismissedOrderIds = tracked.data?.dismissedOrderIds ?? []
  const startDate = typedDate?.fund === tradesUrl ? typedDate.value : tracked.data?.scanStartDate?.slice(0, 10) ?? ''

  const fetchUnaccounted = useCallback(async () => {
    if (!startDate || disabled) return
    const generation = scanRequest.claim()
    const isCancelled = () => !scanRequest.owns(generation)
    setLoading(true)
    setScanProgress(null)
    setError(null)
    // The engine runs the history scan as a job; this start/poll loop shows
    // progress and then the complete result or a genuine failure.
    const outcome = await runUnaccountedFillsScan({
      exchange,
      pairQuery,
      startDate,
      isCancelled,
      onProgress: (progress) => { if (!isCancelled()) setScanProgress(progress) },
    })
    if (outcome.status === 'cancelled' || isCancelled()) return
    if (outcome.status === 'complete') {
      const orders = outcome.data.unaccountedOrders || []
      setUnaccountedOrders(orders)
      setLastScan({ fund: tradesUrl, startDate, count: orders.length })
    } else {
      setUnaccountedOrders([])
      setLastScan(null)
      setError(outcome.error || 'Failed to fetch')
    }
    setScanProgress(null)
    setLoading(false)
  }, [disabled, exchange, pairQuery, startDate, scanRequest, tradesUrl])

  const fetchManualTrades = useCallback(
    () => (resumeImportRef.current ? Promise.resolve(null) : tracked.reload()),
    [tracked],
  )
  useRegisterFundRetry(fetchManualTrades)

  const onDataChangeRef = useRef(onDataChange)
  useEffect(() => {
    onDataChangeRef.current = onDataChange
  }, [onDataChange])

  useEffect(() => {
    if (tracked.data) onDataChangeRef.current?.(tracked.data)
  }, [tracked.data])

  // Runs a resume import with tracked-trades reads held. Revoking the read in
  // flight keeps it from resurrecting a completed intent (setData also settles
  // the loading flag). Resolves false when another resume already holds reads.
  const holdTradesReads = async (run) => {
    if (resumeImportRef.current) return false
    resumeImportRef.current = true
    tracked.setData(current => current)
    try {
      await run()
    } finally {
      resumeImportRef.current = null
    }
    return true
  }

  // The first read of a fund opens the section when it fails (unless the shell
  // connectivity banner already explains the offline outage) or finds a trade
  // that needs attention.
  const autoExpandedFor = useRef(null)
  useEffect(() => {
    if (tracked.loading || autoExpandedFor.current === tradesUrl) return
    if (!tracked.data && shellBannerActive) return
    autoExpandedFor.current = tradesUrl
    if (!tracked.data || tracked.data?.trades.some(needsAttention)) setExpanded(true)
  }, [tradesUrl, tracked.loading, tracked.data, shellBannerActive])

  const handleExpand = () => {
    const next = !expanded
    setExpanded(next)
    if (next) fetchManualTrades()
  }

  const { acquire: acquireManualLock } = useOperationLock(operationLock, 'manual')

  const onReconciledRef = useRef(onReconciled)
  useEffect(() => {
    onReconciledRef.current = onReconciled
  }, [onReconciled])

  // Re-reads the tracked list and tells the shell the fund's trades may have changed.
  const refreshTracked = () => {
    const read = fetchManualTrades()
    onReconciledRef.current?.()
    return read
  }

  // The import panel and the per-row actions keep their state here, in the
  // part of the section that stays mounted while it is collapsed.
  const importPanel = useImportPanel({
    exchange,
    pairQuery,
    unaccountedOrders,
    disabled,
    operationLock,
    onImported: (orderIds) => {
      moveFocusPastRemoved(orderIds)
      fetchManualTrades()
      setUnaccountedOrders(prev => prev.filter(o => !orderIds.includes(o.orderId)))
      onReconciledRef.current?.()
    },
    onImportFailed: refreshTracked,
  })
  const tradeActions = useTradeActions({
    exchange,
    pairQuery,
    onRefresh: refreshTracked,
    onTradesChange: (update) => tracked.setData(current => current && { ...current, trades: update(current.trades) }),
    onHoldReads: holdTradesReads,
    disabled,
    operationLock,
  })

  const isBusy = Boolean(
    importPanel.importing
    || Object.keys(dismissing).length > 0
    || restoring !== null
    || tradeActions.resumingImport !== null
    || tradeActions.deleting !== null
    || Object.keys(tradeActions.recovering).length > 0
    || Object.keys(tradeActions.checking).length > 0,
  )
  const onBusyChangeRef = useRef(onBusyChange)
  useEffect(() => {
    onBusyChangeRef.current = onBusyChange
  }, [onBusyChange])
  useEffect(() => {
    onBusyChangeRef.current?.(isBusy)
    return () => { onBusyChangeRef.current?.(false) }
  }, [isBusy])

  const handleDismiss = async (orderId) => {
    if (disabled || dismissingRef.current.has(orderId)) return
    const release = acquireManualLock()
    if (!release) return
    const scope = `dismiss:${fundKey}:${orderId}`
    actionToast.clear(scope)
    dismissingRef.current.add(orderId)
    setDismissing(current => ({ ...current, [orderId]: true }))
    try {
      const result = await apiPost(`/api/${exchange}/regime/dismiss-fills${pairQuery}`, { orderIds: [orderId] })
      if (result.ok) {
        moveFocusPastRemoved([orderId])
        setUnaccountedOrders(prev => prev.filter(o => o.orderId !== orderId))
        fetchManualTrades()
      } else {
        actionToast.emit(scope, {
          type: 'error',
          ...toastTitle,
          message: `Could not dismiss order ${truncId(orderId)}: ${mutationError(result, 'request failed', { exchange })}`,
        })
      }
    } finally {
      dismissingRef.current.delete(orderId)
      setDismissing(current => {
        const next = { ...current }
        delete next[orderId]
        return next
      })
      release()
    }
  }

  // A disabled button cannot take focus: `preferred`, else Fetch, else the heading.
  const focusOrFallBack = (preferred) => {
    [preferred, fetchButtonRef.current, unaccountedHeadingRef.current].find(target => target && !target.disabled)?.focus()
  }

  const handleRestore = async (orderId) => {
    if (disabled) return
    const release = acquireManualLock()
    if (!release) return
    const scope = `restore:${fundKey}:${orderId}`
    actionToast.clear(scope)
    setRestoring(orderId)
    let shouldRefetch = false
    try {
      const result = await apiPost(`/api/${exchange}/regime/undismiss-fills${pairQuery}`, { orderIds: [orderId] })
      if (result.ok) {
        // The row leaves the list only when the re-read commits, so the focus
        // move waits for it (see the effect below).
        pendingRestoreRef.current = { orderId, index: dismissedOrderIds.indexOf(orderId), fund: tradesUrl }
        // Zero means a tracked trade owns the order now; the re-read drops it.
        if (result.data.restored === 0) {
          actionToast.emit(scope, {
            type: 'warning',
            ...toastTitle,
            message: `Order ${truncId(orderId)} belongs to a tracked trade and was not restored.`,
          })
          fetchManualTrades()
        } else {
          fetchManualTrades()
          if (startDate) {
            actionToast.emit(scope, {
              type: 'success',
              ...toastTitle,
              message: `Restored order ${truncId(orderId)}.`,
            })
            shouldRefetch = true
          } else {
            actionToast.emit(scope, {
              type: 'success',
              ...toastTitle,
              message: `Restored order ${truncId(orderId)}. Set a Start Date and fetch to list it.`,
            })
          }
        }
      } else {
        actionToast.emit(scope, {
          type: 'error',
          ...toastTitle,
          message: `Could not restore order ${truncId(orderId)}: ${mutationError(result, 'request failed', { exchange })}`,
        })
      }
    } finally {
      setRestoring(null)
      release()
    }
    if (shouldRefetch) void fetchUnaccounted()
  }

  useEffect(() => {
    const pending = pendingRestoreRef.current
    if (!pending || restoring !== null || tracked.loading) return
    pendingRestoreRef.current = null
    const stillListed = (tracked.data?.dismissedOrderIds ?? []).includes(pending.orderId)
    if (pending.fund !== tradesUrl || stillListed || !focusIsWithin()) return
    const buttons = [...(contentRef.current?.querySelectorAll('button[data-restore-order]') ?? [])]
    focusOrFallBack(buttons[Math.min(pending.index, buttons.length - 1)])
  }, [tracked.data, restoring, tracked.loading, tradesUrl])

  // The error banner holding Retry goes away as the scan starts, so focus Fetch.
  const handleRetryFetch = () => {
    fetchButtonRef.current?.focus()
    void fetchUnaccounted()
  }

  // The banner's Dismiss button goes with the banner, so move focus first.
  const handleDismissError = () => {
    focusOrFallBack()
    setError(null)
  }

  const handleOpenImport = (order) => {
    importPanel.open(order)
    setFocusRequest({ form: true })
  }

  const handleCancelImport = () => {
    if (focusIsWithin(importForm())) setFocusRequest({ orderId: importPanel.draft.order.orderId })
    importPanel.close()
  }

  const content = (
    <div id="manual-trades-content" ref={contentRef} className="space-y-4">
      {/* Unaccounted Fills Section */}
      <div className="bg-gray-900/40 rounded-lg p-3">
        <h3 id={unaccountedHeadingId} ref={unaccountedHeadingRef} tabIndex={-1} className="text-xs font-medium text-purple-400 mb-2">Unaccounted Exchange Fills</h3>
        <div className="flex flex-wrap items-end gap-2 mb-3">
          <FormInput
            label="Start Date"
            type="date"
            value={startDate}
            onChange={(value) => setTypedDate({ fund: tradesUrl, value })}
          />
          <Button
            ref={fetchButtonRef}
            onClick={fetchUnaccounted}
            loading={loading}
            loadingLabel="Fetching..."
            disabled={disabled || !startDate}
            variant="soft-purple" size="xs" className="font-medium"
          >
            Fetch
          </Button>
          {loading && (
            <span className="text-xs text-gray-400" role="status" aria-live="polite">{describeScanProgress(scanProgress)}</span>
          )}
          {unaccountedOrders.length > 0 && (
            <span className="text-xs text-gray-400">{plural(unaccountedOrders.length, 'unaccounted order')}</span>
          )}
        </div>

        {error && (
          <StatusAlert
            tone="error"
            size="compact"
            className="mb-2"
            action={
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  type="button"
                  onClick={handleRetryFetch}
                  disabled={disabled || loading || !startDate}
                  variant="secondary"
                  size="micro"
                >
                  Retry
                </Button>
                <IconButton label="Dismiss error" onClick={handleDismissError} variant="quiet-danger" size="icon">&times;</IconButton>
              </div>
            }
          >
            {formatOperatorErrorText(error, { exchange })}
          </StatusAlert>
        )}

        {!loading && !error && lastScan?.fund === tradesUrl && lastScan.count === 0 && unaccountedOrders.length === 0 && (
          <p className="mb-2 text-xs text-gray-400" role="status">
            No unaccounted fills found since {lastScan.startDate}.
          </p>
        )}

        {dismissedOrderIds.length > 0 && (
          <div className="mb-2 text-xs">
            <Button onClick={() => setShowDismissed(v => !v)} aria-expanded={showDismissed} variant="secondary" size="micro">
              Dismissed ({dismissedOrderIds.length})
            </Button>
            {showDismissed && (
              <ul className="mt-1 max-h-32 overflow-y-auto">
                {dismissedOrderIds.map((orderId) => (
                  <li key={orderId} className="flex items-center gap-2 py-0.5">
                    <span className="font-mono text-gray-400" title={orderId}>{truncId(orderId)}</span>
                    <Button
                      onClick={() => handleRestore(orderId)}
                      data-restore-order={orderId}
                      loading={restoring === orderId}
                      loadingLabel="..."
                      disabled={disabled || (restoring !== null && restoring !== orderId)}
                      variant="soft-secondary" size="micro" aria-label={`Restore order ${orderId}`}
                    >
                      Restore
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {unaccountedOrders.length > 0 && (
          <ScrollableTableRegion overflow="both" aria-labelledby={unaccountedHeadingId} className="max-h-64">
            <table aria-labelledby={unaccountedHeadingId} className="w-full text-xs">
              <thead className="sticky top-0 bg-gray-800">
                <tr className="text-gray-400 text-left">
                  <th scope="col" className="px-2 py-1">Order ID</th>
                  <th scope="col" className="px-2 py-1">Side</th>
                  <th scope="col" className="px-2 py-1 text-right">Size ({baseCurrency})</th>
                  <th scope="col" className="px-2 py-1 text-right">Avg Price</th>
                  <th scope="col" className="px-2 py-1 text-right">Total</th>
                  <th scope="col" className="px-2 py-1">Time</th>
                  <th scope="col" className="px-2 py-1">Actions</th>
                </tr>
              </thead>
              <tbody>
                {unaccountedOrders.map((order) => {
                  const isOpen = importPanel.draft?.order.orderId === order.orderId
                  return (
                  <tr
                    key={order.orderId}
                    aria-current={isOpen ? 'true' : undefined}
                    className={`border-t border-gray-700/50 ${isOpen ? 'bg-purple-600/20' : 'hover:bg-gray-700/30'}`}
                  >
                    <td className="px-2 py-1 font-mono text-gray-400" title={order.orderId}>{truncId(order.orderId)}</td>
                    <td className={`px-2 py-1 font-medium ${order.side === 'sell' ? 'text-red-400' : 'text-green-400'}`}>
                      {order.side.toUpperCase()}
                    </td>
                    <td className="px-2 py-1 text-right text-gray-300">{formatAsset(order.totalBtc)}</td>
                    <td className="px-2 py-1 text-right text-gray-300">{formatPrice(order.avgPrice)}</td>
                    <td className="px-2 py-1 text-right text-gray-300">{formatMoney(order.totalUsdc)}</td>
                    <td className="px-2 py-1 text-gray-400 whitespace-nowrap">{order.time ? formatDateTime(order.time, 'localStamp') : '-'}</td>
                    <td className="px-2 py-1 flex flex-wrap gap-2">
                      <Button
                        onClick={() => handleOpenImport(order)}
                        data-import-order={order.orderId}
                        aria-label={`Import ${order.side.toUpperCase()} order ${order.orderId}`}
                        disabled={disabled}
                        variant="soft-primary" size="xs" touchTarget="always" className="trade-history-touch-target"
                      >
                        Import
                      </Button>
                      <Button
                        onClick={() => handleDismiss(order.orderId)}
                        aria-label={`${dismissing[order.orderId] ? 'Dismissing' : 'Dismiss'} ${order.side.toUpperCase()} order ${order.orderId}`}
                        disabled={disabled}
                        loading={Boolean(dismissing[order.orderId])}
                        loadingLabel="..."
                        variant="soft-secondary" size="xs" touchTarget="always" className="trade-history-touch-target"
                      >
                        Dismiss
                      </Button>
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </ScrollableTableRegion>
        )}
      </div>

      {importPanel.draft && (
        <ImportPanel panel={importPanel} onCancel={handleCancelImport} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} />
      )}

      <TrackedTradesTable
        baseCurrency={baseCurrency}
        quoteCurrency={quoteCurrency}
        trades={manualTrades}
        loaded={tracked.data !== null}
        loading={tracked.loading}
        error={tracked.error ? formatOperatorErrorText(tracked.error, { exchange }) : null}
        onRefresh={fetchManualTrades}
        actions={tradeActions}
        disabled={disabled}
      />
    </div>
  )

  if (embedded) return content

  return (
    <Card>
      <h2 className="text-sm font-medium text-gray-300 mb-3 flex items-center gap-2">
        <Button
          onClick={handleExpand}
          aria-expanded={expanded}
          aria-controls="manual-trades-content"
          variant="outline"
          size="bare"
          className="gap-2 text-gray-300 hover:text-gray-100 focus:outline-hidden focus:ring-2 focus:ring-purple-400 focus:ring-offset-2 focus:ring-offset-gray-800"
        >
          <Chevron open={expanded} />
          Manual Trades
        </Button>
        {manualTrades.some(t => needsAttention(t) || t.status === 'tp_pending') && (
          <span className="inline-flex items-center">
            <span aria-hidden="true" className="w-2 h-2 bg-yellow-400 rounded-full animate-pulse" />
            <span className="sr-only">Manual trades need attention</span>
          </span>
        )}
      </h2>

      {expanded && content}
    </Card>
  )
}

export default ManualTrades
