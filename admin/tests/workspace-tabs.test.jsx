import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { renderFundConfig } from './fixtures/renderFundConfig'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'
import RegimeDashboard from '../src/components/RegimeDashboard'
import WorkspaceTabs from '../src/components/ui/WorkspaceTabs'
import { REGIME_FIELDS } from '../../shared/regime-fields.mjs'
import { searchRegimeFields, CONFIG_TAB_FIELDS, CONFIG_TABS } from '../src/utils/regimeCardState.mjs'

const fixture = vi.hoisted(() => ({ status: null }))
vi.mock('../src/hooks/useChartDataBuffer', () => ({
  useChartDataBuffer: () => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: vi.fn() }),
}))
vi.mock('../src/lib/router', async (importOriginal) => ({
  ...(await importOriginal()),
  Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a>,
}))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div>Celestial visualization</div> }))

function runningStatus() {
  return {
    isRunning: true,
    entryMode: 'ladder',
    lifecycle: { lifecycle: 'active' },
    market: { lastPrice: 60000, atr1m: 123, atr5m: 234, vwap: 59900, vwapDistance: 0.5, realizedVol: 1, volBaseline: 0.5 },
    position: { cycleBuys: 3, totalAsset: 0.1, totalCostBasis: 5000, avgCostBasis: 50000, ladderActive: true, lastEntryTime: Date.now() - 5000 },
    regime: { mode: 'HARVEST', since: Date.now() },
    health: { mode: 'ACTIVE' },
    risk: { currentDrawdownPercent: 2, isDrawdownPaused: false },
    celestial: { bodiesActive: 2, bodies: [{ id: 'body-1' }] },
    ladder: { active: true, pendingOrders: 1, committedUsdc: 250 },
    pendingOrders: [{ orderId: 'ladder-1', type: 'ladder', side: 'buy', size: 0.01, price: 59000, timestamp: Date.now() }],
    placementIntents: [{ id: 'intent-1', needsAttention: true, status: 'unresolved', action: 'entry', side: 'buy', size: 0.01, price: 59000, clientOrderId: 'client-1', createdAt: Date.now(), recoveryHint: 'Check exchange order' }],
    macro: { mode: 'ACCUMULATION', score: 70, emas: { h21: 61000, h50: 62000, h200: 63000, d20: 64000 } },
    fillTimeStats: { count: 5, avgMs: 1200, p50Ms: 1000, p90Ms: 2000, minMs: 500, maxMs: 2500, staleRate: 5 },
    effectiveStaleMs: 10000,
    tpOptimizer: { enabled: true, currentConfig: { tpMinPercent: 1, tpMaxPercent: 2, holdbackRatio: 0.5 } },
    sizeOptimizer: { enabled: true, currentConfig: {} },
  }
}

describe('ConfigEditor workspace tabs and UX improvements', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/')
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  async function setupConfig(regime = {}, putHandler) {
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => {
      if (options.method === 'PUT') {
        if (putHandler) return putHandler(url, options)
        return Response.json({ success: true, applied: true })
      }
      return Response.json({ presets: { moderate: { label: 'Moderate' } } })
    })
    return renderFundConfig(renderWithToasts, { productId: 'BTC-USDC', regime })
  }

  it('groups all 13 cards across 4 tabs and defaults to Core Strategy', async () => {
    await setupConfig()
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map(t => t.textContent)).toEqual([
      'Core Strategy',
      'Automation',
      'Risk & Safety',
      'Engine & Health',
    ])
    expect(screen.getByRole('tab', { name: 'Core Strategy' }).getAttribute('aria-selected')).toBe('true')

    const corePanel = document.getElementById('config-tab-panel-core')
    const automationPanel = document.getElementById('config-tab-panel-automation')
    const riskPanel = document.getElementById('config-tab-panel-risk')
    const enginePanel = document.getElementById('config-tab-panel-engine')
    expect(corePanel.hidden).toBe(false)
    expect(automationPanel.hidden).toBe(true)
    expect(riskPanel.hidden).toBe(true)
    expect(enginePanel.hidden).toBe(true)

    expect(within(corePanel).getByText('Volatility Clock')).toBeTruthy()
    expect(within(corePanel).getByText('Regime Scaling')).toBeTruthy()
    expect(within(corePanel).getByText('Entry Mode & Ladder')).toBeTruthy()
    expect(within(corePanel).getByText('Take-Profit')).toBeTruthy()

    const totalAssignedFields = Object.values(CONFIG_TAB_FIELDS).reduce((sum, list) => sum + list.length, 0)
    const editableRegimeFields = REGIME_FIELDS.filter(f => f.editable !== false && f.card !== 'aggressiveness')
    expect(totalAssignedFields).toBe(editableRegimeFields.length)
    expect(CONFIG_TABS.reduce((sum, tab) => sum + tab.cards.length, 0)).toBe(13)
  })

  it('keeps engine description collapsed by default and toggles via About this engine', async () => {
    await setupConfig()
    expect(screen.queryByText('Regime & drawdown-scaled sizing')).toBeNull()
    const toggle = screen.getByRole('button', { name: 'About this engine' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Regime & drawdown-scaled sizing')).toBeTruthy()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Regime & drawdown-scaled sizing')).toBeNull()
  })

  it('renders Preset & Auto-follow bar with AggressivenessControl, /presets link, and conditional warning', async () => {
    await setupConfig({ aggressiveness: 'moderate', aggressivenessAutoFollow: true })
    expect(screen.getByText('Preset:').textContent).toContain('Moderate')
    expect(screen.getByRole('button', { name: 'Conservative' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Moderate.*Active/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Aggressive' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Maximum' })).toBeTruthy()
    expect(screen.getByText('Auto-follow:').textContent).toContain('On')
    expect(screen.getByText('Changing a preset setting turns Auto-follow off.')).toBeTruthy()
    const presetsLink = screen.getByRole('link', { name: /Manage presets/i })
    expect(presetsLink.getAttribute('href')).toBe('/presets')
  })

  it('omits Auto-follow warning when Auto-follow is off', async () => {
    await setupConfig({ aggressiveness: 'conservative', aggressivenessAutoFollow: false })
    expect(screen.getByText('Auto-follow:').textContent).toContain('Off')
    expect(screen.queryByText('Changing a preset setting turns Auto-follow off.')).toBeNull()
  })

  it('filters all 104 fields across tabs by label or key and clears cleanly', async () => {
    expect(searchRegimeFields('maxOpenOrders').length).toBeGreaterThan(0)
    await setupConfig()

    const filterInput = screen.getByRole('searchbox', { name: 'Filter settings' })
    fireEvent.change(filterInput, { target: { value: 'maxOpenOrders' } })

    expect(screen.getByText('Engine & Health · Order Execution')).toBeTruthy()
    const matchingInput = screen.getByRole('textbox', { name: 'Max Open Orders' })
    fireEvent.change(matchingInput, { target: { value: '12' } })
    expect(matchingInput.value).toBe('12')
    // While search replaces tab panels, tabs must not reference unmounted panels.
    expect(screen.getByRole('tab', { name: /Core Strategy/ }).getAttribute('aria-controls')).toBeNull()

    // Macro search disambiguates Accumulation / Markup / Decline size fields.
    fireEvent.change(filterInput, { target: { value: 'Accumulation' } })
    expect(screen.getByRole('textbox', { name: 'Accumulation Size' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(filterInput.value).toBe('')
    expect(document.getElementById('config-tab-panel-core').hidden).toBe(false)
    expect(screen.getByRole('tab', { name: /Engine & Health/ }).textContent).toContain('1')
  })

  it('shows unsaved-edit and validation-error badges and switches to first tab with an error on save failure', async () => {
    await setupConfig({}, () => Response.json({
      error: 'Validation failed',
      errors: ['regime.maxOpenOrders: Must be at most 20'],
    }, { status: 400 }))

    // Edit a field on Engine & Health, then switch back to Core Strategy
    fireEvent.click(screen.getByRole('tab', { name: 'Engine & Health' }))
    expect(window.location.search).toBe('?tab=engine')
    const maxOrders = screen.getByRole('textbox', { name: 'Max Open Orders' })
    fireEvent.change(maxOrders, { target: { value: '99' } })
    expect(screen.getByRole('tab', { name: /Engine & Health/ }).textContent).toContain('1')

    fireEvent.click(screen.getByRole('tab', { name: 'Core Strategy' }))
    expect(screen.getByRole('tab', { name: 'Core Strategy' }).getAttribute('aria-selected')).toBe('true')

    // Sticky SaveBar and Dry Run remain visible on Core Strategy
    expect(screen.getByRole('switch', { name: 'Dry Run' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Engine & Health/ }).getAttribute('aria-selected')).toBe('true')
    })
    expect(document.getElementById('config-tab-panel-engine').hidden).toBe(false)
    expect(screen.getByText(/Must be at most 20/)).toBeTruthy()
  })

  it('restores active config tab from URL ?tab= query parameter', async () => {
    window.history.replaceState(null, '', '/coinbase/BTC-USDC/config?tab=risk')
    await setupConfig()
    expect(screen.getByRole('tab', { name: 'Risk & Safety' }).getAttribute('aria-selected')).toBe('true')
    expect(document.getElementById('config-tab-panel-risk').hidden).toBe(false)
    expect(document.getElementById('config-tab-panel-core').hidden).toBe(true)
  })

  it('collapses TakeProfit holdback example and Celestial 9-tier grid into inline details, removes depth stub, and punctuates helper text', async () => {
    await setupConfig()

    // Punctuated helper text on baseSizeUsdc
    const baseSize = screen.getByRole('textbox', { name: 'Base Size (USDC)' })
    const descId = baseSize.getAttribute('aria-describedby')
    const descEl = document.getElementById(descId)
    expect(descEl.textContent).toBe('Amount per single order, before multipliers. In a ladder it sets how many rungs the budget is split into. Use more than 0.')

    // Holdback example is inside a collapsed <details>
    const holdbackSummary = screen.getByText('Show holdback example')
    expect(holdbackSummary.closest('details').open).toBe(false)

    // Safety & Tail Events no longer renders the depth protection stub notice
    fireEvent.click(screen.getByRole('tab', { name: 'Risk & Safety' }))
    expect(screen.queryByText(/Depth-based entry protection is unavailable in this build/i)).toBeNull()

    // Celestial 9-tier grid is inside a collapsed <details>
    fireEvent.click(screen.getByRole('tab', { name: 'Engine & Health' }))
    const celestialSummary = screen.getByText('Show celestial tiers (9)')
    expect(celestialSummary.closest('details').open).toBe(false)
  })
})

describe('RegimeDashboard workspace tabs', () => {
  let realtime

  beforeEach(() => {
    window.history.replaceState(null, '', '/')
    realtime = fakeRealtime({ shared: true, startConnected: true })
    fixture.status = runningStatus()
    const config = {
      productId: 'BTC-USDC',
      maxCycleBuys: 3,
      macroEnabled: true,
      baseSizeUsdc: 100,
      kFactor: 0.6,
      minIntervalMs: 60000,
      maxIntervalMs: 3600000,
      tpMinPercent: 1,
      tpMaxPercent: 2,
      cautionScale: 0.5,
      trendScale: 0,
      aggressiveness: 'moderate',
      aggressivenessAutoFollow: true,
    }
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (url) => {
      if (url.includes('/regime/config')) return { config }
      if (url.includes('/regime/status')) return { status: fixture.status }
      if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
      if (url.includes('/presets/')) return { presets: { moderate: { label: 'Moderate' } } }
      return {}
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('pins LiveStatusBar above Overview, Orders & Execution, and Analytics & Risk tabs with read-only ConfigurationSummary', async () => {
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })

    // Overview is active by default
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true')
    expect(await screen.findByText('Celestial visualization')).toBeTruthy()
    expect(screen.getByText('Price chart')).toBeTruthy()
    expect(screen.getByText('Regime timeline')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Open Orders' })).toBeTruthy()

    // ConfigurationSummary is read-only and links to fund config
    const configLink = screen.getByRole('link', { name: /Edit configuration/i })
    expect(configLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/config')
    expect(screen.queryByRole('button', { name: 'Conservative' })).toBeNull()

    // Secondary panels are not mounted on Overview
    expect(screen.queryByRole('heading', { name: 'Risk Limits' })).toBeNull()

    // Switch to Orders & Execution
    fireEvent.click(screen.getByRole('tab', { name: /Orders & Execution/ }))
    expect(window.location.search).toBe('?tab=orders')
    expect(screen.getByText(/Unresolved Placements/)).toBeTruthy()

    // Switch to Analytics & Risk
    fireEvent.click(screen.getByRole('tab', { name: 'Analytics & Risk' }))
    expect(window.location.search).toBe('?tab=analytics')
    expect(screen.getByRole('heading', { name: 'Risk Limits' })).toBeTruthy()
    expect(screen.getByText('Volatility chart')).toBeTruthy()
  })

  it('restores active dashboard tab from URL ?tab= query parameter', async () => {
    window.history.replaceState(null, '', '/coinbase/BTC-USDC?tab=analytics')
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Risk Limits' })
    expect(screen.getByRole('tab', { name: 'Analytics & Risk' }).getAttribute('aria-selected')).toBe('true')
  })

  it('keeps WorkspaceTabs ResizeObserver and layout reads stable across repeated regime:status ticks', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const observerConstructed = vi.fn()
    const observerDisconnected = vi.fn()
    const observerObserved = vi.fn()
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb) {
        observerConstructed(cb)
      }
      observe(el) {
        observerObserved(el)
      }
      unobserve() {}
      disconnect() {
        observerDisconnected()
      }
    }

    try {
      render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
      await screen.findByRole('heading', { name: 'Position' })

      const tablist = screen.getByRole('tablist', { name: 'Dashboard sections' })
      const overviewTab = screen.getByRole('tab', { name: 'Overview' })
      await waitFor(() => {
        expect(observerObserved).toHaveBeenCalledWith(tablist)
      })
      const tablistConstructCount = observerConstructed.mock.calls.length
      const tablistDisconnectCount = observerDisconnected.mock.calls.length

      Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 300 })
      Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 500 })
      const listRectSpy = vi.fn(() => ({ left: 0, right: 300, width: 300, top: 0, bottom: 44, height: 44 }))
      const tabRectSpy = vi.fn(() => ({ left: 0, right: 90, width: 90, top: 0, bottom: 44, height: 44 }))
      tablist.getBoundingClientRect = listRectSpy
      overviewTab.getBoundingClientRect = tabRectSpy

      for (let tick = 1; tick <= 10; tick++) {
        const nextStatus = runningStatus()
        nextStatus.market.lastPrice = 60000 + tick
        act(() => {
          realtime.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: nextStatus })
        })
      }

      // Confirm RegimeDashboard actually processed the ticks
      expect(screen.getByText(/\$60,010/)).toBeTruthy()
      // WorkspaceTabs must not tear down ResizeObserver or re-read layout on unchanged ticks
      expect(observerConstructed.mock.calls.length).toBe(tablistConstructCount)
      expect(observerDisconnected.mock.calls.length).toBe(tablistDisconnectCount)
      expect(listRectSpy).not.toHaveBeenCalled()
      expect(tabRectSpy).not.toHaveBeenCalled()

      // When a tab badge actually changes, layout recalculation runs without recreating ResizeObserver
      const pausedStatus = runningStatus()
      pausedStatus.market.lastPrice = 60011
      pausedStatus.risk.isDrawdownPaused = true
      act(() => {
        realtime.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: pausedStatus })
      })

      expect(within(screen.getByRole('tab', { name: /Analytics & Risk/ })).getByLabelText('Drawdown pause active')).toBeTruthy()
      expect(listRectSpy).toHaveBeenCalledTimes(1)
      expect(tabRectSpy).toHaveBeenCalledTimes(1)
      expect(observerConstructed.mock.calls.length).toBe(tablistConstructCount)
      expect(observerDisconnected.mock.calls.length).toBe(tablistDisconnectCount)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })
})

describe('WorkspaceTabs badges and keyboard navigation', () => {
  it('renders both count badges and text label badges and supports Arrow/Home/End keys', () => {
    const onChange = vi.fn()
    render(
      <WorkspaceTabs
        label="Monitor sections"
        idPrefix="test-tab"
        activeTab="alerts"
        onChange={onChange}
        tabs={[
          { id: 'alerts', label: 'Alerts', badge: { count: 2, tone: 'info', ariaLabel: '2 active alerts' } },
          { id: 'settings', label: 'Feeds & Settings', badge: { label: 'Modified', tone: 'warning', ariaLabel: 'Unsaved settings changes' } },
        ]}
      />,
    )
    const alertsTab = screen.getByRole('tab', { name: /Alerts/ })
    const settingsTab = screen.getByRole('tab', { name: /Feeds & Settings/ })
    expect(within(alertsTab).getByLabelText('2 active alerts').textContent).toBe('2')
    expect(within(settingsTab).getByLabelText('Unsaved settings changes').textContent).toBe('Modified')

    fireEvent.keyDown(alertsTab, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith('settings')
    fireEvent.keyDown(settingsTab, { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith('alerts')
    fireEvent.keyDown(alertsTab, { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith('settings')
  })

  it('aligns visual and DOM/focus order across mobile and desktop viewports, avoids false overflow padding, and scrolls focused tabs clear of the 40px scroll fade', () => {
    const originalInnerWidth = window.innerWidth
    const setViewportWidth = (width) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
    }

    const onChange = vi.fn()
    const tabs = [
      { id: 'core', label: 'Core Strategy' },
      { id: 'automation', label: 'Automation' },
      { id: 'risk', label: 'Risk & Safety' },
      { id: 'engine', label: 'Engine & Health' },
    ]

    try {
      // Desktop (>= 640px): tablist precedes trailing in DOM/focus order (no CSS order override)
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1024 })
      const { container } = render(
        <WorkspaceTabs
          label="Configuration sections"
          idPrefix="cfg"
          activeTab="core"
          onChange={onChange}
          tabs={tabs}
          trailing={<button type="button">About this engine</button>}
        />,
      )

      const getFocusableOrder = () => [...container.querySelectorAll('button:not([disabled]):not([tabindex="-1"])')]
        .map(el => el.textContent.trim())

      expect(getFocusableOrder()).toEqual(['Core Strategy', 'About this engine'])
      expect(screen.getByRole('button', { name: 'About this engine' }).parentElement.className).not.toContain('order-')

      // Resize to mobile (< 640px): trailing moves above tablist visually AND in DOM/focus order
      setViewportWidth(390)
      expect(getFocusableOrder()).toEqual(['About this engine', 'Core Strategy'])

      const tablist = screen.getByRole('tablist', { name: 'Configuration sections' })
      // No unconditional right padding that would trigger false horizontal overflow
      expect(tablist.className).not.toContain('pr-8')

      // Tabs fit without overflow -> no scroll fade rendered
      Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 300 })
      Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 300 })
      tablist.scrollLeft = 0
      fireEvent.scroll(tablist)
      expect(screen.queryByTestId('workspace-tabs-scroll-fade')).toBeNull()

      // Simulate horizontal overflow on mobile -> scroll fade appears
      Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 500 })
      tablist.scrollLeft = 0
      fireEvent.scroll(tablist)
      expect(screen.getByTestId('workspace-tabs-scroll-fade')).toBeTruthy()

      // Focusing a tab whose right edge falls under the 40px scroll fade ([260, 300])
      // must scroll it clear of the fade even though tabRect.right <= listRect.right
      const riskTab = screen.getByRole('tab', { name: 'Risk & Safety' })
      tablist.getBoundingClientRect = () => ({ left: 0, right: 300, width: 300, top: 0, bottom: 44, height: 44 })
      riskTab.getBoundingClientRect = () => ({ left: 210, right: 290, width: 80, top: 0, bottom: 44, height: 44 })
      fireEvent.focus(riskTab)
      // visibleRight = 300 - 40 = 260; tabRect.right = 290 -> must advance by >= 30px
      expect(tablist.scrollLeft).toBeGreaterThanOrEqual(30)

      // Focusing the last off-screen tab clamps scrollLeft to maxScroll (200) and hides the fade
      const engineTab = screen.getByRole('tab', { name: 'Engine & Health' })
      tablist.scrollLeft = 0
      fireEvent.scroll(tablist)
      expect(screen.getByTestId('workspace-tabs-scroll-fade')).toBeTruthy()
      engineTab.getBoundingClientRect = () => ({ left: 370, right: 500, width: 130, top: 0, bottom: 44, height: 44 })
      fireEvent.focus(engineTab)
      expect(tablist.scrollLeft).toBe(200)
      expect(screen.queryByTestId('workspace-tabs-scroll-fade')).toBeNull()
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
    }
  })

  it('constructs ResizeObserver once and skips layout reads when re-rendered with fresh equivalent tabs arrays', () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const observerConstructed = vi.fn()
    const observerDisconnected = vi.fn()
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb) {
        observerConstructed(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observerDisconnected()
      }
    }

    const onChange = vi.fn()
    const makeTabs = (count = 2) => [
      { id: 'overview', label: 'Overview' },
      { id: 'orders', label: 'Orders & Execution', badge: count > 0 ? { count, tone: 'warning', ariaLabel: `${count} unresolved` } : null },
      { id: 'analytics', label: 'Analytics & Risk' },
    ]

    try {
      const { rerender } = render(
        <WorkspaceTabs
          label="Dashboard sections"
          idPrefix="stable-tab"
          activeTab="overview"
          onChange={onChange}
          tabs={makeTabs(2)}
        />,
      )

      const tablist = screen.getByRole('tablist', { name: 'Dashboard sections' })
      const overviewTab = screen.getByRole('tab', { name: 'Overview' })
      Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 300 })
      Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 500 })
      const listRectSpy = vi.fn(() => ({ left: 0, right: 300, width: 300, top: 0, bottom: 44, height: 44 }))
      const tabRectSpy = vi.fn(() => ({ left: 0, right: 90, width: 90, top: 0, bottom: 44, height: 44 }))
      tablist.getBoundingClientRect = listRectSpy
      overviewTab.getBoundingClientRect = tabRectSpy

      expect(observerConstructed).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toHaveBeenCalledTimes(0)

      // Re-render 5 times with brand new tabs array references but identical content
      for (let i = 0; i < 5; i++) {
        rerender(
          <WorkspaceTabs
            label="Dashboard sections"
            idPrefix="stable-tab"
            activeTab="overview"
            onChange={onChange}
            tabs={makeTabs(2)}
          />,
        )
      }

      expect(observerConstructed).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toHaveBeenCalledTimes(0)
      expect(listRectSpy).not.toHaveBeenCalled()
      expect(tabRectSpy).not.toHaveBeenCalled()

      // Changing a badge text triggers layout recalculation without re-creating ResizeObserver
      rerender(
        <WorkspaceTabs
          label="Dashboard sections"
          idPrefix="stable-tab"
          activeTab="overview"
          onChange={onChange}
          tabs={makeTabs(3)}
        />,
      )

      expect(observerConstructed).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toHaveBeenCalledTimes(0)
      expect(listRectSpy).toHaveBeenCalledTimes(1)
      expect(tabRectSpy).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it('reattaches ResizeObserver and rechecks layout when switching between button tabs and link navigation with identical IDs and labels', () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const observerConstructed = vi.fn()
    const observerDisconnected = vi.fn()
    const observerObserved = vi.fn()
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb) {
        observerConstructed(cb)
      }
      observe(el) {
        observerObserved(el)
      }
      unobserve() {}
      disconnect() {
        observerDisconnected()
      }
    }

    const onChange = vi.fn()
    const buttonTabs = () => [
      { id: 'overview', label: 'Overview' },
      { id: 'orders', label: 'Orders' },
    ]
    const linkTabs = () => [
      { id: 'overview', label: 'Overview', to: '/overview' },
      { id: 'orders', label: 'Orders', to: '/orders' },
    ]

    try {
      const { rerender } = render(
        <WorkspaceTabs
          label="Workspace sections"
          idPrefix="mode-tab"
          activeTab="overview"
          onChange={onChange}
          tabs={buttonTabs()}
        />,
      )

      const initialList = screen.getByRole('tablist', { name: 'Workspace sections' })
      expect(initialList.tagName).toBe('DIV')
      expect(observerConstructed).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toHaveBeenCalledTimes(0)
      expect(observerObserved).toHaveBeenLastCalledWith(initialList)

      // Switch to link navigation (div -> nav) with identical tab IDs and labels
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
      let navList
      try {
        rerender(
          <WorkspaceTabs
            label="Workspace sections"
            idPrefix="mode-tab"
            activeTab="overview"
            onChange={onChange}
            tabs={linkTabs()}
          />,
        )

        navList = screen.getByRole('navigation', { name: 'Workspace sections' })
        expect(navList.tagName).toBe('NAV')
        expect(navList).not.toBe(initialList)
        expect(observerDisconnected).toHaveBeenCalledTimes(1)
        expect(observerConstructed).toHaveBeenCalledTimes(2)
        expect(observerObserved).toHaveBeenLastCalledWith(navList)
        expect(rafSpy).toHaveBeenCalledTimes(1)

        // Equivalent link-mode re-renders stay stable
        rerender(
          <WorkspaceTabs
            label="Workspace sections"
            idPrefix="mode-tab"
            activeTab="overview"
            onChange={onChange}
            tabs={linkTabs()}
          />,
        )
        expect(observerDisconnected).toHaveBeenCalledTimes(1)
        expect(observerConstructed).toHaveBeenCalledTimes(2)
        expect(rafSpy).toHaveBeenCalledTimes(1)
      } finally {
        rafSpy.mockRestore()
      }

      // Switch back to button tabs (nav -> div)
      rerender(
        <WorkspaceTabs
          label="Workspace sections"
          idPrefix="mode-tab"
          activeTab="overview"
          onChange={onChange}
          tabs={buttonTabs()}
        />,
      )

      const restoredList = screen.getByRole('tablist', { name: 'Workspace sections' })
      expect(restoredList.tagName).toBe('DIV')
      expect(restoredList).not.toBe(navList)
      expect(observerDisconnected).toHaveBeenCalledTimes(2)
      expect(observerConstructed).toHaveBeenCalledTimes(3)
      expect(observerObserved).toHaveBeenLastCalledWith(restoredList)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it('rechecks tab geometry when visible badge size or appearance changes with unchanged label while keeping unchanged live ticks stable', () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const observerConstructed = vi.fn()
    const observerDisconnected = vi.fn()
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb) {
        observerConstructed(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observerDisconnected()
      }
    }

    const onChange = vi.fn()
    const makeTabs = (badge) => [
      { id: 'overview', label: 'Overview' },
      { id: 'live', label: 'Monitor', badge },
    ]

    try {
      const { rerender } = render(
        <WorkspaceTabs
          label="Live sections"
          idPrefix="badge-tab"
          activeTab="live"
          onChange={onChange}
          tabs={makeTabs({ label: 'Live', tone: 'success', appearance: 'solid', size: 'compact' })}
        />,
      )

      const tablist = screen.getByRole('tablist', { name: 'Live sections' })
      const liveTab = screen.getByRole('tab', { name: /Monitor/ })
      Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 300 })
      Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 500 })
      tablist.scrollLeft = 0
      const listRectSpy = vi.fn(() => ({ left: 0, right: 300, width: 300, top: 0, bottom: 44, height: 44 }))
      const tabRectSpy = vi.fn(() => ({ left: 220, right: 360, width: 140, top: 0, bottom: 44, height: 44 }))
      tablist.getBoundingClientRect = listRectSpy
      liveTab.getBoundingClientRect = tabRectSpy

      // Unchanged badge (including omitted size defaulting to 'compact') skips layout reads
      rerender(
        <WorkspaceTabs
          label="Live sections"
          idPrefix="badge-tab"
          activeTab="live"
          onChange={onChange}
          tabs={makeTabs({ label: 'Live', tone: 'success', appearance: 'solid' })}
        />,
      )
      expect(listRectSpy).not.toHaveBeenCalled()
      expect(tabRectSpy).not.toHaveBeenCalled()
      expect(observerConstructed).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toHaveBeenCalledTimes(0)

      // Changing badge size compact -> pill with unchanged 'Live' text rechecks geometry and scrolls active tab into view
      rerender(
        <WorkspaceTabs
          label="Live sections"
          idPrefix="badge-tab"
          activeTab="live"
          onChange={onChange}
          tabs={makeTabs({ label: 'Live', tone: 'success', appearance: 'solid', size: 'pill' })}
        />,
      )
      expect(listRectSpy).toHaveBeenCalledTimes(1)
      expect(tabRectSpy).toHaveBeenCalledTimes(1)
      expect(tablist.scrollLeft).toBeGreaterThan(0)
      expect(observerConstructed).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toHaveBeenCalledTimes(0)

      // Changing badge appearance (solid -> soft) with unchanged text also rechecks geometry
      rerender(
        <WorkspaceTabs
          label="Live sections"
          idPrefix="badge-tab"
          activeTab="live"
          onChange={onChange}
          tabs={makeTabs({ label: 'Live', tone: 'success', appearance: 'soft', size: 'pill' })}
        />,
      )
      expect(listRectSpy).toHaveBeenCalledTimes(2)
      expect(tabRectSpy).toHaveBeenCalledTimes(2)
      expect(observerConstructed).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toHaveBeenCalledTimes(0)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })
})
