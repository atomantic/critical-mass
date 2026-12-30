import { useCallback, useLayoutEffect, useState } from 'react'

const ZERO = { width: 0, height: 0 }

// Content-box size: the client box minus padding, so charts inside padded cards fit.
function contentSize(node) {
  const style = getComputedStyle(node)
  const pad = (a, b) => (parseFloat(style[a]) || 0) + (parseFloat(style[b]) || 0)
  return {
    width: node.clientWidth - pad('paddingLeft', 'paddingRight'),
    height: node.clientHeight - pad('paddingTop', 'paddingBottom'),
  }
}

/**
 * Tracks an element's content-box size. Returns a callback ref (so swapping the measured
 * element between placeholder and chart branches keeps observing the live one) and
 * the latest { width, height }; both are 0 until the element mounts.
 */
export function useElementSize() {
  const [node, setNode] = useState(null)
  const [size, setSize] = useState(ZERO)
  const ref = useCallback((el) => setNode(el), [])

  useLayoutEffect(() => {
    if (!node) return undefined
    const measure = () => {
      const next = contentSize(node)
      setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [node])

  return [ref, size]
}

// Pointer position relative to a measured DOMRect (avoids per-raw-event layout reads).
export function pointInRect(clientX, clientY, rect) {
  return [clientX - rect.left, clientY - rect.top]
}

// Pointer position relative to the element the handler is attached to.
export function localPoint(event) {
  return pointInRect(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
}

// Clip-path ids must be valid url(#…) fragments; React ids may contain other characters.
export const svgId = (prefix, reactId) => `${prefix}-${reactId.replace(/[^\w-]/g, '')}`
