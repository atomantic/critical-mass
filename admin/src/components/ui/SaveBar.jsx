import { useId, useState } from 'react'
import Button from './Button'

export default function SaveBar({
  dirty, saving, onSave, onDiscard, saveLabel = 'Save', saveWhenClean = false,
  disabled = false, saveDisabled = false, discardDisabled = disabled, discardLabel = 'Discard', showDiscard = true,
  hint, statusMessage, diffItems, diffNote,
  className = '', actionsClassName = '', size, touchTarget, variant = 'primary',
}) {
  const hintId = useId()
  const diffId = useId()
  const [diffOpen, setDiffOpen] = useState(false)
  const isSaveDisabled = disabled || saveDisabled || (!dirty && !saveWhenClean)
  const hasDiffs = Boolean(dirty && Array.isArray(diffItems) && diffItems.length > 0)
  const showDiffPanel = hasDiffs && diffOpen
  const statusText = dirty ? (statusMessage || 'Unsaved changes') : ''

  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`.trim()}>
      <div className="flex flex-wrap items-center gap-2.5 min-w-0">
        {dirty && statusMessage && (
          <span aria-hidden="true" className="inline-block w-2 h-2 rounded-full bg-amber-400 shrink-0" />
        )}
        <span role="status" className="text-sm font-medium text-amber-300 empty:hidden">
          {statusText}
        </span>
        {hasDiffs && (
          <Button
            variant="quiet"
            size="inline"
            aria-expanded={showDiffPanel}
            aria-controls={diffId}
            className="text-xs underline underline-offset-2 text-gray-300 hover:text-white"
            onClick={() => setDiffOpen(prev => !prev)}
          >
            {showDiffPanel ? 'Hide diff' : 'View diff'}
          </Button>
        )}
      </div>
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
      {showDiffPanel && (
        <div
          id={diffId}
          data-save-bar-diff=""
          className="w-full pt-2.5 mt-0.5 border-t border-gray-700 text-xs space-y-2"
        >
          {diffNote && (
            <div className="text-gray-300">{diffNote}</div>
          )}
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
            {diffItems.map(item => (
              <li
                key={item.id}
                className="flex flex-wrap items-baseline justify-between gap-2 bg-gray-900/70 border border-gray-700/80 rounded-sm px-2.5 py-1.5"
              >
                <span className="text-gray-300">
                  {item.group && <span className="font-medium text-white">{item.group}</span>}
                  {item.group && ' · '}
                  {item.label}
                </span>
                <span className="font-mono text-amber-300">
                  <span className="text-gray-400">{item.before}</span>
                  {' → '}
                  <span>{item.after}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
