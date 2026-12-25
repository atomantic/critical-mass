import { formatUsd } from '../../utils/format.mjs'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import { FormInput } from '../ui/FormControls'
import { memo, useState, useEffect, useRef } from 'react'
import { Crosshair, Save, Trash2 } from '../icons'
import { calculateManualPositionPnl } from './position-tracker-math'
import { apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { pnlColorClass, signedPrefix } from '../../utils/pnlFormat.mjs'

function PositionTracker({ initialPosition, currentPrice, priceFresh }) {
  const [entryPrice, setEntryPrice] = useState('')
  const [amount, setAmount] = useState('')
  const [direction, setDirection] = useState('Up') // long-only perp
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [hasPosition, setHasPosition] = useState(false)
  const [error, setError] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [confirmation, setConfirmation] = useState('')

  // Only update form when the server-side position actually changes
  const prevPositionRef = useRef(null)
  useEffect(() => {
    if (!initialPosition?.entryPrice) {
      // Only wipe the form when the server position was actually cleared.
      // After a local Clear the ref is already null, so a late null status
      // must not clobber a new entry the operator has started typing.
      if (prevPositionRef.current !== null) {
        setEntryPrice('')
        setAmount('')
        setDirection('Up')
      }
      prevPositionRef.current = null
      setHasPosition(false)
      return
    }
    const key = `${initialPosition.entryPrice}-${initialPosition.contracts}-${initialPosition.direction}`
    if (prevPositionRef.current === key) return
    prevPositionRef.current = key
    setEntryPrice(initialPosition.entryPrice.toString())
    setAmount(initialPosition.contracts?.toString() || '')
    setFieldErrors({})
    const dir = initialPosition.direction || 'up'
    setDirection(dir.charAt(0).toUpperCase() + dir.slice(1))
    setHasPosition(true)
  }, [initialPosition])

  const clearFieldError = (key) => {
    setFieldErrors(prev => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const handleSave = async () => {
    const parsedEntry = Number(entryPrice)
    const parsedContracts = Number(amount)
    if (!String(entryPrice).trim() || !Number.isFinite(parsedEntry) || parsedEntry <= 0) {
      setFieldErrors({ entryPrice: 'Enter a valid positive entry price.' })
      setError('')
      setConfirmation('')
      return
    }
    if (!String(amount).trim() || !Number.isFinite(parsedContracts) || parsedContracts <= 0) {
      setFieldErrors({ contracts: 'Enter a valid positive number of contracts.' })
      setError('')
      setConfirmation('')
      return
    }
    setSaving(true)
    setFieldErrors({})
    setError('')
    setConfirmation('')
    try {
      const res = await apiPut('/api/updown/position', {
        entryPrice: parsedEntry,
        contracts: parsedContracts,
        direction: 'up',
      })
      if (!res.ok) throw new Error(describeMutationFailure(res, 'Failed to save tracker'))
      setHasPosition(true)
      setConfirmation('Position tracker saved.')
    } catch (err) {
      setError(err.message || 'Failed to save tracker')
    } finally {
      setSaving(false)
    }
  }

  const handleClear = async () => {
    setClearing(true)
    setFieldErrors({})
    setError('')
    setConfirmation('')
    try {
      const res = await apiDelete('/api/updown/position')
      if (!res.ok) throw new Error(describeMutationFailure(res, 'Failed to clear tracker'))
      prevPositionRef.current = null
      setEntryPrice('')
      setAmount('')
      setDirection('Up')
      setHasPosition(false)
      setConfirmation('Position tracker cleared.')
    } catch (err) {
      setError(err.message || 'Failed to clear tracker')
    } finally {
      setClearing(false)
    }
  }

  // The headline P&L is the saved position. Edits in the form are only a preview until Save.
  const savedPnl = priceFresh && hasPosition && initialPosition?.entryPrice
    ? calculateManualPositionPnl({ currentPrice, entryPrice: initialPosition.entryPrice, contracts: initialPosition.contracts, direction: 'Up' })
    : null
  const draftDiffers = hasPosition && (
    entryPrice !== String(initialPosition?.entryPrice ?? '') || amount !== String(initialPosition?.contracts ?? '')
  )
  const draftPnl = priceFresh && draftDiffers
    ? calculateManualPositionPnl({ currentPrice, entryPrice, contracts: amount, direction })
    : null

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
      <div className="flex items-center gap-2 mb-3">
        <Crosshair size={16} className="text-purple-400" />
        <h2 className="text-sm font-semibold">Perp Long Position</h2>
      </div>

      <div className="space-y-3">
        {error && <StatusAlert tone="error" variant="inline" className="text-xs">{error}</StatusAlert>}
        <div role="status" className={confirmation ? 'text-xs text-green-400' : 'sr-only'}>{confirmation}</div>
        <FormInput
          id="entry-price"
          label="Entry Price ($)"
          type="number"
          rawNumber
          value={entryPrice}
          onChange={value => {
            setEntryPrice(value)
            clearFieldError('entryPrice')
          }}
          error={fieldErrors.entryPrice}
          errorRole="alert"
          placeholder="97500"
        />
        <FormInput
          id="contracts"
          label="Contracts (0.01 BTC each)"
          type="number"
          rawNumber
          value={amount}
          onChange={value => {
            setAmount(value)
            clearFieldError('contracts')
          }}
          error={fieldErrors.contracts}
          errorRole="alert"
          placeholder="1"
        />

        {/* Computed P&L */}
        {savedPnl?.pnl != null && (
          <div className="bg-gray-900 rounded-sm p-3 space-y-1">
            <div className="flex justify-between text-xs">
              <span className="text-gray-400">Unrealized P&L</span>
              <span className={`font-medium ${pnlColorClass(savedPnl.pnl)}`}>
                {formatUsd(savedPnl.pnl, { signed: true })} ({signedPrefix(savedPnl.pnlPct)}{savedPnl.pnlPct?.toFixed(2)}%)
              </span>
            </div>
          </div>
        )}
        {draftPnl?.pnl != null && (
          <div className="bg-gray-900 rounded-sm p-3 space-y-1">
            <div className="flex justify-between text-xs">
              <span className="text-gray-400">Preview (unsaved): P&L at these values</span>
              <span className={`font-medium ${pnlColorClass(draftPnl.pnl)}`}>
                {formatUsd(draftPnl.pnl, { signed: true })} ({signedPrefix(draftPnl.pnlPct)}{draftPnl.pnlPct?.toFixed(2)}%)
              </span>
            </div>
          </div>
        )}
        {hasPosition && !priceFresh && (
          <div className="bg-gray-900 rounded-sm p-3" role="status">
            <div className="flex justify-between gap-3 text-xs">
              <span className="text-gray-400">Unrealized P&amp;L</span>
              <span className="text-amber-400 text-right">Price unavailable — waiting for a fresh mark</span>
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <Button
            onClick={handleSave}
            disabled={saving}
            variant="primary" size="md" className="flex-auto whitespace-nowrap font-medium gap-2"
          >
            <Save size={14} className="shrink-0" />
            {saving ? 'Saving...' : 'Save'}
          </Button>
          {hasPosition && (
            <Button
              onClick={handleClear}
              disabled={clearing}
              variant="soft-danger" size="md" className="gap-1 whitespace-nowrap"
            >
              <Trash2 size={14} className="shrink-0" />
              {clearing ? '...' : 'Clear tracker'}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

export default memo(PositionTracker)
