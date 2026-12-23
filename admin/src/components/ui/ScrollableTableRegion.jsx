const SCROLL_STEP = 40

const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="tab"]',
].join(', ')

// Keyboard-focusable wrapper for horizontally scrollable data tables.
// Supports ArrowLeft/ArrowRight scrolling when the region itself is focused,
// while leaving arrow keys untouched inside interactive child controls.
export default function ScrollableTableRegion({
  className = '',
  onKeyDown,
  children,
  ...props
}) {
  const handleKeyDown = (e) => {
    onKeyDown?.(e)
    if (e.defaultPrevented) return
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    if (e.altKey || e.ctrlKey || e.metaKey) return
    if (
      e.target !== e.currentTarget &&
      e.target instanceof Element &&
      e.target.closest(INTERACTIVE_SELECTOR)
    ) {
      return
    }
    e.preventDefault()
    e.currentTarget.scrollLeft += e.key === 'ArrowLeft' ? -SCROLL_STEP : SCROLL_STEP
  }

  return (
    <div
      role="region"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className={`overflow-x-auto rounded-sm focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400 focus-visible:outline-offset-2 ${className}`.trim()}
      {...props}
    >
      {children}
    </div>
  )
}
