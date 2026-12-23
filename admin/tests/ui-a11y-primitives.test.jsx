import React, { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import IconButton from '../src/components/ui/IconButton'
import SegmentedControl from '../src/components/ui/SegmentedControl'
import AppHeader from '../src/components/shell/AppHeader'
import ExchangeSelector from '../src/components/ExchangeSelector'
import ImportPanel from '../src/components/manual-trades/ImportPanel'
import TransactionsRegime from '../src/components/TransactionsRegime'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import TrackedTradesTable from '../src/components/manual-trades/TrackedTradesTable'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts } from './renderWithToasts'

vi.mock('../src/hooks/useRealtimeRefresh', () => ({ default: () => {} }))
vi.mock('../src/hooks/useFundStatus', () => ({
  useFundHeaderStatus: () => ({
    header: { hasStatus: true, engineDown: false, statusSilent: false, marketStale: false, isDryRun: false, error: null },
    reload: vi.fn(),
  }),
}))

afterEach(() => { vi.restoreAllMocks() })

describe('IconButton primitive', () => {
  it('sets aria-label, hides decorative children, and preserves touch-target sizing', () => {
    const onClick = vi.fn()
    render(
      <IconButton label="Edit take profit" title="Edit TP" touchTarget="always" onClick={onClick}>
        ✎
      </IconButton>
    )
    const button = screen.getByRole('button', { name: 'Edit take profit' })
    expect(button.getAttribute('type')).toBe('button')
    expect(button.getAttribute('title')).toBe('Edit TP')
    expect(button.className).toContain('min-h-11')
    expect(button.className).toContain('min-w-11')
    expect(button.className).not.toContain('md:pointer-fine:min-h-0')
    const iconWrapper = button.querySelector('[aria-hidden="true"]')
    expect(iconWrapper).toBeTruthy()
    expect(iconWrapper.textContent).toBe('✎')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('requires a non-empty label prop', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<IconButton>✎</IconButton>)).toThrow(/non-empty label/)
    expect(() => render(<IconButton label="   ">✎</IconButton>)).toThrow(/non-empty label/)
    errorSpy.mockRestore()
  })
})

describe('SegmentedControl primitive', () => {
  it('renders a labelled group with aria-pressed bound to the active value', () => {
    const onChange = vi.fn()
    render(
      <SegmentedControl
        label="Order side"
        value="buy"
        onChange={onChange}
        options={[
          { value: 'all', label: 'All' },
          { value: 'buy', label: 'Buys' },
          { value: 'sell', label: 'Sells' },
        ]}
      />
    )
    const group = screen.getByRole('group', { name: 'Order side' })
    const allBtn = within(group).getByRole('button', { name: 'All' })
    const buyBtn = within(group).getByRole('button', { name: 'Buys' })
    const sellBtn = within(group).getByRole('button', { name: 'Sells' })
    expect(allBtn.getAttribute('aria-pressed')).toBe('false')
    expect(buyBtn.getAttribute('aria-pressed')).toBe('true')
    expect(sellBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(sellBtn)
    expect(onChange).toHaveBeenCalledWith('sell')
  })

  it('requires a non-empty label prop', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<SegmentedControl label="" options={[]} value="" onChange={() => {}} />)).toThrow(/non-empty label/)
    errorSpy.mockRestore()
  })
})

describe('AppHeader mobile menu accessibility', () => {
  function HeaderHarness({ initialOpen = false }) {
    const [open, setOpen] = useState(initialOpen)
    return (
      <BrowserRouter>
        <AppHeader
          mobileMenuOpen={open}
          onToggleMobileMenu={() => setOpen((prev) => !prev)}
          onMobileSection={() => setOpen(false)}
        />
      </BrowserRouter>
    )
  }

  it('exposes expanded state, controls mobile-section-nav, hides decorative SVGs, and dismisses on Escape with focus restoration', () => {
    render(<HeaderHarness />)
    const toggle = screen.getByRole('button', { name: 'Toggle menu' })
    expect(toggle.getAttribute('type')).toBe('button')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBe('mobile-section-nav')
    expect(toggle.querySelector('svg').getAttribute('aria-hidden')).toBe('true')
    expect(document.getElementById('mobile-section-nav')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.querySelector('svg').getAttribute('aria-hidden')).toBe('true')
    const mobileNav = document.getElementById('mobile-section-nav')
    expect(mobileNav).toBeTruthy()
    expect(mobileNav.tagName).toBe('NAV')

    const navLink = within(mobileNav).getByRole('link', { name: 'Backups' })
    navLink.focus()
    expect(document.activeElement).toBe(navLink)

    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById('mobile-section-nav')).toBeNull()
    expect(document.activeElement).toBe(toggle)
  })

  it('ignores Escape when the mobile menu is closed so modals and other popovers are unaffected', () => {
    const onToggle = vi.fn()
    render(
      <BrowserRouter>
        <AppHeader mobileMenuOpen={false} onToggleMobileMenu={onToggle} onMobileSection={vi.fn()} />
      </BrowserRouter>
    )
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(true)
    expect(onToggle).not.toHaveBeenCalled()
  })
})

describe('ExchangeSelector accessibility', () => {
  it('sets aria-current on the selected fund, exposes exchange name for mobile screen readers, and hides decorative icons', () => {
    const exchanges = [
      { name: 'coinbase', pair: 'BTC-USD', regimeRunning: true },
      { name: 'gemini', pair: 'ETH-USD', regimeRunning: false },
    ]
    render(
      <ExchangeSelector
        currentExchange="coinbase"
        currentPair="BTC-USD"
        exchanges={exchanges}
        onChange={vi.fn()}
        onAddFund={vi.fn()}
        onRefresh={vi.fn()}
      />
    )
    const trigger = screen.getByRole('button', { name: /coinbase.*BTC-USD/i })
    expect(trigger.getAttribute('type')).toBe('button')
    const exchangeNameSpan = within(trigger).getByText('coinbase')
    expect(exchangeNameSpan.className).toContain('sr-only')
    expect(exchangeNameSpan.className).toContain('md:not-sr-only')
    expect(trigger.querySelector('svg').getAttribute('aria-hidden')).toBe('true')
    expect(trigger.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThanOrEqual(2)

    fireEvent.click(trigger)
    const popup = document.getElementById('exchange-selector-options')
    const activeOption = within(popup).getByRole('button', { name: /coinbase.*BTC-USD/i })
    const inactiveOption = within(popup).getByRole('button', { name: /gemini.*ETH-USD/i })
    expect(activeOption.getAttribute('type')).toBe('button')
    expect(activeOption.getAttribute('aria-current')).toBe('true')
    expect(inactiveOption.getAttribute('type')).toBe('button')
    expect(inactiveOption.getAttribute('aria-current')).toBeNull()
    expect(activeOption.querySelector('[aria-hidden="true"]')).toBeTruthy()
    for (const svg of popup.querySelectorAll('svg')) {
      expect(svg.getAttribute('aria-hidden')).toBe('true')
    }
  })
})

describe('SegmentedControl adoption in ImportPanel and TransactionsRegime', () => {
  it('exposes aria-pressed on ImportPanel tab and sell-orphan mode selectors', () => {
    function PanelHarness() {
      const [draft, setDraft] = useState({
        order: { orderId: 'sell-12345678', side: 'sell', totalBtc: 0.01, avgPrice: 50000, totalUsdc: 500 },
        importTab: 'orphan',
        selectedMatch: null,
        remainderAsReserves: false,
        importMode: 'record',
        recoveryBuyPrice: '48500',
        existingBuyOrderId: '',
        createBody: false,
        importNote: '',
      })
      const panel = {
        draft,
        importError: null,
        matchSuggestions: [{ orderId: 'buy-1' }],
        buttonState: { disabled: false, label: 'Record Sell' },
        close: vi.fn(),
        updateDraft: (patch) => setDraft((prev) => ({ ...prev, ...patch })),
        toggleMatch: vi.fn(),
        editRecoveryPrice: vi.fn(),
        submit: vi.fn(),
      }
      return <ImportPanel panel={panel} baseCurrency="BTC" quoteCurrency="USD" />
    }

    render(<PanelHarness />)
    const tabGroup = screen.getByRole('group', { name: 'Import type' })
    expect(within(tabGroup).getByRole('button', { name: 'Import as Orphan' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(tabGroup).getByRole('button', { name: /Pair with Match/ }).getAttribute('aria-pressed')).toBe('false')

    const modeGroup = screen.getByRole('group', { name: 'Sell orphan import mode' })
    expect(within(modeGroup).getByRole('button', { name: 'Record Only' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(modeGroup).getByRole('button', { name: 'Place Recovery Buy' }).getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(within(modeGroup).getByRole('button', { name: 'Place Recovery Buy' }))
    expect(within(modeGroup).getByRole('button', { name: 'Record Only' }).getAttribute('aria-pressed')).toBe('false')
    expect(within(modeGroup).getByRole('button', { name: 'Place Recovery Buy' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(within(tabGroup).getByRole('button', { name: /Pair with Match/ }))
    expect(within(tabGroup).getByRole('button', { name: 'Import as Orphan' }).getAttribute('aria-pressed')).toBe('false')
    expect(within(tabGroup).getByRole('button', { name: /Pair with Match/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('exposes aria-pressed on TransactionsRegime side filter buttons', async () => {
    const emptySnapshot = {
      fills: [],
      summary: { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
      pageInfo: { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false },
      cycleIds: [],
      revision: 'rev-1',
    }
    const fillsBase = 'GET /api/coinbase/regime/fills?pair=BTC-USD&paged=true&page=0&pageSize=100'
    const fillsTail = '&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
    mockApi({
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USD': { success: true, trades: [] },
      [`${fillsBase}&side=all${fillsTail}`]: emptySnapshot,
      [`${fillsBase}&side=buy${fillsTail}&revision=rev-1`]: emptySnapshot,
      [`${fillsBase}&side=buy${fillsTail}`]: emptySnapshot,
    })

    await act(async () => {
      renderWithToasts(<TransactionsRegime exchange="coinbase" pair="BTC-USD" productId="BTC-USD" />)
    })

    const sideGroup = await screen.findByRole('group', { name: 'Filter transactions by side' })
    const allBtn = within(sideGroup).getByRole('button', { name: 'All' })
    const buysBtn = within(sideGroup).getByRole('button', { name: 'Buys' })
    const sellsBtn = within(sideGroup).getByRole('button', { name: 'Sells' })
    expect(allBtn.getAttribute('aria-pressed')).toBe('true')
    expect(buysBtn.getAttribute('aria-pressed')).toBe('false')
    expect(sellsBtn.getAttribute('aria-pressed')).toBe('false')

    await act(async () => { fireEvent.click(buysBtn) })
    expect(allBtn.getAttribute('aria-pressed')).toBe('false')
    expect(buysBtn.getAttribute('aria-pressed')).toBe('true')
  })
})

describe('Table headers, status text alternatives, and IconButton adoption', () => {
  it('adds scope="col", sr-only icon-column headers, and IconButton accessible names in OpenOrdersTable', () => {
    const now = Date.now()
    const pendingOrdersList = [
      { orderId: 'tp-low', type: 'body_tp', status: 'open', size: 0.01, price: 52000, tpPercent: 4, placedAt: now - 60_000 },
      { orderId: 'tp-high', type: 'body_tp', status: 'open', size: 0.01, price: 55000, tpPercent: 6, placedAt: now - 60_000 },
      { orderId: 'entry-1', type: 'entry', status: 'open', size: 0.02, price: 49000, placedAt: now - 30_000 },
    ]
    const celestialBodies = [
      { id: 'body-low-0001', tpOrderId: 'tp-low', tpPrice: 52000, costBasis: 450, avgPrice: 50000, buyOrders: [{ orderId: 'a' }, { orderId: 'b' }] },
      { id: 'body-high-002', tpOrderId: 'tp-high', tpPrice: 55000, costBasis: 470, avgPrice: 51000, buyOrders: [{ orderId: 'c' }] },
    ]

    render(
      <OpenOrdersTable
        pendingOrdersList={pendingOrdersList}
        liveFills={[]}
        openFillsTruncated={false}
        dryRunFilled={[]}
        isDryRun={false}
        celestialBodies={celestialBodies}
        asset="BTC"
        isRunning
        openSearchId=""
        setTpEditModal={vi.fn()}
        setRollUpConfirm={vi.fn()}
        setSplitTp={vi.fn()}
      />
    )

    const headers = screen.getAllByRole('columnheader')
    expect(headers.length).toBe(16)
    for (const th of headers) {
      expect(th.getAttribute('scope')).toBe('col')
    }
    expect(screen.getByRole('columnheader', { name: 'Details' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeTruthy()

    const editPct = screen.getByRole('button', { name: 'Edit TP percentage for low-0001' })
    const editPrice = screen.getByRole('button', { name: 'Edit TP price for low-0001' })
    const split = screen.getByRole('button', { name: /Split TP low-0001/ })
    const rollUp = screen.getByRole('button', { name: /Roll up low-0001.*into high-002/ })
    for (const btn of [editPct, editPrice, split, rollUp]) {
      expect(btn.querySelector('[aria-hidden="true"]')).toBeTruthy()
    }
  })

  it('adds scope="col", status dot text alternative, hidden disclosure triangle, and IconButton error dismiss in ManualTrades and TrackedTradesTable', async () => {
    const attentionTrade = {
      id: 'trade-1',
      tradeType: 'sell_first',
      status: 'buy_pending',
      sellOrderId: 'sell-1',
      sellSize: 0.01,
      sellPrice: 52000,
    }
    const unaccountedOrder = {
      orderId: 'order-1234567890',
      side: 'sell',
      totalBtc: 0.01,
      avgPrice: 52000,
      totalUsdc: 520,
      time: '2026-09-01T12:00:00Z',
    }
    let failScan = true
    mockApi({
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USD': {
        success: true,
        trades: [attentionTrade],
        scanStartDate: '2026-09-01T00:00:00.000Z',
      },
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USD': () => (
        failScan
          ? Response.json({ success: false, error: 'Exchange timeout' }, { status: 500 })
          : Response.json({ success: true, pending: false, unaccountedOrders: [unaccountedOrder] })
      ),
    })

    await act(async () => {
      renderWithToasts(<ManualTrades exchange="coinbase" pair="BTC-USD" />)
    })

    const disclosureBtn = screen.getByRole('button', { name: 'Manual Trades' })
    expect(disclosureBtn.querySelector('[aria-hidden="true"]').textContent).toBe('▶')
    expect(screen.getByText('Manual trades need attention').className).toContain('sr-only')

    // Trigger error and verify IconButton dismissal
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fetch' })) })
    expect(screen.getByText('Exchange timeout')).toBeTruthy()
    const dismissBtn = screen.getByRole('button', { name: 'Dismiss error' })
    expect(dismissBtn.querySelector('[aria-hidden="true"]').textContent).toBe('×')
    fireEvent.click(dismissBtn)
    expect(screen.queryByText('Exchange timeout')).toBeNull()

    // Now return unaccounted orders and check all <th> in both ManualTrades and TrackedTradesTable
    failScan = false
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fetch' })) })
    const headers = screen.getAllByRole('columnheader')
    expect(headers.length).toBe(16) // 7 in unaccounted table + 9 in TrackedTradesTable
    for (const th of headers) {
      expect(th.getAttribute('scope')).toBe('col')
    }
  })

  it('adds scope="col" to all TrackedTradesTable column headers', () => {
    render(
      <TrackedTradesTable
        baseCurrency="BTC"
        quoteCurrency="USD"
        trades={[{ id: 't1', tradeType: 'paired', status: 'completed', sellOrderId: 's1', sellSize: 0.01, buyPrice: 50000, sellPrice: 52000 }]}
        loaded
        loading={false}
        error={null}
        onRefresh={vi.fn()}
        actions={{
          checking: {},
          rowNotices: {},
          recoveryForm: null,
          setRecoveryForm: vi.fn(),
          recovering: {},
          resumingImport: null,
          handleResumeImport: vi.fn(),
          handleCheckStatus: vi.fn(),
          openRecoveryForm: vi.fn(),
          handleContinueRecovery: vi.fn(),
          confirmingDelete: null,
          setConfirmingDelete: vi.fn(),
          deleting: null,
          handleDelete: vi.fn(),
        }}
      />
    )
    const headers = screen.getAllByRole('columnheader')
    expect(headers).toHaveLength(9)
    for (const th of headers) {
      expect(th.getAttribute('scope')).toBe('col')
    }
  })
})
