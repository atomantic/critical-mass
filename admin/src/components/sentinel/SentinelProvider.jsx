import { useCallback, useMemo, useRef, useState } from 'react'
import { isActiveSentinelAlert } from '../../../../shared/sentinel-alert-window.mjs'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { apiGet } from '../../utils/apiClient'
import { completePagedItems } from '../../utils/pagedList.mjs'
import {
  ACTIVE_BANNER_ALERTS_URL,
  ALERTS_URL,
  SENTINEL_EVENTS,
  STATUS_URL,
  SentinelContext,
} from './SentinelContext'

const EMPTY_ALERTS = []

const filterBannerAlerts = (items, statusData) => {
  if (statusData?.config?.enabled === false) return EMPTY_ALERTS
  if (!Array.isArray(items)) return EMPTY_ALERTS
  return items.filter(a => isActiveSentinelAlert(a) && (a.severity === 'critical' || a.severity === 'warning'))
}

/**
 * Shared client store for Sentinel status and alerts.
 * Coordinates one `/api/sentinel/status` subscription across `AlertBanner` and
 * `SentinelDashboard`, fetches only active critical/warning alerts on non-`/sentinel`
 * routes, and derives banner alerts from the full alert collection on `/sentinel`.
 */
export default function SentinelProvider({ isSentinelRoute = false, children }) {
  const [bannerCount, setBannerCount] = useState(0)
  const [dashboardCount, setDashboardCount] = useState(0)
  const dashboardCountRef = useRef(0)
  const fullAlertsActive = isSentinelRoute || dashboardCount > 0
  const hasConsumer = isSentinelRoute || bannerCount > 0 || dashboardCount > 0
  const fullAlertsActiveRef = useRef(fullAlertsActive)
  fullAlertsActiveRef.current = fullAlertsActive

  const statusRef = useRef(null)
  const lastBannerAlertsRef = useRef(EMPTY_ALERTS)
  const statusDataListenersRef = useRef(new Set())
  const bannerDataListenersRef = useRef(new Set())

  const registerBanner = useCallback(() => {
    setBannerCount(count => count + 1)
    return () => {
      setBannerCount(count => Math.max(0, count - 1))
    }
  }, [])

  const registerDashboard = useCallback(() => {
    dashboardCountRef.current += 1
    fullAlertsActiveRef.current = true
    setDashboardCount(count => count + 1)
    return () => {
      dashboardCountRef.current = Math.max(0, dashboardCountRef.current - 1)
      setDashboardCount(count => Math.max(0, count - 1))
    }
  }, [])

  const subscribeStatusData = useCallback((listener) => {
    statusDataListenersRef.current.add(listener)
    return () => { statusDataListenersRef.current.delete(listener) }
  }, [])

  const subscribeBannerData = useCallback((listener) => {
    bannerDataListenersRef.current.add(listener)
    return () => { bannerDataListenersRef.current.delete(listener) }
  }, [])

  const readStatus = useCallback(async (options = {}) => {
    const result = await apiGet(STATUS_URL, options)
    const requireConfigFeeds = fullAlertsActiveRef.current
    const valid = result.ok && (!requireConfigFeeds || Array.isArray(result.data?.config?.feeds))
    if (!valid || options.signal?.aborted) {
      return { ...result, ok: false }
    }
    const statusData = result.data
    if (fullAlertsActiveRef.current) {
      return { ok: true, data: { status: statusData, banner: null } }
    }
    if (statusData.config?.enabled === false || !(statusData.criticalAlerts > 0 || statusData.warningAlerts > 0)) {
      return {
        ok: true,
        data: { status: statusData, banner: { alerts: EMPTY_ALERTS, detailsUnavailable: false, failed: false } },
      }
    }
    try {
      const page = await apiGet(ACTIVE_BANNER_ALERTS_URL, options)
      if (!page.ok) throw new Error('Alerts unavailable')
      const items = await completePagedItems(ACTIVE_BANNER_ALERTS_URL, page.data, options)
      const alerts = filterBannerAlerts(items, statusData)
      return {
        ok: true,
        data: { status: statusData, banner: { alerts, detailsUnavailable: false, failed: false } },
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      // Status reported live alerts but their details are unreadable: keep the
      // last known alerts and announce nothing, since only a successful read may
      // confirm that alerts cleared.
      return {
        ok: true,
        data: {
          status: statusData,
          banner: { alerts: lastBannerAlertsRef.current, detailsUnavailable: true, failed: true },
        },
      }
    }
  }, [])

  const onStatusResourceData = useCallback((payload) => {
    if (!payload) return
    statusRef.current = payload.status
    for (const listener of statusDataListenersRef.current) {
      listener(payload.status)
    }
    if (payload.banner) {
      if (!payload.banner.failed) {
        lastBannerAlertsRef.current = payload.banner.alerts
      }
      for (const listener of bannerDataListenersRef.current) {
        listener(payload.banner)
      }
    } else if (fullAlertsActiveRef.current && payload.status?.config?.enabled === false) {
      lastBannerAlertsRef.current = EMPTY_ALERTS
      for (const listener of bannerDataListenersRef.current) {
        listener({ alerts: EMPTY_ALERTS, detailsUnavailable: false, failed: false })
      }
    }
  }, [])

  const {
    data: statusPayload,
    error: statusError,
    loading: statusLoading,
    reload: reloadStatus,
    setData: setStatusPayload,
    invalidate: invalidateStatus,
  } = useOwnedResource(readStatus, {
    key: STATUS_URL,
    enabled: hasConsumer,
    events: SENTINEL_EVENTS,
    rooms: ['sentinel'],
    minIntervalMs: fullAlertsActive ? 2000 : 3000,
    errorMessage: 'Could not load Sentinel status.',
    onData: onStatusResourceData,
  })

  const readAllAlerts = useCallback(async (options = {}) => {
    const result = await apiGet(ALERTS_URL, options)
    if (!result.ok || !Array.isArray(result.data?.items)) return { ...result, ok: false }
    try {
      return { ok: true, data: await completePagedItems(ALERTS_URL, result.data, options) }
    } catch {
      return { ok: false }
    }
  }, [])

  const onAllAlertsData = useCallback((items) => {
    const derived = filterBannerAlerts(items, statusRef.current)
    lastBannerAlertsRef.current = derived
    for (const listener of bannerDataListenersRef.current) {
      listener({ alerts: derived, detailsUnavailable: false, failed: false })
    }
  }, [])

  const {
    data: allAlerts,
    error: alertsError,
    loading: alertsLoading,
    reload: reloadAlerts,
    setData: setAlertsData,
  } = useOwnedResource(readAllAlerts, {
    key: ALERTS_URL,
    enabled: fullAlertsActive,
    events: SENTINEL_EVENTS,
    rooms: ['sentinel'],
    minIntervalMs: 2000,
    errorMessage: 'Could not load alerts.',
    onData: onAllAlertsData,
  })

  const setStatus = useCallback((update) => {
    setStatusPayload(prev => {
      const prevStatus = prev?.status ?? null
      const nextStatus = typeof update === 'function' ? update(prevStatus) : update
      statusRef.current = nextStatus
      return { status: nextStatus, banner: prev?.banner ?? null }
    })
  }, [setStatusPayload])

  const setAlerts = useCallback((update) => {
    setAlertsData(prev => {
      const nextAlerts = typeof update === 'function' ? update(prev) : update
      if (Array.isArray(nextAlerts)) {
        lastBannerAlertsRef.current = filterBannerAlerts(nextAlerts, statusRef.current)
      }
      return nextAlerts
    })
  }, [setAlertsData])

  const reloadBanner = useCallback(async () => {
    if (fullAlertsActiveRef.current) {
      await Promise.all([reloadStatus(), reloadAlerts()])
      return
    }
    await reloadStatus()
  }, [reloadStatus, reloadAlerts])

  const status = statusPayload?.status ?? null
  const derivedBannerAlerts = useMemo(
    () => (allAlerts !== null ? filterBannerAlerts(allAlerts, status) : null),
    [allAlerts, status],
  )
  const hasReportedActive = Boolean(
    status && status.config?.enabled !== false && (status.criticalAlerts > 0 || status.warningAlerts > 0),
  )

  const banner = useMemo(() => {
    if (fullAlertsActive) {
      if (status?.config?.enabled === false) {
        return {
          alerts: EMPTY_ALERTS,
          detailsUnavailable: false,
          failed: false,
          error: statusError,
          loading: statusLoading || alertsLoading,
          reload: reloadBanner,
        }
      }
      if (derivedBannerAlerts !== null) {
        const failed = Boolean(alertsError && hasReportedActive)
        return {
          alerts: derivedBannerAlerts,
          detailsUnavailable: false,
          failed,
          error: statusError,
          loading: statusLoading || alertsLoading,
          reload: reloadBanner,
        }
      }
      if (alertsError && hasReportedActive) {
        return {
          alerts: statusPayload?.banner?.alerts ?? EMPTY_ALERTS,
          detailsUnavailable: true,
          failed: true,
          error: statusError,
          loading: statusLoading || alertsLoading,
          reload: reloadBanner,
        }
      }
      return {
        alerts: statusPayload?.banner?.alerts ?? EMPTY_ALERTS,
        detailsUnavailable: Boolean(statusPayload?.banner?.detailsUnavailable),
        failed: Boolean(statusPayload?.banner?.failed),
        error: statusError,
        loading: statusLoading || alertsLoading,
        reload: reloadBanner,
      }
    }

    const bannerData = statusPayload?.banner
    return {
      alerts: bannerData?.alerts ?? (derivedBannerAlerts ?? EMPTY_ALERTS),
      detailsUnavailable: Boolean(bannerData?.detailsUnavailable),
      failed: Boolean(bannerData?.failed),
      error: statusError,
      loading: statusLoading,
      reload: reloadBanner,
    }
  }, [
    fullAlertsActive,
    status,
    derivedBannerAlerts,
    hasReportedActive,
    statusPayload,
    statusError,
    statusLoading,
    alertsError,
    alertsLoading,
    reloadBanner,
  ])

  const value = useMemo(() => ({
    status,
    statusError,
    statusLoading,
    reloadStatus,
    setStatus,
    invalidateStatus,
    allAlerts,
    alertsError,
    alertsLoading,
    reloadAlerts,
    setAlerts,
    banner,
    registerBanner,
    registerDashboard,
    subscribeStatusData,
    subscribeBannerData,
  }), [
    status,
    statusError,
    statusLoading,
    reloadStatus,
    setStatus,
    invalidateStatus,
    allAlerts,
    alertsError,
    alertsLoading,
    reloadAlerts,
    setAlerts,
    banner,
    registerBanner,
    registerDashboard,
    subscribeStatusData,
    subscribeBannerData,
  ])

  return (
    <SentinelContext value={value}>
      {children}
    </SentinelContext>
  )
}
