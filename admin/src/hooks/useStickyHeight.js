import { useCallback } from 'react'

// A bar that mounts or grows scrolls nothing by itself, so it can land on the
// field being edited. scrollIntoView honours the padding published below.
function revealFocus(bar) {
  const focused = document.activeElement
  // contains(bar) covers <body> and the main landmark.
  if (!focused || focused.contains(bar) || bar.contains(focused)) return
  const barBox = bar.getBoundingClientRect()
  const box = focused.getBoundingClientRect()
  if (box.top < barBox.bottom && box.bottom > barBox.top) focused.scrollIntoView({ block: 'nearest' })
}

// Callback ref that publishes a sticky bar's height on the root element while it
// is mounted. index.css turns it into scroll padding so a focused control is not
// scrolled underneath the bar (WCAG 2.4.11).
export function useStickyHeight(property) {
  return useCallback(node => {
    if (!node) return undefined
    const root = document.documentElement
    const publish = () => {
      root.style.setProperty(property, `${node.offsetHeight}px`)
      revealFocus(node)
    }
    publish()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish)
    observer?.observe(node)
    // A shorter window moves a stuck bar without resizing it.
    window.addEventListener('resize', publish)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', publish)
      root.style.setProperty(property, '0px')
    }
  }, [property])
}
