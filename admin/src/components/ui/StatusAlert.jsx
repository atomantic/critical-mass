import { TechnicalDetailsPanel, TechnicalDetailsToggle, useTechnicalDetails } from './TechnicalDetailsDisclosure'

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
  technicalDetails,
  technicalDetailsResetKey,
  className = '',
  children,
  ...props
}) {
  const { open, detailsId, toggle } = useTechnicalDetails(technicalDetailsResetKey)
  const hasTechnicalDetails = Boolean(technicalDetails)
  const detailsToggle = hasTechnicalDetails
    ? <TechnicalDetailsToggle open={open} detailsId={detailsId} onToggle={toggle} />
    : null
  const combinedAction = action && detailsToggle
    ? (
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        {action}
        {detailsToggle}
      </div>
    )
    : (action || detailsToggle)
  const hasAction = Boolean(combinedAction)

  const role = tone === 'error' || tone === 'warning' ? 'alert' : 'status'
  const variantTones = TONE_STYLES[variant] ?? TONE_STYLES.banner
  const toneClass = variantTones[tone] ?? variantTones.info
  const layoutClass = variant === 'banner'
    ? [SIZE_STYLES[size] ?? SIZE_STYLES.standard, hasAction && 'flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 sm:gap-3'].filter(Boolean).join(' ')
    : hasAction ? 'flex flex-wrap items-center justify-between gap-2' : ''

  const detailsPanel = hasTechnicalDetails ? (
    <TechnicalDetailsPanel
      open={open}
      detailsId={detailsId}
      tone={tone === 'error' ? 'error' : 'neutral'}
      className="mt-2"
    >
      {technicalDetails}
    </TechnicalDetailsPanel>
  ) : null

  return (
    <div
      role={role}
      className={[layoutClass, toneClass, className].filter(Boolean).join(' ')}
      {...props}
    >
      {hasAction
        ? (variant === 'banner' || hasTechnicalDetails
          ? (
            <div className="min-w-0 flex-1">
              {children}
              {detailsPanel}
            </div>
          )
          : <span>{children}</span>)
        : children}
      {combinedAction}
    </div>
  )
}
