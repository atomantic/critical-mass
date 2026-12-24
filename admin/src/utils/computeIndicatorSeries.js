/**
 * Pure functions for computing full-series technical indicators from OHLC candle arrays.
 * All functions return arrays aligned by index with the input candle array.
 * Entries with insufficient lookback data are null.
 */

import {
  calculateBollingerSeries,
  calculateMACDSeries,
  calculateRSISeries,
  calculateStochasticSeries,
} from '../../../shared/indicators.mjs'

/**
 * Donchian midline: average of highest-high and lowest-low over `period` candles.
 * @param {Array<{high: number, low: number}>} candles
 * @param {number} period
 * @returns {Array<number|null>}
 */
const donchian = (candles, period) => {
  const result = new Array(candles.length).fill(null)
  for (let i = period - 1; i < candles.length; i++) {
    let highest = -Infinity
    let lowest = Infinity
    for (let j = i - period + 1; j <= i; j++) {
      if (candles[j].high > highest) highest = candles[j].high
      if (candles[j].low < lowest) lowest = candles[j].low
    }
    result[i] = (highest + lowest) / 2
  }
  return result
}

/**
 * Compute Atomoku (custom Ichimoku) indicator series.
 * @param {Array<{open: number, high: number, low: number, close: number}>} candles
 * @param {{ convPeriod?: number, basePeriod?: number, leadPeriod?: number, displacement?: number }} [config]
 * @returns {{ conversionLine: Array<number|null>, baseLine: Array<number|null>, leadLine1: Array<number|null>, leadLine2: Array<number|null>, laggingSpan: Array<number|null>, displacement: number }}
 */
export const computeAtomoku = (candles, config = {}) => {
  const convPeriod = config.convPeriod || 20
  const basePeriod = config.basePeriod || 60
  const leadPeriod = config.leadPeriod || 120
  const displacement = config.displacement || 30

  const conversionLine = donchian(candles, convPeriod)
  const baseLine = donchian(candles, basePeriod)

  // Lead lines are displaced forward by `displacement` periods
  // leadLine1[i] = avg(conversion[i - displacement], base[i - displacement])
  // leadLine2[i] = donchian(leadPeriod) at candle [i - displacement]
  const rawLead2 = donchian(candles, leadPeriod)

  const totalLen = candles.length + displacement
  const leadLine1 = new Array(totalLen).fill(null)
  const leadLine2 = new Array(totalLen).fill(null)

  for (let i = 0; i < candles.length; i++) {
    const conv = conversionLine[i]
    const base = baseLine[i]
    if (conv != null && base != null) {
      leadLine1[i + displacement] = (conv + base) / 2
    }
    if (rawLead2[i] != null) {
      leadLine2[i + displacement] = rawLead2[i]
    }
  }

  // Lagging span: close at candle i plotted at position i - displacement
  const laggingSpan = new Array(candles.length).fill(null)
  for (let i = displacement; i < candles.length; i++) {
    laggingSpan[i - displacement] = candles[i].close
  }

  return { conversionLine, baseLine, leadLine1, leadLine2, laggingSpan, displacement }
}

/**
 * Compute Bollinger Bands series.
 * @param {Array<{close: number}>} candles
 * @param {number} [period=20]
 * @param {number} [mult=2]
 * @returns {Array<{upper: number, middle: number, lower: number}|null>}
 */
export const computeBollingerSeries = (candles, period = 20, mult = 2) =>
  calculateBollingerSeries(candles.map(c => c.close), period, mult)

/**
 * Compute VWAP series (cumulative from start of candle array).
 * @param {Array<{high: number, low: number, close: number, volume: number}>} candles
 * @returns {Array<number|null>}
 */
export const computeVWAPSeries = (candles) => {
  const result = new Array(candles.length).fill(null)
  let cumPV = 0
  let cumVol = 0
  for (let i = 0; i < candles.length; i++) {
    const tp = (candles[i].high + candles[i].low + candles[i].close) / 3
    const vol = candles[i].volume || 0
    cumPV += tp * vol
    cumVol += vol
    result[i] = cumVol > 0 ? cumPV / cumVol : null
  }
  return result
}

/**
 * Compute RSI series using Wilder's smoothing.
 * @param {Array<{close: number}>} candles
 * @param {number} [period=14]
 * @returns {Array<number|null>}
 */
export const computeRSISeries = (candles, period = 14) =>
  calculateRSISeries(candles.map(c => c.close), period)

/**
 * Compute Stochastic Oscillator series.
 * @param {Array<{high: number, low: number, close: number}>} candles
 * @param {number} [kPeriod=14]
 * @param {number} [dPeriod=3]
 * @returns {Array<{k: number, d: number}|null>}
 */
export const computeStochasticSeries = (candles, kPeriod = 14, dPeriod = 3) =>
  calculateStochasticSeries(candles, kPeriod, dPeriod)

/**
 * Compute MACD series.
 * @param {Array<{close: number}>} candles
 * @param {number} [fast=12]
 * @param {number} [slow=26]
 * @param {number} [signalPeriod=9]
 * @returns {Array<{macd: number, signal: number, histogram: number}|null>}
 */
export const computeMACDSeries = (candles, fast = 12, slow = 26, signalPeriod = 9) =>
  calculateMACDSeries(candles.map(c => c.close), fast, slow, signalPeriod)
