import { useId } from 'react'

/**
 * Shared Critical Mass orbital logo and optional wordmark used across
 * AppHeader and OperatorLogin states.
 */
export default function BrandMark({
  showTitle = true,
  iconClassName = 'w-6 h-6 md:w-8 md:h-8 shrink-0',
  titleClassName = '',
  className = '',
}) {
  const gradientId = useId()

  return (
    <span className={`inline-flex items-center gap-2 ${className}`.trim()}>
      <svg viewBox="0 0 32 32" className={iconClassName} aria-hidden="true">
        {/* Outer orbit ring */}
        <ellipse cx="16" cy="16" rx="14" ry="5" fill="none" stroke="#6366f1" strokeWidth="0.8" opacity="0.5" transform="rotate(-20 16 16)" />
        {/* Middle orbit ring */}
        <ellipse cx="16" cy="16" rx="10" ry="4" fill="none" stroke="#818cf8" strokeWidth="0.8" opacity="0.6" transform="rotate(25 16 16)" />
        {/* Core glow */}
        <circle cx="16" cy="16" r="5" fill={`url(#${gradientId})`} />
        {/* Bright core */}
        <circle cx="16" cy="16" r="2.5" fill="#e0e7ff" />
        {/* Orbiting body */}
        <circle cx="27" cy="12" r="1.5" fill="#a5b4fc" />
        <defs>
          <radialGradient id={gradientId}>
            <stop offset="0%" stopColor="#c7d2fe" />
            <stop offset="60%" stopColor="#6366f1" />
            <stop offset="100%" stopColor="#6366f1" stopOpacity="0" />
          </radialGradient>
        </defs>
      </svg>
      {showTitle && (
        <span className={titleClassName || undefined}>Critical Mass</span>
      )}
    </span>
  )
}
