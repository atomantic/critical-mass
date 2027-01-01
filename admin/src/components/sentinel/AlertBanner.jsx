import RetryBanner from '../ui/RetryBanner'
import Button from '../ui/Button'
import { plural } from '../../utils/plural.mjs'
import { countExposedRunningFunds, countRunningActiveFunds } from '../../utils/sentinelFundMatcher.mjs'
import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { Link } from '../../lib/router'
import { apiPost } from '../../utils/apiClient'
import { useSentinelContext } from './SentinelContext'
import SentinelProvider from './SentinelProvider'

const EMPTY_FUNDS = Object.freeze([])

/**
 * Compact alert banner shown globally when critical/warning sentinel alerts are active.
 * Keyboard-accessible link that navigates to /sentinel.
 */
function AlertBannerContent({ funds = EMPTY_FUNDS }) {
  const { banner, registerBanner, subscribeBannerData } = useSentinelContext()
  const [dismissError, setDismissError] = useState(null)
  const [politeAnnouncement, setPoliteAnnouncement] = useState({ text: '', revision: 0 })
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState({ text: '', revision: 0 })
  const alertSnapshot = useRef({ initialized: false, alerts: [], totalCount: 0, criticalCount: 0, warningCount: 0 })
  const bannerRef = useRef(null)
  const [dismissing, setDismissing] = useState(false)
  const dismissingRef = useRef(false)

  // React runs a ref cleanup before it removes the node, so focus that would
  // fall to <body> with the banner (or its button) moves to the main content.
  const keepFocusOnRemoval = node => () => {
    if (node?.contains(document.activeElement)) document.getElementById('main-content')?.focus()
  }
  const setBannerNode = useCallback(node => {
    bannerRef.current = node
    const release = keepFocusOnRemoval(node)
    return () => {
      release()
      bannerRef.current = null
    }
  }, [])
  const setDismissNode = useCallback(node => keepFocusOnRemoval(node), [])

  const announce = useCallback(({
    alerts: nextAlerts,
    totalCount: nextTotalCount = nextAlerts.length,
    criticalCount: nextCriticalCount,
    warningCount: nextWarningCount,
    failed,
  }) => {
    // A new owned read reconciled the list, so an earlier dismissal failure is stale.
    setDismissError(null)
    if (failed) return
    const previous = alertSnapshot.current
    const effectiveTotal = Math.max(nextTotalCount, nextAlerts.length)
    if (effectiveTotal === 0) {
      if (previous.initialized && previous.totalCount > 0) {
        const message = `All ${plural(previous.totalCount, 'active Sentinel alert')} cleared.`
        const urgent = previous.criticalCount > 0 || previous.alerts.some(alert => alert.severity === 'critical')
        setAssertiveAnnouncement(current => ({ text: urgent ? message : '', revision: current.revision + 1 }))
        setPoliteAnnouncement(current => ({ text: urgent ? '' : message, revision: current.revision + 1 }))
      }
      alertSnapshot.current = { initialized: true, alerts: [], totalCount: 0, criticalCount: 0, warningCount: 0 }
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
    const criticalCount = nextCriticalCount ?? nextAlerts.filter(alert => alert.severity === 'critical').length
    const warningCount = nextWarningCount ?? nextAlerts.filter(alert => alert.severity === 'warning').length
    const countsChanged = previous.initialized && (
      previous.totalCount !== effectiveTotal
      || previous.criticalCount !== criticalCount
      || previous.warningCount !== warningCount
    )
    // A capped slice may omit still-active alerts when the severity/page changes.
    // Only complete snapshots establish ID-level removals; otherwise announce
    // at most the authoritative decline in the total active count.
    const removedCount = previous.totalCount === previous.alerts.length && effectiveTotal === nextAlerts.length
      ? removed.length
      : Math.min(removed.length, Math.max(0, previous.totalCount - effectiveTotal))
    if (changed.length || removedCount || countsChanged || (!previous.initialized && effectiveTotal > 0)) {
      const summary = [
        criticalCount && `${plural(criticalCount, 'critical alert')}`,
        warningCount && `${plural(warningCount, 'warning')}`,
      ].filter(Boolean).join(' and ')
      const titles = changed.slice(0, 3).map(alert => alert.title).filter(Boolean).join('; ')
      const additionalTitles = Math.max(0, changed.length - 3)
      const changes = [
        removedCount && `${plural(removedCount, 'alert')} cleared`,
        `${summary}${titles ? `: ${titles}${additionalTitles ? `, and ${additionalTitles} more` : ''}` : ''}`,
      ].filter(Boolean).join('. ')
      const message = `${changes}. View details in Sentinel.`
      const urgent = changed.some(alert => alert.severity === 'critical')
        || (removedCount > 0 && removed.some(alert => alert.severity === 'critical'))
        || criticalCount > previous.criticalCount
        || (criticalCount > 0 && previous.alerts.length === 0 && changed.length > 0)
        || (previous.initialized && previous.criticalCount !== criticalCount)
      setAssertiveAnnouncement(current => ({ text: urgent ? message : '', revision: current.revision + 1 }))
      setPoliteAnnouncement(current => ({ text: urgent ? '' : message, revision: current.revision + 1 }))
    }
    alertSnapshot.current = { initialized: true, alerts: nextAlerts, totalCount: effectiveTotal, criticalCount, warningCount }
  }, [])

  useLayoutEffect(() => registerBanner(), [registerBanner])
  useEffect(() => subscribeBannerData(announce), [subscribeBannerData, announce])

  const activeAlerts = banner.alerts
  const bannerCount = Math.max(banner.totalCount ?? activeAlerts.length, activeAlerts.length)
  const detailsUnavailable = banner.detailsUnavailable
  const loading = banner.loading
  const reload = banner.reload
  const loadError = dismissError
    || (banner.error || banner.failed ? 'Sentinel alerts unavailable.' : null)
  const visible = bannerCount > 0 || detailsUnavailable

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
    if (dismissingRef.current) return
    dismissingRef.current = true
    setDismissing(true)
    try {
      // Dismiss all active critical and warning alerts within the active window, not just the capped preview slice.
      const result = await apiPost('/api/sentinel/dismiss-all', { scope: 'active-banner' })
      await reload()
      setDismissError(result.ok ? null : 'Could not dismiss alerts.')
    } finally {
      dismissingRef.current = false
      setDismissing(false)
    }
  }
  // The slot is always rendered as a zero-height anchor so alerts that arrive
  // after the first paint never push <main> down. The banner itself is fixed
  // to the bottom edge (beneath the toast stack, z-50) rather than floating
  // over the top of <main>, where it would cover the first row of content.
  // The list is newest first. A critical alert always wins the headline and the
  // colour, even when a burst of newer warnings sits in front of it.
  const criticalHeadline = activeAlerts.find(a => a.severity === 'critical')
  // The dashboard may have loaded only newer warnings. Never downgrade a
  // server-reported critical alert or use a warning title under an ALERT label.
  const hasCritical = Boolean(criticalHeadline || banner.criticalCount > 0)
  const headline = hasCritical ? criticalHeadline : activeAlerts[0]
  const headlineText = headline?.title || (hasCritical
    ? 'Critical alert details not loaded.'
    : 'Active alert details unavailable.')
  const exposureUnverified = Boolean(
    detailsUnavailable || banner.failed || banner.error || banner.alertsFresh === false,
  )
  const exposureSummary = useMemo(() => {
    if (exposureUnverified || activeAlerts.length === 0 || !Array.isArray(funds) || funds.length === 0) {
      return { count: 0, isPartial: false }
    }
    const count = countExposedRunningFunds(activeAlerts, funds)
    if (count === 0) return { count: 0, isPartial: false }
    const totalRunning = countRunningActiveFunds(funds)
    const alertsIncomplete = banner.alertsComplete === false || activeAlerts.length < bannerCount
    return {
      count,
      isPartial: alertsIncomplete && count < totalRunning,
    }
  }, [exposureUnverified, activeAlerts, funds, banner.alertsComplete, bannerCount])

  return (
    <>
    <div data-testid="alert-banner-slot" className="h-0">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only"><span key={politeAnnouncement.revision}>{politeAnnouncement.text}</span></div>
      <div role="alert" aria-live="assertive" aria-atomic="true" className="sr-only"><span key={assertiveAnnouncement.revision}>{assertiveAnnouncement.text}</span></div>
    </div>
    {visible && <section
      aria-label="Sentinel alerts"
      ref={setBannerNode}
      className={`fixed inset-x-0 bottom-0 z-40 flex flex-wrap md:flex-nowrap items-center gap-x-2 gap-y-1.5 px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-sm w-full shadow-lg ${
        hasCritical
          ? 'bg-red-900/90 border-t border-red-700 text-red-100'
          : 'bg-yellow-900/90 border-t border-yellow-700 text-yellow-100'
      }`}
    >
    {/* Below md the actions share this row only while the link keeps 16rem, so the headline stays readable. */}
    <Link to="/sentinel" className="flex flex-wrap md:flex-nowrap items-center gap-x-2 gap-y-1 min-w-0 grow basis-64 md:basis-0">
      <span className="inline-flex items-center gap-2 min-w-0 grow basis-48">
        <span className="font-bold shrink-0">
          {hasCritical ? 'ALERT' : 'WARNING'}
        </span>
        <span className="truncate">
          {headlineText}
          {loadError && <span role="alert"> {loadError}</span>}
          {headline && bannerCount > 1 && ` (+${bannerCount - 1} more)`}
          {!headline && bannerCount > 0 && ` (${plural(bannerCount, 'active alert')})`}
        </span>
      </span>
      {exposureSummary.count > 0 && (
        <span
          title={exposureSummary.isPartial
            ? `Based on ${activeAlerts.length} of ${bannerCount} active alerts loaded`
            : undefined}
          className={`ml-auto shrink-0 max-w-full truncate px-2.5 py-0.5 rounded-full text-xs font-medium border ${
            hasCritical
              ? 'bg-red-950/80 text-red-100 border-red-400/40'
              : 'bg-yellow-950/80 text-yellow-100 border-yellow-400/40'
          }`}
        >
          {exposureSummary.isPartial
            ? `At least ${plural(exposureSummary.count, 'running fund')} exposed`
            : `${plural(exposureSummary.count, 'running fund')} exposed`}
        </span>
      )}
      <span className={`${exposureSummary.count > 0 ? '' : 'ml-auto '}hidden md:inline text-xs opacity-75 shrink-0`}>View details</span>
    </Link>
    {activeAlerts.length > 0 && <Button
      ref={setDismissNode}
      variant="outline"
      size="inline"
      touchTarget="always"
      onClick={dismissAll}
      loading={dismissing}
      loadingLabel="Dismissing..."
      className="shrink-0 ml-auto md:ml-0 px-3 text-xs font-medium underline hover:no-underline"
    >
      {`Dismiss all (${bannerCount})`}
    </Button>}
    {loadError && (
      <RetryBanner
        variant="inline"
        className="shrink-0"
        role="group"
        onRetry={reload}
        retrying={loading}
        retryingLabel="Loading..."
        buttonVariant="link"
        size="compact"
        touchTarget="always"
      />
    )}
    </section>}
    </>
  )
}

export default function AlertBanner({ funds = EMPTY_FUNDS } = {}) {
  const context = useSentinelContext()
  if (!context) {
    return (
      <SentinelProvider>
        <AlertBannerContent funds={funds} />
      </SentinelProvider>
    )
  }
  return <AlertBannerContent funds={funds} />
}
