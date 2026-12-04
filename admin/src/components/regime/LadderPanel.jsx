import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import LoadingState from '../ui/LoadingState'
import RetryBanner from '../ui/RetryBanner'
import { formatPriceByMagnitude, formatUsd } from '../../utils/format.mjs'
import Button from '../ui/Button'
import { FormInput, FormSelect } from '../ui/FormControls'
import SaveBar from '../ui/SaveBar'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import { saveFundConfig } from '../../utils/fundConfigSave.mjs'
import { describeConfigSaveError } from '../../utils/configSaveError.mjs'
import { describeActionFailure } from '../../utils/actionFailure.mjs'
import { apiGet, apiPost } from '../../utils/apiClient'
import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { plural } from '../../utils/plural.mjs'

/**
 * RegimeDashboard "Rebuild Ladder" toggle + settings/preview panel. Owns its
 * own expand state, draft edits and in-flight flags; the parent only
 * supplies fetched config/status and the shared refetch/toast
 * callbacks.
 *
 * Rendered as a single unit (toggle button + panel) on its own line below
 * the Open Orders header, above `<OpenOrdersTable>` — deliberately NOT
 * inside the header's buttons row, so opening it never shifts the Cancel
 * Ladder / Collapse All / order-filter controls that stay in that row. Only
 * the toggle button is gated by `entryMode === 'ladder' && isRunning`; the
 * settings/preview panel's own visibility is independent of that guard.
 */
function LadderPanel({ quoteCurrency, config, status, exchange, pairQuery, addToast, fetchConfig, fetchStatus }) {
  const athDropId = useId()
  const spacingModeId = useId()
  const sizeModeId = useId()
  const minSpacingId = useId()
  const [showLadderPanel, setShowLadderPanel] = useState(false)
  const [previewResult, setLadderPreview] = useState(null)
  // Raw in-progress text for the numeric ladder inputs, so clearing the field to
  // retype doesn't commit/persist 0 (mirrors ConfigEditor's FormInput draft pattern).
  const [ladderNumberDraft, setLadderNumberDraft] = useState({})
  const [placingLadder, setPlacingLadder] = useState(false)
  // Why Place is (un)available. 'ready' is the ONLY state that enables it, and
  // is entered solely when a preview for the CURRENT generation has loaded:
  // loading | saving | editing | ready | failed | rejected | notApplied | previewFailed
  const [panelState, setPanelState] = useState('loading')
  const [blockMessage, setBlockMessage] = useState('')

  // Synchronous gate (refs, so rapid clicks before React commits are still
  // blocked). Opening, closing and editing invalidate the old preview,
  // including when a save from an earlier edit is still running.
  const [previewRequest] = useState(createRequestOwner)
  const saveChain = useRef(Promise.resolve())
  const queuedWrites = useRef(0)
  const failed = useRef(false) // false or the save error kind; all failures block Place
  const blockReason = useRef('')
  const placing = useRef(false)
  const requestedSettings = useRef(null)
  const previewGen = useRef(-1) // generation with a preview that has orders to place

  const saved = {
    ladderMaxAthDropPct: config?.ladderMaxAthDropPct ?? fieldValue(status?.config, 'ladderMaxAthDropPct'),
    ladderSpacingMode: config?.ladderSpacingMode ?? fieldValue(status?.config, 'ladderSpacingMode'),
    ladderSizeMode: config?.ladderSizeMode ?? fieldValue(status?.config, 'ladderSizeMode'),
    ladderMinSpacingPct: config?.ladderMinSpacingPct ?? fieldValue(status?.config, 'ladderMinSpacingPct'),
  }
  const { draft: ladderEdits, setField, dirty, saving, reset, submit, getDraftState } = useDraftConfig({
    saved,
    save: persist,
    scope: `${exchange}${pairQuery}`,
    allowEditsDuringSave: true,
    feedback(type, message) {
      if (failed.current === 'notApplied') {
        addToast?.({ type: 'error', title: 'Not Applied', message: blockReason.current })
      } else if (type === 'error') {
        addToast?.({ type, title: failed.current === 'rejected' ? 'Ladder settings not saved' : 'Save Failed', message })
      } else {
        addToast?.({ type, message })
      }
    },
  })
  const settingsKey = JSON.stringify(ladderEdits)
  const ladderPreview = requestedSettings.current === settingsKey ? previewResult : null
  const canPlaceNow = () => {
    const form = getDraftState()
    return !placing.current && !failed.current && !form.dirty && queuedWrites.current === 0 &&
      previewRequest.owns(previewGen.current) && requestedSettings.current === JSON.stringify(form.draft)
  }

  const fetchLadderPreview = useCallback(async (myGen) => {
    const form = getDraftState()
    if (!previewRequest.owns(myGen) || failed.current || form.dirty) return
    const settingsAtRequest = JSON.stringify(form.draft)
    requestedSettings.current = settingsAtRequest
    setPanelState('loading')
    try {
      const result = await apiGet(`/api/${exchange}/regime/preview-ladder${pairQuery}`, { signal: previewRequest.getSignal() })
      if (result.status === 0) throw new Error(result.error || 'Network error')
      const data = result.data ?? {}
      if (!previewRequest.owns(myGen) || settingsAtRequest !== JSON.stringify(getDraftState().draft)) return
      if (result.ok && data.success) {
        previewGen.current = (data.preview?.levels?.length ?? 0) > 0 ? myGen : -1
        setLadderPreview(data.preview)
        setPanelState('ready')
      } else {
        setLadderPreview(null)
        setPanelState('previewFailed')
        addToast?.({ type: 'error', title: 'Preview Failed', message: result.error || describeActionFailure(result.status, data) })
      }
    } catch (err) {
      if (!previewRequest.owns(myGen)) return
      setLadderPreview(null)
      setPanelState('previewFailed')
      addToast?.({ type: 'error', title: 'Preview Failed', message: err.message })
    }
  }, [addToast, exchange, getDraftState, pairQuery, previewRequest])

  useEffect(() => () => previewRequest.invalidate(), [exchange, pairQuery, previewRequest])

  // Invalidate the shown preview's authority to place, then reload it.
  const refreshPreview = useCallback(() => {
    const myGen = previewRequest.claim()
    setLadderPreview(null)
    return fetchLadderPreview(myGen)
  }, [fetchLadderPreview, previewRequest])

  useEffect(() => {
    if (showLadderPanel && !dirty && !saving && queuedWrites.current === 0 &&
        requestedSettings.current != null && requestedSettings.current !== settingsKey) {
      refreshPreview()
    }
  }, [dirty, refreshPreview, saving, settingsKey, showLadderPanel])

  // Apply only the fields captured by this queued request. The draft hook
  // keeps newer edits while the server acknowledges these settings.
  async function persist(submitted, _baseline, edits) {
    let problem
    try {
      const result = await saveFundConfig(exchange, pairQuery, { regime: edits })
      if (result.kind === 'applied') {
        await fetchConfig?.()
        return submitted
      }
      problem = result
    } catch (error) {
      problem = describeConfigSaveError(null, error)
    }

    const { kind, message } = problem
    failed.current = kind
    blockReason.current = message
    previewGen.current = -1
    setLadderPreview(null)
    setPanelState(kind)
    if (kind === 'notApplied') {
      setBlockMessage('Saved, but the live engine did not apply it. Restart the engine before placing.')
      return submitted
    }
    setBlockMessage(kind === 'rejected'
      ? `Not saved: ${message.replace(/\.$/, '')}. Change the value or Revert.`
      : `Not saved: ${message}. Retry or Revert before placing.`)
    throw new Error(message)
  }

  const saveLadderEdits = (edits = getDraftState().draft) => {
    if (placing.current || (failed.current && failed.current !== 'rejected')) return
    const myGen = previewRequest.claim()
    setLadderPreview(null)
    if (failed.current === 'rejected') {
      edits = { ...getDraftState().draft, ...edits }
      failed.current = false
      setBlockMessage('')
    }
    setPanelState('saving')
    queuedWrites.current++
    saveChain.current = saveChain.current.then(async () => {
      try {
        if (failed.current) return
        const ok = await submit({ patch: edits, context: edits })
        if (ok && previewRequest.owns(myGen) && !failed.current && !getDraftState().dirty) await fetchLadderPreview(myGen)
      } finally {
        queuedWrites.current--
      }
    })
  }

  const editNumber = (key, raw) => {
    if (placing.current) return
    previewRequest.invalidate()
    setLadderPreview(null)
    if (!failed.current) setPanelState('editing')
    setLadderNumberDraft(previous => ({ ...previous, [key]: raw }))
    const value = parseFloat(raw)
    if (Number.isFinite(value)) setField(key, value)
  }

  const commitNumber = (key, event) => {
    if (event?.relatedTarget?.hasAttribute('data-draft-discard')) return
    if (ladderNumberDraft[key] == null) return
    setLadderNumberDraft(previous => ({ ...previous, [key]: undefined }))
    const { draft, baseline, dirty } = getDraftState()
    if (!failed.current && draft[key] === baseline[key]) {
      if (!dirty && queuedWrites.current === 0) refreshPreview()
      return
    }
    saveLadderEdits({ [key]: draft[key] })
  }

  const changeSelect = (key, value) => {
    if (placing.current) return
    setField(key, value)
    saveLadderEdits({ [key]: value })
  }

  const handleSave = () => {
    const { draft, baseline, dirty } = getDraftState()
    if (!dirty || queuedWrites.current) return
    const edits = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== baseline[key]))
    saveLadderEdits(edits)
  }

  const handleRetry = () => {
    if (placing.current) return
    failed.current = false
    setBlockMessage('')
    setLadderNumberDraft({})
    saveLadderEdits()
  }

  const handleRevert = () => {
    if (placing.current || queuedWrites.current) return
    failed.current = false
    setBlockMessage('')
    setLadderNumberDraft({})
    reset()
    refreshPreview()
  }

  const handlePlaceLadder = async () => {
    if (!canPlaceNow()) return
    placing.current = true
    setPlacingLadder(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/rebuild-ladder${pairQuery}`)
      if (result.status === 0) throw new Error(result.error || 'Network error')
      const data = result.data ?? {}
      if (result.ok && data.success) {
        addToast?.({ type: 'success', title: 'Ladder Placed', message: data.message })
        fetchStatus?.()
        previewRequest.invalidate()
        previewGen.current = -1
        setShowLadderPanel(false)
        setLadderPreview(null)
      } else {
        addToast?.({ type: 'error', title: 'Ladder Failed', message: result.error || describeActionFailure(result.status, data) })
        if (data.status) fetchStatus?.()
      }
    } catch (err) {
      addToast?.({ type: 'error', title: 'Ladder Failed', message: err.message })
    } finally {
      placing.current = false
      setPlacingLadder(false)
    }
  }

  const handleToggle = () => {
    if (placing.current) return
    const opening = !showLadderPanel
    setShowLadderPanel(opening)
    const myGen = previewRequest.claim() // closing also supersedes in-flight previews
    previewGen.current = -1
    setLadderPreview(null)
    if (opening) {
      if (queuedWrites.current === 0) {
        reset()
        failed.current = false
        setBlockMessage('')
        setLadderNumberDraft({})
      }
      setPanelState('loading')
      // A save still in flight from before the panel was closed must settle first.
      saveChain.current.then(() => previewRequest.owns(myGen) && fetchLadderPreview(myGen))
    }
  }

  // Only the TOGGLE BUTTON is gated by entryMode/isRunning — matching the
  // pre-extraction behavior, where the settings/preview panel rendered
  // independently of that condition (`{showLadderPanel && ladderEdits && (...)}`
  // had no entryMode/isRunning check of its own). Gating the whole component
  // behind that condition would hide an already-open panel the instant
  // isRunning/entryMode flips via a status update, without the operator ever
  // clicking "Close" — and since returning null doesn't reset local state,
  // the panel would silently reappear with stale preview data later.
  const showToggle = status?.config?.entryMode === 'ladder' && status?.isRunning

  const hasLadderLevels = (ladderPreview?.levels?.length ?? 0) > 0

  return (
    <>
      {showToggle && (
        <Button
          onClick={handleToggle}
          variant="primary" size="xs"
        >
          {showLadderPanel ? 'Close' : 'Rebuild Ladder'}
        </Button>
      )}
      {showLadderPanel && ladderEdits && (
        <div className="mb-4 p-3 bg-indigo-900/20 border border-indigo-700/50 rounded-lg space-y-3">
          <div className="text-xs font-medium text-indigo-300">Ladder Settings</div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <FormInput id={athDropId} label="ATH Drop %" hint="Range: 10–95" inputMode="decimal"
              value={ladderNumberDraft.ladderMaxAthDropPct ?? ladderEdits.ladderMaxAthDropPct}
              onChange={value => editNumber('ladderMaxAthDropPct', value)}
              onBlur={event => commitNumber('ladderMaxAthDropPct', event)} disabled={placingLadder} />
            <FormSelect id={spacingModeId} label="Spacing Mode" value={ladderEdits.ladderSpacingMode}
              disabled={placingLadder} onChange={value => changeSelect('ladderSpacingMode', value)}
              options={[
                { value: 'linear', label: 'Linear' }, { value: 'sqrt', label: 'Sqrt' }, { value: 'exponential', label: 'Exponential' },
              ]} />
            <FormSelect id={sizeModeId} label="Size Mode" value={ladderEdits.ladderSizeMode}
              disabled={placingLadder} onChange={value => changeSelect('ladderSizeMode', value)}
              options={[
                { value: 'flat', label: 'Flat' }, { value: 'linear', label: 'Linear' },
                { value: 'sqrt', label: 'Sqrt' }, { value: 'fibonacci', label: 'Fibonacci' },
              ]} />
            <FormInput id={minSpacingId} label="Min Spacing %" hint="Range: 0.01–5" inputMode="decimal"
              value={ladderNumberDraft.ladderMinSpacingPct ?? ladderEdits.ladderMinSpacingPct}
              onChange={value => editNumber('ladderMinSpacingPct', value)}
              onBlur={event => commitNumber('ladderMinSpacingPct', event)} disabled={placingLadder} />
          </div>
          <SaveBar
            dirty={dirty}
            saving={saving || panelState === 'saving'}
            disabled={placingLadder || panelState === 'notApplied' || panelState === 'failed'}
            discardDisabled={placingLadder}
            showDiscard={panelState !== 'notApplied'}
            discardLabel={panelState === 'failed' || panelState === 'rejected' ? 'Revert' : 'Discard'}
            onSave={handleSave}
            onDiscard={handleRevert}
            size="compact-xs"
          />
          {/* Preview */}
          {ladderPreview ? (
            <div className="space-y-2">
              <div className="flex items-center gap-4 text-xs text-gray-300">
                <span>{plural(ladderPreview.levelCount, "level")}</span>
                {hasLadderLevels && <span>{formatPriceByMagnitude(ladderPreview.levels[0]?.price)} — {formatPriceByMagnitude(ladderPreview.levels[ladderPreview.levels.length - 1]?.price)}</span>}
                <span title={`Max: ${formatUsd(ladderPreview.maxUsdcDeployed)} − Allocated: ${formatUsd(ladderPreview.allocatedCapital)}${ladderPreview.exchangeBalance != null ? ` · Exchange available: ${formatUsd(ladderPreview.exchangeBalance)}` : ''}`}>Budget: {formatUsd(ladderPreview.totalBudget)}</span>
                <span>Range: {ladderPreview.lowerBoundPct?.toFixed(1)}%</span>
              </div>
              {hasLadderLevels ? (
                <>
                  <div className="max-h-40 overflow-y-auto overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-gray-400 border-b border-gray-700">
                          <th className="text-left py-1 pr-2">#</th>
                          <th className="text-right py-1 pr-2">Price</th>
                          <th className="text-right py-1 pr-2">Size ({quoteCurrency})</th>
                          <th className="text-right py-1 pr-2">Qty</th>
                          <th className="text-right py-1">Distance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ladderPreview.levels.map((level, i) => (
                          <tr key={i} className="border-b border-gray-700/30 text-gray-300">
                            <td className="py-1 pr-2 text-gray-400">{i + 1}</td>
                            <td className="text-right py-1 pr-2 font-mono">{formatPriceByMagnitude(level.price)}</td>
                            <td className="text-right py-1 pr-2 font-mono">{formatUsd(level.sizeUsdc, { grouping: false })}</td>
                            <td className="text-right py-1 pr-2 font-mono">{level.assetQty?.toFixed(8)}</td>
                            <td className="text-right py-1 font-mono text-gray-400">{level.distancePct?.toFixed(2)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Button
                    onClick={handlePlaceLadder}
                    disabled={placingLadder || panelState !== 'ready'}
                    variant="primary" size="compact-xs"
                  >
                    {placingLadder ? 'Placing...' : `Place ${plural(ladderPreview.levelCount, 'Order')}`}
                  </Button>
                </>
              ) : (
                <p role="status" className="text-xs text-gray-400">
                  No ladder levels available. The current price may be at or below the configured ATH floor,
                  or the remaining budget may be below the minimum order size.
                </p>
              )}
            </div>
          ) : (
            <div className="text-xs text-gray-400" role="status" aria-busy={panelState === 'loading' || panelState === 'saving'}>
              {panelState === 'saving' && 'Saving settings...'}
              {panelState === 'editing' && 'Leave the field to save before placing.'}
              {panelState === 'loading' && <LoadingState as="span" role="none" message="Loading preview..." />}
              {panelState === 'previewFailed' && (
                <RetryBanner
                  variant="inline"
                  role="none"
                  message="Preview unavailable. Placement is blocked."
                  onRetry={refreshPreview}
                  retryLabel="Retry preview"
                  buttonVariant="link"
                  size="inline"
                />
              )}
              {panelState === 'failed' && (
                <RetryBanner
                  variant="inline"
                  role="none"
                  message={blockMessage}
                  onRetry={handleRetry}
                  buttonVariant="link"
                  size="inline"
                />
              )}
              {['rejected', 'notApplied'].includes(panelState) && (
                <span className="text-red-400">{blockMessage}{' '}</span>
              )}
            </div>
          )}
        </div>
      )}
    </>
  )
}

export default LadderPanel
