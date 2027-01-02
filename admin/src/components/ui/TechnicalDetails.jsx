import { useId, useState } from 'react'
import { scrubOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { TOUCH_TARGET_RESET } from './touchTarget'

const TONE_STYLES = {
  error: {
    container: 'border-t border-red-900/50 bg-red-950/30',
    button: 'text-red-300 hover:text-red-200',
    panel: 'border-t border-red-900/40 text-red-300',
  },
  warning: {
    container: 'border-t border-amber-900/50 bg-amber-950/30',
    button: 'text-amber-300 hover:text-amber-200',
    panel: 'border-t border-amber-900/40 text-amber-200',
  },
  neutral: {
    container: 'border-t border-gray-700/80',
    button: 'text-gray-400 hover:text-gray-200',
    panel: 'border-t border-gray-700/60 text-gray-400',
  },
}

// Collapsed-by-default diagnostic disclosure used across error, warning, and
// neutral notices. Starts closed for every distinct diagnostic payload or
// `resetKey` so default views stay calm and scannable.
export default function TechnicalDetails({
  detail,
  items,
  caption,
  tone = 'error',
  compact = false,
  className = '',
  resetKey,
}) {
  const detailsId = useId()
  const rawEntries = [
    ...(Array.isArray(detail) ? detail : detail ? [detail] : []),
    ...(Array.isArray(items) ? items : []),
  ]
  const safeLines = rawEntries.map(scrubOperatorErrorText).filter(Boolean)
  const safeCaption = caption ? scrubOperatorErrorText(caption) : ''
  const contentKey = `${safeLines.length}\0${safeCaption}\0${safeLines.join('\0')}`
  const [openState, setOpenState] = useState(null)

  const isMatchingOpen = openState !== null
    && safeLines.length > 0
    && Object.is(openState.resetKey, resetKey)
    && openState.contentKey === contentKey

  if (openState !== null && !isMatchingOpen) {
    setOpenState(null)
  }

  if (safeLines.length === 0) return null

  const open = isMatchingOpen
  const styles = TONE_STYLES[tone] ?? TONE_STYLES.error
  const padding = compact ? 'px-3 py-1.5' : 'px-3.5 py-2'

  return (
    <div className={[styles.container, padding, className].filter(Boolean).join(' ')}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpenState(prev => (
          prev !== null && Object.is(prev.resetKey, resetKey) && prev.contentKey === contentKey
            ? null
            : { resetKey, contentKey }
        ))}
        className={`w-full min-h-11 ${TOUCH_TARGET_RESET} flex items-center justify-between gap-2 text-xs font-medium ${styles.button} transition-colors`}
      >
        <span>Technical details</span>
        <svg
          aria-hidden="true"
          className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
          fill="currentColor"
          viewBox="0 0 20 20"
        >
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
          />
        </svg>
      </button>
      {open && (
        <div
          id={detailsId}
          className={`mt-2 pt-2 ${styles.panel} text-xs font-mono wrap-break-word text-left${compact ? ' max-h-24 overflow-y-auto' : ''}`}
        >
          {safeCaption && (
            <div className="font-sans text-gray-300 mb-1">{safeCaption}</div>
          )}
          {safeLines.length === 1 ? (
            safeCaption ? <div className="wrap-anywhere">{safeLines[0]}</div> : safeLines[0]
          ) : (
            <div className="space-y-1">
              {safeLines.map((line, index) => (
                <div key={`${index}-${line}`}>{line}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
