import Button from './Button'

const VARIANTS = {
  banner: {
    layout: 'p-4 bg-red-900/50 border border-red-700 rounded-lg text-red-200 flex items-center justify-between gap-4',
    margin: 'mb-4',
    button: 'danger',
  },
  inline: {
    layout: 'flex flex-wrap items-center gap-2 text-sm text-red-300',
    button: 'secondary',
  },
  page: {
    layout: 'flex flex-col items-center gap-3 py-8 text-center text-red-200',
    button: 'danger',
  },
}

export default function RetryBanner({
  message, onRetry, retryLabel = 'Retry', retrying = false, retryingLabel = 'Retrying...',
  variant = 'banner', className, touchTarget,
}) {
  const { layout, margin = '', button } = VARIANTS[variant] ?? VARIANTS.banner
  return (
    <div role="alert" className={`${className ?? margin} ${layout}`}>
      <span>{message}</span>
      {onRetry && (
        <Button variant={button} size="sm" touchTarget={touchTarget} onClick={onRetry} disabled={retrying}>
          {retrying ? retryingLabel : retryLabel}
        </Button>
      )}
    </div>
  )
}
