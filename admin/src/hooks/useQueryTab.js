import { useCallback, useEffect, useState } from 'react'

function readTabFromUrl(paramName, validIds, defaultTab) {
  if (typeof window === 'undefined') return defaultTab
  const raw = new URLSearchParams(window.location.search).get(paramName)
  return raw && validIds.includes(raw) ? raw : defaultTab
}

function writeTabToUrl(paramName, tabId, defaultTab) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (tabId === defaultTab) url.searchParams.delete(paramName)
  else url.searchParams.set(paramName, tabId)
  const next = `${url.pathname}${url.search}${url.hash}`
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
  if (next !== current) {
    window.history.replaceState(window.history.state, '', next)
  }
}

/**
 * Persists a workspace tab selection in the URL query string (?tab=...)
 * without triggering BrowserRouter's unsaved-changes navigation blocker.
 */
export function useQueryTab(validIds, defaultTab, paramName = 'tab') {
  const [activeTab, setActiveTabState] = useState(() => readTabFromUrl(paramName, validIds, defaultTab))

  useEffect(() => {
    const onPopState = () => {
      setActiveTabState(readTabFromUrl(paramName, validIds, defaultTab))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [paramName, validIds, defaultTab])

  const setActiveTab = useCallback((nextTab) => {
    const resolved = validIds.includes(nextTab) ? nextTab : defaultTab
    setActiveTabState(resolved)
    writeTabToUrl(paramName, resolved, defaultTab)
  }, [paramName, validIds, defaultTab])

  return [activeTab, setActiveTab]
}
