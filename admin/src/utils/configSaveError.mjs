import { REGIME_FIELDS } from '../../../shared/regime-fields.mjs'
import { readActionFailureReason } from './actionFailure.mjs'

// UI labels only: server validation messages remain stable for API clients.
export const CONFIG_FIELD_LABELS = {
  ...Object.fromEntries(REGIME_FIELDS.map(field => [field.key, field.errorLabel ?? field.label])),
  productId: 'Product ID',
  enabled: 'Enabled',
  intervalsToSpread: 'Intervals',
  intervalType: 'Interval',
  sellMarkupPercent: 'Markup %',
  holdbackPercent: 'Holdback %',
  dryRun: 'Dry Run',
  totalAllocation: 'Allocation',
  minOrderSize: 'Min Order',
  maxBuyPrice: 'Max Price',
  fibBaseAmount: 'Fib Base Amount',
  amount: 'Amount',
  dcaStrategy: 'DCA Strategy',
  consolidateAfterOrders: 'Auto-Consolidate Order Count',
  consolidateInterval: 'Auto-Consolidate Schedule',
}

export function humanizeConfigError(message) {
  if (typeof message !== 'string') return ''
  return message.split('; ').map(part => {
    const preset = part.match(/^(conservative|moderate|aggressive|maximum)\.(.*)$/i)
    const level = preset ? `${preset[1][0].toUpperCase()}${preset[1].slice(1)} — ` : ''
    const detail = preset ? preset[2] : part
    const humanized = detail.replace(/^(?:regime\.)?([A-Za-z][A-Za-z0-9]*)(?=:|\s|$)/, (token, key) => CONFIG_FIELD_LABELS[key] || token)
    // Cross-field constraints name the partner as well as the leading field.
    return level + humanized.replace(/(must (?:be less than|not exceed) )(\w+)$/, (token, prefix, key) => `${prefix}${CONFIG_FIELD_LABELS[key] || key}`)
  }).join('; ')
}

export function describeConfigSaveError(status, body) {
  const data = body && typeof body === 'object' ? body : {}
  const hasValidationErrors = Array.isArray(data.errors) && data.errors.some(error => typeof error === 'string' && error.trim())
  // The regime endpoint identifies editable validation failures with errors[].
  // An HTTP status or error string alone does not establish that changing the
  // draft can fix it. Full-config callers also use error strings, but consume
  // only message; keep the response-shape contract independent of HTTP status.
  const kind = data.persisted === true ? 'notApplied' : hasValidationErrors ? 'rejected' : 'failed'
  const reason = readActionFailureReason(data) ||
    (kind === 'notApplied' ? 'Settings were saved but not applied to the live engine. Restart the engine to apply them.' :
      status ? `Could not save settings (HTTP ${status})` : 'Could not save settings. Check your connection and retry.')
  return { kind, message: humanizeConfigError(reason) }
}
