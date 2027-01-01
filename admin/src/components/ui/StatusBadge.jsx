import SafeLink from './SafeLink'
import { STATUS_BADGE_TONES } from './statusBadgeTones.mjs'

const SIZES = {
  compact: 'px-1.5 py-0.5 rounded-sm text-xs',
  default: 'px-2 py-0.5 rounded-sm text-xs',
  responsive: 'px-1 md:px-2 py-0.5 rounded-sm text-2xs md:text-xs',
  pill: 'px-2.5 py-0.5 rounded-full text-xs font-medium',
}

const INTERACTIVE_CLASSES = 'transition-colors hover:border-current hover:brightness-110 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-1 focus-visible:ring-offset-gray-900'

export default function StatusBadge({
  tone = 'muted',
  appearance = 'solid',
  size = 'default',
  dot = false,
  pulse = false,
  icon = null,
  to = null,
  className = '',
  children,
  ...rest
}) {
  const palette = STATUS_BADGE_TONES[tone] ?? STATUS_BADGE_TONES.muted
  const surface = palette[appearance] ?? palette.solid
  const sizeClass = SIZES[size] ?? SIZES.default
  // The text never pulses (it would drop below 4.5:1 contrast on every beat);
  // only the decorative dot does, and it stops after a bounded run.
  const showDot = dot || pulse
  const dotPulse = pulse ? 'animate-bounded-pulse' : ''
  const isInteractive = Boolean(to)
  const classes = [
    'inline-flex items-center border forced-colors:border-[CanvasText]',
    showDot ? 'gap-1.5' : (icon || isInteractive) ? 'gap-1' : '',
    sizeClass,
    surface,
    isInteractive ? INTERACTIVE_CLASSES : '',
    className,
  ].filter(Boolean).join(' ')

  const content = (
    <>
      {showDot && <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${palette.dot} ${dotPulse}`} />}
      {icon && <span aria-hidden="true" className="shrink-0 inline-flex items-center">{icon}</span>}
      {children}
      {isInteractive && <span aria-hidden="true" className="shrink-0 leading-none">→</span>}
    </>
  )

  if (isInteractive) {
    return (
      <SafeLink to={to} className={classes} {...rest}>
        {content}
      </SafeLink>
    )
  }

  return (
    <span className={classes} {...rest}>
      {content}
    </span>
  )
}
