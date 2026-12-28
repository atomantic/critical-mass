import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))

const response = (data) => Response.json(data, { status: 200 })

let api
beforeEach(() => {
  window.history.replaceState({}, '', '/')
  api = mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'GET /api/sentinel/status',
  ], (url) => {
    if (url === '/api/exchanges') {
      return Promise.resolve(response({
        exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', regimeRunning: true, lifecycle: 'active' }],
      }))
    }
    if (url.includes('/regime/status')) {
      return Promise.resolve(response({ status: { isRunning: true, isDryRun: false, lifecycle: { lifecycle: 'active' } } }))
    }
    if (url.includes('/config')) {
      return Promise.resolve(response({ productId: 'BTC-USDC', regime: { enabled: true } }))
    }
    return Promise.resolve(response({}))
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const mountApp = () => render(<BrowserRouter><App /></BrowserRouter>)

describe('Global RealtimeOfflineBanner', () => {
  it('avoids a false offline flash during initial handshake and appears if the handshake fails', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: false, autoConnect: false })
    mountApp()

    await screen.findByRole('heading', { name: 'Funds' })
    expect(screen.queryByText(/Live updates paused/i)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reconnect now' })).toBeNull()

    // Failing the initial handshake settles the connection state and surfaces the banner.
    act(() => socket.latest().fail())
    expect(screen.getByText(/Live updates paused/i)).toBeTruthy()
    expect(screen.getByText(/may be stale/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reconnect now' })).toBeTruthy()
    expect(api).toBeTruthy()
  })

  it.each([
    ['Overview', '/'],
    ['Gateway Logs', '/gateway/logs'],
    ['Fund Config', '/coinbase/BTC-USDC/config'],
  ])('shows the global offline banner on %s (%s) when WebSocket drops and clears it on Reconnect now', async (_label, path) => {
    vi.useFakeTimers()
    window.history.replaceState({}, '', path)
    const socket = fakeRealtime({ shared: true, startConnected: true, autoConnect: false })
    const { unmount } = mountApp()

    expect(screen.queryByText(/Live updates paused/i)).toBeNull()

    // Drop the active socket; realtime.js enters exponential backoff.
    const connectionsBeforeDrop = socket.connections.length
    act(() => socket.latest().fail())

    expect(screen.getByText(/Live updates paused/i)).toBeTruthy()
    const reconnectBtn = screen.getByRole('button', { name: 'Reconnect now' })
    expect(reconnectBtn.disabled).toBe(false)

    // Clicking Reconnect now skips the backoff timer immediately and shows busy label.
    fireEvent.click(reconnectBtn)
    expect(socket.connections.length).toBe(connectionsBeforeDrop + 1)
    const busyBtn = screen.getByRole('button', { name: 'Reconnecting...' })
    expect(busyBtn.getAttribute('aria-disabled')).toBe('true')

    // If the manual reconnect attempt fails, the button returns to clickable Reconnect now.
    act(() => socket.latest().fail())
    expect(screen.getByRole('button', { name: 'Reconnect now' }).disabled).toBe(false)

    // A second click opens a new socket immediately; accepting clears the banner.
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect now' }))
    expect(screen.getByRole('button', { name: 'Reconnecting...' }).getAttribute('aria-disabled')).toBe('true')
    act(() => socket.latest().accept())

    expect(screen.queryByText(/Live updates paused/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /Reconnect/i })).toBeNull()

    unmount()
    expect(getRealtimeClient().listeners('connect_error')).toHaveLength(0)
  })

  it('keeps local navigation interactive while the offline banner is visible', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: true, autoConnect: false })
    mountApp()

    await screen.findByRole('heading', { name: 'Funds' })
    act(() => socket.latest().fail())
    expect(screen.getByText(/Live updates paused/i)).toBeTruthy()

    const gatewayLink = screen.getAllByRole('link', { name: 'Gateway' })[0]
    fireEvent.click(gatewayLink)
    await waitFor(() => expect(window.location.pathname).toBe('/gateway'))
    expect(screen.getByText(/Live updates paused/i)).toBeTruthy()
  })
})
