import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import ExchangeKeysPage from '../src/components/ExchangeKeysPage'
import KeysConfig from '../src/components/KeysConfig'
import FleetTriageToolbar from '../src/components/FleetTriageToolbar'
import UpDipPanel from '../src/components/updown/UpDipPanel'
import ArbitrageDashboard from '../src/components/arbitrage/Dashboard'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
})

const expectStatusBadge = (el) => {
  expect(el.tagName).toBe('SPAN')
  expect(el.className).toContain('border')
  expect(el.className).toContain('forced-colors:border-[CanvasText]')
}

describe('ExchangeKeysPage and KeysConfig standardization', () => {
  it('renders single-row scrollable exchange tabs with matching muted Not configured badges and singular fund copy', async () => {
    window.history.replaceState({}, '', '/keys/coinbase')
    mockApi([
      'GET /api/coinbase/keys',
      'GET /api/gemini/keys',
      'GET /api/cryptocom/keys',
    ], async () => jsonReply({ configured: false, fields: {} }))

    renderWithToasts(
      <BrowserRouter>
        <ExchangeKeysPage funds={[{ name: 'coinbase', pair: 'BTC-USDC' }]} />
      </BrowserRouter>,
    )

    const nav = screen.getByRole('navigation', { name: 'Exchanges' })
    expect(nav.className).toContain('flex-nowrap')
    expect(nav.className).toContain('overflow-x-auto')
    expect(nav.className).toContain('no-scrollbar')
    expect(nav.className).toContain('-mb-px')
    expect(nav.className).not.toContain('flex-wrap')

    const links = within(nav).getAllByRole('link')
    expect(links).toHaveLength(3)
    for (const link of links) {
      expect(link.className).toContain('shrink-0')
      expect(link.className).toContain('min-h-11')
    }
    expect(links[0].getAttribute('aria-current')).toBe('page')

    // Wait for status fetches to resolve to "Not configured" in both tab bar and card header
    const notConfiguredBadges = await screen.findAllByText('Not configured')
    expect(notConfiguredBadges.length).toBeGreaterThanOrEqual(4)
    for (const badge of notConfiguredBadges) {
      expectStatusBadge(badge)
      expect(badge.className).toContain('bg-gray-700')
      expect(badge.className).not.toContain('bg-amber-')
    }

    expect(screen.getByText('These keys are used by 1 Coinbase fund: BTC-USDC.')).toBeTruthy()
  })

  it('uses plural shared-fund copy in KeysConfig when multiple funds use the exchange keys', async () => {
    mockApi(['GET /api/coinbase/keys'], async () => jsonReply({ configured: false, fields: {} }))
    renderWithToasts(
      <KeysConfig
        exchange="coinbase"
        funds={[
          { name: 'coinbase', pair: 'BTC-USDC' },
          { name: 'coinbase', pair: 'ETH-USDC' },
        ]}
      />,
    )
    expect(await screen.findByText('These keys are shared by all 2 Coinbase funds: BTC-USDC, ETH-USDC.')).toBeTruthy()
  })
})

describe('Shared UI primitives adoption across admin views', () => {
  it('renders FleetTriageToolbar exchange and sort dropdowns via FormSelect with accessible labels', () => {
    const onExchangeFilterChange = vi.fn()
    const onSortFieldChange = vi.fn()
    render(
      <FleetTriageToolbar
        triageFilter="all"
        onTriageFilterChange={vi.fn()}
        triageCounts={{ all: 2, attention: 0, running: 2, stopped: 0, closed: 0 }}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
        exchangeFilter="all"
        onExchangeFilterChange={onExchangeFilterChange}
        activeExchanges={['coinbase', 'gemini']}
        sortField="pair"
        sortDir="asc"
        onSortFieldChange={onSortFieldChange}
        onToggleSortDir={vi.fn()}
        viewMode="cards"
        onViewModeChange={vi.fn()}
      />,
    )

    const exchangeSelect = screen.getByLabelText('Filter by exchange')
    const sortSelect = screen.getByLabelText('Sort funds')
    expect(exchangeSelect.tagName).toBe('SELECT')
    expect(sortSelect.tagName).toBe('SELECT')
    expect(exchangeSelect.className).toContain('min-h-11')
    expect(sortSelect.className).toContain('min-h-11')

    fireEvent.change(exchangeSelect, { target: { value: 'gemini' } })
    expect(onExchangeFilterChange).toHaveBeenCalledWith('gemini')
    fireEvent.change(sortSelect, { target: { value: 'totalReturn' } })
    expect(onSortFieldChange).toHaveBeenCalledWith('totalReturn')
  })

  it('renders Paper only badge in UpDipPanel with StatusBadge and removes text-2xs across the four UpDown components', async () => {
    render(<UpDipPanel data={{ quotes: null, latest: null }} error={null} load={vi.fn()} />)
    const paperBadge = screen.getByText('Paper only')
    expectStatusBadge(paperBadge)
    expect(paperBadge.className).toContain('text-xs')
    expect(paperBadge.className).not.toContain('text-2xs')

    const sources = await Promise.all([
      import('../src/components/updown/UpDipPanel.jsx?raw'),
      import('../src/components/updown/TradeHistory.jsx?raw'),
      import('../src/components/updown/TimeframeGrid.jsx?raw'),
      import('../src/components/updown/ScorecardPanel.jsx?raw'),
    ])
    for (const mod of sources) {
      expect(mod.default).not.toMatch(/\btext-2xs\b/)
    }
  })

  it('renders Modified badge in arbitrage Dashboard settings with StatusBadge', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/snapshot',
      'GET /api/arbitrage/alerts?limit=500',
    ], async (url) => {
      if (url === '/api/arbitrage/status') {
        return jsonReply({
          success: true,
          running: false,
          enabled: false,
          referenceFx: { enabled: false },
          venues: [],
          config: {
            enabled: false,
            homeCurrency: 'USD',
            pollIntervalMs: 60000,
            notionalUsd: 1000,
            alertMinNetBps: 50,
            minAlertNotionalUsd: 500,
            dislocationAlertBps: 300,
            confirmPolls: 2,
            closeAfterPolls: 3,
            bookDepth: 50,
            maxAlerts: 500,
            quoteCurrencies: ['USD', 'USDC'],
            referenceFx: { enabled: false, refreshMs: 300000 },
            venues: {},
          },
        })
      }
      if (url === '/api/arbitrage/snapshot') {
        return jsonReply({ success: true, venues: {} })
      }
      return jsonReply({ success: true, items: [] })
    })

    renderWithToasts(<ArbitrageDashboard />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }))
    const homeInput = await screen.findByLabelText('Home currency')
    fireEvent.change(homeInput, { target: { value: 'EUR' } })
    const panel = screen.getByRole('tabpanel')
    const modifiedBadge = await within(panel).findByText('Modified')
    expectStatusBadge(modifiedBadge)
    expect(modifiedBadge.className).toContain('rounded-full')
  })
})
