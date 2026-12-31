import { apiGet } from './apiClient'

export const ALERT_RELOAD_CONCURRENCY = 4

const createAbortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' })

const validateResult = (result, validatePage) => {
  const validated = validatePage ? validatePage(result) : result
  return validated?.ok ? null : (validated || { ...result, ok: false })
}

/**
 * Loads up to `pageCount` pages of alerts starting from offset 0 with bounded
 * concurrency, short-circuiting on the first failed page, preserving page order,
 * and deduplicating alerts by `alert.id`.
 */
export async function loadAlertPages({
  pageUrl,
  pageCount,
  requestOptions,
  concurrency = ALERT_RELOAD_CONCURRENCY,
  validatePage,
  getTotal,
  onFirstPage,
  onPage,
}) {
  const fetchOptions = requestOptions ? { ...requestOptions, throwIfAborted: true } : { throwIfAborted: true }
  const first = await apiGet(pageUrl(0), fetchOptions)
  if (requestOptions?.signal?.aborted) throw createAbortError()

  const firstFailure = validateResult(first, validatePage)
  if (firstFailure) return firstFailure

  const firstItems = Array.isArray(first.data?.items) ? first.data.items : []
  const total = getTotal ? getTotal(first.data, firstItems) : (first.data?.total ?? firstItems.length)
  onFirstPage?.(first.data, firstItems)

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
        while (!failure && !requestOptions?.signal?.aborted) {
          const index = nextIndex
          if (index >= offsets.length) break
          nextIndex += 1
          const result = await apiGet(pageUrl(offsets[index]), fetchOptions)
          if (requestOptions?.signal?.aborted) throw createAbortError()
          const pageFailure = validateResult(result, validatePage)
          if (pageFailure) {
            if (!failure) failure = pageFailure
            return
          }
          results[index] = result.data
        }
      }

      const workers = Array.from(
        { length: Math.min(concurrency, offsets.length) },
        worker,
      )
      await Promise.all(workers)
      if (requestOptions?.signal?.aborted) throw createAbortError()
      if (failure) return failure

      for (let i = 0; i < results.length; i++) {
        const data = results[i]
        onPage?.(data, { offset: offsets[i], page: i + 1, total })
        if (!data) continue
        pages.push(Array.isArray(data.items) ? data.items : [])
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
      loadedPages: Math.max(1, targetPages),
    },
  }
}
