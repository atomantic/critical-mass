function Spinner({ className = 'size-3.5' }) {
  return (
    <svg
      aria-hidden="true"
      className={`${className} shrink-0 motion-safe:animate-spin`}
      viewBox="0 0 24 24"
      fill="none"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
      <path
        className="opacity-90"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
      />
    </svg>
  )
}

export default function LoadingState({
  as: Element = 'div',
  variant = 'inline',
  message = 'Loading...',
  rows = 3,
  className = '',
  ...props
}) {
  if (variant === 'card') {
    return (
      <Element
        role="status"
        className={`bg-gray-800 border border-gray-700 rounded-lg p-4 ${className}`}
        {...props}
      >
        <span className="sr-only">{message}</span>
        <div aria-hidden="true" className="space-y-2.5">
          <div className="h-3.5 w-2/5 rounded bg-gray-700/80 motion-safe:animate-pulse" />
          <div className="h-3 w-1/3 rounded bg-gray-700/60 motion-safe:animate-pulse" />
        </div>
      </Element>
    )
  }

  if (variant === 'list') {
    const count = Math.max(1, rows)
    return (
      <Element role="status" className={`space-y-3 ${className}`} {...props}>
        <span className="sr-only">{message}</span>
        {Array.from({ length: count }, (_, index) => (
          <div
            key={index}
            aria-hidden="true"
            className="bg-gray-800 border border-gray-700 rounded-lg p-4 space-y-2.5"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="h-3.5 w-1/3 rounded bg-gray-700/80 motion-safe:animate-pulse" />
              <div className="h-3 w-16 rounded bg-gray-700/60 motion-safe:animate-pulse" />
            </div>
            <div className="h-3 w-3/4 rounded bg-gray-700/60 motion-safe:animate-pulse" />
          </div>
        ))}
      </Element>
    )
  }

  if (variant === 'section') {
    return (
      <Element
        role="status"
        className={`bg-gray-800 border border-gray-700 rounded-lg p-4 space-y-4 ${className}`}
        {...props}
      >
        <span className="sr-only">{message}</span>
        <div aria-hidden="true" className="space-y-4">
          <div className="h-4 w-40 rounded bg-gray-700/80 motion-safe:animate-pulse" />
          <div className="space-y-2.5">
            <div className="h-3.5 w-full rounded bg-gray-700/60 motion-safe:animate-pulse" />
            <div className="h-3.5 w-5/6 rounded bg-gray-700/50 motion-safe:animate-pulse" />
            <div className="h-3.5 w-2/3 rounded bg-gray-700/40 motion-safe:animate-pulse" />
          </div>
        </div>
      </Element>
    )
  }

  return (
    <Element role="status" className={`inline-flex items-center gap-2 text-gray-400 ${className}`} {...props}>
      <Spinner />
      <span>{message}</span>
    </Element>
  )
}
