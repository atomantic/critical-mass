import RetryBanner from '../ui/RetryBanner'
import { plural } from '../../utils/plural.mjs'
import { isActiveSentinelAlert } from '../../../../shared/sentinel-alert-window.mjs'
import { useState, useCallback, useLayoutEffect, useRef } from 'react'
import { Link } from '../../lib/router'
import { apiGet, apiPost } from '../../utils/apiClient'
import { completePagedItems } from '../../utils/pagedList.mjs'
import { useOwnedResource } from '../../hooks/useOwnedResource'

const EMPTY_ALERTS = []

/**
 * Compact alert banner shown globally when critical/warning sentinel alerts are active.
 * Keyboard-accessible link that navigates to /sentinel.
 */
export default function AlertBanner() {
  const [dismissError, setDismissError] = useState(null)
  const [politeAnnouncement, setPoliteAnnouncement] = useState({ text: '', revision: 0 })
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState({ text: '', revision: 0 })
  const alertSnapshot = useRef({ initialized: false, alerts: [] })
  const bannerRef = useRef(null)
  const [dismissing, setDismissing] = useState(false)
  // Status first; the alerts read only follows when Sentinel is enabled and
  // reports live alerts. A failed alerts read keeps the banner up with an
  // "details unavailable" headline (detailsUnavailable) rather than failing the
  // whole read, since status already reported live alerts. A failed status read
  // alone never raises the banner: with nothing known to be active there is
  // nothing to warn about.
  const readAlerts = useCallback(async ({ signal } = {}) => {
    const status = await apiGet('/api/sentinel/status', { signal })
    if (!status.ok || signal?.aborted) return { ok: false, error: 'Status unavailable' }
    const { data } = status
    if (data.config?.enabled === false || !(data.criticalAlerts > 0 || data.warningAlerts > 0)) {
      return { ok: true, data: { alerts: [], detailsUnavailable: false } }
    }
    try {
      const page = await apiGet('/api/sentinel/alerts', { signal })
      if (!page.ok) throw new Error('Alerts unavailable')
      const items = await completePagedItems('/api/sentinel/alerts', page.data, { signal })
      const alerts = items.filter(a => isActiveSentinelAlert(a) && (a.severity === 'critical' || a.severity === 'warning'))
      return { ok: true, data: { alerts, detailsUnavailable: false } }
    } catch (error) {
      if (signal?.aborted) throw error
      // Status reported live alerts but their details are unreadable: keep the
      // last known alerts and announce nothing, since only a successful read may
      // confirm that alerts cleared.
      return {
        ok: true,
        data: { alerts: alertSnapshot.current.alerts, detailsUnavailable: true, failed: true },
      }
    }
  }, [])

  const announce = useCallback(({ alerts: nextAlerts, failed }) => {
    // A new owned read reconciled the list, so an earlier dismissal failure is stale.
    setDismissError(null)
    if (failed) return
    const previous = alertSnapshot.current
    if (nextAlerts.length === 0) {
      if (previous.initialized && previous.alerts.length) {
        const message = `All ${plural(previous.alerts.length, 'active Sentinel alert')} cleared.`
        const urgent = previous.alerts.some(alert => alert.severity === 'critical')
        setAssertiveAnnouncement(current => ({ text: urgent ? message : '', revision: current.revision + 1 }))
        setPoliteAnnouncement(current => ({ text: urgent ? '' : message, revision: current.revision + 1 }))
      }
      alertSnapshot.current = { initialized: true, alerts: [] }
      return
    }
    let changed
    let removed = []
    if (previous.initialized) {
      const before = new Map(previous.alerts.map((alert, index) => [alert.id ?? `${alert.title}-${index}`, alert]))
      const after = new Map(nextAlerts.map((alert, index) => [alert.id ?? `${alert.title}-${index}`, alert]))
      changed = [...after].filter(([id, alert]) => {
        const old = before.get(id)
        return !old || old.severity !== alert.severity
      }).map(([, alert]) => alert)
      removed = [...before].filter(([id]) => !after.has(id)).map(([, alert]) => alert)
    } else {
      changed = nextAlerts
    }
    if (changed.length || removed.length) {
      const criticalCount = nextAlerts.filter(alert => alert.severity === 'critical').length
      const warningCount = nextAlerts.filter(alert => alert.severity === 'warning').length
      const summary = [
        criticalCount && `${plural(criticalCount, 'critical alert')}`,
        warningCount && `${plural(warningCount, 'warning')}`,
      ].filter(Boolean).join(' and ')
      const titles = changed.slice(0, 3).map(alert => alert.title).filter(Boolean).join('; ')
      const additionalTitles = Math.max(0, changed.length - 3)
      const changes = [
        removed.length && `${plural(removed.length, 'alert')} cleared`,
        `${summary}${titles ? `: ${titles}${additionalTitles ? `, and ${additionalTitles} more` : ''}` : ''}`,
      ].filter(Boolean).join('. ')
      const message = `${changes}. View details in Sentinel.`
      const urgent = changed.some(alert => alert.severity === 'critical') || removed.some(alert => alert.severity === 'critical')
      setAssertiveAnnouncement(current => ({ text: urgent ? message : '', revision: current.revision + 1 }))
      setPoliteAnnouncement(current => ({ text: urgent ? '' : message, revision: current.revision + 1 }))
    }
    alertSnapshot.current = { initialized: true, alerts: nextAlerts }
  }, [])

  // Re-read when the gateway reports a new alert or a status change (dismiss,
  // clear) rather than on a timer (#1880). The hook sequences overlapping reads
  // so the newest one wins.
  const { data, error, loading, reload } = useOwnedResource(readAlerts, {
    key: 'sentinel-alert-banner',
    errorMessage: 'Sentinel alerts unavailable.',
    onData: announce,
    events: ['sentinel:alert', 'sentinel:status'],
    rooms: ['sentinel'],
    minIntervalMs: 3000,
  })
  const activeAlerts = data?.alerts ?? EMPTY_ALERTS
  const detailsUnavailable = Boolean(data?.detailsUnavailable)
  const loadError = dismissError
    || (error || data?.failed ? 'Sentinel alerts unavailable.' : null)
  const visible = activeAlerts.length > 0 || detailsUnavailable

  // The banner is fixed (out of flow), so reserve its height as body padding
  // and publish --alert-banner-height while visible; otherwise it covers the
  // last rows of the page and bottom-right toasts overlap its action controls.
  // A layout effect applies it in the banner's own commit, so no frame (or
  // test observing the committed banner) sees the banner without its offset.
  useLayoutEffect(() => {
    if (!visible) return undefined
    const prevPadding = document.body.style.paddingBottom
    const prevHeightVar = document.documentElement.style.getPropertyValue('--alert-banner-height')
    const syncHeight = () => {
      const height = bannerRef.current?.offsetHeight || 40
      document.body.style.paddingBottom = `${height}px`
      document.documentElement.style.setProperty('--alert-banner-height', `${height}px`)
    }
    syncHeight()
    let observer
    if (typeof ResizeObserver !== 'undefined' && bannerRef.current) {
      observer = new ResizeObserver(syncHeight)
      observer.observe(bannerRef.current)
    }
    return () => {
      observer?.disconnect()
      document.body.style.paddingBottom = prevPadding
      if (prevHeightVar) document.documentElement.style.setProperty('--alert-banner-height', prevHeightVar)
      else document.documentElement.style.removeProperty('--alert-banner-height')
    }
  }, [visible])

  const dismissAll = async () => {
    setDismissing(true)
    try {
      // Only the alerts the banner counts: older alerts outside the window were never shown here.
      const result = await apiPost('/api/sentinel/dismiss-all', { ids: activeAlerts.map(alert => alert.id) })
      await reload()
      setDismissError(result.ok ? null : 'Could not dismiss alerts.')
    } finally {
      setDismissing(false)
    }
  }
  // The slot is always rendered as a zero-height anchor so alerts that arrive
  // after the first paint never push <main> down. The banner itself is fixed
  // to the bottom edge (beneath the toast stack, z-50) rather than floating
  // over the top of <main>, where it would cover the first row of content.
  // The list is newest first. A critical alert always wins the headline and the
  // colour, even when a burst of newer warnings sits in front of it.
  const headline = activeAlerts.find(a => a.severity === 'critical') || activeAlerts[0]
  const hasCritical = headline?.severity === 'critical'

  return (
    <>
    <div data-testid="alert-banner-slot" className="h-0">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only"><span key={politeAnnouncement.revision}>{politeAnnouncement.text}</span></div>
      <div role="alert" aria-live="assertive" aria-atomic="true" className="sr-only"><span key={assertiveAnnouncement.revision}>{assertiveAnnouncement.text}</span></div>
    </div>
    {visible && <div
      ref={bannerRef}
      className={`fixed inset-x-0 bottom-0 z-40 inline-flex items-center gap-2 px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-sm w-full shadow-lg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-0 ${
        hasCritical
          ? 'bg-red-900/90 border-t border-red-700 text-red-100 focus-visible:ring-white'
          : 'bg-yellow-900/90 border-t border-yellow-700 text-yellow-100 focus-visible:ring-white'
      }`}
    >
    <Link to="/sentinel" className="inline-flex items-center gap-2 min-w-0 flex-1">
      <span className="font-bold shrink-0">
        {hasCritical ? 'ALERT' : 'WARNING'}
      </span>
      <span className="truncate">
        {headline?.title || 'Active alert details unavailable.'}
        {loadError && <span role="alert"> {loadError}</span>}
        {activeAlerts.length > 1 && ` (+${activeAlerts.length - 1} more)`}
      </span>
      <span className="ml-auto text-xs opacity-75 shrink-0">View details</span>
    </Link>
    {/* eslint-disable-next-line no-restricted-syntax -- banner dismiss link */}
    {activeAlerts.length > 0 && <button
      type="button"
      onClick={dismissAll}
      disabled={dismissing}
      className="shrink-0 min-h-11 px-3 text-xs font-medium underline hover:no-underline disabled:opacity-50"
    >
      {dismissing ? 'Dismissing...' : `Dismiss all (${activeAlerts.length})`}
    </button>}
    {loadError && (
      <RetryBanner
        variant="inline"
        role="group"
        onRetry={reload}
        retrying={loading}
        retryingLabel="Loading..."
        buttonVariant="link"
        size="compact"
        touchTarget="always"
      />
    )}
    </div>}
    </>
  )
}
