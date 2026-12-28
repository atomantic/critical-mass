import { useId } from 'react'
import { DARK_BOUNDARY_TOKENS } from './contrastTokens.mjs'

const BRIGHT_TRACK_RE = /\bbg-(?:yellow|amber|lime)-[2-5]00\b/

// Accessible on/off switch (44px tap target). `onChange` receives the next value.
// `disabled` locks the switch. `busy` is for a switch whose own save is running:
// it stays focusable, is announced as disabled and ignores activation.
export default function ToggleSwitch({
  name, label, hideLabel = false, checked, onChange, disabled = false, busy = false, colorOn = 'bg-cyan-600', thumbColorOn, hint, error,
}) {
  const inert = busy && !disabled
  const labelId = useId()
  const hintId = `${labelId}-hint`
  const checkedThumbColor = thumbColorOn ?? (BRIGHT_TRACK_RE.test(colorOn) ? 'bg-gray-900' : 'bg-white')
  const errorId = `${labelId}-error`
  const describedBy = [hint && hintId, error && errorId].filter(Boolean).join(' ') || undefined
  return (
    <div className="flex flex-col items-start gap-1 text-sm">
      <div className={hideLabel ? 'flex items-center' : 'flex items-center gap-2'}>
        <span id={labelId} className={hideLabel ? 'sr-only' : 'text-gray-400'}>{label}</span>
        <button
          type="button"
          role="switch"
          name={name}
          aria-checked={checked}
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          onClick={() => { if (!inert) onChange(!checked) }}
          disabled={disabled}
          aria-disabled={inert ? 'true' : undefined}
          aria-busy={busy ? 'true' : undefined}
          className="group min-h-11 min-w-11 inline-flex items-center justify-center rounded-full transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-50 aria-disabled:opacity-50 disabled:cursor-not-allowed aria-disabled:cursor-not-allowed"
        >
          {/* Forced colors drop fills: an on track is a Highlight fill, an off track keeps its outline. Busy (aria-disabled) matches disabled. */}
          <span className={`relative inline-flex h-5 w-9 items-center rounded-full border transition-colors ${
            checked
              ? `${colorOn} border-transparent forced-colors:forced-color-adjust-none forced-colors:bg-[Highlight] forced-colors:group-disabled:bg-[GrayText] forced-colors:group-aria-disabled:bg-[GrayText]`
              : `bg-gray-700 ${DARK_BOUNDARY_TOKENS.inactiveControl}`
          }`}>
            <span className={`inline-block h-3 w-3 transform rounded-full transition-transform forced-colors:forced-color-adjust-none ${
              checked
                ? `translate-x-4.5 ${checkedThumbColor} forced-colors:bg-[HighlightText] forced-colors:group-disabled:bg-[Canvas] forced-colors:group-aria-disabled:bg-[Canvas]`
                : 'translate-x-1 bg-white forced-colors:bg-[ButtonText] forced-colors:group-disabled:bg-[GrayText] forced-colors:group-aria-disabled:bg-[GrayText]'
            }`} />
          </span>
        </button>
      </div>
      {error && <div id={errorId} className="text-2xs text-red-400 leading-tight">{error}</div>}
      {hint && <div id={hintId} className="text-2xs text-gray-400 leading-tight">{hint}</div>}
    </div>
  )
}
