import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import { renderWithToasts as render } from './renderWithToasts'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/components/charts/BTCPriceChart', () => ({ default: () => null }))
vi.mock('../src/components/updown/SecondChart', () => ({ default: () => null }))

it('formats caught service action exceptions through formatOperatorErrorText instead of raw error.message', async () => {
  fakeRealtime({ shared: true, startConnected: true })
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    'GET /api/updown/trades?order=desc&limit=50&offset=0',
    'GET /api/updown/providers',
    'POST /api/updown/start',
  ], async (url, options) => {
    if (url === '/api/updown/start' && options?.method === 'POST') {
      throw new DOMException('IPC not connected (coinbase)', 'AbortError')
    }
    if (url === '/api/updown/status') {
      return Response.json({ running: false, signalHistory: [], scorecard: {} })
    }
    if (url.startsWith('/api/updown/trades')) {
      return Response.json({ success: true, items: [] })
    }
    return Response.json({})
  })

  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  fireEvent.click(await screen.findByRole('button', { name: 'Start' }))

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Coinbase engine is offline')
  expect(alert.textContent).not.toContain('IPC not connected (coinbase)')
})
