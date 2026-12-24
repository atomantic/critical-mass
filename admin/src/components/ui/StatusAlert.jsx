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

const TITLE_TONE_STYLES = {
  error: 'text-red-300',
  warning: 'text-yellow-300',
  success: 'text-green-300',
  info: 'text-blue-300',
}

const SIZE_STYLES = {
  standard: 'p-3 rounded-lg',
  compact: 'p-2 rounded-sm text-xs',
}

export default function StatusAlert({
  tone = 'info',
  variant = 'banner',
  size = 'standard',
  icon,
  title,
  description,
  action,
  className = '',
  children,
  ...props
}) {
  const role = tone === 'error' || tone === 'warning' ? 'alert' : 'status'
  const variantTones = TONE_STYLES[variant] ?? TONE_STYLES.banner
  const toneClass = variantTones[tone] ?? variantTones.info
  const hasRichSlots = Boolean(icon || title || description)
  const layoutClass = variant === 'banner'
    ? [
      SIZE_STYLES[size] ?? SIZE_STYLES.standard,
      action ? 'flex items-center justify-between gap-3' : hasRichSlots && 'flex items-center gap-3',
    ].filter(Boolean).join(' ')
    : action ? 'flex items-center justify-between gap-2' : ''

  return (
    <div
      role={role}
      className={[layoutClass, toneClass, className].filter(Boolean).join(' ')}
      {...props}
    >
      {hasRichSlots ? (
        <>
          <div className="flex items-center gap-3 min-w-0">
            {icon && <span className="shrink-0" aria-hidden="true">{icon}</span>}
            <div className="min-w-0">
              {title && <div className={`font-medium text-sm ${TITLE_TONE_STYLES[tone] ?? ''}`}>{title}</div>}
              {description && <div className="text-gray-400 text-xs mt-0.5">{description}</div>}
              {children}
            </div>
          </div>
          {action}
        </>
      ) : (
        <>
          {action ? <span>{children}</span> : children}
          {action}
        </>
      )}
    </div>
  )
}
