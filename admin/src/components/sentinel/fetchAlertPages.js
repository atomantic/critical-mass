import { loadAlertPages } from '../../utils/pagedAlerts'
import { alertPageUrl } from './SentinelContext'

// Reads `pageCount` pages and says whether they form one snapshot, for the
// unfiltered list and the filtered one.
export async function fetchAlertPages(options, pageCount, pageUrl = alertPageUrl) {
  let totalKnown = false
  let total = 0
  let firstRevision = null
  let firstEpoch = null
  let snapshotRevision = null
  let snapshotEpoch = null

  const loaded = await loadAlertPages({
    pageUrl,
    pageCount,
    requestOptions: options,
    validatePage: (result) => (
      result.ok && Array.isArray(result.data?.items)
        ? result
        : { ...result, ok: false }
    ),
    getTotal: (data, items) => {
      totalKnown = Number.isSafeInteger(data.total) && data.total >= items.length
      total = totalKnown ? data.total : items.length
      return total
    },
    onFirstPage: (data) => {
      firstRevision = Number.isSafeInteger(data.alertRevision) ? data.alertRevision : null
      firstEpoch = typeof data.alertEpoch === 'string' ? data.alertEpoch : null
      snapshotRevision = firstRevision
      snapshotEpoch = firstEpoch
    },
    onPage: (data) => {
      if (data.total !== total) totalKnown = false
      const revision = Number.isSafeInteger(data.alertRevision) ? data.alertRevision : null
      const epoch = typeof data.alertEpoch === 'string' ? data.alertEpoch : null
      if (revision !== firstRevision || epoch !== firstEpoch) {
        totalKnown = false
        snapshotRevision = null
        snapshotEpoch = null
      }
    },
  })
  if (!loaded.ok) return loaded
  return {
    ok: true,
    data: {
      items: loaded.data.items,
      total: loaded.data.total,
      totalKnown,
      snapshotRevision,
      snapshotEpoch,
      loadedPages: loaded.data.loadedPages,
    },
  }
}
