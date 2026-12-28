import Button from './Button'

const VARIANTS = {
  banner: {
    layout: 'p-4 border rounded-lg flex flex-wrap items-center justify-between gap-4',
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

const BANNER_TONES = {
  error: 'bg-red-900/50 border-red-700 text-red-200',
  warning: 'bg-amber-950/60 border-amber-700/60 text-amber-200',
}

export default function RetryBanner({
  message, onRetry, retryLabel = 'Retry', retrying = false, retryingLabel = 'Retrying...',
  variant = 'banner', className, touchTarget, disabled = false, size = 'sm', buttonVariant,
  actions, role = 'alert', tone = 'error',
}) {
  const { layout, margin = '', button } = VARIANTS[variant] ?? VARIANTS.banner
  const color = variant === 'banner'
    ? (BANNER_TONES[tone] ?? BANNER_TONES.error)
    : (tone === 'warning' ? 'text-amber-300' : 'text-red-300')
  const defaultButton = variant === 'banner' && tone === 'warning' ? 'caution' : button
  const retry = onRetry && (
    <Button variant={buttonVariant ?? defaultButton} size={size} touchTarget={touchTarget} onClick={onRetry} loading={retrying} loadingLabel={retryingLabel} disabled={disabled && !retrying}>
      {retryLabel}
    </Button>
  )
  return (
    <div role={role} className={`${className ?? margin} ${layout} ${color}`}>
      {message && <span>{message}</span>}
      {actions ? <div className="flex flex-wrap items-center justify-center gap-2">{retry}{actions}</div> : retry}
    </div>
  )
}
