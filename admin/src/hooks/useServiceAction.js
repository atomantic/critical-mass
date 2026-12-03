import { useCallback, useRef, useState } from 'react'

export default function useServiceAction(fn, { onDone } = {}) {
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const run = useCallback(async (...args) => {
    // A second call can arrive before React commits the disabled button.
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      const result = await fn(...args)
      await onDone?.(result)
      return result
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }, [fn, onDone])

  return { run, busy }
}
