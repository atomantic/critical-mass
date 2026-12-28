import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import PageHeader from './ui/PageHeader'
import Card from './ui/Card'
import CollapsibleSection from './ui/CollapsibleSection'
import { SectionCard } from './ui/SectionCard'
import RegimeField from './config/RegimeField'
import { PRESET_FIELDS } from '../../../shared/regime-fields.mjs'
import { apiPut } from '../utils/apiClient'
import { AGGRESSIVENESS_LEVEL_META } from './regime/aggressiveness'
import { useOwnedResource } from '../hooks/useOwnedResource'
import SaveBar from './ui/SaveBar'
import { humanizeConfigError } from '../utils/configSaveError.mjs'
import { useState } from 'react'
import { useDraftConfig } from '../hooks/useDraftConfig'

// Tailwind needs the full class names, so the shared level colours map here.
const LEVEL_TEXT_CLASS = { green: 'text-green-400', blue: 'text-blue-400', yellow: 'text-yellow-400', red: 'text-red-400' }

export default function AggressivenessPresets() {
  const [expandedPresets, setExpandedPresets] = useState(new Set())
  const { data: presetsData, error: presetsLoadError, loading: presetsLoading, reload: loadPresets, setData: setPresetsData } = useOwnedResource('/api/presets/aggressiveness', {
    errorMessage: 'request failed',
  })
  const presets = presetsData?.presets ?? null
  const presetsError = presetsLoadError ? `Presets unavailable: ${presetsLoadError}` : (presetsData && !presets && !presetsLoading ? 'Presets unavailable' : null)
  const {
    draft: editingPresets, dirty: presetsDirty, saving: savingPresets,
    setField: setPreset, reset: resetPresets, submit: submitPresets,
  } = useDraftConfig({ saved: presets, save: savePresets })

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

  return (
    <div className="space-y-4">
      <PageHeader title="Aggressiveness Presets" />
      <Card as="section" aria-label="Global presets">
        {presetsLoading && !editingPresets && <LoadingState message="Loading presets..." />}
        {presetsError && (
          <RetryBanner variant="inline" tone="warning" message={presetsError} onRetry={loadPresets} size="xs" />
        )}
        {editingPresets && (
          <SectionCard as="h2" title="Global Aggressiveness Presets">
          <div className="text-xs text-gray-400 mb-3">
            These presets are shared across all regime funds.
          </div>
          <fieldset disabled={savingPresets} className="contents">
            <div className="space-y-2">
              {Object.entries(AGGRESSIVENESS_LEVEL_META).map(([id, { label, color: levelColor }]) => {
                const color = LEVEL_TEXT_CLASS[levelColor]
                const isExpanded = expandedPresets.has(id)
                const params = editingPresets[id] || {}
                return (
                  <CollapsibleSection
                    key={id}
                    as="button"
                    open={isExpanded}
                    onToggle={() => togglePresetExpanded(id)}
                    className="bg-gray-800/60 border border-gray-700/80 rounded-lg overflow-hidden"
                    summaryClassName="min-h-10 px-3 py-2 hover:bg-gray-700/50"
                    contentClassName="px-3 pb-3"
                    title={<span className={`text-sm font-medium ${color}`}>{label}</span>}
                  >
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                      {PRESET_FIELDS.map(field => (
                        <RegimeField key={field.key} field={field} preset value={params[field.key]}
                          onChange={value => handlePresetParamChange(id, field.key, value)} />
                      ))}
                    </div>
                  </CollapsibleSection>
                )
              })}
            </div>
          </fieldset>
          {/* Outside the fieldset: a disabled fieldset would drop focus from the busy Save button. */}
          <SaveBar
            className="mt-4 pt-4 border-t border-gray-700 justify-end"
            dirty={presetsDirty}
            saving={savingPresets}
            showDiscard={presetsDirty}
            onSave={submitPresets}
            onDiscard={resetPresets}
            saveLabel="Save Presets"
          />
          </SectionCard>
        )}
      </Card>
    </div>
  )
}
