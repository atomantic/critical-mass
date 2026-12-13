import { expect, it } from 'vitest'
import { render, screen, cleanup as unmountRendered } from '@testing-library/react'
import SignalPanel from '../src/components/updown/SignalPanel'
import SignalBanner from '../src/components/updown/SignalBanner'
import TimeframeGrid from '../src/components/updown/TimeframeGrid'
import { getTfDirection, tfScoreToSignal } from '../src/utils/timeframes.mjs'

const signal = { type: 'SELL', action: 'HOLD', score: -14.8, confidence: 0.25, timestamp: 1 }

it('shows no score or strength from an old signal while there is no live one', async () => {
  render(<SignalPanel signal={signal} signalHistory={[]} indicators={null} />)
  expect(screen.getByText('CALCULATING...')).toBeTruthy()
  expect(screen.queryByText(/composite score/i)).toBeNull()
  unmountRendered()
  render(<SignalBanner signal={signal} indicators={null} />)
  expect(screen.getByText('CALCULATING...')).toBeTruthy()
  expect(screen.queryByText(/strength/i)).toBeNull()
})

it('shows them once indicators are live', async () => {
  const indicators = { ...signal, timeframes: {} }
  render(<SignalPanel signal={signal} signalHistory={[]} indicators={indicators} />)
  expect(screen.getByText('-14.8')).toBeTruthy()
  unmountRendered()
  render(<SignalBanner signal={signal} indicators={indicators} />)
  expect(screen.getByText('Strength 25%')).toBeTruthy()
})

it('reflects manual PositionTracker in SignalBanner and SignalPanel even when paper perpBook is flat', () => {
  const manualLong = { entryPrice: 97000, contracts: 1, direction: 'up' }
  const sellWhenPaperFlat = { type: 'SELL', action: 'HOLD', perp: { contracts: 0 }, score: -32, confidence: 0.7, timeframes: {} }
  render(<SignalBanner signal={null} indicators={sellWhenPaperFlat} position={manualLong} />)
  expect(screen.getByText('CLOSE')).toBeTruthy()
  expect(screen.getByText('Tracker')).toBeTruthy()
  unmountRendered()

  render(<SignalPanel signal={null} signalHistory={[]} indicators={sellWhenPaperFlat} position={manualLong} />)
  expect(screen.getByText('CLOSE')).toBeTruthy()
  expect(screen.getByText('Tracker')).toBeTruthy()
  unmountRendered()

  const buyWhenPaperFlat = { type: 'BUY', action: 'OPEN', perp: { contracts: 0 }, score: 35, confidence: 0.8, timeframes: {} }
  render(<SignalBanner signal={null} indicators={buyWhenPaperFlat} position={manualLong} />)
  expect(screen.getByText('HOLD')).toBeTruthy()
  expect(screen.getByText('Tracker')).toBeTruthy()
})

it('shows the held composite long and its target on the banner', () => {
  const holding = { type: 'BUY', action: 'HOLD', source: 'composite-hold', score: 4, confidence: 0.4, timeframes: {}, perp: { contracts: 1 },
    compositeHold: { entryPrice: 60000, targetPrice: 60300, since: 1 } }
  render(<SignalBanner signal={null} indicators={holding} />)
  expect(screen.getByText('HOLD')).toBeTruthy()
  expect(screen.getByText(/HOLDING → \$60,300/)).toBeTruthy()
  unmountRendered()
  render(<SignalBanner signal={null} indicators={{ ...holding, compositeHold: null }} />)
  expect(screen.queryByText(/HOLDING →/)).toBeNull()
})

it('labels an active flush-setup buy unproven on the banner', () => {
  const dipBuy = { type: 'BUY', action: 'OPEN', source: 'flush-setup', score: 4, confidence: 0.4, timeframes: {},
    flushSetup: { phase: 'active', flushLow: 59000, entryPrice: 60000, targetPrice: 60600, stopPrice: 59400 } }
  render(<SignalBanner signal={null} indicators={dipBuy} />)
  expect(screen.getByText(/DIP BUY .*UNPROVEN/)).toBeTruthy()
})

it('keeps PriceChart and TimeframeGrid aligned on canonical TF sentiment thresholds', () => {
  // Score +20 is bullish (> +15) in both TimeframeGrid and PriceChart (was previously NEUTRAL in PriceChart).
  expect(getTfDirection(20)).toBe('up')
  expect(tfScoreToSignal(20)).toBe('BUY')
  expect(getTfDirection(-20)).toBe('down')
  expect(tfScoreToSignal(-20)).toBe('SELL')
  expect(getTfDirection(35)).toBe('up')
  expect(tfScoreToSignal(35)).toBe('STRONG_BUY')
  expect(getTfDirection(10)).toBe('neutral')
  expect(tfScoreToSignal(10)).toBe('NEUTRAL')

  render(<TimeframeGrid indicators={{ timeframes: { '1m': { score: 20, candleCount: 50 }, '5m': { score: -20, candleCount: 50 } } }} tickMomentum={null} />)
  expect(screen.getByText('+20').className).toContain('text-green-400')
  expect(screen.getByText('-20').className).toContain('text-red-400')
})

it('collapses repeated HOLD rows in SignalPanel history and preserves prior OPEN/CLOSE signals across live HOLD updates', () => {
  const signalHistory = [
    { type: 'BUY', action: 'OPEN', filled: true, confidence: 0.8, timestamp: 1_700_000_001_000 },
    { type: 'SELL', action: 'CLOSE', filled: true, confidence: 0.7, timestamp: 1_700_000_002_000 },
    { type: 'NEUTRAL', action: 'HOLD', filled: false, confidence: 0.2, timestamp: 1_700_000_003_000 },
    { type: 'SELL', action: 'HOLD', filled: false, confidence: 0.35, timestamp: 1_700_000_004_000 },
    { type: 'STRONG_SELL', action: 'HOLD', filled: false, confidence: 0.45, timestamp: 1_700_000_005_000 },
  ]
  const { rerender } = render(
    <SignalPanel signal={null} signalHistory={signalHistory} indicators={null} position={null} />,
  )

  expect(screen.getAllByText('HOLD')).toHaveLength(1)
  expect(screen.getAllByText('CLOSE')).toHaveLength(1)
  expect(screen.getAllByText('OPEN')).toHaveLength(1)
  expect(screen.getByText('S 20%')).toBeTruthy()
  expect(screen.queryByText('S 35%')).toBeNull()
  expect(screen.queryByText('S 45%')).toBeNull()

  // Simulate repeated live HOLD and NO_TRADE_ZONE socket events; none should repeat HOLD or evict OPEN/CLOSE.
  rerender(
    <SignalPanel
      signal={{ type: 'NO_TRADE_ZONE', action: 'HOLD', filled: false, confidence: 0.1, timestamp: 1_700_000_006_000 }}
      signalHistory={signalHistory}
      indicators={null}
      position={null}
    />,
  )
  rerender(
    <SignalPanel
      signal={{ type: 'SELL', action: 'HOLD', filled: false, confidence: 0.55, timestamp: 1_700_000_007_000 }}
      signalHistory={signalHistory}
      indicators={null}
      position={null}
    />,
  )
  expect(screen.getAllByText('HOLD')).toHaveLength(1)
  expect(screen.getAllByText('CLOSE')).toHaveLength(1)
  expect(screen.getAllByText('OPEN')).toHaveLength(1)
  expect(screen.queryByText('S 55%')).toBeNull()

  // A real signal change (OPEN) appears immediately.
  rerender(
    <SignalPanel
      signal={{ type: 'BUY', action: 'OPEN', filled: true, confidence: 0.9, timestamp: 1_700_000_008_000 }}
      signalHistory={signalHistory}
      indicators={null}
      position={null}
    />,
  )
  expect(screen.getAllByText('OPEN')).toHaveLength(2)
  expect(screen.getAllByText('HOLD')).toHaveLength(1)
  expect(screen.getAllByText('CLOSE')).toHaveLength(1)

  // If status catches up with a newer CLOSE (bypassing live socket events), a subsequent
  // live HOLD is still recorded immediately rather than suppressed by an older live HOLD.
  const updatedHistory = [
    ...signalHistory.slice(0, 3),
    { type: 'BUY', action: 'OPEN', filled: true, confidence: 0.9, timestamp: 1_700_000_008_000 },
    { type: 'SELL', action: 'CLOSE', filled: true, confidence: 0.75, timestamp: 1_700_000_009_000 },
  ]
  rerender(
    <SignalPanel
      signal={{ type: 'NEUTRAL', action: 'HOLD', filled: false, confidence: 0.3, timestamp: 1_700_000_010_000 }}
      signalHistory={updatedHistory}
      indicators={null}
      position={null}
    />,
  )
  expect(screen.getAllByText('HOLD')).toHaveLength(2)
  expect(screen.getAllByText('CLOSE')).toHaveLength(2)
  expect(screen.getByText('S 30%')).toBeTruthy()
})
