import { useEffect, useState } from 'react'

// One shared 1s clock for every mounted consumer: a single interval that exists
// only while at least one subscriber is mounted. Consumers re-render on their own,
// so a ticking age never re-renders the (memoized) table around it.
const CLOCK_MS = 1000
const listeners = new Set()
let timer = null

const subscribe = (listener) => {
  listeners.add(listener)
  if (!timer) {
    // eslint-disable-next-line no-restricted-syntax -- UI-only timer, no network reads: shared elapsed-time clock
    timer = setInterval(() => {
      const now = Date.now()
      for (const l of listeners) l(now)
    }, CLOCK_MS)
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      clearInterval(timer)
      timer = null
    }
  }
}

/** Current time in ms, updated every second while mounted. */
export function useNow() {
  const [now, setNow] = useState(Date.now)
  useEffect(() => subscribe(setNow), [])
  return now
}
