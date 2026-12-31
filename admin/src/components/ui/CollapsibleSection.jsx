import { useState } from 'react'

export function Chevron({ open, className = '' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="currentColor"
      className={`size-4 shrink-0 text-gray-400 transition-transform duration-150 ${open ? 'rotate-180' : ''} ${className}`}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
      />
    </svg>
  )
}

// Shared collapsible disclosure surface with a consistent right-aligned rotating
// SVG chevron. Uses native <details>/<summary> by default so keyboard and
// screen-reader semantics come from the browser; supports `as="button"` for
// controlled button-triggered accordions that unmount collapsed content.
export default function CollapsibleSection({
  as = 'details',
  title,
  leading,
  toggleLabel,
  badge,
  open: controlledOpen,
  defaultOpen = false,
  pinned = false,
  onToggle,
  className = 'bg-gray-800 border border-gray-700 rounded-lg',
  summaryClassName = 'min-h-11 px-4 py-3 text-sm font-semibold text-white',
  contentClassName = 'px-4 pb-4',
  children,
}) {
  const isControlled = controlledOpen !== undefined
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isOpen = pinned || (isControlled ? controlledOpen : uncontrolledOpen)

  const handleToggleClick = (event) => {
    event.preventDefault()
    if (pinned) return
    const next = !isOpen
    if (!isControlled) setUncontrolledOpen(next)
    onToggle?.(next)
  }

  const handleNativeToggle = (event) => {
    if (isControlled || pinned) return
    const next = event.currentTarget.open
    if (next !== uncontrolledOpen) {
      setUncontrolledOpen(next)
      onToggle?.(next)
    }
  }

  if (as === 'button') {
    const toggle = () => {
      if (pinned) return
      const next = !isOpen
      if (!isControlled) setUncontrolledOpen(next)
      onToggle?.(next)
    }
    if (leading) {
      return (
        <div className={className}>
          <div className={`flex items-center gap-2 transition-colors ${summaryClassName}`}>
            <span className="shrink-0">{leading}</span>
            <button
              type="button"
              aria-expanded={isOpen}
              aria-label={toggleLabel}
              onClick={toggle}
              className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-blue-500"
            >
              <span className="flex flex-wrap items-center gap-2 min-w-0">
                {title}
                {badge}
              </span>
              <Chevron open={isOpen} />
            </button>
          </div>
          {isOpen && <div className={contentClassName}>{children}</div>}
        </div>
      )
    }
    return (
      <div className={className}>
        <button
          type="button"
          aria-expanded={isOpen}
          aria-label={toggleLabel}
          onClick={toggle}
          className={`w-full flex items-center justify-between gap-2 text-left cursor-pointer select-none transition-colors focus-visible:outline-2 focus-visible:outline-blue-500 ${summaryClassName}`}
        >
          <span className="flex flex-wrap items-center gap-2 min-w-0">
            {title}
            {badge}
          </span>
          <Chevron open={isOpen} />
        </button>
        {isOpen && <div className={contentClassName}>{children}</div>}
      </div>
    )
  }

  return (
    <details
      open={isOpen}
      onToggle={handleNativeToggle}
      className={className}
    >
      <summary
        onClick={handleToggleClick}
        className={`list-none [&::-webkit-details-marker]:hidden flex flex-wrap items-center gap-2 cursor-pointer select-none rounded-sm focus-visible:outline-2 focus-visible:outline-blue-500 ${summaryClassName}`}
      >
        {title}
        {badge}
        <Chevron open={isOpen} className="ml-auto" />
      </summary>
      <div className={contentClassName}>{children}</div>
    </details>
  )
}
