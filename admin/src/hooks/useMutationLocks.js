import { useCallback, useRef, useState } from 'react'

// Shared synchronous mutation lock hook.
//
// React state alone cannot stop pre-render re-entry (rapid double clicks,
// repeated Enter presses, or cross-button clicks before React commits a
// disabled attribute). This hook tracks active mutation keys synchronously in a
// Set ref and mirrors them to React state for UI loading/disabled states,
// always releasing both in a `finally` block.
export function useMutationLocks() {
  const locksRef = useRef(new Set())
  const [busyKeys, setBusyKeys] = useState({})

  const isLocked = useCallback((key) => locksRef.current.has(key), [])

  const hasLock = useCallback((predicate) => {
    if (!predicate) return locksRef.current.size > 0
    for (const key of locksRef.current) {
      if (predicate(key)) return true
    }
    return false
  }, [])

  const isBusy = useCallback((key) => Boolean(busyKeys[key]), [busyKeys])

  const hasBusy = useCallback((predicate) => {
    const keys = Object.keys(busyKeys)
    if (!predicate) return keys.length > 0
    return keys.some(predicate)
  }, [busyKeys])

  const runLocked = useCallback((key, fn, { onLocked } = {}) => {
    if (locksRef.current.has(key)) {
      return onLocked?.()
    }
    locksRef.current.add(key)
    let result
    try {
      result = fn()
    } catch (err) {
      locksRef.current.delete(key)
      throw err
    }
    if (result && typeof result.then === 'function') {
      setBusyKeys(prev => (prev[key] ? prev : { ...prev, [key]: true }))
      return Promise.resolve(result).finally(() => {
        locksRef.current.delete(key)
        setBusyKeys(prev => {
          if (!prev[key]) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      })
    }
    locksRef.current.delete(key)
    return result
  }, [])

  return { isLocked, hasLock, isBusy, hasBusy, runLocked }
}

export default useMutationLocks
