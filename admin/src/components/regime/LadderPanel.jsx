import { REGIME_FIELDS, REGIME_FIELD_RULES } from '../../../../shared/regime-fields.mjs'
import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import LoadingState from '../ui/LoadingState'
import RetryBanner from '../ui/RetryBanner'
import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import { FormFieldset, FormInput, FormSelect } from '../ui/FormControls'
import SaveBar from '../ui/SaveBar'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import { saveFundConfig } from '../../utils/fundConfigSave.mjs'
import { describeActionFailure } from '../../utils/actionFailure.mjs'
import { apiGet, apiPost, formatMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { plural } from '../../utils/plural.mjs'
import EntryModeSwitch from './EntryModeSwitch'
import { PlaceLadderConfirmation } from './RegimeActionConfirmations'

const LADDER_FIELDS = REGIME_FIELDS.filter(({ key }) => [
  'ladderMaxAthDropPct', 'ladderSpacingMode', 'ladderSizeMode', 'ladderMinSpacingPct', 'maxCycleBuys',
].includes(key))

/** Why placement would drop rungs from this ladder, matching the engine's trim. */
function trimMessage({ builtCount, reason, cycleBuys, maxCycleBuys }, keptCount) {
  const dropped = `${builtCount - keptCount} of ${builtCount} rungs dropped`
  if (reason === 'asset_cap') return `${dropped} by Max Asset Exposure.`
  return `${dropped}: ${cycleBuys} of ${maxCycleBuys} cycle buys used. Raise Max Cycle Buys to ${cycleBuys + builtCount} or reset the cycle to place all ${builtCount}.`
}

function rangeHint({ min, max, exclusiveMin }) {
  const floor = exclusiveMin ? `above ${min}` : `${min} or more`
  return max === Number.MAX_VALUE ? `Range: ${floor}` : `Range: ${floor}, up to ${max}`
}

function rangeError({ min, max, exclusiveMin }) {
  const floor = exclusiveMin ? `above ${min}` : `${min} or more`
  return max === Number.MAX_VALUE ? `Must be ${floor}.` : `Must be ${floor}, up to ${max}.`
}

function validateSettings(draft) {
  const errors = {}
  for (const { key } of LADDER_FIELDS) {
    const rule = REGIME_FIELD_RULES[key]
    const value = draft[key]
    if (rule.type === 'number') {
      const number = value.trim() ? Number(value) : NaN
      if (!Number.isFinite(number) || (rule.exclusiveMin ? number <= rule.min : number < rule.min) || number > rule.max) {
        errors[key] = rangeError(rule)
      }
    } else if (!rule.enum.includes(value)) {
      errors[key] = 'Select a valid option.'
    }
  }
  return errors
}

function parseSettings(draft) {
  const settings = {}
  for (const { key } of LADDER_FIELDS) {
    const rule = REGIME_FIELD_RULES[key]
    const value = draft[key]
    if (rule.type === 'number') {
      const number = value.trim() ? Number(value) : NaN
      if (!Number.isFinite(number) || (rule.exclusiveMin ? number <= rule.min : number < rule.min) || number > rule.max) return null
      settings[key] = number
    } else {
      if (!rule.enum.includes(value)) return null
      settings[key] = value
    }
  }
  return settings
}

const MAX_ATH_DROP_PCT = REGIME_FIELD_RULES.ladderMaxAthDropPct.max

/**
 * Why a preview has no rungs. The floor is ATH × (1 − ATH Drop % / 100), so a
 * floor at or above the price leaves nothing to ladder: name it and the smallest
 * ATH Drop % that would put it below the price.
 */
function emptyLadderMessage({ ath, currentPrice }, athDropPct, targetFloor, formatPrice) {
  if (targetFloor !== null) {
    return 'No ladder levels available. Try a lower target price or check the remaining budget.'
  }
  if (ath > 0 && currentPrice > 0 && Number.isFinite(athDropPct)) {
    const floor = ath * (1 - athDropPct / 100)
    if (floor >= currentPrice) {
      const neededPct = (1 - currentPrice / ath) * 100
      const where = `The lowest bid, ${formatPrice(floor)} (ATH ${formatPrice(ath)} − ${athDropPct}%), is above the current price ${formatPrice(currentPrice)}.`
      return neededPct < MAX_ATH_DROP_PCT
        ? `${where} Set ATH Drop % above ${neededPct.toFixed(1)} to ladder below the market.`
        : `${where} The price is ${neededPct.toFixed(1)}% below ATH, so even the maximum ATH Drop % (${MAX_ATH_DROP_PCT}) cannot reach it.`
    }
  }
  return 'No ladder levels available. The current price may be at or below the configured ATH floor, or the remaining budget may be below the minimum order size.'
}

/**
 * The one-off target floor typed for this ladder: null when blank, NaN when not a
 * positive number. Never saved; it only rides along with this preview and placement.
 */
function parseTarget(text) {
  if (!text.trim()) return null
  const price = Number(text)
  return Number.isFinite(price) && price > 0 ? price : NaN
}

const previewKey = (draft, targetText) => JSON.stringify({ draft, floorPrice: parseTarget(targetText) })

function confirmedLadderFields(regime, submitted) {
  return Object.fromEntries(LADDER_FIELDS.map(({ key }) => [key, String(regime?.[key] ?? submitted[key])]))
}

function LadderPanel({
  quoteCurrency,
  config,
  status,
  running: runningProp,
  entryMode: entryModeProp,
  entryModeOverride: entryModeOverrideProp,
  statusConfig: statusConfigProp,
  exchange,
  pairQuery,
  addToast,
  fetchConfig,
  fetchStatus,
  onSingleOrders,
}) {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [placingLadder, setPlacingLadder] = useState(false)
  const [confirmKey, setConfirmKey] = useState(null)
  const placing = useRef(false)
  const [target, setTarget] = useState('')
  const targetRef = useRef('')
  const [previewRequest] = useState(createRequestOwner)
  // A ladder can be built in either saved mode: one built while the saved mode is
  // single orders is one-off and ends when it is done.
  const running = runningProp !== undefined ? Boolean(runningProp) : Boolean(status?.isRunning)
  const statusConfig = statusConfigProp !== undefined ? statusConfigProp : status?.config
  const entryModeOverride = entryModeOverrideProp !== undefined ? entryModeOverrideProp : status?.entryModeOverride
  const savedMode = fieldValue(statusConfig, 'entryMode')
  const entryMode = (entryModeProp !== undefined ? entryModeProp : status?.entryMode) ?? savedMode

  const savedMaxAthDropPct = String(config?.ladderMaxAthDropPct ?? fieldValue(statusConfig, 'ladderMaxAthDropPct'))
  const savedSpacingMode = String(config?.ladderSpacingMode ?? fieldValue(statusConfig, 'ladderSpacingMode'))
  const savedSizeMode = String(config?.ladderSizeMode ?? fieldValue(statusConfig, 'ladderSizeMode'))
  const savedMinSpacingPct = String(config?.ladderMinSpacingPct ?? fieldValue(statusConfig, 'ladderMinSpacingPct'))
  const savedMaxCycleBuys = String(config?.maxCycleBuys ?? fieldValue(statusConfig, 'maxCycleBuys'))
  const saved = useMemo(() => {
    const values = {
      ladderMaxAthDropPct: savedMaxAthDropPct,
      ladderSpacingMode: savedSpacingMode,
      ladderSizeMode: savedSizeMode,
      ladderMinSpacingPct: savedMinSpacingPct,
      maxCycleBuys: savedMaxCycleBuys,
    }
    return Object.fromEntries(LADDER_FIELDS.map(({ key }) => [key, values[key]]))
  }, [savedMaxAthDropPct, savedSpacingMode, savedSizeMode, savedMinSpacingPct, savedMaxCycleBuys])
  const { draft, setField, dirty, saving, reset, submit, getDraftState } = useDraftConfig({
    saved,
    scope: `${exchange}${pairQuery}`,
    async save(values, baseline) {
      const updates = Object.fromEntries(Object.entries(parseSettings(values))
        .filter(([key]) => values[key] !== baseline[key]))
      const result = await saveFundConfig(exchange, pairQuery, { regime: updates })
      if (result.kind === 'applied' || result.kind === 'notApplied') {
        await Promise.all([fetchConfig?.(), fetchStatus?.()])
        if (result.kind === 'applied') {
          addToast?.({ type: 'success', message: 'Settings saved.' })
          return confirmedLadderFields(result.config?.regime, values)
        }
        setSaveError('Saved, but the live engine did not apply it. Restart the engine before placing.')
        return confirmedLadderFields(result.config?.regime, values)
      }
      throw new Error(result.message)
    },
    feedback(type, message) {
      if (type === 'error') setSaveError(message)
    },
  })
  const draftKey = previewKey(draft, target)
  const settings = parseSettings(draft)
  const fieldErrors = validateSettings(draft)
  const floorPrice = parseTarget(target)
  const targetError = Number.isNaN(floorPrice) ? 'Must be a positive number.' : undefined
  const inputsValid = Boolean(settings) && !Number.isNaN(floorPrice)
  const ladderPreview = preview?.key === draftKey ? preview.data : null
  const hasLadderLevels = (ladderPreview?.levels?.length ?? 0) > 0
  const canPlace = running && !dirty && !saving && !saveError && hasLadderLevels

  useEffect(() => () => previewRequest.invalidate(), [exchange, pairQuery, previewRequest])

  const clearPreview = () => {
    previewRequest.invalidate()
    setConfirmKey(null)
    setPreview(null)
    setPreviewLoading(false)
    setPreviewError('')
  }

  const refreshPreview = async () => {
    const form = getDraftState()
    const input = parseSettings(form.draft)
    const targetFloor = parseTarget(targetRef.current)
    if (!input || Number.isNaN(targetFloor) || !running || form.saving || placing.current) return
    const key = previewKey(form.draft, targetRef.current)
    const query = new URLSearchParams(pairQuery)
    if (form.dirty) Object.entries(input).forEach(([name, value]) => query.set(name, value))
    if (targetFloor !== null) query.set('floorPrice', String(targetFloor))
    const suffix = query.size ? `?${query}` : ''
    const generation = previewRequest.claim()
    setPreview(null)
    setPreviewLoading(true)
    setPreviewError('')
    try {
      const result = await apiGet(`/api/${exchange}/regime/preview-ladder${suffix}`, { signal: previewRequest.getSignal() })
      if (!previewRequest.owns(generation) || key !== previewKey(getDraftState().draft, targetRef.current)) return
      if (!result.ok || !result.data?.preview) throw new Error(result.error || 'Preview unavailable')
      const live = result.data.status?.config
      if (!form.dirty && live) {
        const matches = Object.entries(input).every(([name, value]) => live[name] === value)
        if (!matches) throw new Error('The engine is using different ladder settings. Refresh the fund or restart the engine if the saved settings have not applied.')
        setSaveError('')
      }
      setPreview({ key, data: result.data.preview })
    } catch (error) {
      if (previewRequest.owns(generation)) {
        setPreviewError(formatOperatorErrorText(error?.message || 'Preview unavailable', { exchange }))
      }
    } finally {
      if (previewRequest.owns(generation)) setPreviewLoading(false)
    }
  }

  const edit = (key, value) => {
    clearPreview()
    setField(key, value)
  }

  const editTarget = (value) => {
    clearPreview()
    targetRef.current = value
    setTarget(value)
  }

  const handleSave = async () => {
    if (!settings || !dirty || saving || placing.current) return
    clearPreview()
    setSaveError('')
    if (await submit()) await refreshPreview()
  }

  const discard = () => {
    clearPreview()
    setSaveError('')
    reset()
  }

  const handlePlaceLadder = async () => {
    const form = getDraftState()
    if (placing.current || !canPlace || form.dirty || form.saving || preview.key !== previewKey(form.draft, targetRef.current)) return
    placing.current = true
    setPlacingLadder(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/rebuild-ladder${pairQuery}`, { settings, ...(floorPrice !== null ? { floorPrice } : {}) })
      const data = result.data ?? {}
      if (result.ok && data.success) {
        addToast?.({ type: 'success', title: 'Ladder Placed', message: data.message })
        fetchStatus?.()
        editTarget('')
        setOpen(false)
      } else {
        addToast?.({
          type: 'error',
          title: 'Ladder Failed',
          message: formatMutationFailure(result, describeActionFailure(result.status, data), { exchange }),
        })
        clearPreview()
        if (data.status) fetchStatus?.()
      }
    } catch (err) {
      addToast?.({
        type: 'error',
        title: 'Ladder Failed',
        message: formatOperatorErrorText(err?.message || 'Network error', { exchange }),
      })
    } finally {
      placing.current = false
      setPlacingLadder(false)
      setConfirmKey(null)
    }
  }

  const openPlaceConfirmation = () => {
    if (placing.current || !canPlace) return
    setConfirmKey(draftKey)
  }

  const handleToggle = () => {
    if (placing.current || saving) return
    setOpen(!open)
    // A target applies to one ladder only: start each opening without one.
    editTarget('')
    if (!open) refreshPreview()
  }

  const panelId = useId()

  const selectMode = (mode) => {
    if (mode === 'ladder') { if (!open) handleToggle() } else onSingleOrders?.()
  }

  const previewPrices = useMemo(() => {
    const levels = ladderPreview?.levels ?? []
    const prices = levels.map(level => level?.price).filter(Number.isFinite)
    if (!prices.length) return { high: null, low: null }
    return {
      high: formatPrice(Math.max(...prices)),
      low: formatPrice(Math.min(...prices)),
    }
  }, [ladderPreview, formatPrice])

  return (
    <>
      <PlaceLadderConfirmation
        open={confirmKey === draftKey && (canPlace || placingLadder)}
        busy={placingLadder}
        exchange={exchange}
        orderCount={ladderPreview?.levelCount ?? 0}
        highPrice={previewPrices.high}
        lowPrice={previewPrices.low}
        totalBudget={formatMoney(ladderPreview?.totalBudget)}
        targetPrice={floorPrice !== null && !Number.isNaN(floorPrice) ? formatPrice(floorPrice) : null}
        onClose={() => { if (!placing.current) setConfirmKey(null) }}
        onConfirm={handlePlaceLadder}
      />
      {(running || open) && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          {running && (
            <EntryModeSwitch mode={entryMode} savedMode={savedMode} override={entryModeOverride}
              disabled={saving || placingLadder} onSelect={selectMode} />
          )}
          {(entryMode === 'ladder' || open) && (
            <Button
              onClick={handleToggle} disabled={saving || placingLadder}
              aria-expanded={open} aria-controls={panelId}
              variant="primary" size="xs"
            >
              {open ? 'Close' : 'Rebuild Ladder'}
            </Button>
          )}
        </div>
      )}
      {open && (
        <div id={panelId} className="mb-4 p-3 bg-indigo-900/20 border border-indigo-700/50 rounded-lg space-y-3">
          <FormFieldset
            legend="Ladder Settings"
            legendClassName="text-xs font-medium text-indigo-300 mb-3"
            disabled={saving || placingLadder}
          >
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {LADDER_FIELDS.map((field) => {
                const { key } = field
                const labels = {
                  ladderMaxAthDropPct: 'ATH Drop %', ladderMinSpacingPct: 'Min Spacing %',
                  ladderSpacingMode: 'Spacing Mode', ladderSizeMode: 'Size Mode',
                  maxCycleBuys: 'Max Cycle Buys',
                }
                const rule = REGIME_FIELD_RULES[key]
                const props = {
                  label: labels[key],
                  value: draft[key],
                  onChange: value => edit(key, value),
                  error: fieldErrors[key],
                  errorRole: 'alert',
                }
                const hint = key === 'ladderMaxAthDropPct' && floorPrice !== null ? 'Not used: target price set' : rangeHint(rule)
                if (rule.type === 'number') {
                  return <FormInput key={key} {...props} inputMode="decimal" hint={hint} />
                }
                const choices = [...new Set([...Object.keys(field.optionLabels ?? {}), ...rule.enum])]
                  .filter(choice => rule.enum.includes(choice))
                return (
                  <FormSelect
                    key={key}
                    {...props}
                    options={choices.map(value => ({
                      value,
                      label: field.optionLabels?.[value] ?? (value.charAt(0).toUpperCase() + value.slice(1)),
                    }))}
                  />
                )
              })}
              <FormInput
                label="Target price (this ladder only)"
                value={target}
                onChange={editTarget}
                error={targetError}
                errorRole="alert"
                inputMode="decimal"
                hint="Optional lowest rung, instead of the ATH floor. Not saved."
              />
            </div>
          </FormFieldset>
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={refreshPreview} disabled={!running || !inputsValid || previewLoading || saving || placingLadder}
              variant="secondary" size="compact-xs">{dirty ? 'Preview Draft' : 'Refresh Preview'}</Button>
            <SaveBar dirty={dirty} saving={saving} disabled={!settings || placingLadder}
              discardDisabled={placingLadder} onSave={handleSave} onDiscard={discard} size="compact-xs" />
          </div>
          {saveError && <StatusAlert tone="error" variant="inline" className="text-xs">{saveError}</StatusAlert>}
          {/* Preview */}
          {ladderPreview ? (
            <div className="space-y-2">
              <div className="flex items-center gap-4 text-xs text-gray-300">
                <span>{plural(ladderPreview.levelCount, "level")}</span>
                {hasLadderLevels && <span>{formatPrice(ladderPreview.levels[0]?.price)} — {formatPrice(ladderPreview.levels[ladderPreview.levels.length - 1]?.price)}</span>}
                <span title={`Max: ${formatMoney(ladderPreview.maxUsdcDeployed)} − Allocated: ${formatMoney(ladderPreview.allocatedCapital)}${ladderPreview.exchangeBalance != null ? ` · Exchange available: ${formatMoney(ladderPreview.exchangeBalance)}` : ''}`}>Budget: {formatMoney(ladderPreview.totalBudget)}</span>
                <span>Range: {ladderPreview.lowerBoundPct?.toFixed(1)}%</span>
              </div>
              {ladderPreview.trim && (
                <p role="status" className="text-xs text-amber-300">{trimMessage(ladderPreview.trim, ladderPreview.levelCount)}</p>
              )}
              {hasLadderLevels ? (
                <>
                  <ScrollableTableRegion overflow="both" aria-label="Ladder preview levels" className="max-h-40">
                    <table className="w-full text-xs">
                      <caption className="sr-only">Ladder preview levels</caption>
                      <thead>
                        <tr className="text-gray-400 border-b border-gray-700">
                          <th scope="col" className="text-left py-1 pr-2">#</th>
                          <th scope="col" className="text-right py-1 pr-2">Price</th>
                          <th scope="col" className="text-right py-1 pr-2">Size ({quoteCurrency})</th>
                          <th scope="col" className="text-right py-1 pr-2">Qty</th>
                          <th scope="col" className="text-right py-1">Distance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ladderPreview.levels.map((level, i) => (
                          <tr key={i} className="border-b border-gray-700/30 text-gray-300">
                            <td className="py-1 pr-2 text-gray-400">{i + 1}</td>
                            <td className="text-right py-1 pr-2 font-mono">{formatPrice(level.price)}</td>
                            <td className="text-right py-1 pr-2 font-mono">{formatMoney(level.sizeUsdc)}</td>
                            <td className="text-right py-1 pr-2 font-mono">{formatAsset(level.assetQty)}</td>
                            <td className="text-right py-1 font-mono text-gray-400">{level.distancePct?.toFixed(2)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollableTableRegion>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      onClick={openPlaceConfirmation}
                      disabled={placingLadder || !canPlace}
                      variant="primary" size="compact-xs"
                    >
                      {placingLadder ? 'Placing...' : `Place ${plural(ladderPreview.levelCount, 'Order')}`}
                    </Button>
                    {dirty && (
                      <p role="status" className="text-xs text-amber-300">
                        Save or discard draft edits before placing orders.
                      </p>
                    )}
                  </div>
                </>
              ) : (
                !ladderPreview.trim && <p role="status" className="text-xs text-gray-400">
                  {emptyLadderMessage(ladderPreview, settings?.ladderMaxAthDropPct, floorPrice, formatPrice)}
                </p>
              )}
            </div>
          ) : previewLoading ? (
            <LoadingState as="span" message="Loading preview..." className="text-xs" />
          ) : previewError ? (
            <RetryBanner variant="inline" message={previewError} onRetry={refreshPreview}
              retryLabel="Retry preview" buttonVariant="link" size="inline" />
          ) : null}
        </div>
      )}
    </>
  )
}

export default React.memo(LadderPanel)
