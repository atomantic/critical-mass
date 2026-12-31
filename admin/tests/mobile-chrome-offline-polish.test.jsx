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

const DEFAULT_LOG_ENTRY = {
  id: 1,
  timestamp: '2026-12-27T02:03:12.558Z',
  type: 'stdout',
  line: '[TAILING] Tailing last 500 lines from /var/log/coinbase-engine.log with a very long path that wraps on mobile viewports',
}

describe('Mobile chrome, placeholder, and offline state polish', () => {
  beforeEach(() => {
    logStream.logs = [DEFAULT_LOG_ENTRY]
    logStream.evictedCount = 0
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
    expect(wrappedRow.querySelector('.whitespace-pre-wrap.wrap-break-word')).toBeTruthy()
    expect(logRegion.querySelector('[data-log-spacer]')).toBeNull()
  })

  it('anchors paused variable-height wrapped rows by measured DOM geometry and keeps auto-follow disabled on append and eviction', () => {
    const makeLongEntry = (id) => ({
      id,
      timestamp: '2026-12-27T02:03:12.558Z',
      formattedTime: '02:03:12.558',
      type: 'stdout',
      line: `Wrapped entry #${id} ` + 'x'.repeat(id % 2 === 0 ? 280 : 180),
      lineLower: `wrapped entry #${id} ` + 'x'.repeat(id % 2 === 0 ? 280 : 180),
    })

    // 20 rows -> fixed ROW_STRIDE height would be 20*26-2+24 = 542px (maxScrollTop = 30px),
    // while measured variable wrapped heights (90px / 140px) exceed 2,300px.
    const rowHeightForId = (id) => (id % 2 === 0 ? 140 : 90)
    const CONTAINER_TOP = 100
    const VIEWPORT_HEIGHT = 512
    const PADDING_TOP = 12
    const PADDING_VERTICAL = 24
    const ROW_GAP = 2

    const wireMeasuredWrappedLayout = (region) => {
      const rows = Array.from(region.querySelectorAll('[data-log-row]'))
      let cursorY = PADDING_TOP
      const geometryById = new Map()
      rows.forEach((row, index) => {
        const id = Number(row.getAttribute('data-log-id'))
        const height = rowHeightForId(id)
        const contentTop = cursorY
        geometryById.set(id, { contentTop, height })
        row.getBoundingClientRect = () => ({
          top: CONTAINER_TOP + contentTop - region.scrollTop,
          bottom: CONTAINER_TOP + contentTop + height - region.scrollTop,
          height,
          left: 0,
          right: 340,
          width: 340,
          x: 0,
          y: CONTAINER_TOP + contentTop - region.scrollTop,
          toJSON: () => {},
        })
        cursorY += height + (index < rows.length - 1 ? ROW_GAP : 0)
      })
      const totalScrollHeight = rows.length > 0 ? cursorY - PADDING_TOP + PADDING_VERTICAL : 0
      Object.defineProperty(region, 'scrollHeight', { value: totalScrollHeight, configurable: true })
      Object.defineProperty(region, 'clientHeight', { value: VIEWPORT_HEIGHT, configurable: true })
      region.getBoundingClientRect = () => ({
        top: CONTAINER_TOP,
        bottom: CONTAINER_TOP + VIEWPORT_HEIGHT,
        height: VIEWPORT_HEIGHT,
        left: 0,
        right: 364,
        width: 364,
        x: 0,
        y: CONTAINER_TOP,
        toJSON: () => {},
      })
      return { geometryById, totalScrollHeight }
    }

    logStream.logs = Array.from({ length: 20 }, (_, i) => makeLongEntry(i + 1))
    logStream.evictedCount = 0

    const { rerender } = render(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Wrap' }))
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    const initialLayout = wireMeasuredWrappedLayout(region)

    // Scroll to 20px into entry #6 (well past fixed maxScrollTop=30, well above real DOM bottom)
    const anchorEntryId = 6
    const anchorTopBefore = initialLayout.geometryById.get(anchorEntryId).contentTop
    const pausedScrollTop = anchorTopBefore + 20
    expect(pausedScrollTop).toBeGreaterThan(500)
    region.scrollTop = pausedScrollTop
    fireEvent.scroll(region)

    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    const anchorRowBefore = region.querySelector(`[data-log-id="${anchorEntryId}"]`)
    const anchorViewportOffsetBefore = anchorRowBefore.getBoundingClientRect().top - region.getBoundingClientRect().top
    expect(anchorViewportOffsetBefore).toBe(-20)

    // Append 5 new long wrapped lines (no eviction)
    logStream.logs = Array.from({ length: 25 }, (_, i) => makeLongEntry(i + 1))
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )
    wireMeasuredWrappedLayout(region)
    // Trigger one more append now that newly mounted rows also have measured DOM rects
    logStream.logs = Array.from({ length: 26 }, (_, i) => makeLongEntry(i + 1))
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )
    wireMeasuredWrappedLayout(region)

    expect(region.scrollTop).toBe(pausedScrollTop)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    const anchorRowAfterAppend = region.querySelector(`[data-log-id="${anchorEntryId}"]`)
    expect(anchorRowAfterAppend.getBoundingClientRect().top - region.getBoundingClientRect().top).toBe(-20)

    // Evict the first 3 long wrapped rows (IDs 1, 2, 3) while appending 3 new rows at the bottom
    const evictedHeight = rowHeightForId(1) + ROW_GAP + rowHeightForId(2) + ROW_GAP + rowHeightForId(3) + ROW_GAP
    // Update geometry for surviving rows so useLayoutEffect measures their post-eviction DOM offsets
    const postEvictionTopById = new Map()
    let cursor = PADDING_TOP
    for (let id = 4; id <= 29; id += 1) {
      postEvictionTopById.set(id, { contentTop: cursor, height: rowHeightForId(id) })
      cursor += rowHeightForId(id) + (id < 29 ? ROW_GAP : 0)
    }
    const postEvictionScrollHeight = cursor - PADDING_TOP + PADDING_VERTICAL
    Object.defineProperty(region, 'scrollHeight', { value: postEvictionScrollHeight, configurable: true })
    for (const row of region.querySelectorAll('[data-log-row]')) {
      const id = Number(row.getAttribute('data-log-id'))
      const nextGeom = postEvictionTopById.get(id)
      if (!nextGeom) continue
      row.getBoundingClientRect = () => ({
        top: CONTAINER_TOP + nextGeom.contentTop - region.scrollTop,
        bottom: CONTAINER_TOP + nextGeom.contentTop + nextGeom.height - region.scrollTop,
        height: nextGeom.height,
        left: 0,
        right: 340,
        width: 340,
        x: 0,
        y: CONTAINER_TOP + nextGeom.contentTop - region.scrollTop,
        toJSON: () => {},
      })
    }

    logStream.logs = Array.from({ length: 26 }, (_, i) => makeLongEntry(i + 4))
    logStream.evictedCount = 3
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )

    expect(region.scrollTop).toBe(pausedScrollTop - evictedHeight)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    const anchorRowAfterEviction = region.querySelector(`[data-log-id="${anchorEntryId}"]`)
    expect(anchorRowAfterEviction.getBoundingClientRect().top - region.getBoundingClientRect().top).toBe(-20)

    // Clicking the paused pill jumps to measured bottom and resumes auto-follow
    fireEvent.click(screen.getByRole('button', { name: 'Paused · Jump to latest' }))
    expect(region.scrollTop).toBe(postEvictionScrollHeight)
    expect(screen.queryByRole('button', { name: /Paused/ })).toBeNull()
  })

  it('virtualizes 2,000 wrapped rows into a bounded DOM window without data-log-spacer and re-anchors across container width changes', () => {
    const observers = []
    const OriginalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb) {
        this.cb = cb
        this.targets = new Set()
        observers.push(this)
      }
      observe(target) { this.targets.add(target) }
      unobserve(target) { this.targets.delete(target) }
      disconnect() { this.targets.clear() }
      trigger(entries = []) { this.cb(entries, this) }
    }

    try {
      logStream.logs = Array.from({ length: 2000 }, (_, i) => ({
        id: i + 1,
        timestamp: '2026-12-27T02:03:12.558Z',
        formattedTime: '02:03:12.558',
        type: 'stdout',
        line: `Wrapped entry #${i + 1} ` + 'w'.repeat(160),
        lineLower: `wrapped entry #${i + 1} ` + 'w'.repeat(160),
      }))
      logStream.evictedCount = 0

      render(
        <ToastProvider>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </ToastProvider>,
      )

      const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
      let currentWidth = 360
      Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })
      Object.defineProperty(region, 'clientWidth', { get: () => currentWidth, configurable: true })

      fireEvent.click(screen.getByRole('button', { name: 'Wrap' }))

      // Wrap mode mounts only a bounded windowed slice instead of all 2,000 rows,
      // omits data-log-spacer, and positions the window via translateY.
      expect(region.querySelector('[data-log-spacer]')).toBeNull()
      const initialRows = region.querySelectorAll('[data-log-row]')
      expect(initialRows.length).toBeGreaterThan(0)
      expect(initialRows.length).toBeLessThan(60)
      expect(within(region).getByText(/Wrapped entry #2000/)).toBeTruthy()
      const wrappedList = initialRows[0].parentElement
      expect(wrappedList.style.transform).toMatch(/^translateY\(\d+(?:\.\d+)?px\)$/)

      // Pause near the middle of the 2,000-row buffer
      Object.defineProperty(region, 'scrollHeight', { value: 52022, configurable: true })
      region.scrollTop = 26000
      fireEvent.scroll(region)
      expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
      const pausedRowCount = region.querySelectorAll('[data-log-row]').length
      expect(pausedRowCount).toBeLessThan(60)
      expect(within(region).getByText(/Wrapped entry #1000/)).toBeTruthy()

      // Simulate container width change (e.g., resizing browser or toggling fullscreen):
      // cached wrapped heights invalidate and the viewport stays anchored without snapping to top/bottom.
      currentWidth = 900
      act(() => {
        for (const obs of observers) {
          if (obs.targets.has(region)) {
            obs.trigger([{ target: region }])
          }
        }
      })

      expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
      expect(region.scrollTop).toBeGreaterThan(0)
      expect(region.scrollTop).toBeLessThan(51000)
      expect(within(region).getByText(/Wrapped entry #1000/)).toBeTruthy()
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver
    }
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

  it('defaults LogViewer wrapLines to true on mobile (<768px) and toggles collapsible Controls drawer with active count badge', () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    try {
      render(
        <ToastProvider>
          <FundConnectivityContext value={{ shellBannerActive: false, statusError: null, registerRetry: () => () => {} }}>
            <LogViewer processName="critical-mass-coinbase" exchange="coinbase" pair="BTC-USDC" />
          </FundConnectivityContext>
        </ToastProvider>,
      )

      const controlsToggle = screen.getByRole('button', { name: /Controls/ })
      expect(controlsToggle.getAttribute('aria-expanded')).toBe('false')
      const drawerId = controlsToggle.getAttribute('aria-controls')
      expect(drawerId).toBeTruthy()
      const drawer = document.getElementById(drawerId)
      expect(drawer.hidden).toBe(true)
      expect(screen.queryByTestId('log-controls-badge')).toBeNull()

      // Expand Controls drawer
      fireEvent.click(controlsToggle)
      expect(controlsToggle.getAttribute('aria-expanded')).toBe('true')
      expect(drawer.hidden).toBe(false)
      expect(within(drawer).getByLabelText('Lines:')).toBeTruthy()
      expect(within(drawer).getByRole('button', { name: 'BTC-USDC only' })).toBeTruthy()
      expect(within(drawer).getByRole('button', { name: 'All Coinbase logs' })).toBeTruthy()

      // Mobile defaults wrapLines to true
      const actions = within(drawer).getByTestId('log-viewer-actions')
      const wrapBtn = within(actions).getByRole('button', { name: 'Wrap' })
      expect(wrapBtn.getAttribute('aria-pressed')).toBe('true')

      // Changing Lines and pair scope updates the active count badge
      fireEvent.change(within(drawer).getByLabelText('Lines:'), { target: { value: '1000' } })
      expect(screen.getByTestId('log-controls-badge').textContent).toBe('1')
      fireEvent.click(within(drawer).getByRole('button', { name: 'All Coinbase logs' }))
      expect(screen.getByTestId('log-controls-badge').textContent).toBe('2')

      // Manual Wrap toggle still works and increments active badge when changed from mobile default
      fireEvent.click(wrapBtn)
      expect(wrapBtn.getAttribute('aria-pressed')).toBe('false')
      expect(screen.getByTestId('log-controls-badge').textContent).toBe('3')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
    }
  })

  it('aligns LogViewer toolbar focus order with visual order on desktop and mobile, keeps fullscreen Close accessible after desktop-to-mobile resize, and avoids clipping Retry', () => {
    const originalInnerWidth = window.innerWidth
    const setViewportWidth = (width) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
    }

    logStream.logs = [
      { id: 1, timestamp: '2026-12-27T02:03:12.558Z', type: 'stdout', line: '[BTC-USDC] Orderbook subscribed on Coinbase Advanced' },
    ]
    logStream.subscribed = false
    logStream.terminal = { reason: 'exited' }

    const getVisibleToolbarLabels = (root) => {
      const toolbar = root.querySelector('input[aria-label="Search logs"]').closest('div.bg-gray-800')
      return [...toolbar.querySelectorAll('select:not([disabled]), input:not([disabled]), button:not([disabled])')]
        .filter((el) => !el.closest('[hidden]'))
        .map((el) => {
          if (el.tagName === 'SELECT') return 'Tail'
          if (el.tagName === 'INPUT') return el.getAttribute('aria-label')
          return el.textContent.trim().replace(/\s+/g, ' ')
        })
    }

    try {
      // Desktop (>= 768px): DOM/focus order matches visual Tail -> Scope -> Search -> Errors -> Retry -> Actions
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
      const { container } = render(
        <ToastProvider>
          <FundConnectivityContext value={{ shellBannerActive: false, statusError: null, registerRetry: () => () => {} }}>
            <LogViewer processName="critical-mass-coinbase" exchange="coinbase" pair="BTC-USDC" />
          </FundConnectivityContext>
        </ToastProvider>,
      )

      expect(getVisibleToolbarLabels(container)).toEqual([
        'Tail',
        'BTC-USDC only',
        'All Coinbase logs',
        'Search logs',
        'Errors only (0)',
        'Retry',
        'Copy',
        'Download',
        'Clear view',
        'Fullscreen',
        'Wrap',
        'More',
      ])

      // Open fullscreen on desktop (mobile Controls drawer has never been opened)
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
      const dialog = screen.getByRole('dialog', { name: 'Coinbase Exchange Engine Logs' })
      expect(dialog.open).toBe(true)
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close' }))

      // Resize viewport to mobile (< 768px) while fullscreen is open and drawer is closed
      setViewportWidth(390)

      // Close button must remain visible (not inside a [hidden] ancestor) and Retry must not be inside overflow-hidden
      const mobileCloseBtn = within(dialog).getByRole('button', { name: 'Close' })
      expect(mobileCloseBtn.closest('[hidden]')).toBeNull()

      const retryBtn = within(dialog).getByRole('button', { name: 'Retry' })
      let ancestor = retryBtn.parentElement
      while (ancestor && ancestor !== dialog) {
        expect(ancestor.className).not.toContain('overflow-hidden')
        ancestor = ancestor.parentElement
      }

      // Mobile visible focus order with drawer closed: Retry -> Errors -> Close -> Controls -> Search
      expect(getVisibleToolbarLabels(dialog)).toEqual([
        'Retry',
        'Errors only (0)',
        'Close',
        'Controls',
        'Search logs',
      ])

      // Clicking Close exits fullscreen and restores focus to a visible control (Controls toggle)
      fireEvent.click(mobileCloseBtn)
      expect(screen.queryByRole('dialog')).toBeNull()
      const controlsToggle = screen.getByRole('button', { name: /Controls/ })
      expect(document.activeElement).toBe(controlsToggle)

      // Mobile visible focus order with drawer open: Retry -> Errors -> Controls -> Search -> Tail -> Scope -> Actions
      fireEvent.click(controlsToggle)
      expect(getVisibleToolbarLabels(container)).toEqual([
        'Retry',
        'Errors only (0)',
        'Controls',
        'Search logs',
        'Tail',
        'BTC-USDC only',
        'All Coinbase logs',
        'Copy',
        'Download',
        'Clear view',
        'Fullscreen',
        'Wrap',
        'More',
      ])
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
    }
  })
})
