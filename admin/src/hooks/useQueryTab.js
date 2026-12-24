import { useCallback, useContext, useEffect, useState } from 'react'
import { RouterContext } from '../lib/routerContext'

function readTabFromSearch(search, paramName, validIds, defaultTab) {
  const raw = new URLSearchParams(search || '').get(paramName)
  return raw && validIds.includes(raw) ? raw : defaultTab
}

function readTabFromWindow(paramName, validIds, defaultTab) {
  if (typeof window === 'undefined') return defaultTab
  return readTabFromSearch(window.location.search, paramName, validIds, defaultTab)
}

function buildNextUrl(paramName, tabId, defaultTab) {
  const url = new URL(window.location.href)
  if (tabId === defaultTab) url.searchParams.delete(paramName)
  else url.searchParams.set(paramName, tabId)
  return `${url.pathname}${url.search}${url.hash}`
}

/**
 * Persists a workspace tab selection in the URL query string (?tab=...)
 * without triggering BrowserRouter's unsaved-changes navigation blocker,
 * while staying synchronized with BrowserRouter location updates when mounted
 * inside a router.
 */
export function useQueryTab(validIds, defaultTab, paramName = 'tab') {
  const router = useContext(RouterContext)
  const [standaloneTab, setStandaloneTab] = useState(() => readTabFromWindow(paramName, validIds, defaultTab))

  const activeTab = router
    ? readTabFromSearch(router.location.search, paramName, validIds, defaultTab)
    : standaloneTab

  useEffect(() => {
    if (router) return
    const onPopState = () => {
      setStandaloneTab(readTabFromWindow(paramName, validIds, defaultTab))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [router, paramName, validIds, defaultTab])

  const setActiveTab = useCallback((nextTab) => {
    const resolved = validIds.includes(nextTab) ? nextTab : defaultTab
    if (typeof window === 'undefined') {
      if (!router) setStandaloneTab(resolved)
      return
    }
    const next = buildNextUrl(paramName, resolved, defaultTab)
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (router) {
      if (next !== current) router.navigate(next, { replace: true, skipBlocker: true })
    } else {
      setStandaloneTab(resolved)
      if (next !== current) window.history.replaceState(window.history.state, '', next)
    }
  }, [router, paramName, validIds, defaultTab])

  return [activeTab, setActiveTab]
}
