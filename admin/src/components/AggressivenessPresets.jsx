import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import PageHeader from './ui/PageHeader'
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
      <PageHeader title="Aggressiveness Presets" backTo="/" backLabel="Back to Funds" />
      <section aria-label="Global presets" className="bg-gray-800 rounded-lg p-4">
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
    </div>
  )
}
