import { apiGet } from './apiClient.js'

const DEFAULT_CONCURRENCY = 4

// Only a complete collection may replace a consumer's last good snapshot.
export const completePagedItems = async (url, firstPage, { signal, concurrency = DEFAULT_CONCURRENCY } = {}) => {
  if (!Array.isArray(firstPage?.items)) throw new Error('Invalid collection page.')
  if (firstPage.offset !== undefined && firstPage.offset !== 0) throw new Error('Invalid collection page.')
  const items = [...firstPage.items]
  const total = firstPage.total ?? items.length
  if (!Number.isSafeInteger(total) || total < items.length) throw new Error('Invalid collection total.')
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  }
  checkAbort()
  if (items.length >= total) return items

  const pageSize = items.length
  if (pageSize === 0) throw new Error('Could not load the complete collection.')

  const sep = url.includes('?') ? '&' : '?'
  const offsets = []
  for (let offset = pageSize; offset < total; offset += pageSize) {
    offsets.push(offset)
  }

  const workerLimit = Number.isInteger(concurrency) && concurrency >= 1
    ? concurrency
    : DEFAULT_CONCURRENCY
  const pages = new Array(offsets.length)
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort(new DOMException('Aborted', 'AbortError'))
  signal?.addEventListener('abort', onCallerAbort, { once: true })

  let nextIndex = 0
  let failed = false

  const worker = async () => {
    while (!failed && !signal?.aborted) {
      const index = nextIndex
      if (index >= offsets.length) break
      nextIndex += 1
      const offset = offsets[index]
      const expectedCount = Math.min(pageSize, total - offset)
      let res
      try {
        res = await apiGet(`${url}${sep}offset=${offset}`, { signal: controller.signal })
      } catch (err) {
        if (signal?.aborted) throw err
        if (err?.name === 'AbortError' && failed) return
        failed = true
        controller.abort()
        return
      }
      if (signal?.aborted) return
      const pageItems = res.data?.items
      const pageOffset = res.data?.offset
      const pageTotal = res.data?.total
      const offsetMismatch = pageOffset !== undefined && pageOffset !== offset
      const totalMismatch = pageTotal !== undefined && pageTotal !== total
      if (
        !res.ok
        || !Array.isArray(pageItems)
        || pageItems.length !== expectedCount
        || offsetMismatch
        || totalMismatch
      ) {
        failed = true
        controller.abort()
        return
      }
      pages[index] = pageItems
    }
  }

  try {
    const workers = Array.from({ length: Math.min(workerLimit, offsets.length) }, worker)
    await Promise.all(workers)
  } finally {
    signal?.removeEventListener('abort', onCallerAbort)
  }

  checkAbort()
  if (failed) throw new Error('Could not load the complete collection.')

  for (let i = 0; i < pages.length; i += 1) {
    const pageItems = pages[i]
    const expectedCount = Math.min(pageSize, total - offsets[i])
    if (!Array.isArray(pageItems) || pageItems.length !== expectedCount) {
      throw new Error('Could not load the complete collection.')
    }
    items.push(...pageItems)
  }
  if (items.length !== total) throw new Error('Could not load the complete collection.')
  return items
}
