import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import TradeHistory from '../src/components/updown/TradeHistory'
import { completePagedItems } from '../src/utils/pagedList.mjs'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/lib/router', () => ({ Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a> }))
const ok = data => Response.json(data)
const unavailable = Response.json({}, { status: 503 })
const page = (items, total = items.length, summary) => ({ success: true, items, total, summary })
// detectedAt keeps the fixture inside the banner's 48-hour active window.
const alert = (id, severity = 'info') => ({ id, severity, title: `Synthetic alert ${id}`, detectedAt: new Date().toISOString() })
const first500 = Array.from({ length: 500 }, (_, i) => alert(i))
const critical = alert(500, 'critical')
const trade = (id, note) => ({ id, note, date: '2026-10-22', cost: 10, returnAmount: 20 })

it.each(['503', 'network', 'malformed', 'unreadable', 'empty'])('rejects an incomplete collection after a later-page %s and recovers', async failure => {
  let down = true
  mockApi(['GET /api/sentinel/alerts?offset=500'], async () => {
    if (!down) return ok(page([critical], 501))
    if (failure === 'network') throw new Error('offline')
    if (failure === 'malformed') return ok({ items: {} })
    if (failure === 'unreadable') return new Response('Invalid JSON')
    return failure === 'empty' ? ok(page([])) : unavailable
  })
  await expect(completePagedItems('/api/sentinel/alerts', page(first500, 501))).rejects.toThrow()
  down = false
  await expect(completePagedItems('/api/sentinel/alerts', page(first500, 501))).resolves.toHaveLength(501)
  await expect(completePagedItems('/api/sentinel/alerts', page([critical]))).resolves.toEqual([critical])
})

it('keeps a visible global warning for an active critical alert when the banner alert fetch fails, then recovers on Retry', async () => {
  let down = true
  mockApi([
    'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
    'GET /api/sentinel/status',
  ], async url => {
    if (url.endsWith('/status')) return ok({ criticalAlerts: 1, warningAlerts: 0 })
    return down ? unavailable : ok(page([critical], 1))
  })
  render(<AlertBanner />)
  const loadError = await screen.findByText('Sentinel alerts unavailable.')
  expect(loadError.closest('[role="alert"]')).toBeTruthy()
  expect(screen.getByRole('link').getAttribute('href')).toBe('/sentinel')
  down = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Synthetic alert 500')
  expect(screen.queryByText('Sentinel alerts unavailable.')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})

it('retains matching Sentinel data on later-page failure during loaded-range refresh, blocks Clear-all without totals, and recovers on Retry', async () => {
  let mode = 'initial'
  mockApi([
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/alerts?limit=50&offset=1',
    'GET /api/sentinel/status',
    'POST /api/sentinel/poll',
  ], async url => {
    if (url.endsWith('/status')) return ok({ config: { enabled: true, feeds: [] } })
    if (url.includes('offset=1')) return mode === 'down' ? unavailable : ok(page([critical], 2))
    return ok(mode === 'initial' ? page([alert('saved', 'critical')], 2) : page([alert(0)], 2))
  })
  render(<SentinelDashboard />)
  await screen.findByText('Synthetic alert saved')
  // Load page 2 so the dashboard tracks 2 loaded pages.
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByText('Synthetic alert 500')
  mode = 'down'
  fireEvent.click(screen.getByRole('button', { name: 'Force Poll' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Showing the last loaded alerts.')
  expect(screen.getByText('Synthetic alert saved')).toBeTruthy()
  expect(screen.queryByText('Synthetic alert 0')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))
  await screen.findByText('Unable to load alerts. Please try again before clearing them.')
  expect(screen.queryByRole('dialog')).toBeNull()
  mode = 'ready'
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Synthetic alert 500')
  expect(screen.queryByText('Synthetic alert saved')).toBeNull()
  expect(screen.queryByText(/Showing the last loaded alerts/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))
  expect(await screen.findByText('Clear all 2 alerts?')).toBeTruthy()
})

it('initial incomplete trade history is an error, and retry adopts all rows and their matching summary', async () => {
  let down = true
  mockApi(['GET /api/updown/trades', 'GET /api/updown/trades?offset=1'], async url => url.includes('offset=1')
    ? down ? unavailable : ok(page([trade(2, 'Second trade')], 2))
    : ok(page([trade(1, 'First trade')], 2, { count: 2, wins: 2 })))
  render(<TradeHistory />)
  await screen.findByRole('alert')
  expect(screen.queryByText('Note: First trade')).toBeNull()
  expect(screen.queryByText('2 trades')).toBeNull()
  expect(screen.queryByText(/No trades recorded yet/)).toBeNull()
  down = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Note: Second trade')
  expect(screen.getByText('Note: First trade')).toBeTruthy()
  expect(screen.getByText('2 trades')).toBeTruthy()
})

it('trade refresh failure preserves its previous table and summary until a complete retry', async () => {
  let reads = 0, down = true
  mockApi([
    'GET /api/updown/trades',
    'GET /api/updown/trades?offset=1',
    'POST /api/updown/trades',
  ], async (url, options) => {
    if (options?.method === 'POST') return ok({ success: true })
    if (url.includes('offset=1')) return down ? unavailable : ok(page([trade(3, 'Later trade')], 2))
    reads += 1
    return ok(reads === 1 ? page([trade(1, 'Saved snapshot')], 1, { count: 1, wins: 1 })
      : page([trade(2, 'Replacement snapshot')], 2, { count: 2, wins: 2 }))
  })
  render(<TradeHistory />)
  await screen.findByText('Note: Saved snapshot')
  fireEvent.click(screen.getByRole('button', { name: /Add Trade/ }))
  fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '20' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Showing the last loaded trades.'))
  expect(screen.getByText('Note: Saved snapshot')).toBeTruthy()
  expect(screen.getByText('1 trade')).toBeTruthy()
  expect(screen.queryByText('Note: Replacement snapshot')).toBeNull()
  down = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Note: Later trade')
  expect(screen.getByText('2 trades')).toBeTruthy()
  expect(screen.queryByText('Note: Saved snapshot')).toBeNull()
})

it('fetches remaining pages with at most 4 in-flight requests and assembles out-of-order replies in offset order', async () => {
  const total = 22
  const pageSize = 2
  const allItems = Array.from({ length: total }, (_, i) => alert(i))
  const offsets = Array.from({ length: (total - pageSize) / pageSize }, (_, i) => (i + 1) * pageSize)
  const routes = offsets.map(offset => `GET /api/sentinel/alerts?offset=${offset}`)

  let inFlight = 0
  let maxInFlight = 0
  const pending = new Map()

  mockApi(routes, async url => {
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    return await new Promise(resolve => {
      pending.set(offset, () => {
        inFlight -= 1
        resolve(ok(page(allItems.slice(offset, offset + pageSize), total)))
      })
    })
  })

  const loadPromise = completePagedItems('/api/sentinel/alerts', page(allItems.slice(0, pageSize), total))

  // Wait for initial batch of 4 workers to be in flight.
  await waitFor(() => expect(pending.size).toBe(4))
  expect(maxInFlight).toBe(4)

  // Resolve in-flight pages in reverse offset order as workers refill slots.
  for (let resolved = 0; resolved < offsets.length; resolved += 1) {
    await waitFor(() => expect(pending.size).toBeGreaterThan(0))
    const batchOffsets = [...pending.keys()].sort((a, b) => b - a)
    const resolveNext = pending.get(batchOffsets[0])
    pending.delete(batchOffsets[0])
    resolveNext()
  }

  const result = await loadPromise
  expect(maxInFlight).toBe(4)
  expect(result.map(item => item.id)).toEqual(allItems.map(item => item.id))
})

it('respects a custom concurrency limit when fetching remaining pages', async () => {
  const total = 12
  const pageSize = 2
  const allItems = Array.from({ length: total }, (_, i) => alert(i))
  const offsets = [2, 4, 6, 8, 10]
  const routes = offsets.map(offset => `GET /api/sentinel/alerts?offset=${offset}`)

  let inFlight = 0
  let maxInFlight = 0
  const pending = new Map()

  mockApi(routes, async url => {
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    return await new Promise(resolve => {
      pending.set(offset, () => {
        inFlight -= 1
        resolve(ok(page(allItems.slice(offset, offset + pageSize), total)))
      })
    })
  })

  const loadPromise = completePagedItems('/api/sentinel/alerts', page(allItems.slice(0, pageSize), total), { concurrency: 2 })

  await waitFor(() => expect(pending.size).toBe(2))
  expect(maxInFlight).toBe(2)

  for (let resolved = 0; resolved < offsets.length; resolved += 1) {
    await waitFor(() => expect(pending.size).toBeGreaterThan(0))
    const [offset, resolve] = pending.entries().next().value
    pending.delete(offset)
    resolve()
  }

  const result = await loadPromise
  expect(maxInFlight).toBe(2)
  expect(result.map(item => item.id)).toEqual(allItems.map(item => item.id))
})

it('rejects with AbortError when caller aborts before or during a multi-page fetch', async () => {
  const preAborted = new AbortController()
  preAborted.abort()
  await expect(
    completePagedItems('/api/sentinel/alerts', page([alert(0)], 4), { signal: preAborted.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' })

  const total = 14
  const offsets = [2, 4, 6, 8, 10, 12]
  const routes = offsets.map(offset => `GET /api/sentinel/alerts?offset=${offset}`)
  const requestedOffsets = []
  const abortedSignals = []

  mockApi(routes, async (url, init) => {
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    requestedOffsets.push(offset)
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        abortedSignals.push(offset)
        reject(new DOMException('Aborted', 'AbortError'))
      }
      if (init?.signal?.aborted) {
        onAbort()
        return
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true })
    })
  })

  const caller = new AbortController()
  const loadPromise = completePagedItems('/api/sentinel/alerts', page([alert(0), alert(1)], total), { signal: caller.signal })

  await waitFor(() => expect(requestedOffsets).toHaveLength(4))
  caller.abort()

  await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError' })
  expect(requestedOffsets).toEqual([2, 4, 6, 8])
  expect(abortedSignals.sort((a, b) => a - b)).toEqual([2, 4, 6, 8])
})

it('stops claiming new offsets and rejects with a collection error (not AbortError) on mid-batch failure', async () => {
  const total = 16
  const offsets = [2, 4, 6, 8, 10, 12, 14]
  const routes = offsets.map(offset => `GET /api/sentinel/alerts?offset=${offset}`)
  const requestedOffsets = []
  const siblingAborted = []

  mockApi(routes, async (url, init) => {
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    requestedOffsets.push(offset)
    if (offset === 4) return unavailable
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        siblingAborted.push(offset)
        reject(new DOMException('Aborted', 'AbortError'))
      }
      if (init?.signal?.aborted) {
        onAbort()
        return
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true })
    })
  })

  await expect(
    completePagedItems('/api/sentinel/alerts', page([alert(0), alert(1)], total)),
  ).rejects.toThrow('Could not load the complete collection.')
  // Offsets beyond the initial 4-worker batch must not be claimed after failure.
  expect(requestedOffsets.every(offset => offset <= 8)).toBe(true)
  expect(siblingAborted.length).toBeGreaterThan(0)
})

it('rejects empty first page with positive total and rejects short assembled collections', async () => {
  const api = mockApi(['GET /api/sentinel/alerts?offset=2'], async () => ok(page([alert(2)], 4)))

  await expect(completePagedItems('/api/sentinel/alerts', page([], 5))).rejects.toThrow('Could not load the complete collection.')
  expect(api.calls).toHaveLength(0)

  // First page has 2 items, total is 4, offset=2 returns only 1 item -> 3 < 4.
  await expect(completePagedItems('/api/sentinel/alerts', page([alert(0), alert(1)], 4))).rejects.toThrow('Could not load the complete collection.')
})

it('rejects a gapped result when an interior page shrinks and the tail grows to preserve aggregate length', async () => {
  // Initial total=5, pageSize=2, first=[0, 1]; offset=2 returns [2] after shrink;
  // offset=4 returns [4, 5] after growth. Aggregate length is 5 === total, but row 3 is skipped.
  mockApi([
    'GET /api/sentinel/alerts?offset=2',
    'GET /api/sentinel/alerts?offset=4',
  ], async url => {
    if (url.includes('offset=2')) {
      return ok({ success: true, items: [alert(2)], total: 3, offset: 2 })
    }
    return ok({ success: true, items: [alert(4), alert(5)], total: 6, offset: 4 })
  })

  await expect(
    completePagedItems('/api/sentinel/alerts', { success: true, items: [alert(0), alert(1)], total: 5, offset: 0 }),
  ).rejects.toThrow('Could not load the complete collection.')

  // Even if the server omits total/offset (or reports the initial total), per-page expected count
  // validation still rejects the short interior page and oversized tail page.
  mockApi([
    'GET /api/sentinel/alerts?offset=2',
    'GET /api/sentinel/alerts?offset=4',
  ], async url => {
    if (url.includes('offset=2')) return ok({ success: true, items: [alert(2)] })
    return ok({ success: true, items: [alert(4), alert(5)] })
  })

  await expect(
    completePagedItems('/api/sentinel/alerts', page([alert(0), alert(1)], 5)),
  ).rejects.toThrow('Could not load the complete collection.')
})

it('rejects pages whose returned total or offset disagrees with the initial snapshot', async () => {
  // Total grew from 5 to 6 even though each page matches its originally expected count.
  mockApi([
    'GET /api/sentinel/alerts?offset=2',
    'GET /api/sentinel/alerts?offset=4',
  ], async url => {
    if (url.includes('offset=2')) {
      return ok({ success: true, items: [alert(2), alert(3)], total: 6, offset: 2 })
    }
    return ok({ success: true, items: [alert(4)], total: 6, offset: 4 })
  })

  await expect(
    completePagedItems('/api/sentinel/alerts', { success: true, items: [alert(0), alert(1)], total: 5, offset: 0 }),
  ).rejects.toThrow('Could not load the complete collection.')

  // Returned offset does not match requested offset.
  mockApi([
    'GET /api/sentinel/alerts?offset=2',
    'GET /api/sentinel/alerts?offset=4',
  ], async url => {
    if (url.includes('offset=2')) {
      return ok({ success: true, items: [alert(0), alert(1)], total: 5, offset: 0 })
    }
    return ok({ success: true, items: [alert(4)], total: 5, offset: 4 })
  })

  await expect(
    completePagedItems('/api/sentinel/alerts', { success: true, items: [alert(0), alert(1)], total: 5, offset: 0 }),
  ).rejects.toThrow('Could not load the complete collection.')
})
