import RetryBanner from './ui/RetryBanner'
import Card from './ui/Card'
import LoadingState from './ui/LoadingState'
import WorkspaceTabs from './ui/WorkspaceTabs'
import SafeLink from './ui/SafeLink'
import { SectionCard } from './ui/SectionCard'
import { FormFieldset, FormInput } from './ui/FormControls'
import ClearableFilterInput from './ui/ClearableFilterInput'
import {
  VolatilityClockCard, RegimeScalingCard, EntryModeLadderCard, TakeProfitCard,
  RegimeDetectionCard, CelestialHierarchyCard, MacroRegimeCard, TpAutoManagementCard,
  SizeAutoManagementCard, RiskCapsCard, OrderExecutionCard, SafetyTailEventsCard, SystemHealthCard,
} from './config/RegimeConfigCards'
import RegimeField from './config/RegimeField'
import { saveFundConfig } from '../utils/fundConfigSave.mjs'
import {
  CONFIG_TABS, CONFIG_TAB_IDS, errorFieldMap, firstTabWithError, getConfigTabState, hasUnsavedEdit, searchRegimeFields,
} from '../utils/regimeCardState.mjs'
import { fieldValue } from '../utils/regimeFieldValue.mjs'
import { buildSavePayload } from '../utils/configSavePayload.mjs'
import { buildConfigSaveSummary } from '../utils/configSaveDiff.mjs'
import { useContext, useState, useRef, useMemo } from 'react'
import { RouterContext } from '../lib/routerContext'
import { parseSetupReturn } from '../utils/setupReturn.mjs'
import SetupReturnBanner from './shell/SetupReturnBanner'
import { equalSettings, useDraftConfig } from '../hooks/useDraftConfig'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { useQueryTab } from '../hooks/useQueryTab'
import { useStickyHeight } from '../hooks/useStickyHeight'
import useRealtimeRefresh from '../hooks/useRealtimeRefresh'
import StickySaveBar from './ui/StickySaveBar'
import StatusBadge from './ui/StatusBadge'
import ToggleSwitch from './ui/ToggleSwitch'
import { useNotify } from './useToast'
import Button from './ui/Button'
import AggressivenessControl from './regime/AggressivenessControl'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { AGGRESSIVENESS_LEVEL_META, detectAggressivenessLevel } from './regime/aggressiveness'
import { PRESET_FIELDS, REGIME_FIELDS } from '../../../shared/regime-fields.mjs'
import { formatDurationBound, validateNumericField } from '../utils/formValidation.mjs'
import { computeConfigEditorDiff } from '../utils/settingsDiff.mjs'

const EDITABLE_NUMERIC_REGIME_FIELDS_BY_KEY = new Map(
  REGIME_FIELDS
    .filter(field => field.editable !== false && field.type === 'number')
    .map(field => [field.key, field]),
)

function validateRegimeDraft(draft, baseline, resend) {
  if (!draft) return {}
  const pendingRegime = buildSavePayload(draft, baseline, resend).regime
  if (!pendingRegime) return {}
  const errors = {}
  for (const [key, value] of Object.entries(pendingRegime)) {
    const field = EDITABLE_NUMERIC_REGIME_FIELDS_BY_KEY.get(key)
    if (!field) continue
    const rule = field.input === 'duration'
      ? { ...field, formatValue: formatDurationBound, noun: 'duration' }
      : field
    const error = validateNumericField(value, rule)
    if (error) errors[key] = error
  }
  return errors
}

// The fields whose manual change turns Auto-follow off.
const LEVEL_KEYS = new Set(['aggressiveness', ...PRESET_FIELDS.map(field => field.key)])
const LEVEL_KEY_LIST = [...LEVEL_KEYS]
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

function formatPresetName(regimeConfig, presets) {
  const detected = detectAggressivenessLevel(regimeConfig, presets)
  const raw = detected ?? fieldValue(regimeConfig, 'aggressiveness')
  if (raw === 'custom') return 'Custom'
  return AGGRESSIVENESS_LEVEL_META[raw]?.label ?? raw
}

function searchFieldForDisplay(field) {
  if (field.card === 'macro' && field.errorLabel && field.errorLabel !== field.label) {
    return { ...field, label: field.errorLabel }
  }
  return field
}

function ConfigEditor({ onSave, exchange = 'coinbase', pair, engineRunning = null, engineStarting = false }) {
  const router = useContext(RouterContext)
  const returnContext = parseSetupReturn(router?.location?.search)
  const [hasSaved, setHasSaved] = useState(false)
  const [optimisticDryRun, setOptimisticDryRun] = useState(null)
  const notify = useNotify()
  const [fieldErrors, setFieldErrors] = useState({})
  const [activeTab, setActiveTab] = useQueryTab(CONFIG_TAB_IDS, 'core')
  const [searchQuery, setSearchQuery] = useState('')
  const settingsFilterRef = useRef(null)
  const [showEngineHelp, setShowEngineHelp] = useState(false)
  const actionBarRef = useStickyHeight('--sticky-top-height')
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
  const {
    data: presetsResponse, error: presetsError, loading: presetsLoading, reload: retryPresets,
  } = useOwnedResource('/api/presets/aggressiveness', { errorMessage: 'Presets unavailable' })
  const presets = presetsResponse?.presets ?? null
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

  const config = useMemo(
    () => (draft && { ...draft, dryRun: optimisticDryRun ?? savedConfig?.dryRun }),
    [draft, optimisticDryRun, savedConfig?.dryRun],
  )
  const unappliedPayload = unapplied.current.get(configUrl)
  const clientFieldErrors = useMemo(
    () => (draft ? validateRegimeDraft(draft, baseline, unappliedPayload) : {}),
    [draft, baseline, unappliedPayload],
  )
  const activeFieldErrors = useMemo(
    () => ({ ...fieldErrors, ...clientFieldErrors }),
    [fieldErrors, clientFieldErrors],
  )
  const hasClientErrors = Object.keys(clientFieldErrors).length > 0
  const errorKeys = useMemo(() => Object.keys(activeFieldErrors), [activeFieldErrors])
  const quoteCurrency = getQuoteCurrency(config?.productId)
  const baseCurrency = getBaseCurrency(config?.productId)
  const { diffItems, dirtyCards } = useMemo(
    () => computeConfigEditorDiff({ draft: config, baseline, baseCurrency, quoteCurrency }),
    [config, baseline, baseCurrency, quoteCurrency],
  )

  const trimmedSearch = searchQuery.trim()
  const searchGroups = useMemo(
    () => (trimmedSearch ? searchRegimeFields(trimmedSearch, { baseCurrency, quoteCurrency }) : []),
    [trimmedSearch, baseCurrency, quoteCurrency],
  )
  const productIdMatchesSearch = Boolean(trimmedSearch) && (
    'product id'.includes(trimmedSearch.toLowerCase()) || 'productid'.includes(trimmedSearch.toLowerCase())
  )
  const totalSearchMatches = searchGroups.reduce((sum, group) => sum + group.fields.length, 0) + (productIdMatchesSearch ? 1 : 0)

  const tabItems = useMemo(() => CONFIG_TABS.map(tab => {
    const { unsavedCount, hasUnsaved, errorCount } = getConfigTabState(tab.id, config, baseline, errorKeys)
    let badge = null
    if (errorCount > 0) {
      badge = {
        count: errorCount,
        tone: 'error',
        ariaLabel: `${errorCount} validation ${errorCount === 1 ? 'error' : 'errors'}`,
      }
    } else if (hasUnsaved) {
      badge = {
        count: unsavedCount,
        tone: 'warning',
        ariaLabel: `${unsavedCount} unsaved ${unsavedCount === 1 ? 'edit' : 'edits'}`,
      }
    }
    return { id: tab.id, label: tab.label, badge }
  }), [config, baseline, errorKeys])

  const saveSummary = useMemo(
    () => buildConfigSaveSummary({
      draft,
      baseline,
      unappliedPayload,
      baseCurrency,
      quoteCurrency,
    }),
    [draft, baseline, unappliedPayload, baseCurrency, quoteCurrency],
  )

  // The engine picks its paper or live executor when it starts, so a running
  // fund's Dry Run is fixed until it is stopped (the server refuses it too).
  // The server does not see a fund as running until its start returns, so an
  // in-flight start locks the switch here.
  const dryRunLocked = engineRunning === true || engineStarting
  const dryRunHint = engineStarting
    ? 'Wait for the fund to finish starting before changing Dry Run.'
    : 'Stop the fund to change Dry Run.'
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
        {/* A retry keeps its banner, and so the focus on its button, while the read runs. */}
        {configRetry || (configLoading && <LoadingState as="p" message="Loading configuration..." className="mt-4" />)}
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

  const handleStagePreset = (updates) => {
    setField('regime', prev => ({ ...prev, ...updates }))
    const updatedKeys = Object.keys(updates)
    setFieldErrors(prev => {
      if (!updatedKeys.some(key => prev[key])) return prev
      const next = { ...prev }
      for (const key of updatedKeys) delete next[key]
      return next
    })
  }

  const regimeConfig = config.regime || {}
  const disclosure = { regimeConfig, baseline: baseline?.regime, errorKeys }
  const productIdLocked = Boolean(savedConfig?.productId)
  const autoFollowOn = regimeConfig.aggressivenessAutoFollow === true
  const presetLabel = formatPresetName(regimeConfig, presets)
  const presetStaged = presetLabel !== 'Custom' && hasUnsavedEdit(LEVEL_KEY_LIST, regimeConfig, baseline?.regime)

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
        const nextErrors = errorFieldMap([...(Array.isArray(result.errors) ? result.errors : []), result.error, result.message])
        setFieldErrors(nextErrors)
        const errorTab = firstTabWithError(Object.keys(nextErrors))
        if (errorTab) {
          setSearchQuery('')
          setActiveTab(errorTab)
        }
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
      setHasSaved(true)
      onSave?.()
      return editableFund(confirmed)
    } finally {
      writing.current = false
    }
  }

  const handleSave = () => {
    if (isDirty && !writing.current && !hasClientErrors) return submit()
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
        setHasSaved(true)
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

  return (
    <div>
      <SetupReturnBanner returnContext={returnContext} saved={hasSaved} className="mb-4" />
      {configRetry}
      {/* Sticky utility bar: instant Dry Run toggle and cross-tab setting filter */}
      <div ref={actionBarRef} data-sticky-toolbar="" className="sm:[@media(min-height:480px)]:sticky sm:[@media(min-height:480px)]:top-0 z-10 bg-gray-800 border border-gray-700 rounded-lg px-4 py-3 mb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <ToggleSwitch
              label="Dry Run"
              checked={Boolean(config.dryRun)}
              onChange={handleToggleDryRun}
              disabled={saving || dryRunLocked}
              busy={optimisticDryRun !== null}
              colorOn="bg-yellow-500"
              hint={dryRunLocked ? dryRunHint : undefined}
            />
            <span className="text-xs text-gray-400">Saves immediately</span>
          </div>
          <ClearableFilterInput
            ref={settingsFilterRef}
            type="search"
            aria-label="Filter settings"
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Filter settings..."
            clearLabel="Clear"
            className="w-full sm:w-64"
          />
        </div>
      </div>

      <Card>
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
          <h2 className="text-lg font-semibold">Bot Configuration</h2>
          <span className="text-xs text-gray-400">Staged until saved</span>
        </div>

        {/* Compact Preset selector and Auto-follow bar */}
        <div className="bg-gray-900/50 border border-gray-700 rounded-md px-3.5 py-3 mb-4 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="inline-flex items-center gap-1.5 font-medium text-gray-200">
                Preset: <span className="text-blue-400">{presetLabel}</span>
                {presetStaged && (
                  <StatusBadge tone="dryRun" appearance="soft" size="compact">Staged</StatusBadge>
                )}
              </span>
              <span className="text-gray-400" aria-hidden="true">|</span>
              <span className="text-gray-300">
                Auto-follow: <span className={autoFollowOn ? 'text-blue-400 font-medium' : 'text-gray-400'}>{autoFollowOn ? 'On' : 'Off'}</span>
              </span>
              {autoFollowOn && (
                <>
                  <span className="text-gray-400 hidden sm:inline" aria-hidden="true">|</span>
                  <span className="text-yellow-400">Changing a preset setting turns Auto-follow off.</span>
                </>
              )}
            </div>
            <SafeLink
              to="/presets"
              className="text-blue-400 hover:text-blue-300 font-medium transition-colors"
            >
              Manage presets
            </SafeLink>
          </div>
          <FormFieldset legend="Aggressiveness presets" legendClassName="sr-only" disabled={locked}>
            <AggressivenessControl
              config={regimeConfig}
              baseline={baseline?.regime}
              onStagePreset={handleStagePreset}
              presets={presets}
              presetsLoading={presetsLoading}
              presetsError={presetsError}
              retryPresets={retryPresets}
            />
          </FormFieldset>
        </div>

        {/* Horizontal four-tab bar + collapsed engine help toggle */}
        <WorkspaceTabs
          label="Configuration sections"
          idPrefix="config-tab"
          tabs={tabItems}
          activeTab={activeTab}
          panelsMounted={!trimmedSearch}
          onChange={tabId => {
            if (trimmedSearch) setSearchQuery('')
            setActiveTab(tabId)
          }}
          className="mb-4"
          fadeFrom="from-gray-800 via-gray-800/75"
          trailing={(
            <Button
              variant="quiet"
              size="xs"
              aria-expanded={showEngineHelp}
              aria-controls="engine-overview-help"
              onClick={() => setShowEngineHelp(open => !open)}
            >
              About this engine
            </Button>
          )}
        />

        {/* Collapsed engine overview help panel */}
        {showEngineHelp && (
          <div id="engine-overview-help" className="bg-purple-900/30 border border-purple-700/50 rounded-sm p-3 mb-4 text-xs">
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
        )}

        {/* Settings content: cross-tab search results OR four task-based tab panels */}
        <FormFieldset legend="Regime engine settings" legendClassName="sr-only" disabled={locked}>
          {trimmedSearch ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-400">
                <span role="status">
                  {totalSearchMatches > 0
                    ? `Showing ${totalSearchMatches} matching ${totalSearchMatches === 1 ? 'setting' : 'settings'} across all tabs.`
                    : `No settings match "${trimmedSearch}".`}
                </span>
                <Button
                  variant="link"
                  size="xs"
                  onClick={() => {
                    setSearchQuery('')
                    settingsFilterRef.current?.focus()
                  }}
                >
                  Clear filter
                </Button>
              </div>
              {productIdMatchesSearch && (
                <SectionCard as="h3" title="Core Strategy · Volatility Clock" dirty={dirtyCards.has('volatilityClock')}>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <FormInput
                      label="Product ID"
                      hint={productIdLocked ? 'Fixed for an existing fund; create a new fund to trade another pair.' : 'Trading pair (e.g. BTC-USDC).'}
                      value={config.productId}
                      onChange={v => handleChange('productId', v)}
                      readOnly={productIdLocked}
                    />
                  </div>
                </SectionCard>
              )}
              {searchGroups.map(group => (
                <SectionCard as="h3" key={`${group.tabId}-${group.cardId}`} title={`${group.tabLabel} · ${group.cardTitle}`} dirty={dirtyCards.has(group.cardId)}>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {group.fields.map(field => (
                      <RegimeField
                        key={field.key}
                        field={searchFieldForDisplay(field)}
                        value={fieldValue(regimeConfig, field.key)}
                        onChange={value => handleRegimeChange(field.key, value)}
                        baseCurrency={baseCurrency}
                        quoteCurrency={quoteCurrency}
                        error={activeFieldErrors?.[field.key]}
                      />
                    ))}
                  </div>
                </SectionCard>
              ))}
            </div>
          ) : (
            <>
              <div
                id="config-tab-panel-core"
                role="tabpanel"
                aria-labelledby="config-tab-core"
                hidden={activeTab !== 'core'}
                className="grid grid-cols-1 lg:grid-cols-2 gap-4"
              >
                <VolatilityClockCard config={config} regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleChange={handleChange} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} productIdLocked={productIdLocked} dirty={dirtyCards.has('volatilityClock')} />
                <RegimeScalingCard regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} dirty={dirtyCards.has('regimeScaling')} />
                <EntryModeLadderCard regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} dirty={dirtyCards.has('entryModeLadder')} />
                <TakeProfitCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} dirty={dirtyCards.has('takeProfit')} />
              </div>

              <div
                id="config-tab-panel-automation"
                role="tabpanel"
                aria-labelledby="config-tab-automation"
                hidden={activeTab !== 'automation'}
                className="grid grid-cols-1 lg:grid-cols-2 gap-4"
              >
                <TpAutoManagementCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} dirty={dirtyCards.has('tpAutoManagement')} />
                <SizeAutoManagementCard regimeConfig={regimeConfig} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} dirty={dirtyCards.has('sizeAutoManagement')} />
                <MacroRegimeCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} disclosure={disclosure} />
              </div>

              <div
                id="config-tab-panel-risk"
                role="tabpanel"
                aria-labelledby="config-tab-risk"
                hidden={activeTab !== 'risk'}
                className="grid grid-cols-1 lg:grid-cols-2 gap-4"
              >
                <RiskCapsCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} dirty={dirtyCards.has('riskCaps')} />
                <SafetyTailEventsCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} disclosure={disclosure} />
              </div>

              <div
                id="config-tab-panel-engine"
                role="tabpanel"
                aria-labelledby="config-tab-engine"
                hidden={activeTab !== 'engine'}
                className="grid grid-cols-1 lg:grid-cols-2 gap-4"
              >
                <RegimeDetectionCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} disclosure={disclosure} />
                <CelestialHierarchyCard regimeConfig={regimeConfig} baseCurrency={baseCurrency} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} dirty={dirtyCards.has('celestialHierarchy')} />
                <OrderExecutionCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} disclosure={disclosure} />
                <SystemHealthCard regimeConfig={regimeConfig} handleRegimeChange={handleRegimeChange} fieldErrors={activeFieldErrors} disclosure={disclosure} />
              </div>
            </>
          )}
        </FormFieldset>
      </Card>

      {/* Warning - more compact */}
      <p className="mt-3 text-xs text-gray-400">
        Saved settings are applied to the running engine immediately. Dry Run can be changed while the fund is stopped.
      </p>

      <StickySaveBar
        dirty={isDirty}
        saving={saving}
        disabled={locked}
        saveDisabled={hasClientErrors}
        showDiscard={true}
        onSave={handleSave}
        onDiscard={handleReset}
        saveLabel="Save Configuration"
        statusMessage={saveSummary.statusMessage}
        diffItems={saveSummary.diffItems}
        diffNote={saveSummary.diffNote}
        hint={presetStaged ? `${presetLabel} preset staged` : undefined}
        diffItems={diffItems}
        // Tight below sm so the two buttons share a row and the bar stays under 100px.
        containerClassName="mt-4 max-sm:px-2 max-sm:py-2"
        className="max-sm:gap-1"
        actionsClassName="max-sm:gap-1.5"
      />
    </div>
  )
}

export default ConfigEditor
