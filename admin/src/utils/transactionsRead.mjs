import { apiFetch } from './apiClient.js'
import { createRequestOwner } from './requestOwner.mjs'

// The page read owns the stale-revision retry and JSON parsing too.
export function createTransactionsReader(fetchImpl = apiFetch) {
  const owner = createRequestOwner({
    readImpl: async (_url, { signal, exchange, query }) => {
      const params = new URLSearchParams(query)
      let fills = await fetchImpl(`/api/${exchange}/regime/fills?${params}`, { signal })
      if (fills.status === 409 && !signal.aborted) {
        params.delete('revision')
        params.set('page', '0')
        fills = await fetchImpl(`/api/${exchange}/regime/fills?${params}`, { signal })
      }
      const data = await fills.json().catch(() => null)
      return { ok: fills.ok, status: fills.status, data }
    },
  })
  return {
    read: options => owner.read('', options),
    invalidate: owner.invalidate,
  }
}
