// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  formatUsd,
  formatQuote,
  formatQuotePrice,
  quoteFormatters,
  formatSpread,
  formatBTCPrice,
  isUsdQuote,
  formatPrice,
  getPriceDecimals,
  formatAsset,
  formatPercent,
  formatDateTime,
  formatBytes,
} from '../src/utils/format.mjs'
import { createCandleLabelCache, formatBucketLabel } from '../src/utils/candleLabels.mjs'
import { syncChartData } from '../src/utils/candleSync.mjs'

afterEach(() => {
  vi.restoreAllMocks()
})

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
  it('returns Invalid Date for invalid inputs instead of throwing RangeError', () => {
    expect(formatDateTime('not-a-date')).toBe('Invalid Date')
    expect(formatDateTime('not-a-date', 'shortDate')).toBe('Invalid Date')
    expect(formatDateTime('not-a-date', 'shortDateTimeSeconds')).toBe('Invalid Date')
    expect(formatDateTime('not-a-date', 'calendarDate')).toBe('Invalid Date')
    expect(formatDateTime(NaN)).toBe('Invalid Date')
  })
  it('delegates the local style directly to argument-free Date.prototype.toLocaleString', () => {
    const date = new Date(2026, 0, 2, 3, 4, 5)
    const toLocaleSpy = vi.spyOn(Date.prototype, 'toLocaleString')
    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat')
    expect(formatDateTime(date, 'local')).toBe(date.toLocaleString())
    expect(toLocaleSpy).toHaveBeenCalledWith()
    expect(dtfSpy).not.toHaveBeenCalled()
  })
})

describe('Intl formatter caching', () => {
  it('reuses cached Intl.NumberFormat instances across formatUsd and formatQuote', () => {
    const nfSpy = vi.spyOn(Intl, 'NumberFormat')
    expect(formatUsd(1234.567, { decimals: 3, maxDecimals: 5 })).toBe('$1,234.567')
    expect(nfSpy).toHaveBeenCalledTimes(1)

    for (let i = 0; i < 20; i++) {
      expect(formatUsd(1000 + i + 0.1234, { decimals: 3, maxDecimals: 5 })).toBe(`$1,${String(i).padStart(3, '0')}.1234`)
      expect(formatQuote(1000 + i + 0.1234, 'EUR', { decimals: 3, maxDecimals: 5 })).toBe(`1,${String(i).padStart(3, '0')}.1234`)
    }
    expect(nfSpy).toHaveBeenCalledTimes(1)
  })

  it('reuses cached formatters across derived price and spread helpers', () => {
    // Warm the standard precision tiers
    formatPrice(64321.5)
    formatPrice(12.3456)
    formatPrice(0.0859)
    formatPrice(0.00001234)
    formatSpread(10)
    formatSpread(10.25)
    formatBTCPrice(64321.5)
    const eur = quoteFormatters('EUR')
    eur.formatMoney(1234.5)

    const nfSpy = vi.spyOn(Intl, 'NumberFormat')
    for (let i = 0; i < 10; i++) {
      formatPrice(64321.5 + i)
      formatPrice(12.3456 + i * 0.01)
      formatPrice(0.0859)
      formatPrice(0.00001234)
      formatQuotePrice(0.0859, 'EUR')
      formatSpread(10 + i)
      formatSpread(10.25 + i)
      formatBTCPrice(64321.5 + i)
      eur.formatMoney(1234.5 + i)
    }
    expect(nfSpy).not.toHaveBeenCalled()
  })

  it('falls back without caching for out-of-range precision options', () => {
    const nfSpy = vi.spyOn(Intl, 'NumberFormat')
    const formatted = formatUsd(1.5, { decimals: 25, maxDecimals: 25 })
    expect(formatted).toBe(`$${(1.5).toLocaleString('en-US', { minimumFractionDigits: 25, maximumFractionDigits: 25 })}`)
    expect(nfSpy).not.toHaveBeenCalled()
  })

  it('reuses module-level Intl.DateTimeFormat instances across repeated formatDateTime calls', () => {
    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat')
    const date = new Date(2026, 0, 2, 3, 4, 5)
    for (let i = 0; i < 10; i++) {
      formatDateTime(date)
      formatDateTime(date, 'shortDate')
      formatDateTime('2026-01-02', 'calendarDate')
      formatDateTime(date, 'shortDateTimeSeconds')
    }
    expect(dtfSpy).not.toHaveBeenCalled()
  })
})

describe('candle label formatting and cache sync', () => {
  it('matches uncached formatBucketLabel output across all bucket widths and invalid dates without constructing Intl.DateTimeFormat', () => {
    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat')
    const ts = Date.UTC(2026, 0, 15, 14, 35, 0)
    const d = new Date(ts)

    expect(formatBucketLabel(ts, 86_400_000)).toBe(d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))
    expect(formatBucketLabel(ts, 3_600_000)).toBe(
      `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString('en-US', { hour: 'numeric', hour12: true })}`,
    )
    expect(formatBucketLabel(ts, 60_000)).toBe(d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }))

    expect(formatBucketLabel(NaN, 86_400_000)).toBe('Invalid Date')
    expect(formatBucketLabel(NaN, 3_600_000)).toBe('Invalid Date Invalid Date')
    expect(formatBucketLabel(NaN, 60_000)).toBe('Invalid Date')
    expect(dtfSpy).not.toHaveBeenCalled()
  })

  it('invalidates cached labels on exchange, bucketMs, or explicit timeZone change and avoids Intl.DateTimeFormat on warm syncChartData calls', () => {
    const formatter = vi.fn((ts, bucketMs) => `${ts}:${bucketMs}`)
    const cache = createCandleLabelCache(formatter)
    const entries = [[1_000, { time: 1_000, price: 100 }], [2_000, { time: 2_000, price: 101 }]]

    cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })
    expect(formatter).toHaveBeenCalledTimes(2)

    const defaultTz = new Intl.DateTimeFormat().resolvedOptions().timeZone
    const altTz1 = defaultTz === 'UTC' ? 'Asia/Tokyo' : 'UTC'
    const altTz2 = altTz1 === 'America/New_York' ? 'Europe/London' : 'America/New_York'

    // Warm sync with omitted timeZone reuses labels and constructs no Intl.DateTimeFormat
    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat')
    cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })
    expect(formatter).toHaveBeenCalledTimes(2)
    expect(dtfSpy).not.toHaveBeenCalled()

    // Exchange change invalidates cache
    cache.sync(entries, { exchange: 'gemini', bucketMs: 60_000 })
    expect(formatter).toHaveBeenCalledTimes(4)

    // bucketMs change invalidates cache
    cache.sync(entries, { exchange: 'gemini', bucketMs: 300_000 })
    expect(formatter).toHaveBeenCalledTimes(6)

    // Explicit timeZone change invalidates cache regardless of host TZ
    cache.sync(entries, { exchange: 'gemini', bucketMs: 300_000, timeZone: altTz1 })
    expect(formatter).toHaveBeenCalledTimes(8)
    cache.sync(entries, { exchange: 'gemini', bucketMs: 300_000, timeZone: altTz2 })
    expect(formatter).toHaveBeenCalledTimes(10)
    expect(dtfSpy).not.toHaveBeenCalled()

    // Verify syncChartData warm sync constructs no Intl.DateTimeFormat instances
    const realCache = createCandleLabelCache()
    const bucketsRef = { current: new Map([[Date.UTC(2026, 0, 15, 14, 35, 0), { time: Date.UTC(2026, 0, 15, 14, 35, 0), price: 65000 }]]) }
    const dirtyRef = { current: true }
    const signalAnnotationsRef = { current: [] }
    const labelCacheRef = { current: realCache }
    const setChartData = vi.fn()

    syncChartData({
      dirtyRef,
      bucketsRef,
      signalAnnotationsRef,
      labelCacheRef,
      bucketMs: 60_000,
      maxBuckets: 100,
      exchange: 'coinbase',
      visibilityState: 'visible',
      setChartData,
    })
    dirtyRef.current = true
    syncChartData({
      dirtyRef,
      bucketsRef,
      signalAnnotationsRef,
      labelCacheRef,
      bucketMs: 60_000,
      maxBuckets: 100,
      exchange: 'coinbase',
      visibilityState: 'visible',
      setChartData,
    })
    expect(setChartData).toHaveBeenCalledTimes(2)
    expect(dtfSpy).not.toHaveBeenCalled()
  })

  it('refreshes formatDateTime, formatBucketLabel, and candle label cache output when host TZ changes at runtime', () => {
    const previousTz = process.env.TZ
    const ts = Date.UTC(2026, 0, 15, 14, 35, 0)
    const entries = [[ts, { time: ts, price: 65000 }]]
    const cache = createCandleLabelCache()

    try {
      process.env.TZ = 'UTC'
      expect(formatBucketLabel(ts, 60_000)).toBe('2:35 PM')
      expect(formatBucketLabel(ts, 3_600_000)).toBe('Jan 15 2 PM')
      expect(formatBucketLabel(ts, 86_400_000)).toBe('Jan 15')
      expect(formatDateTime(ts)).toBe('Jan 15, 2:35 PM')
      expect(formatDateTime(ts, 'shortDate')).toBe('Jan 15')
      expect(formatDateTime(ts, 'shortDateTimeSeconds')).toBe('Jan 15, 2:35:00 PM')
      expect(formatDateTime(ts, 'clock24')).toBe('14:35:00')
      expect(formatDateTime(ts, 'logTime')).toBe('14:35:00.000')
      expect(cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })[0].label).toBe('2:35 PM')

      // Change timezone while modules are already loaded
      process.env.TZ = 'America/Los_Angeles'
      expect(formatBucketLabel(ts, 60_000)).toBe('6:35 AM')
      expect(formatBucketLabel(ts, 3_600_000)).toBe('Jan 15 6 AM')
      expect(formatDateTime(ts)).toBe('Jan 15, 6:35 AM')
      expect(formatDateTime(ts, 'shortDateTimeSeconds')).toBe('Jan 15, 6:35:00 AM')
      expect(formatDateTime(ts, 'clock24')).toBe('06:35:00')
      expect(formatDateTime(ts, 'logTime')).toBe('06:35:00.000')

      // Default sync detects the refreshed host timezone and invalidates cached labels
      expect(cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })[0].label).toBe('6:35 AM')

      // Subsequent steady-state calls in the new timezone reuse the refreshed formatters
      const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat')
      expect(formatBucketLabel(ts, 60_000)).toBe('6:35 AM')
      expect(formatDateTime(ts)).toBe('Jan 15, 6:35 AM')
      expect(cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })[0].label).toBe('6:35 AM')
      expect(dtfSpy).not.toHaveBeenCalled()

      // Explicit timeZone change also produces freshly formatted labels after another TZ switch
      process.env.TZ = 'Asia/Tokyo'
      expect(formatBucketLabel(ts, 60_000)).toBe('11:35 PM')
      expect(formatDateTime(ts)).toBe('Jan 15, 11:35 PM')
      expect(cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000, timeZone: 'Asia/Tokyo' })[0].label).toBe('11:35 PM')
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it('refreshes formatters via bounded periodic zone-ID check even when current offset and process.env.TZ are unchanged', () => {
    const previousTz = process.env.TZ
    const historicalTs = Date.UTC(2005, 6, 1, 12, 0, 0)
    const entries = [[historicalTs, { time: historicalTs, price: 65000 }]]
    const cache = createCandleLabelCache()

    const RealDateTimeFormat = Intl.DateTimeFormat
    let dtfSpy
    let nowSpy
    try {
      process.env.TZ = 'America/New_York'
      expect(formatDateTime(historicalTs)).toBe('Jul 1, 8:00 AM')
      expect(formatBucketLabel(historicalTs, 60_000)).toBe('8:00 AM')
      expect(cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })[0].label).toBe('8:00 AM')

      // Simulate a browser-like switch to a zone with identical 2026 offsets
      // (America/Indiana/Indianapolis vs America/New_York) while process.env.TZ
      // and Date.prototype.getTimezoneOffset() remain unchanged.
      dtfSpy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale, options) {
        return new RealDateTimeFormat(locale, { ...options, timeZone: options?.timeZone ?? 'America/Indiana/Indianapolis' })
      })

      const baseNow = Date.now()
      nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 1_000)

      // Within the refresh window, steady-state calls allocate zero Intl.DateTimeFormat instances
      expect(formatDateTime(historicalTs)).toBe('Jul 1, 8:00 AM')
      expect(formatBucketLabel(historicalTs, 60_000)).toBe('8:00 AM')
      expect(dtfSpy).not.toHaveBeenCalled()

      // After the bounded refresh interval elapses, the actual IANA zone ID is re-resolved
      nowSpy.mockReturnValue(baseNow + 10_000)
      expect(formatDateTime(historicalTs)).toBe('Jul 1, 7:00 AM')
      expect(formatBucketLabel(historicalTs, 60_000)).toBe('7:00 AM')
      expect(cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })[0].label).toBe('7:00 AM')

      // Subsequent steady-state calls in the new window reuse the refreshed formatters
      dtfSpy.mockClear()
      nowSpy.mockReturnValue(baseNow + 11_000)
      expect(formatDateTime(historicalTs)).toBe('Jul 1, 7:00 AM')
      expect(formatBucketLabel(historicalTs, 60_000)).toBe('7:00 AM')
      expect(cache.sync(entries, { exchange: 'coinbase', bucketMs: 60_000 })[0].label).toBe('7:00 AM')
      expect(dtfSpy).not.toHaveBeenCalled()
    } finally {
      dtfSpy?.mockRestore()
      nowSpy?.mockRestore()
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })
})

describe('formatBytes', () => {
  it('scales B/KB/MB', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
