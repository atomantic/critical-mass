import { createContext, useContext, useEffect, useRef } from 'react'

const NOOP_REGISTER = () => () => {}

export const FundConnectivityContext = createContext({
  shellBannerActive: false,
  statusError: null,
  registerRetry: NOOP_REGISTER,
})

export function useFundConnectivity() {
  return useContext(FundConnectivityContext)
}

/**
 * Register a page-level retry callback to run alongside the shell's unified
 * "Retry connection" action.
 */
export function useRegisterFundRetry(handler) {
  const { registerRetry } = useFundConnectivity()
  const handlerRef = useRef(handler)
  useEffect(() => {
    handlerRef.current = handler
  })
  useEffect(() => {
    const invoke = () => handlerRef.current?.()
    return registerRetry(invoke)
  }, [registerRetry])
}
