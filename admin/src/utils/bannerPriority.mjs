/**
 * Shared priority ordering for top shell and fund dashboard status banners.
 * Lower numbers render first so critical outages and auth denials stay in the
 * top two visible slots and are never hidden behind the overflow toggle.
 */
export const BANNER_PRIORITY = Object.freeze({
  AUTH_DENIED: 10,
  ENGINE_CONNECTIVITY: 20,
  REALTIME_OFFLINE: 22,
  DASHBOARD_ERROR: 24,
  ENGINE_UNREACHABLE: 26,
  DRAWDOWN_PAUSED: 30,
  ENGINE_STOPPED: 40,
  BUYS_PAUSED: 50,
  POSITION_COVERAGE: 60,
  LEGACY_DCA_PANEL: 70,
  LEGACY_DCA_BANNER: 75,
  DRY_RUN: 80,
})

/**
 * Sort banner items by ascending priority, preserving registration order for ties.
 *
 * @template {{ id: string, priority: number, label: string }} T
 * @param {T[]} items
 * @returns {T[]}
 */
export function sortBanners(items) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.priority - b.item.priority) || (a.index - b.index))
    .map(({ item }) => item)
}

/**
 * Partition sorted banners into inline visible banners and overflow banners.
 *
 * @template {{ id: string, priority: number, label: string }} T
 * @param {T[]} items
 * @param {number} [maxVisible=2]
 * @returns {{ visible: T[], hidden: T[] }}
 */
export function partitionBanners(items, maxVisible = 2) {
  const sorted = sortBanners(items)
  return {
    visible: sorted.slice(0, maxVisible),
    hidden: sorted.slice(maxVisible),
  }
}
