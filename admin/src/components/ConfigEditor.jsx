import RetryBanner from './ui/RetryBanner'
import Card from './ui/Card'
import LoadingState from './ui/LoadingState'
import { SectionCard } from './ui/SectionCard'
import RegimeField from './config/RegimeField'
import { PRESET_FIELDS } from '../../../shared/regime-fields.mjs'
import { VolatilityClockCard, RegimeScalingCard, EntryModeLadderCard, TakeProfitCard, RegimeDetectionCard, CelestialHierarchyCard, MacroRegimeCard, TpAutoManagementCard, SizeAutoManagementCard, RiskCapsCard, OrderExecutionCard, SafetyTailEventsCard, SystemHealthCard } from './config/RegimeConfigCards'
import { humanizeConfigError } from '../utils/configSaveError.mjs'
import { apiPut } from '../utils/apiClient'
import { AGGRESSIVENESS_LEVEL_META } from './regime/aggressiveness'
import { saveFundConfig } from '../utils/fundConfigSave.mjs'
import { errorFieldKeys } from '../utils/regimeCardState.mjs'
import { buildSavePayload } from '../utils/configSavePayload.mjs'
import { useState, useLayoutEffect, useRef } from 'react'
import { useDraftConfig } from '../hooks/useDraftConfig'
import { useOwnedResource } from '../hooks/useOwnedResource'
import SaveBar from './ui/SaveBar'
import ToggleSwitch from './ui/ToggleSwitch'
import { useNotify } from './useToast'
import Button from './ui/Button'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'

// Tailwind needs the full class names, so the shared level colours map here.
const LEVEL_TEXT_CLASS = { green: 'text-green-400', blue: 'text-blue-400', yellow: 'text-yellow-400', red: 'text-red-400' }

function editableFund(config) {
  if (!config) return config
  // A stored fund-level enabled (it only governed Simple DCA) has no control
  // and is never saved; Dry Run saves through its own instant toggle.
  const { enabled, dryRun, regime, ...fund } = config
  // A stored regime.enabled (retired, #2639) is not editable and never saved.
  const { enabled: retiredRegimeEnabled, ...editableRegime } = regime ?? {}
  return { ...fund, regime: regime && editableRegime }
}

const instantSettings = config => ({
  dryRun: config?.dryRun,
})

function ConfigEditor({ config: initialConfig, onSave, exchange = 'coinbase', pair, engineRunning = null, loadError, onRetry }) {
  const [savedConfig, setSavedConfig] = useState(initialConfig)
  const [savedToggles, setSavedToggles] = useState(() => instantSettings(initialConfig))
  const [optimisticToggle, setOptimisticToggle] = useState(null)
  const [toggleBusy, setToggleBusy] = useState(false)
  const notify = useNotify()
  const [errorKeys, setErrorKeys] = useState([])
  const [expandedPresets, setExpandedPresets] = useState(new Set())
  // Fund saves and immediate toggles share a synchronous transport gate. An
  // older background poll cannot replace a write's acknowledged values.
  const pendingWrite = useRef(0)
  const notAppliedSave = useRef(false)
  // Losing the authoritative config closes this draft until a retry succeeds.
  const scope = JSON.stringify([exchange, pair, Boolean(initialConfig)])
  const latestScope = useRef({ scope })
  const pairQuery = pair ? `?pair=${encodeURIComponent(pair)}` : ''

  const { draft, baseline, dirty: isDirty, saving, setField, reset, submit, getDraftState } = useDraftConfig({
    saved: editableFund(latestScope.current.scope === scope ? savedConfig : initialConfig),
    save: saveFund,
    scope,
    feedback(type, message) {
      // A saved-but-not-applied result already raised its own warning.
      if (type === 'success' && notAppliedSave.current) notAppliedSave.current = false
      else notify(type, message)
    },
  })
  const { data: presetsData, error: presetsLoadError, loading: presetsLoading, reload: loadPresets, setData: setPresetsData } = useOwnedResource('/api/presets/aggressiveness', {
    errorMessage: 'request failed',
  })
  const presets = presetsData?.presets ?? null
  const presetsError = presetsLoadError ? `Presets unavailable: ${presetsLoadError}` : (presetsData && !presets && !presetsLoading ? 'Presets unavailable' : null)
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

  const config = draft && {
    ...draft,
    dryRun: optimisticToggle?.key === 'dryRun' ? optimisticToggle.value : savedToggles.dryRun,
  }

  // The engine picks its paper or live executor when it starts, so a running
  // fund's Dry Run is fixed until it is stopped (the server refuses it too).
  const dryRunLocked = engineRunning === true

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
    setPresetsData(previous => ({ ...previous, presets: confirmed }))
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
  const disclosure = { regimeConfig, baseline: baseline?.regime, errorKeys }

  async function saveFund(draft, baseline) {
    const savePayload = buildSavePayload(draft, baseline)
    if (!Object.keys(savePayload).length) return draft
    const owner = latestScope.current
    pendingWrite.current += 1
    setErrorKeys([])
    try {
      const { kind, message, config: savedFund, data } = await saveFundConfig(exchange, pairQuery, savePayload)
      if (owner !== latestScope.current) return draft
      const result = data || {}
      const confirmed = savedFund ?? config
      if (kind === 'notApplied') {
        notAppliedSave.current = true
        notify('warning', 'Configuration saved, but the live engine is still using the previous settings. Restart the engine to apply it.')
      } else if (kind !== 'applied') {
        setErrorKeys(errorFieldKeys([...(Array.isArray(result.errors) ? result.errors : []), result.error, result.message]))
        throw new Error(message)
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

  // Instant toggles save immediately and acknowledge only the setting they own.
  // Keeping them outside the draft preserves any unrelated pending edits.
  const persistToggle = async (label, doFetch, optimistic, adoptToggle) => {
    const owner = latestScope.current
    pendingWrite.current += 1
    setToggleBusy(true)
    setOptimisticToggle(optimistic)
    try {
      const { kind, message, config: saved } = await doFetch()
      if (owner !== latestScope.current) return
      if (kind === 'applied') {
        setSavedToggles(previous => adoptToggle(previous, saved))
        notify('success', `${label} saved`)
        onSave?.()
      } else if (kind === 'notApplied') {
        setSavedToggles(previous => adoptToggle(previous, saved))
        notify('warning', `${label} saved, but the live engine is still using the previous setting. Restart the engine to apply it.`)
        onSave?.()
      } else {
        notify('error', message)
      }
    } finally {
      setOptimisticToggle(null)
      pendingWrite.current -= 1
      setToggleBusy(false)
    }
  }

  const handleToggleDryRun = () => {
    if (pendingWrite.current > 0 || dryRunLocked) return // a write is in flight, or the fund is running
    const next = !config.dryRun
    persistToggle(
      'Dry Run',
      () => saveFundConfig(exchange, pairQuery, { dryRun: next }),
      { key: 'dryRun', value: next },
      (prev, saved) => ({ ...prev, dryRun: saved?.dryRun ?? next }),
    )
  }

  // Render-state mirror of pendingWrite: true while a save or toggle is in
  // flight. Drives the disabled state of every fund-config control (inputs,
  // selects, the Dry Run toggle, Save, Reset) so the two write paths can't be
  // interleaved from the UI, while global preset editing
  // (savingPresets/presetsDirty) stays on its own, independent gate.
  const locked = saving || toggleBusy

  const quoteCurrency = getQuoteCurrency(config.productId)
  const baseCurrency = getBaseCurrency(config.productId)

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
        <fieldset disabled={locked} className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <VolatilityClockCard config={config} regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleChange={handleChange} handleRegimeChange={handleRegimeChange} productIdLocked={Boolean(initialConfig?.productId)} />
          <RegimeScalingCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} />
          <EntryModeLadderCard regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} />
          <TakeProfitCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} />
          <RegimeDetectionCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
          <CelestialHierarchyCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} />
          <MacroRegimeCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
          <TpAutoManagementCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} />
          <SizeAutoManagementCard regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} />
          <RiskCapsCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} />
          <OrderExecutionCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
          <SafetyTailEventsCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
          <SystemHealthCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} disclosure={disclosure} />
        </fieldset>
      </Card>

      <section aria-label="Global presets" className="mt-6 bg-gray-800 rounded-lg p-4">
        {presetsError && !editingPresets && (
          <RetryBanner variant="inline" tone="warning" message={presetsError} onRetry={loadPresets} size="xs" />
        )}
        {editingPresets && (
          <SectionCard title="Global Aggressiveness Presets">
            <div className="text-xs text-gray-400 mb-3">
              These presets are shared across all regime funds. Save Presets updates them separately from this fund.
            </div>
            <fieldset disabled={savingPresets} className="contents">
              <div className="space-y-2">
                {Object.entries(AGGRESSIVENESS_LEVEL_META).map(([id, { label, color: levelColor }]) => {
                  const color = LEVEL_TEXT_CLASS[levelColor]
                  const isExpanded = expandedPresets.has(id)
                  const params = editingPresets[id] || {}
                  return (
                    <div key={id} className="bg-gray-800/60 rounded-lg overflow-hidden">
                      {/* eslint-disable-next-line no-restricted-syntax -- preset disclosure toggle */}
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

      {/* Warning - more compact */}
      <p className="mt-3 text-xs text-gray-400">
        Saved settings are applied to the running engine immediately. Dry Run can be changed while the fund is stopped.
      </p>
    </div>
  )
}

export default ConfigEditor
