import Button from './Button'

const VARIANTS = {
  banner: {
    layout: 'p-4 bg-red-900/50 border border-red-700 rounded-lg text-red-200 flex flex-wrap items-center justify-between gap-4',
    margin: 'mb-4',
    button: 'danger',
  },
  inline: {
    layout: 'flex flex-wrap items-center gap-2 text-sm',
    button: 'secondary',
  },
  page: {
    layout: 'flex flex-col items-center justify-center gap-3 text-center',
    button: 'danger',
  },
}

export default function RetryBanner({
  message, onRetry, retryLabel = 'Retry', retrying = false, retryingLabel = 'Retrying...',
  variant = 'banner', className, touchTarget, disabled = false, size = 'sm', buttonVariant,
  actions, role = 'alert', tone = 'error',
}) {
  const { layout, margin = '', button } = VARIANTS[variant] ?? VARIANTS.banner
  const color = tone === 'warning' ? 'text-amber-300' : 'text-red-300'
  const retry = onRetry && (
    <Button variant={buttonVariant ?? button} size={size} touchTarget={touchTarget} onClick={onRetry} disabled={retrying || disabled}>
      {retrying ? retryingLabel : retryLabel}
    </Button>
  )
  return (
    <div role={role} className={`${className ?? margin} ${layout} ${variant === 'banner' ? '' : color}`}>
      {message && <span>{message}</span>}
      {actions ? <div className="flex flex-wrap items-center justify-center gap-2">{retry}{actions}</div> : retry}
    </div>
  )
}
