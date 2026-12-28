import RetryBanner from '../ui/RetryBanner'
import LoadingState from '../ui/LoadingState'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { FormInput } from '../ui/FormControls'
import { TOUCH_TARGET } from '../ui/touchTarget'
import { memo, Fragment, useEffect, useRef, useState, useId } from 'react'
import DestructiveConfirmation from '../ui/DestructiveConfirmation'
import { plural } from '../../utils/plural.mjs'
import { History, Plus, Trash2, Edit3, Check, X, ArrowUp, ArrowDown, ChevronsDown } from '../icons'
import { useToast } from '../useToast'
import { runDashboardAction } from '../../utils/dashboardAction.mjs'
import { apiDelete, apiGet, apiRequest } from '../../utils/apiClient'
import { completePagedItems } from '../../utils/pagedList.mjs'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { useUnsavedChanges } from '../../lib/routerContext'
import { parseTradeAmountExpression } from './tradeAmountExpression'
import { formatUsd, formatDateTime } from '../../utils/format.mjs'

const fmt = (v) => formatUsd(v, { compact: true, decimals: 0 })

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

function isExpression(str) {
  return typeof str === 'string' && str.includes('+')
}

const INVALID_AMOUNT_MESSAGE = 'Enter a finite number or sum, such as 200+300.'
const LOAD_ERROR = 'Could not load trade history.'

// The whole list or nothing: a failed page keeps the last good list on screen.
async function readTrades(options) {
  const first = await apiGet('/api/updown/trades', options)
  if (!first.data?.success || !Array.isArray(first.data.items)) return { ok: false, error: first.error || first.data?.error }
  try {
    const items = await completePagedItems('/api/updown/trades', first.data, options)
    return { ok: true, data: { items, summary: first.data.summary ?? null } }
  } catch {
    return { ok: false, error: LOAD_ERROR }
  }
}

function TradeHistory() {
  const headingId = useId()
  const costId = useId()
  const returnId = useId()
  const directionId = useId()
  const costErrorId = useId()
  const returnErrorId = useId()
  const importedAmountsId = useId()
  const { addToast } = useToast()
  const [deleteTrade, setDeleteTrade] = useState(null)
  const { isLocked, isBusy, runLocked } = useMutationLocks()
  const busy = isBusy('trade')
  // A failed read keeps the last good list and reports the failure, so an
  // outage is never shown as "No trades recorded yet".
  const { data, error: loadError, reload: fetchTrades } = useOwnedResource(readTrades, { errorMessage: LOAD_ERROR })
  const loaded = data != null
  const trades = data?.items ?? []
  const summary = data?.summary ?? null
  const [showForm, setShowForm] = useState(false)
  const [editId, setEditId] = useState(null)
  const [editingImported, setEditingImported] = useState(false)
  const [form, setForm] = useState({ date: '', cost: '', returnAmount: '', note: '', direction: '', boughtTime: '' })
  const [initialForm, setInitialForm] = useState(null)
  const [validationErrors, setValidationErrors] = useState({})
  const [expandedId, setExpandedId] = useState(null)
  const formTitleId = useId()
  const formTitleRef = useRef(null)
  const addTradeRef = useRef(null)
  const editButtonRefs = useRef(new Map())
  // Focus moves only once the target can take it: Add Trade and the row
  // buttons are disabled while a mutation runs, so the request waits for busy to clear.
  const [focusRequest, setFocusRequest] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  const parsedCost = parseTradeAmountExpression(form.cost)
  const parsedReturnAmount = parseTradeAmountExpression(form.returnAmount)
  const editingTrade = editId != null ? trades.find(t => t.id === editId) : null
  const isFormDirty = showForm && initialForm != null && Object.keys(initialForm).some(
    key => form[key] !== initialForm[key],
  )
  useUnsavedChanges(isFormDirty || busy)

  useEffect(() => {
    if (!focusRequest || busy || deleteTrade) return
    const target = focusRequest.type === 'form' ? formTitleRef.current
      : focusRequest.type === 'edit' ? editButtonRefs.current.get(focusRequest.id)
      : addTradeRef.current
    ;(target ?? addTradeRef.current)?.focus()
    setFocusRequest(null)
  }, [focusRequest, busy, deleteTrade])

  const createBlankForm = () => ({
    // Local calendar date: "Bought at" is a local time on this date, and the
    // UTC date is already tomorrow on a US evening.
    date: formatDateTime(new Date(), 'dateInput'),
    cost: '',
    returnAmount: '',
    note: '',
    direction: '',
    boughtTime: '',
  })

  const resetForm = () => {
    setForm(createBlankForm())
    setInitialForm(null)
    setShowForm(false)
    setEditId(null)
    setEditingImported(false)
    setValidationErrors({})
  }

  // Cancel returns focus to the row that opened the form, or to Add Trade for a new trade.
  const closeForm = () => {
    setFocusRequest(editId != null ? { type: 'edit', id: editId } : { type: 'add' })
    resetForm()
  }

  const updateAmount = (field, value) => {
    setForm(current => ({ ...current, [field]: value }))
    setValidationErrors(current => ({ ...current, [field]: undefined }))
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    if (isLocked('trade')) return
    const errors = {
      cost: Number.isNaN(parsedCost) ? INVALID_AMOUNT_MESSAGE : undefined,
      returnAmount: Number.isNaN(parsedReturnAmount) ? INVALID_AMOUNT_MESSAGE : undefined,
    }
    if (!editingImported && (errors.cost || errors.returnAmount)) {
      setValidationErrors(errors)
      return
    }
    // On an edit, an emptied field is sent as null so the server clears it.
    const blank = editId != null ? null : undefined
    const payload = {
      date: form.date,
      ...(!editingImported && { cost: parsedCost, returnAmount: parsedReturnAmount }),
      note: form.note,
      direction: form.direction || blank,
      // Local date + time the option was bought; lets the server record the
      // chart price at the real entry instead of at log time.
      boughtAt: form.date && form.boughtTime ? new Date(`${form.date}T${form.boughtTime}`).toISOString() : blank,
    }

    return runLocked('trade', () => {
      // Clearing first lets a repeat of the same message ("Trade saved" twice) be announced again.
      setAnnouncement('')
      return runDashboardAction({
        setBusy: () => {},
        addToast,
        failureTitle: editId != null ? 'Update trade failed' : 'Save trade failed',
        failureMessage: 'Unable to save trade. Please try again.',
        request: () => (editId != null
          ? apiRequest('PUT', `/api/updown/trades/${editId}`, { body: payload, allowEmpty: true })
          : apiRequest('POST', '/api/updown/trades', { body: payload, allowEmpty: true })),
        onSuccess: () => {
          setFocusRequest(editId != null ? { type: 'edit', id: editId } : { type: 'add' })
          setAnnouncement(editId != null ? 'Trade updated' : 'Trade saved')
          resetForm()
          return fetchTrades()
        },
      })
    })
  }

  const handleEdit = (trade) => {
    if (busy || isLocked('trade')) return
    const nextForm = {
      date: trade.date || '',
      cost: trade.cost?.toString() || '',
      returnAmount: trade.returnAmount?.toString() || '',
      note: trade.note || '',
      direction: trade.direction || '',
      boughtTime: trade.entryTimeSource === 'operator' && trade.entryTime ? formatDateTime(trade.entryTime, 'timeInput') : '',
    }
    setForm(nextForm)
    setInitialForm(nextForm)
    setEditId(trade.id)
    setEditingImported(trade.source === 'app-order-history')
    setShowForm(true)
    setValidationErrors({})
    setFocusRequest({ type: 'form' })
  }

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
          return fetchTrades()
        },
      })
    })
  }

  const pnlColor = (v) => v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400'
  const winRate = summary?.count > 0 ? ((summary.wins / summary.count) * 100).toFixed(0) : 0

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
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
            <span className="text-xs text-gray-400">{plural(summary.count, "trade")}</span>
          )}
        </div>
        <Button
          disabled={busy}
          ref={addTradeRef}
          aria-expanded={showForm && editId == null}
          onClick={() => {
            const opening = !showForm || editId != null
            const blankForm = createBlankForm()
            setForm(blankForm)
            setInitialForm(opening ? blankForm : null)
            setShowForm(opening)
            setEditId(null)
            setEditingImported(false)
            setValidationErrors({})
            if (opening) setFocusRequest({ type: 'form' })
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
            <div className="text-gray-400 text-2xs">P&L</div>
            <div className={`font-mono font-semibold ${pnlColor(summary.totalPnl)}`}>
              {formatUsd(summary.totalPnl, { compact: true, decimals: 0, signed: true })}
            </div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-2xs">Win Rate</div>
            <div className="font-mono font-medium text-white">
              {winRate}% <span className="text-gray-400 text-2xs">{summary.wins}W/{summary.losses}L</span>
            </div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-2xs">Cost</div>
            <div className="font-mono font-medium text-white">{fmt(summary.totalCost)}</div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-2xs">Return</div>
            <div className="font-mono font-medium text-white">{fmt(summary.totalReturn)}</div>
          </div>
        </div>
        {summary.totalFees > 0 && (
          <div className="text-2xs text-gray-400 mb-2">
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
        <form onSubmit={handleSubmit} aria-labelledby={formTitleId} className="bg-gray-900 border border-gray-700 rounded-lg p-3 mb-3 space-y-2">
          <h3 id={formTitleId} ref={formTitleRef} tabIndex={-1} className="text-xs font-medium text-emerald-400 mb-1">
            {editId != null ? `Edit trade from ${editingTrade?.date ? formatDateTime(editingTrade.date, 'calendarDate') : '---'}` : 'New trade'}
          </h3>
          <FormInput label="Date" type="date" disabled={busy} value={form.date} onChange={date => setForm({ ...form, date })} controlClassName="min-w-0" />
          <div className="grid grid-cols-2 gap-2">
            <div>
              <FormInput
                id={costId}
                label="Cost (Open)"
                disabled={busy}
                readOnly={editingImported}
                type="text"
                inputMode="decimal"
                value={form.cost}
                onChange={value => updateAmount('cost', value)}
                placeholder={editingImported ? undefined : '200+300'}
                required={!editingImported}
                aria-invalid={Boolean(validationErrors.cost)}
                aria-describedby={editingImported ? importedAmountsId : validationErrors.cost ? costErrorId : undefined}
              />
              {validationErrors.cost && (
                <StatusAlert id={costErrorId} tone="error" variant="inline" className="text-2xs mt-0.5">{validationErrors.cost}</StatusAlert>
              )}
              {isExpression(form.cost) && !Number.isNaN(parsedCost) && (
                <div className="text-2xs text-emerald-400 mt-0.5">= {fmt(parsedCost)}</div>
              )}
            </div>
            <div>
              <FormInput
                id={returnId}
                label="Return (Close)"
                disabled={busy}
                readOnly={editingImported}
                type="text"
                inputMode="decimal"
                value={form.returnAmount}
                onChange={value => updateAmount('returnAmount', value)}
                placeholder={editingImported ? undefined : '300+350'}
                required={!editingImported}
                aria-invalid={Boolean(validationErrors.returnAmount)}
                aria-describedby={editingImported ? importedAmountsId : validationErrors.returnAmount ? returnErrorId : undefined}
              />
              {validationErrors.returnAmount && (
                <StatusAlert id={returnErrorId} tone="error" variant="inline" className="text-2xs mt-0.5">{validationErrors.returnAmount}</StatusAlert>
              )}
              {isExpression(form.returnAmount) && !Number.isNaN(parsedReturnAmount) && (
                <div className="text-2xs text-emerald-400 mt-0.5">= {fmt(parsedReturnAmount)}</div>
              )}
            </div>
          </div>
          {editingImported && (
            <p id={importedAmountsId} className="text-2xs text-gray-400">
              Amounts come from app fills. Re-import to change them.
            </p>
          )}
          <FormInput label="Bought at (optional — teaches the dip-buy detector your entry)" type="time" disabled={busy} value={form.boughtTime} onChange={boughtTime => setForm({ ...form, boughtTime })} />
          <div>
            <span id={directionId} className="text-2xs text-gray-400 block mb-0.5">Direction</span>
            <div role="group" aria-labelledby={directionId} className="flex gap-1">
              {['', 'up', 'down'].map(d => (
                <Button
                  disabled={busy}
                  key={d}
                  type="button"
                  onClick={() => setForm({ ...form, direction: d })}
                  aria-pressed={form.direction === d}
                  variant={form.direction === d ? (d === 'up' ? 'success' : d === 'down' ? 'destructive' : 'secondary') : 'ghost'} size="xs" className="flex-1"
                >
                  {d === '' ? 'Auto' : d === 'up' ? 'Up' : 'Down'}
                </Button>
              ))}
            </div>
          </div>
          <FormInput label="Note (optional)" type="text" disabled={busy} value={form.note} onChange={note => setForm({ ...form, note })} placeholder="e.g. Up $500 range, hit target" />
          {form.cost && form.returnAmount && !Number.isNaN(parsedCost) && !Number.isNaN(parsedReturnAmount) && (
            <div className="text-xs">
              <span className="text-gray-400">P&L: </span>
              <span className={pnlColor(parsedReturnAmount - parsedCost)}>
                {fmt(parsedReturnAmount - parsedCost)}
              </span>
            </div>
          )}
          <div className="flex gap-2">
            <Button
              disabled={busy}
              type="submit"
              variant="success" size="xs" touchTarget="always" className="flex-1 font-medium gap-1"
            >
              <Check size={12} /> {editId != null ? 'Update' : 'Save'}
            </Button>
            <Button
              disabled={busy}
              type="button"
              onClick={closeForm}
              variant="secondary" size="xs" touchTarget="always" className="flex-1 font-medium gap-1"
            >
              <X size={12} /> Cancel
            </Button>
          </div>
        </form>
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
              {[...trades].reverse().map(t => {
                const line = contractLine(t)
                const date = t.date ? formatDateTime(t.date, 'calendarDate') : '---'
                const dateLabel = <span className="whitespace-nowrap">{date}</span>
                const note = t.note || t.appNote
                const expanded = expandedId === t.id
                return (<Fragment key={t.id}>
                <tr className="border-b border-gray-700/50 hover:bg-gray-700/20">
                  <td className="py-1 pr-1 text-gray-300">
                    {t.fills?.length ? (
                      // eslint-disable-next-line no-restricted-syntax -- row expander
                      <button type="button" disabled={busy} onClick={() => setExpandedId(expanded ? null : t.id)} aria-expanded={expanded}
                        aria-label={`${expanded ? 'Hide' : 'Show'} fills for trade from ${date}`}
                        className={`${TOUCH_TARGET} gap-1 text-left hover:text-white`}>
                        <ChevronsDown size={12} className={expanded ? 'shrink-0 rotate-180' : 'shrink-0'} />
                        <span>
                          {dateLabel}
                          {line && <span className="block text-2xs text-gray-400">{line}</span>}
                        </span>
                      </button>
                    ) : dateLabel}
                    {note && <div className="max-w-48 whitespace-normal wrap-anywhere text-2xs text-gray-400">Note: {note}</div>}
                  </td>
                  <td className="py-1 px-1 text-right font-mono text-gray-300">{fmt(t.cost)}</td>
                  <td className="py-1 px-1 text-right font-mono text-gray-300">{fmt(t.returnAmount)}</td>
                  <td className={`py-1 px-1 text-right font-mono font-medium whitespace-nowrap ${pnlColor(t.pnl)}`}>
                    {formatUsd(t.pnl, { compact: true, decimals: 0, signed: true })}
                  </td>
                  <td className="py-1 pl-1">
                    <div className="flex gap-2">
                      <Button
                        ref={node => {
                          if (node) editButtonRefs.current.set(t.id, node)
                          else editButtonRefs.current.delete(t.id)
                        }}
                        disabled={busy} onClick={() => handleEdit(t)} aria-label={`Edit trade from ${date}`} variant="quiet-blue" size="icon" touchTarget="always" className="trade-history-touch-target">
                        <Edit3 size={14} />
                      </Button>
                      <Button disabled={busy} onClick={() => setDeleteTrade(t)} aria-label={`Delete trade from ${date}`} variant="quiet-red" size="icon" touchTarget="always" className="trade-history-touch-target">
                        <Trash2 size={14} />
                      </Button>
                    </div>
                  </td>
                </tr>
                {expanded && (
                  <tr className="border-b border-gray-700/50 bg-gray-900/60">
                    <td colSpan={5} className="py-1.5 px-1 text-2xs text-gray-300">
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
                </Fragment>)
              })}
            </tbody>
          </table>
        </ScrollableTableRegion>
      ) : (
        <div className="text-gray-400 text-xs text-center py-4">No trades recorded yet</div>
      )}
    </div>
  )
}

export default memo(TradeHistory)
