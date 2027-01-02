const TONE_STYLES = {
  banner: {
    error: 'bg-red-900/50 border border-red-700 text-red-200',
    warning: 'bg-yellow-900/50 border border-yellow-700 text-yellow-200',
    success: 'bg-green-900/50 border border-green-700 text-green-200',
    info: 'bg-blue-900/50 border border-blue-700 text-blue-200',
  },
  inline: {
    error: 'text-red-400',
    warning: 'text-yellow-300',
    success: 'text-green-400',
    info: 'text-blue-300',
  },
}

const SIZE_STYLES = {
  standard: 'p-3 rounded-lg',
  compact: 'p-2 rounded-sm text-xs',
}

export default function StatusAlert({
  tone = 'info',
  variant = 'banner',
  size = 'standard',
  action,
  className = '',
  children,
  ...props
}) {
  const role = tone === 'error' || tone === 'warning' ? 'alert' : 'status'
  const variantTones = TONE_STYLES[variant] ?? TONE_STYLES.banner
  const toneClass = variantTones[tone] ?? variantTones.info
  const layoutClass = variant === 'banner'
    ? [SIZE_STYLES[size] ?? SIZE_STYLES.standard, action && 'flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 sm:gap-3'].filter(Boolean).join(' ')
    : action ? 'flex flex-wrap items-center justify-between gap-2' : ''

  return (
    <div
      role={role}
      className={[layoutClass, toneClass, className].filter(Boolean).join(' ')}
      {...props}
    >
      {action
        ? (variant === 'banner' ? <div className="min-w-0 flex-1">{children}</div> : <span>{children}</span>)
        : children}
      {action}
    </div>
  )
}
