import { createRequestOwner } from '../../utils/requestOwner.mjs'
import Card from '../ui/Card'
import { formatUsd, formatPrice, formatDateTime } from '../../utils/format.mjs'
import Button from '../ui/Button'
import { TOUCH_TARGET } from '../ui/touchTarget'
import { useState, useCallback, useRef, useEffect } from 'react'
import { pairQuery as buildPairQuery } from '../../utils/api'
import { plural } from '../../utils/plural.mjs'
import { apiGet, apiPost, describeMutationFailure as mutationError } from '../../utils/apiClient'
import { getBaseCurrency, getQuoteCurrency } from '../../utils/productId.mjs'
import { runUnaccountedFillsScan, describeScanProgress } from '../../utils/unaccountedFillsScan.mjs'
import { useNotify } from '../useToast'
import ImportPanel from './ImportPanel'
import TrackedTradesTable from './TrackedTradesTable'
import { useImportPanel } from './useImportPanel'
import { useTradeActions } from './useTradeActions'
import { needsAttention, truncId } from './tradeRules'

function ManualTrades({ exchange = 'coinbase', pair }) {
  const [expanded, setExpanded] = useState(false)
  const [startDate, setStartDate] = useState('')
  const [unaccountedOrders, setUnaccountedOrders] = useState([])
  const [manualTrades, setManualTrades] = useState([])
  const [loading, setLoading] = useState(false)
  const [scanProgress, setScanProgress] = useState(null)
  const [tradesLoading, setTradesLoading] = useState(false)
  // Scan failures stay inline in the panel; import/dismiss results are toasts.
  const [error, setError] = useState(null)
  const notify = useNotify()

  const [dismissing, setDismissing] = useState(null)
  const [tradesError, setTradesError] = useState(null)
  const [tradesLoaded, setTradesLoaded] = useState(false)
  // Set while a resume import runs; no tracked-trades read starts until it settles.
  const resumeImportRef = useRef(null)
  const [tradesRequest] = useState(createRequestOwner)

  const pairQuery = buildPairQuery(pair)
  // Orders are labelled with this fund's own asset and quote currency, not a fixed BTC/USD.
  const baseCurrency = getBaseCurrency(pair)
  const quoteCurrency = getQuoteCurrency(pair)

  // Each fetch takes a generation; a newer fetch, a fund switch or unmount
  // supersedes it so a stale scan never commits its result (issue #966).
  const [scanRequest] = useState(createRequestOwner)
  useEffect(() => () => {
    scanRequest.invalidate()
    setLoading(false)
    setScanProgress(null)
  }, [exchange, pairQuery, scanRequest])

  const fetchUnaccounted = useCallback(async () => {
    if (!startDate) return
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
      setUnaccountedOrders(outcome.data.unaccountedOrders || [])
    } else {
      setError(outcome.error || 'Failed to fetch')
    }
    setScanProgress(null)
    setLoading(false)
  }, [exchange, pairQuery, startDate, scanRequest])

  const fetchManualTrades = useCallback(async () => {
    if (resumeImportRef.current) return null
    const generation = tradesRequest.claim()
    const current = () => tradesRequest.owns(generation)
    setTradesLoading(true)
    try {
      const result = await apiGet(`/api/${exchange}/regime/manual-trades${pairQuery}`, { signal: tradesRequest.getSignal() })
        .catch(error => ({ ok: false, error: error.message }))
      if (!current()) return null
      if (result.ok && Array.isArray(result.data.trades)) {
        setManualTrades(result.data.trades)
        setTradesLoaded(true)
        setTradesError(null)
        return result.data.trades
      }
      setTradesError(result.error || 'Failed to load manual trades')
    } finally {
      if (current()) setTradesLoading(false)
    }
    return null
  }, [exchange, pairQuery, tradesRequest])

  // Load tracked trades with the page, not on first expand, so an outstanding
  // recovery is visible (and expanded) after a cold reload (issue #1034).
  useEffect(() => {
    let active = true
    fetchManualTrades().then((trades) => {
      if (active && (!trades || trades.some(needsAttention))) setExpanded(true)
    })
    return () => { active = false; tradesRequest.invalidate() }
  }, [fetchManualTrades, tradesRequest])

  // Applies a readback and revokes any read that started before it.
  const updateTrades = (update) => {
    tradesRequest.invalidate()
    setTradesLoading(false)
    setManualTrades(update)
  }

  // Runs a resume import with tracked-trades reads held. Revoking the read in
  // flight keeps it from resurrecting a completed intent. Resolves false when
  // another resume already holds reads.
  const holdTradesReads = async (run) => {
    if (resumeImportRef.current) return false
    resumeImportRef.current = true
    updateTrades(current => current)
    try {
      await run()
    } finally {
      resumeImportRef.current = null
    }
    return true
  }

  const handleExpand = () => {
    const next = !expanded
    setExpanded(next)
    if (next) fetchManualTrades()
  }

  // The import panel and the per-row actions keep their state here, in the
  // part of the section that stays mounted while it is collapsed.
  const importPanel = useImportPanel({
    exchange,
    pairQuery,
    unaccountedOrders,
    onImported: (orderIds) => {
      fetchManualTrades()
      setUnaccountedOrders(prev => prev.filter(o => !orderIds.includes(o.orderId)))
    },
  })
  const tradeActions = useTradeActions({
    exchange,
    pairQuery,
    onRefresh: fetchManualTrades,
    onTradesChange: updateTrades,
    onHoldReads: holdTradesReads,
  })

  const handleDismiss = async (orderId) => {
    setDismissing(orderId)
    try {
      const result = await apiPost(`/api/${exchange}/regime/dismiss-fills${pairQuery}`, { orderIds: [orderId] })
      if (result.ok) {
        setUnaccountedOrders(prev => prev.filter(o => o.orderId !== orderId))
      } else {
        notify('error', `Could not dismiss order ${truncId(orderId)}: ${mutationError(result, 'request failed')}`)
      }
    } finally {
      setDismissing(null)
    }
  }

  return (
    <Card>
      <h3 className="text-sm font-medium text-gray-300 mb-3 flex items-center gap-2">
        {/* eslint-disable-next-line no-restricted-syntax -- disclosure toggle */}
        <button
          type="button"
          onClick={handleExpand}
          aria-expanded={expanded}
          aria-controls="manual-trades-content"
          className={`${TOUCH_TARGET} flex items-center gap-2 p-0 bg-transparent border-0 text-gray-300 hover:text-gray-100 transition-colors focus:outline-hidden focus:ring-2 focus:ring-purple-400 focus:ring-offset-2 focus:ring-offset-gray-800 rounded-sm`}
        >
          <span className={`transition-transform ${expanded ? 'rotate-90' : ''}`}>&#9654;</span>
          Manual Trades
        </button>
        {manualTrades.some(t => needsAttention(t) || t.status === 'tp_pending') && (
          <span className="w-2 h-2 bg-yellow-400 rounded-full animate-pulse" />
        )}
      </h3>

      {expanded && (
        <div id="manual-trades-content" className="space-y-4">
          {/* Unaccounted Fills Section */}
          <div className="bg-gray-900/40 rounded-lg p-3">
            <h4 className="text-xs font-medium text-purple-400 mb-2">Unaccounted Exchange Fills</h4>
            <div className="flex items-center gap-2 mb-3">
              <input
                aria-label="Start Date for Unaccounted Fills"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300"
              />
              <Button
                onClick={fetchUnaccounted}
                disabled={loading || !startDate}
                variant="soft-purple" size="xs" className="font-medium"
              >
                {loading ? 'Fetching...' : 'Fetch'}
              </Button>
              {loading && (
                <span className="text-xs text-gray-400" role="status" aria-live="polite">{describeScanProgress(scanProgress)}</span>
              )}
              {unaccountedOrders.length > 0 && (
                <span className="text-xs text-gray-400">{plural(unaccountedOrders.length, 'unaccounted order')}</span>
              )}
            </div>

            {error && (
              <div className="mb-2 p-2 rounded-sm text-xs bg-red-900/30 border border-red-700/50 text-red-400">
                {error}
                <Button onClick={() => setError(null)} variant="quiet-danger" size="inline" className="ml-2">&times;</Button>
              </div>
            )}

            {unaccountedOrders.length > 0 && (
              <div className="overflow-x-auto max-h-64 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-gray-800">
                    <tr className="text-gray-400 text-left">
                      <th className="px-2 py-1">Order ID</th>
                      <th className="px-2 py-1">Side</th>
                      <th className="px-2 py-1 text-right">Size ({baseCurrency})</th>
                      <th className="px-2 py-1 text-right">Avg Price</th>
                      <th className="px-2 py-1 text-right">Total</th>
                      <th className="px-2 py-1">Time</th>
                      <th className="px-2 py-1">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unaccountedOrders.map((order) => (
                      <tr key={order.orderId} className="border-t border-gray-700/50 hover:bg-gray-700/30">
                        <td className="px-2 py-1 font-mono text-gray-400">{truncId(order.orderId)}</td>
                        <td className={`px-2 py-1 font-medium ${order.side === 'sell' ? 'text-red-400' : 'text-green-400'}`}>
                          {order.side.toUpperCase()}
                        </td>
                        <td className="px-2 py-1 text-right text-gray-300">{order.totalBtc.toFixed(8)}</td>
                        <td className="px-2 py-1 text-right text-gray-300">{formatPrice(order.avgPrice)}</td>
                        <td className="px-2 py-1 text-right text-gray-300">{formatUsd(order.totalUsdc)}</td>
                        <td className="px-2 py-1 text-gray-400">{order.time ? formatDateTime(order.time) : '-'}</td>
                        <td className="px-2 py-1 flex flex-wrap gap-2">
                          <Button
                            onClick={() => importPanel.openImportModal(order)}
                            variant="soft-primary" size="xs" touchTarget="always" className="trade-history-touch-target"
                          >
                            Import
                          </Button>
                          <Button
                            onClick={() => handleDismiss(order.orderId)}
                            disabled={dismissing === order.orderId}
                            variant="soft-secondary" size="xs" touchTarget="always" className="trade-history-touch-target"
                          >
                            {dismissing === order.orderId ? '...' : 'Dismiss'}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {importPanel.importModal && (
            <ImportPanel panel={importPanel} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} />
          )}

          <TrackedTradesTable
            baseCurrency={baseCurrency}
            quoteCurrency={quoteCurrency}
            trades={manualTrades}
            loaded={tradesLoaded}
            loading={tradesLoading}
            error={tradesError}
            onRefresh={fetchManualTrades}
            actions={tradeActions}
          />
        </div>
      )}
    </Card>
  )
}

export default ManualTrades
