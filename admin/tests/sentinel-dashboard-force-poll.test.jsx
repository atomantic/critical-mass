import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const baseConfig = {
  feeds: [],
  pollIntervalMs: 300_000,
  maxAlerts: 200,
  aiClassification: { enabled: false, maxPerHour: 0 },
  keywords: { critical: [], warning: [], info: [] },
}

const useStatus = (enabled) => {
  mockApi([
    'GET /api/sentinel/alerts',
    'GET /api/sentinel/status',
  ], async (url) => {
    if (url === '/api/sentinel/status') return jsonReply({ running: false, config: { ...baseConfig, enabled } })
    return jsonReply({ items: [] })
  })
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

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
})
