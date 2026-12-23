import RetryBanner from './ui/RetryBanner'
import Card from './ui/Card'
import LoadingState from './ui/LoadingState'
import { VolatilityClockCard, RegimeScalingCard, EntryModeLadderCard, TakeProfitCard, RegimeDetectionCard, CelestialHierarchyCard, MacroRegimeCard, TpAutoManagementCard, SizeAutoManagementCard, RiskCapsCard, OrderExecutionCard, SafetyTailEventsCard, SystemHealthCard } from './config/RegimeConfigCards'
import { saveFundConfig } from '../utils/fundConfigSave.mjs'
import { errorFieldMap } from '../utils/regimeCardState.mjs'
import { buildSavePayload } from '../utils/configSavePayload.mjs'
import { useState, useRef } from 'react'
import { equalSettings, useDraftConfig } from '../hooks/useDraftConfig'
import { useOwnedResource } from '../hooks/useOwnedResource'
import useRealtimeRefresh from '../hooks/useRealtimeRefresh'
import SaveBar from './ui/SaveBar'
import ToggleSwitch from './ui/ToggleSwitch'
import { useNotify } from './useToast'
import Button from './ui/Button'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { PRESET_FIELDS } from '../../../shared/regime-fields.mjs'

// The fields whose manual change turns Auto-follow off.
const LEVEL_KEYS = new Set(['aggressiveness', ...PRESET_FIELDS.map(field => field.key)])
const NOT_APPLIED_WARNING = 'Configuration saved, but the live engine is still using the previous settings. Save again to retry.'

function editableFund(config) {
  if (!config) return config
  // A stored fund-level enabled (it only governed Simple DCA) has no control
  // and is never saved; Dry Run saves through its own instant toggle.
  const { enabled, dryRun, regime, ...fund } = config
  // A stored regime.enabled (retired, #2639) is not editable and never saved.
  const { enabled: retiredRegimeEnabled, ...editableRegime } = regime ?? {}
  return { ...fund, regime: regime && editableRegime }
}

function ConfigEditor({ onSave, exchange = 'coinbase', pair, engineRunning = null }) {
  const [optimisticDryRun, setOptimisticDryRun] = useState(null)
  const notify = useNotify()
  const [fieldErrors, setFieldErrors] = useState({})
  const errorKeys = Object.keys(fieldErrors)
  // Both write paths share a synchronous lock.
  const writing = useRef(false)
  // Per config URL, the payload written to disk that the live engine did not
  // take. While one is held, that draft stays dirty so Save can send it again.
  const unapplied = useRef(new Map())
  const pairQuery = pair ? `?pair=${encodeURIComponent(pair)}` : ''
  const configUrl = `/api/${exchange}/config${pairQuery}`
  const {
    data: savedConfig, error: configError, loading: configLoading,
    reload: loadConfig, setData: setSavedConfig,
  } = useOwnedResource(configUrl, { errorMessage: 'Configuration is unavailable' })
  const loadError = configError || (!configLoading && !savedConfig ? 'Configuration is unavailable' : null)

  const { draft, baseline, dirty: isDirty, saving, setField, reset, adopt, submit, getDraftState } = useDraftConfig({
    saved: editableFund(savedConfig),
    save: saveFund,
    scope: configUrl,
    equals: (a, b) => !unapplied.current.has(configUrl) && equalSettings(a, b),
    // Not applied keeps the draft by throwing, but the values are on disk: warn.
    feedback: (type, message) => notify(message === NOT_APPLIED_WARNING ? 'warning' : type, message),
  })
  const canRefreshConfig = () => !getDraftState().dirty && !writing.current
  const refreshConfig = () => {
    if (canRefreshConfig()) return loadConfig()
  }
  useRealtimeRefresh({
    events: ['regime:changed', 'regime:state', 'trade:event'],
    filter: event => canRefreshConfig() && event?.exchange === exchange && (!event.pair || !pair || event.pair === pair),
    minIntervalMs: 5000,
    onRefresh: refreshConfig,
  })

  const config = draft && { ...draft, dryRun: optimisticDryRun ?? savedConfig?.dryRun }
  // The engine picks its paper or live executor when it starts, so a running
  // fund's Dry Run is fixed until it is stopped (the server refuses it too).
  const dryRunLocked = engineRunning === true
  // Both fund writes lock the fund controls.
  const locked = saving || optimisticDryRun !== null
  const configRetry = loadError && (
    <RetryBanner
      variant="inline"
      className="mt-4"
      message={`Failed to load configuration. ${loadError}`}
      onRetry={loadConfig}
      retryLabel="Retry configuration"
      retrying={configLoading}
      disabled={locked}
      size="inline"
      buttonVariant="link"
    />
  )

  if (!savedConfig || !config) {
    return (
      <Card>
        <h2 className="text-lg font-semibold mb-3">Bot Configuration</h2>
        <Button disabled>Save Configuration</Button>
        {configLoading ? <LoadingState as="p" message="Loading configuration..." className="mt-4" /> : configRetry}
      </Card>
    )
  }

  const handleChange = setField

  const handleRegimeChange = (key, value) => {
    setField('regime', prev => ({ ...prev, [key]: value }))
    setFieldErrors(prev => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const regimeConfig = config.regime || {}
  const disclosure = { regimeConfig, baseline: baseline?.regime, errorKeys }

  async function saveFund(draft, baseline) {
    const savePayload = buildSavePayload(draft, baseline, unapplied.current.get(configUrl))
    if (!Object.keys(savePayload).length) return draft
    writing.current = true
    setFieldErrors({})
    try {
      const { kind, message, config: savedFund, data } = await saveFundConfig(exchange, pairQuery, savePayload)
      const result = data || {}
      const confirmed = savedFund ?? config
      if (kind === 'notApplied') {
        // Leaving the saved baseline alone keeps these fields in the next diff.
        unapplied.current.set(configUrl, savePayload)
        onSave?.()
        throw new Error(NOT_APPLIED_WARNING)
      } else if (kind !== 'applied') {
        setFieldErrors(errorFieldMap([...(Array.isArray(result.errors) ? result.errors : []), result.error, result.message]))
        throw new Error(message)
      }
      unapplied.current.delete(configUrl)
      // The server turns Auto-follow off when a save changes the level or a preset
      // value. Say so after such a save, unless the save itself switched it off.
      if (savedConfig?.regime?.aggressivenessAutoFollow === true && confirmed.regime?.aggressivenessAutoFollow !== true
        && savePayload.regime?.aggressivenessAutoFollow !== false
        && Object.keys(savePayload.regime ?? {}).some(key => LEVEL_KEYS.has(key))) {
        notify('info', 'Auto-follow is now off.')
      }
      setSavedConfig(confirmed)
      onSave?.()
      return editableFund(confirmed)
    } finally {
      writing.current = false
    }
  }

  const handleSave = () => {
    if (isDirty && !writing.current) return submit()
  }

  const handleReset = async () => {
    if (writing.current) return
    setFieldErrors({})
    if (!unapplied.current.has(configUrl)) return reset()
    // Disk already holds the unapplied values, so discard to what a reload
    // returns. A failed reload keeps the draft and its retry payload.
    writing.current = true
    const stored = await loadConfig()
    writing.current = false
    if (!stored) return
    unapplied.current.delete(configUrl)
    adopt(editableFund(stored))
  }

  // Instant toggles save immediately and acknowledge only the setting they own.
  // Keeping them outside the draft preserves any unrelated pending edits.
  const handleToggleDryRun = async () => {
    if (writing.current || dryRunLocked) return
    const next = !config.dryRun
    writing.current = true
    setOptimisticDryRun(next)
    try {
      const { kind, message, config: saved } = await saveFundConfig(exchange, pairQuery, { dryRun: next })
      if (kind === 'applied' || kind === 'notApplied') {
        setSavedConfig(previous => ({ ...previous, dryRun: saved?.dryRun ?? next }))
        onSave?.()
        if (kind === 'applied') notify('success', 'Dry Run saved')
        else notify('warning', 'Dry Run saved, but the live engine is still using the previous setting. Restart the engine to apply it.')
      } else {
        notify('error', message)
      }
    } finally {
      setOptimisticDryRun(null)
      writing.current = false
    }
  }

  const quoteCurrency = getQuoteCurrency(config.productId)
  const baseCurrency = getBaseCurrency(config.productId)

  return (
    <div>
      {configRetry}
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
            <ToggleSwitch
              label="Dry Run"
              checked={Boolean(config.dryRun)}
              onChange={handleToggleDryRun}
              disabled={locked || dryRunLocked}
              colorOn="bg-yellow-500"
              hint={dryRunLocked ? 'Stop the fund to change Dry Run.' : undefined}
            />
          </div>
        </fieldset>

        {/* Strategy Header */}
        <div className="border-b border-gray-700 pb-3 mb-4">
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
        </div>

        {/* Regime Engine Settings - 2-column card grid */}
        {savedConfig.regime?.aggressivenessAutoFollow === true && (
          <p className="mb-3 text-xs text-yellow-400">Changing a preset setting turns Auto-follow off.</p>
        )}
        <fieldset disabled={locked} className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <VolatilityClockCard config={config} regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleChange={handleChange} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} productIdLocked={Boolean(savedConfig?.productId)} />
          <RegimeScalingCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} />
          <EntryModeLadderCard regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} />
          <TakeProfitCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} />
          <RegimeDetectionCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} disclosure={disclosure} />
          <CelestialHierarchyCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} />
          <MacroRegimeCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} disclosure={disclosure} />
          <TpAutoManagementCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} />
          <SizeAutoManagementCard regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} />
          <RiskCapsCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} />
          <OrderExecutionCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} disclosure={disclosure} />
          <SafetyTailEventsCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} disclosure={disclosure} />
          <SystemHealthCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={fieldErrors} disclosure={disclosure} />
        </fieldset>
      </Card>

      {/* Warning - more compact */}
      <p className="mt-3 text-xs text-gray-400">
        Saved settings are applied to the running engine immediately. Dry Run can be changed while the fund is stopped.
      </p>
    </div>
  )
}

export default ConfigEditor
