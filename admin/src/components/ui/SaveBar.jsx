import Button from './Button'

export default function SaveBar({
  dirty, saving, onSave, onDiscard, saveLabel = 'Save', saveWhenClean = false,
  disabled = false, className = '', size, touchTarget,
}) {
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`}>
      <span role="status" className="text-sm text-amber-300 empty:hidden">{dirty ? 'Unsaved changes' : ''}</span>
      <Button variant="secondary" size={size} touchTarget={touchTarget} onClick={onDiscard} disabled={!dirty || saving || disabled}>
        Discard
      </Button>
      <Button
        type={onSave ? 'button' : 'submit'}
        size={size}
        touchTarget={touchTarget}
        className="font-medium"
        onClick={onSave ? () => onSave() : undefined}
        disabled={saving || disabled || (!dirty && !saveWhenClean)}
      >
        {saving ? 'Saving...' : saveLabel}
      </Button>
    </div>
  )
}
