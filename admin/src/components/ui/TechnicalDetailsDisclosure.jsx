import { useId, useState } from 'react'
import Button from './Button'

const CLOSED = Symbol('closed')

const PANEL_TONE_STYLES = {
  error: 'border-red-800/60 text-red-200',
  neutral: 'border-gray-700 text-gray-300',
}

// eslint-disable-next-line react-refresh/only-export-components -- disclosure hook co-located with TechnicalDetailsToggle and TechnicalDetailsPanel
export function useTechnicalDetails(resetKey) {
  const detailsId = useId()
  const [openKey, setOpenKey] = useState(CLOSED)
  const key = resetKey
  const open = openKey === key
  const toggle = () => setOpenKey(prev => (prev === key ? CLOSED : key))
  return { open, detailsId, toggle }
}

export function TechnicalDetailsToggle({ open, detailsId, onToggle, className = '' }) {
  return (
    <Button
      type="button"
      variant="quiet-muted"
      size="xs"
      className={['whitespace-nowrap shrink-0', className].filter(Boolean).join(' ')}
      aria-expanded={open}
      aria-controls={detailsId}
      onClick={onToggle}
    >
      {open ? 'Hide technical details' : 'Technical details'}
    </Button>
  )
}

export function TechnicalDetailsPanel({ open = true, detailsId, tone = 'error', className = '', children }) {
  if (!open || !children) return null
  const toneClass = PANEL_TONE_STYLES[tone] ?? PANEL_TONE_STYLES.error

  return (
    <div
      id={detailsId}
      className={[
        'rounded-sm border bg-gray-950/60 px-3 py-2 font-mono text-xs space-y-1 wrap-break-word',
        toneClass,
        className,
      ].filter(Boolean).join(' ')}
    >
      {children}
    </div>
  )
}
