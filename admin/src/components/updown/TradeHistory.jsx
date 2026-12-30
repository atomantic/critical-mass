import RetryBanner from '../ui/RetryBanner'
import LoadingState from '../ui/LoadingState'
import Button from '../ui/Button'
import Card from '../ui/Card'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { TOUCH_TARGET } from '../ui/touchTarget'
import { memo, Fragment, useCallback, useEffect, useRef, useState, useId } from 'react'
import DestructiveConfirmation from '../ui/DestructiveConfirmation'
import { plural } from '../../utils/plural.mjs'
import { History, Plus, Trash2, Edit3, ArrowUp, ArrowDown, ChevronsDown } from '../icons'
import { useToast } from '../useToast'
import { runDashboardAction } from '../../utils/dashboardAction.mjs'
import { apiDelete, apiGet, apiRequest } from '../../utils/apiClient'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { useUnsavedChanges } from '../../lib/routerContext'
import { formatUsd, formatDateTime } from '../../utils/format.mjs'
import TradeForm from './TradeForm'

const fmt = (v) => formatUsd(v, { compact: true, decimals: 0 })
const pnlColor = (v) => v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400'

const kUsd = (v) => `${(v / 1000).toFixed(1)}k`
const EXIT_LABEL = { closed: 'closed', take_profit: 'TP', knocked_out: 'KO' }

// "63.6k–65.6k ×2 · TP" for app-imported trades; null for manual ones.
function contractLine(t) {
  const c = t.contract
  if (!c?.floor || !c?.ceiling) return null
  const parts = [`${kUsd(c.floor)}–${kUsd(c.ceiling)}`]
  if (t.contracts) parts[0] += ` ×${t.contracts}`
  if (t.exitType) parts.push(EXIT_LABEL[t.exitType] || t.exitType)
  return parts.join(' · ')
}

const PAGE_LIMIT = 50
const EMPTY_TRADES = []
const LOAD_ERROR = 'Could not load trade history.'

const tradesPageUrl = (offset = 0, revision = null) => {
  const params = new URLSearchParams({
    order: 'desc',
    limit: String(PAGE_LIMIT),
    offset: String(offset),
  })
  if (offset > 0 && revision) params.set('revision', revision)
  return `/api/updown/trades?${params.toString()}`
}

async function readTradesPage(offset, options, revision = null) {
  const res = await apiGet(tradesPageUrl(offset, revision), options)
  if (!res.data?.success || !Array.isArray(res.data.items)) {
    return { ok: false, error: res.error || res.data?.error || LOAD_ERROR }
  }
  const items = res.data.items
  const total = Number.isFinite(res.data.total) ? res.data.total : items.length
  const nextRevision = typeof res.data.revision === 'string' && res.data.revision.length > 0
    ? res.data.revision
    : null
  const responseOffset = Number.isFinite(res.data.offset) ? res.data.offset : offset
  const revisionMismatch = Boolean(res.data.revisionMismatch)
  return {
    ok: true,
    data: {
      items,
      total,
      revision: nextRevision,
      summary: res.data.summary ?? null,
    },
    offset: responseOffset,
    revisionMismatch,
  }
}

const TradeRow = memo(function TradeRow({
  trade: t,
  busy,
  expanded,
  onToggleExpand,
  onEdit,
  onDelete,
  registerEditButton,
}) {
  const editButtonRef = useCallback(
    (node) => registerEditButton(t.id, node),
    [registerEditButton, t.id],
  )
  const line = contractLine(t)
  const date = t.date ? formatDateTime(t.date, 'calendarDate') : '---'
  const dateLabel = <span className="whitespace-nowrap">{date}</span>
  const note = t.note || t.appNote

  return (
    <Fragment>
      <tr className="border-b border-gray-700/50 hover:bg-gray-700/20">
        <td className="py-1 pr-1 text-gray-300">
          {t.fills?.length ? (
            // eslint-disable-next-line no-restricted-syntax -- row expander
            <button
              type="button"
              disabled={busy}
              onClick={() => onToggleExpand(t.id)}
              aria-expanded={expanded}
              aria-label={`${expanded ? 'Hide' : 'Show'} fills for trade from ${date}`}
              className={`${TOUCH_TARGET} gap-1 text-left hover:text-white`}
            >
              <ChevronsDown size={12} className={expanded ? 'shrink-0 rotate-180' : 'shrink-0'} />
              <span>
                {dateLabel}
                {line && <span className="block text-xs text-gray-400">{line}</span>}
              </span>
            </button>
          ) : dateLabel}
          {note && <div className="max-w-48 whitespace-normal wrap-anywhere text-xs text-gray-400">Note: {note}</div>}
        </td>
        <td className="py-1 px-1 text-right font-mono text-gray-300">{fmt(t.cost)}</td>
        <td className="py-1 px-1 text-right font-mono text-gray-300">{fmt(t.returnAmount)}</td>
        <td className={`py-1 px-1 text-right font-mono font-medium whitespace-nowrap ${pnlColor(t.pnl)}`}>
          {formatUsd(t.pnl, { compact: true, decimals: 0, signed: true })}
        </td>
        <td className="py-1 pl-1">
          <div className="flex gap-2">
            <Button
              ref={editButtonRef}
              disabled={busy}
              onClick={() => onEdit(t)}
              aria-label={`Edit trade from ${date}`}
              variant="quiet-blue"
              size="icon"
              touchTarget="always"
              className="trade-history-touch-target"
            >
              <Edit3 size={14} />
            </Button>
            <Button
              disabled={busy}
              onClick={() => onDelete(t)}
              aria-label={`Delete trade from ${date}`}
              variant="quiet-red"
              size="icon"
              touchTarget="always"
              className="trade-history-touch-target"
            >
              <Trash2 size={14} />
            </Button>
          </div>
        </td>
      </tr>
      {expanded && (
        <tr className="border-b border-gray-700/50 bg-gray-900/60">
          <td colSpan={5} className="py-1.5 px-1 text-xs text-gray-300">
            <div className="mb-1 text-gray-400">
              BTC {t.btcPriceAtEntry?.toLocaleString() ?? '---'} → {t.btcPriceAtExit?.toLocaleString() ?? '---'}
              {t.holdMinutes != null && ` · ${Math.round(t.holdMinutes)} min`}
              {t.fees != null && ` · fees ${formatUsd(t.fees)}`}
              {t.contract?.expiryDate && ` · exp ${formatDateTime(t.contract.expiryDate, 'calendarDate')}`}
            </div>
            {t.fills.map((f, i) => (
              <div key={i} className="font-mono flex justify-between gap-2">
                <span className={f.side === 'buy' ? 'text-emerald-400' : 'text-amber-400'}>
                  {f.side === 'buy' ? 'Buy' : `Sell${f.exitType ? ` (${EXIT_LABEL[f.exitType] || f.exitType})` : ''}`} ×{f.qty}
                </span>
                <span>@ {f.btcPrice.toLocaleString()}</span>
                <span>{formatUsd(f.amount)}</span>
                <span className="text-gray-400">{f.time ? formatDateTime(f.time) : '---'}</span>
              </div>
            ))}
            {t.tpOrders?.length > 0 && (
              <div className="mt-1 text-gray-400">
                TP orders: {t.tpOrders.map(o => `${o.qty}@${o.btcPrice.toLocaleString()} ${o.status}`).join(', ')}
              </div>
            )}
          </td>
        </tr>
      )}
    </Fragment>
  )
})

const TradeTable = memo(function TradeTable({
  headingId,
  trades,
  busy,
  expandedId,
  onToggleExpand,
  onEdit,
  onDelete,
  registerEditButton,
}) {
  return (
    <ScrollableTableRegion overflow="both" aria-labelledby={headingId} className="relative max-h-96">
      <table aria-labelledby={headingId} className="w-full text-xs">
        <thead>
          <tr className="text-gray-400 border-b border-gray-700">
            <th scope="col" className="text-left py-1 pr-1">Date</th>
            <th scope="col" className="text-right py-1 px-1">Cost</th>
            <th scope="col" className="text-right py-1 px-1">Ret</th>
            <th scope="col" className="text-right py-1 px-1">P&L</th>
            <th scope="col" className="py-1 pl-1 w-10"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {trades.map(t => (
            <TradeRow
              key={t.id}
              trade={t}
              busy={busy}
              expanded={expandedId === t.id}
              onToggleExpand={onToggleExpand}
              onEdit={onEdit}
              onDelete={onDelete}
              registerEditButton={registerEditButton}
            />
          ))}
        </tbody>
      </table>
    </ScrollableTableRegion>
  )
})

function TradeHistory() {
  const headingId = useId()
  const { addToast } = useToast()
  const [deleteTrade, setDeleteTrade] = useState(null)
  const { isLocked, isBusy, runLocked } = useMutationLocks()
  const busy = isBusy('trade')
  const loadMoreControllerRef = useRef(null)
  const reloadEpochRef = useRef(0)
  const [loadingMore, setLoadingMore] = useState(false)

  const cancelLoadMore = useCallback(() => {
    reloadEpochRef.current += 1
    if (loadMoreControllerRef.current) {
      loadMoreControllerRef.current.abort()
      loadMoreControllerRef.current = null
      setLoadingMore(false)
    }
  }, [])

  // A failed read keeps the last good list and reports the failure, so an
  // outage is never shown as "No trades recorded yet".
  const { data, error: loadError, reload: fetchTrades, setData } = useOwnedResource(
    options => {
      cancelLoadMore()
      return readTradesPage(0, options)
    },
    { key: 'updown:trades', errorMessage: LOAD_ERROR },
  )

  useEffect(() => () => {
    loadMoreControllerRef.current?.abort()
    loadMoreControllerRef.current = null
  }, [])

  const loaded = data != null
  const trades = data?.items ?? EMPTY_TRADES
  const total = data?.total ?? trades.length
  const summary = data?.summary ?? null
  const [formSession, setFormSession] = useState(null)
  const formSessionSeqRef = useRef(0)
  const showForm = formSession != null
  const editId = formSession?.mode === 'edit' ? formSession.trade.id : null
  const [expandedId, setExpandedId] = useState(null)
  const formTitleRef = useRef(null)
  const addTradeRef = useRef(null)
  const editButtonRefs = useRef(new Map())
  // Focus moves only once the target can take it: Add Trade and the row
  // buttons are disabled while a mutation runs, so the request waits for busy to clear.
  const [focusRequest, setFocusRequest] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  useUnsavedChanges(busy)

  useEffect(() => {
    if (!focusRequest || busy || deleteTrade) return
    const target = focusRequest.type === 'form' ? formTitleRef.current
      : focusRequest.type === 'edit' ? editButtonRefs.current.get(focusRequest.id)
      : addTradeRef.current
    ;(target ?? addTradeRef.current)?.focus()
    setFocusRequest(null)
  }, [focusRequest, busy, deleteTrade])

  const registerEditButton = useCallback((id, node) => {
    if (node) editButtonRefs.current.set(id, node)
    else editButtonRefs.current.delete(id)
  }, [])

  const handleToggleExpand = useCallback((id) => {
    setExpandedId(current => (current === id ? null : id))
  }, [])

  // Cancel returns focus to the row that opened the form, or to Add Trade for a new trade.
  const closeForm = useCallback(() => {
    setFocusRequest(editId != null ? { type: 'edit', id: editId } : { type: 'add' })
    setFormSession(null)
  }, [editId])

  const handleSubmit = useCallback((payload, submitEditId) => {
    if (isLocked('trade')) return
    return runLocked('trade', () => {
      // Clearing first lets a repeat of the same message ("Trade saved" twice) be announced again.
      setAnnouncement('')
      return runDashboardAction({
        setBusy: () => {},
        addToast,
        failureTitle: submitEditId != null ? 'Update trade failed' : 'Save trade failed',
        failureMessage: 'Unable to save trade. Please try again.',
        request: () => (submitEditId != null
          ? apiRequest('PUT', `/api/updown/trades/${submitEditId}`, { body: payload, allowEmpty: true })
          : apiRequest('POST', '/api/updown/trades', { body: payload, allowEmpty: true })),
        onSuccess: () => {
          setFocusRequest(submitEditId != null ? { type: 'edit', id: submitEditId } : { type: 'add' })
          setAnnouncement(submitEditId != null ? 'Trade updated' : 'Trade saved')
          setFormSession(null)
          return fetchTrades()
        },
      })
    })
  }, [addToast, fetchTrades, isLocked, runLocked])

  const handleEdit = useCallback((trade) => {
    if (isLocked('trade')) return
    formSessionSeqRef.current += 1
    setFormSession({ mode: 'edit', trade, key: formSessionSeqRef.current })
    setFocusRequest({ type: 'form' })
  }, [isLocked])

  const handleDelete = (id) => {
    if (isLocked('trade')) return Promise.resolve(false)
    return runLocked('trade', () => {
      setAnnouncement('')
      return runDashboardAction({
        setBusy: () => {},
        addToast,
        failureTitle: 'Delete trade failed',
        failureMessage: 'Unable to delete trade. Please try again.',
        request: () => apiDelete(`/api/updown/trades/${id}`, { allowEmpty: true }),
        onSuccess: () => {
          // The deleted row's Edit button is gone, so focus goes to Add Trade.
          setFocusRequest({ type: 'add' })
          setAnnouncement('Trade deleted')
          setFormSession(current => (current?.mode === 'edit' && current.trade.id === id ? null : current))
          setExpandedId(current => (current === id ? null : current))
          return fetchTrades()
        },
      })
    })
  }

  const handleLoadMore = async () => {
    if (loadMoreControllerRef.current || !data) return
    const controller = new AbortController()
    loadMoreControllerRef.current = controller
    const epoch = reloadEpochRef.current
    const expectedRevision = data.revision ?? null
    const expectedTotal = data.total ?? trades.length
    setLoadingMore(true)
    try {
      const result = await readTradesPage(trades.length, { signal: controller.signal }, expectedRevision)
      if (controller.signal.aborted || loadMoreControllerRef.current !== controller || reloadEpochRef.current !== epoch) return
      if (!result.ok) {
        addToast({ type: 'error', title: 'Load more failed', message: result.error || LOAD_ERROR })
        return
      }
      // Server restarted cleanly to page 0 because the trade log revision changed.
      if (result.revisionMismatch || result.offset === 0) {
        setAnnouncement('Trade history changed; reloaded latest trades')
        setData(result.data)
        return
      }
      // Defense-in-depth for servers/mocks that do not restart server-side:
      // never merge shifted offsets into a stale snapshot; restart from page 0.
      const revisionDrifted = expectedRevision != null && result.data.revision != null && result.data.revision !== expectedRevision
      const totalDrifted = result.data.total !== expectedTotal
      if (revisionDrifted || totalDrifted) {
        const fresh = await readTradesPage(0, { signal: controller.signal })
        if (controller.signal.aborted || loadMoreControllerRef.current !== controller || reloadEpochRef.current !== epoch) return
        if (!fresh.ok) {
          addToast({ type: 'error', title: 'Load more failed', message: fresh.error || LOAD_ERROR })
          return
        }
        setAnnouncement('Trade history changed; reloaded latest trades')
        setData(fresh.data)
        return
      }
      setData(prev => {
        const merged = new Map()
        for (const item of (prev?.items ?? [])) merged.set(item.id, item)
        for (const item of result.data.items) merged.set(item.id, item)
        return {
          items: [...merged.values()],
          total: result.data.total ?? prev?.total ?? merged.size,
          revision: result.data.revision ?? prev?.revision ?? null,
          summary: result.data.summary ?? prev?.summary ?? null,
        }
      })
    } catch (error) {
      if (error?.name !== 'AbortError') {
        addToast({ type: 'error', title: 'Load more failed', message: error?.message || LOAD_ERROR })
      }
    } finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = null
        setLoadingMore(false)
      }
    }
  }

  const winRate = summary?.count > 0 ? ((summary.wins / summary.count) * 100).toFixed(0) : 0

  return (
    <Card>
      <div role="status" className="sr-only">{announcement}</div>
      {deleteTrade && (
        <DestructiveConfirmation title="Delete trade?" confirmLabel="Delete trade" onClose={() => setDeleteTrade(null)} onConfirm={async () => { if (!await handleDelete(deleteTrade.id)) throw new Error('Unable to delete trade. Please try again.') }}>
          Trade from {deleteTrade.date} ({deleteTrade.direction || 'unspecified direction'}, cost {new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(deleteTrade.cost)}) will be permanently deleted from UpDown history. This cannot be undone.
        </DestructiveConfirmation>
      )}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <History size={16} className="text-emerald-400" />
          <h2 id={headingId} className="text-sm font-semibold">Trade History</h2>
          {summary && (
            <span className="text-xs text-gray-400">{plural(summary.count, 'trade')}</span>
          )}
        </div>
        <Button
          disabled={busy}
          ref={addTradeRef}
          aria-expanded={showForm && editId == null}
          onClick={() => {
            const opening = !showForm || editId != null
            if (opening) {
              formSessionSeqRef.current += 1
              setFormSession({ mode: 'add', key: formSessionSeqRef.current })
              setFocusRequest({ type: 'form' })
            } else {
              setFormSession(null)
            }
          }}
          variant="success" size="xs" touchTarget="always" className="gap-1"
        >
          <Plus size={12} /> Add Trade
        </Button>
      </div>

      {/* P&L Summary */}
      {summary && (<>
        <div className="grid grid-cols-2 gap-1.5 mb-2 text-xs">
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">P&L</div>
            <div className={`font-mono font-semibold ${pnlColor(summary.totalPnl)}`}>
              {formatUsd(summary.totalPnl, { compact: true, decimals: 0, signed: true })}
            </div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Win Rate</div>
            <div className="font-mono font-medium text-white">
              {winRate}% <span className="text-gray-400 text-xs">{summary.wins}W/{summary.losses}L</span>
            </div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Cost</div>
            <div className="font-mono font-medium text-white">{fmt(summary.totalCost)}</div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Return</div>
            <div className="font-mono font-medium text-white">{fmt(summary.totalReturn)}</div>
          </div>
        </div>
        {summary.totalFees > 0 && (
          <div className="text-xs text-gray-400 mb-2">
            Fees {formatUsd(summary.totalFees)} across {plural(summary.appSourcedCount, 'app-imported trade')}
          </div>
        )}
        {(summary.upCount > 0 || summary.downCount > 0) && (
          <div className="grid grid-cols-2 gap-2 mb-3 text-xs">
            <div className="bg-gray-900 rounded-sm px-2 py-1.5 flex items-center gap-1.5">
              <ArrowUp size={12} className="text-green-400" />
              <div>
                <span className="text-gray-400">Up: </span>
                <span className="font-mono text-white">{summary.upWinRate != null ? `${summary.upWinRate}%` : '---'}</span>
                <span className="text-gray-400 ml-1">({summary.upCount})</span>
              </div>
            </div>
            <div className="bg-gray-900 rounded-sm px-2 py-1.5 flex items-center gap-1.5">
              <ArrowDown size={12} className="text-red-400" />
              <div>
                <span className="text-gray-400">Down: </span>
                <span className="font-mono text-white">{summary.downWinRate != null ? `${summary.downWinRate}%` : '---'}</span>
                <span className="text-gray-400 ml-1">({summary.downCount})</span>
              </div>
            </div>
          </div>
        )}
      </>)}

      {/* Add/Edit Form */}
      {showForm && (
        <TradeForm
          key={formSession.key}
          editingTrade={formSession.mode === 'edit' ? formSession.trade : null}
          busy={busy}
          formTitleRef={formTitleRef}
          onSubmit={handleSubmit}
          onCancel={closeForm}
        />
      )}

      {loadError && (
        <RetryBanner
          variant="inline"
          className="justify-between mb-2 text-xs"
          message={loaded ? `${loadError} Showing the last loaded trades.` : loadError}
          onRetry={fetchTrades}
          disabled={busy}
          touchTarget="always"
          size="xs"
        />
      )}

      {/* Trade Table */}
      {!loaded ? (
        !loadError && <LoadingState message="Loading trades..." className="text-xs text-center py-4" />
      ) : trades.length > 0 ? (
        <>
          <TradeTable
            headingId={headingId}
            trades={trades}
            busy={busy}
            expandedId={expandedId}
            onToggleExpand={handleToggleExpand}
            onEdit={handleEdit}
            onDelete={setDeleteTrade}
            registerEditButton={registerEditButton}
          />
          {total > trades.length && (
            <div className="flex items-center justify-between gap-2 mt-2 text-xs">
              <span className="text-gray-400">Showing {trades.length} of {total}</span>
              <Button
                variant="quiet"
                size="xs"
                touchTarget="always"
                disabled={busy || loadingMore}
                loading={loadingMore}
                onClick={handleLoadMore}
              >
                Load more
              </Button>
            </div>
          )}
        </>
      ) : (
        <div className="text-gray-400 text-xs text-center py-4">No trades recorded yet</div>
      )}
    </Card>
  )
}

export default memo(TradeHistory)
