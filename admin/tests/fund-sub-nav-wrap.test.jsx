import React from 'react'
import { expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import FundSubNav from '../src/components/shell/FundSubNav'
import { BrowserRouter } from '../src/lib/router'

const TABS = [
  { path: '', name: 'Dashboard' },
  { path: '/transactions', name: 'Transactions' },
  { path: '/config', name: 'Config' },
  { path: '/keys', name: 'API Keys' },
  { path: '/logs', name: 'Logs' },
]

it('renders fund tabs on a single horizontally scrollable row with flush underline and preserves native links and aria-current', () => {
  render(
    <BrowserRouter>
      <FundSubNav
        tabs={TABS}
        buildPath={(path) => `/coinbase/BTC-USDC${path}`}
        isActiveTab={(path) => path === '/keys'}
        fundsUnavailable={false}
        exchangesError={null}
        retryExchanges={vi.fn()}
        currentExchange="coinbase"
        currentPair="BTC-USDC"
        exchanges={[{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }]}
        onExchangeChange={vi.fn()}
        onAddFund={vi.fn()}
        regimeRunning={false}
        regimeDryRun={false}
        regimeLifecycle="active"
        wsConnected={true}
        fundActions={{ pendingAction: null, start: vi.fn(), stop: vi.fn() }}
      />
    </BrowserRouter>
  )

  const nav = screen.getByRole('navigation', { name: 'Fund views' })
  const links = within(nav).getAllByRole('link')
  expect(links.map((link) => link.textContent)).toEqual(['Dashboard', 'Transactions', 'Config', 'API Keys', 'Logs', 'Backups'])

  const backupsLink = within(nav).getByRole('link', { name: 'Backups' })
  expect(backupsLink.getAttribute('href')).toBe('/backups?tab=snapshots&fund=coinbase/BTC-USDC')
  expect(backupsLink.getAttribute('aria-current')).toBeNull()

  const tabStrip = links[0].parentElement
  expect(tabStrip.className).toContain('flex-nowrap')
  expect(tabStrip.className).toContain('overflow-x-auto')
  expect(tabStrip.className).toContain('no-scrollbar')
  expect(tabStrip.className).toContain('-mb-px')
  expect(tabStrip.className).not.toContain('flex-wrap')

  for (const link of links) {
    expect(link.className).toContain('shrink-0')
    expect(link.className).toContain('min-h-11')
  }

  const activeLink = within(nav).getByRole('link', { name: 'API Keys' })
  expect(activeLink.getAttribute('aria-current')).toBe('page')
  expect(within(nav).getByRole('link', { name: 'Logs' }).getAttribute('aria-current')).toBeNull()
})
