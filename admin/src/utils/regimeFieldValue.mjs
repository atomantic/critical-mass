// Single read path for regime config fields, shared by the Config form and the
// dashboards. The defaults come from shared/regime-fields.mjs, the same table
// the server resolves a fund's config against. A field the fund never saved is
// absent from its stored regime block, so it shows the default. `??` (never
// `||`) so a saved 0 or false is shown as saved, not replaced.
import { REGIME_DEFAULTS } from '../../../shared/regime-fields.mjs'

export function fieldValue(config, key) {
  return config?.[key] ?? REGIME_DEFAULTS[key]
}
