import { useId, useState } from 'react'
import { scrubOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { TOUCH_TARGET_RESET } from './touchTarget'

const TONE_STYLES = {
  error: {
    container: 'border-t border-red-900/50 bg-red-950/30',
    button: 'text-red-300 hover:text-red-200',
    panel: 'border-t border-red-900/40 text-red-300',
  },
  neutral: {
    container: 'border-t border-gray-700/80',
    button: 'text-gray-400 hover:text-gray-200',
    panel: 'border-t border-gray-700/60 text-gray-400',
  },
}

// Collapsed-by-default diagnostic disclosure used inside error notices
// (ConfirmDialog, RecoveryCard, etc.). Starts closed for every distinct
// `detail` / `resetKey` so default views stay calm and scannable.
export default function TechnicalDetails({
  detail,
  tone = 'error',
  compact = false,
  className = '',
  resetKey,
}) {
  const detailsId = useId()
  const safeDetail = scrubOperatorErrorText(detail)
  const key = resetKey ?? safeDetail
  const [openKey, setOpenKey] = useState(null)

  if (!safeDetail) return null

  const open = openKey === key
  const styles = TONE_STYLES[tone] ?? TONE_STYLES.error
  const padding = compact ? 'px-3 py-1.5' : 'px-3.5 py-2'

  return (
    <div className={[styles.container, padding, className].filter(Boolean).join(' ')}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpenKey(prev => (prev === key ? null : key))}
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
          {safeDetail}
        </div>
      )}
    </div>
  )
}
