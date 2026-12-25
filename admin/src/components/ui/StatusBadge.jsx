import { STATUS_BADGE_TONES } from './statusBadgeTones.mjs'

const SIZES = {
  compact: 'px-1.5 py-0.5 rounded-sm text-xs',
  default: 'px-2 py-0.5 rounded-sm text-xs',
  responsive: 'px-1 md:px-2 py-0.5 rounded-sm text-2xs md:text-xs',
  pill: 'px-2.5 py-0.5 rounded-full text-xs font-medium',
}

export default function StatusBadge({
  tone = 'muted',
  appearance = 'solid',
  size = 'default',
  dot = false,
  pulse = false,
  icon = null,
  className = '',
  children,
  ...rest
}) {
  const palette = STATUS_BADGE_TONES[tone] ?? STATUS_BADGE_TONES.muted
  const surface = palette[appearance] ?? palette.solid
  const sizeClass = SIZES[size] ?? SIZES.default
  const classes = [
    'inline-flex items-center border forced-colors:border-[CanvasText]',
    dot ? 'gap-1.5' : icon ? 'gap-1' : '',
    sizeClass,
    surface,
    pulse ? 'animate-pulse' : '',
    className,
  ].filter(Boolean).join(' ')

  return (
    <span className={classes} {...rest}>
      {dot && <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${palette.dot}`} />}
      {icon && <span aria-hidden="true" className="shrink-0 inline-flex items-center">{icon}</span>}
      {children}
    </span>
  )
}
