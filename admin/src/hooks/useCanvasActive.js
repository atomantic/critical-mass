import { useState, useEffect } from 'react'

const isDocumentVisible = () =>
  typeof document === 'undefined' || document.visibilityState !== 'hidden'

// How far outside the viewport a canvas stays mounted. Wide enough that a card
// is already rendered when it scrolls in, narrow enough that a long page of
// cards never holds more WebGL contexts than the browser allows (it evicts the
// oldest context past its limit, blanking that scene).
export const CANVAS_MOUNT_MARGIN = '300px'

/**
 * Returns `{ active, nearView }`. `active` is true while the element behind
 * `ref` intersects the viewport AND the document is visible, so decorative
 * WebGL canvases can stop rendering frames nobody can see. `nearView` is true
 * while the element is within `CANVAS_MOUNT_MARGIN` of the viewport: callers
 * mount their `<Canvas>` only then, so a canvas scrolled far away is unmounted
 * and its WebGL context released. Where IntersectionObserver is unavailable
 * only tab visibility is tracked (the element is assumed in view).
 * The element must be mounted together with the calling component.
 */
function useCanvasActive(ref) {
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === 'undefined'
  )
  const [tabVisible, setTabVisible] = useState(isDocumentVisible)
  const [nearView, setNearView] = useState(
    () => typeof IntersectionObserver === 'undefined'
  )

  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const latest = (set) => (entries) => {
      const entry = entries[entries.length - 1]
      if (entry) set(entry.isIntersecting)
    }
    const viewObserver = new IntersectionObserver(latest(setInView))
    const nearObserver = new IntersectionObserver(latest(setNearView), { rootMargin: CANVAS_MOUNT_MARGIN })
    viewObserver.observe(el)
    nearObserver.observe(el)
    return () => {
      viewObserver.disconnect()
      nearObserver.disconnect()
    }
  }, [ref])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onChange = () => setTabVisible(isDocumentVisible())
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  }, [])

  // An element in view is always near, even if the near observer lags a tick.
  return { active: inView && tabVisible, nearView: nearView || inView }
}

export default useCanvasActive
