import { memo, useId, useState } from 'react'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import { FormInput } from '../ui/FormControls'
import { Check, X } from '../icons'
import { useUnsavedChanges } from '../../lib/routerContext'
import { parseTradeAmountExpression } from './tradeAmountExpression'
import { formatUsd, formatDateTime } from '../../utils/format.mjs'

const fmt = (v) => formatUsd(v, { compact: true, decimals: 0 })
const pnlColor = (v) => v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400'
const INVALID_AMOUNT_MESSAGE = 'Enter a finite number or sum, such as 200+300.'

function isExpression(str) {
  return typeof str === 'string' && str.includes('+')
}

function buildInitialForm(trade) {
  if (trade) {
    return {
      date: trade.date || '',
      cost: trade.cost?.toString() || '',
      returnAmount: trade.returnAmount?.toString() || '',
      note: trade.note || '',
      direction: trade.direction || '',
      boughtTime: trade.entryTimeSource === 'operator' && trade.entryTime ? formatDateTime(trade.entryTime, 'timeInput') : '',
    }
  }
  return {
    // Local calendar date: "Bought at" is a local time on this date, and the
    // UTC date is already tomorrow on a US evening.
    date: formatDateTime(new Date(), 'dateInput'),
    cost: '',
    returnAmount: '',
    note: '',
    direction: '',
    boughtTime: '',
  }
}

function TradeForm({ editingTrade, busy, formTitleRef, onSubmit, onCancel }) {
  const formTitleId = useId()
  const costId = useId()
  const returnId = useId()
  const directionId = useId()
  const costErrorId = useId()
  const returnErrorId = useId()
  const importedAmountsId = useId()

  const editId = editingTrade?.id ?? null
  const editingImported = editingTrade?.source === 'app-order-history'
  const [initialForm] = useState(() => buildInitialForm(editingTrade))
  const [form, setForm] = useState(initialForm)
  const [validationErrors, setValidationErrors] = useState({})

  const parsedCost = parseTradeAmountExpression(form.cost)
  const parsedReturnAmount = parseTradeAmountExpression(form.returnAmount)
  const isFormDirty = Object.keys(initialForm).some(key => form[key] !== initialForm[key])
  useUnsavedChanges(isFormDirty)

  const updateAmount = (field, value) => {
    setForm(current => ({ ...current, [field]: value }))
    setValidationErrors(current => ({ ...current, [field]: undefined }))
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    if (busy) return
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
    return onSubmit(payload, editId)
  }

  return (
    <form onSubmit={handleSubmit} aria-labelledby={formTitleId} className="bg-gray-900 border border-gray-700 rounded-lg p-3 mb-3 space-y-2">
      <h3 id={formTitleId} ref={formTitleRef} tabIndex={-1} className="text-xs font-medium text-emerald-400 mb-1">
        {editId != null ? `Edit trade from ${editingTrade?.date ? formatDateTime(editingTrade.date, 'calendarDate') : '---'}` : 'New trade'}
      </h3>
      <FormInput label="Date" type="date" disabled={busy} value={form.date} onChange={date => setForm(current => ({ ...current, date }))} controlClassName="min-w-0" />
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
            <StatusAlert id={costErrorId} tone="error" variant="inline" className="text-xs mt-0.5">{validationErrors.cost}</StatusAlert>
          )}
          {isExpression(form.cost) && !Number.isNaN(parsedCost) && (
            <div className="text-xs text-emerald-400 mt-0.5">= {fmt(parsedCost)}</div>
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
            <StatusAlert id={returnErrorId} tone="error" variant="inline" className="text-xs mt-0.5">{validationErrors.returnAmount}</StatusAlert>
          )}
          {isExpression(form.returnAmount) && !Number.isNaN(parsedReturnAmount) && (
            <div className="text-xs text-emerald-400 mt-0.5">= {fmt(parsedReturnAmount)}</div>
          )}
        </div>
      </div>
      {editingImported && (
        <p id={importedAmountsId} className="text-xs text-gray-400">
          Amounts come from app fills. Re-import to change them.
        </p>
      )}
      <FormInput label="Bought at (optional — records entry time and BTC price)" type="time" disabled={busy} value={form.boughtTime} onChange={boughtTime => setForm(current => ({ ...current, boughtTime }))} />
      <div>
        <span id={directionId} className="text-xs text-gray-400 block mb-0.5">Direction</span>
        <div role="group" aria-labelledby={directionId} className="flex gap-1">
          {['', 'up', 'down'].map(d => (
            <Button
              disabled={busy}
              key={d}
              type="button"
              onClick={() => setForm(current => ({ ...current, direction: d }))}
              aria-pressed={form.direction === d}
              variant={form.direction === d ? (d === 'up' ? 'success' : d === 'down' ? 'destructive' : 'secondary') : 'ghost'} size="xs" className="flex-1"
            >
              {d === '' ? 'Auto' : d === 'up' ? 'Up' : 'Down'}
            </Button>
          ))}
        </div>
      </div>
      <FormInput label="Note (optional)" type="text" disabled={busy} value={form.note} onChange={note => setForm(current => ({ ...current, note }))} placeholder="e.g. Up $500 range, hit target" />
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
          onClick={onCancel}
          variant="secondary" size="xs" touchTarget="always" className="flex-1 font-medium gap-1"
        >
          <X size={12} /> Cancel
        </Button>
      </div>
    </form>
  )
}

export default memo(TradeForm)
