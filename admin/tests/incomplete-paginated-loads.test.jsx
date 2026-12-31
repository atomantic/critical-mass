import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import TradeHistory from '../src/components/updown/TradeHistory'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/lib/router', () => ({ Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a> }))
const ok = data => Response.json(data)
const unavailable = Response.json({}, { status: 503 })
const page = (items, total = items.length, summary) => ({ success: true, items, total, summary })
// detectedAt keeps the fixture inside the banner's 48-hour active window.
const alert = (id, severity = 'info') => ({ id: String(id), severity, title: `Synthetic alert ${id}`, detectedAt: new Date().toISOString() })
const critical = alert(500, 'critical')
const trade = (id, note) => ({ id, note, date: '2026-10-22', cost: 10, returnAmount: 20 })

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

const tradesPage0 = 'GET /api/updown/trades?order=desc&limit=50&offset=0'

it('initial failed trade history read is an error, and retry adopts the newest page and full-history summary', async () => {
  let down = true
  mockApi([tradesPage0], async () => down
    ? unavailable
    : ok(page([trade(2, 'Second trade'), trade(1, 'First trade')], 2, { count: 2, wins: 2 })))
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

it('trade refresh failure preserves its previous table and summary until a successful retry', async () => {
  let reads = 0
  mockApi([
    tradesPage0,
    'POST /api/updown/trades',
  ], async (_url, options) => {
    if (options?.method === 'POST') return ok({ success: true })
    reads += 1
    if (reads === 1) return ok(page([trade(1, 'Saved snapshot')], 1, { count: 1, wins: 1 }))
    if (reads === 2) return unavailable
    return ok(page([trade(3, 'Later trade'), trade(2, 'Replacement snapshot')], 2, { count: 2, wins: 2 }))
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
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Note: Later trade')
  expect(screen.getByText('2 trades')).toBeTruthy()
  expect(screen.queryByText('Note: Saved snapshot')).toBeNull()
})
