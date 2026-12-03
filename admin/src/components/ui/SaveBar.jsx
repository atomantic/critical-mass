import Button from './Button'

export default function SaveBar({
  dirty, saving, onSave, onDiscard, saveLabel = 'Save', saveWhenClean = false, disabled = false, className = '',
}) {
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`}>
      <span role="status" className="text-sm text-amber-300 empty:hidden">{dirty ? 'Unsaved changes' : ''}</span>
      <Button variant="secondary" onClick={onDiscard} disabled={!dirty || saving || disabled}>
        Discard
      </Button>
      <Button className="font-medium" onClick={() => onSave()} disabled={saving || disabled || (!dirty && !saveWhenClean)}>
        {saving ? 'Saving...' : saveLabel}
      </Button>
    </div>
  )
}
