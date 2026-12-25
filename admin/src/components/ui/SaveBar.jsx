import Button from './Button'

export default function SaveBar({
  dirty, saving, onSave, onDiscard, saveLabel = 'Save', saveWhenClean = false,
  disabled = false, saveDisabled = false, discardDisabled = disabled, discardLabel = 'Discard', showDiscard = true,
  className = '', size, touchTarget, variant = 'primary',
}) {
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`}>
      <span role="status" className="text-sm text-amber-300 empty:hidden">{dirty ? 'Unsaved changes' : ''}</span>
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
        onClick={onSave ? () => onSave() : undefined}
        disabled={saving || disabled || saveDisabled || (!dirty && !saveWhenClean)}
      >
        {saving ? 'Saving...' : saveLabel}
      </Button>
    </div>
  )
}
