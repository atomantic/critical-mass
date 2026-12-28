import { useId } from 'react'
import Button from './Button'

export default function SaveBar({
  dirty, saving, onSave, onDiscard, saveLabel = 'Save', saveWhenClean = false,
  disabled = false, saveDisabled = false, discardDisabled = disabled, discardLabel = 'Discard', showDiscard = true,
  hint, className = '', actionsClassName = '', size, touchTarget, variant = 'primary',
}) {
  const hintId = useId()
  const isSaveDisabled = disabled || saveDisabled || (!dirty && !saveWhenClean)
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`.trim()}>
      <span role="status" className="text-sm font-medium text-amber-300 empty:hidden">{dirty ? 'Unsaved changes' : ''}</span>
      {hint && <span id={hintId} className="text-xs text-gray-400">{hint}</span>}
      <div className={`flex flex-wrap items-center gap-2.5 ${actionsClassName}`.trim()}>
        {showDiscard && (
          <Button data-draft-discard="" variant="secondary" size={size} touchTarget={touchTarget} onClick={onDiscard} disabled={!dirty || saving || discardDisabled}>
            {discardLabel}
          </Button>
        )}
        <Button
          variant={variant}
          type={onSave ? 'button' : 'submit'}
          size={size}
          touchTarget={touchTarget}
          className="font-medium"
          loading={saving}
          onClick={onSave ? () => onSave() : undefined}
          // Owners often lock the bar while it saves. A native disabled then
          // would drop focus, and `loading` already ignores activation.
          disabled={!saving && isSaveDisabled}
          aria-describedby={hint ? hintId : undefined}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  )
}
