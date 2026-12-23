// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { formatUsd, formatQuote, formatQuotePrice, isUsdQuote, formatPrice, getPriceDecimals, formatAsset, formatPercent, formatDateTime, formatBytes } from '../src/utils/format.mjs'

describe('formatUsd', () => {
  it('renders placeholder for null/non-finite', () => {
    expect(formatUsd(null)).toBe('---')
    expect(formatUsd(undefined, { signed: true })).toBe('---')
    expect(formatUsd(NaN)).toBe('---')
  })
  it('defaults to 2 decimals', () => {
    expect(formatUsd(1234.5)).toBe('$1,234.50')
    expect(formatUsd(-5)).toBe('-$5.00')
  })
  it('preserves the explicit sign for gains and break-even amounts', () => {
    expect(formatUsd(5, { signed: true })).toBe('+$5.00')
    expect(formatUsd(0, { signed: true })).toBe('+$0.00')
    expect(formatUsd(-5, { signed: true })).toBe('-$5.00')
  })
  it('supports 0 decimals', () => {
    expect(formatUsd(1573.31, { decimals: 0 })).toBe('$1,573')
  })
  it('compact abbreviates thousands and trims .0', () => {
    expect(formatUsd(1573.31, { compact: true, decimals: 0 })).toBe('$1.6K')
    expect(formatUsd(-2000, { compact: true, decimals: 0 })).toBe('-$2K')
    expect(formatUsd(2000, { compact: true, signed: true })).toBe('+$2K')
  })
  it('preserves the compact precision shown in the arbitrage dashboard', () => {
    expect(formatUsd(123.4, { compact: 'market' })).toBe('$123')
    expect(formatUsd(2_000, { compact: 'market' })).toBe('$2.0k')
    expect(formatUsd(2_000_000, { compact: 'market' })).toBe('$2.0M')
  })
})

describe('formatUsd on the fund pages', () => {
  it('always groups thousands in en-US', () => {
    expect(formatUsd(12345.67)).toBe('$12,345.67')
    expect(formatUsd(1234567.891, { decimals: 0 })).toBe('$1,234,568')
  })
})

describe('formatPrice', () => {
  it('widens the decimals as the price drops below a dollar', () => {
    expect(formatPrice(64321.5)).toBe('$64,321.50')
    expect(formatPrice(12.3456789)).toBe('$12.3457')
    expect(formatPrice(0.0859)).toBe('$0.0859')
    expect(formatPrice(0.0000123)).toBe('$0.0000123')
  })
  it('renders a missing price as a placeholder, not $0.00', () => {
    expect(formatPrice(undefined)).toBe('---')
    expect(formatPrice(null)).toBe('---')
  })
})

describe('getPriceDecimals', () => {
  it('matches formatPrice precision tiers including 8 decimals below $0.01', () => {
    expect(getPriceDecimals(65000)).toBe(2)
    expect(getPriceDecimals(100)).toBe(2)
    expect(getPriceDecimals(12.34)).toBe(4)
    expect(getPriceDecimals(1)).toBe(4)
    expect(getPriceDecimals(0.085)).toBe(5)
    expect(getPriceDecimals(0.01)).toBe(5)
    expect(getPriceDecimals(0.00123456)).toBe(8)
    expect(getPriceDecimals(0.00001234)).toBe(8)
    expect(getPriceDecimals(0)).toBe(2)
    expect(getPriceDecimals(null)).toBe(2)
    expect(getPriceDecimals(undefined)).toBe(2)
  })
})

describe('formatQuote / isUsdQuote', () => {
  it('uses $ for USD-pegged quotes and omits $ for non-USD quotes', () => {
    expect(isUsdQuote('USD')).toBe(true)
    expect(isUsdQuote('USDC')).toBe(true)
    expect(isUsdQuote('USDT')).toBe(true)
    expect(isUsdQuote('EUR')).toBe(false)
    expect(isUsdQuote('GBP')).toBe(false)
    expect(formatQuote(12.5, 'USDC', { includeUnit: true })).toBe('$12.50 USDC')
    expect(formatQuote(12.5, 'EUR', { includeUnit: true })).toBe('12.50 EUR')
    expect(formatQuote(-12.5, 'EUR', { signed: true })).toBe('-12.50')
    expect(formatQuote(12.5, 'EUR', { signed: true })).toBe('+12.50')
    expect(formatQuote(undefined, 'EUR')).toBe('---')
    expect(formatQuotePrice(0.0859, 'USDC')).toBe('$0.0859')
    expect(formatQuotePrice(0.0859, 'EUR')).toBe('0.0859 EUR')
    expect(formatQuotePrice(undefined, 'EUR')).toBe('---')
  })
})

describe('formatAsset', () => {
  it('shows a base-asset quantity at 8 decimals and a missing one as a placeholder', () => {
    expect(formatAsset(0.5)).toBe('0.50000000')
    expect(formatAsset(undefined, 'BTC')).toBe('---')
    expect(formatAsset(0.5, '', { stripTrailingZeros: true })).toBe('0.5')
  })
})

describe('formatPercent', () => {
  it('formats with 2 decimals and treats nullish as 0', () => {
    expect(formatPercent(12.345)).toBe('12.35%')
    expect(formatPercent(undefined)).toBe('0.00%')
    expect(formatPercent(1.5, 1)).toBe('1.5%')
  })
})

describe('formatDateTime', () => {
  it('keeps a trade calendar date in the viewer’s timezone', () => {
    expect(formatDateTime('2026-01-02', 'calendarDate')).toBe('Jan 2')
  })
  it('keeps the established local and input styles', () => {
    const date = new Date(2026, 0, 2, 3, 4, 5, 67)
    expect(formatDateTime(date)).toBe('Jan 2, 3:04 AM')
    expect(formatDateTime(date, 'shortDateTimeSeconds')).toBe('Jan 2, 3:04:05 AM')
    expect(formatDateTime(date, 'dateInput')).toBe('2026-01-02')
    expect(formatDateTime(date, 'timeInput')).toBe('03:04')
    expect(formatDateTime(date, 'logTime')).toBe('03:04:05.067')
    expect(formatDateTime(date, 'clock24')).toBe('03:04:05')
    expect(formatDateTime(new Date(2026, 0, 2, 0, 4, 5), 'clock24')).toBe('00:04:05')
    expect(formatDateTime(new Date(2026, 0, 2, 23, 4, 5), 'clock24')).toBe('23:04:05')
  })
  it('zero-pads local components', () => {
    expect(formatDateTime(new Date(2026, 0, 2, 3, 4, 5), 'localStamp')).toBe('2026-01-02 03:04:05')
  })
})

describe('formatBytes', () => {
  it('scales B/KB/MB', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
