import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen, waitFor, cleanup as unmountRendered } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import TradeHistory from '../src/components/updown/TradeHistory'
import { mockApi } from './fixtures/vitestApi'

const ok = data => Response.json(data)
const alert = (id, title) => ({ id: String(id), title, severity: 'critical' })
const trade = (id, note) => ({ id, note, date: '2026-10-22', cost: 10, returnAmount: 20 })
const page = (items, total = items.length) => ({ success: true, items, total, summary: { count: total, wins: total, totalCost: total * 10, totalReturn: total * 20 } })
function heldPage() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function release(held, response) { await act(async () => { held.resolve(response); await held.promise }) }

const tradesPage0 = 'GET /api/updown/trades?order=desc&limit=50&offset=0'
const tradesPage1 = 'GET /api/updown/trades?order=desc&limit=50&offset=1'

it('keeps a post-save list and summary when the old mount page ignores abort', async () => {
  const held = heldPage()
  let reads = 0, signal
  mockApi([
    tradesPage0,
    'POST /api/updown/trades',
  ], (_url, options) => {
    if (options?.method === 'POST') return Promise.resolve(ok({ success: true }))
    reads += 1
    if (reads === 1) { signal = options.signal; return held.promise }
    return Promise.resolve(ok(page([trade(3, 'Saved trade'), trade(2, 'Old last'), trade(1, 'Old first')])))
  })
  render(<TradeHistory />)
  await waitFor(() => expect(signal).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: /Add Trade/i }))
  fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '20' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText('Note: Saved trade')
  expect(signal.aborted).toBe(true)
  await release(held, ok(page([trade(2, 'Old last')])))
  expect(screen.getByText('Note: Saved trade')).toBeTruthy()
  expect(screen.getByText('3 trades')).toBeTruthy()
  expect(screen.queryByText('Loading trades...')).toBeNull()
})

it('aborts an in-flight Sentinel Load more request on unmount and consumes an abort rejection', async () => {
  const pending = heldPage()
  let signal
  mockApi([
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/alerts?limit=50&offset=1',
    'GET /api/sentinel/status',
  ], (url, options) => {
    if (url.includes('/status')) return Promise.resolve(ok({ config: { enabled: true, feeds: [] } }))
    if (url.includes('offset=')) {
      signal = options.signal
      return pending.promise
    }
    return Promise.resolve(ok(page([alert(1, 'Old')], 6)))
  })
  const mounted = render(<SentinelDashboard />)
  await screen.findByText('Old')
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(signal).toBeTruthy())
  mounted.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => {
    pending.reject(new DOMException('Aborted', 'AbortError'))
    await Promise.resolve()
  })
})

it('aborts an in-flight trade Load more request on unmount and consumes its abort rejection', async () => {
  const held = heldPage()
  let loadMoreSignal
  mockApi([tradesPage0, tradesPage1], (url, options) => {
    if (url.includes('offset=1')) {
      loadMoreSignal = options.signal
      return held.promise
    }
    return Promise.resolve(ok(page([trade(2, 'Newest')], 2)))
  })
  const mounted = render(<TradeHistory />)
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(loadMoreSignal).toBeTruthy())
  mounted.unmount()
  expect(loadMoreSignal.aborted).toBe(true)
  await act(async () => {
    held.reject(new DOMException('Aborted', 'AbortError'))
    await Promise.resolve()
  })
})

it('clearing alerts invalidates a later page of a refresh even when it ignores abort', async () => {
  const held = heldPage()
  let page2Reads = 0, signal
  mockApi([
    'DELETE /api/sentinel/alerts',
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/alerts?limit=50&offset=1',
    'GET /api/sentinel/status',
    'POST /api/sentinel/poll',
  ], (url, options) => {
    if (options?.method && options.method !== 'GET') return Promise.resolve(ok({ success: true }))
    if (url.includes('/status')) return Promise.resolve(ok({ config: { enabled: true, feeds: [] } }))
    if (url.includes('offset=')) {
      page2Reads += 1
      if (page2Reads === 1) return Promise.resolve(ok(page([alert(2, 'Second alert')], 2)))
      signal = options.signal
      return held.promise
    }
    return Promise.resolve(ok(page([alert(1, 'Visible alert')], 2)))
  })
  render(<SentinelDashboard />)
  await screen.findByText('Visible alert')
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByText('Second alert')
  fireEvent.click(screen.getByRole('button', { name: 'Force Poll' }))
  await waitFor(() => expect(signal).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Clear alerts' }))
  await screen.findByText(/No alerts yet/)
  expect(signal.aborted).toBe(true)
  await release(held, ok(page([alert(3, 'Obsolete alert')])))
  expect(screen.queryByText('Visible alert')).toBeNull()
  expect(screen.queryByText('Obsolete alert')).toBeNull()
  expect(screen.getByText(/No alerts yet/)).toBeTruthy()
})

it('unmount aborts a held post-delete refresh as well as initial reads', async () => {
  const held = heldPage()
  let reads = 0, signal
  const existing = trade(1, 'Existing trade')
  mockApi([
    'DELETE /api/updown/trades/1',
    tradesPage0,
  ], (_url, options) => {
    if (options?.method && options.method !== 'GET') return Promise.resolve(ok({ success: true }))
    reads += 1
    if (reads === 1) return Promise.resolve(ok(page([existing])))
    signal = options.signal
    return held.promise
  })
  render(<TradeHistory />)
  await screen.findByText('Note: Existing trade')
  fireEvent.click(screen.getByRole('button', { name: /Delete trade from/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete trade' }))
  await waitFor(() => expect(signal).toBeTruthy())
  // Unmount must also revoke post-action refreshes, not just initial reads.
  unmountRendered()
  expect(signal.aborted).toBe(true)
  await release(held, ok(page([trade(2, 'Obsolete trade')])))
  expect(document.body.textContent).not.toContain('Obsolete trade')
})

it('an obsolete page cannot clear a newer trade read error or finish its loading state', async () => {
  const held = heldPage()
  let reads = 0, signal
  mockApi([
    tradesPage0,
    'POST /api/updown/trades',
  ], (_url, options) => {
    if (options?.method === 'POST') return Promise.resolve(ok({ success: true }))
    reads += 1
    if (reads === 1) { signal = options.signal; return held.promise }
    return Promise.resolve(ok({ success: false, error: 'Current read failed' }))
  })
  render(<TradeHistory />)
  await waitFor(() => expect(signal).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: /Add Trade/i }))
  fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '20' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText('Current read failed')
  await release(held, ok(page([trade(2, 'Stale last'), trade(1, 'Stale trade')], 2)))
  expect(screen.getByText('Current read failed')).toBeTruthy()
  expect(screen.queryByText('Note: Stale trade')).toBeNull()
  expect(screen.queryByText('2 trades')).toBeNull()
})
