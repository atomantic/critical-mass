import { inputClassName } from '../ui/FormControls'
import { isUsdQuote, quoteFormatters } from '../../utils/format.mjs'
import IconButton from '../ui/IconButton'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { describeConfigSaveError } from '../../utils/configSaveError.mjs'
import { saveFundConfig } from '../../utils/fundConfigSave.mjs'
import React, { useEffect, useId, useRef, useState } from 'react'
import { capitalHeadroom, computeCapitalAdjustment, overMaxAmount } from '../../utils/capitalAdjustment.mjs'

/**
 * RegimeDashboard "Available capital" inline form, inside the Position/APY
 * card. Owns its own edit-mode/draft/in-flight state; the clamp logic itself
 * lives in utils/capitalAdjustment.mjs (#701) — this component only wires
 * that pure function to the config PUT endpoint and the toast/refetch flow.
 */
function CapitalAdjust({ apy, exchange, pairQuery, fetchConfig, fetchStatus, addToast, quoteCurrency = 'USD' }) {
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const capitalAdjustInputId = useId()
  const [capitalAdjustMode, setCapitalAdjustMode] = useState(false)
  const [capitalAdjustValue, setCapitalAdjustValue] = useState('')
  const [capitalAdjusting, setCapitalAdjusting] = useState(false)
  const triggerRef = useRef(null)
  const restoreTriggerFocus = useRef(false)
  const adjustingRef = useRef(false)

  useEffect(() => {
    if (!capitalAdjustMode && restoreTriggerFocus.current) {
      triggerRef.current?.focus()
      restoreTriggerFocus.current = false
    }
  }, [capitalAdjustMode])

  const closeEditor = () => {
    if (adjustingRef.current) return
    restoreTriggerFocus.current = true
    setCapitalAdjustMode(false)
  }

  const overMax = overMaxAmount(apy)

  const handleCapitalAdjust = async () => {
    if (adjustingRef.current) return
    const newAvailable = parseFloat(capitalAdjustValue)
    const adjustment = computeCapitalAdjustment(apy, newAvailable)
    if (!adjustment.ok) {
      addToast?.({ type: 'error', title: 'Invalid Amount', message: adjustment.error })
      return
    }
    if (adjustment.noop) {
      closeEditor()
      return
    }
    const { delta, updates } = adjustment
    adjustingRef.current = true
    setCapitalAdjusting(true)
    // Close the editor only once the value is saved; a rejected or failed save
    // keeps the typed amount so the operator can correct it and press Apply again.
    let saved = false
    try {
      const { kind, message, config } = await saveFundConfig(exchange, pairQuery, { regime: updates })
      if (kind === 'applied') {
        saved = true
        // Report the values the server actually applied (config.regime), not
        // just what we sent — the source of truth after persistence (#701).
        const appliedDeposited = config?.regime?.depositedCapital ?? updates.depositedCapital
        const appliedMax = config?.regime?.maxUsdcDeployed ?? updates.maxUsdcDeployed
        addToast?.({
          type: 'success',
          title: 'Capital Adjusted',
          message: `${formatMoney(delta, { signed: true })} applied — deposited: ${formatMoney(appliedDeposited)}, max: ${formatMoney(appliedMax)}`,
        })
        await Promise.all([fetchConfig?.(), fetchStatus?.()])
      } else if (kind === 'notApplied') {
        saved = true
        addToast?.({ type: 'warning', title: 'Capital saved, not yet live', message: 'Restart the engine to apply it.' })
        await Promise.all([fetchConfig?.(), fetchStatus?.()])
      } else {
        addToast?.({ type: 'error', title: 'Adjust Failed', message })
      }
    } catch (err) {
      addToast?.({ type: 'error', title: 'Adjust Failed', message: describeConfigSaveError(null, err).message })
    } finally {
      adjustingRef.current = false
      setCapitalAdjusting(false)
    }
    if (saved) closeEditor()
  }

  if (capitalAdjustMode) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <label htmlFor={capitalAdjustInputId} className="text-cyan-400">{`Available: ${isUsdQuote(quoteCurrency) ? '$' : quoteCurrency}`}</label>
        <input
          id={capitalAdjustInputId}
          type="number"
          className={`${inputClassName('compact')} w-24 font-mono`}
          title={overMax > 0
            ? `Open position is ${formatMoney(overMax)} above max. The typed available is what remains after that gap is covered.`
            : undefined}
          value={capitalAdjustValue}
          onChange={(e) => setCapitalAdjustValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleCapitalAdjust()
            if (e.key === 'Escape' && !capitalAdjusting && !adjustingRef.current) closeEditor()
          }}
          autoFocus
          disabled={capitalAdjusting}
        />
        <IconButton
          onClick={handleCapitalAdjust}
          disabled={capitalAdjusting}
          variant="quiet-success" size="icon"
          title="Apply"
          label={capitalAdjusting ? 'Applying capital adjustment' : 'Apply capital adjustment'}
        >
          {capitalAdjusting ? '...' : '✓'}
        </IconButton>
        <IconButton
          onClick={closeEditor}
          disabled={capitalAdjusting}
          variant="quiet" size="icon"
          title="Cancel"
          label="Cancel capital adjustment"
        >
          ✗
        </IconButton>
      </span>
    )
  }

  return (
    // eslint-disable-next-line no-restricted-syntax -- inline edit trigger
    <button
      ref={triggerRef}
      type="button"
      className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center text-cyan-400 cursor-pointer hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-cyan-400 rounded-sm`}
      onClick={() => {
        setCapitalAdjustValue(String(Math.round(capitalHeadroom(apy) * 100) / 100))
        setCapitalAdjustMode(true)
      }}
      title={overMax > 0
        ? `Open position is ${formatMoney(overMax)} above max. Click to set available capital; deposited and max rise enough to reach it.`
        : 'Click to adjust available capital (updates deposited & max)'}
    >
      Available: {formatMoney(apy.availableCapital)}
      {overMax > 0 && <span className="text-amber-400"> (over max by {formatMoney(overMax)})</span>}
    </button>
  )
}

export default CapitalAdjust
