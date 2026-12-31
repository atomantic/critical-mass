// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { ALERT_RELOAD_CONCURRENCY, loadAlertPages } from '../src/utils/pagedAlerts'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const pageUrl = (offset = 0) => (
  offset ? `/api/alerts?limit=2&offset=${offset}` : '/api/alerts?limit=2'
)

const deferred = () => {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

describe('loadAlertPages', () => {
  it('exports ALERT_RELOAD_CONCURRENCY set to 4', () => {
    expect(ALERT_RELOAD_CONCURRENCY).toBe(4)
  })

  it('loads a single page and handles empty page 0 without dispatching workers', async () => {
    const onFirstPage = vi.fn()
    const onPage = vi.fn()
    const api = mockApi(['GET /api/alerts?limit=2'], () => jsonReply({ items: [], total: 10, alertRevision: 3 }))

    const result = await loadAlertPages({
      pageUrl,
      pageCount: 5,
      onFirstPage,
      onPage,
    })

    expect(result).toEqual({
      ok: true,
      data: { items: [], total: 10, loadedPages: 1 },
    })
    expect(api.calls).toHaveLength(1)
    expect(onFirstPage).toHaveBeenCalledExactlyOnceWith({ items: [], total: 10, alertRevision: 3 }, [])
    expect(onPage).not.toHaveBeenCalled()
  })

  it('computes offsets from page 0 pageSize, caps at pageCount and total, and deduplicates by alert.id', async () => {
    const seenPages = []
    const api = mockApi([
      'GET /api/alerts?limit=2',
      'GET /api/alerts?limit=2&offset=2',
      'GET /api/alerts?limit=2&offset=4',
    ], (url) => {
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset') || 0)
      if (offset === 0) {
        return jsonReply({
          items: [{ id: 'a1', v: 1 }, { id: 'a2', v: 1 }],
          total: 5,
          alertRevision: 7,
        })
      }
      if (offset === 2) {
        return jsonReply({
          items: [{ id: 'a2', v: 2 }, { id: 'a3', v: 1 }],
          total: 5,
          alertRevision: 7,
        })
      }
      return jsonReply({
        items: [{ id: 'a4', v: 1 }],
        total: 5,
        alertRevision: 7,
      })
    })

    const result = await loadAlertPages({
      pageUrl,
      pageCount: 10,
      onPage: (data, meta) => seenPages.push({ offset: meta.offset, page: meta.page, total: meta.total, rev: data.alertRevision }),
    })

    expect(result).toEqual({
      ok: true,
      data: {
        items: [
          { id: 'a1', v: 1 },
          { id: 'a2', v: 2 },
          { id: 'a3', v: 1 },
          { id: 'a4', v: 1 },
        ],
        total: 5,
        loadedPages: 3,
      },
    })
    expect(api.calls.map((c) => new URL(c.url).pathname + new URL(c.url).search)).toEqual([
      '/api/alerts?limit=2',
      '/api/alerts?limit=2&offset=2',
      '/api/alerts?limit=2&offset=4',
    ])
    expect(seenPages).toEqual([
      { offset: 2, page: 1, total: 5, rev: 7 },
      { offset: 4, page: 2, total: 5, rev: 7 },
    ])
  })

  it('caps concurrent worker requests at ALERT_RELOAD_CONCURRENCY (4) and preserves ascending page order', async () => {
    const routes = [
      'GET /api/alerts?limit=2',
      ...Array.from({ length: 6 }, (_, i) => `GET /api/alerts?limit=2&offset=${i + 1}`),
    ]
    let inFlight = 0
    let maxInFlight = 0
    const pending = new Map()

    mockApi(routes, (url) => {
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset') || 0)
      if (offset === 0) {
        return jsonReply({ items: [{ id: 'a0' }], total: 7 })
      }
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const gate = deferred()
      pending.set(offset, () => {
        inFlight -= 1
        gate.resolve(jsonReply({ items: [{ id: `a${offset}` }], total: 7 }))
      })
      return gate.promise
    })

    const loadPromise = loadAlertPages({ pageUrl, pageCount: 7 })

    await vi.waitFor(() => {
      expect(pending.size).toBe(4)
    })
    expect(maxInFlight).toBe(4)
    expect([...pending.keys()]).toEqual([1, 2, 3, 4])

    // Resolve out of order to ensure results are still assembled in ascending offset order.
    pending.get(4)()
    pending.get(2)()
    await vi.waitFor(() => {
      expect(pending.size).toBe(6)
    })
    expect(maxInFlight).toBe(4)

    pending.get(6)()
    pending.get(1)()
    pending.get(5)()
    pending.get(3)()

    const result = await loadPromise
    expect(result).toEqual({
      ok: true,
      data: {
        items: Array.from({ length: 7 }, (_, i) => ({ id: `a${i}` })),
        total: 7,
        loadedPages: 7,
      },
    })
  })

  it('short-circuits remaining workers on the first failed page and returns that failure unchanged', async () => {
    const routes = [
      'GET /api/alerts?limit=2',
      ...Array.from({ length: 6 }, (_, i) => `GET /api/alerts?limit=2&offset=${i + 1}`),
    ]
    const requestedOffsets = []
    const gates = new Map()

    mockApi(routes, (url) => {
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset') || 0)
      requestedOffsets.push(offset)
      if (offset === 0) return jsonReply({ items: [{ id: 'a0' }], total: 7 })
      const gate = deferred()
      gates.set(offset, gate)
      return gate.promise
    })

    const loadPromise = loadAlertPages({ pageUrl, pageCount: 7 })
    await vi.waitFor(() => expect(gates.size).toBe(4))

    gates.get(2).resolve(jsonReply({ success: false, error: 'backend overloaded' }, 503))
    gates.get(1).resolve(jsonReply({ items: [{ id: 'a1' }], total: 7 }))
    gates.get(3).resolve(jsonReply({ items: [{ id: 'a3' }], total: 7 }))
    gates.get(4).resolve(jsonReply({ items: [{ id: 'a4' }], total: 7 }))

    const result = await loadPromise
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      data: { success: false, error: 'backend overloaded' },
      error: 'backend overloaded',
    })
    // Offsets 5 and 6 should never have been dispatched after offset 2 failed.
    expect(requestedOffsets).toEqual([0, 1, 2, 3, 4])
  })

  it('supports custom validatePage and getTotal hooks', async () => {
    mockApi(['GET /api/alerts?limit=2'], () => jsonReply({ items: 'not-an-array', total: 2 }))
    const strictValidate = (result) => (
      result.ok && Array.isArray(result.data?.items)
        ? result
        : { ...result, ok: false }
    )

    const invalidFirst = await loadAlertPages({
      pageUrl,
      pageCount: 2,
      validatePage: strictValidate,
    })
    expect(invalidFirst).toMatchObject({
      ok: false,
      status: 200,
      data: { items: 'not-an-array', total: 2 },
    })

    const api = mockApi(['GET /api/alerts?limit=2'], () => jsonReply({ items: [{ id: 'a0' }], total: 99 }))
    const customTotal = await loadAlertPages({
      pageUrl,
      pageCount: 5,
      validatePage: strictValidate,
      getTotal: (_data, items) => items.length,
    })
    expect(customTotal).toEqual({
      ok: true,
      data: { items: [{ id: 'a0' }], total: 1, loadedPages: 1 },
    })
    expect(api.calls).toHaveLength(1)
  })

  it('throws AbortError if signal aborts after page 0 resolves', async () => {
    const controller = new AbortController()
    const gate = deferred()
    mockApi(['GET /api/alerts?limit=2'], () => gate.promise)

    const loadPromise = loadAlertPages({
      pageUrl,
      pageCount: 3,
      requestOptions: { signal: controller.signal },
    })

    controller.abort()
    gate.resolve(jsonReply({ items: [{ id: 'a0' }], total: 3 }))

    await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('throws AbortError and stops dispatching workers when signal aborts mid-pagination', async () => {
    const controller = new AbortController()
    const routes = [
      'GET /api/alerts?limit=2',
      ...Array.from({ length: 6 }, (_, i) => `GET /api/alerts?limit=2&offset=${i + 1}`),
    ]
    const requestedOffsets = []
    const gates = new Map()

    mockApi(routes, (url) => {
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset') || 0)
      requestedOffsets.push(offset)
      if (offset === 0) return jsonReply({ items: [{ id: 'a0' }], total: 7 })
      const gate = deferred()
      gates.set(offset, gate)
      return gate.promise
    })

    const loadPromise = loadAlertPages({
      pageUrl,
      pageCount: 7,
      requestOptions: { signal: controller.signal },
    })

    await vi.waitFor(() => expect(gates.size).toBe(4))
    controller.abort()
    for (const [offset, gate] of gates) {
      gate.resolve(jsonReply({ items: [{ id: `a${offset}` }], total: 7 }))
    }

    await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(requestedOffsets).toEqual([0, 1, 2, 3, 4])
  })
})
