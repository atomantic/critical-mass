import { useCallback } from 'react'

// Callback ref that publishes a sticky bar's height on the root element while it
// is mounted. index.css turns it into scroll padding so a focused control is not
// scrolled underneath the bar (WCAG 2.4.11).
export function useStickyHeight(property) {
  return useCallback(node => {
    if (!node) return undefined
    const root = document.documentElement
    const publish = () => root.style.setProperty(property, `${node.offsetHeight}px`)
    publish()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish)
    observer?.observe(node)
    return () => {
      observer?.disconnect()
      root.style.setProperty(property, '0px')
    }
  }, [property])
}
