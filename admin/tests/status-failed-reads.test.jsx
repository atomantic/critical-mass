import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/hooks/useUpDownSocket', () => ({
  useUpDownSocket: () => ({ connected: true, tick: null, indicators: null, signal: null, scorecard: null }),
}))
vi.mock('../src/components/updown/PriceChart', () => ({ default: () => null }))


const ok = body => Response.json(body)
const unavailable = error => Response.json({ success: false, error }, { status: 503 })

const sentinelStatus = {
  running: true,
  config: { enabled: true, feeds: [{ name: 'Market News', url: 'https://news.example/rss', enabled: true }] },
  pollCount: 3,
}

describe('Sentinel dashboard failed reads', () => {
  it('reports a failed status read instead of a disabled service and blocks Add Feed from replacing the saved list', async () => {
    let down = true
    mockApi(['GET /api/sentinel/alerts?limit=50', 'GET /api/sentinel/status'], async (url) => {
      if (url === '/api/sentinel/status') return down ? unavailable('Sentinel status store is unavailable') : ok(sentinelStatus)
      if (url.startsWith('/api/sentinel/alerts')) return ok({ items: [] })
      return ok({})
    })
    render(<SentinelDashboard />)

    expect(await screen.findByText('Sentinel status store is unavailable')).toBeTruthy()
    expect(screen.getByText('Status unavailable')).toBeTruthy()
    expect(screen.queryByText('Disabled')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /Feeds & Settings/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Feed name' }), { target: { value: 'Second feed' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'RSS feed URL' }), { target: { value: 'https://second.example/rss' } })
    expect(screen.getByRole('button', { name: 'Add Feed' }).disabled).toBe(true)

    down = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Market News')).toBeTruthy()
    expect(screen.queryByText('Sentinel status store is unavailable')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add Feed' }).disabled).toBe(false)
  })

  it('reports a failed alerts read instead of "No alerts yet"', async () => {
    mockApi(['GET /api/sentinel/alerts?limit=50', 'GET /api/sentinel/status'], async (url) => {
      if (url === '/api/sentinel/status') return ok(sentinelStatus)
      if (url.startsWith('/api/sentinel/alerts')) return unavailable('Alerts store is unavailable')
      return ok({})
    })
    render(<SentinelDashboard />)

    expect(await screen.findByText('Alerts store is unavailable')).toBeTruthy()
    expect(screen.queryByText(/No alerts yet/)).toBeNull()
  })

  it('reads a severity filter from the server and reports an empty answer as no matching alerts', async () => {
    const items = [
      { id: 'a', severity: 'info', title: 'Info alert' },
      { id: 'c', severity: 'critical', title: 'Critical alert' },
    ]
    mockApi([
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&severity=critical',
      'GET /api/sentinel/alerts?limit=50&severity=warning',
      'GET /api/sentinel/status',
    ], (url) => {
      if (url === '/api/sentinel/status') return Promise.resolve(ok(sentinelStatus))
      const severity = new URL(url, 'http://localhost').searchParams.get('severity')
      const matching = severity ? items.filter(item => item.severity === severity) : items
      return Promise.resolve(ok({ items: matching, total: matching.length }))
    })
    render(<SentinelDashboard />)
    await screen.findByText('Critical alert')

    fireEvent.change(screen.getByRole('combobox', { name: 'Alert filter' }), { target: { value: 'critical' } })
    await screen.findByRole('button', { name: 'Dismiss matching active (1)' })
    expect(screen.queryByText('Info alert')).toBeNull()

    fireEvent.change(screen.getByRole('combobox', { name: 'Alert filter' }), { target: { value: 'warning' } })
    expect(await screen.findByText('No matching alerts.')).toBeTruthy()
    expect(screen.queryByText(/No alerts yet/)).toBeNull()
  })
})

describe('UpDown dashboard failed status read', () => {
  it('shows an error with Retry instead of a stopped engine and empty contract', async () => {
    let down = true
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    mockApi([
      'GET /api/btc-feed/seconds?seconds=300',
      'GET /api/updown/config',
      'GET /api/updown/providers',
      'GET /api/updown/status',
      'GET /api/updown/trades?order=desc&limit=50&offset=0',
      'GET /api/updown/up-dip',
    ], async (url) => {
      if (url === '/api/updown/status') {
        return down ? unavailable('UpDown engine is restarting') : ok({ success: true, running: true, contract: { target: 70000, stop: 65000, range: 500, direction: 'up' }, position: null })
      }
      if (url.startsWith('/api/updown/trades')) return ok({ success: true, items: [], summary: null })
      if (url === '/api/updown/providers') return ok({ success: true, providers: [] })
      return ok({})
    })
    render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)

    expect((await screen.findByRole('alert')).textContent).toContain('UpDown engine is restarting')
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()

    down = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(screen.queryByText('UpDown engine is restarting')).toBeNull()
  })
})
