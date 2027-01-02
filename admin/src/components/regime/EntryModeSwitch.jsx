import { ENTRY_MODE_LABELS, entryModeLabel } from '../../../../shared/regime-fields.mjs'
import Button from '../ui/Button'

/**
 * The fund's running entry mode with a one-click switch. A switch made here is
 * one-off and never saved: the saved mode is shown beside it.
 */
export default function EntryModeSwitch({ mode, savedMode, override, disabled, onSelect }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
      <span>Entry:</span>
      <div role="group" aria-label="Entry mode" className="inline-flex overflow-hidden rounded-sm">
        {Object.entries(ENTRY_MODE_LABELS).map(([value, label]) => (
          <Button key={value} aria-pressed={mode === value} disabled={disabled}
            onClick={() => { if (mode !== value) onSelect(value) }}
            variant={mode === value ? 'primary' : 'secondary'} size="xs" className="rounded-none">
            {label}
          </Button>
        ))}
      </div>
      <span>{override ? 'one-off · ' : ''}saved: {entryModeLabel(savedMode)}</span>
    </div>
  )
}
