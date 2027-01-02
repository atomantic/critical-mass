import { TOUCH_TARGET_RESET } from './touchTarget'

// Shared button. Variants standardise colour/radius; touch-sized targets only
// reset for fine pointers at md+. Always-touch controls keep the 44px minimum
// for every pointer and viewport.
const VARIANTS = {
  primary: 'bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50',
  // Idle state of a primary action with nothing pending (e.g. Save with no edits).
  'primary-muted': 'bg-blue-600/50 hover:bg-blue-600 text-white disabled:opacity-50',
  secondary: 'bg-gray-700 hover:bg-gray-600 text-gray-200 disabled:opacity-50',
  danger: 'bg-red-800 hover:bg-red-700 text-white disabled:opacity-50',
  // Dialog Cancel: muted text that brightens on hover.
  cancel: 'bg-gray-700 hover:bg-gray-600 text-gray-200 hover:text-white disabled:opacity-50',
  // Brighter red than `danger` for confirm-destructive actions.
  destructive: 'bg-red-700 hover:bg-red-800 text-white disabled:opacity-50',
  warning: 'bg-yellow-800 hover:bg-yellow-900 text-white disabled:opacity-50',
  caution: 'bg-amber-700 hover:bg-amber-800 text-white disabled:opacity-50',
  success: 'bg-green-800 hover:bg-green-900 text-white disabled:opacity-50',
  accent: 'bg-cyan-700 hover:bg-cyan-600 text-white disabled:opacity-50',
  purple: 'bg-purple-600 hover:bg-purple-700 text-white disabled:opacity-50',
  ghost: 'bg-transparent hover:bg-gray-700/60 text-gray-300 disabled:opacity-50',
  // Tinted row actions: translucent fill with matching text, for dense lists
  // where a solid button would outweigh the row it sits in.
  'soft-warning': 'bg-yellow-500/20 hover:bg-yellow-500/30 text-yellow-400 disabled:opacity-50',
  'soft-success': 'bg-green-500/20 hover:bg-green-500/30 text-green-400 disabled:opacity-50',
  'soft-danger': 'bg-red-500/20 hover:bg-red-500/30 text-red-300 disabled:opacity-50',
  'soft-primary': 'bg-blue-600/30 hover:bg-blue-600/50 text-blue-300 border border-blue-500/30 disabled:opacity-50',
  'soft-cyan': 'bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/60 disabled:opacity-50',
  'soft-purple': 'bg-purple-600/30 hover:bg-purple-600/50 text-purple-300 border border-purple-500/30 disabled:opacity-50',
  'soft-secondary': 'bg-gray-600/30 hover:bg-gray-600/50 text-gray-400 border border-gray-500/30 disabled:opacity-50',
  'soft-info': 'bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 disabled:opacity-50',
  // Text-only actions: no fill, muted text that brightens on hover.
  quiet: 'bg-transparent text-gray-400 hover:text-white disabled:opacity-50',
  'quiet-muted': 'bg-transparent text-gray-400 hover:text-gray-200 disabled:opacity-50',
  'quiet-blue': 'bg-transparent text-gray-400 hover:text-blue-400 disabled:opacity-50',
  'quiet-red': 'bg-transparent text-gray-400 hover:text-red-400 disabled:opacity-50',
  'quiet-danger': 'bg-transparent text-red-400 hover:text-red-300 disabled:opacity-50',
  'quiet-success': 'bg-transparent text-green-400 hover:text-green-300 disabled:opacity-50',
  'quiet-warning': 'bg-transparent text-yellow-400 hover:text-yellow-300 disabled:opacity-50',
  // Color comes from domain state (for example the suggested long-term bias).
  outline: 'bg-transparent hover:bg-gray-900/60 disabled:opacity-50',
  link: 'bg-transparent text-blue-400 hover:text-blue-300 disabled:opacity-50',
}

const SIZES = {
  xs: 'px-2 py-1 text-xs',
  sm: 'px-3 py-1 text-sm',
  md: 'px-4 py-2 text-sm',
  lg: 'px-5 py-2.5 text-sm font-medium',
  // Row actions and inline Retry/Refresh buttons.
  compact: 'px-3 py-1.5 text-sm',
  'compact-xs': 'px-3 py-1.5 text-xs',
  micro: 'px-2 py-0.5 text-2xs',
  icon: 'p-1.5',
  bare: 'p-0 text-sm',
  pill: 'px-1.5 py-0.5 text-xs',
  inline: 'p-0',
  // Dense header controls that shrink below the md breakpoint.
  responsive: 'px-2 md:px-3 py-1 md:py-1.5 text-xs md:text-sm',
  'responsive-xs': 'px-1.5 md:px-2 py-0.5 md:py-1 text-2xs md:text-xs',
}

export default function Button({
  variant = 'primary',
  size = 'md',
  type = 'button',
  touchTarget = 'responsive',
  loading = false,
  // A pending label shown instead of the spinner while `loading`.
  loadingLabel,
  disabled = false,
  className = '',
  children,
  onClick,
  'aria-disabled': ariaDisabled,
  ...rest
}) {
  // A busy button stays focusable: a native `disabled` would drop keyboard focus
  // to <body>. It is announced as disabled and ignores activation instead.
  const busy = loading && !disabled
  const inert = busy || ariaDisabled === true || ariaDisabled === 'true'
  // preventDefault also blocks implicit form submission through a submit button.
  const ignoreClick = event => {
    event.preventDefault()
    event.stopPropagation()
  }
  const showSpinner = loading && loadingLabel == null
  // In-sentence actions must keep the line's natural height and flow.
  const isInlineText = size === 'inline' && touchTarget !== 'always'
  const classes = [
    isInlineText
      ? 'inline rounded-sm transition-colors disabled:cursor-not-allowed'
      : 'min-h-11 min-w-11 inline-flex items-center justify-center rounded-sm transition-colors disabled:cursor-not-allowed',
    'aria-disabled:opacity-50 aria-disabled:cursor-not-allowed',
    showSpinner ? 'relative' : '',
    // Selected state must not rely on fill colour alone (WCAG 1.4.1). The inset
    // ring sits inside the button, so it stays distinct from the focus outline.
    'aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-current',
    // Forced colors drop the ring (a box-shadow), so pressed draws an inset border on a
    // pseudo-element. Focus keeps the element's own outline, so both states stay distinct.
    'forced-colors:aria-pressed:relative forced-colors:aria-pressed:before:absolute forced-colors:aria-pressed:before:inset-0 forced-colors:aria-pressed:before:rounded-[inherit] forced-colors:aria-pressed:before:border-2 forced-colors:aria-pressed:before:border-[CanvasText]',
    !isInlineText && touchTarget !== 'always' ? TOUCH_TARGET_RESET : '',
    VARIANTS[variant] ?? VARIANTS.primary,
    SIZES[size] ?? SIZES.md,
    className,
  ].filter(Boolean).join(' ')
  return (
    <button
      type={type}
      disabled={disabled}
      aria-disabled={busy ? 'true' : ariaDisabled}
      aria-busy={loading ? 'true' : undefined}
      className={classes}
      {...rest}
      onClick={inert ? ignoreClick : onClick}
      onClickCapture={inert ? undefined : rest.onClickCapture}
    >
      {showSpinner ? (
        <>
          <span className="opacity-0 inline-flex items-center justify-center gap-[inherit]">
            {children}
          </span>
          <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center">
            <svg className="size-3.5 motion-safe:animate-spin" viewBox="0 0 24 24" fill="none">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
              <path
                className="opacity-90"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
              />
            </svg>
          </span>
        </>
      ) : loading ? loadingLabel : children}
    </button>
  )
}
