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

const SCROLL_EDGE_EPSILON = 1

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

function measureHorizontalEdges(el, canScrollX) {
  if (!el || !canScrollX) return { left: false, right: false }
  const { scrollWidth, clientWidth, scrollLeft } = el
  if (scrollWidth <= clientWidth + SCROLL_EDGE_EPSILON) {
    return { left: false, right: false }
  }
  return {
    left: scrollLeft > SCROLL_EDGE_EPSILON,
    right: scrollLeft + clientWidth < scrollWidth - SCROLL_EDGE_EPSILON,
  }
}

function getHorizontalEdgeMask({ left, right }) {
  if (left && right) {
    return 'linear-gradient(to right, transparent 0, black 20px, black calc(100% - 20px), transparent 100%)'
  }
  if (right) {
    return 'linear-gradient(to right, black 0, black calc(100% - 24px), transparent 100%)'
  }
  if (left) {
    return 'linear-gradient(to right, transparent 0, black 24px, black 100%)'
  }
  return undefined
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
  style,
  onKeyDown,
  onBlur,
  onScroll,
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
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false })

  const normalizedOverflow = OVERFLOW_CLASSES[overflow] ? overflow : 'x'
  const canScrollX = normalizedOverflow === 'x' || normalizedOverflow === 'both'
  const canScrollY = normalizedOverflow === 'y' || normalizedOverflow === 'both'

  const updateScrollEdges = useCallback((el = containerRef.current) => {
    if (!el) return
    const next = measureHorizontalEdges(el, canScrollX)
    setScrollEdges((prev) => (prev.left === next.left && prev.right === next.right ? prev : next))
  }, [canScrollX])

  const updateOverflow = useCallback(({ allowBlurDrop = false } = {}) => {
    if (hidden) return
    const el = containerRef.current
    if (!el) return
    const next = measureOverflow(el, normalizedOverflow)
    updateScrollEdges(el)
    // Preserve focus if the user resizes the viewport while focused on the region itself.
    if (!next && !allowBlurDrop && typeof document !== 'undefined' && document.activeElement === el) {
      return
    }
    setIsScrollable((prev) => (prev === next ? prev : next))
  }, [hidden, normalizedOverflow, updateScrollEdges])

  useEffect(() => {
    if (hidden) {
      observerRef.current = null
      observedChildRef.current = null
      return undefined
    }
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
    if (hidden) return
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
  }, [updateOverflow, children, hidden])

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

  const handleScroll = (e) => {
    onScroll?.(e)
    if (canScrollX && e.target === e.currentTarget) {
      updateScrollEdges(e.currentTarget)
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
  const hasHorizontalOverflow = canScrollX && (scrollEdges.left || scrollEdges.right)
  const edgeMask = hasHorizontalOverflow ? getHorizontalEdgeMask(scrollEdges) : undefined
  const mergedStyle = edgeMask
    ? { ...style, maskImage: edgeMask, WebkitMaskImage: edgeMask }
    : style

  return (
    <>
      <div
        ref={setRefs}
        hidden={hidden}
        role={regionActive ? 'region' : undefined}
        aria-label={regionActive ? ariaLabel : undefined}
        aria-labelledby={regionActive ? ariaLabelledBy : undefined}
        tabIndex={isScrollable ? 0 : undefined}
        data-scroll-left={scrollEdges.left ? 'true' : undefined}
        data-scroll-right={scrollEdges.right ? 'true' : undefined}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        onScroll={handleScroll}
        style={mergedStyle}
        className={`relative ${OVERFLOW_CLASSES[normalizedOverflow]} rounded-sm focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400 focus-visible:outline-offset-2 ${className}`.trim()}
        {...props}
      >
        {children}
      </div>
      {!hidden && hasHorizontalOverflow && (
        <div
          aria-hidden="true"
          data-scroll-cue="true"
          className="mt-1.5 flex items-center justify-end gap-1 px-1 text-2xs text-gray-400 select-none md:hidden"
        >
          <span>
            {scrollEdges.left && scrollEdges.right
              ? '← Swipe to scroll →'
              : scrollEdges.right
                ? 'Swipe to scroll →'
                : '← Swipe to scroll'}
          </span>
        </div>
      )}
    </>
  )
}
