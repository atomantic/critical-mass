import Button from './Button'

export default function SaveBar({
  dirty, saving, onSave, onDiscard, saveLabel = 'Save', saveWhenClean = false,
  disabled = false, saveDisabled = false, discardDisabled = disabled, discardLabel = 'Discard', showDiscard = true,
  className = '', actionsClassName = '', size, touchTarget, variant = 'primary',
}) {
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`.trim()}>
      <span role="status" className="text-sm font-medium text-amber-300 empty:hidden">{dirty ? 'Unsaved changes' : ''}</span>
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
          disabled={disabled || saveDisabled || (!dirty && !saveWhenClean)}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  )
}
