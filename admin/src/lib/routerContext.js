import { createContext, useContext, useLayoutEffect } from 'react'

export const RouterContext = createContext(null)

export function useRouter(hookName) {
  const router = useContext(RouterContext)
  if (!router) throw new Error(`${hookName} must be used within a <BrowserRouter>`)
  return router
}

export const useLocation = () => useRouter('useLocation').location
export const useNavigate = () => useRouter('useNavigate').navigate

export function scrollToRouteTarget(hash, { resetToTop = true } = {}) {
  if (hash && hash.length > 1) {
    const rawId = hash.slice(1)
    let decodedId = rawId
    try {
      decodedId = decodeURIComponent(rawId)
    } catch {
      // Keep raw fragment if percent-encoding is malformed.
    }
    const target = document.getElementById(decodedId) || (decodedId !== rawId ? document.getElementById(rawId) : null)
    if (target) {
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'instant', block: 'start' })
      }
      return true
    }
  }
  if (resetToTop && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  }
  return false
}

export function useUnsavedChanges(dirty) {
  const register = useContext(RouterContext)?.registerUnsavedChanges
  useLayoutEffect(() => {
    if (!dirty) return
    const unregister = register?.()
    const beforeUnload = (event) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      unregister?.()
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [dirty, register])
}
