import { inputClassName } from '../ui/FormControls'
import { isUsdQuote, quoteFormatters } from '../../utils/format.mjs'
import Button from '../ui/Button'
import { describeConfigSaveError } from '../../utils/configSaveError.mjs'
import { saveFundConfig } from '../../utils/fundConfigSave.mjs'
import { useEffect, useId, useRef, useState } from 'react'
import { capitalHeadroom, computeCapitalAdjustment, overMaxAmount } from '../../utils/capitalAdjustment.mjs'

/**
 * RegimeDashboard "Available capital" inline form, inside the Position/APY
 * card. Owns its own edit-mode/draft/in-flight state; the clamp logic itself
 * lives in utils/capitalAdjustment.mjs (#701) — this component wires that pure
 * function to a live two-field preview, inline validation, and the config PUT
 * endpoint.
 */
function CapitalAdjust({ apy, exchange, pairQuery, fetchConfig, fetchStatus, addToast, quoteCurrency = 'USD' }) {
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const capitalAdjustInputId = useId()
  const trayId = useId()
  const errorId = useId()
  const [capitalAdjustMode, setCapitalAdjustMode] = useState(false)
  const [capitalAdjustDraft, setCapitalAdjustDraft] = useState(null)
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
    setCapitalAdjustDraft(null)
    setCapitalAdjustMode(false)
  }

  const openEditor = () => {
    setCapitalAdjustDraft(null)
    setCapitalAdjustMode(true)
  }

  const overMax = overMaxAmount(apy)
  const seededValue = String(Math.round(capitalHeadroom(apy) * 100) / 100)
  const hasEditedDraft = capitalAdjustDraft !== null
  const capitalAdjustValue = hasEditedDraft ? capitalAdjustDraft : seededValue
  const trimmedValue = capitalAdjustValue.trim()
  const parsedAvailable = trimmedValue === '' ? NaN : Number(trimmedValue)
  const adjustment = computeCapitalAdjustment(apy, parsedAvailable, { quoteCurrency })
  const inlineError = capitalAdjustMode && !adjustment.ok ? adjustment.error : null
  const currentDeposited = typeof apy?.capitalBasis === 'number' && Number.isFinite(apy.capitalBasis) ? apy.capitalBasis : null
  const currentMax = typeof apy?.maxUsdcDeployed === 'number' && Number.isFinite(apy.maxUsdcDeployed) ? apy.maxUsdcDeployed : null
  const hasBaselineTotals = currentDeposited !== null && currentMax !== null
  const canApply = hasEditedDraft && hasBaselineTotals && adjustment.ok && !adjustment.noop
  const unitLabel = isUsdQuote(quoteCurrency) ? '$' : quoteCurrency

  const handleCapitalAdjust = async () => {
    if (adjustingRef.current || !canApply) return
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

  return (
    <>
      <Button
        ref={triggerRef}
        variant="soft-cyan"
        size="xs"
        className="gap-1.5 rounded-md px-2.5 py-1 font-mono text-xs font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-cyan-400"
        aria-expanded={capitalAdjustMode}
        aria-controls={trayId}
        onClick={() => {
          if (capitalAdjustMode) {
            closeEditor()
          } else {
            openEditor()
          }
        }}
        title={overMax > 0
          ? `Open position is ${formatMoney(overMax)} above max. Click to set available capital; deposited and max rise enough to reach it.`
          : 'Click to adjust available capital (updates deposited & max)'}
      >
        <span>
          Available: {formatMoney(apy.availableCapital)}
          {overMax > 0 && <span className="text-amber-300"> (over max by {formatMoney(overMax)})</span>}
        </span>
        <svg aria-hidden="true" className="size-3.5 shrink-0 text-cyan-400" fill="currentColor" viewBox="0 0 20 20">
          <path d="M2.695 14.763l-1.262 3.154a.5.5 0 00.65.65l3.155-1.262a4 4 0 001.343-.885L17.5 5.5a2.121 2.121 0 00-3-3L3.58 13.42a4 4 0 00-.885 1.343z" />
        </svg>
      </Button>

      {capitalAdjustMode && (
        <div
          id={trayId}
          className="basis-full w-full mt-1 rounded-md border border-gray-700 bg-gray-900/70 p-3 text-xs space-y-2"
        >
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1 min-w-36 flex-1">
              <label htmlFor={capitalAdjustInputId} className="text-2xs font-medium text-gray-300">
                {`Available (${unitLabel})`}
              </label>
              <input
                id={capitalAdjustInputId}
                type="number"
                className={`${inputClassName('compact')} w-full font-mono text-xs read-only:opacity-70 read-only:cursor-not-allowed`}
                title={overMax > 0
                  ? `Open position is ${formatMoney(overMax)} above max. The typed available is what remains after that gap is covered.`
                  : undefined}
                value={capitalAdjustValue}
                aria-invalid={inlineError ? true : undefined}
                aria-describedby={inlineError ? errorId : undefined}
                onChange={(e) => setCapitalAdjustDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCapitalAdjust()
                  if (e.key === 'Escape' && !capitalAdjusting && !adjustingRef.current) closeEditor()
                }}
                autoFocus
                readOnly={capitalAdjusting}
              />
            </div>

            <div className="flex items-center justify-end gap-1.5 shrink-0">
              <Button
                onClick={closeEditor}
                disabled={capitalAdjusting}
                variant="secondary"
                size="xs"
                title="Cancel"
                aria-label="Cancel capital adjustment"
              >
                Cancel
              </Button>
              <Button
                onClick={handleCapitalAdjust}
                disabled={!canApply}
                loading={capitalAdjusting}
                loadingLabel="Applying..."
                variant="accent"
                size="xs"
                title="Apply"
                aria-label={capitalAdjusting ? 'Applying capital adjustment' : 'Apply capital adjustment'}
              >
                Apply
              </Button>
            </div>
          </div>

          {inlineError && (
            <div id={errorId} role="alert" className="text-xs text-red-400">
              {inlineError}
            </div>
          )}

          <div className="space-y-1 border-t border-gray-800 pt-2">
            {canApply ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-gray-300">
                <span className="whitespace-nowrap">
                  <span className="text-gray-400">Deposited: </span>
                  <span className="font-mono text-gray-200">
                    {currentDeposited !== null ? `${formatMoney(currentDeposited)} → ` : ''}
                    {formatMoney(adjustment.updates.depositedCapital)}
                  </span>
                </span>
                <span className="whitespace-nowrap">
                  <span className="text-gray-400">Max Deployed: </span>
                  <span className={`font-mono ${adjustment.delta >= 0 ? 'text-emerald-400' : 'text-amber-300'}`}>
                    {currentMax !== null ? `${formatMoney(currentMax)} → ` : ''}
                    {formatMoney(adjustment.updates.maxUsdcDeployed)} ({formatMoney(adjustment.delta, { signed: true })})
                  </span>
                </span>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-gray-400">
                {currentDeposited !== null && (
                  <span className="whitespace-nowrap">
                    Deposited: <span className="font-mono text-gray-300">{formatMoney(currentDeposited)}</span>
                  </span>
                )}
                {currentMax !== null && (
                  <span className="whitespace-nowrap">
                    Max Deployed: <span className="font-mono text-gray-300">{formatMoney(currentMax)}</span>
                  </span>
                )}
                {adjustment.ok && adjustment.noop && (
                  <span>(no change)</span>
                )}
              </div>
            )}

            {overMax > 0 && (
              <div className="text-2xs text-amber-300">
                {canApply
                  ? `Includes ${formatMoney(overMax)} over-max deficit recovery.`
                  : `Open position is ${formatMoney(overMax)} above max. Enter 0 or more to cover the deficit.`}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}

export default CapitalAdjust
