import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const baseConfig = {
  feeds: [{ name: 'Market News', url: 'https://news.example/rss', enabled: true }],
  pollIntervalMs: 300_000,
  maxAlerts: 200,
  aiClassification: { enabled: false, maxPerHour: 0 },
  keywords: { critical: [], warning: [], info: [] },
}

const useStatus = (enabled) => {
  mockApi([
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/status',
  ], async (url) => {
    if (url === '/api/sentinel/status') return jsonReply({ running: false, config: { ...baseConfig, enabled } })
    return jsonReply({ items: [], total: 0 })
  })
}


describe('Sentinel dashboard Force Poll', () => {
  it('is disabled while Sentinel is disabled', async () => {
    useStatus(false)
    render(<SentinelDashboard />)
    const button = await screen.findByRole('button', { name: 'Force Poll' })
    expect(button.disabled).toBe(true)
    expect(button.title).toBe('Enable the service first')
  })

  it('is enabled while Sentinel is enabled', async () => {
    useStatus(true)
    render(<SentinelDashboard />)
    const button = await screen.findByRole('button', { name: 'Force Poll' })
    expect(button.disabled).toBe(false)
  })

  it('updates status from POST /api/sentinel/poll without calling GET /api/sentinel/status and preserves config', async () => {
    let pollTriggered = false
    const api = mockApi([
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/status',
      'POST /api/sentinel/poll',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: true,
          pollCount: 3,
          totalAlerts: 1,
          activeAlerts: 1,
          criticalAlerts: 0,
          warningAlerts: 1,
          config: { ...baseConfig, enabled: true },
        })
      }
      if (url === '/api/sentinel/poll' && options?.method === 'POST') {
        pollTriggered = true
        // Mirrors real gateway response: includes monitor status + acquisition, omits `config`.
        return jsonReply({
          success: true,
          acquisition: 'healthy',
          running: true,
          pollCount: 4,
          totalAlerts: 2,
          activeAlerts: 2,
          criticalAlerts: 1,
          warningAlerts: 1,
          feedState: 'healthy',
        })
      }
      return jsonReply({
        items: pollTriggered
          ? [
            { id: 'c1', severity: 'critical', title: 'New critical alert', dismissed: false },
            { id: 'w1', severity: 'warning', title: 'Existing warning', dismissed: false },
          ]
          : [{ id: 'w1', severity: 'warning', title: 'Existing warning', dismissed: false }],
      })
    })

    render(<SentinelDashboard />)
    await screen.findByText('Polls: 3')
    expect(screen.getByRole('tab', { name: /Alerts/ }).textContent).toContain('1')
    expect(screen.queryByRole('heading', { name: 'RSS Feeds' })).toBeNull()

    const statusCallsBefore = api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status').length
    expect(statusCallsBefore).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: 'Force Poll' }))

    await screen.findByText('Polls: 4')
    await screen.findByText('New critical alert')
    expect(screen.getByText('Alerts: 2')).toBeTruthy()
    expect(screen.getByText('Active (last 48 h): 2')).toBeTruthy()
    expect(screen.getByLabelText('Active (last 48 h): 2', { selector: '[aria-label]' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Alerts/ }).textContent).toContain('2')
    // status.config must remain intact (feeds and enabled state preserved).
    expect(screen.getByRole('button', { name: 'Disable service' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /Feeds & Settings/ }))
    expect(screen.getByText('Market News')).toBeTruthy()
    // No trailing GET /api/sentinel/status call after POST /api/sentinel/poll.
    const statusCallsAfter = api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status').length
    expect(statusCallsAfter).toBe(statusCallsBefore)
  })

  it('opens Clear all confirmation using loaded allAlerts without extra unfiltered alert requests', async () => {
    const seededAlerts = [
      { id: 'c1', severity: 'critical', title: 'Critical 1', dismissed: false },
      { id: 'w1', severity: 'warning', title: 'Warning 1', dismissed: false },
      { id: 'i1', severity: 'info', title: 'Info 1', dismissed: true },
    ]
    const api = mockApi([
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&severity=critical',
      'GET /api/sentinel/status',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({ running: true, config: { ...baseConfig, enabled: true } })
      }
      const severity = new URL(url, 'http://localhost').searchParams.get('severity')
      const items = severity ? seededAlerts.filter(a => a.severity === severity) : seededAlerts
      return jsonReply({ items, total: items.length })
    })

    render(<SentinelDashboard />)
    await screen.findByText('Critical 1')

    // Filter down to critical only; Clear all must still count all 3 alerts and 2 undismissed.
    fireEvent.change(screen.getByRole('combobox', { name: 'Alert filter' }), { target: { value: 'critical' } })
    await waitFor(() => expect(screen.queryByText('Warning 1')).toBeNull())
    await screen.findByText('Critical 1')
    const unfilteredCalls = () => api.calls.filter(c => new URL(c.url).search === '?limit=50').length
    const alertCallsBefore = unfilteredCalls()
    expect(alertCallsBefore).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))

    expect(await screen.findByRole('heading', { name: 'Clear all 3 alerts?' })).toBeTruthy()
    expect(screen.getByText(/including 2 undismissed/)).toBeTruthy()
    const alertCallsAfter = unfilteredCalls()
    expect(alertCallsAfter).toBe(alertCallsBefore)
  })

  it('shows setup guidance when no RSS feeds are configured and no alerts exist', async () => {
    mockApi([
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/status',
    ], async (url) => {
      if (url === '/api/sentinel/status') return jsonReply({ running: false, config: { ...baseConfig, feeds: [], enabled: false } })
      return jsonReply({ items: [], total: 0 })
    })

    render(<SentinelDashboard />)
    expect(await screen.findByText('No alerts yet')).toBeTruthy()
    expect(screen.getByText('Add at least one RSS feed in Feeds & Settings and enable the service to start monitoring.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Go to Feeds & Settings' }))
    expect(screen.getByRole('tab', { name: /Feeds & Settings/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('heading', { name: 'RSS Feeds' })).toBeTruthy()
  })

  it('shows disabled-service empty state with an inline Enable service button when feeds exist and service is disabled', async () => {
    let enabled = false
    const api = mockApi([
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/status',
      'PUT /api/sentinel/config',
    ], async (url, options) => {
      if (url === '/api/sentinel/config' && options?.method === 'PUT') {
        enabled = JSON.parse(options.body).enabled
        return jsonReply({ config: { ...baseConfig, enabled } })
      }
      if (url === '/api/sentinel/status') return jsonReply({ running: enabled, config: { ...baseConfig, enabled } })
      return jsonReply({ items: [], total: 0 })
    })

    render(<SentinelDashboard />)
    const emptyHeading = await screen.findByText('No alerts yet — service is disabled')
    expect(screen.getByText('1 RSS feed configured. Enable the service to start polling for alerts.')).toBeTruthy()

    const emptyPanel = emptyHeading.parentElement
    const enableBtn = emptyPanel.querySelector('button')
    expect(enableBtn?.textContent).toBe('Enable service')
    fireEvent.click(enableBtn)

    await screen.findByText('News Sentinel is monitoring your configured feeds. Matching alerts will appear here.')
    expect(enabled).toBe(true)
    expect(api.calls.some(c => new URL(c.url).pathname === '/api/sentinel/config' && c.method === 'PUT')).toBe(true)
  })
})
