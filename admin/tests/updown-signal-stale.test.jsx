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
