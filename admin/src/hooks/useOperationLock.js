import { useCallback, useEffect, useRef } from 'react'

// Shared operation lock adapter hook for ledger reconciliation consumers.
//
// Keeps a ref synchronized with the latest `operationLock` prop so async
// handlers always read the current lock without re-creating callbacks, and
// provides a no-op release fallback when a component renders standalone
// outside ReconcileLedgerDrawer.
export function useOperationLock(operationLock, owner) {
  const operationLockRef = useRef(operationLock)

  useEffect(() => {
    operationLockRef.current = operationLock
  }, [operationLock])

  const acquire = useCallback(() => {
    if (!operationLockRef.current) return () => {}
    return operationLockRef.current.acquire(owner) || null
  }, [owner])

  const getGeneration = useCallback(
    () => operationLockRef.current?.getGeneration?.() ?? 0,
    [],
  )

  const hasLock = useCallback(
    () => Boolean(operationLockRef.current),
    [],
  )

  return { acquire, getGeneration, hasLock }
}

export default useOperationLock
