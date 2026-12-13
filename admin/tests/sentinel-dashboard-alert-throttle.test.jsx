import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const seen = vi.hoisted(() => ({ options: new Map() }))

vi.mock('../src/hooks/useOwnedResource', async () => {
  const actual = await vi.importActual('../src/hooks/useOwnedResource')
  const useOwnedResource = (source, options) => {
    seen.options.set(typeof source === 'string' ? source : options?.key, options)
    return actual.useOwnedResource(source, options)
  }
  return { ...actual, useOwnedResource }
})

import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'

describe('Sentinel dashboard alert bursts', () => {
  beforeEach(() => {
    seen.options.clear()
    mockApi([
      'GET /api/sentinel/alerts',
      'GET /api/sentinel/status',
    ], async (url) => {
      if (url === '/api/sentinel/status') return jsonReply({ running: false, config: { feeds: [], enabled: false, keywords: { critical: [], warning: [], info: [] } } })
      return jsonReply({ items: [] })
    })
  })

  it('throttles both status and alert refreshes so a burst of sentinel:alert events coalesces', () => {
    render(<SentinelDashboard />)
    expect(seen.options.get('/api/sentinel/status')?.minIntervalMs).toBe(2000)
    expect(seen.options.get('/api/sentinel/alerts')?.minIntervalMs).toBe(2000)
  })
})
