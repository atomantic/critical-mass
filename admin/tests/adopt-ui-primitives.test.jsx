import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import App from '../src/App'
import ClearableFilterInput from '../src/components/ui/ClearableFilterInput'
import TrackedTradesTable from '../src/components/manual-trades/TrackedTradesTable'
import SignalBanner from '../src/components/updown/SignalBanner'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))

const ADMIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
})

afterEach(() => {
  cleanup()
})

describe('ClearableFilterInput', () => {
  it('renders an inline clear button only when non-empty and clears on click', () => {
    function Harness() {
      const [val, setVal] = useState('')
      return (
        <ClearableFilterInput
          aria-label="Filter fills by ID"
          value={val}
          onChange={setVal}
          placeholder="Filter by ID…"
          clearLabel="Clear fill ID filter"
        />
      )
    }

    render(<Harness />)
    const input = screen.getByRole('textbox', { name: 'Filter fills by ID' })
    expect(screen.queryByRole('button', { name: 'Clear fill ID filter' })).toBeNull()

    fireEvent.change(input, { target: { value: 'order-123' } })
    const clearBtn = screen.getByRole('button', { name: 'Clear fill ID filter' })
    expect(clearBtn).toBeTruthy()

    fireEvent.click(clearBtn)
    expect(input.value).toBe('')
    expect(screen.queryByRole('button', { name: 'Clear fill ID filter' })).toBeNull()
  })

  it('reserves room for the 44px clear button and keeps it clear of the text', () => {
    render(<ClearableFilterInput aria-label="Filter sized" value="abc" onChange={() => {}} clearLabel="Clear sized filter" />)
    const tokens = el => el.className.split(/\s+/)
    const input = screen.getByRole('textbox', { name: 'Filter sized' })
    expect(tokens(input)).toEqual(expect.arrayContaining(['pr-11', 'md:pointer-fine:pr-8', 'min-h-11', 'md:pointer-fine:min-h-0']))
    const clearBtn = screen.getByRole('button', { name: 'Clear sized filter' })
    expect(tokens(clearBtn)).toEqual(expect.arrayContaining(['right-0', 'md:pointer-fine:right-0.5']))
  })

  it('returns keyboard focus to the input after the inline clear button empties it (onChange path)', () => {
    function Harness() {
      const [val, setVal] = useState('')
      return <ClearableFilterInput aria-label="Filter fills" value={val} onChange={setVal} clearLabel="Clear fill filter" />
    }

    render(<Harness />)
    const input = screen.getByRole('textbox', { name: 'Filter fills' })
    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear fill filter' }))
    expect(document.activeElement).toBe(input)
  })

  it('returns keyboard focus to the input after the inline clear button runs onClear', () => {
    const onClear = vi.fn()
    function Harness() {
      const [val, setVal] = useState('abc')
      return (
        <ClearableFilterInput
          aria-label="Filter orders"
          value={val}
          onChange={setVal}
          onClear={() => { setVal(''); onClear() }}
          clearLabel="Clear order filter"
        />
      )
    }

    render(<Harness />)
    const input = screen.getByRole('textbox', { name: 'Filter orders' })
    fireEvent.click(screen.getByRole('button', { name: 'Clear order filter' }))
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(input)
  })

  it('resolves a forwarded object ref and a callback ref to the input, and runs callback cleanup on unmount', () => {
    const objectRef = { current: null }
    const cleanup = vi.fn()
    const callbackRef = vi.fn(() => cleanup)
    const { unmount } = render(
      <ClearableFilterInput aria-label="Filter refs" value="" onChange={() => {}} ref={objectRef} />,
    )
    const input = screen.getByRole('textbox', { name: 'Filter refs' })
    expect(objectRef.current).toBe(input)
    unmount()
    expect(objectRef.current).toBeNull()

    const second = render(
      <ClearableFilterInput aria-label="Filter callback" value="" onChange={() => {}} ref={callbackRef} />,
    )
    expect(callbackRef).toHaveBeenCalledWith(screen.getByRole('textbox', { name: 'Filter callback' }))
    second.rerender(<ClearableFilterInput aria-label="Filter callback" value="x" onChange={() => {}} ref={callbackRef} />)
    expect(callbackRef).toHaveBeenCalledTimes(1)
    expect(cleanup).not.toHaveBeenCalled()
    second.unmount()
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(callbackRef).toHaveBeenCalledTimes(1)
  })
})

describe('TrackedTradesTable primitives adoption', () => {
  const makeTrade = (index) => ({
    id: `trade-${index}`,
    tradeType: 'paired',
    status: index % 2 === 0 ? 'completed' : 'buy_recorded',
    buyOrderId: `buy-order-${index}`,
    sellOrderId: `sell-order-${index}`,
    buyPrice: 60000 + index,
    sellPrice: 61000 + index,
    buySize: 0.01,
    sellSize: 0.01,
    note: `Note ${index}`,
  })

  function TableHarness({ trades, onDelete = vi.fn() }) {
    const [confirmingDelete, setConfirmingDelete] = useState(null)
    return (
      <TrackedTradesTable
        baseCurrency="BTC"
        quoteCurrency="USDC"
        trades={trades}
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
          confirmingDelete,
          setConfirmingDelete,
          deleting: null,
          handleDelete: onDelete,
        }}
      />
    )
  }

  it('has zero eslint no-restricted-syntax suppressions in TrackedTradesTable.jsx', () => {
    const src = fs.readFileSync(
      path.join(ADMIN_DIR, 'src/components/manual-trades/TrackedTradesTable.jsx'),
      'utf8',
    )
    expect(src).not.toContain('no-restricted-syntax')
  })

  it('filters trades, paginates with TablePaginationNav, and deletes via ConfirmDialog with Cancel focused by default', () => {
    const onDelete = vi.fn()
    const trades = Array.from({ length: 12 }, (_, i) => makeTrade(i + 1))
    render(<TableHarness trades={trades} onDelete={onDelete} />)

    // Paginated: 10 rows on page 1, 2 on page 2
    expect(screen.getByRole('navigation', { name: 'Tracked manual trades pages' })).toBeTruthy()
    expect(screen.getByText('Rows 1 to 10 of 12')).toBeTruthy()

    // StatusBadge renders bordered span with forced-colors support
    const completedBadge = screen.getAllByText('Completed')[0]
    expect(completedBadge.className).toContain('forced-colors:border-[CanvasText]')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('Rows 11 to 12 of 12')).toBeTruthy()

    // Filter down to a single trade and clear
    const filterInput = screen.getByRole('textbox', { name: 'Filter tracked manual trades' })
    fireEvent.change(filterInput, { target: { value: 'Note 12' } })
    expect(screen.queryByRole('navigation', { name: 'Tracked manual trades pages' })).toBeNull()
    expect(screen.getByText('Note 12')).toBeTruthy()

    // Clicking Delete opens ConfirmDialog with Cancel focused by default
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = screen.getByRole('dialog', { name: 'Unpair and delete manual trade?' })
    const cancelBtn = within(dialog).getByRole('button', { name: 'Cancel' })
    expect(cancelBtn.hasAttribute('data-dialog-initial-focus')).toBe(true)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm delete' }))
    expect(onDelete).toHaveBeenCalledWith('trade-12')

    fireEvent.click(screen.getByRole('button', { name: 'Clear manual trades filter' }))
    expect(filterInput.value).toBe('')
    expect(screen.getByText('Rows 1 to 10 of 12')).toBeTruthy()
  })
})

describe('SignalBanner StatusBadge adoption', () => {
  it('renders bordered StatusBadge elements for flush, trend, gate, and SMA pills', () => {
    render(
      <SignalBanner
        signal={{ type: 'LONG', score: 45, confidence: 0.8 }}
        indicators={{
          type: 'LONG',
          score: 45,
          confidence: 0.8,
          flushSetup: { phase: 'armed', flushLow: 60000, armedMetrics: { dropPct: 2, belowDailyPct: 3, rsi: 20 } },
          trendFilter: { trendBias: 'bullish' },
          trendGate: { open: false, reason: 'bearish tape' },
          dailySMA: { sma50: 62000, sma100: 60000, sma200: 58000, priceVsSMA200: 5.5, trend: 'bullish', goldenCross: true },
          confluence: { quality: 'selective', agreeing: 4, totalDirectional: 6 },
          volatility: { ratio: 1.8 },
        }}
      />,
    )

    for (const label of ['FLUSH ARMED', 'BULL', 'GATE CLOSED', 'Golden Cross']) {
      const el = screen.getByText(label)
      expect(el.tagName).toBe('SPAN')
      expect(el.className).toContain('forced-colors:border-[CanvasText]')
    }
  })
})

describe('API Keys route redirect and global chrome', () => {
  it('redirects legacy fund keys route to /keys/:exchange and renders Exchange Keys h1, return banner, switcher, and Coinbase card', async () => {
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/keys',
      'GET /api/gemini/keys',
      'GET /api/cryptocom/keys',
    ], async (url) => {
      if (url === '/api/exchanges') {
        return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', engineDown: true }] })
      }
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url.includes('/regime/status')) return jsonReply({ error: 'Engine unavailable: IPC not connected (coinbase)' }, 503)
      if (url.includes('/keys')) return jsonReply({ configured: false, fields: {} })
      return jsonReply({})
    })

    window.history.replaceState({}, '', '/coinbase/BTC-USDC/keys')
    render(<BrowserRouter><App /></BrowserRouter>)

    const h1 = await screen.findByRole('heading', { level: 1, name: 'Exchange Keys' })
    const returnLink = await screen.findByRole('link', { name: 'Return to BTC-USDC setup' })
    const h2 = await screen.findByRole('heading', { level: 2, name: 'Coinbase Advanced Trade API' })
    const badges = await screen.findAllByText('Not configured')
    const showSecretsBtn = screen.getByRole('button', { name: 'Show Secrets' })

    expect(window.location.pathname).toBe('/keys/coinbase')
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(badges.every(badge => badge.className.includes('forced-colors:border-[CanvasText]'))).toBe(true)
    expect(showSecretsBtn).toBeTruthy()
    expect(returnLink.getAttribute('href')).toBe('/coinbase/BTC-USDC')

    // DOM order: h1 -> guided return banner -> h2
    expect(h1.compareDocumentPosition(returnLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(returnLink.compareDocumentPosition(h2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    window.history.replaceState({}, '', '/')
  })
})
