import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import SettingsPageLayout from './ui/SettingsPageLayout'
import Card from './ui/Card'
import Button from './ui/Button'
import { DurationInput, FormInput } from './ui/FormControls'
import ScrollableTableRegion from './ui/ScrollableTableRegion'
import WorkspaceTabs from './ui/WorkspaceTabs'
import { PRESET_FIELDS } from '../../../shared/regime-fields.mjs'
import { apiPut } from '../utils/apiClient'
import { AGGRESSIVENESS_LEVEL_META } from './regime/aggressiveness'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { humanizeConfigError } from '../utils/configSaveError.mjs'
import { useDraftConfig } from '../hooks/useDraftConfig'
import { formatRegimeFieldHint } from '../utils/regimeFieldHint.mjs'
import { plural } from '../utils/plural.mjs'
import {
  buildPresetPatch,
  buildSaveBarSummary,
  computePresetDiffs,
  computeTierFleetImpact,
  formatFundChipName,
  formatPresetValue,
  validatePresetField,
  validatePresetMatrix,
} from '../utils/presetMatrix.mjs'
import { Link } from '../lib/router'
import { RouterContext } from '../lib/routerContext'

const TIER_ENTRIES = Object.entries(AGGRESSIVENESS_LEVEL_META)
const TIER_IDS = TIER_ENTRIES.map(([id]) => id)
const NARROW_VIEWPORT_QUERY = '(max-width: 1023px)'
const DEFAULT_VISIBLE_CHIPS = 2
const TAB_ID_PREFIX = 'preset-tier-tab'

// Tailwind needs the full class names, so the shared level colours map here.
const TIER_STYLES = {
  green: {
    text: 'text-emerald-400',
    chip: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/20',
  },
  blue: {
    text: 'text-blue-400',
    chip: 'bg-blue-500/10 text-blue-300 border-blue-500/30 hover:bg-blue-500/20',
  },
  yellow: {
    text: 'text-amber-400',
    chip: 'bg-amber-500/10 text-amber-300 border-amber-500/30 hover:bg-amber-500/20',
  },
  red: {
    text: 'text-rose-400',
    chip: 'bg-rose-500/10 text-rose-300 border-rose-500/30 hover:bg-rose-500/20',
  },
}

function useIsNarrowViewport() {
  const [narrow, setNarrow] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(NARROW_VIEWPORT_QUERY).matches
      : false
  ))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const mql = window.matchMedia(NARROW_VIEWPORT_QUERY)
    const onChange = () => setNarrow(mql.matches)
    onChange()
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
  }, [])

  return narrow
}

function FundConfigChip({ fund, duplicatePairs, chipClass }) {
  const hasRouter = Boolean(useContext(RouterContext))
  const exchange = fund.exchange || fund.name || ''
  const pair = fund.pair || ''
  const to = `/${encodeURIComponent(exchange)}/${encodeURIComponent(pair)}/config`
  const name = formatFundChipName(fund, duplicatePairs)
  const statusTag = fund.aggressivenessAutoFollow === true
    ? (fund.aggressivenessAutoFollowEligible !== true
      ? 'Auto-follow, inactive'
      : fund.regimeRunning ? 'Auto-follow, eligible' : 'Auto-follow, stopped')
    : fund.regimeRunning
      ? (fund.dryRun ? 'Manual, paper' : 'Manual')
      : 'Manual, stopped'
  const label = `${name} (${statusTag})`
  const className = `inline-flex items-center px-2 py-0.5 rounded-sm text-xs font-medium border transition-colors ${chipClass}`

  if (hasRouter) {
    return (
      <Link to={to} title={`Configure ${exchange}/${pair}`} className={className}>
        {label}
      </Link>
    )
  }
  return (
    <a href={to} title={`Configure ${exchange}/${pair}`} className={className}>
      {label}
    </a>
  )
}

function TierFleetHeader({
  tierId,
  label,
  levelColor,
  impact,
  fundsState,
  duplicatePairs,
  isTierDirty,
  saving,
  expandedChips,
  onToggleChips,
  onResetTier,
}) {
  const styles = TIER_STYLES[levelColor] || TIER_STYLES.blue
  const matched = impact?.matched || []
  const hiddenCount = Math.max(0, matched.length - DEFAULT_VISIBLE_CHIPS)
  const visibleFunds = expandedChips ? matched : matched.slice(0, DEFAULT_VISIBLE_CHIPS)

  let summaryText = null
  if (fundsState === 'ready') {
    if (impact.matchedCount === 0) {
      summaryText = '0 funds'
    } else {
      const parts = []
      if (impact.affectedCount > 0) parts.push(`${impact.affectedCount} auto-follow eligible`)
      if (impact.stoppedAutoFollowCount > 0) parts.push(`${impact.stoppedAutoFollowCount} stopped auto-follow`)
      if (impact.inactiveAutoFollowCount > 0) parts.push(`${impact.inactiveAutoFollowCount} inactive auto-follow`)
      if (impact.manualCount > 0) parts.push(`${impact.manualCount} manual`)
      summaryText = parts.join(' · ')
    }
  } else if (fundsState === 'loading') {
    summaryText = 'Loading fund usage…'
  } else if (fundsState === 'error') {
    summaryText = 'Fund usage unavailable'
  }

  return (
    <div className="space-y-1.5" data-tier-header={tierId}>
      <div className="flex items-center justify-between gap-2">
        <span className={`text-sm font-semibold ${styles.text}`}>{label}</span>
        {isTierDirty && (
          <Button
            variant="quiet"
            size="inline"
            disabled={saving}
            onClick={() => onResetTier(tierId)}
            aria-label={`Reset ${label} tier`}
            className="text-xs underline underline-offset-2 text-gray-300 hover:text-amber-300"
          >
            Reset tier
          </Button>
        )}
      </div>
      {summaryText && (
        <div className="text-xs font-normal text-gray-400">{summaryText}</div>
      )}
      {fundsState === 'ready' && matched.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {visibleFunds.map(fund => (
            <FundConfigChip
              key={`${fund.exchange || fund.name}:${fund.pair}`}
              fund={fund}
              duplicatePairs={duplicatePairs}
              chipClass={styles.chip}
            />
          ))}
          {hiddenCount > 0 && (
            <Button
              variant="quiet"
              size="inline"
              aria-expanded={expandedChips}
              onClick={() => onToggleChips(tierId)}
              className="text-xs text-gray-300 hover:text-white underline underline-offset-2"
            >
              {expandedChips ? 'Show less' : `+${hiddenCount} more`}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function PresetMatrixCell({
  tierId,
  tierLabel,
  field,
  hint,
  error,
  ariaDescribedBy,
  value,
  baselineValue,
  onChange,
  showVisibleLabel = false,
}) {
  const isModified = !Object.is(baselineValue, value)
  const clientError = error !== undefined ? error : validatePresetField(field, value)
  const inputLabel = showVisibleLabel ? field.label : `${tierLabel} ${field.label}`
  const labelClassName = showVisibleLabel ? '' : 'sr-only'
  const cellHint = showVisibleLabel ? hint : undefined

  return (
    <div data-preset-cell={`${tierId}.${field.key}`} data-modified={isModified ? 'true' : undefined}>
      {field.input === 'duration' ? (
        <DurationInput
          name={`${tierId}.${field.key}`}
          label={inputLabel}
          labelClassName={labelClassName}
          selectClassName={showVisibleLabel ? '' : 'w-[68px]'}
          hint={cellHint}
          aria-describedby={ariaDescribedBy}
          value={value}
          error={clientError}
          modified={isModified}
          onChange={onChange}
        />
      ) : (
        <FormInput
          name={`${tierId}.${field.key}`}
          type="number"
          label={inputLabel}
          labelClassName={labelClassName}
          hint={cellHint}
          aria-describedby={ariaDescribedBy}
          value={value}
          error={clientError}
          modified={isModified}
          onChange={onChange}
        />
      )}
      {isModified && (
        <div className="text-xs text-amber-300 mt-1" data-preset-baseline="">
          was {formatPresetValue(field, baselineValue)}
        </div>
      )}
    </div>
  )
}

export default function AggressivenessPresets({
  funds,
  fundsLoaded,
  fundsError,
  refreshFunds,
} = {}) {
  const isNarrow = useIsNarrowViewport()
  const [activeTier, setActiveTier] = useState(TIER_IDS[0])
  const [expandedChipTiers, setExpandedChipTiers] = useState(() => new Set())
  const [resetRevisions, setResetRevisions] = useState(() => ({}))
  const matrixRef = useRef(null)
  const focusTierRef = useRef(null)

  const {
    data: presetsData,
    error: presetsLoadError,
    loading: presetsLoading,
    reload: loadPresets,
    setData: setPresetsData,
  } = useOwnedResource('/api/presets/aggressiveness', {
    errorMessage: 'request failed',
  })

  const presets = presetsData?.presets ?? null
  const presetsError = presetsLoadError
    ? `Presets unavailable: ${presetsLoadError}`
    : (presetsData && !presets && !presetsLoading ? 'Presets unavailable' : null)

  const {
    draft: editingPresets,
    baseline: baselinePresets,
    dirty: presetsDirty,
    saving: savingPresets,
    setField: setPreset,
    reset: resetPresets,
    submit: submitPresets,
  } = useDraftConfig({ saved: presets, save: savePresets })

  async function savePresets(draft, baseline) {
    const patch = buildPresetPatch(baseline, draft)
    const result = await apiPut('/api/presets/aggressiveness', patch, { allowEmpty: true })
    if (!result.ok) throw new Error(humanizeConfigError(result.error) || 'Failed to save')
    const confirmed = result.data?.presets ?? draft
    setPresetsData(previous => ({ ...previous, presets: confirmed }))
    refreshFunds?.()
    return confirmed
  }

  const handlePresetParamChange = (level, key, value) => {
    setPreset(level, prev => ({ ...prev, [key]: value }))
  }

  const handleResetTier = (level) => {
    if (!baselinePresets?.[level]) return
    setPreset(level, { ...baselinePresets[level] })
    focusTierRef.current = level
    setResetRevisions(prev => ({ ...prev, [level]: (prev[level] || 0) + 1 }))
  }

  // Reset unmounts its own button and remounts the tier's inputs, so focus the
  // new first input once it exists.
  useEffect(() => {
    const tier = focusTierRef.current
    if (!tier) return
    focusTierRef.current = null
    matrixRef.current?.querySelector(`[data-preset-cell="${tier}.${PRESET_FIELDS[0].key}"] input`)?.focus()
  }, [resetRevisions])

  const handleDiscardAll = () => {
    resetPresets()
    setResetRevisions(prev => Object.fromEntries(TIER_IDS.map(id => [id, (prev[id] || 0) + 1])))
  }

  const toggleTierChips = (level) => {
    setExpandedChipTiers(prev => {
      const next = new Set(prev)
      if (next.has(level)) next.delete(level)
      else next.add(level)
      return next
    })
  }

  const fundsState = fundsError
    ? 'error'
    : fundsLoaded === false
      ? 'loading'
      : Array.isArray(funds)
        ? 'ready'
        : 'unavailable'

  const duplicatePairs = useMemo(() => {
    const counts = new Map()
    for (const fund of Array.isArray(funds) ? funds : []) {
      if (!fund?.pair) continue
      counts.set(fund.pair, (counts.get(fund.pair) || 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([pair]) => pair))
  }, [funds])

  const impactByTier = useMemo(
    () => computeTierFleetImpact(funds, TIER_IDS),
    [funds],
  )

  const { diffs, diffsByTier, changedTiers } = useMemo(
    () => computePresetDiffs(baselinePresets, editingPresets, PRESET_FIELDS, AGGRESSIVENESS_LEVEL_META),
    [baselinePresets, editingPresets],
  )

  const presetFieldHints = useMemo(
    () => Object.fromEntries(PRESET_FIELDS.map(field => [field.key, formatRegimeFieldHint(field)])),
    [],
  )

  const validation = useMemo(
    () => validatePresetMatrix(editingPresets, PRESET_FIELDS, TIER_IDS),
    [editingPresets],
  )

  const saveBarSummary = useMemo(
    () => buildSaveBarSummary({
      diffs,
      changedTiers,
      impactByTier,
      levelMeta: AGGRESSIVENESS_LEVEL_META,
      fundsAvailable: fundsState === 'ready',
      duplicatePairs,
    }),
    [diffs, changedTiers, impactByTier, fundsState, duplicatePairs],
  )

  // String keys keep the tab list stable while the operator types.
  const changedTierKey = changedTiers.join(',')
  const errorTierKey = TIER_IDS.map(id => `${id}:${validation.errorCountByTier[id] || 0}`).join(',')
  const tierTabs = useMemo(() => {
    const changed = new Set(changedTierKey ? changedTierKey.split(',') : [])
    const errorCounts = Object.fromEntries(
      errorTierKey.split(',').map(entry => {
        const [id, count] = entry.split(':')
        return [id, Number(count)]
      }),
    )
    return TIER_ENTRIES.map(([id, { label }]) => {
      const errorCount = errorCounts[id] || 0
      let badge
      if (errorCount > 0) {
        badge = {
          count: errorCount,
          tone: 'error',
          ariaLabel: `${errorCount} validation ${errorCount === 1 ? 'error' : 'errors'}`,
        }
      } else if (changed.has(id)) {
        badge = { label: 'Unsaved', tone: 'warning' }
      }
      return { id, label, badge }
    })
  }, [changedTierKey, errorTierKey])

  const activeTierMeta = AGGRESSIVENESS_LEVEL_META[activeTier] || AGGRESSIVENESS_LEVEL_META[TIER_IDS[0]]

  return (
    <SettingsPageLayout
      title="Aggressiveness Presets"
      saveBar={editingPresets ? {
        dirty: presetsDirty,
        saving: savingPresets,
        saveDisabled: validation.hasErrors,
        showDiscard: true,
        onSave: submitPresets,
        onDiscard: handleDiscardAll,
        saveLabel: 'Save Presets',
        statusMessage: saveBarSummary.statusMessage,
        hint: validation.hasErrors
          ? `Fix ${plural(validation.totalErrors, 'validation error')} to save`
          : undefined,
        diffItems: diffs,
        diffNote: saveBarSummary.diffNote,
      } : undefined}
    >
      <Card as="section" aria-label="Global presets">
        {presetsLoading && !editingPresets && <LoadingState message="Loading presets..." />}
        {presetsError && (
          <RetryBanner variant="inline" tone="warning" message={presetsError} onRetry={loadPresets} size="xs" />
        )}
        {editingPresets && (
          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
              <p className="text-xs text-gray-400">
                These presets are shared across all regime funds.
              </p>
              {fundsState === 'loading' && (
                <p className="text-xs text-gray-400" role="status">
                  Loading fund usage… You can edit presets while fleet data loads.
                </p>
              )}
              {fundsState === 'error' && (
                <p className="text-xs text-amber-300" role="status">
                  Fund usage unavailable — you can still edit and save presets.
                </p>
              )}
            </div>

            <fieldset ref={matrixRef} disabled={savingPresets} className="contents">
              {isNarrow ? (
                <div className="space-y-4" data-preset-layout="mobile">
                  <WorkspaceTabs
                    label="Aggressiveness tiers"
                    idPrefix={TAB_ID_PREFIX}
                    tabs={tierTabs}
                    activeTab={activeTier}
                    onChange={setActiveTier}
                  />

                  {/* Every tab keeps a panel for aria-controls; only the active one has content. */}
                  {TIER_IDS.filter(id => id !== activeTier).map(id => (
                    <div
                      key={id}
                      id={`${TAB_ID_PREFIX}-panel-${id}`}
                      role="tabpanel"
                      aria-labelledby={`${TAB_ID_PREFIX}-${id}`}
                      hidden
                    />
                  ))}
                  <div
                    key={activeTier}
                    id={`${TAB_ID_PREFIX}-panel-${activeTier}`}
                    role="tabpanel"
                    aria-labelledby={`${TAB_ID_PREFIX}-${activeTier}`}
                    className="space-y-4 bg-gray-800/50 border border-gray-700/80 rounded-lg p-3.5"
                  >
                    <TierFleetHeader
                      tierId={activeTier}
                      label={activeTierMeta.label}
                      levelColor={activeTierMeta.color}
                      impact={impactByTier[activeTier]}
                      fundsState={fundsState}
                      duplicatePairs={duplicatePairs}
                      isTierDirty={(diffsByTier[activeTier]?.length || 0) > 0}
                      saving={savingPresets}
                      expandedChips={expandedChipTiers.has(activeTier)}
                      onToggleChips={toggleTierChips}
                      onResetTier={handleResetTier}
                    />
                    <div className="space-y-3 pt-2 border-t border-gray-700/80">
                      {PRESET_FIELDS.map(field => (
                        <PresetMatrixCell
                          key={`${field.key}-${resetRevisions[activeTier] || 0}`}
                          tierId={activeTier}
                          tierLabel={activeTierMeta.label}
                          field={field}
                          hint={presetFieldHints[field.key]}
                          error={validation.errorsByTier[activeTier]?.[field.key] ?? null}
                          value={editingPresets[activeTier]?.[field.key]}
                          baselineValue={baselinePresets?.[activeTier]?.[field.key]}
                          onChange={value => handlePresetParamChange(activeTier, field.key, value)}
                          showVisibleLabel={true}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <ScrollableTableRegion
                  overflow="x"
                  aria-label="Global aggressiveness presets"
                  data-preset-layout="desktop"
                >
                  <table className="w-full table-fixed border-collapse text-left">
                    <caption className="sr-only">Global aggressiveness presets</caption>
                    <colgroup>
                      <col className="w-[240px] xl:w-[280px]" />
                      {TIER_ENTRIES.map(([id]) => (
                        <col key={id} />
                      ))}
                    </colgroup>
                    <thead>
                      <tr className="border-b border-gray-700 align-top">
                        <th
                          scope="col"
                          className="py-3 pr-3 text-xs font-semibold uppercase tracking-wider text-gray-400"
                        >
                          Parameter
                        </th>
                        {TIER_ENTRIES.map(([id, { label, color }], idx) => (
                          <th
                            key={id}
                            scope="col"
                            className={`py-3 ${idx === TIER_ENTRIES.length - 1 ? 'pl-2.5 pr-0' : 'px-2.5'} font-normal`}
                          >
                            <TierFleetHeader
                              tierId={id}
                              label={label}
                              levelColor={color}
                              impact={impactByTier[id]}
                              fundsState={fundsState}
                              duplicatePairs={duplicatePairs}
                              isTierDirty={(diffsByTier[id]?.length || 0) > 0}
                              saving={savingPresets}
                              expandedChips={expandedChipTiers.has(id)}
                              onToggleChips={toggleTierChips}
                              onResetTier={handleResetTier}
                            />
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-800 text-sm">
                      {PRESET_FIELDS.map(field => {
                        const fieldHint = presetFieldHints[field.key]
                        const hintId = fieldHint ? `preset-hint-${field.key}` : undefined
                        return (
                          <tr key={field.key} className="hover:bg-gray-800/40 transition-colors">
                            <th
                              scope="row"
                              className="py-3 pr-3 font-medium text-gray-300 align-top text-left leading-snug"
                            >
                              <div>{field.label}</div>
                              {fieldHint && (
                                <p
                                  id={hintId}
                                  className="mt-0.5 text-2xs font-normal text-gray-400 leading-snug"
                                >
                                  {fieldHint}
                                </p>
                              )}
                            </th>
                            {TIER_ENTRIES.map(([id, { label }], idx) => (
                              <td
                                key={id}
                                className={`py-2.5 ${idx === TIER_ENTRIES.length - 1 ? 'pl-2.5 pr-0' : 'px-2.5'} align-top`}
                              >
                                <PresetMatrixCell
                                  key={`${field.key}-${resetRevisions[id] || 0}`}
                                  tierId={id}
                                  tierLabel={label}
                                  field={field}
                                  error={validation.errorsByTier[id]?.[field.key] ?? null}
                                  ariaDescribedBy={hintId}
                                  value={editingPresets[id]?.[field.key]}
                                  baselineValue={baselinePresets?.[id]?.[field.key]}
                                  onChange={value => handlePresetParamChange(id, field.key, value)}
                                />
                              </td>
                            ))}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </ScrollableTableRegion>
              )}
            </fieldset>
          </div>
        )}
      </Card>
    </SettingsPageLayout>
  )
}
