import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import UpDipPanel from '../src/components/updown/UpDipPanel'
import ScorecardPanel from '../src/components/updown/ScorecardPanel'
import SignalPanel from '../src/components/updown/SignalPanel'
import SignalBanner from '../src/components/updown/SignalBanner'
import SecondChart from '../src/components/updown/SecondChart'
import ChartDataAlternative from '../src/components/charts/ChartDataAlternative'
import RegimeField from '../src/components/config/RegimeField'
import LadderPanel from '../src/components/regime/LadderPanel'
import FundLifecycleDialogs from '../src/components/shell/FundLifecycleDialogs'
import { REGIME_FIELDS } from '../../shared/regime-fields.mjs'
import { mockApi } from './fixtures/vitestApi'

const feed = vi.hoisted(() => ({ current: null }))
vi.mock('../src/hooks/useBtcSeconds', () => ({ default: () => feed.current }))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Operator copy and accessible tooltips', () => {
  it('UpDipPanel uses plain-language backtest copy, split labels, and shadow note without CLI commands', () => {
    const at = Date.parse('2026-11-23T18:55:00Z')
    const data = {
      backtest: {
        split: '2026-09-01T00:00:00.000Z',
        spread: 35,
        listing: 'grid',
        train: { cycles: 36, winRate: 61.1, pnl: 1200, maxDrawdown: 400 },
        test: { cycles: 14, winRate: 57.1, pnl: 250, maxDrawdown: 180 },
      },
      shadow: { summary: null },
      swing: {
        summary: null,
        backtest: { stale: 'pricing' },
        startedAt: at,
      },
    }
    const { container } = render(<UpDipPanel data={data} error={null} load={vi.fn()} />)
    const text = container.textContent

    expect(text).toContain('In-sample through 2026-09-01')
    expect(text).toContain('Out-of-sample after')
    expect(text).toContain('36 cycles')
    expect(text).toContain('Max drawdown $400.00')
    expect(text).toContain('This daily-trend filter is an experimental paper test.')
    const staleEl = screen.getByTestId('up-dip-backtest-stale')
    expect(staleEl.textContent).toMatch(/made before the spread was included.*Regenerate the backtest report on the gateway host/i)
    expect(staleEl.textContent).not.toContain('scripts/backtest-swing-dip.js')
    fireEvent.click(within(staleEl).getByRole('button', { name: 'Technical details' }))
    expect(staleEl.textContent).toMatch(/Run from the app folder on the gateway machine/i)
    expect(staleEl.textContent).toContain('scripts/backtest-swing-dip.js --candles data/updown/backtest/btc-usd-1m.json')
    expect(staleEl.textContent).toContain('--out data/updown/backtest/swing-dip-report.json')

    expect(text).not.toMatch(/\bcyc\b/)
    expect(text).not.toMatch(/\bDD\b/)
    expect(text).not.toContain('Train to ')
    expect(text).not.toContain('Held out after')
  })

  it('ScorecardPanel displays Realized, Unrealized, Perp directional, bps, Perp tallies, and accessible InfoTooltips', () => {
    const scorecard = {
      overall: { accuracy: 62.5, correct: 10, incorrect: 6, streak: 3, streakWindow: '5m', avgCorrectBps: 14.2, avgIncorrectBps: 9.8 },
      overallPerp: { accuracy: 58.3 },
      byWindow: {
        '5m': { accuracy: 62.5, correct: 5, total: 8, perpCorrect: 4, perpTotal: 7, baseline: 48.0 },
      },
      byTimeframe: {},
      byIndicator: {},
      totalPredictions: 20,
      totalEvaluated: 16,
      ringPredictions: 20,
      totalSkipped: 4,
      primaryWindows: ['1m', '5m'],
    }
    const perp = {
      totalPnl: 145.5,
      realizedPnl: 120.0,
      unrealizedPnl: 25.5,
      contracts: 1,
      avgEntry: 50000,
      rounds: 4,
      wins: 3,
      losses: 1,
      winRate: 75,
      avgWin: 50,
      avgLoss: -30,
    }
    const { container } = render(<ScorecardPanel scorecard={scorecard} perp={perp} />)
    const text = container.textContent

    expect(text).toContain('$120.00 Realized')
    expect(text).toContain('$25.50 Unrealized')
    expect(text).toContain('Perp directional')
    expect(text).toContain('58.3%')
    expect(text).toContain('14.2 bps')
    expect(text).toContain('9.8 bps')
    expect(text).toContain('5/8 · Perp 4/7')

    expect(text).not.toMatch(/\breal\b/)
    expect(text).not.toMatch(/\bmtm\b/)
    expect(text).not.toMatch(/\bdir\b/)
    expect(text).not.toMatch(/\d+bp\b/)
    expect(text).not.toContain('p4/7')

    const perpDirTrigger = screen.getByRole('button', { name: 'About perp directional accuracy' })
    fireEvent.click(perpDirTrigger)
    expect(screen.getByRole('tooltip').textContent).toContain('Perp flips: no-move is a scratch, not a loss')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('SignalPanel displays Strength % with an accessible InfoTooltip', () => {
    render(
      <SignalPanel
        signal={null}
        signalHistory={[{ timestamp: 1_700_000_001_000, action: 'HOLD', confidence: 0.75 }]}
      />,
    )
    expect(screen.getByText('Strength 75%')).toBeTruthy()
    expect(screen.queryByText('S 75%')).toBeNull()

    const trigger = screen.getByRole('button', { name: 'Signal strength info' })
    fireEvent.click(trigger)
    expect(screen.getByRole('tooltip').textContent).toMatch(/Heuristic signal strength/i)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('SignalPanel shows one strength help button however many history rows it lists', () => {
    const signalHistory = Array.from({ length: 50 }, (_, i) => ({
      timestamp: 1_700_000_000_000 + i * 1000,
      // Alternate BUY/SELL so the action changes on every row and compactHistoryActions keeps all 50.
      type: i % 2 ? 'BUY' : 'SELL',
      confidence: 0.5,
    }))
    render(<SignalPanel signal={null} signalHistory={signalHistory} />)
    expect(screen.getAllByText(/^Strength 50%$/)).toHaveLength(50)
    expect(screen.getAllByRole('button', { name: 'Signal strength info' })).toHaveLength(1)
  })

  it('SignalBanner renders Golden Cross and Death Cross with accessible SMA InfoTooltips', () => {
    const baseIndicators = {
      type: 'HOLD',
      action: 'HOLD',
      score: 12.4,
      confidence: 0.5,
      timeframes: {},
      dailySMA: {
        sma50: 49210,
        sma100: 48640,
        sma200: 49010,
        priceVsSMA200: 1.8,
        trend: 'bullish',
        goldenCross: true,
        deathCross: false,
      },
    }
    const { rerender, container } = render(<SignalBanner signal={null} indicators={baseIndicators} />)
    expect(container.textContent).toContain('Golden Cross')
    expect(container.textContent).not.toMatch(/\bGC\b/)

    const gcBtn = screen.getByRole('button', { name: 'Golden Cross details' })
    fireEvent.click(gcBtn)
    const gcTip = screen.getByRole('tooltip')
    expect(gcTip.textContent).toContain('Golden Cross (50-day above 200-day SMA)')
    expect(gcTip.textContent).toContain('SMA 50: $49,210')
    expect(gcTip.textContent).toContain('SMA 100: $48,640')
    expect(gcTip.textContent).toContain('SMA 200: $49,010')
    expect(gcTip.textContent).toContain('Price vs SMA 200: +1.8%')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    rerender(
      <SignalBanner
        signal={null}
        indicators={{
          ...baseIndicators,
          dailySMA: { ...baseIndicators.dailySMA, trend: 'bearish', goldenCross: false, deathCross: true, priceVsSMA200: -2.4 },
        }}
      />,
    )
    expect(container.textContent).toContain('Death Cross')
    expect(container.textContent).not.toMatch(/\bDC\b/)

    const dcBtn = screen.getByRole('button', { name: 'Death Cross details' })
    fireEvent.click(dcBtn)
    const dcTip = screen.getByRole('tooltip')
    expect(dcTip.textContent).toContain('Death Cross (50-day below 200-day SMA)')
    expect(dcTip.textContent).toContain('Price vs SMA 200: -2.4%')
  })

  it('ChartDataAlternative defaults to View chart data and SecondChart labels price and volume disclosures separately', async () => {
    const { unmount } = render(<ChartDataAlternative getTables={() => []} />)
    expect(screen.getByText('View chart data')).toBeTruthy()
    unmount()

    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(260)
    const t0 = 1_800_000_000_000
    feed.current = {
      bars: [
        { t: t0 - 1000, open: 49900, high: 49920, low: 49880, close: 49910, buyVolume: 1.5, sellVolume: 0.5, trades: 2 },
        { t: t0, open: 49910, high: 49930, low: 49900, close: 49925, buyVolume: 2.0, sellVolume: 1.0, trades: 3 },
      ],
      index: [{ t: t0, value: 49920 }],
      nowMs: t0 + 200,
      ages: { coinbase: 200, index: 500 },
      error: null,
    }
    const { container } = render(<SecondChart contract={null} held={null} />)
    await act(async () => {})

    const summaries = [...container.querySelectorAll('details[data-chart-data] > summary')].map(el => el.textContent)
    expect(summaries).toEqual(['View price data', 'View volume data'])

    const [priceDetails, volumeDetails] = container.querySelectorAll('details[data-chart-data]')
    priceDetails.open = true
    fireEvent(priceDetails, new Event('toggle'))
    expect(within(priceDetails).getByRole('table', { name: /price and index samples/i })).toBeTruthy()

    volumeDetails.open = true
    fireEvent(volumeDetails, new Event('toggle'))
    expect(within(volumeDetails).getByRole('table', { name: /buy and sell volume/i })).toBeTruthy()
  })

  it('shared/regime-fields.mjs interpolates quoteCurrency on Min Order Size and uses plain volatility/liquidity hints', () => {
    const minOrder = REGIME_FIELDS.find(f => f.key === 'minOrderSizeUsdc')
    const volExp = REGIME_FIELDS.find(f => f.key === 'volExpansionMult')
    const volCon = REGIME_FIELDS.find(f => f.key === 'volContractionMult')
    const liqCap = REGIME_FIELDS.find(f => f.key === 'liquidityFactorCap')

    expect(minOrder.label).toBe('Min Order Size ({quoteCurrency})')
    expect(volExp.hint).not.toContain('realizedVol/baseline')
    expect(volExp.hint).toMatch(/realized volatility.*multiple of its baseline/i)
    expect(volCon.hint).not.toContain('realizedVol/baseline')
    expect(volCon.hint).toMatch(/realized volatility.*multiple of its baseline/i)
    expect(liqCap.hint).not.toMatch(/orderbook depth is unavailable|in this build/i)

    render(<RegimeField field={minOrder} value={5} onChange={vi.fn()} quoteCurrency="EUR" baseCurrency="BTC" />)
    expect(screen.getByLabelText('Min Order Size (EUR)')).toBeTruthy()
  })

  it('LadderPanel dropdowns display descriptive optionLabels matching RegimeField', async () => {
    mockApi(['GET /api/coinbase/regime/preview-ladder?pair=BTC-USDC'], async () => ({
      success: true,
      preview: { levels: [{ price: 49000, sizeUsdc: 50, assetQty: 0.001, distancePct: 1 }], levelCount: 1 },
    }))
    render(
      <LadderPanel
        quoteCurrency="USDC"
        config={{ ladderSpacingMode: 'sqrt', ladderSizeMode: 'fibonacci' }}
        status={{ isRunning: true, config: { entryMode: 'ladder' } }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
    const spacingSelect = await screen.findByLabelText('Spacing Mode')
    const sizeSelect = screen.getByLabelText('Size Mode')

    expect(within(spacingSelect).getByRole('option', { name: 'Linear (even spacing)' }).value).toBe('linear')
    expect(within(spacingSelect).getByRole('option', { name: 'Sqrt (denser near bottom)' }).value).toBe('sqrt')
    expect(within(spacingSelect).getByRole('option', { name: 'Exponential (denser near top)' }).value).toBe('exponential')

    expect(within(sizeSelect).getByRole('option', { name: 'Fibonacci (escalating at bottom)' }).value).toBe('fibonacci')
    expect(within(sizeSelect).getByRole('option', { name: 'Flat (equal sizes)' }).value).toBe('flat')
    expect(within(sizeSelect).getByRole('option', { name: 'Linear (larger at bottom)' }).value).toBe('linear')
    expect(within(sizeSelect).getByRole('option', { name: 'Sqrt (moderate scaling)' }).value).toBe('sqrt')
  })

  it('FundLifecycleDialogs Remove fund modal communicates dashboard removal and backup retention in plain language', () => {
    render(
      <FundLifecycleDialogs
        currentExchange="coinbase"
        currentPair="BTC-USDC"
        exchanges={[]}
        navigate={vi.fn()}
        addToast={vi.fn()}
        fetchExchanges={vi.fn()}
        addFundDialogOpen={false}
        setAddFundDialogOpen={vi.fn()}
        fundActions={{
          pendingAction: null,
          openDialog: 'remove',
          dialogError: '',
          closeFundReason: '',
          setCloseFundReason: vi.fn(),
          confirm: vi.fn(),
          cancel: vi.fn(),
        }}
      />,
    )
    const dialog = screen.getByRole('dialog', { name: /Remove\s*coinbase\/BTC-USDC\?/ })
    expect(dialog.textContent).toContain('This removes the fund from the dashboard. Its trading history and backups are kept intact.')
    expect(dialog.textContent).toContain('To add this pair again later, move or archive its saved data on the gateway host first so the new fund starts clean.')
    expect(dialog.textContent).not.toContain('data/coinbase/BTC-USDC/')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Technical details' }))
    expect(dialog.textContent).toContain('Path relative to the app folder on the gateway machine:')
    expect(dialog.textContent).toContain('data/coinbase/BTC-USDC/')
    expect(dialog.textContent).not.toMatch(/administrator/i)
    expect(dialog.textContent).not.toMatch(/data directory|Restart the exchange engine/i)
  })
})
