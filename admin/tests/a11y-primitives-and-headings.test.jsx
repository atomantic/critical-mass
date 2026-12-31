import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import IconButton from '../src/components/ui/IconButton'
import { ConfigTooltip } from '../src/components/regime/RegimeHelp'
import CelestialTooltip from '../src/components/celestial/CelestialTooltip'
import FillRecalculation from '../src/components/regime/FillRecalculation'
import CapitalAdjust from '../src/components/regime/CapitalAdjust'
import KeysConfig from '../src/components/KeysConfig'
import ConfigurationSummary from '../src/components/regime/ConfigurationSummary'
import CurrentRegimeCard from '../src/components/regime/CurrentRegimeCard'
import EntryStatusCard from '../src/components/regime/EntryStatusCard'
import EntryModeCard from '../src/components/regime/EntryModeCard'
import MacroRegimePanel from '../src/components/regime/MacroRegimePanel'
import LongTermBiasPanel from '../src/components/regime/LongTermBiasPanel'
import TpEditDialog from '../src/components/regime/TpEditDialog'
import LadderPanel from '../src/components/regime/LadderPanel'
import SecondChart from '../src/components/updown/SecondChart'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import { ToastProvider } from '../src/components/ui/Toast'
import { useToast } from '../src/components/useToast'
import OperatorLogin from '../src/components/OperatorLogin'
import AuthDeniedBanner from '../src/components/regime/AuthDeniedBanner'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import BackupRestore from '../src/components/BackupRestore'
import Providers from '../src/components/ai/Providers'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { renderWithToasts } from './renderWithToasts'

vi.mock('../src/components/celestial/Html', () => ({ default: ({ children }) => children }))
vi.mock('../src/hooks/useBtcSeconds', () => ({
  default: () => ({ bars: [], index: [], nowMs: null, ages: { coinbase: null, index: null }, error: null }),
}))
vi.mock('../src/hooks/useRealtimeRefresh', () => ({ default: () => {} }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('IconButton target-size guard and adoption', () => {
  it('rejects size="inline" so icon buttons always preserve minimum touch targets', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<IconButton label="Close" size="inline">×</IconButton>)).toThrow(/size="inline"/)
    errorSpy.mockRestore()
  })

  it('uses IconButton with touch-target sizing in CelestialTooltip', () => {
    const onClose = vi.fn()
    render(
      <CelestialTooltip
        body={{ id: 'b1', tier: 'moon', assetQty: 0.01, costBasis: 500, avgPrice: 50000 }}
        onClose={onClose}
      />,
    )
    const closeBtn = screen.getByRole('button', { name: 'Close body tooltip' })
    expect(closeBtn.className).toContain('min-h-11')
    expect(closeBtn.className).toContain('min-w-11')
    expect(closeBtn.className).toContain('md:pointer-fine:min-h-6')
    expect(closeBtn.className).toContain('md:pointer-fine:min-w-6')
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('uses IconButton with accessible label for FillRecalculation close button', async () => {
    mockApi(['POST /api/coinbase/regime/recalculate'], () => Promise.resolve(jsonReply({
      success: true,
      changes: {
        cyclesCompleted: { before: 1, after: 2 },
        realizedPnL: { before: 10, after: 20 },
        realizedAssetPnL: { before: 0.001, after: 0.002 },
        cycleBuys: { before: 1, after: 2 },
      },
    })))
    render(<FillRecalculation asset="BTC" exchange="coinbase" pairQuery="" quoteCurrency="USD" />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))
    })
    const closeBtn = await screen.findByRole('button', { name: 'Close recalculate preview' })
    expect(closeBtn.className).toContain('min-h-11')
    expect(closeBtn.className).toContain('md:pointer-fine:min-h-6')
    fireEvent.click(closeBtn)
    expect(screen.queryByRole('button', { name: 'Close recalculate preview' })).toBeNull()
  })

  it('uses touch-target classes on CapitalAdjust trigger and IconButtons with gap-1.5', () => {
    render(
      <CapitalAdjust
        apy={{ availableCapital: 1000, depositedCapital: 2000, maxUsdcDeployed: 2000, openCostBasis: 1000 }}
        exchange="coinbase"
        pairQuery=""
      />,
    )
    const trigger = screen.getByRole('button', { name: /Available:/ })
    expect(trigger.className).toContain('min-h-11')
    expect(trigger.className).toContain('md:pointer-fine:min-h-6')

    fireEvent.click(trigger)
    const applyBtn = screen.getByRole('button', { name: 'Apply capital adjustment' })
    const cancelBtn = screen.getByRole('button', { name: 'Cancel capital adjustment' })
    expect(applyBtn.parentElement.className).toContain('gap-1.5')
    for (const btn of [applyBtn, cancelBtn]) {
      expect(btn.className).toContain('min-h-11')
      expect(btn.className).toContain('min-w-11')
      expect(btn.className).toContain('md:pointer-fine:min-h-6')
      expect(btn.className).toContain('md:pointer-fine:min-w-6')
    }
  })

  it('adds touch-target classes to KeysConfig portal links and hides decorative SVGs', async () => {
    mockApi(['GET /api/coinbase/keys'], () => Promise.resolve(jsonReply({ configured: false, fields: {} })))
    const { container } = renderWithToasts(<KeysConfig exchange="coinbase" funds={[]} />)
    const portalLink = await screen.findByRole('link', { name: /Create API Key/ })
    expect(portalLink.className).toContain('min-h-11')
    expect(portalLink.className).toContain('md:pointer-fine:min-h-6')
    const svgs = container.querySelectorAll('svg')
    expect(svgs.length).toBeGreaterThanOrEqual(2)
    for (const svg of svgs) {
      expect(svg.getAttribute('aria-hidden')).toBe('true')
    }
  })
})

describe('ConfigTooltip unique topic-specific accessible names', () => {
  it('requires a non-empty topic prop', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<ConfigTooltip tip="Some help" />)).toThrow(/non-empty topic/)
    expect(() => render(<ConfigTooltip topic="  " tip="Some help" />)).toThrow(/non-empty topic/)
    errorSpy.mockRestore()
  })

  it('renders 16 unique Help for <topic> labels across all regime cards', () => {
    render(
      <>
        <ConfigurationSummary
          config={{
            baseSizeUsdc: 50,
            kFactor: 1.5,
            entryOffsetBps: 10,
            minIntervalMs: 60000,
            maxIntervalMs: 3600000,
            tpMinPercent: 1,
            tpMaxPercent: 5,
            cautionScale: 0.5,
            trendScale: 0.25,
            maxCycleBuys: 10,
          }}
        />
        <CurrentRegimeCard regime={{ mode: 'HARVEST' }} healthMode="ACTIVE" />
        <EntryStatusCard healthMode="ACTIVE" regimeMode="HARVEST" />
        <EntryModeCard entryMode="reactive" />
        <MacroRegimePanel config={{ macroEnabled: true, recoveryTargetsEnabled: true }} macro={{ mode: 'RANGING', score: 0 }} />
        <LongTermBiasPanel config={{}} />
      </>,
    )
    const helpButtons = screen.getAllByRole('button', { name: /^Help for / })
    expect(helpButtons).toHaveLength(16)
    const labels = helpButtons.map((btn) => btn.getAttribute('aria-label'))
    expect(new Set(labels).size).toBe(16)
  })
})

describe('ARIA roles, states, and text alternatives', () => {
  it('exposes labelled group and aria-pressed on TpEditDialog mode buttons', () => {
    render(
      <TpEditDialog
        tp={{ mode: 'pct', bodyLabel: '12345678', inputValue: '3', priceValue: '51500', avgPrice: 50000 }}
        setTp={vi.fn()}
        busy={false}
        onSubmit={vi.fn()}
        onClearManual={vi.fn()}
      />,
    )
    const group = screen.getByRole('group', { name: 'Take-profit target mode' })
    expect(within(group).getByRole('button', { name: 'Percentage' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(group).getByRole('button', { name: 'Limit Price' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('exposes aria-expanded and aria-controls on LadderPanel Rebuild Ladder button', async () => {
    mockApi(['GET /api/coinbase/regime/preview-ladder'], () => Promise.resolve(jsonReply({ levelCount: 0, levels: [] })))
    render(
      <LadderPanel
        quoteCurrency="USD"
        config={{}}
        running
        entryMode="ladder"
        exchange="coinbase"
        pairQuery=""
      />,
    )
    const toggle = screen.getByRole('button', { name: 'Rebuild Ladder' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const panelId = toggle.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    expect(document.getElementById(panelId)).toBeNull()

    await act(async () => {
      fireEvent.click(toggle)
    })
    const closeBtn = screen.getByRole('button', { name: 'Close' })
    expect(closeBtn.getAttribute('aria-expanded')).toBe('true')
    expect(closeBtn.getAttribute('aria-controls')).toBe(panelId)
    expect(document.getElementById(panelId)).toBeTruthy()
  })

  it('exposes labelled groups for interval and range buttons in SecondChart', () => {
    render(<SecondChart contract={null} held={null} />)
    expect(screen.getByRole('group', { name: 'Bar' })).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Window' })).toBeTruthy()
  })

  it('pairs tier emoji with aria-hidden and sr-only tier name in OpenOrdersTable', () => {
    render(
      <OpenOrdersTable
        pendingOrdersList={[
          { orderId: 'tp-1', type: 'body_tp', status: 'open', size: 0.01, price: 52000, tpPercent: 4, placedAt: Date.now() },
        ]}
        liveFills={[]}
        openFillsTruncated={false}
        dryRunFilled={[]}
        isDryRun={false}
        celestialBodies={[
          { id: 'body-1', tpOrderId: 'tp-1', tier: 'moon', tpPrice: 52000, costBasis: 500, avgPrice: 50000, buyOrderCount: 0 },
        ]}
        asset="BTC"
        isRunning
        openSearchId=""
        setTpEditModal={vi.fn()}
        setRollUpConfirm={vi.fn()}
        setSplitTp={vi.fn()}
      />,
    )
    const tierSrText = screen.getByText('Moon')
    expect(tierSrText.className).toContain('sr-only')
    expect(tierSrText.previousSibling.getAttribute('aria-hidden')).toBe('true')
  })
})

describe('Decorative SVGs and symbols hidden with aria-hidden', () => {
  function ToastButton() {
    const { addToast } = useToast()
    return <button type="button" onClick={() => addToast({ type: 'info', title: 'Notice', message: 'Saved' })}>notify</button>
  }

  it('hides decorative toast icons, login atom symbol, and regime banner glyphs', async () => {
    const { container: toastContainer } = render(<ToastProvider><ToastButton /></ToastProvider>)
    fireEvent.click(within(toastContainer).getByRole('button', { name: 'notify' }))
    for (const svg of toastContainer.querySelectorAll('svg')) {
      expect(svg.getAttribute('aria-hidden')).toBe('true')
    }

    fakeRealtime({ shared: true, startConnected: true })
    mockApi({
      'GET /api/auth/session': { required: true, authenticated: false },
    })
    const { container: loginContainer } = render(<OperatorLogin><div>App</div></OperatorLogin>)
    await screen.findByLabelText('Password')
    const loginForm = loginContainer.querySelector('form')
    expect(loginForm).toBeTruthy()
    const brandSvg = loginForm.querySelector('svg[aria-hidden="true"]')
    expect(brandSvg).toBeTruthy()

    const { container: authContainer } = render(
      <AuthDeniedBanner health={{ mode: 'AUTH_DENIED' }} handleResumeFromAuthDenied={vi.fn()} resumingAuth={false} />,
    )
    expect(authContainer.querySelector('[aria-hidden="true"]').textContent).toBe('🔑')

    const { container: pausedContainer } = render(
      <BuysPausedBanner buysPaused cycleBuys={5} maxCycleBuys={5} isRunning isDrainingOrClosed={false} onResetCycle={vi.fn()} resettingCycle={false} />,
    )
    expect(pausedContainer.querySelector('[aria-hidden="true"]').textContent).toBe('⚠')
  })
})

describe('Standardized heading hierarchy', () => {
  it('uses sequential h1 -> h2 headings on BackupRestore', async () => {
    mockApi({
      'GET /api/backups': {
        backups: [],
        fundStateBackups: [],
        config: { enabled: false, intervalMs: 86400000, maxBackups: 7, includePriceCache: false, fundStateIntervalMs: 3600000, fundStateMaxBackups: 24 },
      },
    })
    renderWithToasts(<BackupRestore />)
    expect(await screen.findByRole('heading', { level: 1, name: 'Backups' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2, name: 'Fund-State Snapshots' })).toBeTruthy()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)

    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.getByRole('heading', { level: 2, name: /Full Archives \(0\)/ })).toBeTruthy()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
    expect(screen.getByRole('heading', { level: 2, name: 'Backup Settings' })).toBeTruthy()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
  })

  it('uses sequential h1 -> h2 headings on AI Providers cards', async () => {
    mockApi({
      'GET /api/providers': {
        providers: [{ id: 'p1', name: 'Local Ollama', type: 'api', endpoint: 'http://localhost:11434', enabled: true, models: ['llama3'] }],
        activeProviderId: 'p1',
      },
    })
    renderWithToasts(<Providers />)
    expect(await screen.findByRole('heading', { level: 2, name: 'Local Ollama' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: 'AI Providers' })).toBeTruthy()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
  })
})
