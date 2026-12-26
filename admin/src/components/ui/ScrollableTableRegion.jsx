import { useCallback, useEffect, useRef, useState } from 'react'

const SCROLL_STEP = 40
const DEFAULT_PAGE_STEP = 200

const OVERFLOW_CLASSES = {
  x: 'overflow-x-auto',
  y: 'overflow-y-auto',
  both: 'overflow-x-auto overflow-y-auto',
}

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

function measureOverflow(el, overflow) {
  if (!el) return true
  const { scrollWidth, clientWidth, scrollHeight, clientHeight } = el
  // Without a layout engine (e.g. jsdom with unmocked zero metrics),
  // keep the region keyboard-focusable so keyboard support is preserved.
  if (scrollWidth === 0 && clientWidth === 0 && scrollHeight === 0 && clientHeight === 0) {
    return true
  }
  const canX = overflow === 'x' || overflow === 'both'
  const canY = overflow === 'y' || overflow === 'both'
  return (canX && scrollWidth > clientWidth) || (canY && scrollHeight > clientHeight)
}

function assignRef(ref, value) {
  if (typeof ref === 'function') ref(value)
  else if (ref && typeof ref === 'object') ref.current = value
}

// Keyboard-focusable wrapper for horizontally, vertically, or two-axis scrollable
// data tables and history logs. Supports arrow, PageUp/PageDown, and Home/End
// scrolling when the region itself is focused, while leaving keys untouched inside
// interactive child controls. Applies tabIndex={0} and role="region" only when
// content overflows.
export default function ScrollableTableRegion({
  overflow = 'x',
  className = '',
  onKeyDown,
  onBlur,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  hidden,
  ref,
  children,
  ...props
}) {
  const containerRef = useRef(null)
  const observerRef = useRef(null)
  const observedChildRef = useRef(null)
  const [isScrollable, setIsScrollable] = useState(true)

  const normalizedOverflow = OVERFLOW_CLASSES[overflow] ? overflow : 'x'
  const canScrollX = normalizedOverflow === 'x' || normalizedOverflow === 'both'
  const canScrollY = normalizedOverflow === 'y' || normalizedOverflow === 'both'

  const updateOverflow = useCallback(({ allowBlurDrop = false } = {}) => {
    const el = containerRef.current
    if (!el) return
    const next = measureOverflow(el, normalizedOverflow)
    // Preserve focus if the user resizes the viewport while focused on the region itself.
    if (!next && !allowBlurDrop && typeof document !== 'undefined' && document.activeElement === el) {
      return
    }
    setIsScrollable((prev) => (prev === next ? prev : next))
  }, [normalizedOverflow])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return undefined
    updateOverflow()
    if (typeof ResizeObserver !== 'function') {
      observerRef.current = null
      observedChildRef.current = null
      return undefined
    }
    const observer = new ResizeObserver(() => {
      updateOverflow()
    })
    observerRef.current = observer
    observer.observe(el)
    const child = el.firstElementChild
    observedChildRef.current = child
    if (child) {
      observer.observe(child)
    }
    return () => {
      observer.disconnect()
      observerRef.current = null
      observedChildRef.current = null
    }
  }, [updateOverflow, hidden])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const observer = observerRef.current
    if (observer) {
      const nextChild = el.firstElementChild
      if (nextChild === observedChildRef.current) return
      if (observedChildRef.current && typeof observer.unobserve === 'function') {
        observer.unobserve(observedChildRef.current)
      }
      observedChildRef.current = nextChild
      if (nextChild) {
        observer.observe(nextChild)
      }
      updateOverflow()
      return
    }
    updateOverflow()
  }, [updateOverflow, children])

  const setRefs = useCallback((node) => {
    containerRef.current = node
    assignRef(ref, node)
  }, [ref])

  const handleBlur = (e) => {
    onBlur?.(e)
    if (e.target === e.currentTarget && e.relatedTarget !== e.currentTarget) {
      updateOverflow({ allowBlurDrop: true })
    }
  }

  const handleKeyDown = (e) => {
    onKeyDown?.(e)
    if (e.defaultPrevented) return
    if (e.altKey || e.ctrlKey || e.metaKey) return
    if (
      e.target !== e.currentTarget &&
      e.target instanceof Element &&
      e.target.closest(INTERACTIVE_SELECTOR)
    ) {
      return
    }

    const el = e.currentTarget
    const pageStep = el.clientHeight > 0
      ? Math.max(SCROLL_STEP, Math.floor(el.clientHeight * 0.9))
      : DEFAULT_PAGE_STEP

    switch (e.key) {
      case 'ArrowLeft':
        if (!canScrollX) return
        e.preventDefault()
        el.scrollLeft -= SCROLL_STEP
        return
      case 'ArrowRight':
        if (!canScrollX) return
        e.preventDefault()
        el.scrollLeft += SCROLL_STEP
        return
      case 'ArrowUp':
        if (!canScrollY) return
        e.preventDefault()
        el.scrollTop -= SCROLL_STEP
        return
      case 'ArrowDown':
        if (!canScrollY) return
        e.preventDefault()
        el.scrollTop += SCROLL_STEP
        return
      case 'PageUp':
        if (!canScrollY) return
        e.preventDefault()
        el.scrollTop -= pageStep
        return
      case 'PageDown':
        if (!canScrollY) return
        e.preventDefault()
        el.scrollTop += pageStep
        return
      case 'Home':
        e.preventDefault()
        if (canScrollY && (!canScrollX || el.scrollHeight > el.clientHeight || el.scrollWidth <= el.clientWidth)) {
          el.scrollTop = 0
        } else if (canScrollX) {
          el.scrollLeft = 0
        }
        return
      case 'End':
        e.preventDefault()
        if (canScrollY && (!canScrollX || el.scrollHeight > el.clientHeight || el.scrollWidth <= el.clientWidth)) {
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
        } else if (canScrollX) {
          el.scrollLeft = Math.max(0, el.scrollWidth - el.clientWidth)
        }
        return
      default:
        return
    }
  }

  const hasAccessibleName = Boolean(ariaLabel || ariaLabelledBy)
  const regionActive = isScrollable && hasAccessibleName

  return (
    <div
      ref={setRefs}
      hidden={hidden}
      role={regionActive ? 'region' : undefined}
      aria-label={regionActive ? ariaLabel : undefined}
      aria-labelledby={regionActive ? ariaLabelledBy : undefined}
      tabIndex={isScrollable ? 0 : undefined}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
      className={`relative ${OVERFLOW_CLASSES[normalizedOverflow]} rounded-sm focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400 focus-visible:outline-offset-2 ${className}`.trim()}
      {...props}
    >
      {children}
    </div>
  )
}
