import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, waitFor } from '@testing-library/react'
import { usePagedAlerts } from '../src/hooks/usePagedAlerts'
import { jsonReply, mockApi } from './fixtures/vitestApi'

afterEach(() => {
  vi.restoreAllMocks()
})

const defaultPageUrl = (offset = 0) => (
  offset > 0 ? `/api/alerts?limit=2&offset=${offset}` : '/api/alerts?limit=2'
)

function createHarness(initialProps) {
  const latest = { current: null }
  function Probe({ options }) {
    latest.current = usePagedAlerts(options)
    return null
  }
  const view = render(<Probe options={initialProps} />)
  return {
    latest,
    rerender: (nextProps) => view.rerender(<Probe options={nextProps} />),
    unmount: () => view.unmount(),
  }
}

describe('usePagedAlerts', () => {
  it('deduplicates merged alerts by alert.id, tracks loaded page counts, and does not increment on empty pages', async () => {
    const readPages = vi.fn(async (_options, pageCount) => ({
      ok: true,
      data: {
        items: [{ id: 'a1', title: 'first' }, { id: 'a2', title: 'old' }],
        total: 4,
        loadedPages: pageCount,
      },
    }))

    mockApi([
      'GET /api/alerts?limit=2&offset=2',
      'GET /api/alerts?limit=2&offset=3',
    ], (url) => {
      if (url.includes('offset=2')) {
        return jsonReply({
          items: [{ id: 'a2', title: 'updated' }, { id: 'a3', title: 'third' }],
          total: 4,
        })
      }
      return jsonReply({ items: [], total: 4 })
    })

    const { latest } = createHarness({
      readPages,
      pageUrl: defaultPageUrl,
      key: 'alerts:all',
    })

    await waitFor(() => expect(latest.current.loading).toBe(false))
    expect(readPages).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }), 1)
    expect(latest.current.getPages()).toBe(1)

    let res
    await act(async () => {
      res = await latest.current.loadMore()
    })
    expect(res).toEqual({ ok: true })
    expect(latest.current.data.items).toEqual([
      { id: 'a1', title: 'first' },
      { id: 'a2', title: 'updated' },
      { id: 'a3', title: 'third' },
    ])
    expect(latest.current.getPages()).toBe(2)

    await act(async () => {
      await latest.current.loadMore()
    })
    expect(latest.current.getPages()).toBe(2)

    await act(async () => {
      await latest.current.reload()
    })
    expect(readPages).toHaveBeenLastCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }), 2)

    act(() => {
      latest.current.resetPages()
    })
    expect(latest.current.getPages()).toBe(1)
    await act(async () => {
      await latest.current.reload()
    })
    expect(readPages).toHaveBeenLastCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }), 1)
  })

  it('guards concurrent loadMore calls and respects canLoadMore', async () => {
    const gate = Promise.withResolvers()
    const api = mockApi(['GET /api/alerts?limit=2&offset=1'], () => gate.promise)
    const readPages = vi.fn(async () => ({
      ok: true,
      data: { items: [{ id: 'a1' }], total: 3, loadedPages: 1 },
    }))
    let allowMore = false

    const { latest } = createHarness({
      readPages,
      pageUrl: defaultPageUrl,
      key: 'alerts:guard',
      canLoadMore: () => allowMore,
    })

    await waitFor(() => expect(latest.current.loading).toBe(false))

    let blocked
    await act(async () => {
      blocked = await latest.current.loadMore()
    })
    expect(blocked).toEqual({ ok: true })
    expect(api.calls).toHaveLength(0)

    allowMore = true
    let firstPromise
    let secondResult
    await act(async () => {
      firstPromise = latest.current.loadMore()
      secondResult = await latest.current.loadMore()
    })
    expect(secondResult).toEqual({ ok: true })
    expect(api.calls).toHaveLength(1)
    expect(latest.current.loadingMore).toBe(true)

    await act(async () => {
      gate.resolve(jsonReply({ items: [{ id: 'a2' }], total: 3 }))
      await firstPromise
    })
    expect(latest.current.loadingMore).toBe(false)
    expect(latest.current.data.items).toEqual([{ id: 'a1' }, { id: 'a2' }])
  })

  it('ignores direct loadMore calls while disabled without issuing requests', async () => {
    const api = mockApi(['GET /api/alerts?limit=2&offset=1'], () => jsonReply({
      items: [{ id: 'a2' }],
      total: 3,
    }))
    const readPages = vi.fn(async () => ({
      ok: true,
      data: { items: [{ id: 'a1' }], total: 3, loadedPages: 1 },
    }))
    const canLoadMore = vi.fn(() => true)
    const onLoadMoreError = vi.fn()

    const baseProps = {
      readPages,
      pageUrl: defaultPageUrl,
      key: 'alerts:disabled',
      enabled: false,
      canLoadMore,
      onLoadMoreError,
    }
    const { latest, rerender } = createHarness(baseProps)

    // Initially disabled: direct loadMore is a no-op.
    let initialDisabledResult
    await act(async () => {
      initialDisabledResult = await latest.current.loadMore()
    })
    expect(initialDisabledResult).toEqual({ ok: true })
    expect(api.calls).toHaveLength(0)
    expect(canLoadMore).not.toHaveBeenCalled()
    expect(onLoadMoreError).not.toHaveBeenCalled()
    expect(latest.current.loadingMore).toBe(false)

    // Enable, load initial page, then disable again while data is present.
    rerender({ ...baseProps, enabled: true })
    await waitFor(() => expect(latest.current.loading).toBe(false))
    expect(latest.current.data.items).toEqual([{ id: 'a1' }])

    rerender({ ...baseProps, enabled: false })
    let afterDisableResult
    await act(async () => {
      afterDisableResult = await latest.current.loadMore()
    })
    expect(afterDisableResult).toEqual({ ok: true })
    expect(api.calls).toHaveLength(0)
    expect(canLoadMore).not.toHaveBeenCalled()
    expect(onLoadMoreError).not.toHaveBeenCalled()
    expect(latest.current.loadingMore).toBe(false)

    // Re-enabling allows loadMore to proceed normally.
    rerender({ ...baseProps, enabled: true })
    await waitFor(() => expect(latest.current.loading).toBe(false))
    let reenabledResult
    await act(async () => {
      reenabledResult = await latest.current.loadMore()
    })
    expect(reenabledResult).toEqual({ ok: true })
    expect(api.calls).toHaveLength(1)
    expect(canLoadMore).toHaveBeenCalledTimes(1)
    expect(latest.current.data.items).toEqual([{ id: 'a1' }, { id: 'a2' }])
  })

  it('aborts in-flight loadMore on cancelLoadMore, reload (with stale-epoch guard), key change, disable, and unmount', async () => {
    const signals = []
    const gates = []
    mockApi([
      'GET /api/alerts?limit=2&offset=1',
      'GET /api/alerts?limit=2&offset=2',
      'GET /api/alerts?limit=2&filter=b&offset=1',
    ], (_url, options) => {
      signals.push(options.signal)
      const gate = Promise.withResolvers()
      gates.push(gate)
      return gate.promise
    })

    let reloadCount = 0
    const readPages = vi.fn(async (_options, pageCount) => {
      reloadCount += 1
      return {
        ok: true,
        data: { items: [{ id: `r${reloadCount}` }], total: 5, loadedPages: pageCount },
      }
    })
    const onLoadMoreError = vi.fn()

    const baseProps = {
      readPages,
      pageUrl: defaultPageUrl,
      key: 'filter:a',
      enabled: true,
      onLoadMoreError,
    }
    const { latest, rerender, unmount } = createHarness(baseProps)
    await waitFor(() => expect(latest.current.loading).toBe(false))

    // 1. Explicit cancelLoadMore aborts and suppresses AbortError.
    let p1
    await act(async () => {
      p1 = latest.current.loadMore()
    })
    expect(latest.current.loadingMore).toBe(true)
    act(() => {
      latest.current.cancelLoadMore()
    })
    expect(signals[0].aborted).toBe(true)
    expect(latest.current.loadingMore).toBe(false)
    await act(async () => {
      gates[0].reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      expect(await p1).toEqual({ ok: true })
    })
    expect(onLoadMoreError).not.toHaveBeenCalled()

    // 2. Reload aborts loadMore and stale-epoch guard discards a response that ignores abort.
    let p2
    await act(async () => {
      p2 = latest.current.loadMore()
    })
    await act(async () => {
      await latest.current.reload()
    })
    expect(signals[1].aborted).toBe(true)
    await act(async () => {
      gates[1].resolve(jsonReply({ items: [{ id: 'stale-page' }], total: 5 }))
      expect(await p2).toEqual({ ok: true })
    })
    expect(latest.current.data.items).toEqual([{ id: 'r2' }])

    // 3. Key change aborts in-flight loadMore and resets pagesRef back to 1.
    act(() => {
      latest.current.resetPages(3)
    })
    expect(latest.current.getPages()).toBe(3)
    let p3
    await act(async () => {
      p3 = latest.current.loadMore()
    })
    rerender({
      ...baseProps,
      key: 'filter:b',
      pageUrl: (offset = 0) => (
        offset > 0 ? `/api/alerts?limit=2&filter=b&offset=${offset}` : '/api/alerts?limit=2&filter=b'
      ),
    })
    expect(signals[2].aborted).toBe(true)
    await waitFor(() => expect(latest.current.loading).toBe(false))
    expect(readPages).toHaveBeenLastCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }), 1)
    expect(latest.current.getPages()).toBe(1)
    await act(async () => {
      gates[2].reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      expect(await p3).toEqual({ ok: true })
    })

    // 4. Disabling aborts in-flight loadMore.
    let p4
    await act(async () => {
      p4 = latest.current.loadMore()
    })
    expect(latest.current.loadingMore).toBe(true)
    rerender({
      ...baseProps,
      key: 'filter:b',
      pageUrl: (offset = 0) => (
        offset > 0 ? `/api/alerts?limit=2&filter=b&offset=${offset}` : '/api/alerts?limit=2&filter=b'
      ),
      enabled: false,
    })
    expect(signals[3].aborted).toBe(true)
    expect(latest.current.loadingMore).toBe(false)
    await act(async () => {
      gates[3].reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      expect(await p4).toEqual({ ok: true })
    })

    // 5. Re-enable and unmount aborts in-flight loadMore cleanly.
    rerender({
      ...baseProps,
      key: 'filter:b',
      pageUrl: (offset = 0) => (
        offset > 0 ? `/api/alerts?limit=2&filter=b&offset=${offset}` : '/api/alerts?limit=2&filter=b'
      ),
      enabled: true,
    })
    await waitFor(() => expect(latest.current.loading).toBe(false))
    let p5
    await act(async () => {
      p5 = latest.current.loadMore()
    })
    unmount()
    expect(signals[4].aborted).toBe(true)
    await act(async () => {
      gates[4].reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      expect(await p5).toEqual({ ok: true })
    })
    expect(onLoadMoreError).not.toHaveBeenCalled()
  })

  it('triggers a clean reload instead of merging when shouldReloadOnMismatch returns true', async () => {
    let rev = 1
    const readPages = vi.fn(async (_options, pageCount) => {
      const currentRev = rev
      return {
        ok: true,
        data: {
          items: [{ id: `rev${currentRev}-a1` }],
          total: 2,
          snapshotRevision: currentRev,
          loadedPages: pageCount,
        },
      }
    })

    mockApi(['GET /api/alerts?limit=2&offset=1'], () => {
      rev = 2
      return jsonReply({
        items: [{ id: 'rev2-a2' }],
        total: 2,
        alertRevision: 2,
      })
    })

    const { latest } = createHarness({
      readPages,
      pageUrl: defaultPageUrl,
      key: 'alerts:rev',
      shouldReloadOnMismatch: (pageData, currentData) => (
        currentData?.snapshotRevision !== pageData.alertRevision
      ),
    })

    await waitFor(() => expect(latest.current.loading).toBe(false))
    expect(latest.current.data.items).toEqual([{ id: 'rev1-a1' }])

    await act(async () => {
      const res = await latest.current.loadMore()
      expect(res).toEqual({ ok: true })
    })

    expect(readPages).toHaveBeenCalledTimes(2)
    expect(latest.current.data.items).toEqual([{ id: 'rev2-a1' }])
    expect(latest.current.data.snapshotRevision).toBe(2)
    expect(latest.current.loadingMore).toBe(false)
  })

  it('supports custom validatePage, mergePage, onPageLoaded, formatError, and onLoadMoreError', async () => {
    let call = 0
    mockApi(['GET /api/alerts?limit=2&offset=1'], () => {
      call += 1
      if (call === 1) return jsonReply({ items: 'bad-payload', total: 3 })
      return jsonReply({ items: [{ id: 'a2' }], total: 3, alertRevision: 9 })
    })

    const readPages = vi.fn(async () => ({
      ok: true,
      data: { alerts: [{ id: 'a1' }], alertTotal: 3, loadedPages: 1 },
    }))
    const onLoadMoreError = vi.fn()
    const onPageLoaded = vi.fn()

    const { latest } = createHarness({
      readPages,
      pageUrl: defaultPageUrl,
      key: 'alerts:custom',
      getItems: (data) => data?.alerts ?? null,
      mergePage: ({ prev, pageData, nextItems }) => ({
        ...prev,
        alerts: nextItems,
        alertTotal: pageData.total,
      }),
      onPageLoaded,
      formatError: (err, { isException }) => (
        `Custom failure: ${(isException ? err?.message : err?.error) || 'invalid'}`
      ),
      onLoadMoreError,
    })

    await waitFor(() => expect(latest.current.loading).toBe(false))

    let failed
    await act(async () => {
      failed = await latest.current.loadMore()
    })
    expect(failed).toEqual({ ok: false, error: 'Custom failure: invalid' })
    expect(onLoadMoreError).toHaveBeenCalledWith(
      'Custom failure: invalid',
      expect.objectContaining({ ok: true }),
      { isException: false },
    )
    expect(latest.current.data.alerts).toEqual([{ id: 'a1' }])
    expect(latest.current.getPages()).toBe(1)

    let succeeded
    await act(async () => {
      succeeded = await latest.current.loadMore()
    })
    expect(succeeded).toEqual({ ok: true })
    expect(latest.current.data.alerts).toEqual([{ id: 'a1' }, { id: 'a2' }])
    expect(latest.current.data.alertTotal).toBe(3)
    expect(latest.current.getPages()).toBe(2)
    expect(onPageLoaded).toHaveBeenCalledWith(
      { items: [{ id: 'a2' }], total: 3, alertRevision: 9 },
      { items: [{ id: 'a2' }], nextPages: 2 },
    )
  })
})
