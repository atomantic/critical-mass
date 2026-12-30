import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isActiveSentinelAlert, SENTINEL_ACTIVE_WINDOW_MS } from '../../../../shared/sentinel-alert-window.mjs'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { getRealtimeClient } from '../../lib/realtime'
import { apiGet } from '../../utils/apiClient'
import {
  ACTIVE_BANNER_ALERTS_URL,
  ACTIVE_CRITICAL_BANNER_ALERTS_URL,
  ALERTS_URL,
  SENTINEL_ALERT_EVENTS,
  SENTINEL_EVENTS,
  STATUS_URL,
  SentinelContext,
  alertPageUrl,
} from './SentinelContext'

const EMPTY_ALERTS = []
const ALERT_RELOAD_CONCURRENCY = 4

const filterBannerAlerts = (items, statusData) => {
  if (statusData?.config?.enabled === false) return EMPTY_ALERTS
  if (!Array.isArray(items)) return EMPTY_ALERTS
  return items.filter(a => isActiveSentinelAlert(a) && (a.severity === 'critical' || a.severity === 'warning'))
}

const alertStateSignature = (statusData) => {
  if (!statusData || typeof statusData !== 'object') return null
  // A live alert can age out without a storage mutation (and therefore
  // without a revision change). Include the active-window status counts.
  const fields = ['totalAlerts', 'activeAlerts', 'criticalAlerts', 'warningAlerts', 'undismissedAlerts']
  const hasRevision = typeof statusData.alertRevision === 'number'
  if (!hasRevision && !fields.some(field => typeof statusData[field] === 'number')) return null
  return JSON.stringify([statusData.alertEpoch, statusData.alertRevision, statusData.config?.enabled, ...fields.map(field => statusData[field])])
}

const computeBannerCounts = (items, filtered, statusData, pageTotal, criticalOnly) => {
  const filteredCritical = filtered.filter(a => a.severity === 'critical').length
  const filteredWarning = filtered.filter(a => a.severity === 'warning').length
  const statusCritical = Number(statusData?.criticalAlerts) || 0
  const statusWarning = Number(statusData?.warningAlerts) || 0
  const statusTotal = statusCritical + statusWarning
  const staleFilteredOut = Array.isArray(items) && items.length > filtered.length
  const isCompletePage = Array.isArray(items) && (pageTotal ?? items.length) <= items.length
  if (staleFilteredOut && isCompletePage) {
    const warningCount = criticalOnly ? Math.max(statusWarning, filteredWarning) : filteredWarning
    return {
      totalCount: filteredCritical + warningCount,
      criticalCount: filteredCritical,
      warningCount,
    }
  }
  const criticalCount = Math.max(statusCritical, filteredCritical)
  const warningCount = Math.max(statusWarning, filteredWarning)
  return {
    totalCount: Math.max(statusTotal, criticalCount + warningCount, filtered.length),
    criticalCount,
    warningCount,
  }
}

const computeDerivedBannerCounts = (derived, statusData) => {
  const derivedCritical = derived.filter(a => a.severity === 'critical').length
  const derivedWarning = derived.filter(a => a.severity === 'warning').length
  const statusCritical = Number(statusData?.criticalAlerts) || 0
  const statusWarning = Number(statusData?.warningAlerts) || 0
  const criticalCount = Math.max(statusCritical, derivedCritical)
  const warningCount = Math.max(statusWarning, derivedWarning)
  return {
    totalCount: Math.max(statusCritical + statusWarning, criticalCount + warningCount, derived.length),
    criticalCount,
    warningCount,
  }
}

async function fetchAlertPages(options, pageCount) {
  const first = await apiGet(alertPageUrl(0), options)
  if (!first.ok || !Array.isArray(first.data?.items)) return { ...first, ok: false }
  const firstItems = first.data.items
  let totalKnown = Number.isSafeInteger(first.data.total) && first.data.total >= firstItems.length
  const total = totalKnown ? first.data.total : firstItems.length
  const firstRevision = Number.isSafeInteger(first.data.alertRevision) ? first.data.alertRevision : null
  const firstEpoch = typeof first.data.alertEpoch === 'string' ? first.data.alertEpoch : null
  let snapshotRevision = firstRevision
  let snapshotEpoch = firstEpoch
  const pageSize = firstItems.length
  const targetPages = pageSize > 0
    ? Math.min(pageCount, Math.ceil(total / pageSize))
    : 1

  const pages = [firstItems]
  if (targetPages > 1) {
    const offsets = []
    for (let page = 1; page < targetPages; page++) {
      const offset = page * pageSize
      if (offset >= total) break
      offsets.push(offset)
    }
    if (offsets.length > 0) {
      const results = new Array(offsets.length)
      let nextIndex = 0
      let failure = null
      const worker = async () => {
        while (!failure && !options?.signal?.aborted) {
          const index = nextIndex
          if (index >= offsets.length) break
          nextIndex += 1
          const result = await apiGet(alertPageUrl(offsets[index]), options)
          if (!result.ok || !Array.isArray(result.data?.items)) {
            if (!failure) failure = { ...result, ok: false }
            return
          }
          if (result.data.total !== total) totalKnown = false
          const revision = Number.isSafeInteger(result.data.alertRevision) ? result.data.alertRevision : null
          const epoch = typeof result.data.alertEpoch === 'string' ? result.data.alertEpoch : null
          if (revision !== firstRevision || epoch !== firstEpoch) {
            totalKnown = false
            snapshotRevision = null
            snapshotEpoch = null
          }
          results[index] = result.data.items
        }
      }
      const workers = Array.from(
        { length: Math.min(ALERT_RELOAD_CONCURRENCY, offsets.length) },
        worker,
      )
      await Promise.all(workers)
      if (options?.signal?.aborted) {
        const error = new Error('Aborted')
        error.name = 'AbortError'
        throw error
      }
      if (failure) return failure
      for (const items of results) {
        if (items) pages.push(items)
      }
    }
  }

  const alertsById = new Map()
  for (const items of pages) {
    for (const alert of items) alertsById.set(alert.id, alert)
  }
  return {
    ok: true,
    data: {
      items: [...alertsById.values()],
      total,
      totalKnown,
      snapshotRevision,
      snapshotEpoch,
      loadedPages: Math.max(1, targetPages),
    },
  }
}

/**
 * Shared client store for Sentinel status and alerts.
 * Coordinates one `/api/sentinel/status` subscription across `AlertBanner` and
 * `SentinelDashboard`, gates alert refetches on `alertRevision` changes, fetches
 * a capped critical-first banner slice on non-`/sentinel` routes, and loads
 * bounded incremental pages on `/sentinel`.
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
  const allAlertsRef = useRef(null)
  // Non-null only when a non-/sentinel banner read is fresher than `allAlerts`.
  // Cleared whenever `allAlerts` is updated so a pre-/sentinel banner snapshot
  // can never shadow live `allAlerts` after navigating back from /sentinel.
  const [bannerSnapshot, setBannerSnapshot] = useState(null)
  const bannerSnapshotRef = useRef(null)
  const lastBannerAlertsRef = useRef(EMPTY_ALERTS)
  const lastBannerSigRef = useRef(null)
  const lastAlertsStatusSigRef = useRef(null)
  const reloadAlertsRef = useRef(null)
  const statusDataListenersRef = useRef(new Set())
  const bannerDataListenersRef = useRef(new Set())

  const alertPagesRef = useRef(1)
  const alertsReloadEpochRef = useRef(0)
  const loadMoreControllerRef = useRef(null)
  const [loadingMore, setLoadingMore] = useState(false)

  const cancelLoadMore = useCallback(() => {
    alertsReloadEpochRef.current += 1
    if (loadMoreControllerRef.current) {
      loadMoreControllerRef.current.abort()
      loadMoreControllerRef.current = null
      setLoadingMore(false)
    }
  }, [])

  useEffect(() => () => {
    loadMoreControllerRef.current?.abort()
    loadMoreControllerRef.current = null
  }, [])

  useEffect(() => {
    if (!hasConsumer) return undefined
    const socket = getRealtimeClient()
    const onAlertEvent = () => {
      lastBannerSigRef.current = null
    }
    socket.on('sentinel:alert', onAlertEvent)
    return () => {
      socket.off('sentinel:alert', onAlertEvent)
    }
  }, [hasConsumer])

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
    const nextSig = alertStateSignature(statusData)
    if (statusData.config?.enabled === false || !(statusData.criticalAlerts > 0 || statusData.warningAlerts > 0)) {
      lastBannerSigRef.current = nextSig
      return {
        ok: true,
        data: {
          status: statusData,
          banner: {
            alerts: EMPTY_ALERTS,
            totalCount: 0,
            criticalCount: 0,
            warningCount: 0,
            detailsUnavailable: false,
            failed: false,
          },
        },
      }
    }
    if (
      nextSig !== null
      && lastBannerSigRef.current === nextSig
      && bannerSnapshotRef.current
      && !bannerSnapshotRef.current.failed
    ) {
      return { ok: true, data: { status: statusData, banner: bannerSnapshotRef.current } }
    }
    try {
      const bannerUrl = statusData.criticalAlerts > 0
        ? ACTIVE_CRITICAL_BANNER_ALERTS_URL
        : ACTIVE_BANNER_ALERTS_URL
      const page = await apiGet(bannerUrl, options)
      if (!page.ok || !Array.isArray(page.data?.items)) throw new Error('Alerts unavailable')
      if (fullAlertsActiveRef.current) {
        if (!Array.isArray(statusData?.config?.feeds)) return { ok: false }
        return { ok: true, data: { status: statusData, banner: null } }
      }
      const items = page.data.items
      const alerts = filterBannerAlerts(items, statusData)
      const counts = computeBannerCounts(items, alerts, statusData, page.data.total, bannerUrl === ACTIVE_CRITICAL_BANNER_ALERTS_URL)
      lastBannerSigRef.current = nextSig
      return {
        ok: true,
        data: {
          status: statusData,
          banner: { alerts, ...counts, detailsUnavailable: false, failed: false },
        },
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (fullAlertsActiveRef.current) {
        if (!Array.isArray(statusData?.config?.feeds)) return { ok: false }
        return { ok: true, data: { status: statusData, banner: null } }
      }
      lastBannerSigRef.current = null
      const counts = computeDerivedBannerCounts(lastBannerAlertsRef.current, statusData)
      // Status reported live alerts but their details are unreadable: keep the
      // last known alerts and announce nothing, since only a successful read may
      // confirm that alerts cleared.
      return {
        ok: true,
        data: {
          status: statusData,
          banner: {
            alerts: lastBannerAlertsRef.current,
            ...counts,
            detailsUnavailable: true,
            failed: true,
          },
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
    if (!fullAlertsActiveRef.current && payload.banner) {
      bannerSnapshotRef.current = payload.banner
      setBannerSnapshot(payload.banner)
      if (!payload.banner.failed) {
        lastBannerAlertsRef.current = payload.banner.alerts
      }
      for (const listener of bannerDataListenersRef.current) {
        listener(payload.banner)
      }
    } else if (fullAlertsActiveRef.current) {
      const nextSig = alertStateSignature(payload.status)
      if (lastAlertsStatusSigRef.current === null) {
        lastAlertsStatusSigRef.current = nextSig
      } else if (nextSig === null || nextSig !== lastAlertsStatusSigRef.current) {
        lastAlertsStatusSigRef.current = nextSig
        reloadAlertsRef.current?.()
      }

      if (payload.status?.config?.enabled === false) {
        bannerSnapshotRef.current = null
        setBannerSnapshot(null)
        lastBannerAlertsRef.current = EMPTY_ALERTS
        for (const listener of bannerDataListenersRef.current) {
          listener({
            alerts: EMPTY_ALERTS,
            totalCount: 0,
            criticalCount: 0,
            warningCount: 0,
            detailsUnavailable: false,
            failed: false,
          })
        }
      } else if (bannerSnapshotRef.current === null) {
        const derived = filterBannerAlerts(allAlertsRef.current, payload.status)
        const counts = computeDerivedBannerCounts(derived, payload.status)
        // Status alone can establish an active critical alert even before the
        // dashboard page arrives. Announce that known severity immediately,
        // then update with titles once an owned page read succeeds.
        if (allAlertsRef.current !== null || counts.totalCount > 0) {
          lastBannerAlertsRef.current = derived
          for (const listener of bannerDataListenersRef.current) {
            listener({ alerts: derived, ...counts, detailsUnavailable: allAlertsRef.current === null, failed: false })
          }
        }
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
    minIntervalMs: 2000,
    refreshOnFocus: false,
    errorMessage: 'Could not load Sentinel status.',
    onData: onStatusResourceData,
  })

  const readAlertPages = useCallback(async (options = {}) => {
    cancelLoadMore()
    return fetchAlertPages(options, alertPagesRef.current)
  }, [cancelLoadMore])

  const onAllAlertsData = useCallback((payload) => {
    if (!payload) return
    const items = payload.items
    if (payload.loadedPages) alertPagesRef.current = payload.loadedPages
    allAlertsRef.current = items
    bannerSnapshotRef.current = null
    setBannerSnapshot(null)
    // Wait for status before announcing on /sentinel so disabled Sentinel does
    // not emit a spurious alert + clear pair if alerts resolve before status.
    if (fullAlertsActiveRef.current && statusRef.current === null) return
    const derived = filterBannerAlerts(items, statusRef.current)
    const counts = computeDerivedBannerCounts(derived, statusRef.current)
    lastBannerAlertsRef.current = derived
    for (const listener of bannerDataListenersRef.current) {
      listener({ alerts: derived, ...counts, detailsUnavailable: false, failed: false })
    }
  }, [])

  const {
    data: alertsPayload,
    error: alertsError,
    loading: alertsLoading,
    reload: reloadAlerts,
    setData: setAlertsData,
  } = useOwnedResource(readAlertPages, {
    key: ALERTS_URL,
    enabled: fullAlertsActive,
    events: SENTINEL_ALERT_EVENTS,
    rooms: ['sentinel'],
    minIntervalMs: 2000,
    refreshOnFocus: false,
    errorMessage: 'Could not load alerts.',
    onData: onAllAlertsData,
  })
  reloadAlertsRef.current = reloadAlerts

  const allAlerts = alertsPayload?.items ?? null
  const alertTotal = alertsPayload?.total ?? (allAlerts?.length ?? 0)
  const alertTotalKnown = alertsPayload?.totalKnown === true
  const alertSnapshotRevision = alertsPayload?.snapshotRevision ?? null
  const alertSnapshotEpoch = alertsPayload?.snapshotEpoch ?? null

  const loadMoreAlerts = useCallback(async () => {
    if (loadMoreControllerRef.current || !allAlertsRef.current) return { ok: true }
    const controller = new AbortController()
    loadMoreControllerRef.current = controller
    const epoch = alertsReloadEpochRef.current
    setLoadingMore(true)
    try {
      const result = await apiGet(alertPageUrl(allAlertsRef.current.length), { signal: controller.signal })
      if (
        controller.signal.aborted
        || loadMoreControllerRef.current !== controller
        || alertsReloadEpochRef.current !== epoch
      ) {
        return { ok: true }
      }
      if (!result.ok || !Array.isArray(result.data?.items)) {
        return { ok: false, error: result.error || 'Could not load more alerts.' }
      }
      const items = result.data.items
      setAlertsData(prev => {
        const merged = new Map()
        for (const alert of (prev?.items || [])) merged.set(alert.id, alert)
        for (const alert of items) merged.set(alert.id, alert)
        const nextItems = [...merged.values()]
        allAlertsRef.current = nextItems
        const validTotal = Number.isSafeInteger(result.data.total) && result.data.total >= nextItems.length
        const nextTotal = validTotal ? result.data.total : Math.max(prev?.total ?? 0, nextItems.length)
        const revision = Number.isSafeInteger(result.data.alertRevision) ? result.data.alertRevision : null
        const epoch = typeof result.data.alertEpoch === 'string' ? result.data.alertEpoch : null
        const sameRevision = revision === (prev?.snapshotRevision ?? null) && epoch === (prev?.snapshotEpoch ?? null)
        const totalKnown = validTotal && prev?.totalKnown === true && result.data.total === prev.total && sameRevision
        return {
          items: nextItems,
          total: nextTotal,
          totalKnown,
          snapshotRevision: sameRevision ? revision : null,
          snapshotEpoch: sameRevision ? epoch : null,
          loadedPages: items.length > 0 ? alertPagesRef.current + 1 : alertPagesRef.current,
        }
      })
      if (items.length > 0) alertPagesRef.current += 1
      return { ok: true }
    } catch (error) {
      if (error?.name === 'AbortError') return { ok: true }
      return { ok: false, error: error?.message || 'Could not load more alerts.' }
    } finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = null
        setLoadingMore(false)
      }
    }
  }, [setAlertsData])

  const setStatus = useCallback((update) => {
    if (fullAlertsActiveRef.current && allAlertsRef.current !== null) {
      bannerSnapshotRef.current = null
      setBannerSnapshot(null)
    }
    setStatusPayload(prev => {
      const prevStatus = prev?.status ?? null
      const nextStatus = typeof update === 'function' ? update(prevStatus) : update
      statusRef.current = nextStatus
      if (fullAlertsActiveRef.current) {
        lastAlertsStatusSigRef.current = alertStateSignature(nextStatus)
      }
      return { status: nextStatus, banner: fullAlertsActiveRef.current ? null : (prev?.banner ?? null) }
    })
  }, [setStatusPayload])

  const setAlerts = useCallback((update) => {
    bannerSnapshotRef.current = null
    setBannerSnapshot(null)
    setAlertsData(prev => {
      const prevItems = prev?.items ?? null
      const nextItems = typeof update === 'function' ? update(prevItems) : update
      allAlertsRef.current = nextItems
      if (Array.isArray(nextItems) && (!fullAlertsActiveRef.current || statusRef.current !== null)) {
        lastBannerAlertsRef.current = filterBannerAlerts(nextItems, statusRef.current)
      }
      if (!Array.isArray(nextItems)) return null
      if (nextItems.length === 0) {
        alertPagesRef.current = 1
        return { items: nextItems, total: 0, totalKnown: true, snapshotRevision: null, snapshotEpoch: null, loadedPages: 1 }
      }
      return {
        items: nextItems,
        total: Math.max(prev?.total ?? nextItems.length, nextItems.length),
        totalKnown: prev?.totalKnown === true,
        snapshotRevision: null,
        snapshotEpoch: null,
        loadedPages: prev?.loadedPages ?? alertPagesRef.current,
      }
    })
  }, [setAlertsData])

  const reloadBanner = useCallback(async () => {
    lastBannerSigRef.current = null
    if (fullAlertsActiveRef.current) {
      await Promise.all([reloadStatus(), reloadAlerts()])
      return
    }
    await reloadStatus()
  }, [reloadStatus, reloadAlerts])

  const status = statusPayload?.status ?? null
  const prevHasConsumerRef = useRef(hasConsumer)
  const prevFullAlertsActiveRef = useRef(fullAlertsActive)

  useEffect(() => {
    const wasHasConsumer = prevHasConsumerRef.current
    const wasFullAlertsActive = prevFullAlertsActiveRef.current
    prevHasConsumerRef.current = hasConsumer
    prevFullAlertsActiveRef.current = fullAlertsActive

    if (!wasFullAlertsActive && fullAlertsActive) {
      lastAlertsStatusSigRef.current = alertStateSignature(statusRef.current)
    } else if (wasFullAlertsActive && !fullAlertsActive) {
      alertPagesRef.current = 1
      cancelLoadMore()
      lastAlertsStatusSigRef.current = null
    }

    // Navigating onto /sentinel while the shared status subscription was
    // already active on another route does not re-enable useOwnedResource;
    // refresh status if it previously failed or lacks the config.feeds list
    // that SentinelDashboard requires.
    if (
      wasHasConsumer
      && !wasFullAlertsActive
      && fullAlertsActive
      && !statusLoading
      && (statusError || !Array.isArray(status?.config?.feeds))
    ) {
      reloadStatus()
      return
    }

    if (
      wasFullAlertsActive
      && !fullAlertsActive
      && bannerSnapshotRef.current === null
      && alertsError
      && !statusLoading
    ) {
      lastBannerSigRef.current = null
      reloadStatus()
    }
  }, [hasConsumer, fullAlertsActive, statusLoading, statusError, alertsError, status, reloadStatus, cancelLoadMore])

  const derivedBannerAlerts = useMemo(
    () => (allAlerts !== null && status !== null ? filterBannerAlerts(allAlerts, status) : null),
    [allAlerts, status],
  )
  const hasReportedActive = Boolean(
    status && status.config?.enabled !== false && (status.criticalAlerts > 0 || status.warningAlerts > 0),
  )

  const banner = useMemo(() => {
    if (status?.config?.enabled === false) {
      return {
        alerts: EMPTY_ALERTS,
        totalCount: 0,
        criticalCount: 0,
        warningCount: 0,
        detailsUnavailable: false,
        failed: false,
        error: statusError,
        loading: fullAlertsActive ? (statusLoading || alertsLoading) : statusLoading,
        reload: reloadBanner,
      }
    }

    if (fullAlertsActive) {
      if (bannerSnapshot !== null) {
        const snapshotAlerts = bannerSnapshot.alerts ?? EMPTY_ALERTS
        const counts = typeof bannerSnapshot.totalCount === 'number'
          ? {
            totalCount: bannerSnapshot.totalCount,
            criticalCount: bannerSnapshot.criticalCount ?? 0,
            warningCount: bannerSnapshot.warningCount ?? 0,
          }
          : computeDerivedBannerCounts(snapshotAlerts, status)
        if (alertsError && hasReportedActive) {
          return {
            alerts: snapshotAlerts,
            ...counts,
            detailsUnavailable: true,
            failed: true,
            error: statusError,
            loading: statusLoading || alertsLoading,
            reload: reloadBanner,
          }
        }
        return {
          alerts: snapshotAlerts,
          ...counts,
          detailsUnavailable: Boolean(bannerSnapshot.detailsUnavailable),
          failed: Boolean(bannerSnapshot.failed),
          error: statusError,
          loading: statusLoading || alertsLoading,
          reload: reloadBanner,
        }
      }
      if (derivedBannerAlerts !== null) {
        const failed = Boolean(alertsError && hasReportedActive)
        const counts = computeDerivedBannerCounts(derivedBannerAlerts, status)
        return {
          alerts: derivedBannerAlerts,
          ...counts,
          detailsUnavailable: false,
          failed,
          error: statusError,
          loading: statusLoading || alertsLoading,
          reload: reloadBanner,
        }
      }
      if (hasReportedActive) {
        const counts = computeDerivedBannerCounts(EMPTY_ALERTS, status)
        return {
          alerts: EMPTY_ALERTS,
          ...counts,
          detailsUnavailable: true,
          failed: Boolean(alertsError),
          error: statusError,
          loading: statusLoading || alertsLoading,
          reload: reloadBanner,
        }
      }
      return {
        alerts: EMPTY_ALERTS,
        totalCount: 0,
        criticalCount: 0,
        warningCount: 0,
        detailsUnavailable: false,
        failed: false,
        error: statusError,
        loading: statusLoading || alertsLoading,
        reload: reloadBanner,
      }
    }

    const fallbackAlerts = bannerSnapshot?.alerts ?? (derivedBannerAlerts ?? EMPTY_ALERTS)
    const counts = typeof bannerSnapshot?.totalCount === 'number'
      ? {
        totalCount: bannerSnapshot.totalCount,
        criticalCount: bannerSnapshot.criticalCount ?? 0,
        warningCount: bannerSnapshot.warningCount ?? 0,
      }
      : computeDerivedBannerCounts(fallbackAlerts, status)
    return {
      alerts: fallbackAlerts,
      ...counts,
      detailsUnavailable: Boolean(bannerSnapshot?.detailsUnavailable),
      failed: Boolean(bannerSnapshot?.failed),
      error: statusError,
      loading: statusLoading,
      reload: reloadBanner,
    }
  }, [
    fullAlertsActive,
    status,
    derivedBannerAlerts,
    hasReportedActive,
    bannerSnapshot,
    statusError,
    statusLoading,
    alertsError,
    alertsLoading,
    reloadBanner,
  ])

  // Active-window aging is not itself a storage mutation. The server
  // reports the next expiry across every banner alert, including hidden rows.
  // Older/malformed status payloads lacking that timestamp need a bounded
  // fallback only when the capped view does not contain every active alert.
  useEffect(() => {
    if (!hasConsumer || status?.config?.enabled === false) return undefined
    const now = Date.now()
    const visibleExpiry = banner.alerts.reduce((earliest, alert) => {
      if (!isActiveSentinelAlert(alert, now)) return earliest
      return Math.min(earliest, Date.parse(alert.detectedAt) + SENTINEL_ACTIVE_WINDOW_MS + 1)
    }, Infinity)
    const hidden = banner.totalCount > banner.alerts.length
    const serverExpiry = Number.isFinite(status?.nextBannerExpiryAt) && status.nextBannerExpiryAt > now
      ? status.nextBannerExpiryAt
      : Infinity
    const hiddenFallback = hidden && !Number.isFinite(serverExpiry) ? now + 60_000 : Infinity
    const expires = Math.min(visibleExpiry, serverExpiry, hiddenFallback)
    if (!Number.isFinite(expires)) return undefined
    let cancelled = false
    let timer
    const refresh = async () => {
      if (visibleExpiry <= expires) lastBannerSigRef.current = null
      // If a due refresh failed, retry at a bounded interval until status
      // ownership changes/unmounts. Never loop at an expired timestamp.
      if (!await reloadStatus() && !cancelled) timer = setTimeout(refresh, 60_000)
    }
    timer = setTimeout(refresh, Math.max(1, expires - now))
    return () => { cancelled = true; clearTimeout(timer) }
  }, [hasConsumer, status, banner.alerts, banner.totalCount, reloadStatus])

  const value = useMemo(() => ({
    status,
    statusError,
    statusLoading,
    reloadStatus,
    setStatus,
    invalidateStatus,
    allAlerts,
    alertTotal,
    alertTotalKnown,
    alertSnapshotRevision,
    alertSnapshotEpoch,
    alertsError,
    alertsLoading,
    loadingMore,
    reloadAlerts,
    loadMoreAlerts,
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
    alertTotal,
    alertTotalKnown,
    alertSnapshotRevision,
    alertSnapshotEpoch,
    alertsError,
    alertsLoading,
    loadingMore,
    reloadAlerts,
    loadMoreAlerts,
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
