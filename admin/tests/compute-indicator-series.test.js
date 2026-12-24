import { describe, expect, it } from 'vitest'
import {
  computeBollingerSeries,
  computeMACDSeries,
  computeRSISeries,
  computeStochasticSeries,
} from '../src/utils/computeIndicatorSeries.js'
import {
  calculateBollingerBands,
  calculateMACDWithHistogramSeries,
  calculateRSI,
  calculateRSISeries,
  calculateStochastic,
} from '../../shared/indicators.mjs'

function makeCandles(count) {
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + Math.sin(i * 0.45) * 6 + Math.cos(i * 0.17) * 3 + i * 0.12
    const open = i === 0 ? close - 0.5 : close + Math.sin(i) * 0.8
    const high = Math.max(open, close) + 1.5 + (i % 4) * 0.4
    const low = Math.min(open, close) - 1.2 - (i % 3) * 0.3
    return { open, high, low, close, volume: 10 + (i % 5) * 3 }
  })
}

describe('computeIndicatorSeries shared parity', () => {
  it('returns neutral 50 for flat RSI windows and 100 for all-gain windows', () => {
    const flatCandles = Array.from({ length: 20 }, () => ({ open: 100, high: 100, low: 100, close: 100 }))
    const flatRsi = computeRSISeries(flatCandles, 14)

    expect(flatRsi.slice(0, 14)).toEqual(Array(14).fill(null))
    expect(flatRsi.slice(14)).toEqual(Array(6).fill(50))
    expect(flatRsi[flatRsi.length - 1]).toBe(calculateRSI(flatCandles.map(c => c.close), 14))

    const gainCandles = Array.from({ length: 20 }, (_, i) => ({
      open: 100 + i,
      high: 101 + i,
      low: 99 + i,
      close: 100 + i,
    }))
    const gainRsi = computeRSISeries(gainCandles, 14)
    expect(gainRsi.slice(0, 14)).toEqual(Array(14).fill(null))
    expect(gainRsi.slice(14)).toEqual(Array(6).fill(100))
  })

  it('returns all-null arrays for insufficient candle histories', () => {
    const shortCandles = makeCandles(5)
    expect(computeRSISeries(shortCandles, 14)).toEqual(Array(5).fill(null))
    expect(computeBollingerSeries(shortCandles, 20, 2)).toEqual(Array(5).fill(null))
    expect(computeStochasticSeries(shortCandles, 14, 3)).toEqual(Array(5).fill(null))
    expect(computeMACDSeries(shortCandles, 12, 26, 9)).toEqual(Array(5).fill(null))

    expect(computeRSISeries([])).toEqual([])
    expect(computeBollingerSeries([])).toEqual([])
    expect(computeStochasticSeries([])).toEqual([])
    expect(computeMACDSeries([])).toEqual([])
  })

  it('matches shared primitives across normal volatile candle series', () => {
    const candles = makeCandles(60)
    const closes = candles.map(c => c.close)

    // RSI
    const rsiSeries = computeRSISeries(candles, 14)
    expect(rsiSeries).toEqual(calculateRSISeries(closes, 14))
    expect(rsiSeries[rsiSeries.length - 1]).toBe(calculateRSI(closes, 14))

    // Stochastic
    const stochSeries = computeStochasticSeries(candles, 14, 3)
    expect(stochSeries.slice(0, 15)).toEqual(Array(15).fill(null))
    expect(stochSeries[stochSeries.length - 1]).toEqual(calculateStochastic(candles, 14, 3))
    expect(stochSeries[stochSeries.length - 2]).toEqual(calculateStochastic(candles, 14, 3, 1))

    // Bollinger Bands
    const bbSeries = computeBollingerSeries(candles, 20, 2)
    expect(bbSeries.slice(0, 19)).toEqual(Array(19).fill(null))
    const latestBB = calculateBollingerBands(closes, 20, 2)
    expect(bbSeries[bbSeries.length - 1]).toEqual({
      upper: latestBB.upper,
      middle: latestBB.middle,
      lower: latestBB.lower,
    })

    // MACD
    const macdSeries = computeMACDSeries(candles, 12, 26, 9)
    expect(macdSeries.slice(0, 33)).toEqual(Array(33).fill(null))
    const backendMacd = calculateMACDWithHistogramSeries(closes, 12, 26, 9)
    expect(macdSeries[macdSeries.length - 1]).toEqual({
      macd: backendMacd.macd,
      signal: backendMacd.signal,
      histogram: backendMacd.histogram,
    })
    expect(macdSeries.map(entry => (entry ? entry.histogram : 0))).toEqual(backendMacd.histogramSeries)
  })
})
