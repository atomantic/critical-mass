import { createContext, useContext, useLayoutEffect, useSyncExternalStore } from 'react'

export const BannerStackContext = createContext(null)

/**
 * External store shared between shell banners and fund dashboard banners.
 * Updating a source notifies only BannerStackSlot (and LegacyDcaBanner when the
 * active legacy-DCA fund changes) without re-rendering App or RegimeDashboard.
 */
export function createBannerStackStore() {
  const sources = new Map()
  let activeLegacyDcaFund = null
  const listeners = new Set()
  const activeFundListeners = new Set()
  let snapshot = { items: [] }

  const rebuild = () => {
    const items = []
    for (const list of sources.values()) {
      for (const item of list) items.push(item)
    }
    snapshot = { items }
    for (const listener of listeners) listener()
  }

  return {
    setSource(sourceId, items) {
      if (!items || items.length === 0) {
        if (!sources.has(sourceId)) return
        sources.delete(sourceId)
      } else {
        sources.set(sourceId, items)
      }
      rebuild()
    },
    removeSource(sourceId) {
      if (!sources.has(sourceId)) return
      sources.delete(sourceId)
      rebuild()
    },
    setActiveLegacyDcaFund(fundKey) {
      const normalized = fundKey || null
      if (activeLegacyDcaFund === normalized) return
      activeLegacyDcaFund = normalized
      for (const listener of activeFundListeners) listener()
    },
    getSnapshot() {
      return snapshot
    },
    getActiveLegacyDcaFund() {
      return activeLegacyDcaFund
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    subscribeActiveFund(listener) {
      activeFundListeners.add(listener)
      return () => { activeFundListeners.delete(listener) }
    },
  }
}

export function useBannerStackStore() {
  return useContext(BannerStackContext)
}

/**
 * Register a list of banner descriptors into the nearest BannerStackProvider.
 * Returns true when registered into a parent stack, or false when standalone.
 */
export function useRegisterBanners(sourceId, items) {
  const store = useBannerStackStore()

  useLayoutEffect(() => {
    if (!store) return undefined
    store.setSource(sourceId, items)
    return undefined
  })

  useLayoutEffect(() => {
    if (!store) return undefined
    return () => { store.removeSource(sourceId) }
  }, [store, sourceId])

  return Boolean(store)
}

/**
 * Report which fund currently renders LegacyDcaPanel inline so LegacyDcaBanner
 * suppresses the duplicate entry for that fund.
 */
export function useReportActiveLegacyDcaFund(fundKey) {
  const store = useBannerStackStore()

  useLayoutEffect(() => {
    if (!store) return undefined
    store.setActiveLegacyDcaFund(fundKey)
    return () => { store.setActiveLegacyDcaFund(null) }
  }, [store, fundKey])
}

const noopSubscribe = () => () => {}
const nullGetter = () => null

export function useActiveLegacyDcaFund() {
  const store = useBannerStackStore()
  return useSyncExternalStore(
    store ? store.subscribeActiveFund : noopSubscribe,
    store ? store.getActiveLegacyDcaFund : nullGetter,
    store ? store.getActiveLegacyDcaFund : nullGetter,
  )
}
