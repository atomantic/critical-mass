import { REGIME_FIELDS } from '../../../shared/regime-fields.mjs'

// Retired cancel throttling and the retired Ready marker are still present in older fund drafts.
const inactiveKeys = new Set(['cancelRateLimitMs', 'enabled', ...REGIME_FIELDS.filter(field => !field.editable).map(field => field.key)])

// Fields whose value differs from the baseline. Values are plain JSON, so a
// serialized comparison covers nested arrays/objects.
const changedFields = (draft = {}, baseline = {}) => Object.fromEntries(
  Object.entries(draft).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline?.[key]))
)

// A full save sends only what the operator changed since the draft was loaded
// (#1395). The engine writes regime values (maxUsdcDeployed on every take-profit
// credit, optimizer outputs) while a dirty draft stops refreshing; re-sending the
// draft's stale copy would revert them on disk and in the live engine.
// `resend` is a payload the live engine did not apply: its fields go again with
// their draft values, even one the operator has since typed back to the baseline.
export const buildSavePayload = (draft, baseline, resend) => {
  const { regime, ...fund } = draft
  const again = (values, sent = {}) => Object.fromEntries(Object.keys(sent).map(key => [key, values[key]]))
  const { regime: resendRegime, ...resendFund } = resend ?? {}
  const payload = { ...again(fund, resendFund), ...changedFields(fund, baseline) }
  if (regime) {
    const editableRegime = { ...again(regime, resendRegime), ...changedFields(regime, baseline?.regime) }
    for (const key of inactiveKeys) delete editableRegime[key]
    if (Object.keys(editableRegime).length) payload.regime = editableRegime
  }
  return payload
}
