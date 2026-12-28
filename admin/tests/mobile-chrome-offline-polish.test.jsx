import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { ToastProvider } from '../src/components/ui/Toast'
import { useToast } from '../src/components/useToast'
import WorkspaceTabs from '../src/components/ui/WorkspaceTabs'
import LogViewer from '../src/components/LogViewer'
import { FundConnectivityContext } from '../src/components/shell/FundConnectivityContext'
import TransactionsRegime from '../src/components/TransactionsRegime'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import CumulativePnlChart from '../src/components/charts/CumulativePnlChart'
import ScorecardPanel from '../src/components/updown/ScorecardPanel'
import PositionTracker from '../src/components/updown/PositionTracker'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const { logStream } = vi.hoisted(() => ({
  logStream: {
    logs: [
      { id: 1, timestamp: '2026-12-27T02:03:12.558Z', type: 'stdout', line: '[TAILING] Tailing last 500 lines from /var/log/coinbase-engine.log with a very long path that wraps on mobile viewports' },
    ],
    evictedCount: 0,
    subscribed: true,
    connected: true,
    error: null,
    clear: vi.fn(),
    flush: vi.fn(),
    flushing: false,
    flushResult: null,
    terminal: null,
    retry: vi.fn(),
  },
}))

vi.mock('../src/hooks/useLogStream', () => ({
  useLogStream: () => logStream,
}))

function ToastTrigger() {
  const { addToast } = useToast()
  return <button type="button" onClick={() => addToast({ type: 'info', message: 'Alert message' })}>Trigger</button>
}

describe('Mobile chrome, placeholder, and offline state polish', () => {
  beforeEach(() => {
    logStream.subscribed = true
    logStream.connected = true
    logStream.error = null
    logStream.terminal = null
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('clips ToastProvider slide-in inside mobile viewport bounds and keeps 44px dismiss target', () => {
    render(
      <ToastProvider>
        <ToastTrigger />
      </ToastProvider>,
    )
    fireEvent.click(screen.getByText('Trigger'))
    const stack = screen.getByTestId('toast-stack')
    expect(stack.className).toContain('left-4')
    expect(stack.className).toContain('sm:left-auto')
    expect(stack.className).toContain('overflow-x-hidden')
    const dismiss = screen.getByRole('button', { name: 'Dismiss notification' })
    expect(dismiss.className).toContain('min-h-11')
    expect(dismiss.className).toContain('min-w-11')
  })

  it('keeps WorkspaceTabs on one horizontally scrollable row with non-shrinking nowrap buttons', () => {
    const onChange = vi.fn()
    render(
      <WorkspaceTabs
        label="Configuration sections"
        idPrefix="cfg"
        activeTab="core"
        onChange={onChange}
        tabs={[
          { id: 'core', label: 'Core Strategy' },
          { id: 'automation', label: 'Automation' },
          { id: 'risk', label: 'Risk & Safety' },
          { id: 'engine', label: 'Engine & Health' },
        ]}
        trailing={<button type="button">About this engine</button>}
      />,
    )
    const tablist = screen.getByRole('tablist', { name: 'Configuration sections' })
    expect(tablist.className).toContain('flex-nowrap')
    expect(tablist.className).toContain('overflow-x-auto')
    expect(tablist.className).not.toContain('flex-wrap')
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab.className).toContain('shrink-0')
      expect(tab.className).toContain('whitespace-nowrap')
      expect(tab.className).toContain('min-h-11')
    }
  })

  it('shows amber offline status in LogViewer, wraps action bar without clipping, and toggles line wrap', () => {
    render(
      <ToastProvider>
        <FundConnectivityContext value={{ shellBannerActive: true, statusError: 'IPC down', registerRetry: () => () => {} }}>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </FundConnectivityContext>
      </ToastProvider>,
    )

    // Shows amber offline status instead of green Streaming
    expect(screen.queryByText('Streaming')).toBeNull()
    const offlineLabel = screen.getByText('Offline (local log)')
    expect(offlineLabel.className).toContain('text-amber-400')

    // Action bar wraps cleanly instead of clipping behind horizontal scroll
    const actions = screen.getByTestId('log-viewer-actions')
    expect(actions.className).toContain('flex-wrap')
    expect(actions.className).not.toContain('overflow-x-auto')
    expect(within(actions).getByRole('button', { name: 'Fullscreen' })).toBeTruthy()

    const wrapBtn = within(actions).getByRole('button', { name: 'Wrap' })
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('false')
    expect(wrapBtn.className).toContain('min-h-11')

    // Before wrapping, row is single-line nowrap
    const logRegion = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    expect(logRegion.querySelector('[data-log-row]').className).toContain('whitespace-nowrap')
    expect(logRegion.querySelector('[data-log-spacer]')).toBeTruthy()

    // Toggling Wrap switches LogRow to wrapped text and removes fixed-width spacer
    fireEvent.click(wrapBtn)
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true')
    const wrappedRow = logRegion.querySelector('[data-log-row]')
    expect(wrappedRow.className).not.toContain('whitespace-nowrap')
    expect(wrappedRow.textContent).toContain('/var/log/coinbase-engine.log')
    expect(wrappedRow.querySelector('.whitespace-pre-wrap.break-words')).toBeTruthy()
    expect(logRegion.querySelector('[data-log-spacer]')).toBeNull()
  })

  it('omits 9-column table header and scroll region in TransactionsRegime when offline with no fills', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    mockApi([
      'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async (url) => {
      if (String(url).includes('/manual-trades')) return Response.json({ trades: [] })
      return Response.json({ error: 'Engine unavailable: IPC not connected' }, { status: 503 })
    })

    await act(async () => {
      render(
        <FundConnectivityContext value={{ shellBannerActive: true, statusError: 'IPC down', registerRetry: () => () => {} }}>
          <TransactionsRegime exchange="coinbase" pair="BTC-USDC" />
        </FundConnectivityContext>,
      )
    })

    expect(screen.getByText('No cached transactions available while the engine is offline.')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Time' })).toBeNull()
  })

  it('hides Filter by ID in FilledOrdersSection when offline with zero visible fills', () => {
    const { rerender } = render(
      <FilledOrdersSection
        liveFills={[]}
        fillAggregates={null}
        isDryRun={false}
        dryRunFilled={[]}
        pendingOrdersList={[]}
        asset="BTC"
        engineOffline
        fillsUnavailable
      />,
    )
    expect(screen.getByText('No cached fills available while the engine is offline.')).toBeTruthy()
    expect(screen.queryByLabelText('Filter fills by ID')).toBeNull()

    // Shown again when online
    rerender(
      <FilledOrdersSection
        liveFills={[]}
        fillAggregates={null}
        isDryRun={false}
        dryRunFilled={[]}
        pendingOrdersList={[]}
        asset="BTC"
        engineOffline={false}
        fillsUnavailable={false}
      />,
    )
    expect(screen.getByLabelText('Filter fills by ID')).toBeTruthy()
  })

  it('renders CumulativePnlChart without preserveAspectRatio="none" and wraps ScorecardPanel Perp header', () => {
    const points = [
      { date: new Date(1700000000000), pnl: 10, cumulative: 10 },
      { date: new Date(1700000060000), pnl: -5, cumulative: 5 },
    ]
    const { container } = render(<CumulativePnlChart points={points} />)
    const svg = container.querySelector('svg')
    expect(svg.getAttribute('preserveAspectRatio')).toBeNull()

    const scorecard = {
      overall: { accuracy: 62, streak: 2, streakWindow: '5m' },
      overallPerp: { accuracy: 58 },
      perp: {
        totalPnl: 120,
        realizedPnl: 100,
        unrealizedPnl: 20,
        contracts: 2,
        avgEntry: 97500,
        rounds: 5,
        wins: 3,
        losses: 2,
        winRate: 60,
        avgWin: 50,
        avgLoss: -25,
        hasLegacyRealizedPnl: true,
      },
      byWindow: {},
      byTimeframe: {},
      byIndicator: {},
    }
    render(<ScorecardPanel scorecard={scorecard} />)
    const perpHeading = screen.getByText('Perp P&L includes pre-cost history')
    expect(perpHeading.parentElement.className).toContain('flex-wrap')
    expect(perpHeading.parentElement.className).toContain('gap-2')
  })

  it('uses example placeholders in PositionTracker so empty inputs do not look pre-filled', () => {
    render(<PositionTracker initialPosition={null} currentPrice={98000} priceFresh />)
    expect(screen.getByLabelText(/Entry Price/).getAttribute('placeholder')).toBe('e.g. 97500')
    expect(screen.getByLabelText(/Contracts/).getAttribute('placeholder')).toBe('e.g. 1')
  })
})
