import { RECOVERY_SOURCE_LABELS } from '../../../../shared/recovery-sources.mjs'

// Marks a body's resting TP as engine-chosen recovery target (and which level)
// or operator-set manual target. Markup bodies and unknown bodies show nothing.
export default function TargetModeBadge({ body }) {
  if (body?.targetMode === 'recovery' && body.recovery) {
    const label = RECOVERY_SOURCE_LABELS[body.recovery.source] ?? body.recovery.source
    return (
      <span className="px-1 py-0.5 rounded-sm text-2xs bg-amber-900/50 text-amber-300" title={`Recovery target: ${label}`}>
        {label}
      </span>
    )
  }
  if (body?.targetMode === 'manual') {
    return <span className="px-1 py-0.5 rounded-sm text-2xs bg-gray-700 text-gray-300" title="Target set by hand">Manual</span>
  }
  return null
}
