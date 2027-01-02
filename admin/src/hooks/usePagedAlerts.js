import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiGet } from '../utils/apiClient'
import { useOwnedResource } from './useOwnedResource'

const defaultGetItems = (data) => data?.items ?? null
const defaultValidatePage = (result) => Boolean(result?.ok && Array.isArray(result.data?.items))
const defaultFormatError = (err, { isException }) => (
  (isException ? err?.message : err?.error) || 'Could not load more alerts.'
)

/**
 * Own paginated alert reads and abort-guarded Load more requests over
 * `useOwnedResource`. Tracks loaded page counts scoped to `key`, cancels
 * in-flight Load more requests on reload/key change/disable/unmount, ignores
 * direct Load more calls while disabled, discards stale-epoch results, and
 * deduplicates merged alerts by `alert.id`.
 */
export function usePagedAlerts({
  readPages,
  pageUrl,
  key = '',
  refreshKey = key,
  enabled = true,
  events,
  rooms,
  filter,
  minIntervalMs,
  refreshOnFocus,
  errorMessage = 'Could not load alerts.',
  onData,
  getItems = defaultGetItems,
  getNextOffset,
  canLoadMore,
  requestOptions,
  validatePage = defaultValidatePage,
  shouldReloadOnMismatch,
  mergePage,
  onPageLoaded,
  formatError = defaultFormatError,
  onLoadMoreError,
}) {
  const pagesRef = useRef({ key, pages: 1 })
  const reloadEpochRef = useRef(0)
  const controllerRef = useRef(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const latestRef = useRef(null)

  const cancelLoadMore = useCallback(() => {
    reloadEpochRef.current += 1
    if (controllerRef.current) {
      controllerRef.current.abort()
      controllerRef.current = null
      setLoadingMore(false)
    }
  }, [])

  const {
    data,
    error,
    loading,
    reload,
    setData,
    invalidate,
  } = useOwnedResource(
    (options) => {
      cancelLoadMore()
      if (pagesRef.current.key !== key) {
        pagesRef.current = { key, pages: 1 }
      }
      return readPages(options, pagesRef.current.pages)
    },
    {
      key,
      refreshKey,
      enabled,
      events,
      rooms,
      filter: filter
        ? (payload) => latestRef.current?.filter?.(payload, latestRef.current.data)
        : undefined,
      minIntervalMs,
      refreshOnFocus,
      errorMessage,
      onData: (result) => {
        if (result?.loadedPages) {
          pagesRef.current = { key, pages: result.loadedPages }
        }
        onData?.(result)
      },
    },
  )

  useLayoutEffect(() => {
    latestRef.current = {
      key,
      enabled,
      pageUrl,
      getItems,
      getNextOffset,
      canLoadMore,
      requestOptions,
      validatePage,
      shouldReloadOnMismatch,
      mergePage,
      onPageLoaded,
      formatError,
      onLoadMoreError,
      filter,
      data,
      error,
      loading,
      loadingMore,
    }
  })

  useEffect(() => {
    if (!enabled) cancelLoadMore()
  }, [enabled, cancelLoadMore])

  useEffect(() => () => {
    cancelLoadMore()
  }, [key, cancelLoadMore])

  const resetPages = useCallback((pages = 1) => {
    pagesRef.current = { key: latestRef.current?.key, pages }
  }, [])

  const getPages = useCallback(() => pagesRef.current.pages, [])

  const loadMore = useCallback(async () => {
    if (controllerRef.current) return { ok: true }
    const opts = latestRef.current
    if (!opts || !opts.enabled) return { ok: true }
    if (opts.canLoadMore && !opts.canLoadMore({
      data: opts.data,
      error: opts.error,
      loading: opts.loading,
      loadingMore: opts.loadingMore,
    })) {
      return { ok: true }
    }
    const nextOffset = opts.getNextOffset
      ? opts.getNextOffset(opts.data)
      : (opts.getItems(opts.data)?.length ?? null)
    if (nextOffset == null) return { ok: true }

    const controller = new AbortController()
    controllerRef.current = controller
    const epoch = reloadEpochRef.current
    setLoadingMore(true)
    try {
      const result = await apiGet(
        opts.pageUrl(nextOffset),
        opts.requestOptions
          ? { ...opts.requestOptions, signal: controller.signal }
          : { signal: controller.signal },
      )
      if (
        controller.signal.aborted
        || controllerRef.current !== controller
        || reloadEpochRef.current !== epoch
        || !latestRef.current?.enabled
      ) {
        return { ok: true }
      }
      const currentOpts = latestRef.current
      if (!currentOpts.validatePage(result)) {
        const message = currentOpts.formatError(result, { isException: false })
        currentOpts.onLoadMoreError?.(message, result, { isException: false })
        return { ok: false, error: message }
      }
      if (currentOpts.shouldReloadOnMismatch?.(result.data, currentOpts.data)) {
        await reload()
        return { ok: true }
      }
      const items = Array.isArray(result.data?.items) ? result.data.items : []
      const nextPages = items.length > 0 ? pagesRef.current.pages + 1 : pagesRef.current.pages
      setData(prev => {
        const merged = new Map()
        for (const alert of (currentOpts.getItems(prev) || [])) merged.set(alert.id, alert)
        for (const alert of items) merged.set(alert.id, alert)
        const nextItems = [...merged.values()]
        if (currentOpts.mergePage) {
          return currentOpts.mergePage({
            prev,
            items,
            pageData: result.data,
            nextItems,
            nextPages,
          })
        }
        return {
          ...prev,
          items: nextItems,
          total: result.data?.total ?? nextItems.length,
          loadedPages: nextPages,
        }
      })
      if (items.length > 0) {
        pagesRef.current = { key: pagesRef.current.key, pages: nextPages }
      }
      currentOpts.onPageLoaded?.(result.data, { items, nextPages })
      return { ok: true }
    } catch (err) {
      if (
        err?.name === 'AbortError'
        || controller.signal.aborted
        || controllerRef.current !== controller
        || reloadEpochRef.current !== epoch
        || !latestRef.current?.enabled
      ) {
        return { ok: true }
      }
      const currentOpts = latestRef.current
      const message = currentOpts.formatError(err, { isException: true })
      currentOpts.onLoadMoreError?.(message, err, { isException: true })
      return { ok: false, error: message }
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null
        setLoadingMore(false)
      }
    }
  }, [reload, setData])

  return {
    data,
    error,
    loading,
    loadingMore,
    reload,
    setData,
    invalidate,
    loadMore,
    cancelLoadMore,
    resetPages,
    getPages,
  }
}
