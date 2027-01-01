import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard, { SentinelAlertCard } from '../src/components/sentinel/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/lib/router', () => ({
  Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a>,
}))

const status = {
  running: true,
  config: { enabled: true, feeds: [{ name: 'Market News', url: 'https://news.example/rss', enabled: true }] },
  pollCount: 1, totalAlerts: 1, activeAlerts: 1,
}
const alert = { id: 'alert-1', severity: 'warning', source: 'Market News', title: 'Test alert', publishedAt: Date.now() }
const ok = (body = {}) => Response.json(body)

beforeEach(() => {
  mockApi([
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/status',
    'PUT /api/sentinel/config',
  ], async (url, options) => {
    if (url === '/api/sentinel/status') return ok(status)
    if (url.startsWith('/api/sentinel/alerts')) return ok({ items: [alert], total: 1 })
    if (url === '/api/sentinel/config' && options?.method === 'PUT') return ok({ success: true })
    return ok()
  })
})

it('keeps every operational control at a 44px target and the feed switch operable', async () => {
  render(<SentinelDashboard />)
  await screen.findByText('Test alert')

  const alertsTabControls = [
    screen.getByRole('button', { name: 'Disable service' }),
    screen.getByRole('tab', { name: /Alerts/ }),
    screen.getByRole('tab', { name: /Feeds & Settings/ }),
    screen.getByRole('button', { name: /^Dismiss all in list \(\d+\)$/ }),
    screen.getByRole('button', { name: 'Dismiss' }),
    screen.getByRole('button', { name: /Clear all alerts/ }),
  ]
  for (const control of alertsTabControls) expect(control.className, control.textContent).toContain('min-h-11')

  fireEvent.click(screen.getByRole('tab', { name: /Feeds & Settings/ }))
  const feedsTabControls = [
    screen.getByRole('button', { name: 'Remove Market News feed' }),
    screen.getByRole('button', { name: 'Add Feed' }),
    screen.getByRole('switch', { name: 'Enable Market News feed' }),
  ]
  for (const control of feedsTabControls) expect(control.className, control.textContent).toContain('min-h-11')

  const toggle = screen.getByRole('switch', { name: 'Enable Market News feed' })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(toggle)
  await waitFor(() => expect(fetch.mock.calls.some(([url, o]) => url === '/api/sentinel/config' && o?.method === 'PUT')).toBe(true))
})

it('submits a new feed on Enter', async () => {
  render(<SentinelDashboard />)
  await screen.findByText('Test alert')
  fireEvent.click(screen.getByRole('tab', { name: /Feeds & Settings/ }))
  fireEvent.change(screen.getByLabelText('Feed name'), { target: { value: 'Other' } })
  fireEvent.change(screen.getByLabelText('RSS feed URL'), { target: { value: 'https://other.example/rss' } })
  fireEvent.submit(screen.getByLabelText('Feed name').closest('form'))
  await waitFor(() => expect(fetch.mock.calls.some(([url, o]) => url === '/api/sentinel/config' && o?.method === 'PUT')).toBe(true))
})

it('gives Affected funds links 44px targets with compact fine-pointer desktop sizing', () => {
  const coinbaseFunds = [
    { name: 'coinbase', pair: 'BTC-USDC', regimeRunning: true, lifecycle: 'active' },
    { name: 'coinbase', pair: 'ETH-USDC', regimeRunning: true, lifecycle: 'active' },
    { name: 'coinbase', pair: 'SOL-USDC', regimeRunning: true, lifecycle: 'active' },
    { name: 'coinbase', pair: 'LINK-USDC', regimeRunning: false, lifecycle: 'active' },
    { name: 'coinbase', pair: 'AVAX-USDC', regimeRunning: false, lifecycle: 'active' },
    { name: 'coinbase', pair: 'DOGE-USDC', regimeRunning: false, lifecycle: 'active' },
  ]
  const coinbaseAlert = {
    id: 'a-touch', severity: 'critical', category: 'market_event', source: 'CoinDesk',
    title: 'Coinbase API degraded', publishedAt: Date.now(),
  }
  render(<SentinelAlertCard alert={coinbaseAlert} funds={coinbaseFunds} onDismiss={() => {}} />)

  const fundLinks = [
    screen.getByRole('link', { name: 'coinbase / BTC-USDC · Running' }),
    screen.getByRole('link', { name: 'coinbase / ETH-USDC · Running' }),
    screen.getByRole('link', { name: 'coinbase / SOL-USDC · Running' }),
    screen.getByRole('link', { name: 'coinbase / AVAX-USDC · Stopped' }),
  ]
  const moreLink = screen.getByRole('link', { name: '+2 more' })
  const overviewLink = screen.getByRole('link', { name: 'View in Overview →' })
  for (const link of [...fundLinks, moreLink, overviewLink]) {
    expect(link.className, link.textContent).toContain('min-h-11')
    expect(link.className, link.textContent).toContain('md:pointer-fine:min-h-6')
  }
})
