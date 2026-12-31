import { useState } from 'react'
import { REGIME_DEFAULTS } from '../../../../shared/regime-fields.mjs'
import { DISCLOSURE_CARD_FIELDS, countChangedFromDefault, hasUnsavedEdit, readStoredOpen, writeStoredOpen } from '../../utils/regimeCardState.mjs'
import CollapsibleSection from './CollapsibleSection'
import StatusBadge from './StatusBadge'

// A SectionCard that is collapsed by default. Native <details>/<summary> gives
// keyboard and screen-reader operation for free. The card is held open while it
// contains an unsaved edit or a field the server rejected, so neither can hide
// behind a collapsed header. `disclosure` is built once by ConfigEditor.
export default function DisclosureCard({ cardId, title, className = '', disclosure, children }) {
  const keys = DISCLOSURE_CARD_FIELDS[cardId]
  const { regimeConfig, baseline, errorKeys = [] } = disclosure
  const [userOpen, setUserOpen] = useState(() => readStoredOpen(cardId))
  const changed = countChangedFromDefault(keys, regimeConfig, REGIME_DEFAULTS)
  const isDirty = hasUnsavedEdit(keys, regimeConfig, baseline)
  const pinned = isDirty || keys.some(key => errorKeys.includes(key))
  const open = pinned || userOpen
  const handleToggle = (next) => {
    setUserOpen(next)
    writeStoredOpen(cardId, next)
  }
  const badge = (isDirty || changed > 0) ? (
    <>
      {isDirty && (
        <StatusBadge tone="warning" appearance="soft" size="pill">
          Modified
        </StatusBadge>
      )}
      {changed > 0 && (
        <span className="text-xs text-amber-300 bg-amber-900/30 rounded-full px-2 py-0.5">
          {changed} changed from default
        </span>
      )}
    </>
  ) : null

  return (
    <CollapsibleSection
      open={open}
      pinned={pinned}
      onToggle={handleToggle}
      className={`bg-gray-900/40 border ${isDirty ? 'border-amber-500/60' : 'border-transparent'} rounded-lg p-4 ${className}`}
      summaryClassName="min-h-6"
      contentClassName="mt-3"
      title={<h3 className="text-sm font-medium text-purple-400">{title}</h3>}
      badge={badge}
    >
      {children}
    </CollapsibleSection>
  )
}
