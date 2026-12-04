import { detectPresetLevel } from '../../../../shared/regime-fields.mjs'

export const AGGRESSIVENESS_LEVEL_META = {
  conservative: { label: 'Conservative', color: 'green' },
  moderate: { label: 'Moderate', color: 'blue' },
  aggressive: { label: 'Aggressive', color: 'yellow' },
  maximum: { label: 'Maximum', color: 'red' },
}
export const buildAggressivenessLevels = (presets) =>
  Object.entries(AGGRESSIVENESS_LEVEL_META).map(([id, meta]) => ({
    id,
    ...meta,
    params: presets[id] || {},
  }))

// Get parameter values for a given level from presets
export const computeAggressivenessParams = (levelId, presets) => {
  return presets[levelId] ? { ...presets[levelId] } : null
}

// Detect the current level from the config's actual parameter values; the
// match is shared with the server (shared/regime-fields.mjs). A customized
// config is 'custom'; null means there is nothing to detect from yet.
export const detectAggressivenessLevel = (config, presets) => {
  if (!config || !presets) return null
  return detectPresetLevel(config, presets) ?? 'custom'
}

// Format interval in human readable form
export const formatInterval = (ms) => {
  if (ms >= 3600000) return `${ms / 3600000}hr`
  if (ms >= 60000) return `${ms / 60000}min`
  return `${ms / 1000}s`
}
