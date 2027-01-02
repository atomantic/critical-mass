import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import Button from '../ui/Button'
import IconButton from '../ui/IconButton'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import { plural } from '../../utils/plural.mjs'
import { describeActionFailure } from '../../utils/actionFailure.mjs'
import { apiPost, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { useOperationLock } from '../../hooks/useOperationLock'
import { focusIsWithin } from '../../utils/focus.mjs'
import { formatFundLabel } from '../exchangeStyles'
import { useScopedToast } from '../useToast'

function FillRecalculation({
  asset,
  exchange,
  pairQuery,
  fetchStatus,
  fetchFills,
  addToast,
  quoteCurrency,
  onBusyChange,
  disabled = false,
  invalidationKey = 0,
  operationLock,
}) {
  const recalcToast = useScopedToast(addToast)
  const fundKey = `${exchange}:${pairQuery}`
  const recalcScope = `recalculate:${fundKey}`
  const fundLabel = formatFundLabel(exchange, pairQuery)
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const [recalculating, setRecalculating] = useState(false)
  const [recalcPreview, setRecalcPreview] = useState(null)
  const [previewInvalidated, setPreviewInvalidated] = useState(false)
  const completedCyclesHeadingId = useId()
  const recalculatingRef = useRef(false)
  const previewInFlightRef = useRef(false)
  const previewInFlightGenerationRef = useRef(-1)
  const hasPreviewRef = useRef(false)
  const previewGenerationRef = useRef(0)
  const shownPreviewGenerationRef = useRef(-1)
  const prevInvalidationKeyRef = useRef(invalidationKey)
  const prevFundKeyRef = useRef(`${exchange}:${pairQuery}`)
  const { acquire: acquireRecalcLock, getGeneration, hasLock } = useOperationLock(operationLock, 'recalc')
  const onBusyChangeRef = useRef(onBusyChange)
  // The preview replaces the button that opened it, and the reverse on close, so
  // keyboard focus is handed to the other one once it is on the page.
  const triggerRef = useRef(null)
  const titleRef = useRef(null)
  const previewRef = useRef(null)
  const [focusRequest, setFocusRequest] = useState(null)

  useEffect(() => {
    const target = focusRequest?.current
    // A disabled button cannot take focus; wait for it.
    if (!target || target.disabled) return
    setFocusRequest(null)
    if (document.activeElement === document.body) target.focus()
  }, [focusRequest, disabled])

  const getPreviewGeneration = useCallback(
    () => previewGenerationRef.current + getGeneration(),
    [getGeneration],
  )

  useEffect(() => {
    hasPreviewRef.current = recalcPreview !== null
  }, [recalcPreview])

  useEffect(() => {
    onBusyChangeRef.current = onBusyChange
  }, [onBusyChange])

  useEffect(() => {
    onBusyChangeRef.current?.(recalculating)
    return () => { onBusyChangeRef.current?.(false) }
  }, [recalculating])

  useEffect(() => {
    if (prevInvalidationKeyRef.current === invalidationKey) return
    prevInvalidationKeyRef.current = invalidationKey
    if (!hasLock()) {
      previewGenerationRef.current += 1
    }
    const currentGeneration = getPreviewGeneration()
    const shownIsStale = hasPreviewRef.current && shownPreviewGenerationRef.current !== currentGeneration
    const inFlightIsStale = previewInFlightRef.current && previewInFlightGenerationRef.current !== currentGeneration
    if (shownIsStale || inFlightIsStale) {
      hasPreviewRef.current = false
      shownPreviewGenerationRef.current = -1
      setRecalcPreview(null)
      setPreviewInvalidated(true)
    }
  }, [invalidationKey, getPreviewGeneration, hasLock])

  useEffect(() => {
    const fundKey = `${exchange}:${pairQuery}`
    if (prevFundKeyRef.current === fundKey) return
    prevFundKeyRef.current = fundKey
    previewGenerationRef.current += 1
    hasPreviewRef.current = false
    shownPreviewGenerationRef.current = -1
    setRecalcPreview(null)
    setPreviewInvalidated(false)
  }, [exchange, pairQuery])

  const closePreview = () => {
    if (recalculatingRef.current) return
    if (focusIsWithin(previewRef.current)) setFocusRequest(triggerRef)
    hasPreviewRef.current = false
    shownPreviewGenerationRef.current = -1
    setRecalcPreview(null)
  }

  const runRecalculate = async (apply, onSuccess) => {
    if (recalculatingRef.current || disabled) return
    const currentGeneration = getPreviewGeneration()
    if (apply && (!hasPreviewRef.current || shownPreviewGenerationRef.current !== currentGeneration)) return
    const release = acquireRecalcLock()
    if (!release) return
    const generation = getPreviewGeneration()
    recalculatingRef.current = true
    recalcToast.clear(recalcScope)
    if (!apply) {
      previewInFlightRef.current = true
      previewInFlightGenerationRef.current = generation
      setPreviewInvalidated(false)
    }
    setRecalculating(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/recalculate${pairQuery}`, { apply })
      if (!apply && generation !== getPreviewGeneration()) {
        setPreviewInvalidated(true)
        return
      }
      const data = result.data ?? {}
      if (result.ok && data.success) {
        const maybePromise = onSuccess(data, generation)
        if (maybePromise && typeof maybePromise.then === 'function') {
          await maybePromise
        }
      } else {
        const message = describeMutationFailure(result, describeActionFailure(result.status, data), { exchange })
        recalcToast.emit(recalcScope, {
          type: 'error',
          title: fundLabel ? `Recalculate failed — ${fundLabel}` : 'Recalculate failed',
          message,
        })
      }
    } catch (err) {
      if (!apply && generation !== getPreviewGeneration()) return
      const message = formatOperatorErrorText(err?.message || 'Network error', { exchange })
      recalcToast.emit(recalcScope, {
        type: 'error',
        title: fundLabel ? `Recalculate failed — ${fundLabel}` : 'Recalculate failed',
        message,
      })
    } finally {
      if (!apply) {
        previewInFlightRef.current = false
        previewInFlightGenerationRef.current = -1
      }
      recalculatingRef.current = false
      setRecalculating(false)
      release()
    }
  }

  const handleRecalculatePreview = () => runRecalculate(false, (data, generation) => {
    if (focusIsWithin(triggerRef.current)) setFocusRequest(titleRef)
    shownPreviewGenerationRef.current = generation
    hasPreviewRef.current = true
    setRecalcPreview(data)
  })

  const handleRecalculateApply = () => runRecalculate(true, async () => {
    if (focusIsWithin(previewRef.current)) setFocusRequest(triggerRef)
    hasPreviewRef.current = false
    shownPreviewGenerationRef.current = -1
    setRecalcPreview(null)
    // Apply re-tags fill cycleIds, which the fill-marker refresh does not see.
    await Promise.all([fetchStatus?.(), fetchFills?.()])
    recalcToast.emit(recalcScope, {
      type: 'success',
      ...(fundLabel ? { title: fundLabel } : {}),
      message: 'Ledger updated from recalculated fills.',
    })
  })

  return (
    <>
      {/* Recalculate Button */}
      {!recalcPreview && (
        <Button
          ref={triggerRef}
          onClick={handleRecalculatePreview}
          loading={recalculating}
          disabled={disabled}
          variant="secondary" size="compact-xs" className="mt-2 w-full"
        >
          {recalculating ? 'Calculating...' : 'Recalculate from Fills'}
        </Button>
      )}
      {previewInvalidated && !recalcPreview && (
        <p role="status" className="mt-2 text-xs text-amber-300">
          Manual trade changes invalidated the previous preview. Run Recalculate from Fills again before applying.
        </p>
      )}

      {/* Recalculate Preview Modal */}
      {recalcPreview && (
        <div ref={previewRef} className="mt-3 p-3 bg-gray-900 rounded-sm border border-yellow-600/50">
          <div className="flex items-center justify-between mb-2">
            <span ref={titleRef} tabIndex={-1} className="text-sm font-medium text-yellow-400">Recalculate Preview</span>
            <IconButton
              label="Close recalculate preview"
              onClick={closePreview}
              disabled={recalculating}
              variant="quiet"
              size="icon"
            >
              ×
            </IconButton>
          </div>

          {recalcPreview.orphansFixed > 0 && (
            <div className="text-xs text-blue-400 mb-2">
              Will fix {plural(recalcPreview.orphansFixed, "fill")} with missing cycle ID
            </div>
          )}

          <ScrollableTableRegion aria-label="Recalculate preview comparison" className="mb-3">
            <table className="w-full text-xs text-left">
              <caption className="sr-only">Recalculate preview comparison</caption>
              <thead>
                <tr className="text-gray-400">
                  <th scope="col" className="py-1 pr-2 font-normal">Field</th>
                  <th scope="col" className="py-1 pr-2 font-normal">Before</th>
                  <th scope="col" className="py-1 font-normal">After</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row" className="py-1 pr-2 font-normal text-gray-300">Cycles</th>
                  <td className="py-1 pr-2 text-gray-400">{recalcPreview.changes?.cyclesCompleted?.before}</td>
                  <td className={`py-1 ${recalcPreview.changes?.cyclesCompleted?.before !== recalcPreview.changes?.cyclesCompleted?.after ? 'text-yellow-400' : 'text-gray-400'}`}>
                    {recalcPreview.changes?.cyclesCompleted?.after}
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="py-1 pr-2 font-normal text-gray-300">P&L</th>
                  <td className="py-1 pr-2 text-gray-400">{formatMoney(recalcPreview.changes?.realizedPnL?.before)}</td>
                  <td className={`py-1 ${recalcPreview.changes?.realizedPnL?.before !== recalcPreview.changes?.realizedPnL?.after ? 'text-yellow-400' : 'text-gray-400'}`}>
                    {formatMoney(recalcPreview.changes?.realizedPnL?.after)}
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="py-1 pr-2 font-normal text-gray-300">{asset} Reserves</th>
                  <td className="py-1 pr-2 text-gray-400">{formatAsset(recalcPreview.changes?.realizedAssetPnL?.before)}</td>
                  <td className={`py-1 ${recalcPreview.changes?.realizedAssetPnL?.before !== recalcPreview.changes?.realizedAssetPnL?.after ? 'text-cyan-400' : 'text-gray-400'}`}>
                    {formatAsset(recalcPreview.changes?.realizedAssetPnL?.after)}
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="py-1 pr-2 font-normal text-gray-300">Cycle Buys</th>
                  <td className="py-1 pr-2 text-gray-400">{recalcPreview.changes?.cycleBuys?.before}</td>
                  <td className={`py-1 ${recalcPreview.changes?.cycleBuys?.before !== recalcPreview.changes?.cycleBuys?.after ? 'text-yellow-400' : 'text-gray-400'}`}>
                    {recalcPreview.changes?.cycleBuys?.after}
                  </td>
                </tr>
              </tbody>
            </table>
          </ScrollableTableRegion>

          {recalcPreview.cycleDetails?.length > 0 && (
            <div className="mb-3">
              <h4 id={completedCyclesHeadingId} className="text-xs text-gray-400 mb-1">
                Completed Cycles ({recalcPreview.cycleDetails.length}):
              </h4>
              {/* Long histories scroll here so Apply Changes and Cancel stay in reach. */}
              <ScrollableTableRegion overflow="y" aria-labelledby={completedCyclesHeadingId} className="max-h-48">
                {recalcPreview.cycleDetails.map((cycle, i) => (
                  <div key={i} className="text-xs text-gray-400 pl-2">
                    {cycle.cycleId?.replace('cycle-', '#')} - {plural(cycle.buys, "buy")}, P&L: {formatMoney(cycle.pnl)}, holdback: {formatAsset(cycle.holdbackAsset)} {asset}
                  </div>
                ))}
              </ScrollableTableRegion>
            </div>
          )}

          <div className="flex gap-2">
            <Button
              onClick={handleRecalculateApply}
              loading={recalculating}
              disabled={disabled}
              variant="warning" size="compact-xs" className="flex-1"
            >
              {recalculating ? 'Applying...' : 'Apply Changes'}
            </Button>
            <Button
              onClick={closePreview}
              disabled={recalculating}
              variant="secondary" size="compact-xs"
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

    </>
  )
}

export default memo(FillRecalculation)
