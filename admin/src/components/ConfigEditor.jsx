import RetryBanner from './ui/RetryBanner'
import Card from './ui/Card'
import LoadingState from './ui/LoadingState'
import { formatUsd } from '../utils/format.mjs'
import { FormInput, FormSelect } from './ui/FormControls'
import { SectionCard } from './ui/SectionCard'
import RegimeField from './config/RegimeField'
import { REGIME_FIELDS, PRESET_FIELDS } from '../../../shared/regime-fields.mjs'
import { VolatilityClockCard, RegimeScalingCard, EntryModeLadderCard, TakeProfitCard, RegimeDetectionCard, CelestialHierarchyCard, MacroRegimeCard, TpAutoManagementCard, SizeAutoManagementCard, RiskCapsCard, OrderExecutionCard, SafetyTailEventsCard, SystemHealthCard } from './config/RegimeConfigCards'
import { describeConfigSaveError, humanizeConfigError } from '../utils/configSaveError.mjs'
import { apiGet, apiPost, apiPut, apiPatch } from '../utils/apiClient'
import { errorFieldKeys } from '../utils/regimeCardState.mjs'
import { buildSavePayload } from '../utils/configSavePayload.mjs'
import { INTERVAL_OPTIONS } from '../utils/intervals.mjs'
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react'
import { useDraftConfig } from '../hooks/useDraftConfig'
import SaveBar from './ui/SaveBar'
import ToggleSwitch from './ui/ToggleSwitch'
import { useNotify, useToast } from './useToast'
import Button from './ui/Button'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'

const activationField = REGIME_FIELDS.find(field => field.key === 'enabled')

function editableFund(config) {
  if (!config) return config
  const { enabled, dryRun, regime, ...fund } = config
  const { enabled: regimeEnabled, ...editableRegime } = regime ?? {}
  return { ...fund, regime: regime && editableRegime }
}

const instantSettings = config => ({
  enabled: config?.enabled,
  dryRun: config?.dryRun,
  regimeEnabled: config?.regime?.enabled,
})

function ConfigEditor({ config: initialConfig, regimeDefaults, onSave, exchange = 'coinbase', pair, strategy = 'dca', engineRunning = null, engineDryRun = null, onRestart, loadError, onRetry }) {
  const [savedConfig, setSavedConfig] = useState(initialConfig)
  const [savedToggles, setSavedToggles] = useState(() => instantSettings(initialConfig))
  const [optimisticToggle, setOptimisticToggle] = useState(null)
  const [toggleBusy, setToggleBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const notify = useNotify()
  const { removeToast } = useToast()
  // Id of the sticky "restart the engine to apply" warning currently on screen.
  // Dismissed when the restart succeeds or a later save applies cleanly, so it
  // never contradicts a newer success toast.
  const restartWarningRef = useRef(null)
  const dismissRestartWarning = () => {
    if (restartWarningRef.current !== null) removeToast(restartWarningRef.current)
    restartWarningRef.current = null
  }
  const warnRestartNeeded = (message) => {
    dismissRestartWarning() // one warning at a time; the newest supersedes
    restartWarningRef.current = notify('warning', message, { sticky: true })
  }
  const [errorKeys, setErrorKeys] = useState([])
  const [presets, setPresets] = useState(null)
  const [presetsError, setPresetsError] = useState(null)
  const [expandedPresets, setExpandedPresets] = useState(new Set())
  // Fund saves, immediate toggles and restarts share a synchronous transport
  // gate. An older background poll cannot replace a write's acknowledged values.
  const pendingWrite = useRef(0)
  // Losing the authoritative config closes this draft until a retry succeeds.
  const scope = JSON.stringify([exchange, pair, strategy, Boolean(initialConfig)])
  const latestScope = useRef({ scope })
  const pairQuery = pair ? `?pair=${encodeURIComponent(pair)}` : ''

  const { draft, baseline, dirty: isDirty, saving, setField, reset, submit, getDraftState } = useDraftConfig({
    saved: editableFund(latestScope.current.scope === scope ? savedConfig : initialConfig),
    save: saveFund,
    scope,
    feedback(type, message) {
      if (type !== 'success' || restartWarningRef.current === null) notify(type, message)
    },
  })
  const {
    draft: editingPresets, dirty: presetsDirty, saving: savingPresets,
    setField: setPreset, reset: resetPresets, submit: submitPresets,
  } = useDraftConfig({ saved: presets, save: savePresets })

  useLayoutEffect(() => {
    const changed = latestScope.current.scope !== scope
    if (changed) latestScope.current = { scope }
    if (!changed && pendingWrite.current > 0) return
    setSavedConfig(initialConfig)
    if (changed || !getDraftState().dirty) setSavedToggles(instantSettings(initialConfig))
  }, [getDraftState, initialConfig, scope])

  const isRegime = strategy === 'regime'
  const regimeEnabled = optimisticToggle?.key === 'regimeEnabled' ? optimisticToggle.value : savedToggles.regimeEnabled
  const config = draft && {
    ...draft,
    dryRun: optimisticToggle?.key === 'dryRun' ? optimisticToggle.value : savedToggles.dryRun,
    enabled: optimisticToggle?.key === 'enabled' ? optimisticToggle.value : savedToggles.enabled,
    regime: draft.regime && { ...draft.regime, enabled: regimeEnabled },
  }
  const isFibonacci = !isRegime && config?.dcaStrategy === 'fibonacci'

  // The live engine can still be running in the previous mode until restarted.
  const restartNeeded = isRegime && engineRunning === true && typeof engineDryRun === 'boolean' && savedToggles.dryRun !== engineDryRun

  // Fetch aggressiveness presets for regime mode
  const loadPresets = useCallback(async (isStale = () => false) => {
    const result = await apiGet('/api/presets/aggressiveness')
    if (isStale()) return
    const data = result.ok ? result.data : null
    if (data?.presets) {
      setPresets(data.presets)
      setPresetsError(null)
    } else if (result.ok) setPresetsError('Presets unavailable')
    else setPresetsError(result.status >= 400 ? `Presets unavailable (HTTP ${result.status})` : 'Presets unavailable: request failed')
  }, [])
  useEffect(() => {
    if (!isRegime) return
    let stale = false
    loadPresets(() => stale)
    return () => { stale = true }
  }, [isRegime, loadPresets])

  // Do not render editable defaults or retain a previous draft when this fund's
  // summary has not arrived. All hooks stay above this gate so Retry can mount
  // the real form only once its own authoritative config is available.
  if (!initialConfig || !config) {
    return (
      <Card>
        <h2 className="text-lg font-semibold mb-3">Bot Configuration</h2>
        <Button disabled>Save Configuration</Button>
        {loadError ? (
          <RetryBanner
            variant="inline"
            className="mt-4"
            message={<>Failed to load configuration: {loadError}</>}
            onRetry={onRetry}
            retryLabel="Retry configuration"
            size="inline"
            buttonVariant="link"
          />
        ) : (
          <LoadingState as="p" message="Loading configuration..." className="mt-4" />
        )}
      </Card>
    )
  }

  const handlePresetParamChange = (level, key, value) => {
    setPreset(level, prev => ({ ...prev, [key]: value }))
  }

  async function savePresets(draft) {
    const result = await apiPut('/api/presets/aggressiveness', draft, { allowEmpty: true })
    if (!result.ok) throw new Error(humanizeConfigError(result.error) || 'Failed to save')
    const confirmed = result.data?.presets ?? draft
    setPresets(confirmed)
    return confirmed
  }

  const togglePresetExpanded = (level) => {
    setExpandedPresets(prev => {
      const next = new Set(prev)
      if (next.has(level)) next.delete(level)
      else next.add(level)
      return next
    })
  }

  const handleChange = setField

  const handleRegimeChange = (key, value) => {
    setField('regime', prev => ({ ...prev, [key]: value }))
  }

  const regimeConfig = config.regime || {}
  const disclosure = { regimeConfig, baseline: baseline?.regime, defaults: regimeDefaults, errorKeys }

  // Operator-facing reason for a failed config write. A reply that was never
  // read (status 0) has no body, so the client's own message stands in for it.
  const describeWriteFailure = (result) => (
    describeConfigSaveError(result.status || null, result.status ? result.data : { message: result.error }).message
  )

  async function saveFund(draft, baseline) {
    const savePayload = buildSavePayload(draft, baseline)
    if (!Object.keys(savePayload).length) return draft
    const owner = latestScope.current
    pendingWrite.current += 1
    setErrorKeys([])
    try {
      const res = await apiPut(`/api/${exchange}/config${pairQuery}`, savePayload, { allowEmpty: true })
      if (owner !== latestScope.current) return draft
      const result = res.data || {}
      const confirmed = result.config ?? config
      if (res.ok && result.restartRequired !== true) {
        dismissRestartWarning()
      } else if (result.persisted === true) {
        warnRestartNeeded('Configuration saved, but the live engine is still using the previous settings. Restart the engine to apply it.')
      } else {
        setErrorKeys(errorFieldKeys([...(Array.isArray(result.errors) ? result.errors : []), result.error, result.message]))
        throw new Error(describeWriteFailure(res))
      }
      setSavedConfig(confirmed)
      setSavedToggles(instantSettings(confirmed))
      onSave?.()
      return editableFund(confirmed)
    } finally {
      pendingWrite.current -= 1
    }
  }

  const handleSave = () => {
    if (isDirty && pendingWrite.current === 0) return submit()
  }

  const handleReset = () => {
    setErrorKeys([])
    reset()
  }

  // These toggles save immediately and acknowledge only the setting they own.
  // Keeping them outside the draft preserves any unrelated pending edits.
  const persistToggle = async (label, doFetch, optimistic, adoptToggle) => {
    const owner = latestScope.current
    pendingWrite.current += 1
    setToggleBusy(true)
    setOptimisticToggle(optimistic)
    try {
      const res = await doFetch()
      if (owner !== latestScope.current) return
      const result = res.data || {}
      if (res.ok && result.restartRequired !== true) {
        setSavedToggles(previous => adoptToggle(previous, result.config))
        dismissRestartWarning()
        notify('success', `${label} saved`)
        onSave?.()
      } else if (result.persisted === true) {
        setSavedToggles(previous => adoptToggle(previous, result.config))
        warnRestartNeeded(`${label} saved, but the live engine is still using the previous setting. Restart the engine to apply it.`)
        onSave?.()
      } else {
        notify('error', describeWriteFailure(res))
      }
    } finally {
      setOptimisticToggle(null)
      pendingWrite.current -= 1
      setToggleBusy(false)
    }
  }

  // Restart the regime engine so it reconstructs from the freshly-saved config.
  // This is the only way a dryRun change actually takes effect — the engine
  // captures dryRun (and picks its live vs paper order executor) at construction
  // and never re-derives it on a config update. start refuses if already
  // running, so stop first; an engine that is already stopped just starts fresh.
  const handleRestartEngine = async () => {
    if (pendingWrite.current > 0) return
    pendingWrite.current += 1
    setRestarting(true)
    const intendedDryRun = savedToggles.dryRun
    try {
      const stop = await apiPost(`/api/${exchange}/regime/stop${pairQuery}`, undefined, { allowEmpty: true })
      if (!stop.ok) {
        const stopErr = stop.data || {}
        const alreadyStopped = typeof stopErr.error === 'string' && stopErr.error.includes('not running')
        if (!alreadyStopped) {
          // Never start after an unconfirmed stop: the old engine may still trade.
          const reason = stop.status
            ? (stopErr.error || `HTTP ${stop.status}`)
            : 'the server is unreachable'
          notify('error', `Could not stop the engine to apply the change (${reason}). It may still be running with its previous Dry Run setting — retry the restart.`)
          onRestart?.()
          return
        }
      }
      const start = await apiPost(`/api/${exchange}/regime/start${pairQuery}`, undefined, { allowEmpty: true })
      if (start.ok) {
        const refreshed = await apiGet(`/api/${exchange}/regime/status${pairQuery}`)
        const status = refreshed.data?.status
        if (refreshed.ok && status?.isRunning === true && typeof intendedDryRun === 'boolean' && status.isDryRun === intendedDryRun) {
          dismissRestartWarning()
          notify('success', 'Engine restarted — change applied')
        } else {
          warnRestartNeeded('Restart requested, but the running engine could not be confirmed with the saved Dry Run setting. Refresh engine status before trading or retrying.')
        }
        onSave?.()
        onRestart?.()
      } else {
        const reason = start.data?.error || (start.status ? `HTTP ${start.status}` : 'the server is unreachable')
        notify('error', `Engine stopped but did not start again (${reason}) — start it manually from the dashboard.`)
        onRestart?.()
      }
    } finally {
      pendingWrite.current -= 1
      setRestarting(false)
    }
  }

  const handleToggleDryRun = () => {
    if (pendingWrite.current > 0) return // a save or another toggle is already in flight
    const next = !config.dryRun
    persistToggle(
      'Dry Run',
      () => apiPatch(`/api/${exchange}/config${pairQuery}`, { dryRun: next }, { allowEmpty: true }),
      { key: 'dryRun', value: next },
      (prev, saved) => ({ ...prev, dryRun: saved?.dryRun ?? next }),
    )
  }

  const handleToggleEnabled = () => {
    if (pendingWrite.current > 0) return // a save or another toggle is already in flight
    if (isRegime) {
      // Regime funds track activation in regime.enabled — persist via the regime
      // config endpoint (a fund-level PATCH would write the wrong field).
      const next = !regimeConfig.enabled
      persistToggle(
        'Enabled',
        () => apiPut(`/api/${exchange}/regime/config${pairQuery}`, { enabled: next }, { allowEmpty: true }),
        { key: 'regimeEnabled', value: next },
        (prev, saved) => ({ ...prev, regimeEnabled: saved?.enabled ?? next }),
      )
    } else {
      const next = !config.enabled
      persistToggle(
        'Enabled',
        () => apiPatch(`/api/${exchange}/config${pairQuery}`, { enabled: next }, { allowEmpty: true }),
        { key: 'enabled', value: next },
        (prev, saved) => ({ ...prev, enabled: saved?.enabled ?? next }),
      )
    }
  }

  // Render-state mirror of pendingWrite: true while a save, toggle or
  // restart is in flight. Drives the disabled state of every
  // fund-config control (inputs, selects, both toggles, Save, Reset) so the
  // two write paths can't be interleaved from the UI, while global preset
  // editing (savingPresets/presetsDirty) stays on its own, independent gate.
  const locked = saving || toggleBusy || restarting

  const CONSOLIDATE_INTERVAL_OPTIONS = [
    { value: 'never', label: 'Off' },
    { value: 'daily', label: 'Daily' },
    { value: 'weekly', label: 'Weekly' },
  ]

  const DCA_STRATEGY_OPTIONS = [
    { value: 'fixed', label: 'Fixed Amount DCA' },
    { value: 'fibonacci', label: 'Fibonacci DCA' },
  ]

  // Generate Fibonacci preview sequence
  const getFibPreview = (baseAmount, count = 8) => {
    const fib = [1, 1]
    for (let i = 2; i < count; i++) fib.push(fib[i-1] + fib[i-2])
    return fib.map(n => formatUsd(n * baseAmount, { decimals: 0, grouping: false })).join(' → ')
  }

  const quoteCurrency = getQuoteCurrency(config.productId)
  const baseCurrency = getBaseCurrency(config.productId)
  const intervalsToSpread = config.intervalsToSpread || config.daysToSpread || 1
  const intervalAmount = intervalsToSpread ? (config.totalAllocation / intervalsToSpread) : 0
  const intervalLabel = INTERVAL_OPTIONS.find(o => o.value === config.intervalType)?.label || 'Daily'
  const cashReturnPercent = (1 - config.holdbackPercent / 100) * (1 + config.sellMarkupPercent / 100) * 100 - 100
  const isCashLoss = cashReturnPercent < 0

  // Describe consolidation behavior
  const getConsolidationStatus = () => {
    const threshold = config.consolidateAfterOrders || 0
    const interval = config.consolidateInterval || 'never'
    const parts = []
    if (threshold > 0) parts.push(`when orders > ${threshold}`)
    if (interval !== 'never') parts.push(`${interval}`)
    if (parts.length === 0) return 'Manual only'
    return parts.join(' + ')
  }

  return (
    <div>
      {/* Sticky action bar for fund configuration save/reset */}
      <div className="sticky top-0 z-10 bg-gray-800 border-b border-gray-700 p-4 mb-4">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <SaveBar dirty={isDirty} saving={saving} disabled={locked} showDiscard={isDirty}
            onSave={handleSave} onDiscard={handleReset} saveLabel="Save Configuration"
            variant={isDirty ? 'primary' : 'primary-muted'} />
        </div>
      </div>

      <Card>
        <h2 className="text-lg font-semibold mb-3">Bot Configuration</h2>
        <fieldset className="rounded-lg border border-gray-700 p-3 mb-4">
          <legend className="px-1 text-sm font-medium text-gray-300">Instant-apply controls</legend>
          <div className="flex flex-wrap items-start gap-3 w-full min-w-0 md:max-w-lg">
            <div className="min-w-0 flex-1 basis-48">
              <ToggleSwitch
                label={activationField.label}
                name={isRegime ? activationField.key : undefined}
                checked={Boolean(isRegime ? regimeConfig.enabled : config.enabled)}
                onChange={handleToggleEnabled}
                disabled={locked}
                colorOn="bg-green-500"
                hint={isRegime ? activationField.hint : undefined}
              />
            </div>
            <ToggleSwitch
              label="Dry Run"
              checked={Boolean(config.dryRun)}
              onChange={handleToggleDryRun}
              disabled={locked}
              colorOn="bg-yellow-500"
            />
          </div>
        </fieldset>

        {restartNeeded && (
          <div className="mb-3 p-2 rounded-sm text-sm bg-amber-900/40 border border-amber-700 text-amber-200 flex items-center justify-between gap-3">
            <span>⚠️ Dry-run mode is applied when the engine starts — restart it for this change to take effect.</span>
            <Button
              variant="caution"
              size="xs"
              className="font-medium whitespace-nowrap"
              onClick={handleRestartEngine}
              disabled={locked}
            >
              {restarting ? 'Restarting…' : 'Restart Engine'}
            </Button>
          </div>
        )}

        {/* Strategy Header */}
        <div className="border-b border-gray-700 pb-3 mb-4">
          {isRegime ? (
            <div className="bg-purple-900/30 border border-purple-700/50 rounded-sm p-3 text-xs">
              <div className="flex items-center justify-between mb-2">
                <span className="text-purple-400 font-medium">Regime-Aware Volatility Engine Configuration</span>
              </div>
              <p className="text-gray-400 leading-relaxed mb-3">
                An advanced volatility-driven trading system that replaces fixed-interval DCA with ATR-based triggers.
                It adapts to three market regimes: <span className="text-green-400">HARVEST</span> (mean-reverting, full entries),
                <span className="text-yellow-400"> CAUTION</span> (elevated volatility, reduced sizing), and
                <span className="text-red-400"> TREND</span> (strong momentum; buys scaled by Trend Scale, none at 0). Uses real-time WebSocket data,
                dynamic take-profit based on recent volatility, and automatic safety modes.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-gray-400">
                <div>
                  <span className="text-gray-400">Entry Trigger:</span>
                  <span className="ml-1 text-white">k × ATR price move</span>
                </div>
                <div>
                  <span className="text-gray-400">Position Sizing:</span>
                  <span className="ml-1 text-white">Regime &amp; drawdown-scaled sizing</span>
                </div>
                <div>
                  <span className="text-gray-400">Take-Profit:</span>
                  <span className="ml-1 text-white">Dynamic volatility-based</span>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-4 mb-2">
                <FormSelect
                  label="DCA Strategy"
                  value={config.dcaStrategy || 'fixed'}
                  onChange={(v) => handleChange('dcaStrategy', v)}
                  options={DCA_STRATEGY_OPTIONS}
                  className="w-48"
                />
                {isFibonacci && (
                  <FormInput
                    label="Fib Base Amount"
                    value={config.fibBaseAmount || 10}
                    onChange={(v) => handleChange('fibBaseAmount', v)}
                    type="number"
                    className="w-32"
                  />
                )}
              </div>
              {isFibonacci && (
                <div className="bg-gray-900/50 rounded-sm p-3 text-xs">
                  <div className="text-gray-400 mb-1">
                    <span className="text-yellow-400 font-medium">Fibonacci Sequence:</span>{' '}
                    <span className="text-white font-mono">{getFibPreview(config.fibBaseAmount || 10)}</span>
                  </div>
                  <p className="text-gray-400 leading-relaxed">
                    This strategy is a volatility-harvesting accumulation system that incrementally builds an asset position using
                    Fibonacci-sized buys on a fixed cadence during sideways conditions, continuously resetting a limit-sell order
                    based on the updated weighted cost basis while retaining a small percentage as long-term inventory.
                    It relies on short-term mean reversion within low-to-moderate volatility regimes to capture small, repeated
                    price oscillations that exceed the effective fee floor (~0.045% per entry), making modest profit targets
                    (sub-1%) more structurally aligned than large moves. There is no directional edge; the mechanism is position
                    sizing plus inventory cycling, and during trending or volatility expansion regimes it transitions from a
                    trading system into an asset accumulation engine, concentrating capital over a short window (Fibonacci ramp)
                    and potentially locking funds into drawdowns, which is acceptable under the assumption of long-term asset
                    conviction and no need for near-term capital liquidity.
                  </p>
                </div>
              )}
            </>
          )}
        </div>

        {/* Regular DCA Trading Settings - 3 column grid */}
        {!isRegime && (
          // A native disabled fieldset gates every input/select/checkbox below in
          // one place (browser-enforced, no per-field disabled prop needed) while
          // display:contents keeps it out of the layout so the grid/flex classes
          // on its children behave exactly as they did inside the old Fragment.
          <fieldset disabled={locked} className="contents">
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3 mb-4">
              <FormInput label="Product ID" value={config.productId} onChange={(v) => handleChange('productId', v)} />
              {!isFibonacci && (
                <>
                  <FormInput label={`Allocation (${quoteCurrency})`} value={config.totalAllocation} onChange={(v) => handleChange('totalAllocation', v)} type="number" />
                  <FormInput label="Intervals" value={config.intervalsToSpread} onChange={(v) => handleChange('intervalsToSpread', v)} type="number" />
                </>
              )}
              <FormSelect label="Interval" value={config.intervalType} onChange={(v) => handleChange('intervalType', v)} options={INTERVAL_OPTIONS} />
              <FormInput label="Markup %" value={config.sellMarkupPercent} onChange={(v) => handleChange('sellMarkupPercent', v)} type="number" />
              <FormInput label="Holdback %" value={config.holdbackPercent} onChange={(v) => handleChange('holdbackPercent', v)} type="number" />
              <FormInput label={`Min Order (${quoteCurrency})`} value={config.minOrderSize} onChange={(v) => handleChange('minOrderSize', v)} type="number" />
              <FormInput label={`Max Price (${quoteCurrency})`} value={config.maxBuyPrice} onChange={(v) => handleChange('maxBuyPrice', v)} type="number" />
            </div>
            {/* Holdback vs Markup validation warning */}
            {(() => {
              const holdback = config.holdbackPercent || 0;
              const markup = config.sellMarkupPercent || 1;
              const cashReturn = (1 - holdback / 100) * (1 + markup / 100) * 100 - 100;
              const maxHoldbackForCashBreakeven = (markup / (1 + markup / 100)).toFixed(2);

              if (holdback > markup && holdback > 0) {
                return (
                  <div className="mb-4 p-2 bg-amber-900/30 border border-amber-600/50 rounded-sm text-xs">
                    <div className="text-amber-400 font-medium mb-1">⚠️ Holdback exceeds Markup</div>
                    <div className="text-gray-300">
                      Each cycle returns{' '}
                      <span className="text-red-400 font-medium">{cashReturn.toFixed(2)}% cash</span>
                      {' '}but gains{' '}
                      <span className="text-green-400 font-medium">+{holdback}% {baseCurrency}</span>.
                      <div className="mt-1 text-gray-400">
                        For cash-neutral cycles at {markup}% markup, set holdback ≤ {maxHoldbackForCashBreakeven}%.
                      </div>
                    </div>
                  </div>
                );
              }
              return null;
            })()}

            {/* Consolidation - inline row (hidden for Fibonacci which handles its own consolidation) */}
            {!isFibonacci && (
              <div className="border-t border-gray-700 pt-3 mb-4">
                <div className="flex items-center gap-4">
                  <span className="text-xs text-gray-400 whitespace-nowrap">Auto-Consolidate:</span>
                  <FormInput label="When orders >" type="number" density="standard"
                    className="grid grid-cols-[auto_4rem] items-center gap-2"
                    value={config.consolidateAfterOrders || 0}
                    onChange={value => handleChange('consolidateAfterOrders', Math.trunc(value))} />
                  <FormSelect label="or on schedule:" className="grid grid-cols-[auto_1fr] items-center gap-2"
                    value={config.consolidateInterval || 'never'} options={CONSOLIDATE_INTERVAL_OPTIONS}
                    onChange={value => handleChange('consolidateInterval', value)} />
                  <span className="text-xs text-gray-400 ml-auto">
                    Active: <span className="text-white">{getConsolidationStatus()}</span>
                  </span>
                </div>
              </div>
            )}

            {/* Calculated Values - compact */}
            <div className="border-t border-gray-700 pt-3 mb-4">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                {!isFibonacci && (
                  <div>
                    <span className="text-gray-400">Buy per {intervalLabel}:</span>
                    <span className="ml-1 text-white">{formatUsd(intervalAmount, { grouping: false })}</span>
                  </div>
                )}
                {isFibonacci && (
                  <div>
                    <span className="text-gray-400">Strategy:</span>
                    <span className="ml-1 text-yellow-400">Fibonacci</span>
                  </div>
                )}
                <div>
                  <span className="text-gray-400">Return/Cycle:</span>
                  <span className={`ml-1 ${isCashLoss ? 'text-red-400' : 'text-green-400'}`}>
                    {isCashLoss ? '' : '+'}{cashReturnPercent.toFixed(2)}%
                  </span>
                </div>
                <div>
                  <span className="text-gray-400">Holdback:</span>
                  <span className="ml-1 text-white">{config.holdbackPercent}%</span>
                </div>
                <div>
                  <span className="text-gray-400">Sell Multiplier:</span>
                  <span className="ml-1 text-white">{(1 + config.sellMarkupPercent / 100).toFixed(2)}x</span>
                </div>
              </div>
            </div>
          </fieldset>
        )}

        {/* Regime Engine Settings - 2-column card grid */}
        {isRegime && (
          <fieldset disabled={locked} className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <VolatilityClockCard config={config} regimeConfig={regimeConfig} defaults={regimeDefaults} quoteCurrency={quoteCurrency} handleChange={handleChange} handleRegimeChange={handleRegimeChange} productIdLocked={Boolean(initialConfig?.productId)} />
            <RegimeScalingCard regimeConfig={regimeConfig} defaults={regimeDefaults} handleRegimeChange={handleRegimeChange} />
            <EntryModeLadderCard regimeConfig={regimeConfig} defaults={regimeDefaults} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} />
            <TakeProfitCard regimeConfig={regimeConfig} defaults={regimeDefaults} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} />
            <RegimeDetectionCard regimeConfig={regimeConfig} defaults={regimeDefaults} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
            <CelestialHierarchyCard regimeConfig={regimeConfig} defaults={regimeDefaults} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} />
            <MacroRegimeCard regimeConfig={regimeConfig} defaults={regimeDefaults} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
            <TpAutoManagementCard regimeConfig={regimeConfig} defaults={regimeDefaults} handleRegimeChange={handleRegimeChange} />
            <SizeAutoManagementCard regimeConfig={regimeConfig} defaults={regimeDefaults} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} />
            <RiskCapsCard regimeConfig={regimeConfig} defaults={regimeDefaults} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} />
            <OrderExecutionCard regimeConfig={regimeConfig} defaults={regimeDefaults} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
            <SafetyTailEventsCard regimeConfig={regimeConfig} defaults={regimeDefaults} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
            <SystemHealthCard regimeConfig={regimeConfig} defaults={regimeDefaults} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
          </fieldset>
        )}
      </Card>

      {isRegime && (
        <section aria-label="Global presets" className="mt-6 bg-gray-800 rounded-lg p-4">
          {presetsError && !editingPresets && (
            <RetryBanner variant="inline" tone="warning" message={presetsError} onRetry={() => loadPresets()} size="xs" />
          )}
          {editingPresets && (
            <SectionCard title="Global Aggressiveness Presets">
              <div className="text-xs text-gray-400 mb-3">
                These presets are shared across all regime funds. Save Presets updates them separately from this fund.
              </div>
              <fieldset disabled={savingPresets} className="contents">
                <div className="space-y-2">
                  {[
                    { id: 'conservative', label: 'Conservative', color: 'text-green-400' },
                    { id: 'moderate', label: 'Moderate', color: 'text-blue-400' },
                    { id: 'aggressive', label: 'Aggressive', color: 'text-yellow-400' },
                    { id: 'maximum', label: 'Maximum', color: 'text-red-400' },
                  ].map(({ id, label, color }) => {
                    const isExpanded = expandedPresets.has(id)
                    const params = editingPresets[id] || {}
                    return (
                      <div key={id} className="bg-gray-800/60 rounded-lg overflow-hidden">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          onClick={() => togglePresetExpanded(id)}
                          className="min-h-10 w-full flex items-center justify-between px-3 py-2 hover:bg-gray-700/50 transition-colors"
                        >
                          <span className={`text-sm font-medium ${color}`}>{label}</span>
                          {/* eslint-disable-next-line no-restricted-syntax -- decorative disclosure chevron */}
                          <span className="text-gray-500 text-xs">{isExpanded ? '▼' : '▶'}</span>
                        </button>
                        {isExpanded && (
                          <div className="px-3 pb-3">
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                              {PRESET_FIELDS.map(field => (
                                <RegimeField key={field.key} field={field} preset value={params[field.key]}
                                  onChange={value => handlePresetParamChange(id, field.key, value)} />
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
                <SaveBar className="mt-3" dirty={presetsDirty} saving={savingPresets} showDiscard={presetsDirty}
                  onSave={submitPresets} onDiscard={resetPresets} saveLabel="Save Presets" variant="purple" size="compact" />
              </fieldset>
            </SectionCard>
          )}
        </section>
      )}

      {/* Warning - more compact */}
      <p className="mt-3 text-xs text-gray-400">
        {isRegime
          ? 'Saved settings are applied to the running engine immediately. A Dry Run change takes effect after the engine restarts.'
          : 'Changes take effect on the next run. The bot will not make additional trades this interval if it has already run.'}
      </p>
    </div>
  )
}

export default ConfigEditor
