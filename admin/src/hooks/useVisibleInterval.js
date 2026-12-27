import { useEffect, useRef } from 'react'

/**
 * Runs a UI-only callback on an interval while the document tab is visible.
 *
 * Pauses the interval when `document.visibilityState === 'hidden'`, invokes the
 * latest callback immediately on visible mount or when returning to a visible
 * tab, and cleans up both the timer and `visibilitychange` listener on unmount
 * or when `intervalMs` changes.
 */
export function useVisibleInterval(callback, intervalMs) {
  const callbackRef = useRef(callback)
  useEffect(() => {
    callbackRef.current = callback
  }, [callback])

  useEffect(() => {
    let timer = null
    const run = () => callbackRef.current()
    const onVisibility = () => {
      clearInterval(timer)
      timer = null
      if (document.visibilityState === 'hidden') return
      run()
      // eslint-disable-next-line no-restricted-syntax -- UI-only timer, no network reads: shared visibility-gated interval
      timer = setInterval(run, intervalMs)
    }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [intervalMs])
}
