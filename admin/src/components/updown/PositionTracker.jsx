import { formatUsd } from '../../utils/format.mjs'
import { plural } from '../../utils/plural.mjs'
import Button from '../ui/Button'
import Card from '../ui/Card'
import StatusAlert from '../ui/StatusAlert'
import SaveBar from '../ui/SaveBar'
import DestructiveConfirmation from '../ui/DestructiveConfirmation'
import { FormInput } from '../ui/FormControls'
import { useNotify } from '../useToast'
import { memo, useState, useEffect, useLayoutEffect, useRef } from 'react'
import { Crosshair, Trash2 } from '../icons'
import { calculateManualPositionPnl } from './position-tracker-math'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { useUnsavedChanges } from '../../lib/routerContext'
import { apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { pnlColorClass, signedPrefix } from '../../utils/pnlFormat.mjs'

function PositionTracker({ initialPosition, currentPrice, priceFresh, onPositionChange }) {
  const [entryPrice, setEntryPrice] = useState('')
  const [amount, setAmount] = useState('')
  const [direction, setDirection] = useState('Up') // long-only perp
  const { isLocked, isBusy, hasLock, runLocked } = useMutationLocks()
  const saving = isBusy('save')
  const clearing = isBusy('clear')
  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const [savedPosition, setSavedPosition] = useState(null)
  const [remoteConflict, setRemoteConflict] = useState(false)
  const [error, setError] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [confirmation, setConfirmation] = useState('')
  const notify = useNotify()

  const hasPosition = Boolean(savedPosition?.entryPrice)
  const draftDiffers = hasPosition && (
    entryPrice !== String(savedPosition.entryPrice ?? '') || amount !== String(savedPosition.contracts ?? '')
  )
  const isDirty = hasPosition ? draftDiffers : Boolean(entryPrice.trim() || amount.trim())
  const isDirtyRef = useRef(isDirty)
  useLayoutEffect(() => {
    isDirtyRef.current = isDirty
  })

  // Only update form when the server-side position actually changes
  const prevPositionRef = useRef(null)
  useEffect(() => {
    if (!initialPosition?.entryPrice) {
      // Only handle a remote clear when the server position was actually cleared.
      // After a local Clear the ref is already null, so a late null status
      // must not clobber a new entry the operator has started typing.
      if (prevPositionRef.current !== null) {
        if (isDirtyRef.current) {
          setRemoteConflict(true)
        } else {
          setEntryPrice('')
          setAmount('')
          setDirection('Up')
          setRemoteConflict(false)
        }
      }
      prevPositionRef.current = null
      setSavedPosition(null)
      if (!isLocked('clear')) setConfirmClearOpen(false)
      return
    }
    const dir = initialPosition.direction || 'up'
    const key = `${initialPosition.entryPrice}-${initialPosition.contracts}-${dir}`
    if (prevPositionRef.current === key) return
    prevPositionRef.current = key
    setSavedPosition({
      entryPrice: initialPosition.entryPrice,
      contracts: initialPosition.contracts,
      direction: dir,
    })
    if (isDirtyRef.current) {
      setRemoteConflict(true)
      return
    }
    setEntryPrice(initialPosition.entryPrice.toString())
    setAmount(initialPosition.contracts?.toString() || '')
    setFieldErrors({})
    setDirection(dir.charAt(0).toUpperCase() + dir.slice(1))
    setRemoteConflict(false)
  }, [initialPosition, isLocked])

  const clearFieldError = (key) => {
    setFieldErrors(prev => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const handleSave = () => {
    if (hasLock()) return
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
    return runLocked('save', async () => {
      setFieldErrors({})
      setError('')
      setConfirmation('')
      try {
        const nextPosition = {
          entryPrice: parsedEntry,
          contracts: parsedContracts,
          direction: 'up',
        }
        const res = await apiPut('/api/updown/position', nextPosition)
        if (!res.ok) throw new Error(describeMutationFailure(res, 'Failed to save tracker'))
        prevPositionRef.current = `${nextPosition.entryPrice}-${nextPosition.contracts}-${nextPosition.direction}`
        setSavedPosition(nextPosition)
        setEntryPrice(String(parsedEntry))
        setAmount(String(parsedContracts))
        setDirection('Up')
        setRemoteConflict(false)
        setConfirmation('Position tracker saved.')
        notify('success', 'Position tracker saved.')
        onPositionChange?.()
      } catch (err) {
        setError(formatOperatorErrorText(err?.message || 'Failed to save tracker'))
      }
    })
  }

  const handleClear = () => {
    if (hasLock()) return
    return runLocked('clear', async () => {
      setFieldErrors({})
      setError('')
      setConfirmation('')
      try {
        const res = await apiDelete('/api/updown/position')
        if (!res.ok) throw new Error(describeMutationFailure(res, 'Failed to clear tracker'))
        prevPositionRef.current = null
        setSavedPosition(null)
        setEntryPrice('')
        setAmount('')
        setDirection('Up')
        setRemoteConflict(false)
        setConfirmation('Position tracker cleared.')
        notify('success', 'Position tracker cleared.')
        onPositionChange?.()
      } catch (err) {
        const message = formatOperatorErrorText(err?.message || 'Failed to clear tracker')
        setError(message)
        throw new Error(message, { cause: err })
      }
    })
  }

  const handleDiscard = () => {
    setEntryPrice(savedPosition ? String(savedPosition.entryPrice ?? '') : '')
    setAmount(savedPosition ? String(savedPosition.contracts ?? '') : '')
    setDirection(savedPosition?.direction
      ? savedPosition.direction.charAt(0).toUpperCase() + savedPosition.direction.slice(1)
      : 'Up')
    setFieldErrors({})
    setError('')
    setConfirmation('')
    setRemoteConflict(false)
  }

  // The headline P&L is the saved position. Edits in the form are only a preview until Save.
  const savedPnl = priceFresh && hasPosition
    ? calculateManualPositionPnl({ currentPrice, entryPrice: savedPosition.entryPrice, contracts: savedPosition.contracts, direction: 'Up' })
    : null
  useUnsavedChanges(isDirty || saving)
  const draftPnl = priceFresh && draftDiffers
    ? calculateManualPositionPnl({ currentPrice, entryPrice, contracts: amount, direction })
    : null

  return (
    <Card>
      {confirmClearOpen && (
        <DestructiveConfirmation
          id="clear-position-tracker"
          title="Clear position tracker?"
          confirmLabel="Clear tracker"
          busyLabel="Clearing..."
          onClose={() => setConfirmClearOpen(false)}
          onConfirm={handleClear}
        >
          Removes the tracked long position at{' '}
          <span className="font-mono text-white">{formatUsd(savedPosition?.entryPrice)}</span>{' '}
          ({plural(savedPosition?.contracts ?? 0, 'contract')}) from UpDown. This deletes the saved tracker entry on the server and cannot be undone.
        </DestructiveConfirmation>
      )}
      <div className="flex items-center gap-2 mb-3">
        <Crosshair size={16} className="text-purple-400" />
        <h2 className="text-sm font-semibold">Perp Long Position</h2>
      </div>

      <div className="space-y-3">
        {remoteConflict && (
          <StatusAlert tone="warning" variant="banner" size="compact" className="space-y-2">
            <p>
              {savedPosition?.entryPrice
                ? `Position updated on the server (${formatUsd(savedPosition.entryPrice)}, ${plural(savedPosition.contracts ?? 0, 'contract')}). Your unsaved edits were kept.`
                : 'Position was cleared on the server. Your unsaved edits were kept.'}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="caution" size="xs" onClick={handleDiscard}>
                Load server values
              </Button>
              <Button variant="secondary" size="xs" onClick={() => setRemoteConflict(false)}>
                Keep my edits
              </Button>
            </div>
          </StatusAlert>
        )}
        {error && <StatusAlert tone="error" variant="inline" className="text-xs">{error}</StatusAlert>}
        <div role="status" aria-live="polite" className="sr-only">{confirmation}</div>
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
          placeholder="e.g. 97500"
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
          placeholder="e.g. 1"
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

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-gray-700">
          {hasPosition && (
            <Button
              onClick={() => setConfirmClearOpen(true)}
              disabled={clearing || saving}
              variant="soft-danger" size="md" className="gap-1 whitespace-nowrap"
            >
              <Trash2 size={14} className="shrink-0" />
              {clearing ? 'Clearing...' : 'Clear tracker'}
            </Button>
          )}
          <SaveBar
            dirty={isDirty}
            saving={saving}
            disabled={clearing}
            onSave={handleSave}
            onDiscard={handleDiscard}
            saveLabel="Save"
            saveWhenClean
            className="ml-auto"
          />
        </div>
      </div>
    </Card>
  )
}

export default memo(PositionTracker)
