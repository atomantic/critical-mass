import { useCallback, useRef, useSyncExternalStore } from 'react'

const noopSubscribe = () => () => {}

export function shallowEqual(a, b) {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !Object.is(a[key], b[key])) return false
  }
  return true
}

/**
 * Subscribe to a selected slice of the UpDown indicator store via useSyncExternalStore.
 * Re-renders the calling component only when the selected slice changes according to `isEqual`.
 */
export function useIndicatorSelector(subscribe, getSnapshot, selector, isEqual = Object.is) {
  const cacheRef = useRef({ initialized: false, value: undefined })
  const selectorRef = useRef(selector)
  const isEqualRef = useRef(isEqual)
  selectorRef.current = selector
  isEqualRef.current = isEqual

  const getSelected = useCallback(() => {
    const raw = getSnapshot ? getSnapshot() : null
    const next = selectorRef.current(raw)
    if (cacheRef.current.initialized && isEqualRef.current(cacheRef.current.value, next)) {
      return cacheRef.current.value
    }
    cacheRef.current = { initialized: true, value: next }
    return next
  }, [getSnapshot])

  return useSyncExternalStore(subscribe || noopSubscribe, getSelected)
}

export default useIndicatorSelector
