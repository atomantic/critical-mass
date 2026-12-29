import { createContext, useContext, useEffect, useRef } from 'react'

const NOOP_REGISTER = () => () => {}
const NOOP = () => {}

export const FundLedgerHealthContext = createContext({
  registerFillsRefresh: NOOP_REGISTER,
  openReconcileDrawer: NOOP,
})

export function useFundLedgerHealth() {
  return useContext(FundLedgerHealthContext)
}

/**
 * Register the active fund route's fills reload callback so completing a
 * reconciliation action in the shared drawer refreshes the active view's fills.
 */
export function useRegisterFillsRefresh(handler) {
  const { registerFillsRefresh } = useFundLedgerHealth()
  const handlerRef = useRef(handler)
  useEffect(() => {
    handlerRef.current = handler
  })
  useEffect(() => {
    const invoke = () => handlerRef.current?.()
    return registerFillsRefresh(invoke)
  }, [registerFillsRefresh])
}
