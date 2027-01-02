import { createContext, useContext, useLayoutEffect } from 'react'

export const RouterContext = createContext(null)

export function useRouter(hookName) {
  const router = useContext(RouterContext)
  if (!router) throw new Error(`${hookName} must be used within a <BrowserRouter>`)
  return router
}

export const useLocation = () => useRouter('useLocation').location
export const useNavigate = () => useRouter('useNavigate').navigate

export const DEFAULT_HASH_TARGET_TIMEOUT_MS = 5000

export function findRouteHashTarget(hash) {
  if (!hash || hash.length <= 1) return null
  const rawId = hash.slice(1)
  let decodedId = rawId
  try {
    decodedId = decodeURIComponent(rawId)
  } catch {
    // Keep raw fragment if percent-encoding is malformed.
  }
  return document.getElementById(decodedId) || (decodedId !== rawId ? document.getElementById(rawId) : null)
}

export function scrollToRouteTarget(hash, { resetToTop = true } = {}) {
  const target = findRouteHashTarget(hash)
  if (target) {
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'instant', block: 'start' })
    }
    return true
  }
  if (resetToTop && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  }
  return false
}

export function waitForRouteHashTarget(hash, { root, timeoutMs = DEFAULT_HASH_TARGET_TIMEOUT_MS } = {}) {
  if (!hash || hash.length <= 1) return null
  let cancelled = false
  let observer = null
  let timer = null

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    if (observer) {
      observer.disconnect()
      observer = null
    }
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
  }

  const tryScroll = () => {
    if (cancelled) return false
    const target = findRouteHashTarget(hash)
    if (!target) return false
    cancel()
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'instant', block: 'start' })
    }
    return true
  }

  if (tryScroll()) return null

  const observeRoot = root || document.body || document.documentElement
  if (typeof MutationObserver === 'function' && observeRoot) {
    observer = new MutationObserver(() => {
      tryScroll()
    })
    observer.observe(observeRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['id'],
    })
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = window.setTimeout(cancel, timeoutMs)
  }

  return cancel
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
