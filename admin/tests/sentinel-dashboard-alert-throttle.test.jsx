import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const seen = vi.hoisted(() => ({ options: new Map() }))

vi.mock('../src/hooks/useOwnedResource', async () => {
  const actual = await vi.importActual('../src/hooks/useOwnedResource')
  const useOwnedResource = (source, options) => {
    seen.options.set(typeof source === 'string' ? source : options?.key, options)
    return actual.useOwnedResource(source, options)
  }
  return { ...actual, useOwnedResource }
})

const alertsPath = '/api/sentinel/alerts'
const statusPath = '/api/sentinel/status'
const pathOf = call => new URL(call.url).pathname
const countOf = (calls, path) => calls.filter(call => pathOf(call) === path).length

describe('Sentinel dashboard alert bursts', () => {
  let api
  let socket
  beforeEach(() => {
    seen.options.clear()
    socket = fakeRealtime({ shared: true, startConnected: true })
    api = mockApi([
      `GET ${alertsPath}?limit=50`,
      `GET ${statusPath}`,
    ], async (url) => {
      if (url === statusPath) return jsonReply({ running: false, config: { feeds: [], enabled: false, keywords: { critical: [], warning: [], info: [] } } })
      return jsonReply({ items: [] })
    })
  })

  it('throttles both status and alert refreshes', () => {
    render(<SentinelDashboard />)
    expect(seen.options.get(statusPath)?.minIntervalMs).toBe(2000)
    expect(seen.options.get(alertsPath)?.minIntervalMs).toBe(2000)
  })

  it('coalesces a burst of sentinel:alert events into a few alert requests', async () => {
    render(<SentinelDashboard />)
    await vi.waitFor(() => expect(countOf(api.calls, alertsPath)).toBeGreaterThanOrEqual(1), { timeout: 5000 })
    await act(async () => { await new Promise(r => setTimeout(r, 2500)) })
    const alertsBefore = countOf(api.calls, alertsPath)

    act(() => {
      for (let i = 0; i < 10; i++) socket.emit('sentinel:alert', { id: `a${i}` })
    })
    await act(async () => { await new Promise(r => setTimeout(r, 2500)) })

    // Unthrottled, ten events would issue ten or more alert requests; the throttle
    // allows a leading and a trailing run at most.
    const added = countOf(api.calls, alertsPath) - alertsBefore
    expect(added).toBeGreaterThanOrEqual(1)
    expect(added).toBeLessThanOrEqual(2)
  })
})
