import { describe, expect, it } from 'vitest'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const feeds = [
  { name: 'Wire One', url: 'https://wire-one.example/rss', enabled: true },
  { name: 'Wire Two', url: 'https://wire-two.example/rss', enabled: true },
]

describe('Sentinel dashboard failed feed', () => {
  it('names the failed feed on its own row with the failure category', async () => {
    mockApi([
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/status',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: true,
          feedState: 'degraded',
          enabledFeeds: 2,
          failedFeeds: 1,
          failedFeedDetails: [{ feed: 'Wire Two', category: 'timeout' }],
          config: { enabled: true, feeds, pollIntervalMs: 300_000, maxAlerts: 200, aiClassification: { enabled: false, maxPerHour: 0 }, keywords: { critical: [], warning: [], info: [] } },
        })
      }
      return jsonReply({ items: [] })
    })
    render(<SentinelDashboard />)
    const settingsTab = await screen.findByRole('tab', { name: /Feeds & Settings/ })
    expect(within(settingsTab).getByLabelText('1 failed feed').textContent).toBe('1')
    fireEvent.click(settingsTab)
    const failedRow = (await screen.findByText('Wire Two')).parentElement
    expect(within(failedRow).getByText('Failed last poll: timeout')).toBeTruthy()
    expect(within(screen.getByText('Wire One').parentElement).queryByText(/Failed last poll/)).toBeNull()
  })
})
